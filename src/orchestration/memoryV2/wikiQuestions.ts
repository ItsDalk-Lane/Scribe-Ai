import { validTimeValue } from './wikiEvidence';
import type { SqliteDatabase as Db } from '../knowledge/sqlite';
import type { WikiOutput } from './backgroundContract';
import { MemoryV2Error, type WikiQuestionTarget, type MemoryV2Record } from './types';
import { sha256 } from './scope';
import { hasPolicy, effectiveMembers } from './wikiStore';

function answerValue(text:string,title:string,field:string) {
	if(!text.includes(title)||!text.includes(field)||/[?？]|不详|未知|暂未|尚未|未定|待定|待核|待确|未确|没定|推测|或许|可能|拟|预计|计划中|否决|未批准|尚待|不确定|待批准|据说|没有|取消/u.test(text)) return;
	// 字面包含主题名不足以证明对象相同。带转述、猜测或其他主语的句子不能自动销项。
	if(title && !['','以后','目前','现已确认','已确认'].includes(text.slice(0,text.indexOf(title)).trim())) return;
	const tail=text.slice(text.indexOf(field)+field.length).trim().replace(/[。.！]$/u,'');
	const positive=/^(?:已确认为|确认在|已定于|确定为|定在|定于|为|是|在|[:：])\s*([^，。；!?？]{1,50})$/u.exec(tail)?.[1];
	if(!positive||/未|待|不|大约|约为|或|建议|暂|尚/u.test(positive)) return;
	if(/日期|时间|时刻/u.test(field)) {
		if(!/^(?:周[一二三四五六日天]|星期[一二三四五六日天]|\d{4}-\d\d-\d\d|(?:\d{4}年)?\d{1,2}月\d{1,2}日|\d{1,2}[:点时]\d{0,2}分?)$/u.test(positive)) return;
		if(!validTimeValue(positive)) return;
	} else if(field==='金额'&&!/^\d+(?:\.\d+)?\s*(?:万|亿)?元$/u.test(positive)) return;
	else if(!['原因','地点','负责人','金额'].includes(field)) return;
	return positive;
}

function anchors(question:string,records:MemoryV2Record[]) {
	const field=question.split('是否')[0]!;
	const specific=records.filter(r=>r.summary.includes(field)||field==='原因'&&/延期|延误|故障|取消|失败/u.test(r.summary));
	const unresolved=specific.filter(r=>!answerValue(r.summary,'',field));
	if(unresolved.length || specific.length) return unresolved;
	if(/^(?:发送|交付|验收|生效)?(?:日期|时间|时刻)$/u.test(field)) {
		return records.filter(r=>/发送|发给|交付|验收|生效|提交|延期|排期/u.test(r.summary));
	}
	return [];
}

// 只呈现当前成员仍能证明的问题。没有权限时不报告隐藏问题的数量。
function openQuestions(db:Db,id:string) {
	if(!hasPolicy(db)) return new Map<string,{asked:boolean;solved:boolean}>();
	const visible=new Map(effectiveMembers(db,id).map(r=>[r.record_id,r.version]));
	return db.prepare(`SELECT g.question,g.state,q.record,q.version,q.role FROM wiki_gaps g JOIN wiki_questions q
		ON g.topic=q.topic AND g.question=q.question WHERE g.topic=? ORDER BY g.question`).all(id)
		.reduce((map,row)=>{
			if(visible.get(row.record)!==row.version) return map;
			const question=String(row.question);
			const flags=map.get(question)??{asked:false,solved:false};
			if(row.role==='question') flags.asked=true;
			if(row.role==='answer'&&row.state==='resolved') flags.solved=true;
			return map.set(question,flags);
		},new Map<string,{asked:boolean;solved:boolean}>());
}

export function waitingQuestions(db:Db,id:string) {
	const map=openQuestions(db,id);
	return [...map].filter(([,s])=>s.asked&&!s.solved).map(([q])=>q);
}

export function maintainQuestions(db:Db,id:string,title:string,page:WikiOutput,records:MemoryV2Record[],now:number,extra:boolean,blocked:ReadonlySet<string>) {
	const ids=new Set(effectiveMembers(db,id).map(m=>String(m.record_id)));
	const own=records.filter(r=>ids.has(r.id));
	const topic=db.prepare('SELECT scope_type,scope_key FROM topics WHERE id=?').get(id)!;
	const note=db.prepare('INSERT OR REPLACE INTO wiki_questions(topic,question,record,version,role) VALUES(?,?,?,?,?)');
	for(const q of page.gaps) {
		const basis=q==='条件是否已经确认？'&&blocked.size?own.filter(r=>blocked.has(r.id)):anchors(q,own);
		if(!basis.length) continue;
		db.prepare("INSERT OR IGNORE INTO wiki_gaps(topic,question,state) VALUES(?,?,'waiting')").run(id,q);
		for(const r of basis) db.prepare("INSERT OR IGNORE INTO wiki_questions(topic,question,record,version,role) VALUES(?,?,?,?,'question')")
			.run(id,q,r.id,r.version);
	}
	let appended=false;
	for(const gap of db.prepare('SELECT * FROM wiki_gaps WHERE topic=? ORDER BY question').all(id)) {
		const q=String(gap.question),field=q.split('是否')[0]!;
		if(field==='条件'&&!page.gaps.includes(q)&&!own.some(r=>r.summary.includes(field))) {
			db.prepare('DELETE FROM wiki_gaps WHERE topic=? AND question=?').run(id,q);
			continue;
		}
		const basis=db.prepare("SELECT record,version FROM wiki_questions WHERE topic=? AND question=? AND role='question'").all(id,q);
		if(!basis.some(b=>own.some(r=>b.record===r.id&&b.version===r.version))) {
			db.prepare('DELETE FROM wiki_gaps WHERE topic=? AND question=?').run(id,q);continue;
		}
		const candidates=records.flatMap(r=>{
			const value=!r.conditions && answerValue(r.summary,title,field);
			return value?[{r,value}]:[];
		});
		const digest=sha256(JSON.stringify(candidates.map(({r})=>[r.id,r.version]).sort()));
		const found=new Set(candidates.map(c=>c.value)).size===1?
			(candidates.find(c=>ids.has(c.r.id))??candidates[0])?.r:undefined;
		const solved=found&&ids.has(found.id)&&[...page.summary,...page.timeline].some(c=>c.ids.includes(found.id)&&c.text.includes(field));
		db.prepare("DELETE FROM wiki_questions WHERE topic=? AND question=? AND role='answer'").run(id,q);
		if(solved) note.run(id,q,found.id,found.version,'answer');
		db.prepare('UPDATE wiki_gaps SET state=?,attempted=?,solution=? WHERE topic=? AND question=?')
			.run(solved?'resolved':'waiting',digest,solved?found.id:null,id,q);
		if(!found||ids.has(found.id)||extra||gap.attempted===digest) continue;
		db.prepare('INSERT OR IGNORE INTO wiki_refs VALUES(?,?,?,0)').run(id,found.id,found.version);
		db.prepare('INSERT INTO maintenance_changes(scope_type,scope_key,topic_id,record_id,at) VALUES(?,?,?,?,?)')
			.run(String(topic.scope_type),String(topic.scope_key),id,found.id,now);
		db.prepare("INSERT OR REPLACE INTO wiki_review VALUES(?,'supplement','queued',NULL)").run(id);
		appended=true;
	}
	db.prepare("DELETE FROM wiki_review WHERE topic=? AND key='evidence'").run(id);
	if(extra) db.prepare("DELETE FROM wiki_review WHERE topic=? AND key='supplement'").run(id);
	return appended;
}

export function requireOpenQuestion(db:Db,key:string|null,wiki?:WikiQuestionTarget) {
	if(!wiki) return;
	if(!key||!db.prepare("SELECT 1 FROM topics WHERE id=? AND version=? AND scope_key=? AND scope_type='workspace' AND merged_into IS NULL")
		.get(wiki.topic,wiki.version,key)||!waitingQuestions(db,wiki.topic).includes(wiki.question))
		throw new MemoryV2Error('conflict','所选问题或依据已经改变，请重新核对。');
}

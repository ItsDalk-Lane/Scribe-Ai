import { maintainQuestions, waitingQuestions } from './wikiQuestions';
import type { SqliteDatabase as Db } from '../knowledge/sqlite';
import type { MemoryV2Record } from './types';
import type { WikiOutput } from './backgroundContract';
import { canTransferText } from './materialPolicy';
import { effectiveMembers, currentWiki, proposalKey } from './wikiStore';
import { addEdge, navigation, visibleTopics, type WikiEdit } from './wikiGraph';
import { sha256 } from './scope';
import { topicKey } from './topics';
import { assignedStrategy, writingGuides } from './wikiPresentation';

export interface Candidate {id:string;title:string;version:number}
export function wikiContext(db:Db,id:string,records:MemoryV2Record[]) {
	const topic=db.prepare('SELECT * FROM topics WHERE id=?').get(id)!;
	const title=String(topic.title);
	const allowed=visibleTopics(db,records);
	const old=currentWiki(db,id);
	const groups=new Map<number,string[]>();
	for(const r of db.prepare(`SELECT position,record FROM wiki_outline o JOIN wiki_members m ON
		o.record=m.record_id AND o.topic=m.topic_id AND o.version=m.version WHERE topic=? ORDER BY position,record`).all(id)) {
		const key=Number(r.position);
		groups.set(key,[...(groups.get(key)??[]),String(r.record)]);
	}
	const linked=new Set(navigation(db,id,allowed).map(l=>l.id));
	const mine=effectiveMembers(db,id);
	const mineIds=new Set(mine.map(r=>r.record_id));
	const body=records.filter(r=>mineIds.has(r.id)).map(r=>r.summary);
	const candidates:Candidate[]=[];
	for (const row of db.prepare(`SELECT id,title,aliases,version FROM topics WHERE scope_type=? AND scope_key=? AND id<>?
		AND cold=0 AND merged_into IS NULL ORDER BY id`).all(String(topic.scope_type),String(topic.scope_key),id)) {
		const other=String(row.id), name=String(row.title);
		if (!allowed.has(other)||!canTransferText(name)) continue;
		if(!linked.has(other) && !effectiveMembers(db,other).some(m=>mineIds.has(m.record_id)) &&
			!(name.length>=2 && body.some(s=>s.includes(name))) &&
			!(JSON.parse(String(row.aliases)) as string[]).some(alias=>alias.length>=2 && body.some(s=>s.includes(alias))) && !(title.length>=2 && name.startsWith(title))) continue;
		candidates.push({id:other,title:name,version:Number(row.version)});
		if(candidates.length===12) break;
	}
	const pending=waitingQuestions(db,id).slice(0,3);
	const category=db.prepare('SELECT category FROM wiki_labels WHERE topic=?').get(id)?.category;
	const purpose=assignedStrategy(category,title);
	return {
		candidates, pending, purpose,structure:writingGuides[purpose],
		// 继承结构及位置，绝不把上一轮的断言正文当作当轮证据。
		previous:old?.page.summary.map(c=>c.ids).slice(0,4)??[...groups.values()].slice(0,4),
	};
}

export function suggest(db:Db,id:string,proposal:WikiEdit) {
	const text=JSON.stringify(proposal);
	const key=proposalKey(db,id,proposal);
	db.prepare("INSERT OR IGNORE INTO wiki_review VALUES(?,?,'pending',?)").run(id,key,text);
}

// 只认当前获准材料中的明确指向。目录别名唯一时一次修复全部入链，无需再把其他页发给模型。
export function repairMentions(db:Db,records:MemoryV2Record[]) {
	const visible=visibleTopics(db,records);
	const names=new Map<string,Set<string>>();
	const sources=new Map<string,Set<string>>();
	for(const row of db.prepare('SELECT id,title,aliases FROM topics WHERE cold=0 AND merged_into IS NULL').all()) {
		const id=String(row.id);
		if(!visible.has(id)) continue;
		for(const name of [String(row.title),...JSON.parse(String(row.aliases)) as string[]]) {
			if(!canTransferText(name)) continue;
			const key=topicKey(name);
			const targets=names.get(key)??new Set<string>();
			targets.add(id);names.set(key,targets);
		}
		for(const m of effectiveMembers(db,id)) {
			const key=String(m.record_id);
			const topics=sources.get(key)??new Set<string>();
			topics.add(id);sources.set(key,topics);
		}
	}
	// 只对用户明确给出的分类分隔符提出建索引建议。提交仍需预览并复核两个目标。
	const categories=new Map<string,string[]>();
	for(const row of db.prepare('SELECT id,title FROM topics WHERE cold=0 AND merged_into IS NULL ORDER BY id').all()) {
		if(!visible.has(String(row.id))) continue;
		const label=/^([^／]{2,24})／[^／]+$/u.exec(String(row.title))?.[1]?.trim();
		if(!label||names.has(topicKey(label))||!canTransferText(label)) continue;
		categories.set(label,[...categories.get(label)??[],String(row.id)]);
	}
	for(const [title,children] of categories) {
		const [first,second]=children;
		if(first&&second&&children.length===2) suggest(db,first,{kind:'index',target:second,title});
	}
	// 模型只能看有限个候选。本地按有效归属修复所有主附关系，附页之间不自动互连。
	const primary=db.prepare('SELECT topic_id FROM members WHERE record_id=? AND version=?');
	const unlinked=db.prepare('SELECT 1 FROM wiki_unlinked WHERE a=? AND b=?');
	for(const r of records) {
		const pages=sources.get(r.id);
		if(!pages) continue;
		if(pages.size>1) {
			const owner=String(primary.get(r.id,r.version)?.topic_id);
			if(pages.has(owner)) for(const target of pages) {
				if(target===owner||unlinked.get(...[owner,target].sort())) continue;
				addEdge(db,owner,target,'related',false,r.id);
			}
		}
		for(const ref of r.summary.matchAll(/\[\[([^[\]|#/\n]{2,32})\]\]|参见《([^《》\n]{2,32})》/gu)) {
			const targets=names.get(topicKey(ref[1]??ref[2]!));
			if(targets?.size!==1) continue;
			const dst=[...targets][0]!;
			for(const src of pages) if(src!==dst && !unlinked.get(...[src,dst].sort())) addEdge(db,src,dst,'related',false,r.id);
		}
	}
}

// 拆分需要前一批也见过的主成员和本批新增的独立记录。只记摘要，不另存标题或材料。
function considerSplits(db:Db,id:string,title:string,own:MemoryV2Record[],records:MemoryV2Record[]){
	const seen=new Map(db.prepare("SELECT key,state FROM wiki_review WHERE topic=? AND state IN ('split-watch','split-ready')")
		.all(id).map(r=>[String(r.key),String(r.state)]));
	if(seen.size)db.prepare("DELETE FROM wiki_review WHERE topic=? AND state IN ('split-watch','split-ready')").run(id);
	const primary=new Set(db.prepare('SELECT record_id FROM members WHERE topic_id=?').all(id).map(m=>String(m.record_id)));
	const bucket=new Map<string,MemoryV2Record[]>();
	for(const r of own)if(primary.has(r.id)&&r.topic&&r.topic.length<=32&&topicKey(r.topic)!==topicKey(title)){
		const list=bucket.get(r.topic)??[];list.push(r);bucket.set(r.topic,list);
	}
	if(!bucket.size)return;
	const occupied=new Set(db.prepare('SELECT name FROM wiki_alias WHERE topic=?').all(id).map(r=>topicKey(String(r.name))));
	const visible=visibleTopics(db,records);
	for(const row of db.prepare(`SELECT id,title,aliases FROM topics WHERE id<>? AND merged_into IS NULL
		AND (scope_type,scope_key)=(SELECT scope_type,scope_key FROM topics WHERE id=?)`).all(id,id)){
		if(visible.has(String(row.id)))for(const name of [String(row.title),...JSON.parse(String(row.aliases)) as string[]])occupied.add(topicKey(name));
	}
	const support=db.prepare(`SELECT DISTINCT s.independence_key AS origin FROM record_sources rs JOIN sources s ON s.id=rs.source_id
		WHERE rs.record_id=? AND rs.version=? AND s.status='active'`);
	const remember=db.prepare('INSERT OR REPLACE INTO wiki_review VALUES(?,?,?,NULL)');
	for(const [name,group] of bucket){
		if(group.length>=primary.size||occupied.has(topicKey(name)))continue;
		const origins=new Set(group.flatMap(m=>support.all(m.id,m.version).map(s=>String(s.origin))));
		const keys=[...origins].map(source=>sha256(JSON.stringify(['split',id,topicKey(title),topicKey(name),source])));
		const prior=keys.filter(key=>seen.has(key));
		const ready=group.length>=2 && keys.length>=2 && prior.length>0 &&
			(prior.length<keys.length || prior.every(key=>seen.get(key)==='split-ready'));
		for(const key of keys)remember.run(id,key,ready?'split-ready':'split-watch');
		if(ready)suggest(db,id,{kind:'split',title:name,records:group.map(m=>m.id).sort()});
	}
}

export function maintainWiki(db:Db,id:string,page:WikiOutput,records:MemoryV2Record[],context:ReturnType<typeof wikiContext>,now:number,extra:boolean,blocked:ReadonlySet<string>) {
	const topic=db.prepare('SELECT * FROM topics WHERE id=?').get(id)!;
	const title=String(topic.title);
	const members=effectiveMembers(db,id);
	const ids=new Set(members.map(m=>String(m.record_id)));
	const own=records.filter(r=>ids.has(r.id));
	if(!extra)considerSplits(db,id,title,own,records);
	for(const c of context.candidates) {
		if(!db.prepare('SELECT 1 FROM topics WHERE id=? AND version=? AND merged_into IS NULL').get(c.id,c.version)) continue;
		// 附加引用和主归属建立导航。同一记录的两个引用页不据此互连。
		const shared=db.prepare(`SELECT a.record_id FROM members a JOIN wiki_refs b ON b.record=a.record_id
			AND a.version=b.version WHERE (a.topic_id=? AND b.topic=?) OR (a.topic_id=? AND b.topic=?)
			ORDER BY a.record_id LIMIT 1`).get(id,c.id,c.id,id);
		if(db.prepare('SELECT 1 FROM wiki_unlinked WHERE a=? AND b=?').get(...[id,c.id].sort())) continue;
		if(shared&&ids.has(String(shared.record_id))) continue;
		if(c.title===title&&!db.prepare('SELECT 1 FROM wiki_labels WHERE pinned=1 AND topic IN (?,?)').get(id,c.id)) suggest(db,id,{kind:'merge',target:c.id});
		else if(page.topics?.includes(c.id)) {
			const proof=own.find(r=>r.summary.includes(c.title));
			if(proof) addEdge(db,id,c.id,'related',false,proof.id);
			else suggest(db,id,{kind:'link',relation:'related',target:c.id});
		}
	}
	repairMentions(db,records);
	return maintainQuestions(db,id,title,page,records,now,extra,blocked);
}

import type { SqliteDatabase as Db } from '../knowledge/sqlite';
import type { MemoryV2Record } from './types';
import type { WikiOutput } from './backgroundContract';
import { canTransferText } from './materialPolicy';
import { memberVersions, currentWiki, inputDigest } from './wikiStore';
import { addEdge, navigation, visibleTopics, type WikiEdit } from './wikiGraph';
import { sha256 } from './scope';
import { topicKey } from './topics';
import { assignedStrategy } from './wikiPresentation';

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
	const mine=memberVersions(db,id);
	const mineIds=new Set(mine.map(r=>r.record_id));
	const body=records.filter(r=>mineIds.has(r.id)).map(r=>r.summary);
	const candidates:Candidate[]=[];
	for (const row of db.prepare(`SELECT id,title,aliases,version FROM topics WHERE scope_type=? AND scope_key=? AND id<>?
		AND cold=0 AND merged_into IS NULL ORDER BY id`).all(String(topic.scope_type),String(topic.scope_key),id)) {
		const other=String(row.id), name=String(row.title);
		if (!allowed.has(other)||!canTransferText(name)) continue;
		if(!linked.has(other) && !memberVersions(db,other).some(m=>mineIds.has(m.record_id)) &&
			!(name.length>=2 && body.some(s=>s.includes(name))) &&
			!(JSON.parse(String(row.aliases)) as string[]).some(alias=>alias.length>=2 && body.some(s=>s.includes(alias))) && !(title.length>=2 && name.startsWith(title))) continue;
		candidates.push({id:other,title:name,version:Number(row.version)});
		if(candidates.length===12) break;
	}
	const pending=db.prepare("SELECT question FROM wiki_gaps WHERE topic=? AND state='waiting' ORDER BY question LIMIT 3").all(id).map(r=>String(r.question));
	const category=db.prepare('SELECT category FROM wiki_labels WHERE topic=?').get(id)?.category;
	return {
		candidates, pending, purpose:assignedStrategy(category,title),
		// 继承结构及位置，绝不把上一轮的断言正文当作当轮证据。
		previous:old?.page.summary.map(c=>c.ids).slice(0,4)??[...groups.values()].slice(0,4),
	};
}

export function suggest(db:Db,id:string,proposal:WikiEdit) {
	const text=JSON.stringify(proposal);
	const key=sha256(JSON.stringify([inputDigest(db,id),text]));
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
		for(const m of memberVersions(db,id)) {
			const key=String(m.record_id);
			const topics=sources.get(key)??new Set<string>();
			topics.add(id);sources.set(key,topics);
		}
	}
	for(const r of records) {
		for(const ref of r.summary.matchAll(/\[\[([^[\]|#/\n]{2,32})\]\]|参见《([^《》\n]{2,32})》/gu)) {
			const targets=names.get(topicKey(ref[1]??ref[2]!));
			if(targets?.size!==1) continue;
			const dst=[...targets][0]!;
			for(const src of sources.get(r.id)??[]) if(src!==dst) {
				const blocked=db.prepare('SELECT 1 FROM wiki_unlinked WHERE a=? AND b=?').get(...[src,dst].sort());
				if(!blocked) addEdge(db,src,dst,'related',false,r.id);
			}
		}
	}
}

export function maintainWiki(db:Db,id:string,page:WikiOutput,records:MemoryV2Record[],context:ReturnType<typeof wikiContext>,now:number,extra:boolean) {
	const topic=db.prepare('SELECT * FROM topics WHERE id=?').get(id)!;
	const title=String(topic.title);
	const members=memberVersions(db,id);
	const ids=new Set(members.map(m=>String(m.record_id)));
	const own=records.filter(r=>ids.has(r.id));
	const bucket=new Map<string,string[]>();
	for(const r of own) if(r.topic && r.topic!==title && r.topic.length<=32) {
		const list=bucket.get(r.topic)??[];list.push(r.id);bucket.set(r.topic,list);
	}
	for(const [name,group] of bucket) if(group.length>=2 && group.length<members.length) suggest(db,id,{kind:'split',title:name,records:group});
	for(const c of context.candidates) {
		if(!db.prepare('SELECT 1 FROM topics WHERE id=? AND version=? AND merged_into IS NULL').get(c.id,c.version)) continue;
		const shared=memberVersions(db,c.id).find(m=>ids.has(String(m.record_id)));
		if(db.prepare('SELECT 1 FROM wiki_unlinked WHERE a=? AND b=?').get(...[id,c.id].sort())) continue;
		if(shared) addEdge(db,id,c.id,'related',false,String(shared.record_id));
		else if(c.title===title) suggest(db,id,{kind:'merge',target:c.id});
		else if(page.topics?.includes(c.id)) {
			const proof=own.find(r=>r.summary.includes(c.title));
			if(proof) addEdge(db,id,c.id,'related',false,proof.id);
			else suggest(db,id,{kind:'link',relation:'related',target:c.id});
		}
	}
	repairMentions(db,records);
	const seen=new Set(page.gaps);
	for(const q of seen) db.prepare("INSERT OR IGNORE INTO wiki_gaps(topic,question,state) VALUES(?,?,'waiting')").run(id,q);
	const digest=sha256(JSON.stringify(records.map(r=>[r.id,r.version]).sort()));
	let appended=false;
	for(const gap of db.prepare('SELECT * FROM wiki_gaps WHERE topic=? ORDER BY question').all(id)) {
		const q=String(gap.question);
		if(gap.attempted===digest && !extra && gap.state!=='resolved') continue;
		const field=q.replace(/是否已经确认？$/u,'');
		// 需要同一对象、明确的字段值与可见原始材料。歧义等待人工核对。
		const candidates=records.filter(r=>r.summary.includes(title) && r.summary.includes(field) &&
			!/[?？]|尚未|待定|未确认|不清楚|推测|可能/u.test(r.summary) && r.summary.split(field).at(-1)!.replace(/[，。、\s]/gu,'').length>=2);
		const found=candidates.length===1?candidates[0]:undefined;
		const solved=found && ids.has(found.id) && [...page.summary,...page.timeline].some(c=>c.ids.includes(found.id) && c.text.includes(field));
		db.prepare('UPDATE wiki_gaps SET state=?,attempted=?,solution=? WHERE topic=? AND question=?')
			.run(solved?'resolved':'waiting',digest,solved?found.id:null,id,q);
		if(!found||ids.has(found.id)||extra||appended) continue;
		db.prepare('INSERT OR IGNORE INTO wiki_refs VALUES(?,?,?,0)').run(id,found.id,found.version);
		db.prepare("INSERT INTO maintenance_changes(scope_type,scope_key,topic_id,record_id,at) VALUES(?,?,?,?,?)")
			.run(String(topic.scope_type),String(topic.scope_key),id,found.id,now);
		db.prepare("INSERT OR REPLACE INTO wiki_review VALUES(?,'supplement','queued',NULL)").run(id);
		appended=true;
	}
	db.prepare("DELETE FROM wiki_review WHERE topic=? AND key='evidence'").run(id);
	if(extra) db.prepare("DELETE FROM wiki_review WHERE topic=? AND key='supplement'").run(id);
	return appended;
}

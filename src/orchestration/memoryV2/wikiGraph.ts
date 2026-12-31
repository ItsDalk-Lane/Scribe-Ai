import { randomUUID } from 'node:crypto';
import type { SqliteDatabase as Db, SqliteParameter } from '../knowledge/sqlite';
import { inTransaction } from './db';
import { type MemoryV2Internal, assertContextWritable, actorOf, assertMasterEnabled } from './internal';
import { MemoryV2Error, type MemoryV2Context, type MemoryV2Record } from './types';
import { libraryView } from './libraryView';
import { currentMembers, refreshDirectory, topicKey } from './topics';
import { currentWiki, rejectedKey, retire, wikiReady } from './wikiStore';
import { canTransferText } from './materialPolicy';
import { publish } from './pair';
import { wikiStrategies } from './wikiPresentation';
import { loadRecord } from './rows';
import { sha256 } from './scope';

export type LinkType = 'related'|'contains'|'depends';
export type WikiEdit =
	| {kind:'link'|'unlink'; target:string; relation:LinkType; proof?:string}
	| {kind:'share'|'unshare'; target:string; record:string}
	| {kind:'rename'; title:string}
	| {kind:'purpose'; purpose:string}
	| {kind:'split'; title:string; records:string[]}
	| {kind:'index'; title:string; target:string}
	| {kind:'merge'; target:string}
	| {kind:'reject'; position:number}
	| {kind:'dismiss'; key:string}
	| {kind:'undo'; action:string};
export interface WikiOperation {id:string; version:number; edit:WikiEdit; confirm?:string}
export interface WikiLink {id:string; title:string; kind:LinkType; incoming:boolean; version:number}
const fail = (message = '主题或依据已更新，请刷新后重试。'):never => { throw new MemoryV2Error('conflict',message); };

export function isIndex(db:Db,id:string) {
	return wikiReady(db) && !!db.prepare('SELECT 1 FROM wiki_labels WHERE topic=? AND is_index=1').get(id);
}
export function visibleTopics(db:Db,records:readonly MemoryV2Record[]) {
	const allowed=new Map(records.map(r=>[r.id,r.version]));
	const visible=new Set<string>();
	if(!wikiReady(db)) return visible;
	for(const row of db.prepare('SELECT id FROM topics WHERE merged_into IS NULL').all()) {
		const members=currentMembers(db,String(row.id));
		if(members.length && members.every(m=>allowed.get(String(m.record_id))===m.version)) visible.add(String(row.id));
	}
	// 无成员的索引只有在至少一条可见子路径存在时才可达。
	const indexes=db.prepare("SELECT src,dst FROM wiki_links JOIN wiki_labels ON topic=src WHERE kind='contains' AND is_index=1").all();
	let changed=true;
	while(changed) {
		changed=false;
		for(const row of indexes) if(visible.has(String(row.dst)) && !visible.has(String(row.src))) {
			visible.add(String(row.src)); changed=true;
		}
	}
	return visible;
}

export function navigation(db:Db,id:string,visible:Set<string>):WikiLink[] {
	if(!visible.has(id)) return [];
	return db.prepare(`SELECT l.*,t.id,t.title,t.version FROM wiki_links l JOIN topics t ON
		t.id=CASE WHEN l.src=? THEN l.dst ELSE l.src END JOIN topics o ON o.id=?
		WHERE (l.src=? OR l.dst=?) AND t.scope_key=o.scope_key AND t.scope_type=o.scope_type
		AND t.merged_into IS NULL AND t.cold=0 ORDER BY kind,t.id`).all(id,id,id,id).flatMap(r=>{
		if(!visible.has(String(r.id)) || !canTransferText(String(r.title))) return [];
		return [{id:String(r.id),kind:r.kind as LinkType,title:String(r.title),version:Number(r.version),incoming:r.dst===id && r.kind!=='related'}];
	});
}

export function addEdge(db:Db,from:string,to:string,kind:LinkType,manual:boolean,proof?:string) {
	if(from===to || !['related','contains','depends'].includes(kind)) fail('主题不能链接到自身。');
	const ends=db.prepare('SELECT * FROM topics WHERE id IN (?,?) AND merged_into IS NULL').all(from,to);
	if(ends.length!==2 || ends[0]!.scope_key!==ends[1]!.scope_key || ends[0]!.scope_type!==ends[1]!.scope_type) fail();
	if(kind==='related' && from>to) [from,to]=[to,from];
	if(kind==='contains' && db.prepare(`WITH RECURSIVE children(id) AS (SELECT ? UNION SELECT dst FROM wiki_links JOIN children ON children.id=src WHERE kind='contains')
		SELECT 1 FROM children WHERE id=?`).get(to,from)) fail('目录层级不能成环。');
	if(kind==='depends') {
		const target=ends.find(t=>t.id===to)!;
		const record=proof?loadRecord(db,proof):undefined;
		if(!record || !currentMembers(db,from).some(m=>m.record_id===proof) ||
			!record.summary.includes(String(target.title)) || !/依赖|前提|取决于|依靠|depends on|requires/iu.test(record.summary) ||
			/不依赖|无需|无须|不取决于|并非|尚未|does not|[?？]/iu.test(record.summary)) fail('请选择明确写明依赖对象和关系的依据。');
	}
	if(manual && kind==='related') db.prepare('DELETE FROM wiki_unlinked WHERE a=? AND b=?').run(from,to);
	db.prepare(`INSERT INTO wiki_links VALUES(?,?,?,?,?) ON CONFLICT(src,dst,kind) DO UPDATE SET manual=excluded.manual,proof=excluded.proof
		WHERE excluded.manual>wiki_links.manual`).run(from,to,kind,proof??null,Number(manual));
}

// 只记录可逆的结构差异。正文、模型结果和来源内容不进入撤销记录。
const tables = {
	topics: ['id,scope_type,scope_key,object_key,title,aliases,updated,cold,merged_into','id'],
	members:['record_id,topic_id,version','topic_id'], wiki_refs:['topic,record,version,manual','topic'],
	wiki_links:['src,dst,kind,proof,manual','src'],wiki_unlinked:['a,b','a'], wiki_assignment:['record,topic','topic'],
	wiki_labels:['topic,pinned,category,is_index','topic'],topic_usage:['topic_id,task_id,at','topic_id'],
} as const;
type Table=keyof typeof tables;
type Structure=Record<Table,SqliteParameter[][]>;
const names=Object.keys(tables) as Table[];
function snapshot(db:Db,key:string):Structure {
	const out={} as Structure;
	for(const name of names) {
		const [fields,field]=tables[name];
		out[name]=db.prepare('SELECT '+fields+' FROM '+name+' WHERE '+field+' IN (SELECT id FROM topics WHERE scope_key=?) ORDER BY 1,2')
			.all(key).map(r=>Object.values(r) as SqliteParameter[]);
	}
	return out;
}
function restore(db:Db,key:string,before:Structure) {
	const current=snapshot(db,key);
	for(const name of names.slice(1)) {
		db.prepare('DELETE FROM '+name+' WHERE '+tables[name][1]+' IN (SELECT id FROM topics WHERE scope_key=?)').run(key);
	}
	for(const row of current.topics) if(!before.topics.some(r=>r[0]===row[0])) {
		retire(db,String(row[0]),Date.now(),'undo');
		db.prepare('DELETE FROM topics WHERE id=?').run(row[0]!);
	}
	for(const name of names) {
		const fields=tables[name][0].split(',');
		const stmt=db.prepare('INSERT INTO '+name+'('+fields.join()+') VALUES('+fields.map(()=>'?').join()+')'+
			(name==='topics'?' ON CONFLICT(id) DO UPDATE SET '+fields.slice(1).map(f=>f+'=excluded.'+f).join():''));
		for(const values of before[name]) stmt.run(...values);
	}
}

export async function editWiki(rt:MemoryV2Internal,ctx:MemoryV2Context,input:WikiOperation) {
	const workspace=await assertContextWritable(rt,ctx);
	if(ctx.entry && ctx.entry!=='agent' || ctx.conversationKind==='dialog' && ctx.entry==='agent') throw new MemoryV2Error('denied','当前入口不能调整主题。');
	const view=await libraryView(rt,ctx);
	const db=await rt.db.writeDb();
	const {id,edit}=input;
	const target='target' in edit ? edit.target : undefined;
	const visible=new Set(view.topics.map(t=>t.id));
	if(!visible.has(id) || (target && !visible.has(target))) fail();
	return inTransaction(db,()=>{
		actorOf(rt,ctx);
		assertMasterEnabled(db);
		const row=db.prepare('SELECT * FROM topics WHERE id=? AND version=? AND merged_into IS NULL').get(id,input.version)??fail();
		const key=String(row.scope_key);
		if(row.scope_type!=='personal' && (row.scope_type!=='workspace'||key!==workspace)) fail();
		const other=target?db.prepare('SELECT * FROM topics WHERE id=? AND scope_key=? AND scope_type=? AND merged_into IS NULL').get(target,key,String(row.scope_type)):undefined;
		if(target && (!other || target===id)) fail();
		const before=snapshot(db,key);
		const hash=()=>sha256(JSON.stringify([snapshot(db,key),db.prepare('SELECT id,version FROM topics WHERE scope_key=? ORDER BY id').all(key)]));
		const confirm=sha256(JSON.stringify([input.id,input.version,edit,hash(),currentWiki(db,id)?.serial]));
		const members=currentMembers(db,id);
		const affected=new Set([id,...target?[target]:[]]);
		const changes={confirm, source:String(row.title), target:other?String(other.title):undefined,
			members:members.length,targetMembers:target?currentMembers(db,target).length:undefined, links:navigation(db,id,visible), action:undefined as string|undefined, created:undefined as string|undefined};
		if(!input.confirm) return changes;
		if(input.confirm!==confirm) fail();
		const now=rt.now();
		if('title' in edit && (!edit.title.trim() || Array.from(edit.title).length>32 || /[\p{C}｜|]/u.test(edit.title) || !canTransferText(edit.title))) fail('主题名无效。');
		if(edit.kind==='link') addEdge(db,id,edit.target,edit.relation,true,edit.proof);
		if(edit.kind==='unlink') {
			const [a,b]=edit.relation==='related' && id>edit.target ? [edit.target,id]:[id,edit.target];
			db.prepare('DELETE FROM wiki_links WHERE src=? AND dst=? AND kind=?').run(a,b,edit.relation);
			if(edit.relation==='related') db.prepare('INSERT OR IGNORE INTO wiki_unlinked VALUES(?,?)').run(a,b);
		}
		if(edit.kind==='share'||edit.kind==='unshare') {
			const member=members.find(m=>m.record_id===edit.record)??fail();
			if(edit.kind==='share') {
				if(currentMembers(db,edit.target).some(m=>m.record_id===edit.record)||isIndex(db,edit.target)) fail();
				db.prepare('INSERT INTO wiki_refs VALUES(?,?,?,1)').run(edit.target,edit.record,Number(member.version));
			} else db.prepare('DELETE FROM wiki_refs WHERE topic=? AND record=?').run(edit.target,edit.record);
		}
		if(edit.kind==='purpose') {
			if(!wikiStrategies.some(v=>v===edit.purpose)) fail();
			db.prepare('INSERT INTO wiki_labels(topic,category) VALUES(?,?) ON CONFLICT(topic) DO UPDATE SET category=excluded.category').run(id,edit.purpose);
		}
		if(edit.kind==='rename') {
			const aliases=new Set<string>(JSON.parse(String(row.aliases)) as string[]);
			aliases.add(String(row.title));
			db.prepare('UPDATE topics SET title=?,aliases=? WHERE id=?').run(edit.title,JSON.stringify([...aliases]),id);
			db.prepare('INSERT INTO wiki_labels(topic,pinned) VALUES(?,1) ON CONFLICT(topic) DO UPDATE SET pinned=1').run(id);
		}
		if(edit.kind==='split'||edit.kind==='index') {
			const child='T'+randomUUID().replace(/-/gu,'').slice(0,16);
			changes.created=child;
			db.prepare('INSERT INTO topics(id,scope_type,scope_key,object_key,title,updated) VALUES(?,?,?,?,?,?)')
				.run(child,String(row.scope_type),key,topicKey(edit.title)||child,edit.title,now);
			db.prepare('INSERT INTO wiki_labels(topic,pinned,is_index) VALUES(?,1,?)').run(child,Number(edit.kind==='index'));
			if(edit.kind==='index') {
				addEdge(db,child,id,'contains',true);addEdge(db,child,edit.target,'contains',true);
			} else {
				if(!edit.records.length || new Set(edit.records).size!==edit.records.length || edit.records.length>=members.length) fail('拆分后原主题须保留成员。');
				for(const record of edit.records) {
					if(!db.prepare('UPDATE members SET topic_id=? WHERE record_id=? AND topic_id=?').run(child,record,id).changes) fail();
					db.prepare('INSERT OR REPLACE INTO wiki_assignment VALUES(?,?)').run(record,child);
				}
				addEdge(db,id,child,'contains',true);
			}
			affected.add(child);
		}
		if(edit.kind==='merge') {
			const keep=edit.target;
			if(isIndex(db,id)||isIndex(db,keep)) fail();
			const links=db.prepare('SELECT * FROM wiki_links WHERE src=? OR dst=?').all(id,id);
			db.prepare('DELETE FROM wiki_links WHERE src=? OR dst=?').run(id,id);
			db.prepare('UPDATE members SET topic_id=? WHERE topic_id=?').run(keep,id);
			db.prepare('UPDATE wiki_assignment SET topic=? WHERE topic=?').run(keep,id);
			db.prepare('UPDATE OR IGNORE wiki_refs SET topic=? WHERE topic=?').run(keep,id);
			db.prepare('DELETE FROM wiki_refs WHERE topic=? OR (topic=? AND record IN (SELECT record_id FROM members WHERE topic_id=?))').run(id,keep,keep);
			db.prepare('INSERT OR IGNORE INTO topic_usage SELECT ?,task_id,at FROM topic_usage WHERE topic_id=?').run(keep,id);
			db.prepare('DELETE FROM topic_usage WHERE topic_id=?').run(id);
			db.prepare('UPDATE topics SET merged_into=?,version=version+1 WHERE id=? OR merged_into=?').run(keep,id,id);
			db.prepare('DELETE FROM resident.directory WHERE id=?').run(id);
			const aliases=[String(row.title),...JSON.parse(String(row.aliases)) as string[],...JSON.parse(String(other!.aliases)) as string[]];
			db.prepare('UPDATE topics SET aliases=? WHERE id=?').run(JSON.stringify([...new Set(aliases)]),keep);
			db.prepare('INSERT INTO wiki_labels(topic,pinned) VALUES(?,1) ON CONFLICT(topic) DO UPDATE SET pinned=1').run(keep);
			for(const edge of links) {
				const a=edge.src===id?keep:String(edge.src),b=edge.dst===id?keep:String(edge.dst);
				if(a===b) continue;
				addEdge(db,a,b,edge.kind as LinkType,!!edge.manual,typeof edge.proof==='string'?edge.proof:undefined);
				affected.add(a);affected.add(b);
			}
		}
		if(edit.kind==='reject') {
			const page=currentWiki(db,id)?.page??fail();
			const claim=[...page.summary,...page.timeline][edit.position]??fail();
			const versions=new Map(members.map(m=>[String(m.record_id),Number(m.version)]));
			db.prepare('INSERT OR IGNORE INTO wiki_rejected VALUES(?,?)').run(id,rejectedKey(claim.text,claim.ids,versions));
		}
		if(edit.kind==='dismiss') db.prepare("UPDATE wiki_review SET state='dismissed',proposal=NULL WHERE topic=? AND key=? AND state='pending'").run(id,edit.key);
		else db.prepare("UPDATE wiki_review SET state='accepted',proposal=NULL WHERE topic=? AND proposal=? AND state='pending'").run(id,JSON.stringify(edit));
		if(edit.kind==='undo') {
			const op=db.prepare('SELECT * FROM wiki_actions WHERE id=? AND scope=?').get(edit.action,key)??fail();
			if(hash()!==op.after_hash) fail();
			restore(db,key,JSON.parse(String(op.previous)) as Structure);
			for(const topic of before.topics) affected.add(String(topic[0]));
		}
		db.prepare('DELETE FROM wiki_actions WHERE scope=?').run(key);
		for(const tid of affected) {
			const t=db.prepare('SELECT * FROM topics WHERE id=?').get(tid);
			if(!t) continue;
			const recheck=['share','unshare','split','merge','undo','reject'].includes(edit.kind);
			if(recheck) retire(db,tid,now,'structure');
			db.prepare('UPDATE topics SET version=version+1,updated=? WHERE id=?').run(now,tid);
			if(t.merged_into) continue;
			refreshDirectory(db,tid,now);
			if(recheck && currentMembers(db,tid).length) {
				db.prepare('INSERT INTO maintenance_changes(scope_type,scope_key,topic_id,at) VALUES(?,?,?,?)').run(String(row.scope_type),key,tid,now);
			}
		}
		if(!['undo','reject','dismiss'].includes(edit.kind)) {
			changes.action=randomUUID();
			db.prepare('INSERT INTO wiki_actions VALUES(?,?,?,?)').run(changes.action,key,hash(),JSON.stringify(before));
		}
		db.exec('UPDATE executor SET cancelled=1 WHERE owner IS NOT NULL');
		publish(db);
		return changes;
	});
}

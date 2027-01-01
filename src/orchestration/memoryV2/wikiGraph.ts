import { randomUUID } from 'node:crypto';
import type { SqliteDatabase as Db, SqliteParameter } from '../knowledge/sqlite';
import { inTransaction } from './db';
import { type MemoryV2Internal, assertContextWritable, actorOf, assertMasterEnabled } from './internal';
import { MemoryV2Error, type MemoryV2Context, type MemoryV2Record } from './types';
import { libraryView } from './libraryView';
import { currentMembers, refreshDirectory } from './topics';
import { expireWikiJobs, currentWiki, effectiveMembers, hasPolicy, rejectedKey, retire, wikiReady } from './wikiStore';
import { canTransferText } from './materialPolicy';
import { publish } from './pair';
import { wikiStrategies } from './wikiPresentation';
import { fieldValue } from './wikiEvidence';
import { loadRecord } from './rows';
import { sha256 } from './scope';

export type LinkType = 'related'|'contains'|'depends';
export type WikiEdit =
	| {kind:'link'|'unlink'; target:string; relation:LinkType; proof?:string}
	| {kind:'share'|'unshare'; target:string; record:string}
	| {kind:'rename'; title:string}
	| {kind:'purpose'; purpose:string}
	| {kind:'split'; title:string; records:string[]}
	| {kind:'collect'; title:string; target:string; records:string[]}
	| {kind:'index'; title:string; target:string}
	| {kind:'merge'; target:string}
	| {kind:'reject'; position:number}
	| {kind:'dismiss'; key:string}
	| {kind:'undo'; action:string};
export interface WikiOperation {id:string; version:number; edit:WikiEdit; confirm?:string}
type WikiImpact = {
	id:string; before:number; after:number; withdrawn:boolean; redirect?:string;
	removed:WikiLink[]; added:WikiLink[];
	protectedTitle:boolean; assignments:number; tasksBefore:number; tasksAfter:number;
};
export interface WikiLink {id:string; title:string; kind:LinkType; incoming:boolean; version:number}
const fail = (message = '主题或依据已更新，请刷新后重试。'):never => { throw new MemoryV2Error('conflict',message); };

export function isIndex(db:Db,id:string) {
	return wikiReady(db) && !!db.prepare('SELECT 1 FROM wiki_labels WHERE topic=? AND is_index=1').get(id);
}
export function visibleTopics(db:Db,records:readonly MemoryV2Record[]) {
	const allowed=new Map(records.map(r=>[r.id,r.version]));
	const visible=new Set<string>();
	if(!wikiReady(db)) return visible;
	const candidates=new Set<string>();
	const lookup=db.prepare('SELECT topic_id FROM members WHERE record_id=? UNION SELECT topic FROM wiki_refs WHERE record=?');
	for(const id of allowed.keys()) for(const row of lookup.all(id,id)) candidates.add(String(row.topic_id));
	for(const id of candidates) {
		const members=effectiveMembers(db,id);
		if(members.length && members.every(m=>allowed.get(String(m.record_id))===m.version)) visible.add(id);
	}
	// 从可见叶子沿入链回溯。不因冷页而让无可见目标的索引通过。
	const parents=db.prepare(`SELECT src FROM wiki_links JOIN wiki_labels ON topic=src
		JOIN topics t ON t.id=dst AND t.cold=0 AND t.merged_into IS NULL
		JOIN topics o ON o.id=src AND o.scope_type=t.scope_type AND o.scope_key=t.scope_key AND o.merged_into IS NULL
		WHERE kind='contains' AND is_index=1 AND dst=?`);
	for(const id of visible) for(const row of parents.all(id)) visible.add(String(row.src));
	return visible;
}

export function navigation(db:Db,id:string,visible:Set<string>):WikiLink[] {
	if(!visible.has(id)) return [];
	return db.prepare(`SELECT l.*,t.id,t.title,t.version FROM wiki_links l JOIN topics t ON
		t.id=CASE WHEN l.src=? THEN l.dst ELSE l.src END JOIN topics o ON o.id=?
		WHERE (l.src=? OR l.dst=?) AND t.scope_key=o.scope_key AND t.scope_type=o.scope_type
		AND t.merged_into IS NULL AND t.cold=0 ORDER BY kind,t.id`).all(id,id,id,id).flatMap(r=>{
		if(!visible.has(String(r.id)) || !canTransferText(String(r.title))) return [];
		if(r.proof) {
			if(!hasPolicy(db)) return [];
			const proof=db.prepare('SELECT record,version FROM wiki_basis WHERE src=? AND dst=? AND kind=?')
				.get(String(r.src),String(r.dst),String(r.kind));
			if(!proof||proof.record!==r.proof||![r.src,r.dst].some(t=>effectiveMembers(db,String(t)).some(m=>
				m.record_id===r.proof&&m.version===proof.version))) return [];
		}
		if(r.kind==='depends' && !supportsDependency(db,String(r.src),String(r.dst),String(r.proof))) return [];
		return [{id:String(r.id),kind:r.kind as LinkType,title:String(r.title),version:Number(r.version),incoming:r.dst===id && r.kind!=='related'}];
	});
}

function supportsDependency(db:Db,from:string,to:string,proof:string) {
	const record=loadRecord(db,proof);
	if(!record || !effectiveMembers(db,from).some(m=>m.record_id===proof&&m.version===record.version)) return false;
	const title=(id:string)=>{
		const value=db.prepare('SELECT title FROM topics WHERE id=? AND merged_into IS NULL').get(id)?.title;
		return typeof value==='string'?value:'';
	};
	const a=title(from),b=title(to);
	return !!a && !!b && ['依赖','取决于','依靠',' depends on ',' requires '].some(verb=>
		record.summary.trim().replace(/[。.！]$/u,'')===a+verb+b);
}

export function addEdge(db:Db,from:string,to:string,kind:LinkType,manual:boolean,proof?:string) {
	if(from===to || !['related','contains','depends'].includes(kind)) fail('主题不能链接到自身。');
	const ends=db.prepare('SELECT * FROM topics WHERE id IN (?,?) AND merged_into IS NULL').all(from,to);
	if(ends.length!==2 || ends[0]!.scope_key!==ends[1]!.scope_key || ends[0]!.scope_type!==ends[1]!.scope_type) fail();
	if(kind==='related' && from>to) [from,to]=[to,from];
	if(kind==='contains' && db.prepare(`WITH RECURSIVE children(id) AS (SELECT ? UNION SELECT dst FROM wiki_links JOIN children ON children.id=src WHERE kind='contains')
		SELECT 1 FROM children WHERE id=?`).get(to,from)) fail('目录层级不能成环。');
	if(kind==='depends') {
		if(!proof||!supportsDependency(db,from,to,proof)) fail('请选择明确写明两个对象和依赖方向的依据。');
	}
	if(manual && kind==='related') db.prepare('DELETE FROM wiki_unlinked WHERE a=? AND b=?').run(from,to);
	const wrote=db.prepare(`INSERT INTO wiki_links VALUES(?,?,?,?,?) ON CONFLICT(src,dst,kind) DO UPDATE SET manual=excluded.manual,proof=excluded.proof
		WHERE excluded.manual>wiki_links.manual`).run(from,to,kind,proof??null,Number(manual)).changes;
	if(wrote&&proof) {
		const record=loadRecord(db,proof)??fail();
		db.prepare('INSERT OR REPLACE INTO wiki_basis VALUES(?,?,?,?,?)').run(from,to,kind,proof,record.version);
	}
}

// 只记录可逆的结构差异。正文、模型结果和来源内容不进入撤销记录。
const tables = {
	topics: ['id,scope_type,scope_key,object_key,title,aliases,updated,cold,merged_into','id'],
	members:['record_id,topic_id,version','topic_id'], wiki_refs:['topic,record,version,manual','topic'],
	wiki_links:['src,dst,kind,proof,manual','src'],wiki_unlinked:['a,b','a'], wiki_assignment:['record,topic','topic'],
	wiki_labels:['topic,pinned,category,is_index','topic'],wiki_alias:['topic,name,origin','topic'],
	wiki_basis:['src,dst,kind,record,version','src'],topic_usage:['topic_id,task_id,at','topic_id'],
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
// 只持久化变动行。撤销按变更后的行及相关主题的版本做比较，无关页不参与。
type Undo={ids:string[]; remove:Structure; restore:Structure; recheck:boolean};
function difference(a:Structure,b:Structure) {
	const out={} as Structure;
	for(const name of names) {
		const keep=new Set(b[name].map(row=>JSON.stringify(row)));
		out[name]=a[name].filter(row=>!keep.has(JSON.stringify(row)));
	}
	return out;
}
function restore(db:Db,change:Undo,now:number) {
	for(const name of names.slice(1).reverse()) {
		const where=tables[name][0].split(',').map(f=>f+' IS ?').join(' AND ');
		const stmt=db.prepare('DELETE FROM '+name+' WHERE '+where);
		for(const row of change.remove[name]) if(!stmt.run(...row).changes) fail();
	}
	for(const row of change.remove.topics) if(!change.restore.topics.some(r=>r[0]===row[0])) {
		retire(db,String(row[0]),now,'undo');
		db.prepare('DELETE FROM resident.directory WHERE id=?').run(row[0]!);
		db.prepare('DELETE FROM topic_usage WHERE topic_id=?').run(row[0]!);
		db.prepare('DELETE FROM topics WHERE id=?').run(row[0]!);
	}
	for(const name of names) {
		const fields=tables[name][0].split(',');
		const stmt=db.prepare('INSERT INTO '+name+'('+fields.join()+') VALUES('+fields.map(()=>'?').join()+')'+
			(name==='topics'?' ON CONFLICT(id) DO UPDATE SET '+fields.slice(1).map(f=>f+'=excluded.'+f).join():''));
		for(const values of change.restore[name]) stmt.run(...values);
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
		const affected=new Set([id,...target?[target]:[]]);
		const visibleSource=view.topics.find(t=>t.id===id)??fail();
		// 合成新页只能使用实时重新计算的建议，不能从过期表单换入任意来源。
		if(edit.kind==='unlink'&&edit.proof&&!visibleSource.proposals.some(p=>p.edit.kind==='unlink'&&JSON.stringify(p.edit)===JSON.stringify(edit))) fail();
		if(edit.kind==='collect'&&!visibleSource.proposals.some(p=>p.edit.kind==='collect'&&JSON.stringify(p.edit)===JSON.stringify(edit))) fail();
		const members=currentMembers(db,id);
		if(visibleSource.members.length!==members.length || (target && view.topics.find(t=>t.id===target)?.members.length!==currentMembers(db,target).length))
			fail('存在暂不可核实的成员，请核对来源后再调整。');
		const impacts=new Set(affected);
		const links=[...navigation(db,id,visible),...target?navigation(db,target,visible):[]];
		for(const link of links) impacts.add(link.id);
		// 合并既改变任务计数，也压平所有旧号。确认必须对应用户看到的同一组保护信息与使用记录。
		const usage=(t:string)=>db.prepare('SELECT task_id,at FROM topic_usage WHERE topic_id=? ORDER BY task_id').all(t);
		const protection=(t:string)=>({
			title:!!db.prepare('SELECT 1 FROM wiki_labels WHERE topic=? AND pinned=1').get(t),
			assignments:db.prepare('SELECT record FROM wiki_assignment WHERE topic=? ORDER BY record').all(t),
			shared:db.prepare('SELECT record FROM wiki_refs WHERE topic=? AND manual=1 ORDER BY record').all(t),
		});
		const oldIds=(t:string)=>db.prepare('SELECT id,version FROM topics WHERE merged_into=? ORDER BY id').all(t);
		const hash=(ids:string[])=>sha256(JSON.stringify(ids.sort().map(t=>[
			t,db.prepare('SELECT version,merged_into FROM topics WHERE id=? AND scope_key=?').get(t,key),
			protection(t),oldIds(t),usage(t),currentMembers(db,t),db.prepare('SELECT * FROM wiki_links WHERE src=? OR dst=? ORDER BY src,dst,kind').all(t,t),
		])));
		const prior=new Map(view.topics.map(t=>[t.id,t]));
		const permitted=new Set(view.topics.flatMap(t=>t.members.map(m=>m.id)));
		const confirm=sha256(JSON.stringify([input.id,input.version,edit,hash([...impacts]),
			[...impacts].sort().map(t=>[t,currentWiki(db,t)?.serial])]));
		const primary=db.prepare('SELECT record_id FROM members WHERE topic_id=? ORDER BY record_id').all(id).map(m=>String(m.record_id));
		const moved=edit.kind==='split'?edit.records:edit.kind==='merge'?primary:[];
		const fields=new Map<string,Map<string,string[]>>();
		if(edit.kind==='merge') for(const member of [...visibleSource.members,...prior.get(edit.target)!.members]) {
			const parsed=fieldValue(member.summary,member.conditions);
			if(!parsed) continue;
			const byValue=fields.get(parsed.key)??new Map<string,string[]>();
			byValue.set(parsed.value,[...byValue.get(parsed.value)??[],member.id]);
			fields.set(parsed.key,byValue);
		}
		const conflicts=[...new Set([...fields.values()].filter(group=>group.size>1).flatMap(group=>[...group.values()].flat()))];
		const changes={confirm,conflicts,redirected:edit.kind==='merge'?oldIds(id).map(r=>String(r.id)):[], source:String(row.title), target:other?String(other.title):undefined,
			members:members.length,targetMembers:target?currentMembers(db,target).length:undefined, links,
			primary,shared:members.length-primary.length,moved,remaining:primary.filter(m=>!moved.includes(m)),
			aliases:JSON.parse(String(row.aliases)) as string[],redirect:edit.kind==='merge'?target:undefined,
			action:undefined as string|undefined, created:undefined as string|undefined,impact:[] as WikiImpact[]};
		if(input.confirm && input.confirm!==confirm) fail();
		// 预览执行相同的结构校验、撤页和连边规则，读取差异后在同一事务内回滚。
		// 预览期间不发布、不写撤销记录、不取消任务，也不触发模型或计入阅读。
		if(!input.confirm) db.exec('SAVEPOINT wiki_preview');
		let recheck=['share','unshare','split','merge','reject'].includes(edit.kind);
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
			db.prepare("INSERT OR IGNORE INTO wiki_alias VALUES(?,?,'rename')").run(id,String(row.title));
			db.prepare('UPDATE topics SET title=?,aliases=? WHERE id=?').run(edit.title,JSON.stringify([...aliases]),id);
			db.prepare('INSERT INTO wiki_labels(topic,pinned) VALUES(?,1) ON CONFLICT(topic) DO UPDATE SET pinned=1').run(id);
		}
		if(edit.kind==='split'||edit.kind==='index'||edit.kind==='collect') {
			const child='T'+sha256('wiki-create:'+confirm).slice(0,16);
			changes.created=child;
			db.prepare('INSERT INTO topics(id,scope_type,scope_key,object_key,title,updated) VALUES(?,?,?,?,?,?)')
				.run(child,String(row.scope_type),key,edit.kind+':'+child,edit.title,now);
			db.prepare('INSERT INTO wiki_labels(topic,pinned,is_index) VALUES(?,1,?)').run(child,Number(edit.kind==='index'));
			if(edit.kind==='index') {
				addEdge(db,child,id,'contains',true);addEdge(db,child,edit.target,'contains',true);
			} else if(edit.kind==='collect') {
				const source=[id,edit.target];
				for(const [n,record] of edit.records.entries()) {
					const origin=source[n]??fail();
					const member=currentMembers(db,origin).find(m=>m.record_id===record)??fail();
					db.prepare('INSERT INTO wiki_refs VALUES(?,?,?,1)').run(child,record,Number(member.version));
					addEdge(db,child,origin,'related',true,record);
				}
				db.prepare('INSERT INTO maintenance_changes(scope_type,scope_key,topic_id,at) VALUES(?,?,?,?)').run(String(row.scope_type),key,child,now);
			} else {
				if(!edit.records.length || new Set(edit.records).size!==edit.records.length || edit.records.length>=primary.length) fail('拆分后原主题须保留成员。');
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
			db.prepare('INSERT INTO topic_usage SELECT ?,task_id,at FROM topic_usage WHERE topic_id=? ON CONFLICT(topic_id,task_id) DO UPDATE SET at=max(at,excluded.at)').run(keep,id);
			db.prepare('DELETE FROM topic_usage WHERE topic_id=?').run(id);
			db.prepare('UPDATE topics SET merged_into=?,version=version+1 WHERE id=? OR merged_into=?').run(keep,id,id);
			db.prepare('DELETE FROM resident.directory WHERE id=?').run(id);
			db.prepare("INSERT OR IGNORE INTO wiki_alias VALUES(?,?,'merge')").run(keep,String(row.title));
			db.prepare('INSERT OR IGNORE INTO wiki_alias SELECT ?,name,origin FROM wiki_alias WHERE topic=?').run(keep,id);
			for(const removed of db.prepare('SELECT a,b FROM wiki_unlinked WHERE a=? OR b=?').all(id,id)) {
				const peer=String(removed.a===id?removed.b:removed.a);
				if(peer!==keep) db.prepare('INSERT OR IGNORE INTO wiki_unlinked VALUES(?,?)').run(...[keep,peer].sort());
			}
			const aliases=[String(row.title),...JSON.parse(String(row.aliases)) as string[],...JSON.parse(String(other!.aliases)) as string[]];
			db.prepare('UPDATE topics SET aliases=? WHERE id=?').run(JSON.stringify([...new Set(aliases)]),keep);
			db.prepare('INSERT INTO wiki_labels(topic,pinned) VALUES(?,1) ON CONFLICT(topic) DO UPDATE SET pinned=1').run(keep);
			for(const edge of links) {
				const a=edge.src===id?keep:String(edge.src),b=edge.dst===id?keep:String(edge.dst);
				if(a===b || edge.kind==='depends' && !supportsDependency(db,a,b,String(edge.proof))) continue;
				if(edge.kind==='related'&&!edge.manual&&db.prepare('SELECT 1 FROM wiki_unlinked WHERE a=? AND b=?').get(...[a,b].sort())) continue;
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
		if(edit.kind==='dismiss') {
			if(!visibleSource.proposals.some(p=>p.key===edit.key)) fail();
			db.prepare("INSERT OR REPLACE INTO wiki_review VALUES(?,?,'dismissed',NULL)").run(id,edit.key);
		}
		else db.prepare("UPDATE wiki_review SET state='accepted',proposal=NULL WHERE topic=? AND proposal=? AND state='pending'").run(id,JSON.stringify(edit));
		if(edit.kind==='undo') {
			const op=db.prepare('SELECT * FROM wiki_actions WHERE id=? AND scope=?').get(edit.action,key)??fail();
			const inverse=JSON.parse(String(op.previous)) as Undo;
			if(!inverse.ids?.includes(id)||hash(inverse.ids)!==op.after_hash) fail();
			affected.clear();
			for(const tid of inverse.ids) affected.add(tid);
			recheck=inverse.recheck;
			restore(db,inverse,now);
		}
		db.prepare('DELETE FROM wiki_actions WHERE scope=?').run(key);
		for(const tid of affected) {
			const t=db.prepare('SELECT * FROM topics WHERE id=?').get(tid);
			if(!t) continue;
			for(const edge of db.prepare("SELECT * FROM wiki_links WHERE kind='depends' AND (src=? OR dst=?)").all(tid,tid)) {
				if(!supportsDependency(db,String(edge.src),String(edge.dst),String(edge.proof)))
					db.prepare("DELETE FROM wiki_links WHERE kind='depends' AND src=? AND dst=?").run(String(edge.src),String(edge.dst));
			}
			if(recheck) retire(db,tid,now,'structure');
			db.prepare('UPDATE topics SET version=version+1,updated=? WHERE id=?').run(now,tid);
			if(t.merged_into) continue;
			refreshDirectory(db,tid,now);
			if(recheck && currentMembers(db,tid).length) {
				db.prepare('INSERT INTO maintenance_changes(scope_type,scope_key,topic_id,at) VALUES(?,?,?,?)').run(String(row.scope_type),key,tid,now);
			}
		}
		const allowed=new Set(visible);
		if(changes.created) allowed.add(changes.created);
		// 撤销合并时重新出现的旧页也必须由当前可读成员支持。
		if(edit.kind==='undo') {
			for(const tid of affected) if(!visible.has(tid)&&currentMembers(db,tid).some(m=>permitted.has(String(m.record_id)))) allowed.add(tid);
		}
		const absent=(xs:WikiLink[],ys:WikiLink[])=>xs.filter(x=>!ys.some(y=>x.id===y.id&&x.kind===y.kind&&x.incoming===y.incoming));
		for(const tid of [...affected].sort()) {
			if(!allowed.has(tid)) continue;
			const orig=prior.get(tid);
			const originalLinks=orig?.links??[];
			const topic=db.prepare('SELECT merged_into FROM topics WHERE id=?').get(tid);
			const redirect=typeof topic?.merged_into==='string'&&allowed.has(topic.merged_into)?topic.merged_into:undefined;
			const nextLinks=topic&&!redirect?navigation(db,tid,allowed):[];
			const movedTo=topic&&!redirect?currentMembers(db,tid):[];
			const protectedTitle=before.wiki_labels.some(r=>r[0]===tid&&r[1]===1);
			const assignments=before.wiki_assignment.filter(r=>r[1]===tid).length+before.wiki_refs.filter(r=>r[0]===tid&&r[3]===1).length;
			changes.impact.push({id:tid,protectedTitle,assignments,tasksBefore:before.topic_usage.filter(r=>r[0]===tid).length,tasksAfter:usage(tid).length,
				before:orig?.members.length??0,after:movedTo.filter(m=>permitted.has(String(m.record_id))).length,
				withdrawn:!!orig?.page&&!currentWiki(db,tid),redirect,
				removed:absent(originalLinks,nextLinks),added:absent(nextLinks,originalLinks)});
		}
		if(!input.confirm) {
			db.exec('ROLLBACK TO wiki_preview; RELEASE wiki_preview');
			return changes;
		}
		if(!['undo','reject','dismiss'].includes(edit.kind)) {
			changes.action=randomUUID();
			const after=snapshot(db,key);
			const inverse:Undo={ids:[...affected],remove:difference(after,before),restore:difference(before,after),recheck};
			db.prepare('INSERT INTO wiki_actions VALUES(?,?,?,?)').run(changes.action,key,hash(inverse.ids),JSON.stringify(inverse));
		}
		expireWikiJobs(db,[...affected],now);
		publish(db);
		return changes;
	});
}

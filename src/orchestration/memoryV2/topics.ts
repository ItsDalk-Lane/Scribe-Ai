import { currentWiki, memberVersions, retire, wikiReady } from './wikiStore';
import {rowString} from './rows';
import { randomUUID } from 'node:crypto';
import type { SqliteDatabase as Db } from '../knowledge/sqlite';
import { canTransferRecord, canTransferText } from './materialPolicy';
import { loadRecord } from './rows';
import { isEffectiveRecord } from './rules';
import type { MemoryV2Record } from './types';
import { sha256 } from './scope';
import {publish} from './pair';

export const day=86400000;
export const topicKey=(text:string)=>text.normalize('NFKC').toLowerCase().replace(/[\s，。；、！？,!?：:]/gu,'');
const clean=(text:string)=>text.replace(/[\p{C}\p{Zl}\p{Zp}｜|]/gu,' ').trim();
export function topicLabel(r:MemoryV2Record) {
	const value=clean(r.topic || r.subject || (r.title!==r.body && r.title!==r.summary?r.title:'') ||
		r.summary.split(/[，,：:。；;\n]|(?:应当|需要|必须|默认|优先|先列|使用|改为)/u)[0] || r.kind);
	return Array.from(value).slice(0,32).join('') || r.kind;
}

export const currentMembers=memberVersions;

export function topicFor(db:Db,id:string) {
	const row=db.prepare('SELECT * FROM topics WHERE id=?').get(id);
	if (!row?.merged_into) return row;
	return db.prepare('SELECT * FROM topics WHERE id=? AND merged_into IS NULL').get(rowString(row,'merged_into'));
}

function identify(db:Db,r:MemoryV2Record,now:number) {
	const title=topicLabel(r);
	const object=topicKey(r.subject || title) || r.id;
	const {type,key}=r.scope;
	const old=db.prepare('SELECT * FROM topics WHERE scope_type=? AND scope_key=? AND object_key=?').get(type,key,object);
	if (old) return String(old.merged_into ?? old.id);

	const id='T'+randomUUID().replace(/-/gu,'').slice(0,16);
	db.prepare('INSERT INTO topics(id,scope_type,scope_key,object_key,title,updated) VALUES(?,?,?,?,?,?)').run(id,type,key,object,title,now);
	return id;
}

// 兼容按标签提交的整理请求。一个标签命中多个独立对象时只建立引用集合，保留各自的主归属。
export function topicByLabel(db:Db,type:string,key:string,title:string,now:number) {
	if(!title.trim()||!canTransferText(title)||Array.from(title).length>60) return;
	const rows=db.prepare(`SELECT r.id,r.current_version,m.topic_id FROM records r JOIN members m ON r.id=m.record_id
		JOIN topics t ON t.id=m.topic_id WHERE r.scope_type=? AND r.scope_key=? AND (r.topic=? OR r.subject=? OR t.title=?)`)
		.all(type,key,title,title,title);
	const exact=db.prepare('SELECT id FROM topics WHERE scope_type=? AND scope_key=? AND title=? AND merged_into IS NULL').all(type,key,title);
	if(exact.length===1 && rows.every(r=>r.topic_id===exact[0]!.id)) return String(exact[0]!.id);
	if(!rows.length) return;
	const object='label:'+sha256(title);
	const prior=db.prepare('SELECT id,merged_into FROM topics WHERE scope_type=? AND scope_key=? AND object_key=?').get(type,key,object);
	if(prior?.merged_into) return;
	const id=prior?String(prior.id):'T'+randomUUID().replace(/-/gu,'').slice(0,16);
	if(!prior) {
		db.prepare('INSERT INTO topics(id,scope_type,scope_key,object_key,title,updated) VALUES(?,?,?,?,?,?)').run(id,type,key,object,title,now);
		db.prepare('INSERT INTO wiki_labels(topic,pinned) VALUES(?,1)').run(id);
	}
	const insert=db.prepare('INSERT OR IGNORE INTO wiki_refs VALUES(?,?,?,0)');
	let added=0;
	for(const r of rows) added+=Number(insert.run(id,String(r.id),Number(r.current_version)).changes);
	if(added) {refreshDirectory(db,id,now,true);publish(db);}
	return id;
}

export function refreshDirectory(db:Db,id:string,now:number,changed=false) {
	const topic=topicFor(db,id);
	if (changed) retire(db,id,now,'inputs');
	const records=currentMembers(db,id).flatMap(row=>{
		const record=loadRecord(db,String(row.record_id));
		return record && record.version===row.version && isEffectiveRecord(record,now) && canTransferRecord(record)?[record]:[];
	});
	const label=wikiReady(db)?db.prepare('SELECT * FROM wiki_labels WHERE topic=?').get(id):undefined;
	if(topic && topic.id===id && label?.is_index && db.prepare("SELECT 1 FROM wiki_links WHERE src=? AND kind='contains'").get(id)) {
		if(topic.cold) { db.prepare('DELETE FROM resident.directory WHERE id=?').run(id);return; }
		db.prepare('INSERT OR REPLACE INTO resident.directory(id,scope_type,scope_key,line,version,updated,provisional,tier) VALUES(?,?,?,?,?,?,0,3)')
			.run(id,String(topic.scope_type),String(topic.scope_key),[topic.title,'主题索引',new Date(Number(topic.updated)).toISOString().slice(0,10),id].join('｜'),Number(topic.version),Number(topic.updated));
		return;
	}
	if (!topic || !records.length || topic.id!==id) {
		db.prepare('DELETE FROM resident.directory WHERE id=?').run(id);
		if (!records.length && topic?.id===id && !topic.merged_into && !currentMembers(db,id).length) {
			db.prepare('DELETE FROM topics WHERE id=?').run(id);
			db.prepare('DELETE FROM topic_usage WHERE topic_id=?').run(id);
		}
		return;
	}
	const first=records[0]!;
	const aliases=[...new Set(records.flatMap(r=>[r.subject,r.topic,topicLabel(r)]).filter((s):s is string=>!!s && canTransferText(s)).map(clean))];
	const title=label?.pinned ? String(topic.title):topicLabel(first);
	if (changed) {
		db.prepare('UPDATE topics SET version=version+1,aliases=?,title=?,updated=?,states=NULL,body=NULL WHERE id=?')
			.run(JSON.stringify(aliases),title,now,id);
	}
	if (topic.cold) {db.prepare('DELETE FROM resident.directory WHERE id=?').run(id);return;}
	const updated=changed?now:Number(topic.updated);
	const version=Number(topic.version)+Number(changed);
	const method=records.some(r=>r.kind==='experience'||/方法|指南|手册|步骤|参考|避坑/u.test(r.title));
	const trigger=method?'查阅操作方法与注意事项':'核对相关约定与最新进展';
	const line=[title,trigger,new Date(updated).toISOString().slice(0,10),id].join('｜');
	const stats=db.prepare('SELECT count(*) AS n,max(at) AS recent FROM topic_usage WHERE topic_id=? AND at>=?').get(id,now-30*day)!;
	const uses=Number(stats.n);
	const tier=uses>=2 || records.some(r=>/进行中|正在推进/u.test(r.summary)) ? 1 : method ? 2 : 3;
	db.prepare(`INSERT INTO resident.directory(id,scope_type,scope_key,line,version,updated,provisional,tier,last_used,uses)
		VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET line=excluded.line,version=excluded.version,
		updated=excluded.updated,provisional=excluded.provisional,tier=excluded.tier,uses=excluded.uses,
		last_used=coalesce(excluded.last_used,directory.last_used)
		WHERE line<>excluded.line OR version<>excluded.version OR provisional<>excluded.provisional
		OR tier<>excluded.tier OR uses<>excluded.uses OR (excluded.last_used IS NOT NULL AND last_used IS NOT excluded.last_used)`).run(id,first.scope.type,first.scope.key,line,version,updated,
		changed || !currentWiki(db,id)?1:0,tier,stats.recent==null?null:Number(stats.recent),uses);
}

export function reconcileTopics(db:Db,ids:string[],now:number) {
	const touched=new Set<string>();
	for (const id of ids) {
		if(wikiReady(db)) {
			db.prepare('DELETE FROM wiki_actions WHERE scope IN (SELECT scope_key FROM topics JOIN wiki_members ON topics.id=topic_id WHERE record_id=?)').run(id);
			db.prepare('DELETE FROM wiki_links WHERE proof=?').run(id);
			db.prepare('DELETE FROM wiki_outline WHERE record=?').run(id);
		}
		const old=db.prepare('SELECT t.* FROM topics t JOIN members m ON m.topic_id=t.id WHERE record_id=?').get(id);
		const r=loadRecord(db,id);
		const active=r && r.verification==='ok' && r.status==='active' && r.kind!=='task';
		const assigned=wikiReady(db)?db.prepare('SELECT topic FROM wiki_assignment WHERE record=?').get(id):undefined;
		const next=active?(assigned?String(assigned.topic):identify(db,r,now)):undefined;
		if(active && wikiReady(db)) {
			// 新的获准成员可唤醒同范围、同对象和同字段的待办。仅排队，提交仍经逐项核对。
			if(canTransferRecord(r) && isEffectiveRecord(r,now)) for(const gap of db.prepare(`SELECT t.id,t.title,g.question FROM wiki_gaps g JOIN topics t
				ON g.topic=t.id WHERE state='waiting' AND t.scope_key=? AND t.scope_type=? AND t.cold=0 AND t.merged_into IS NULL`)
				.all(r.scope.key,r.scope.type)) {
				if(gap.id===next || !r.summary.includes(String(gap.title)) || !r.summary.includes(String(gap.question).split('是否')[0]!)) continue;
				db.prepare('INSERT INTO maintenance_changes(scope_type,scope_key,topic_id,record_id,at) VALUES(?,?,?,?,?)')
					.run(r.scope.type,r.scope.key,String(gap.id),id,now);
				db.prepare("INSERT OR IGNORE INTO wiki_review VALUES(?,'evidence','queued',NULL)").run(String(gap.id));
			}
			for(const name of new Set([r.topic,r.subject])) if(name) db.prepare(`INSERT OR IGNORE INTO wiki_refs
				SELECT id,?,?,0 FROM topics WHERE scope_type=? AND scope_key=? AND object_key=? AND title=? AND merged_into IS NULL`)
				.run(id,r.version,r.scope.type,r.scope.key,'label:'+sha256(name),name);
		}
		const extra=wikiReady(db)?db.prepare('SELECT topic FROM wiki_refs WHERE record=?').all(id).map(row=>String(row.topic)):[];
		if (extra.length) {
			if (active) db.prepare('UPDATE wiki_refs SET version=? WHERE record=?').run(r.version,id);
			else db.prepare('DELETE FROM wiki_refs WHERE record=?').run(id);
		}
		db.prepare('DELETE FROM members WHERE record_id=?').run(id);
		if (next && r) {
			db.prepare('INSERT INTO members VALUES(?,?,?)').run(id,next,r.version);
			db.prepare('UPDATE topics SET cold=0 WHERE id=?').run(next);
		}
		for(const tid of new Set([old?.id,next,...extra])) {
			if(typeof tid!=='string'||!tid) continue;
			const topic=topicFor(db,String(tid));
			if(!topic) continue;
			const type=String(topic.scope_type),key=String(topic.scope_key);
			db.prepare('INSERT OR IGNORE INTO checkpoints(scope_type,scope_key,periodic) VALUES(?,?,?)').run(type,key,now);
			const sources=next===tid?db.prepare(`SELECT DISTINCT s.independence_key FROM record_sources rs JOIN sources s ON s.id=rs.source_id
				WHERE rs.record_id=? AND rs.version=? AND s.status='active' AND s.task_id IS NOT NULL
				AND NOT EXISTS(SELECT 1 FROM maintenance_changes c WHERE c.task_id=s.independence_key AND c.record_id=?)`).all(id,r!.version,id):[];
			for (const src of sources.length?sources:[undefined]) {
				db.prepare('INSERT INTO maintenance_changes(scope_type,scope_key,topic_id,record_id,task_id,at) VALUES(?,?,?,?,?,?)')
					.run(type,key,String(tid),id,src?String(src.independence_key):null,now);
			}
			touched.add(String(tid));
		}
	}
	for(const id of touched) refreshDirectory(db,id,now,true);
	if(wikiReady(db)) for(const row of db.prepare("SELECT topic FROM wiki_labels WHERE is_index=1 AND NOT EXISTS(SELECT 1 FROM wiki_links WHERE src=topic AND kind='contains')").all())
		refreshDirectory(db,String(row.topic),now);
}

export function repairTopics(db:Db,now:number) {
	const start=db.prepare('SELECT total_changes() AS n').get()?.n;
	db.exec(`DELETE FROM members WHERE NOT EXISTS (SELECT 1 FROM records r WHERE r.id=members.record_id
		AND r.status='active' AND r.verification='ok' AND r.kind!='task')`);
	const missing=db.prepare(`SELECT r.id FROM records r LEFT JOIN members m ON m.record_id=r.id LEFT JOIN topics t ON t.id=m.topic_id
		WHERE r.status='active' AND r.verification='ok' AND r.kind!='task' AND (t.id IS NULL OR m.version<>r.current_version)`).all();
	reconcileTopics(db,missing.map(row=>String(row.id)),now);
	db.exec('DELETE FROM resident.directory WHERE id NOT IN (SELECT id FROM topics WHERE cold=0 AND merged_into IS NULL)');
	for(const row of db.prepare('SELECT id FROM topics WHERE merged_into IS NULL').all()) refreshDirectory(db,String(row.id),now);
	if(db.prepare('SELECT total_changes() AS n').get()?.n!==start) publish(db);
}


export function recordUse(db:Db,recordId:string,taskId:string,now:number) {
	db.prepare(`UPDATE resident.rules SET triggered=? WHERE deleted=0 AND (record_id=? OR (channel='observed' AND EXISTS (
		SELECT 1 FROM habit_proofs p JOIN json_each(rules.evidence) e ON p.source_id=e.value WHERE p.record_id=?
	)))`).run(now,recordId,recordId);
	const member=/^T[a-f0-9]{16}$/u.test(recordId)?db.prepare('SELECT id AS topic_id FROM topics WHERE id=? AND merged_into IS NULL').get(recordId)
		:db.prepare('SELECT topic_id FROM members WHERE record_id=?').get(recordId);
	if (!member || !taskId) return;
	const id=String(member.topic_id);
	const added=db.prepare('INSERT OR IGNORE INTO topic_usage VALUES(?,?,?)').run(id,sha256(taskId),now).changes;
	if(!added && !topicFor(db,id)?.cold) return;
	db.prepare('UPDATE topics SET cold=0 WHERE id=?').run(id);
	refreshDirectory(db,id,now);
	publish(db);
}

export function topicSignals(db:Db,visible:readonly MemoryV2Record[],query:string) {
	const result=new Map<string,number>();
	const ids=new Set(visible.map(r=>r.id));
	const normalized=topicKey(query);
	if(!normalized) return result;
	for(const row of db.prepare('SELECT id,title,aliases FROM topics WHERE cold=0 AND merged_into IS NULL').all()) {
		const aliases=(JSON.parse(rowString(row,'aliases')||'[]') as string[]).concat(String(row.title),String(row.id));
		const hit=aliases.some(alias=>topicKey(alias).length>=2 && normalized.includes(topicKey(alias)));
		const members=currentMembers(db,String(row.id));
		if(!members.length || !members.every(m=>ids.has(String(m.record_id)))) continue;
		const revision=currentWiki(db,String(row.id));
		if(!hit) {
			if(normalized.length<2 || !revision) continue;
			for(const c of [...revision.page.summary,...revision.page.timeline]) {
				if(topicKey(c.text).includes(normalized)) for(const id of c.ids) result.set(id,Math.max(result.get(id)??0,2));
			}
			continue;
		}
		const weight=revision ? 4 : 3;
		for(const member of members) result.set(String(member.record_id),Math.max(result.get(String(member.record_id))??0,weight));
	}
	return result;
}

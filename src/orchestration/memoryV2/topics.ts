import { currentWiki, memberVersions, hasPolicy, retire, wikiReady, wikiNow } from './wikiStore';
import { counterKeys } from './wikiEvidence';
import {fixedRead,rowString} from './rows';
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
	if (old) {
		const match=topicFor(db,String(old.id));
		if(match && match.scope_key===key && match.scope_type===type &&
			(!hasPolicy(db)||!db.prepare('SELECT 1 FROM wiki_labels WHERE topic=? AND is_index=1').get(String(match.id)))) return String(match.id);
		// 释放悬空名字。历史编号不能指向后来新建的同名事实。
		db.prepare("UPDATE topics SET object_key='retired:'||id WHERE id=?").run(String(old.id));
	}

	const id='T'+randomUUID().replace(/-/gu,'').slice(0,16);
	db.prepare('INSERT INTO topics(id,scope_type,scope_key,object_key,title,updated) VALUES(?,?,?,?,?,?)').run(id,type,key,object,title,now);
	return id;
}

// 标题只用于解析唯一的已有主题，绝不据此创建新的归属。
export function topicByLabel(db:Db,type:string,key:string,title:string) {
	if(!title.trim()||!canTransferText(title)||Array.from(title).length>60) return;
	const exact=db.prepare('SELECT id FROM topics WHERE scope_type=? AND scope_key=? AND title=? AND merged_into IS NULL').all(type,key,title);
	return exact.length===1?String(exact[0]!.id):undefined;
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
			db.prepare('DELETE FROM topics WHERE merged_into=?').run(id);
			db.prepare('DELETE FROM topics WHERE id=?').run(id);
			db.prepare('DELETE FROM topic_usage WHERE topic_id=?').run(id);
		}
		return;
	}
	const primary=new Set(db.prepare('SELECT record_id FROM members WHERE topic_id=?').all(id).map(m=>m.record_id));
	const own=records.filter(r=>primary.has(r.id));
	// 附加引用的编号排序不能改写主主题的标题或成为该页的永久别名。
	const first=own[0]??records[0]!;
	const aliases=[...new Set(own.flatMap(r=>[r.subject,r.topic,topicLabel(r)]).filter((s):s is string=>!!s && canTransferText(s)).map(clean))];
	if(hasPolicy(db)) for(const a of db.prepare('SELECT name FROM wiki_alias WHERE topic=? ORDER BY name').all(id))
		if(!aliases.includes(String(a.name)) && canTransferText(String(a.name))) aliases.push(String(a.name));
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

export function reconcileTopics(db:Db,ids:string[],now:number,boundaries?:ReadonlyMap<string,number>) {
	const touched=new Set<string>();
	const keys=new Map<string,Set<string>>();
	for (const id of ids) {
		if(wikiReady(db)) {
			db.prepare('DELETE FROM wiki_actions WHERE EXISTS(SELECT 1 FROM wiki_members m WHERE m.record_id=? AND instr(previous,m.topic_id)>0)').run(id);
			db.prepare('DELETE FROM wiki_links WHERE proof=?').run(id);
			db.prepare('DELETE FROM wiki_outline WHERE record=?').run(id);
		}
		const old=db.prepare('SELECT t.* FROM topics t JOIN members m ON m.topic_id=t.id WHERE record_id=?').get(id);
		const r=loadRecord(db,id);
		const active=r && r.verification==='ok' && r.status==='active' && r.kind!=='task';
		if(hasPolicy(db)) {
			db.prepare('DELETE FROM wiki_wake WHERE record=?').run(id);
			if(r) {
				const fields=keys.get(r.scope.key)??new Set<string>();
				for(const key of counterKeys(r.summary,r.conditions)) fields.add(key);
				if(fields.size) keys.set(r.scope.key,fields);
				for(const dep of db.prepare("SELECT topic FROM wiki_support WHERE role='counter' AND record=?").all(id))
					touched.add(String(dep.topic));
			}
			const at=active?[r.validity.from,r.validity.until].find(v=>v!==undefined&&v>now):undefined;
			if(at!==undefined) db.prepare('INSERT INTO wiki_wake VALUES(?,?)').run(id,at);
		}
		const assigned=wikiReady(db)?db.prepare(`SELECT a.topic FROM wiki_assignment a JOIN topics t ON a.topic=t.id
			JOIN records r ON r.id=a.record AND t.scope_type=r.scope_type AND r.scope_key=t.scope_key
			WHERE a.record=? AND t.merged_into IS NULL AND NOT EXISTS(SELECT 1 FROM wiki_labels WHERE topic=a.topic AND is_index=1)`).get(id):undefined;
		const next=active?(assigned?String(assigned.topic):identify(db,r,now)):undefined;
		if(active && wikiReady(db)) {
			// 新的获准成员可唤醒同范围、同对象和同字段的待办。仅排队，提交仍经逐项核对。
			if(canTransferRecord(r) && isEffectiveRecord(r,now)) for(const gap of db.prepare(`SELECT t.id,t.title,g.question FROM wiki_gaps g JOIN topics t
				ON g.topic=t.id WHERE t.scope_key=? AND t.scope_type=? AND t.cold=0 AND t.merged_into IS NULL`)
				.all(r.scope.key,r.scope.type)) {
				if(gap.id===next || !r.summary.includes(String(gap.title)) || !r.summary.includes(String(gap.question).split('是否')[0]!)) continue;
				db.prepare('INSERT INTO maintenance_changes(scope_type,scope_key,topic_id,record_id,at) VALUES(?,?,?,?,?)')
					.run(r.scope.type,r.scope.key,String(gap.id),id,now);
				db.prepare("INSERT OR IGNORE INTO wiki_review VALUES(?,'evidence','queued',NULL)").run(String(gap.id));
				touched.add(String(gap.id));
			}

		}
		const extra=wikiReady(db)?db.prepare('SELECT topic FROM wiki_refs WHERE record=?').all(id).map(row=>String(row.topic)):[];
		if (extra.length) {
			if (active) {
				db.prepare('DELETE FROM wiki_refs WHERE topic=? AND record=?').run(next??null,id);
				db.prepare('UPDATE wiki_refs SET version=? WHERE record=?').run(r.version,id);
			}
			else if(!(r?.status==='active' && r.verification==='pending' && hasPolicy(db) &&
				db.prepare("SELECT 1 FROM wiki_sources WHERE record=? AND state='temporary'").get(id))) {
				// 暂停只从生效集合退出。撤权、停用或遗忘时清除登记，重新授权不得复活旧的附加引用。
				db.prepare('DELETE FROM wiki_refs WHERE record=?').run(id);
			}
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
					.run(type,key,String(tid),id,src?String(src.independence_key):null,boundaries?.get(id)??now);
			}
			touched.add(String(tid));
		}
	}
	// 新反证也会使未引用它的旧页面及在途请求失效。只登记同范围、同字段的页。
	for(const [scope,fields] of keys) {
		for(const row of db.prepare(`SELECT m.topic_id,v.summary,v.conditions FROM wiki_members m JOIN topics t ON t.id=m.topic_id
			JOIN record_versions v ON v.record_id=m.record_id AND v.version=m.version WHERE t.scope_key=? AND t.merged_into IS NULL`).all(scope)) {
			const topic=String(row.topic_id);
			if(touched.has(topic)||!counterKeys(String(row.summary),String(row.conditions)).some(k=>fields.has(k))) continue;
			db.prepare('INSERT INTO maintenance_changes(scope_type,scope_key,topic_id,at) SELECT scope_type,scope_key,id,? FROM topics WHERE id=?').run(now,topic);
			touched.add(topic);
		}
	}
	for(const id of touched) refreshDirectory(db,id,now,true);
	if(wikiReady(db)) for(const row of db.prepare("SELECT topic FROM wiki_labels WHERE is_index=1 AND NOT EXISTS(SELECT 1 FROM wiki_links WHERE src=topic AND kind='contains')").all())
		refreshDirectory(db,String(row.topic),now);
}

export function repairTopics(db:Db,now:number) {
	const start=db.prepare('SELECT total_changes() AS n').get()?.n;
	if(hasPolicy(db)) {
		// 恢复时仍按实际生效或到期时刻计算空闲时间，不能因为晚发现一次就再推迟十分钟。
		const due=db.prepare('SELECT record,at FROM wiki_wake WHERE at<=?').all(now);
		if(due.length) {
			const boundaries=new Map(due.map(r=>[String(r.record),Number(r.at)]));
			reconcileTopics(db,[...boundaries.keys()],now,boundaries);
		}
	}
	db.exec(`DELETE FROM members WHERE NOT EXISTS (SELECT 1 FROM records r WHERE r.id=members.record_id
		AND r.status='active' AND r.verification='ok' AND r.kind!='task')`);
	if(hasPolicy(db)) db.exec(`DELETE FROM wiki_assignment WHERE NOT EXISTS(SELECT 1 FROM topics WHERE id=wiki_assignment.topic AND merged_into IS NULL);
		DELETE FROM topics WHERE merged_into IS NOT NULL AND NOT EXISTS
			(SELECT 1 FROM topics other WHERE other.id=topics.merged_into AND other.merged_into IS NULL)`);
	const missing=db.prepare(`SELECT r.id FROM records r LEFT JOIN members m ON m.record_id=r.id LEFT JOIN topics t ON t.id=m.topic_id
		WHERE r.status='active' AND r.verification='ok' AND r.kind!='task' AND (t.id IS NULL OR t.merged_into IS NOT NULL OR t.scope_key<>r.scope_key OR t.scope_type<>r.scope_type OR m.version<>r.current_version)`).all();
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

function prepareSignals(table:string) {
	const statement=(single:boolean)=>fixedRead(`SELECT t.id,t.title,t.aliases,json_group_array(m.record_id) AS members FROM topics t
		JOIN `+table+` m ON m.topic_id=t.id JOIN records r ON r.id=m.record_id AND r.current_version=m.version
		JOIN record_versions v ON v.record_id=r.id AND v.version=m.version WHERE t.cold=0 AND t.merged_into IS NULL
		AND r.status='active' AND r.verification='ok' AND (v.valid_from IS NULL OR v.valid_from<=?) AND (v.valid_until IS NULL OR v.valid_until>?)
		`+(single?' AND t.id=?':'')+' GROUP BY t.id');
	return {all:statement(false),one:statement(true)};
}
const signalQueries=prepareSignals('wiki_members'),legacySignals=prepareSignals('members');
const signalPages=fixedRead(`SELECT w.topic,d.content FROM json_each(?) f JOIN wiki_revision w ON w.topic=f.value
	JOIN derived_items d ON d.id=w.page AND d.kind='wiki' AND d.status='valid'`);
export function topicSignals(db:Db,visible:readonly MemoryV2Record[],query:string,only?:string) {
	const result=new Map<string,number>();
	const ids=new Set(visible.map(r=>r.id));
	const normalized=topicKey(query);
	if(!normalized || !ids.size) return result;
	const at=wikiNow(db);
	// 一次核对活动成员，排除部分可见的主题。只在名称或当前内容可能命中时才逐页核对修订。
	const rows=(wikiReady(db)?signalQueries:legacySignals)[only?'one':'all'](db).all(at,at,...only?[only]:[]);
	const byTopic=new Map<string,string[]>();
	const hits=new Set<string>();
	for(const row of rows) {
		const members=JSON.parse(String(row.members)) as string[];
		if(!members.every(id=>ids.has(id))) continue;
		byTopic.set(String(row.id),members);
		const aliases=(JSON.parse(rowString(row,'aliases')||'[]') as string[]).concat(String(row.title),String(row.id));
		const hit=aliases.some(alias=>{const key=topicKey(alias);return key.length>=2 && normalized.includes(key);});
		if(hit) hits.add(String(row.id));
	}
	const names=new Set(hits);
	if (hasPolicy(db) && normalized.length>=2) {
		const pending=[...byTopic.keys()].filter(id=>!hits.has(id));
		for(const row of signalPages(db).all(JSON.stringify(pending))) {
			// 只做候选筛选。最终计分仍逐条检查原始来源、支持版本、摘要与权限。
			if(typeof row.content!=='string') continue;
			try {
				const page=JSON.parse(row.content) as {summary:{text:string}[];timeline:{text:string}[]};
				if([...page.summary,...page.timeline].some(c=>topicKey(c.text).includes(normalized))) hits.add(String(row.topic));
			} catch { continue; }
		}
	}
	for(const id of hits) {
		const members=byTopic.get(id)!;
		const hit=names.has(id);
		const revision=currentWiki(db,id);
		if(!hit) {
			if(normalized.length<2 || !revision) continue;
			for(const c of [...revision.page.summary,...revision.page.timeline]) {
				if(topicKey(c.text).includes(normalized)) for(const id of c.ids) result.set(id,Math.max(result.get(id)??0,2));
			}
			continue;
		}
		const weight=revision ? 4 : 3;
		for(const member of members) result.set(member,Math.max(result.get(member)??0,weight));
	}
	return result;
}

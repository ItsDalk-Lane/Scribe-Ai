import { factState } from './wikiPresentation';
import type { SqliteDatabase as Db } from '../knowledge/sqlite';
import { hasPolicy } from './wikiStore';
import { day } from './topics';

export function dueAt(start:number,latest:number,changes:number,tasks:number) {
	const incremental=changes>=5?latest:changes?latest+600000:Infinity;
	const periodic=start+(tasks>=5?day:7*day);
	return {incremental,periodic};
}

export function maintenancePlan(db:Db,now:number) {
	const batches:{key:string;scopeType:'workspace'|'personal';topic:string;id:string;through:number;periodic:boolean}[]=[];
	let wake=hasPolicy(db)?Number(db.prepare('SELECT min(at) AS at FROM wiki_wake').get()?.at??Infinity):Infinity;
	for(const c of db.prepare("SELECT * FROM checkpoints WHERE scope_type IN ('personal','workspace')").all()) {
		const key=String(c.scope_key),type=c.scope_type as 'workspace'|'personal';
		const totals=db.prepare(`SELECT max(seq) AS through,
			count(DISTINCT CASE WHEN seq>? THEN task_id END) AS tasks FROM maintenance_changes WHERE scope_key=? AND scope_type=?`).get(Number(c.through_seq),key,type)!;
		const until=Number(totals.through);
		const periodic=dueAt(Number(c.periodic),0,0,Number(totals.tasks)).periodic;
		const due=now>=periodic;
		if (!due) wake=Math.min(wake,periodic);
		const rows=db.prepare(`SELECT t.id,t.title, sum(c.done=0) AS n,max(c.seq) AS last,max(c.at) AS latest FROM maintenance_changes c
			JOIN topics t ON t.id=c.topic_id WHERE c.scope_type=? AND c.scope_key=? AND t.cold=0 AND t.merged_into IS NULL
			AND (c.done=0 OR (?=1 AND c.seq>?)) GROUP BY t.id`).all(type,key,Number(due),Number(c.through_seq));
		if (due && !rows.length) db.prepare('UPDATE checkpoints SET periodic=?,through_seq=? WHERE scope_key=? AND scope_type=?').run(now,until,key,type);
		for(const row of rows) {
			const at=dueAt(0,Number(row.latest),Number(row.n),0).incremental;
			if(!due && now<at) {wake=Math.min(wake,at);continue;}
			batches.push({key,scopeType:type,topic:String(row.title),id:String(row.id),through:due?until:Number(row.last),periodic:due});
		}
	}
	return {batches,wake};
}

export function completeMaintenance(db:Db,jobId:string,now:number) {
	const job=db.prepare("SELECT * FROM background_jobs WHERE id=? AND kind IN ('wiki','dream')").get(jobId);
	if(!job) return;
	const data=JSON.parse(String(job.payload_json)) as {through?:number;topicId?:string;periodic?:boolean};
	if(!data.topicId || !data.through) return;
	const id=data.topicId,through=data.through;
	if(job.kind==='wiki') db.prepare('UPDATE maintenance_changes SET done=1 WHERE topic_id=? AND seq<=?').run(id,through);
	if(!data.periodic) return;
	const key=String(job.scope_key),type=String(job.scope_type);
	// 以本周期实际变化推导所需的全部子任务。某一页未能排队或先前尝试失败时，
	// 不能以队列为空推进截止号，也不能让已被替代的旧失败阻断后续成功。
	const pending=db.prepare(`WITH required AS (
		SELECT DISTINCT t.id AS tid,k.kind FROM maintenance_changes m
		JOIN topics t ON m.topic_id=t.id JOIN checkpoints c ON c.scope_type=m.scope_type AND c.scope_key=m.scope_key
		CROSS JOIN (SELECT 'dream' AS kind UNION ALL SELECT 'wiki') k
		WHERE m.scope_type=? AND m.scope_key=? AND t.cold=0 AND t.merged_into IS NULL AND m.seq>c.through_seq AND m.seq<=?
	) SELECT 1 FROM required r WHERE NOT EXISTS (
		SELECT 1 FROM background_jobs j WHERE j.scope_type=? AND j.scope_key=? AND j.kind=r.kind AND
		json_extract(payload_json,'$.through')=? AND json_extract(payload_json,'$.periodic')=1 AND
		json_extract(payload_json,'$.topicId')=r.tid AND (j.status='success' OR j.id=?)) LIMIT 1`)
		.get(type,key,through,type,key,through,jobId);
	if(!pending) db.prepare('UPDATE checkpoints SET through_seq=?,periodic=? WHERE scope_type=? AND scope_key=? AND through_seq<=?').run(through,now,type,key,through);
}

export function topicStates(items:readonly {text:string;ids:string[]}[],versions:Map<string,number>,now:number) {
	return items.flatMap(item=>{
		const kind=factState(item.text);
		return kind?[{kind,text:item.text,updated:now,inputs:item.ids.map(id=>({id,version:versions.get(id)}))}]:[];
	});
}

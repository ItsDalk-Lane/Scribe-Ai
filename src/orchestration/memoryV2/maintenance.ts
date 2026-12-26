import type { SqliteDatabase as Db } from '../knowledge/sqlite';
import { day } from './topics';

export function dueAt(start:number,latest:number,changes:number,tasks:number) {
	const incremental=changes>=5?latest:changes?latest+600000:Infinity;
	const periodic=start+(tasks>=5?day:7*day);
	return {incremental,periodic};
}

export function maintenancePlan(db:Db,now:number) {
	const batches:{key:string;scopeType:'workspace'|'personal';topic:string;id:string;through:number;periodic:boolean}[]=[];
	let wake=Infinity;
	for(const c of db.prepare("SELECT * FROM checkpoints WHERE scope_type IN ('personal','workspace')").all()) {
		const key=String(c.scope_key),type=c.scope_type as 'workspace'|'personal';
		const totals=db.prepare(`SELECT max(at) AS latest,max(seq) AS through,
			count(DISTINCT CASE WHEN seq>? THEN task_id END) AS tasks FROM maintenance_changes WHERE scope_key=? AND scope_type=?`).get(Number(c.through_seq),key,type)!;
		const until=Number(totals.through);
		const periodic=dueAt(Number(c.periodic),0,0,Number(totals.tasks)).periodic;
		const due=now>=periodic;
		if (!due) wake=Math.min(wake,periodic);
		const rows=db.prepare(`SELECT t.id,t.title, sum(c.done=0) AS n FROM maintenance_changes c
			JOIN topics t ON t.id=c.topic_id WHERE c.scope_type=? AND c.scope_key=? AND t.cold=0
			AND (c.done=0 OR (?=1 AND c.seq>?)) GROUP BY t.id`).all(type,key,Number(due),Number(c.through_seq));
		if (due && !rows.length) db.prepare('UPDATE checkpoints SET periodic=?,through_seq=? WHERE scope_key=? AND scope_type=?').run(now,until,key,type);
		for(const row of rows) {
			const at=dueAt(0,Number(totals.latest),Number(row.n),0).incremental;
			if(!due && now<at) {wake=Math.min(wake,at);continue;}
			batches.push({key,scopeType:type,topic:String(row.title),id:String(row.id),through:until,periodic:due});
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
	const pending=db.prepare(`SELECT 1 FROM background_jobs WHERE scope_type=? AND scope_key=? AND id<>?
		AND json_extract(payload_json,'$.through')=? AND json_extract(payload_json,'$.periodic')=1 AND status!='success' LIMIT 1`).get(type,key,jobId,through);
	if(!pending) db.prepare('UPDATE checkpoints SET through_seq=?,periodic=? WHERE scope_type=? AND scope_key=? AND through_seq<=?').run(through,now,type,key,through);
}

const states = [
	['偏好',/喜欢|偏好|习惯|默认/u],['目标',/目标|希望|计划/u],['进展',/完成|进展|进行中/u],['约束',/不要|不得|必须|仅限|禁止/u],
	['决定',/决定|改为|选用/u],['方法',/步骤|方法|先.+再/u],['关系',/依赖|关联|负责/u],
] as const;
export function topicStates(items:readonly {text:string;ids:string[]}[],versions:Map<string,number>,now:number) {
	return items.flatMap(item=>states.filter(([,match])=>match.test(item.text)).map(([kind])=>({
		kind,text:item.text,updated:now,inputs:item.ids.map(id=>({id,version:versions.get(id)})),
	})));
}

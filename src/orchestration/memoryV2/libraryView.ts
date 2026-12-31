import {rowString} from './rows';
import { listRecords } from './recordRead';
import { actorOf, assertContextWritable, assertMasterEnabled } from './internal';
import type { MemoryV2Internal } from './internal';
import { MemoryV2Error,type MemoryV2Context } from './types';
import { isEffectiveRecord } from './rules';
import { inTransaction } from './db';
import { currentMembers,refreshDirectory } from './topics';
import { publish } from './pair';
import { personalProofs,residentSheet } from './resident';
import { createLiveSourceCheckCache,recordAndDependenciesLiveReady } from './sourcesOps';
import { canTransferRecord } from './materialPolicy';

export async function libraryView(rt:MemoryV2Internal,ctx:MemoryV2Context) {
	actorOf(rt,ctx);
	const db=await rt.db.readDb();
	if(!db) return {sheet:{rules:[],topics:[]},topics:[],candidates:[]};
	const records=await listRecords(rt,ctx,{status:'active'});
	const cache=createLiveSourceCheckCache();
	const visible=[];
	for(const record of records) {
		if(isEffectiveRecord(record,rt.now()) && canTransferRecord(record) &&
			await recordAndDependenciesLiveReady(rt,db,record,rt.now(),cache)) visible.push(record);
	}
	const allowed=new Map(visible.map(r=>[r.id,r]));
	const sheet=residentSheet(db,visible,['personal','workspace','conversation'],[],await personalProofs(rt,db,['personal'],visible));
	const topics=db.prepare('SELECT * FROM topics WHERE merged_into IS NULL ORDER BY cold,updated DESC').all().flatMap(row=>{
		const id=String(row.id);
		const members=currentMembers(db,id);
		if(!members.length||!members.every(m=>allowed.get(String(m.record_id))?.version===m.version)) return [];
		const page=row.body?JSON.parse(rowString(row,'body')) as {summary?:{text:string}[]}:undefined;
		return [{id,title:String(row.title),version:Number(row.version),cold:!!row.cold,updated:Number(row.updated),
			summary:page?.summary?.map(s=>s.text)??[],states:JSON.parse(rowString(row,'states')||'[]') as {kind:string;text:string}[],
			members:members.map(m=>allowed.get(String(m.record_id))!)}];
	});
	// 同一场景可能另有一条顺序相反的反馈，只有实际参与晋升的候选才从观察列表移除。
	const candidates=db.prepare(`SELECT h.* FROM habits h LEFT JOIN resident.rules r ON r.rule_key=h.rule_key
		WHERE h.channel='observed' AND h.supports>0 AND (r.id IS NULL OR
			(r.channel='observed' AND r.deleted=0 AND r.locked=0 AND NOT EXISTS (
				SELECT 1 FROM habit_proofs p JOIN json_each(r.evidence) e ON e.value=p.source_id WHERE p.record_id=h.record_id
			)))`).all().flatMap(row=>{
		const record=allowed.get(String(row.record_id));
		return record?[{id:record.id,summary:record.summary,supports:Number(row.supports),demoted:row.demoted!=null}]:[];
	});
	return {sheet,topics,candidates};
}

export async function archiveTopic(rt:MemoryV2Internal,ctx:MemoryV2Context,id:string,version:number,cold:boolean) {
	await assertContextWritable(rt,ctx);
	const view=await libraryView(rt,ctx);
	if(!view.topics.some(t=>t.id===id&&t.version===version)) throw new MemoryV2Error('conflict','主题已更新。');
	const db=await rt.db.writeDb();
	inTransaction(db,()=>{
		actorOf(rt,ctx);
		assertMasterEnabled(db);
		if(!db.prepare('UPDATE topics SET cold=?,version=version+1 WHERE id=? AND version=?').run(Number(cold),id,version).changes)
			throw new MemoryV2Error('conflict','主题已更新。');
		db.exec('UPDATE executor SET cancelled=1 WHERE owner IS NOT NULL');
		refreshDirectory(db,id,rt.now());
		publish(db);
	});
}

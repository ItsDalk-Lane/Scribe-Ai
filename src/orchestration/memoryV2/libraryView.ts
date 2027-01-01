import { waitingQuestions } from './wikiQuestions';
import { isIndex, navigation, visibleTopics, type WikiEdit } from './wikiGraph';
import { proposalKey,expireWikiJobs,currentWiki,effectiveMembers,hasPolicy,wikiReady } from './wikiStore';
import { topicStates } from './maintenance';
import { listRecords } from './recordRead';
import { actorOf, assertContextWritable, assertMasterEnabled } from './internal';
import type { MemoryV2Internal } from './internal';
import { MemoryV2Error,type MemoryV2Context, type MemoryV2Record } from './types';
import { isEffectiveRecord, isWithinValidity } from './rules';
import { versionDependencies } from './rows';
import { inTransaction } from './db';
import { sha256 } from './scope';
import { refreshDirectory, topicKey } from './topics';
import { publish } from './pair';
import { personalProofs,residentSheet } from './resident';
import { createLiveSourceCheckCache,directSourcesLiveReady,recordAndDependenciesLiveReady } from './sourcesOps';
import { canTransferRecord, canTransferText } from './materialPolicy';

export async function libraryView(rt:MemoryV2Internal,ctx:MemoryV2Context,watch=false) {
	actorOf(rt,ctx);
	const db=await rt.db.readDb();
	// 只给打开的管理页保留一个版本比较方法，不把全库序号、其他范围的变化明细放入视图。
	// 先取序号再异步读取，避免漏掉读取过程中另一窗口的提交。
	const stamp=()=>db?.prepare("SELECT value FROM meta WHERE key='published'").get()?.value;
	const initial=watch?stamp():undefined;
	const guard=watch?{isCurrent:async()=>await rt.db.readDb()===db && stamp()===initial}:{};
	if(!db) return {sheet:{rules:[],topics:[]},topics:[],candidates:[],...guard};
	const records=await listRecords(rt,ctx,{});
	const pending=new Map<string,number>();
	const cache=createLiveSourceCheckCache();
	const visible=[];
	for(const record of records) {
		// 待裁决原话只供管理页按任务反查。不能参加事实检索、主题编写与销项。
		if(!ctx.entry && ctx.conversationKind!=='dialog' && record.status==='conflict' && record.scope.type==='workspace' &&
			isWithinValidity(record.validity,rt.now()) && canTransferRecord(record) &&
			!versionDependencies(db).get(record.id,record.version) &&
			await directSourcesLiveReady(rt,db,record.id,record.version,record.evidenceKind,cache)) pending.set(record.id,record.version);
		if(isEffectiveRecord(record,rt.now()) && canTransferRecord(record) &&
			await recordAndDependenciesLiveReady(rt,db,record,rt.now(),cache)) visible.push(record);
	}
	const ids=visibleTopics(db,visible);
	const allowed=new Map(visible.map(r=>[r.id,r]));
	const documents=new Map<string,{path:string;chunk:number;line:number}>();
	if(wikiReady(db)) for(const doc of db.prepare('SELECT record,path FROM wiki_documents').all()) {
		if(allowed.has(String(doc.record))) documents.set(String(doc.record),JSON.parse(String(doc.path)) as {path:string;chunk:number;line:number});
	}
	const sheet=residentSheet(db,visible,['personal','workspace','conversation'],[],await personalProofs(rt,db,['personal'],visible));
	const topics=db.prepare('SELECT * FROM topics WHERE merged_into IS NULL ORDER BY cold,updated DESC').all().flatMap(row=>{
		const id=String(row.id);
		const active=effectiveMembers(db,id);
		const members=active.filter(m=>allowed.get(String(m.record_id))?.version===m.version);
		if(!members.length&&!ids.has(id)) return [];
		const full=active.length===members.length;
		const revision=full?currentWiki(db,id):undefined;
		const page=revision?.page;
		const policy=full&&hasPolicy(db)?db.prepare('SELECT outcome,checked,strategy FROM wiki_policy WHERE topic=?').get(id):undefined;
		const lastJob=full&&hasPolicy(db)?db.prepare(`SELECT status,error FROM background_jobs
			WHERE kind='wiki' AND json_extract(payload_json,'$.topicId')=? ORDER BY rowid DESC LIMIT 1`).get(id):undefined;
		const primary=db.prepare('SELECT record_id FROM members WHERE topic_id=?').all(id)
			.map(m=>String(m.record_id)).filter(m=>allowed.has(m));
		return [{id,primary,scope:String(row.scope_type) as MemoryV2Record['scope']['type'],index:isIndex(db,id),links:navigation(db,id,ids),
			proposals:full&&wikiReady(db)?db.prepare("SELECT key,proposal FROM wiki_review WHERE topic=? AND state='pending'").all(id).flatMap(p=>{
				const edit=JSON.parse(String(p.proposal)) as WikiEdit;
				if('target' in edit && !ids.has(edit.target)) return [];
				if(p.key!==proposalKey(db,id,edit)) return [];
				return [{key:String(p.key),edit}];
			}):[],
			sharedQuestions:[] as {question:string;owner:string;other:string[]}[],
			gaps:full&&wikiReady(db)?waitingQuestions(db,id):[],
			history:!ctx.entry&&ctx.conversationKind!=='dialog'&&full&&hasPolicy(db)?db.prepare(`SELECT h.batch,h.question,j.status,j.id,
				gap.solution FROM wiki_history h JOIN grants g ON g.id=h.grant_id AND g.revoked_at IS NULL
				JOIN background_jobs j ON j.grant_id=h.grant_id AND j.kind='extract'
				JOIN wiki_gaps gap ON gap.topic=h.topic AND gap.question=h.question WHERE h.topic=? ORDER BY j.rowid`).all(id)
				.map(h=>{
					// 只有当前版本仍与该任务的实际写入版本一致，才给出记录跳转。
					const targets=db.prepare(`SELECT DISTINCT r.id,r.current_version AS version,r.status FROM operations o
						JOIN json_each(o.targets_json) tar JOIN records r ON r.id=json_extract(o.result_json,'$.recordId')
						WHERE o.job_id=? AND o.undone_by IS NULL AND r.status IN ('active','conflict')
						AND r.id=coalesce(json_extract(tar.value,'$.recordId'),json_extract(tar.value,'$.id'))
						AND r.current_version=coalesce(json_extract(tar.value,'$.afterVersion'),json_extract(tar.value,'$.version'))`).all(String(h.id));
					const linked=targets.filter(r=>r.status==='active'&&allowed.get(String(r.id))?.version===r.version).map(r=>String(r.id));
					const conflicts=targets.filter(r=>r.status==='conflict'&&pending.get(String(r.id))===r.version).map(r=>String(r.id));
					return {batch:String(h.batch),question:String(h.question),status:String(h.status),job:String(h.id),linked,conflicts,
						solution:typeof h.solution==='string'&&members.some(m=>m.record_id===h.solution)&&page?h.solution:undefined};
				}):[],
			undo:wikiReady(db)?db.prepare('SELECT id FROM wiki_actions WHERE scope=? AND instr(previous,?)>0').get(String(row.scope_key),id)?.id as string|undefined:undefined,
			purpose:wikiReady(db)?db.prepare('SELECT category FROM wiki_labels WHERE topic=?').get(id)?.category as string|undefined:undefined,
			page:page??null,title:String(row.title),version:Number(row.version),cold:!!row.cold,updated:Number(row.updated),
			checked:policy?Number(policy.checked):undefined, outcome:policy?String(policy.outcome):undefined,
			failure:lastJob?.status==='failed'?(typeof lastJob.error==='string'?lastJob.error:'failed'):undefined,
			written:revision?.strategy,serial:revision?.serial,summary:page?.summary.map(s=>s.text)??[],
			states:topicStates(page?.summary??[],new Map(members.map(m=>[String(m.record_id), Number(m.version)])), Number(row.updated)),
			documents:members.flatMap(m=>documents.get(String(m.record_id))??[]),members:members.map(m=>allowed.get(String(m.record_id))!)}];
	});
	if(hasPolicy(db)) {
		// 仅把同一批有效依据上的同一问题集中显示。不同对象只因措辞相似不能共用答案或授权。
		const byId=new Map(topics.map(p=>[p.id,p]));
		const questions=new Map<string,{page:typeof topics[number];question:string;primary:boolean}[]>();
		const anchors=db.prepare("SELECT record,version FROM wiki_questions WHERE topic=? AND question=? AND role='question' ORDER BY record");
		for(const page of topics) if(ids.has(page.id)&&!page.cold) for(const question of page.gaps) {
			const support=anchors.all(page.id,question).filter(a=>page.members.some(m=>m.id===a.record&&m.version===a.version));
			if(!support.length) continue;
			const key=JSON.stringify([question,support]);
			const group=questions.get(key)??[];
			group.push({page,question,primary:support.every(a=>page.primary.includes(String(a.record)))});
			questions.set(key,group);
		}
		for(const group of questions.values()) if(group.length>1) {
			group.sort((a,b)=>Number(b.primary)-Number(a.primary)||a.page.id.localeCompare(b.page.id));
			const owner=group[0]!.page.id;
			for(const {page,question} of group) page.sharedQuestions.push({question,owner,other:group.map(g=>g.page.id).filter(id=>id!==page.id)});
		}
		// 同一对页面已有可核实的上下级或依赖时，只提议移除自动的“相关”边。人工链接永不自动精简。
		const dismissed=db.prepare("SELECT 1 FROM wiki_review WHERE topic=? AND key=? AND state='dismissed'");
		for(const link of db.prepare("SELECT src,dst,proof FROM wiki_links WHERE manual=0 AND kind='related' AND proof IS NOT NULL").all()) {
			const a=byId.get(String(link.src)),b=byId.get(String(link.dst));
			if(!a||!b||a.cold||b.cold||!ids.has(a.id)||!ids.has(b.id)) continue;
			const peer=a.links.filter(l=>l.id===b.id);
			if(!peer.some(l=>l.kind==='related')||!peer.some(l=>l.kind!=='related')) continue;
			const edit:WikiEdit={kind:'unlink',target:b.id,relation:'related',proof:String(link.proof)};
			const key=proposalKey(db,a.id,edit);
			if(!dismissed.get(a.id,key)) a.proposals.push({key,edit});
		}
		// 仅在管理视图内组合已授权的主成员。只保存用户驳回的版本指纹，不落库候选正文。
		const groups=new Map<string,{title:string;page:typeof topics[number];record:MemoryV2Record}[]>();
		const names=new Map<string,Set<string>>();
		for(const row of db.prepare('SELECT id,title,aliases,scope_type,scope_key FROM topics WHERE merged_into IS NULL').all()) {
			if(!ids.has(String(row.id))) continue;
			for(const name of [String(row.title),...JSON.parse(String(row.aliases)) as string[]]){
				const key=JSON.stringify([row.scope_type,row.scope_key,topicKey(name)]);
				const owners=names.get(key)??new Set<string>();
				owners.add(String(row.id));names.set(key,owners);
			}
		}
		// 另一页可能在建议生成后才取得同名标题或别名。当前页自己的材料别名仍然可以拆出。
		for(const page of topics) page.proposals=page.proposals.filter(({edit})=>{
			if(edit.kind!=='split')return true;
			const record=page.members.find(m=>edit.records.includes(m.id));
			if(!record||page.cold||page.index||!ids.has(page.id)||!edit.records.every(id=>page.primary.includes(id)))return false;
			const owners=names.get(JSON.stringify([record.scope.type,record.scope.key,topicKey(edit.title)]));
			return !owners||owners.size===1&&owners.has(page.id);
		});
		for(const page of topics) if(!page.cold&&!page.index&&ids.has(page.id)) {
			for(const record of page.members) if(page.primary.includes(record.id)&&!documents.has(record.id)) {
				const match=/^(?:依据|按|参见)?(?:《([^《》]{2,24})》|\[\[([^[\]|#/]{2,24})\]\])([^。！？]{3,})/u.exec(record.summary);
				const title=(match?.[1]??match?.[2])?.trim();
				if(!title||!canTransferText(title)||/[\p{C}｜|]/u.test(title)) continue;
				const key=JSON.stringify([record.scope.type,record.scope.key,topicKey(title)]);
				if(names.has(key)) continue;
				const group=groups.get(key)??[];
				group.push({title,page,record});groups.set(key,group);
			}
		}
		for(const group of groups.values()) {
			if(group.length!==2) continue;
			const [a,b]=group.sort((x,y)=>x.page.id.localeCompare(y.page.id));
			if(!a||!b||a.title!==b.title||a.page.id===b.page.id||a.record.summary===b.record.summary||
				a.record.sourceIds.some(s=>b.record.sourceIds.includes(s))) continue;
			const key=sha256(JSON.stringify(['collect',a.title,a.record.id,a.record.version,b.record.id,b.record.version]));
			if(db.prepare("SELECT 1 FROM wiki_review WHERE topic=? AND key=? AND state='dismissed'").get(a.page.id,key)) continue;
			a.page.proposals.push({key,edit:{kind:'collect',title:a.title,target:b.page.id,records:[a.record.id,b.record.id]}});
		}
	}
	// 同一场景可能另有一条顺序相反的反馈，只有实际参与晋升的候选才从观察列表移除。
	const candidates=db.prepare(`SELECT h.* FROM habits h LEFT JOIN resident.rules r ON r.rule_key=h.rule_key
		WHERE h.channel='observed' AND h.supports>0 AND (r.id IS NULL OR
			(r.channel='observed' AND r.deleted=0 AND r.locked=0 AND NOT EXISTS (
				SELECT 1 FROM habit_proofs p JOIN json_each(r.evidence) e ON e.value=p.source_id WHERE p.record_id=h.record_id
			)))`).all().flatMap(row=>{
		const record=allowed.get(String(row.record_id));
		return record?[{id:record.id,summary:record.summary,supports:Number(row.supports),demoted:row.demoted!=null}]:[];
	});
	return {sheet,topics,candidates,...guard};
}

export async function archiveTopic(rt:MemoryV2Internal,ctx:MemoryV2Context,id:string,version:number,cold:boolean) {
	const key=await assertContextWritable(rt,ctx);
	const view=await libraryView(rt,ctx);
	if(!view.topics.some(t=>t.id===id&&t.version===version)) throw new MemoryV2Error('conflict','主题已更新。');
	const db=await rt.db.writeDb();
	inTransaction(db,()=>{
		actorOf(rt,ctx);
		assertMasterEnabled(db);
		if(!db.prepare("UPDATE topics SET cold=?,version=version+1 WHERE id=? AND version=? AND (scope_type='personal' OR (scope_type='workspace' AND scope_key=?))")
			.run(Number(cold),id,version,key??null).changes)
			throw new MemoryV2Error('conflict','主题已更新。');
		expireWikiJobs(db,[id],rt.now());
		refreshDirectory(db,id,rt.now());
		publish(db);
	});
}

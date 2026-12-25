import { useMemo, useState } from 'react';
import { Button } from '../../ui/Button';
import type { ConsolidationSuggestion } from '../../orchestration/memoryV2/consolidationReview';
import { Select, SelectOption } from '../../ui/Select';
import { tr } from '../locales/translate';
import { sha256 } from '../../orchestration/memoryV2/scope';
import { canTransferRecord } from '../../orchestration/memoryV2/materialPolicy';
import type { MemoryV2DerivedItem, MemoryV2Record } from '../../orchestration/memoryV2/types';
import type { DreamProposal, DreamProposalType, WikiOutput } from '../../orchestration/memoryV2/backgroundContract';
import { MemoryV2Error } from '../../orchestration/memoryV2/types';
import { Action, Check, dateText, reasonText, recordTitle, scopeLabel, t, useRead, type CenterData } from './CenterShared';
import { Receiver } from './CenterExtraction';

interface Topic {
	id:string;
	name:string;
	scope:'workspace'|'personal';
	records:MemoryV2Record[];
}

function topicsFor(records:MemoryV2Record[]) {
	const now=Date.now();
	const topics=new Map<string,Topic>();
	for(const record of records) {
		if (record.status!=='active' || record.verification!=='ok' || record.kind==='task' || record.kind==='topic' ||
			(record.scope.type!=='workspace' && record.scope.type!=='personal') ||
			(record.validity.from!=null && record.validity.from>now) || (record.validity.until!=null && record.validity.until<=now) ||
			!canTransferRecord(record)) continue;
		for (const name of new Set([record.topic,record.subject])) {
			if(!name?.trim())continue;
			// 与后台按真实范围生成的主题页编号一致，不读取其他工作区主题目录。
			const id='wiki-'+sha256(JSON.stringify([record.scope.type,record.scope.key,name])).slice(0,16);
			const page=topics.get(id) ?? {id,name,scope:record.scope.type,records:[] as MemoryV2Record[]};
			page.records.push(record);topics.set(id,page);
		}
	}
	return [...topics.values()].sort((a,b)=>a.name.localeCompare(b.name));
}

function currentInputs(data:CenterData,item:MemoryV2DerivedItem) {
	if (item.status!=='valid' || !item.inputs.length || !item.content) return false;
	const now=Date.now();
	return item.inputs.every(input=>data.records.some(r=>r.id===input.recordId && r.version===input.version &&
		r.scope.type===item.scope.type && r.scope.key===item.scope.key && r.status==='active' && r.verification==='ok' &&
		(r.validity.from==null || r.validity.from<=now) && (r.validity.until==null || r.validity.until>now)));
}

function refsValid(ids:unknown,item:MemoryV2DerivedItem):ids is string[] {
	return Array.isArray(ids) && ids.length>0 && ids.every(id=>item.inputs.some(input=>input.recordId===id));
}

function parsePage(item:MemoryV2DerivedItem,topic:Topic) {
	try {
		if (item.kind!=='wiki' || item.id!==topic.id || topic.records.length!==item.inputs.length ||
			!topic.records.every(r=>item.inputs.some(input=>input.recordId===r.id && input.version===r.version))) return;
		const page=JSON.parse(item.content??'') as WikiOutput & {topic:string};
		if (page.topic!==topic.name || !Array.isArray(page.summary) || !Array.isArray(page.timeline) ||
			!page.summary.every(c=>typeof c.text==='string' && refsValid(c.ids,item)) ||
			!page.timeline.every(c=>typeof c.text==='string' && typeof c.at==='string' && refsValid(c.ids,item)) ||
			!Array.isArray(page.links) || !page.links.every(link=>typeof link==='string') ||
			!Array.isArray(page.gaps) || !page.gaps.every(gap=>typeof gap==='string')) return;
		return page;
	} catch {return;}
}

function Inputs({data,ids,compare=false}:{data:CenterData;ids:string[];compare?:boolean}) {
	return <div className={compare?'mvc-pair':'mvc-actions'}>{ids.map(id=>{
		const r=data.records.find(record=>record.id===id);
		return r && <div key={id}>
			<Action icon="link" onClick={()=>data.showRecord(id)}>{recordTitle(r)} · v{r.version}</Action>
			{compare && <><p className="mvc-text">{r.summary}</p><small>{r.conditions}</small></>}
		</div>;
	})}</div>;
}

function proposalLabels():Record<DreamProposalType,string> {
	return {
		merge:t('Merge','合并','合併'),link:t('Link','关联','關聯'),pattern:t('Pattern','规律','規律'),
		method:t('Method','方法','方法'),pin:tr('memory-v2-pin'),deprioritize:t('Lower priority','降低优先级','降低優先順序'),
		skill:t('Skill','技能','技能'),review:t('Review','复核','複核'),
	};
}

function Suggestion({data,item}:{data:CenterData;item:ConsolidationSuggestion}) {
	const [keep,setKeep]=useState('');
	const [confirmed,setConfirmed]=useState(false);
	const {service,context,busy}=data;
	const merge=item.kind==='merge';
	const keepers=item.records.filter(record=>item.keepers.includes(record.id));
	const chosen=keepers.find(record=>record.id===keep);
	const label=t('Memory to keep','保留哪条记忆','保留哪條記憶');
	const act=(apply:boolean)=>void data.run(async()=>{
		const id=item.id,revision=item.revision;
		if (apply && (!chosen || !confirmed || !merge)) throw new MemoryV2Error('confirmation-required','');
		const result=await service.reviewConsolidation(context,apply && chosen ? {id,revision,action:'merge',keepId:chosen.id} :
			{id,revision,action:'dismiss'});
		if (apply && chosen) data.saved(chosen.id,result.operationId);
		else {data.refresh();data.message(t('Suggestion dismissed','已忽略建议','已忽略建議'));}
	});
	return <section className="mvc-section mvc-stack">
		<h3>{proposalLabels()[item.kind]} · {scopeLabel(item.records[0]!.scope.type)}</h3>
		<p className="mvc-text">{item.text}</p>
		{item.when && <small>{tr('memory-v2-conditions-label')} · {item.when}</small>}
		<div className="mvc-pair">
			{item.records.map(r=><div key={r.id}>
				<strong>{recordTitle(r)} · v{r.version}</strong>
				<small>{r.id} · {tr('memory-v2-sources')} {r.independentSourceCount}
					{r.pinned && ' · '+t('Resident','常驻','常駐')}{r.manualLocked && ' · '+t('Manual lock','手工锁定','手動鎖定')}</small>
				<p className="mvc-text">{r.summary}</p>
				{r.conditions && <small>{r.conditions}</small>}
				{r.body!==r.summary && <details><summary>{tr('memory-v2-body-label')}</summary><p className="mvc-text">{r.body}</p></details>}
				<Action onClick={()=>data.showRecord(r.id)}>{t('Review original','核对原记录','核對原記錄')}</Action>
			</div>)}
		</div>
		{item.kind==='skill' && <p className="mvc-caption">{t('Skill saving uses the dedicated review workflow. Dismissing this entry does not uninstall a skill.',
			'技能保存使用独立人工审核流程。忽略此记录不会卸载技能。','技能儲存使用獨立人工審核流程。忽略此記錄不會解除安裝技能。')}</p>}
		{merge && !keepers.length && <p className="mvc-caption">{t('Differences, locks, pins or dependencies prevent a safe merge.',
			'内容差异、手工锁定、常驻或依赖关系导致无法安全合并。','內容差異、手動鎖定、常駐或依賴關係導致無法安全合併。')}</p>}
		{!data.readOnly && <>
			{merge && keepers.length>0 && data.enabled && <>
				<Select aria-label={label} value={chosen?.id??''} disabled={busy} onValueChange={v=>{setKeep(v??'');setConfirmed(false);}}>
					<SelectOption value="">{label}</SelectOption>
					{keepers.map(r=><SelectOption key={r.id} value={r.id}>{recordTitle(r)+' · '+r.id+' · v'+r.version}</SelectOption>)}
				</Select>
				{chosen && <div className="mvc-preview mvc-stack">
					<p>{tr('memory-v2-disable')} · {item.records.filter(r=>r.id!==chosen.id).map(r=>r.id).join(' · ')}</p>
					<Check checked={confirmed} disabled={busy} onChange={setConfirmed}
						label={t('Keep the selected version, disable the duplicates and invalidate their derived content.',
							'保留所选版本，停用其余重复记录并使其派生内容失效。','保留所選版本，停用其餘重複記錄並使其衍生內容失效。')}/>
					<Button disabled={busy || !confirmed} variant="primary" onClick={()=>act(true)}>{t('Confirm merge','确认合并','確認合併')}</Button>
				</div>}
			</>}
			<div className="mvc-actions">
				{data.enabled && ['method','pattern','review'].includes(item.kind) && <Action disabled={busy} onClick={()=>void data.run(async()=>{
					const fresh=await service.getDerivedItem(context,item.id);
					if (!fresh || !currentInputs(data,fresh) || (fresh.scope.type!=='personal' && fresh.scope.type!=='workspace'))
						throw new MemoryV2Error('conflict','');
					const payload=JSON.parse(fresh.content??'') as DreamProposal;
					if (payload.type!==item.kind || payload.text!==item.text || payload.when!==item.when)throw new MemoryV2Error('conflict','');
					data.edit({seed:{scopeType:fresh.scope.type,summary:item.text,conditions:item.when,origin:fresh}});
				})}>{t('Draft a separate manual conclusion','另拟手工结论','另擬手動結論')}</Action>}
				<Action disabled={busy} onClick={()=>act(false)}>{t('Dismiss suggestion','忽略建议','忽略建議')}</Action>
			</div>
		</>}
	</section>;
}

export function CenterSuggestions({data}:{data:CenterData}) {
	const [pages,setPages]=useState<string[]>(['']);
	const {service,context}=data;
	const load=useMemo(()=>()=>service.listConsolidationSuggestions(context,pages.at(-1)),[pages,service,context,data.revision]);
	const response=useRead(load);
	const page=response?.value;
	const items=page?.items.filter(item=>item.records.length && item.records.every(record=>data.records.some(r=>
		r.id===record.id && r.status==='active' && r.verification==='ok' && r.version===record.version)));
	return <section className="mvc-stack">
		<h2>{t('Review suggestions','审核整理建议','審核整理建議')}</h2>
		<p>{t('Compare proposals with the original versions. Skill changes use the separate manual skill review.',
			'对照原始版本审核建议。技能变更沿用独立的技能人工审核流程。','對照原始版本審核建議。技能變更沿用獨立的技能人工審核流程。')}</p>
		{!response ? <small role="status">{tr('memory-v2-loading')}</small> : response.error ?
			<p role="alert">{response.error}</p> : !items?.length ?
				<p>{t('No current suggestions on this page.','本页没有仍有效的建议。','本頁沒有仍有效的建議。')}</p> :
					items.map(item=><Suggestion key={item.revision} data={data} item={item}/>)}
		<div className="mvc-actions">
			{pages.length>1 && <Button disabled={data.busy} onClick={()=>setPages(all=>all.slice(0,-1))}>{t('Previous','上一页','上一頁')}</Button>}
			{page?.next && <Button disabled={data.busy} onClick={()=>{if(page.next)setPages([...pages,page.next]);}}>{t('Next','下一页','下一頁')}</Button>}
		</div>
	</section>;
}

function Consolidate({data,topic}:{data:CenterData;topic?:Topic}) {
	const {service,context,busy,workspace}=data;
	const [choice,setChoice]=useState<'personal'|'workspace'>(topic?.scope ?? (workspace?'workspace':'personal'));
	const [confirmed,setConfirmed]=useState('');
	const receiver=service.backgroundReceivers().consolidate;
	const allowed=data.enabled && data.settings.effective.consolidateEnabled && data.settings.effective.consolidateAuthorized;
	const binding=JSON.stringify([choice,topic?.id,receiver?.fingerprint,data.settings.configVersion]);
	if (data.readOnly) return null;
	return <details className="mvc-section">
		<summary>{topic?t('Rebuild topic and organize','重建主题并整理','重建主題並整理'):t('Organize a scope','按范围整理','依範圍整理')}</summary>
		<div className="mvc-stack">
			{topic ? <p>{topic.name} · {scopeLabel(topic.scope)}</p> :
				<Select aria-label={tr('memory-v2-scope-label')} value={choice} disabled={busy} onValueChange={value=>{
					if(value==='personal'||value==='workspace'){setChoice(value);setConfirmed('');}
				}}>
					{workspace && <SelectOption value="workspace">{scopeLabel('workspace')}</SelectOption>}
					<SelectOption value="personal">{scopeLabel('personal')}</SelectOption>
				</Select>}
			<Receiver value={receiver}/>
			{!allowed && <small>{t('Enable and authorize consolidation in settings first.','请先在设置里启用并授权整理。','請先在設定中啟用並授權整理。')}</small>}
			<Check checked={confirmed===binding} disabled={busy || !allowed || !receiver} onChange={v=>setConfirmed(v?binding:'')}
				label={t('Send eligible memories in this scope for consolidation. Charges may apply.',
					'同意向上述模型发送此范围内符合条件的记忆进行整理，可能产生费用。','同意向上述模型傳送此範圍內符合條件的記憶進行整理，可能產生費用。')}/>
			<Button disabled={busy || !receiver || !allowed || confirmed!==binding} onClick={()=>void data.run(async()=>{
				setConfirmed('');
				if(!receiver || service.backgroundReceivers().consolidate?.fingerprint!==receiver.fingerprint) throw new MemoryV2Error('denied','',{reason:'recipient-changed'});
				const count=await service.backgroundEnqueueConsolidation(context,{scopeType:choice,topic:topic?.name});
				data.message(t('New queue entries','新增队列任务','新增佇列任務')+' · '+count);data.refresh();
			})}>{t('Queue','加入队列','加入佇列')}</Button>
		</div>
	</details>;
}

export function CenterTopics({data}:{data:CenterData}) {
	const [id,setId]=useState('');
	const {context,service}=data;
	const topics=useMemo(()=>topicsFor(data.records),[data.records]);
	const target=topics.find(topic=>topic.id===id);
	const load=useMemo(()=>target?()=>service.getDerivedItem(context,target.id):undefined,[target,service,context,data.revision]);
	const response=useRead(load);
	const entry=response?.value;
	const page=target && entry && currentInputs(data,entry)?parsePage(entry,target):undefined;
	const label=t('Topic pages','主题页','主題頁');
	return <section className="mvc-stack">
		<h2>{label}</h2>
		<small>{t('A topic summarizes the linked versions. It is not an independent source.','主题汇总所引版本，不能作为独立证据。','主題彙整引用版本，不能作為獨立證據。')}</small>
		<Consolidate data={data}/>
		{!topics.length ? <p>{t('No eligible topics in this view.','当前范围没有可用主题。','目前範圍沒有可用主題。')}</p> :
			<Select aria-label={label} value={target?.id ?? ''} onValueChange={v=>setId(v??'')}>
				<SelectOption value="">{t('Choose a topic','选择主题','選擇主題')}</SelectOption>
				{topics.map(topic=><SelectOption key={topic.id} value={topic.id}>{topic.name+' · '+scopeLabel(topic.scope)}</SelectOption>)}
			</Select>}
		{target && <>
			<Consolidate key={target.id} data={data} topic={target}/>
			<h3>{target.name} · {scopeLabel(target.scope)}</h3>
			{!response ? <small role="status">{tr('memory-v2-loading')}</small> :
				!page || !entry ? <p className="mvc-callout">{response.error ?? (entry ? reasonText('source-invalid') :
					t('No current page. The underlying memories are listed below.','尚无可用主题页。下方列出基础记忆。','尚無可用主題頁。下方列出基礎記憶。'))}</p> :
					<div className="mvc-stack">
						<small>{dateText(entry.updatedAt)}</small>
						{page.summary.map((claim,index)=><div key={index} className="mvc-preview">
							<p className="mvc-text">{claim.text}</p><Inputs data={data} ids={claim.ids}/>
						</div>)}
						{!!page.timeline.length && <h3>{t('Timeline','时间线','時間軸')}</h3>}
						{page.timeline.map((event,i)=><div key={i} className="mvc-source">
							<small>{event.at}</small><p>{event.text}</p><Inputs data={data} ids={event.ids}/>
						</div>)}
						{!!page.links.length && <h3>{t('Related items','相关内容','相關內容')}</h3>}
						{page.links.map((link,i)=>{
							const peer=topics.find(topic=>topic.scope===target.scope && topic.name===link);
							return peer ? <Action key={i} onClick={()=>setId(peer.id)}>{peer.name}</Action> :
								entry.inputs.some(r=>r.recordId===link)?<Inputs key={i} data={data} ids={[link]}/>:<p key={i}>{link}</p>;
						})}
						{!!page.gaps.length && <h3>{t('Evidence gaps','依据缺口','依據缺口')}</h3>}
						{page.gaps.map((gap,index)=><p key={index}>{gap}</p>)}
					</div>}
			<h3>{t('Underlying memories','基础记忆','基礎記憶')}</h3>
			<Inputs data={data} ids={target.records.map(r=>r.id)}/>
		</>}
	</section>;
}

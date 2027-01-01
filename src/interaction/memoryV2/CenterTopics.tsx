import type { WikiQuestionTarget } from '../../orchestration/memoryV2/types';
import { useMemo, useState } from 'react';
import { Button } from '../../ui/Button';
import type { ConsolidationSuggestion } from '../../orchestration/memoryV2/consolidationReview';
import { Select, SelectOption } from '../../ui/Select';
import { tr } from '../locales/translate';
import { WikiPanel } from './WikiPanel';
import type { MemoryV2DerivedItem } from '../../orchestration/memoryV2/types';
import type { DreamProposal, DreamProposalType } from '../../orchestration/memoryV2/backgroundContract';
import { MemoryV2Error } from '../../orchestration/memoryV2/types';
import { Action, Check, recordTitle, scopeLabel, t, useRead, type CenterData } from './CenterShared';


function currentInputs(data:CenterData,item:MemoryV2DerivedItem) {
	if (item.status!=='valid' || !item.inputs.length || !item.content) return false;
	const now=Date.now();
	return item.inputs.every(input=>data.records.some(r=>r.id===input.recordId && r.version===input.version &&
		r.scope.type===item.scope.type && r.scope.key===item.scope.key && r.status==='active' && r.verification==='ok' &&
		(r.validity.from==null || r.validity.from<=now) && (r.validity.until==null || r.validity.until>now)));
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

function Consolidate({data}:{data:CenterData}) {
	const {service,context,busy,workspace}=data;
	const [choice,setChoice]=useState<'personal'|'workspace'>(workspace?'workspace':'personal');
	if (data.readOnly) return null;
	return <details className="mvc-section">
		<summary>{t('Organize a scope','按范围整理','依範圍整理')}</summary>
		<div className="mvc-stack">
			<Select aria-label={tr('memory-v2-scope-label')} value={choice} disabled={busy} onValueChange={value=>{
					if(value==='personal'||value==='workspace'){setChoice(value);}
				}}>
					{workspace && <SelectOption value="workspace">{scopeLabel('workspace')}</SelectOption>}
					<SelectOption value="personal">{scopeLabel('personal')}</SelectOption>
				</Select>
			<Button disabled={busy || !data.enabled} onClick={()=>void data.run(async()=>{
				const count=await service.backgroundEnqueueConsolidation(context,{scopeType:choice});
				data.message(t('New queue entries','新增队列任务','新增佇列任務')+' · '+count);data.refresh();
			})}>{t('Organize now','立即整理','立即整理')}</Button>
		</div>
	</details>;
}

export function CenterTopics({data,history}:{data:CenterData;history:(target:WikiQuestionTarget)=>void}) {
	// 重查数据时只保留所选编号，正文、预览及许可均由当次可见列表重新生成。
	const selection=useState('');
	const {context,service}=data;
	const load=useMemo(()=>()=>service.libraryView(context,true),[service,context,data.revision]);
	const response=useRead(load);
	return <section className="mvc-stack">
		<h2>{t('Topic pages','主题页','主題頁')}</h2>
		<Consolidate data={data}/>
		{response?.value ? <WikiPanel isCurrent={response.value.isCurrent} selection={selection} data={data} topics={response.value.topics} history={history}/> :
			<small role="status">{response?.error??tr('memory-v2-loading')}</small>}
	</section>;
}

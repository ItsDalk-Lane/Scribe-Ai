import { useMemo, useState } from 'react';
import { Button } from '../../ui/Button';
import { tr } from '../locales/translate';
import { MemoryV2Error, type MemoryV2Record } from '../../orchestration/memoryV2/types';
import type { MemoryV2WritePreview } from '../../orchestration/memoryV2/toolTypes';
import { Action, Check, dateText, reasonText, recordTitle, scopeLabel, statusLabel, t, useRead, type CenterData } from './CenterShared';
import { pendingContexts } from './dispatchView';
import { memoryWorkspaceRoot } from '../memory/memoryCommon';
import { MemoryHistoryTab } from '../memory/MemoryHistoryTab';
import { CenterQueue } from './CenterQueue';
import { CenterImport } from './CenterImport';
import { CenterExtraction } from './CenterExtraction';
import { CenterSuggestions, CenterTopics } from './CenterTopics';

function changeLabel(value:string) {
	switch(value) {
		case 'create':case 'remember':return tr('memory-v2-new');
		case 'pin':return t('Pinned','设为常驻','設為常駐');
		case 'unpin':return t('Unpinned','取消常驻','取消常駐');
		case 'reorder':return t('Pin order','常驻调序','常駐調序');
		case 'auto-create':return t('Background extraction','自动提取','自動擷取');
		case 'import-update':return t('Import update','更新导入','更新匯入');
		case 'merge':return t('Merge','合并','合併');
		case 'correct':return t('Correction','更正','更正');
		case 'supersede':return t('Replacement','取代','取代');
		case 'disable':return tr('memory-v2-disable');
		case 'restore':return tr('memory-v2-restore');
		case 'forget':return tr('memory-v2-forget');
		case 'import-create':return t('Legacy import','旧版导入','舊版匯入');
		case 'undo':return t('Undo','撤销','復原');
		default:return t('Memory change','记忆变更','記憶變更');
	}
}

function PendingWrite({data,preview}:{data:CenterData;preview:MemoryV2WritePreview}) {
	const [pin,setPin]=useState(false);
	const [share,setShare]=useState(false);
	const {service,context,busy}=data;
	const target=data.records.find(record=>record.id===preview.targetId && record.status!=='forgotten' && record.status!=='purged');
	const expired=preview.expiresAt<=Date.now() || (!!preview.targetId && (!target || (preview.expectedVersion!=null && target.version!==preview.expectedVersion)));
	const act=(apply:boolean)=>void data.run(async()=>{
		if (apply) {
			const [live]=await pendingContexts(service,context,data.host);
			if(!live) throw new MemoryV2Error('denied','');
			const current=await service.getPendingWrite(live,preview.id);
			if(!current || current.status!=='preview' || current.expiresAt<=Date.now() ||
				JSON.stringify(current)!==JSON.stringify(preview)) throw new MemoryV2Error('conflict','');
		}
		const result=apply?await service.confirmWrite(context,preview.id):await service.cancelWrite(context,preview.id);
		data.refresh();
		if (result.status==='applied' && result.id) data.saved(result.id);
		else if (result.status==='cancelled') data.message(t('Cancelled','已取消','已取消'));
		else data.message(reasonText(result.reason || result.status));
	});
	return <div className="mvc-preview mvc-stack">
		<strong>{changeLabel(preview.action)}{preview.scope && ' · '+scopeLabel(preview.scope)}</strong>
		<small>{t('Expires','到期','到期')} · {dateText(preview.expiresAt)}</small>
		{expired ? <p>{reasonText('version-changed')}</p> : <>
			<blockquote className="mvc-text">{preview.quote}</blockquote>
			<div className={target?'mvc-pair':''}>
				{target && <div><strong>{recordTitle(target)} · v{target.version}</strong><p className="mvc-text">{target.summary}</p></div>}
				{preview.text && <div><strong>{tr('memory-v2-short-label')}</strong><p className="mvc-text">{preview.text}</p></div>}
			</div>
			{preview.estimatedTokens!=null && <small>≈ {preview.estimatedTokens} Token</small>}
			{preview.residentBudgetTokens!=null && preview.residentUsedTokens!=null &&
				<small>{tr('memory-v2-preview-budget',{used:preview.residentUsedTokens,cap:preview.residentBudgetTokens})}</small>}
			{preview.wouldExceedBudget && <small>{reasonText('常驻超额')}</small>}
			{preview.pin && <Check checked={pin} onChange={setPin} disabled={busy} label={tr('memory-v2-confirm-pin')}/>}
			{preview.scope==='personal' && <Check checked={share} onChange={setShare} disabled={busy} label={tr('memory-v2-confirm-share')}/>}
		</>}
		<div className="mvc-actions">
			{!expired && <Button variant="primary" disabled={busy || !data.enabled || (preview.pin && !pin) || (preview.scope==='personal' && !share)}
				onClick={()=>act(true)}>{t('Confirm change','确认变更','確認變更')}</Button>}
			<Action disabled={busy} onClick={()=>act(false)}>{tr('memory-v2-cancel')}</Action>
		</div>
	</div>;
}

function Records({data,records}:{data:CenterData;records:MemoryV2Record[]}) {
	return <div className="mvc-stack">{!records.length ? <small>{tr('memory-v2-empty')}</small> : records.map(r=>
		<div key={r.id} className="mvc-source">
			<div className="mvc-between">
				<strong>{recordTitle(r)}</strong><small>{dateText(r.updatedAt)}</small>
			</div>
			<small>{scopeLabel(r.scope.type)} · {statusLabel(r.status)} · v{r.version}</small>
			{r.status!=='forgotten' && r.status!=='purged' && r.title && <p className="mvc-text">{r.summary}</p>}
			<Action icon="arrow-right" onClick={()=>data.showRecord(r.id)}>{t('Open details','打开详情','開啟詳情')}</Action>
		</div>)}</div>;
}

function ReviewQueue({data}:{data:CenterData}) {
	const {service,context,readOnly}=data;
	// 聊天写入待办只接受真实、完整的会话及任务绑定，不根据跳转参数补造授权。
	const load=useMemo(()=>!readOnly && context.conversationId ? async()=>{
		const result=[];
		for(const bound of await pendingContexts(service,context,data.host)){
			for(const item of await service.listPendingWrites(bound)){
				if (item.status==='preview') result.push({item,bound});
			}
		}
		return result;
	}:undefined,[context,service,readOnly,data.host,data.revision]);
	const response=useRead(load);
	const pending=response?.value ?? [];
	return <section className="mvc-stack">
		{load && !response && <small role="status">{tr('memory-v2-loading')}</small>}
		{response?.error && <p role="alert">{response.error}</p>}
		{pending.length>0 && <h3>{t('Chat write requests','聊天写入请求','對話寫入請求')}</h3>}
		{pending.map(({item,bound})=><PendingWrite key={item.id} data={{...data,context:bound}} preview={item}/>)}
		{(['conflict','pending'] as const).map(status=><div className="mvc-stack" key={status}>
			<h2>{statusLabel(status)}</h2>
			<Records data={data} records={data.records.filter(record=>record.status===status)}/>
		</div>)}
	</section>;
}

function OperationHistory({data}:{data:CenterData}) {
	const {service,context,busy,revision}=data;
	const [path,setPath]=useState<number[]>([]);
	const before=path.at(-1);
	const load=useMemo(()=>()=>service.listChanges(context,before),[service,context,before,revision]);
	const response=useRead(load);
	const page=response?.value;
	return <details className="mvc-section">
		<summary>{t('Change history, including non-reversible actions','变更历史，含不可撤销操作','變更歷程，含不可復原操作')}</summary>
		{!response ? <p role="status">{tr('memory-v2-loading')}</p> : response.error ? <p role="alert">{response.error}</p> :
			!page?.rows.length ? <p>{tr('memory-v2-empty')}</p> :
			page.rows.map(op=><div className="mvc-source" key={op.id}>
				<strong>{changeLabel(op.action)} · {dateText(op.at)}</strong>
				{op.undone && <small>{t('Undone','已撤销','已復原')}</small>}
				{op.targets.map(target=>{
					const r=data.records.find(row=>row.id===target.id);
					return r && <Action key={r.id} disabled={busy} onClick={()=>data.showRecord(r.id)}>
						{recordTitle(r)}{target.version!==undefined && ' · v'+target.version}
					</Action>;
				})}
			</div>)}
		{path.length>0 && <Action disabled={busy} onClick={()=>setPath(prev=>prev.slice(0,-1))}>{t('Newer','较新记录','較新記錄')}</Action>}
		{page?.next && <Action disabled={busy} onClick={()=>setPath(prev=>[...prev,page.next!])}>{t('Older','较早记录','較早記錄')}</Action>}
	</details>;
}

function Changes({data}:{data:CenterData}) {
	const {service,context}=data;
	const load=useMemo(()=>()=>service.listInvalidations(context),[service,context,data.revision]);
	const events=useRead(load);
	const changes=data.records.slice().sort((a,b)=>b.updatedAt-a.updatedAt);
	return <section className="mvc-stack">
		{!data.readOnly && <>
			<h2>{t('Recent reversible changes','近期可撤销变更','近期可復原變更')}</h2>
			{!data.operations.length && <p>{t('No reversible changes in this view.','当前范围没有可撤销的变更。','目前範圍沒有可復原的變更。')}</p>}
			{data.operations.map(op=><div key={op.operationId} className="mvc-source">
				<div className="mvc-between">
					<strong>{changeLabel(op.action)} · {dateText(op.appliedAt)}</strong>
					<Action icon="undo-2" disabled={data.busy} onClick={()=>data.undo(op.operationId)}>{changeLabel('undo')}</Action>
				</div>
				{op.targetIds.map(id=>{
					const record=data.records.find(r=>r.id===id);
					return record && <Action key={id} onClick={()=>data.showRecord(id)}>{recordTitle(record)} · v{record.version}</Action>;
				})}
			</div>)}
		</>}
		<OperationHistory data={data}/>
		<details className="mvc-section"><summary>{t('Invalidations','失效记录','失效記錄')}</summary>
			{!events ? <p role="status">{tr('memory-v2-loading')}</p> : events.error ? <p role="alert">{events.error}</p> :
				!events.value?.length ? <p>{tr('memory-v2-empty')}</p> : events.value.slice().reverse().map(event=>{
					const r=data.records.find(record=>record.id===event.targetId);
					return <div className="mvc-source" key={event.id}>
						<small>{dateText(event.createdAt)} · {reasonText(event.reason)}</small>
						{r ? <Action onClick={()=>data.showRecord(r.id)}>{recordTitle(r)}</Action> : <small>{event.targetId}</small>}
						{event.resolvedAt && <small>{t('Resolved','已处理','已處理')} · {dateText(event.resolvedAt)}</small>}
					</div>;
				})}
		</details>
		<h2>{t('Latest version by memory','各条记忆的最近变更','各條記憶的最近變更')}</h2>
		<Records data={data} records={changes}/>
	</section>;
}

export function CenterHistory({data}:{data:CenterData}) {
	const [page,setPage]=useState('review');
	// 消息账本按宿主提供的库根归组，系统真实路径可能带有额外的目录前缀。
	const historyPath = page==='history-search' && data.workspace?.root && data.host
		? memoryWorkspaceRoot(data.host.app) : data.workspace?.canonicalPath;
	const pages: [string,string][]=[
		['review',t('Review & conflicts','待确认与冲突','待確認與衝突')],
		['topics',t('Topics','主题页','主題頁')],
		['suggestions',t('Suggestions','整理建议','整理建議')],
		['sources',t('Memory sources','记忆来源','記憶來源')],
		...(data.host?.services.memory?.memories && data.workspace
			? [['history-search',t('Chat originals','聊天原话','聊天原文')] as [string,string]] : []),
		...(!data.readOnly ? [
			['extract',t('History extraction','历史提炼','歷程提煉')],
			['import',t('Import legacy','导入旧版','匯入舊版')],
		] as [string,string][]:[]),
		['jobs',t('Jobs & usage','任务与用量','任務與用量')],
		['changes',t('Changes','变更记录','變更記錄')],
		['removed',t('Restore & purge','恢复与清除','恢復與清除')],
	];
	return <div className="mvc-history">
		<nav className="mvc-sections" aria-label={t('Organize & history','整理与历史','整理與歷程')}>
			{pages.map(([id,label])=><Button key={id} variant="ghost" disabled={data.busy} aria-pressed={id===page} onClick={()=>setPage(id)}>{label}</Button>)}
		</nav>
		<div className="mvc-history-content" key={page}>
			{page==='review' && <ReviewQueue data={data}/>}
			{page==='topics' && <CenterTopics data={data}/>}
			{page==='suggestions' && <CenterSuggestions data={data}/>}
			{page==='history-search' && data.host && data.workspace && historyPath && <section className="mvc-stack">
				<h2>{t('Chat originals','聊天原话','聊天原文')}</h2>
				<MemoryHistoryTab key={data.workspace.key} host={data.host} workspacePath={historyPath}
					workspacePaths={[historyPath]} readOnly={data.readOnly} />
			</section>}
			{page==='sources' && <section className="mvc-stack">
				<h2>{tr('memory-v2-sources')}</h2>
				<small>{t('Open a memory and select a source to verify and locate the original.',
					'在记忆详情中选择来源，核验后定位原话。','在記憶詳情中選擇來源，驗證後定位原文。')}</small>
				<Records data={data} records={data.records.filter(r=>r.sourceIds.length && r.status!=='forgotten' && r.status!=='purged')}/>
			</section>}
			{page==='extract' && <CenterExtraction data={data}/>}
			{page==='import' && <CenterImport data={data}/>}
			{page==='jobs' && <CenterQueue data={data}/>}
			{page==='changes' && <Changes data={data}/>}
			{page==='removed' && <section className="mvc-stack">
				<h2>{t('Disabled and forgotten memories','已停用和已忘记的记忆','已停用和已忘記的記憶')}</h2>
				<Records data={data} records={data.records.filter(r=>r.status==='disabled'||r.status==='forgotten')}/>
			</section>}
		</div>
	</div>;
}

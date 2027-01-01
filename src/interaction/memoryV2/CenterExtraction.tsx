import type { WikiQuestionTarget } from '../../orchestration/memoryV2/types';
import { useEffect, useRef, useState } from 'react';
import { Button } from '../../ui/Button';
import { Input } from '../../ui/Input';
import { Textarea } from '../../ui/Textarea';
import { normalizeWorkspacePath } from '../../orchestration/settings/memoryPaths';
import { publicServiceAddress } from '../../communication/serviceAddress';
import { MemoryV2Error, type MemoryV2HistoryPreview, type MemoryV2RecipientBinding } from '../../orchestration/memoryV2/types';
import { tr } from '../locales/translate';
import { Action, Check, centerError, dateText, reasonText, t, workspaceLabel, type CenterData } from './CenterShared';

function parseIds(text:string) {
	return [...new Set(text.trim().split(/[\s,，]+/u).filter(Boolean))];
}

export function Receiver({value}:{value:MemoryV2RecipientBinding|undefined}) {
	return <div className="mvc-source">
		<strong>{t('Recipient','接收方','接收方')}</strong>
		{value ? <><p>{value.providerId} · {value.model}</p>
			<small>{value.protocol} · {publicServiceAddress(value.baseUrl) ?? t('Address unavailable','无法显示服务地址','無法顯示服務位址')}</small></>
			:<p>{reasonText('recipient-missing')}</p>}
	</div>;
}

function previewReason(reason:string) {
	switch (reason) {
		case 'date-range': case 'outside-date-range':return t('Outside the date range','不在日期范围内','不在日期範圍內');
		case 'invalid-run': case 'missing-identity':return t('No verifiable task','没有可核验的任务','沒有可驗證的任務');
		case 'excluded-entry':return t('Excluded entry type','该入口不参与提炼','此入口不參與提煉');
		case 'not-completed':return t('Task incomplete','任务未完成','任務未完成');
		case 'authorization-unavailable':return t('Cannot verify permission','无法核验授权','無法驗證授權');
		default:return reasonText(reason);
	}
}

function Bounds({preview}:{preview:MemoryV2HistoryPreview}) {
		return <div className="mvc-stack">
		<p>{t('Dates','日期','日期')} · {preview.dateRange.start ?? '—'} — {preview.dateRange.end ?? '—'}</p>
		<p>{t('Eligible tasks','可提炼任务','可提煉任務')} · {preview.available.length}</p>
		<p>{t('Projected input','预计提炼输入','預估提煉輸入')} · {preview.estimatedInputBytes} B</p>
		<small>{t('Output size and cost depend on the model and results.','输出量与费用取决于模型及实际结果。','輸出量與費用取決於模型及實際結果。')}</small>
	</div>;
}

function ConversationPicker({data,selected,onChange}:{data:CenterData;selected:string[];onChange:(ids:string[])=>void}) {
	const [open,setOpen]=useState(false);
	const [limit,setLimit]=useState(20);
	const [archived,setArchived]=useState(false);
	const [page,setPage]=useState<{rows:{id:string;title:string;updatedAt:number}[];more:boolean;error?:string}>();
	const store=data.host?.services.orchestration.conversations;
	const key=data.workspace?.key;
	const {service,context}=data;
	useEffect(()=>{
		if(!open || !store?.historyPage || !key || data.readOnly)return;
		const controller=new AbortController();
		setPage(undefined);
		const list=async()=>{
			const management=await service.management(context);
			const actual=management.workspaces.find(row=>row.key===key && row.current);
			if(!actual || management.readOnly || !store.historyPage)throw new MemoryV2Error('workspace-unavailable','');
			const selectedPath=normalizeWorkspacePath(actual.canonicalPath);
			const result=await store.historyPage({signal:controller.signal,archived,omitFolders:true,
				scopes:[{paths:[actual.canonicalPath],includeVault:actual.root,group:actual.key,limit}]});
			if(controller.signal.aborted)return;
			const rows=result.rows.filter(row=>row.kind!=='dialog' && (row.workspacePath?
				normalizeWorkspacePath(row.workspacePath)===selectedPath:actual.root))
				.map(({id,title,updatedAt})=>({id,title,updatedAt}));
			setPage({rows,more:result.more.length>0});
		};
		void list().catch(error=>{if(!controller.signal.aborted)setPage({rows:[],more:false,error:centerError(error)});});
		return ()=>controller.abort();
	},[open,store,key,archived,limit,service,context,data.readOnly]);
	if (!store?.historyPage || !key || data.readOnly) return null;
	return <details className="mvc-section" open={open} onToggle={event=>setOpen(event.currentTarget.open)}>
		<summary>{t('Choose conversations in this workspace','从当前工作区选择会话','從目前工作區選擇對話')}</summary>
		{open && <div className="mvc-stack">
			<Check label={t('Browse archived conversations','查看归档会话','檢視封存對話')} disabled={data.busy} checked={archived}
				onChange={value=>{setArchived(value);setLimit(20);setPage(undefined);}}/>
			{!page ? <small role="status">{tr('memory-v2-loading')}</small> : page.error ? <p role="alert">{page.error}</p> :
				!page.rows.length ? <small>{t('No matching conversations','没有符合条件的会话','沒有符合條件的對話')}</small> :
					page.rows.map(row=><Check key={row.id} label={(row.title || row.id)+' · '+dateText(row.updatedAt)}
						disabled={data.busy} checked={selected.includes(row.id)}
						onChange={v=>onChange(v?[...selected,row.id]:selected.filter(id=>id!==row.id))}/>)}
			{page?.more && <Action disabled={data.busy} onClick={()=>setLimit(n=>n+20)}>{t('Show more','显示更多','顯示更多')}</Action>}
		</div>}
	</details>;
}

export function CenterExtraction({data,wiki}:{data:CenterData;wiki?:WikiQuestionTarget}) {
	const {context,workspace,service,busy}=data;
	const [ids,setIds]=useState(wiki?'':context.conversationId??'');
	const [tasks,setTasks]=useState('');
	const [start,setStart]=useState('');
	const [end,setEnd]=useState('');
	const [preview,setPreview]=useState<MemoryV2HistoryPreview>();
	const [confirm,setConfirm]=useState(false);
	const [count,setCount]=useState<number>();
	const ticket=useRef<string|undefined>(undefined);
	const generation=useRef(0);
	const discard=()=>{
		generation.current++;
		const token=ticket.current;
		ticket.current=undefined;
		if(token) void service.cancelHistoryPreview(context,token).catch(()=>undefined);
	};
	useEffect(()=>discard,[service,context]);
	if (data.readOnly) return <p>{tr('memory-v2-readonly-hint')}</p>;
	if (!workspace || context.conversationKind==='dialog') return <p>{reasonText('workspace-unavailable')}</p>;
	const recipient=service.backgroundReceivers().extract;
	const receiverChanged=preview && preview.recipient?.fingerprint!==recipient?.fingerprint;
	const invalidDates=!!start && !!end && start>end;
	const conversationIds=parseIds(ids);
	const taskIds=parseIds(tasks);
	const invalidate=()=>{discard();setPreview(undefined);setConfirm(false);setCount(undefined);};
	const scan=()=>void data.run(async()=>{
		invalidate();
		const seq=generation.current;
		const receiver=service.backgroundReceivers().extract;
		if (!receiver) throw new MemoryV2Error('denied','',{reason:'recipient-missing'});
		const result=await service.previewHistoryExtraction(context,{wiki,conversationIds,recipient:receiver,
			...(taskIds.length && {taskIds}),...(start && {dateStart:start}),...(end && {dateEnd:end})});
		if(seq!==generation.current || result.workspaceKey!==workspace.key){
			await service.cancelHistoryPreview(context,result.token);
			if(seq!==generation.current)return;
			throw new MemoryV2Error('workspace-unavailable','');
		}
		ticket.current=result.token;
		setPreview(result);
	});
	const enqueue=()=>void data.run(async()=>{
		if (!preview || !confirm || !preview.available.length || !preview.recipient) return;
		const receiver=service.backgroundReceivers().extract;
		if (!receiver || receiver.fingerprint!==preview.recipient.fingerprint||ticket.current!==preview.token){
			invalidate();
			throw new MemoryV2Error('denied','',{reason:'recipient-changed'});
		}
		ticket.current=undefined;
		invalidate();
		const grant=await service.authorizeHistoryExtraction(context,{token:preview.token,recipient:receiver,confirm:true})
			.catch(async error=>{await service.cancelHistoryPreview(context,preview.token);throw error;});
		const enqueued=await service.backgroundEnqueueHistory(context,grant);
		setCount(enqueued);data.refresh();
	});
	const conversations=t('Conversation IDs','会话编号','對話編號');
	const taskLabel=t('Task IDs (optional)','任务编号（可选）','任務編號（可選）');
	const dateFrom=t('From (inclusive)','起始日期（含）','起始日期（含）');
	const dateTo=t('To (inclusive)','结束日期（含）','結束日期（含）');
	return <section className="mvc-stack">
		<h2>{t('Extract from history','历史提炼','歷程提煉')} · {workspaceLabel(workspace)}</h2>
		<small>{workspace.canonicalPath}</small>
		{wiki && <p>{wiki.question} · {wiki.topic}</p>}
		<p>{t('Enter one ID per line. The preview reads only the selected conversations locally. Excluded and incomplete tasks are skipped.',
			'每行一个编号。预览只在本机读取指定会话，跳过被排除和未完成的任务。','每行一個編號。預覽只在本機讀取指定對話，略過已排除和未完成的任務。')}</p>
		<ConversationPicker data={data} selected={conversationIds} onChange={next=>{invalidate();setIds(next.join('\n'));}}/>
		<div className="mvc-pair">
			<label>{conversations}<Textarea aria-label={conversations} rows={3} disabled={busy} value={ids} onChange={e=>{invalidate();setIds(e.currentTarget.value);}}/></label>
			<label>{taskLabel}<Textarea aria-label={taskLabel} rows={3} disabled={busy} value={tasks} onChange={e=>{invalidate();setTasks(e.currentTarget.value);}}/></label>
		</div>
		{context.conversationId && <Action disabled={busy} onClick={()=>{invalidate();setIds(context.conversationId??'');setTasks('');}}>
			{t('Use current conversation','使用当前会话','使用目前對話')}</Action>}
		<div className="mvc-pair">
			<label>{dateFrom}<Input type="date" aria-label={dateFrom} disabled={busy} value={start} onChange={e=>{invalidate();setStart(e.currentTarget.value);}}/></label>
			<label>{dateTo}<Input type="date" aria-label={dateTo} disabled={busy} value={end} onChange={e=>{invalidate();setEnd(e.currentTarget.value);}}/></label>
		</div>
		{invalidDates && <p role="alert">{reasonText('invalid')}</p>}
		<Receiver value={preview?.recipient ?? recipient}/>
		<Button disabled={busy || !data.enabled || !recipient || !conversationIds.length || invalidDates} onClick={scan}>{tr('memory-v2-preview')}</Button>
		{preview && <section className="mvc-preview mvc-stack">
			<Bounds preview={preview}/>
			{!!preview.suggestions?.length && <div className="mvc-stack">
				<small>{t('These messages mention the topic and the missing field. Pick one to narrow the batch, then preview again.',
					'以下用户原话同时提到了主题和待核实字段。选择一项可缩小批次，之后请重新预览。',
					'以下使用者原話同時提到主題和待核實欄位。選一項可縮小批次，之後請重新預覽。')}</small>
				{preview.suggestions.map(s=><Action key={s.conversationId+':'+s.taskId} disabled={busy} onClick={()=>{
					invalidate();setIds(s.conversationId);setTasks(s.taskId);
					if(s.day){setStart(s.day);setEnd(s.day);}
				}}>{s.conversationId} · {s.taskId} {s.day&&' · '+s.day+' UTC'}</Action>)}
			</div>}
			<details open><summary>{t('Eligible tasks','可提炼任务','可提煉任務')} · {preview.available.length}</summary>
				{preview.available.map(item=><p key={item.conversationId+':'+item.taskId}>{item.conversationId} · {item.taskId}</p>)}
			</details>
			{!!preview.skipped.length && <details><summary>{t('Reasons for skipping tasks','任务跳过原因','任務略過原因')}</summary>
				{[...new Set(preview.skipped.map(item=>previewReason(item.reason)))].map(reason=><p key={reason}>{reason}</p>)}
			</details>}
			{receiverChanged && <p role="alert">{reasonText('recipient-changed')}</p>}
			{!!preview.available.length && !receiverChanged && data.enabled && <>
				<Check disabled={busy} checked={confirm} onChange={setConfirm} label={t('Allow this batch of eligible excerpts to be sent to the listed model for extraction and reconciliation. Charges may apply.',
					'仅授权这批可用原文片段发送给上述模型进行提炼和裁决，可能产生费用。','僅授權這批可用原文片段傳送給上述模型進行提煉和裁決，可能產生費用。')}/>
				<Button variant="primary" disabled={busy || !confirm || !preview.recipient} onClick={enqueue}>{t('Authorize once and queue','单次授权并加入队列','單次授權並加入佇列')}</Button>
			</>}
			<Action disabled={busy} onClick={invalidate}>{tr('memory-v2-cancel')}</Action>
		</section>}
		{count!=null && <p role="status">{t('Queued','已加入队列','已加入佇列')} · {count}</p>}
	</section>;
}

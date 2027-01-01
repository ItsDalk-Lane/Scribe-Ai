import { useEffect, useState } from 'react';
import { Button } from '../../ui/Button';
import { Select, SelectOption } from '../../ui/Select';
import type { MemoryV2Service } from '../../orchestration/memoryV2/service';
import type { MemoryV2Context, MemoryV2EffectiveSettings } from '../../orchestration/memoryV2/types';
import { estimateTextTokens, renderBudgetCard, residentPayload } from '../../orchestration/memoryV2/budget';
import type { MemoryV2QuickCard } from '../../orchestration/memoryV2/quickTypes';
import type { DispatchAudit } from '../../orchestration/memoryV2/dispatchAudit';
import type { MemoryHost } from '../memory/memoryCommon';
import { localizeUi } from '../uiLanguage';
import { dispatches, resolveDispatch, sendsForRecord, type DeliveryReason, type DeliveryResult, type MemoryDispatch } from './dispatchView';

interface DeliveryProps {
	service: MemoryV2Service;
	context: MemoryV2Context;
	host?: MemoryHost;
	readOnly?: boolean;
	onChanged?: () => void;
	requestId?: string;
	taskId?: string;
	recordId?: string;
	onShowRecord?: (id: string) => void;
}
const ui = localizeUi;

function outcomeLabel(outcome:MemoryDispatch['outcome']) {
	return {
		failed:ui('Failed after dispatch','发出后失败','傳送後失敗'),
		cancelled:ui('Cancelled after dispatch','发出后取消','傳送後取消'),
		success:ui('Transmission completed','传输已完成','傳輸已完成'),
		unknown:ui('Transmission outcome unknown','传输结果未确认','傳輸結果未確認'),
	}[outcome];
}

function reasonLabel(reason: DeliveryReason) {
	return {
		invalid: ui('Delivery could not be confirmed.','派发记录不完整，无法确认发送内容。','傳送記錄不完整，無法確認傳送內容。'),
		revoked: ui('Access is off or no longer granted.','相关权限未开启或已撤回。','相關權限未開啟或已撤回。'),
		scope: ui('Open this request in its original chat and workspace.','请在原对话和工作区查看这次请求。','請在原對話和工作區查看這次請求。'),
		recipient: ui('The model or its destination changed.','接收模型或服务地址已改变。','接收模型或服務位址已變更。'),
		source: ui('A source or record version is no longer available.','来源已失效或条目版本已改变。','來源已失效或項目版本已變更。'),
		changed: ui('The task or configuration has changed. Historical text is hidden.','任务或设置有变化，已隐藏原发送内容。','任務或設定有變更，已隱藏原傳送內容。'),
		unavailable: ui('The local record is unavailable.','无法读取本地记录。','無法讀取本機記錄。'),
	}[reason];
}

function omissions(counts?: DispatchAudit['resident']) {
	if (!counts) return '';
	const reasons = [
		[counts.capacity,ui('block budget','区块预算不足','區塊預算不足')],
		[counts.context,ui('request budget','整次请求容量不足','整次請求容量不足')],
		[counts.disabled,ui('disabled','已关闭','已關閉')],
		[counts.limit,ui('item limit','超过条数上限','超過筆數上限')],
		[counts.other,ui('ineligible','未满足装入条件','未符合載入條件')],
	] as const;
	return reasons.filter(([n]) => n > 0).map(([n,label]) => label+' × '+n).join(' · ');
}

function CardList({ cards, dispatch, channel, show }: {
	show?: (id: string) => void;
	cards: MemoryV2QuickCard[]; dispatch: MemoryDispatch; channel: 'resident'|'recall';
}) {
	const block = dispatch.selection![channel];
	const audit = dispatch.attempt.audit;
	const excluded = omissions(audit?.[channel]);
	const pinned = channel === 'resident';
	const payload=pinned && cards.length ? residentPayload(cards) : '';
	return <section className="scribe-v2-sent-block">
		<h4>{pinned ? ui('Pinned · position 1','常驻 · 位置一','常駐 · 位置一') : ui('Recalled · position 2','召回 · 位置二','召回 · 位置二')}</h4>
		{pinned ? payload && <p className="scribe-source-help">{payload.split('\n').length} {ui('lines','行','行')} · {new TextEncoder().encode(payload).length} B (UTF-8)</p>
			: <p className="scribe-source-help">{ui('Estimated','估算','估算')} {block.tokens} / {block.budgetTokens} Token · {ui('Remaining','剩余','剩餘')} {Math.max(0,block.budgetTokens-block.tokens)}</p>}
		{!block.enabled ? <p>{ui('Off for this request','本次请求已关闭','本次請求已關閉')}</p>
			: !cards.length && <p>{ui('No items sent','本次没有发送条目','本次沒有傳送項目')}</p>}
		{cards.map((card,i) => <article key={card.recordId}>
			<strong>{pinned ? card.id==='notice' ? ui('Unread','未读提示','未讀提示') : card.id.startsWith('R') ? ui('Personal rule','个人铁律','個人鐵律') : card.id : card.title || card.id}</strong>
			<p>{card.text}</p>
			{card.when && <p>{card.when}</p>}
			<small>
				{pinned ? ui('Personal rules and topic directory','个人铁律和主题目录','個人鐵律與主題目錄')
					: audit?.parallel.includes(i) ? ui('Parallel deep recall','并行深度回忆','平行深度回憶')
						: ui('Matched this task','与本次任务匹配','與本次任務相符')}
				{!pinned && <> · {card.recordId} v{card.version} · ≈ {estimateTextTokens(renderBudgetCard(card))} Token</>}
				{card.at && ' · '+card.at}
			</small>
			<p className="scribe-source-help">{ui('Sources','来源','來源')} {card.refs.join(' · ') || '—'}</p>
			{show && !pinned && <Button variant="ghost" size="sm" onClick={()=>show(card.recordId)}>
				{ui('Entry & sources','查看条目和来源','檢視項目與來源')}
			</Button>}
		</article>)}
		{excluded && <p>{ui('Omitted','未装入','未載入')} · {excluded}</p>}
	</section>;
}

function searchLabel(mode: string) {
	const labels: Record<string,string> = {
		fast:ui('Fast search','快速查询','快速查詢'), detail:ui('Details','条目详情','項目詳情'),
		relation:ui('Related entries','关联条目','關聯項目'), timeline:ui('Timeline','时间线','時間軸'),
		history:ui('Chat originals','聊天原话','聊天原文'), source:ui('Source','来源','來源'), deep:ui('Deep recall','深度回忆','深度回憶'),
	};
	return labels[mode] ?? ui('Memory search','记忆查询','記憶查詢');
}

function statusLabel(status: string) {
	const labels: Record<string,string> = {
		ok:ui('Returned','有结果','有結果'), empty:ui('No matches','无结果','無結果'),
		applied:ui('Saved','已保存','已儲存'),preview:ui('Preview only','预览，未保存','預覽，未儲存'),
		pending:ui('Pending','处理中','處理中'),conflict:ui('Conflict','冲突','衝突'),
		cancelled:ui('Cancelled','已取消','已取消'),budget:ui('Over budget','超出预算','超出預算'),
		denied:ui('Not authorized','未授权','未授權'),timeout:ui('Timed out','超时','逾時'),
		stale:ui('Outdated','已失效','已失效'),invalid:ui('Invalid','无效','無效'),
	};
	return labels[status] ?? ui('Unavailable','不可用','無法使用');
}

function ReceiptList({ result, dispatch, show }: {result: DeliveryResult; dispatch: MemoryDispatch; show?: (id: string) => void}) {
	if ('reason' in result) return <p role="status">{reasonLabel(result.reason)}</p>;
	const { resident,recall,tools } = result.detail;
	const audit = dispatch.attempt.audit;
	return <>
		<CardList cards={resident} channel="resident" dispatch={dispatch} show={show} />
		<CardList cards={recall} channel="recall" dispatch={dispatch} show={show} />
		<section className="scribe-v2-sent-block">
			<h4>{ui('Memory tool receipts','主动工具回执','主動工具回執')}</h4>
			{!audit ? <p>{ui('This older request has no per-request receipt mapping.','这次旧请求没有逐笔回执关联。','這次舊請求沒有逐筆回執關聯。')}</p>
				: !tools.length && !audit.unresolved && <p>{ui('No receipts sent','没有发送回执','沒有傳送回執')}</p>}
			{audit && audit.unresolved > 0 && <p>{ui('Unconfirmed receipts','无法确认的回执','無法確認的回執')} × {audit.unresolved}</p>}
			{tools.map(({receipt,tokens,wiki},i) => <article key={i}>
				{!receipt ? <span>{reasonLabel('source')}</span> : <>
					<strong>{receipt.tool === 'SearchMemory' ? searchLabel(receipt.mode) : ui('Memory change','记忆变更','記憶變更')}</strong>
					<p>{statusLabel(receipt.status)} · ≈ {tokens} Token</p>
					{wiki&&<p>{wiki.continuation?ui('Continuation','续读','續讀'):ui('First section','首段','首段')}
						{' · '}{ui('Members','成员','成員')} {wiki.members}
						{' · '}{ui('Links','关系','關係')} {wiki.links}
						{' · '}{ui('Open questions','待核问题','待核問題')} {wiki.gaps}
						{wiki.claims!==undefined&&<> · {ui('Claims','断言','斷言')} {wiki.claims}
							{' · '}{ui('State labels','状态标签','狀態標籤')} {wiki.states}
							{' · '}{ui('Document locations','原文位置','原文位置')} {wiki.locations}</>}
					</p>}
					{receipt.tool === 'SearchMemory' ? receipt.items.map(item =>
						<p key={item.alias}>{item.alias} · {item.recordId} v{item.version} · {ui('Sources','来源','來源')} × {item.sourceFingerprints.length}</p>)
						: receipt.id && <p>{receipt.id} {receipt.v === null ? '' : 'v'+receipt.v}</p>}
				</>}
			</article>)}
		</section>
	</>;
}

function Preview({settings}: {settings: MemoryV2EffectiveSettings}) {
	return <section className="scribe-v2-sent-block">
		<h4>{ui('Budget preview','预算预览','預算預覽')}</h4>
		<p>{ui('No confirmed dispatch. These limits do not indicate a send.','没有可确认的发送记录。这里仅显示当前设置。','沒有可確認的傳送記錄。這裡僅顯示目前設定。')}</p>
		{!settings.masterEnabled ? <p>{statusLabel('denied')}</p> : <>
			<p>{ui('Pinned','常驻','常駐')} · {settings.residentEnabled ? settings.residentLines+ui(' lines · ',' 行 · ',' 行 · ')+settings.residentBytes+' B' : ui('Off','已关闭','已關閉')}</p>
			<p>{ui('Recalled','召回','召回')} · {settings.recallEnabled ? settings.recallBudgetTokens+' Token · ≤ '+settings.recallLimit : ui('Off','已关闭','已關閉')}</p>
		</>}
	</section>;
}

interface ViewState {
	key: string;
	sends: MemoryDispatch[];
	preview?: MemoryV2EffectiveSettings;
	reason?: DeliveryReason;
}
export function MemoryV2DeliveryPanel({service, context, host, readOnly, taskId, requestId, recordId, onShowRecord}: DeliveryProps) {
	const [showAll,setShowAll] = useState<string>();
	const filterId = !requestId && recordId && showAll !== recordId ? recordId : undefined;
	const [reload,setReload] = useState(0);
	const [view,setView] = useState<ViewState>();
	const [picked,setPicked] = useState<{key:string;value:string}>();
	const [checked,setChecked] = useState<{key:string;result:DeliveryResult}>();
	const scopeKey = JSON.stringify([context.conversationId,context.workspace?.path,context.managementViewWorkspaceKey,
		context.conversationKind,host?.services.localState?.memoryScope,taskId,requestId,filterId,readOnly]);
	const identity = JSON.stringify([scopeKey,reload]);
	useEffect(() => {
		let cancelled = false;
		const refresh = () => { if (!cancelled) setReload(n=>n+1); };
		const unsubscribe = service.subscribe(refresh);
		const load = async (): Promise<ViewState> => {
			const empty = {key:identity,sends:[]};
			if (readOnly) return {...empty,reason:'scope'};
			const view = await service.management(context);
			if (cancelled) return empty;
			if (view.readOnly) return {...empty,reason:'scope'};
			const conversation = context.conversationId;
			if (host && conversation && host.services.memoryV2 === service) {
				const snapshot = await host.services.orchestration.conversations.load(conversation);
				if (cancelled) return empty;
				const runs = taskId ? snapshot.runs.filter(run=>run.state.taskId===taskId) : snapshot.runs;
				const sends = runs.flatMap(run=>{
					const sent = dispatches(run,conversation,host.services.localState.memoryScope);
					return filterId ? sendsForRecord(run,sent,filterId) : sent;
				}).reverse();
				if (requestId && !sends.some(item=>item.key===requestId || item.attempt.requestId===requestId)) return {...empty,reason:'invalid'};
				if (sends.length || filterId) return {key:identity,sends};
				if (runs.some(run=>run.state.deliveryUnconfirmed)) return {...empty,reason:'invalid'};
			}
			const settings = await service.getSettings(context, context.conversationKind === 'dialog' ? undefined : view.workspaceKey ?? undefined);
			return {...empty,preview:settings.effective};
		};
		void load().then(next=>{ if (!cancelled) setView(next); },()=>{ if (!cancelled) setView({key:identity,sends:[],reason:'unavailable'}); });
		return ()=>{ cancelled=true;unsubscribe(); };
	},[service,context,host,readOnly,identity,requestId,filterId,taskId]);
	const current = view?.key === identity ? view : undefined;
	const target = picked?.key === scopeKey ? picked.value : requestId;
	const selected = target ? current?.sends.find(item=>item.key===target || item.attempt.requestId===target) : current?.sends[0];
	const detailKey = JSON.stringify([identity,selected?.key]);
	useEffect(()=>{
		let cancelled=false;
		if (selected && host) {
			void resolveDispatch(service,context,host,selected).then(result=>{
				if (!cancelled) setChecked({key:detailKey,result});
			},()=>{ if (!cancelled) setChecked({key:detailKey,result:{reason:'unavailable'}}); });
		}
		return ()=>{ cancelled=true; };
	},[service,context,host,selected,detailKey]);
	const loading=ui('Loading…','正在读取…','正在讀取…');
	return <div className="scribe-v2-sent">
		<style>{deliveryStyles}</style>
		{filterId && <div className="scribe-v2-sent-toolbar">
			<small>{ui('Filtered by entry','仅显示包含此条目的请求','僅顯示包含此項目的請求')} · {filterId}</small>
			<Button variant="ghost" size="sm" onClick={()=>setShowAll(filterId)}>{ui('All requests','全部请求','全部請求')}</Button>
		</div>}
		<div className="scribe-v2-sent-toolbar">
			{current?.sends.length ? <Select aria-label={ui('Request','选择请求','選擇請求')} value={selected?.key ?? null}
				onValueChange={value=>{if (value) setPicked({key:scopeKey,value});}}>
				{current.sends.map((item,index)=><SelectOption key={item.key} value={item.key}>
					{[ui('Request','请求','請求')+' '+(current.sends.length-index), item.attempt.requestId, ui('Attempt','尝试','嘗試')+' '+(item.attempt.attempt+1), item.attempt.send,outcomeLabel(item.outcome)].join(' · ')}
				</SelectOption>)}
			</Select> : null}
			<Button variant="ghost" size="sm" onClick={()=>setReload(n=>n+1)}>{ui('Refresh','刷新','重新整理')}</Button>
		</div>
		<p className="scribe-source-help">{ui('A sent item was included in the request. This does not show whether the model used it.',
			'已发送表示内容进入了请求。仅凭发送记录无法判断模型是否采用。','已傳送表示內容進入了請求。僅憑傳送記錄無法判斷模型是否採用。')}</p>
		{!current ? <p role="status">{loading}</p>
			: current.reason ? <p role="status">{reasonLabel(current.reason)}</p>
			: current.preview ? <Preview settings={current.preview}/>
			: selected ? <>
				<p role="status">{outcomeLabel(selected.outcome)}</p>
				{checked?.key === detailKey ? <ReceiptList dispatch={selected} result={checked.result} show={onShowRecord}/> : <p role="status">{loading}</p>}
			</> : <p role="status">{filterId ? ui('No confirmed request in this chat included that entry.','在当前对话中，没有查到包含该条目的已确认请求。','在目前對話中，沒有查到包含該項目的已確認請求。') : reasonLabel('invalid')}</p>}
	</div>;
}

const deliveryStyles = `
.scribe-v2-sent {
	display: flex;
	flex-direction: column;
	gap: var(--scribe-space-3, 12px);
	min-width: 0;
	padding: var(--scribe-space-3, 12px);
	overflow: auto;
	overflow-wrap: anywhere;
}
.scribe-v2-sent-toolbar {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	justify-content: space-between;
	gap: var(--scribe-space-2, 8px);
}
.scribe-v2-sent-toolbar > * { min-width: 0; max-width: 100%; }
.scribe-v2-sent-block {
	min-width: 0;
	padding: var(--scribe-space-3, 12px);
	border: 1px solid var(--background-modifier-border);
	border-radius: var(--radius-m);
	background: var(--background-primary);
}
.scribe-v2-sent-block h4, .scribe-v2-sent-block p { margin-block: 0.3em; }
.scribe-v2-sent-block article {
	border-top: 1px solid var(--background-modifier-border);
	padding-block: var(--scribe-space-3, 12px);
}
.scribe-v2-sent-block article:last-child { padding-bottom: 0; }
.scribe-v2-sent-block article p { white-space: pre-wrap; }
.scribe-v2-sent-block small { color: var(--text-muted); }
.scribe-v2-sent [role=status] { color: var(--text-muted); }
.scribe-v2-sent :focus-visible {
	outline: 2px solid var(--interactive-accent);
	outline-offset: 2px;
}
`;

import { useMemo } from 'react';
import { tr } from '../locales/translate';
import type { MemoryV2Record } from '../../orchestration/memoryV2/types';
import { omissionReason } from '../../orchestration/memoryV2/dispatchAudit';
import { dispatches, resolveDispatch, type DeliveryReason } from './dispatchView';
import { Action, reasonText, t, useRead, type CenterData } from './CenterShared';

function unavailable(reason:DeliveryReason) {
	switch (reason) {
		case 'recipient':return reasonText('recipient-changed');
		case 'revoked':return reasonText('denied');
		case 'source':return reasonText('source-invalid');
		case 'scope':return reasonText('workspace-mismatch');
		case 'changed':return reasonText('version-changed');
		case 'invalid':return t('Incomplete delivery record','发送记录不完整','傳送記錄不完整');
		default:return reasonText('unavailable');
	}
}

interface LastRequest {
	key?:string;
	taskId?:string;
	text:string;
}

export function CenterLastRequest({data,record}:{data:CenterData;record:MemoryV2Record}) {
	const {service,context,host,readOnly}=data;
	const {id,version}=record;
	const load=useMemo(()=>{
		const conversation=context.conversationId;
		if (readOnly || !conversation || !host || host.services.memoryV2!==service) return;
		return async():Promise<LastRequest>=>{
			const management=await service.management(context);
			if (management.readOnly) return {text:unavailable('scope')};
			const saved=await host.services.orchestration.conversations.load(conversation);
			const runs=context.taskId?saved.runs.filter(r=>r.state.taskId===context.taskId):saved.runs;
			const latest=runs.flatMap(run=>dispatches(run,conversation,host.services.localState.memoryScope)).at(-1);
			if (!latest) return {text:runs.some(r=>r.state.deliveryUnconfirmed)?unavailable('invalid'):
				t('No confirmed request','暂无可确认的请求','暫無可確認的請求')};
			const result=await resolveDispatch(service,context,host,latest);
			const link={key:latest.key,taskId:latest.taskId};
			if ('reason' in result) return {...link,text:unavailable(result.reason)};
			const {resident,recall,tools}=result.detail;
			const match=(card:{recordId:string;version:number})=>card.recordId===id && card.version===version;
			const hits=[];
			if (resident.some(match))hits.push(t('Sent in resident order','按常驻顺序发送','按常駐順序傳送'));
			const index=recall.findIndex(match);
			if (index>=0)hits.push(latest.attempt.audit?.parallel.includes(index)?
				t('Sent by parallel deep recall','经并行深度回忆发送','經平行深度回憶傳送'):t('Sent as a task match','匹配任务后发送','符合任務後傳送'));
			if (tools.some(({receipt})=>receipt?.tool==='SearchMemory' && receipt.items.some(match)))
				hits.push(t('Sent in search results','查询回执已发送','查詢回執已傳送'));
			if (tools.some(({receipt})=>receipt?.tool==='WriteMemory' && receipt.id===id && receipt.v===version))
				hits.push(t('Write receipt sent','写入回执已发送','寫入回執已傳送'));
			if (hits.length) return {...link,text:hits.join(' · ')};
			if (tools.some(tool=>!tool.receipt) || latest.attempt.audit?.unresolved) return {...link,text:unavailable('invalid')};
			const omitted=latest.selection && omissionReason(latest.selection,latest.attempt.audit,id,version);
			const why=omitted ? reasonText(omitted) : t('No individual reason recorded','未记录逐条原因','未記錄逐條原因');
			return {...link,text:t('This version was not included','未装入此版本','未載入此版本')+' · '+why};
		};
	},[host,service,context,readOnly,id,version,data.revision]);
	const response=useRead(load);
	if (readOnly) return <small>{tr('memory-v2-readonly-hint')}</small>;
	return <div className="mvc-stack">
		<small>{t('Latest request in this chat','本会话上次请求','本對話上次請求')} · {!load?
			t('Open from a chat to inspect','请从聊天中打开查看','請從對話中開啟檢視') : !response?tr('memory-v2-loading'):response.error ?? response.value?.text}</small>
		<Action icon="send" onClick={()=>data.showSent(id,response?.value?.key,response?.value?.taskId)}>
			{t('View actual requests','查看实际发送记录','檢視實際傳送記錄')}</Action>
	</div>;
}

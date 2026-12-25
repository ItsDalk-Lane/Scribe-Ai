import { useMemo, useState } from 'react';
import { Button } from '../../ui/Button';
import { Select, SelectOption } from '../../ui/Select';
import { Icon } from '../../ui/Icon';
import { tr } from '../locales/translate';
import { estimateTextTokens } from '../../orchestration/memoryV2/budget';
import { describeSource, legacySourceRef, queryFromLocator } from '../../orchestration/memoryV2/sources';
import { taskRequestUserText, userMessageText } from '../../orchestration/memory/userText';
import { MemoryV2Error, type MemoryV2Record, type MemoryV2Source, type MemoryV2PurgePreview, type MemoryV2Relation } from '../../orchestration/memoryV2/types';
import { Action, Check, dateText, kindLabel, loadingMode, reasonText, recordTitle, scopeLabel, statusLabel, t, useRead, verification, workspaceLabel, type CenterData } from './CenterShared';
import { Preview } from './CenterEditor';
import { CenterLastRequest } from './CenterLastRequest';

function sourceLabel(source:MemoryV2Source) {
	switch (source.kind) {
		case 'manual': return source.locator?.origin === 'legacy-import' ? t('Legacy import','旧版导入','舊版匯入') : t('Entered by you','用户直接录入','使用者直接輸入');
		case 'conversation': return t('Conversation','会话','對話');
		case 'task': return t('Task','任务','任務');
		case 'receipt': return t('Tool result','工具回执','工具回執');
		case 'message': return t('Message','消息','訊息');
	}
}

function Sources({data,record}: {data:CenterData;record:MemoryV2Record}) {
	const {service,context,host,busy,readOnly} = data;
	const [open,setOpen] = useState('');
	const [block,setBlock] = useState('');
	const load = useMemo(()=>async()=>{
		const sources=await service.listSources(context,record.id);
		return sources.filter(source=>record.sourceIds.includes(source.id));
	},[service,context,record.id,record.sourceIds,data.revision]);
	const snapshot=useRead(load);
	const sources=snapshot?.value;
	const chosen=sources?.find(source=>source.id===open && source.status==='active');
	const original = useMemo(()=>!readOnly && chosen && host ? async()=>{
		const {kind,locator,conversationId}=chosen;
		if (kind==='manual' || !locator || !conversationId || locator.conversationId!==conversationId) throw new MemoryV2Error('unlocatable','');
		const conversation=await host.services.orchestration.conversations.load(conversationId);
		const descriptor=describeSource(conversation,queryFromLocator(kind,locator));
		if (descriptor.fingerprint!==chosen.fingerprint || conversation.id!==conversationId) throw new MemoryV2Error('source-invalid','');
		const retrieval=host.services.retrieval;
		if (retrieval?.authorizeMemorySource) {
			const access=await retrieval.authorizeMemorySource(legacySourceRef(descriptor),conversation).catch(()=>undefined);
			if (!access?.allowed) throw new MemoryV2Error('denied','');
		}
		const run=conversation.runs.find(item=>item.state.taskId===descriptor.taskId);
		const call=kind==='receipt' ? run?.state.messages.flatMap(m=>m.toolCalls ?? []).find(item=>item.id===descriptor.callId) : undefined;
		if (kind==='receipt' && (!call || descriptor.verification==='excluded' || descriptor.verification==='missing'))
			throw new MemoryV2Error('source-invalid','');
		const message = kind==='receipt' ? [...(run?.state.messages ?? [])].reverse().find(m=>m.role==='tool' && m.toolCallId===descriptor.callId &&
			(!m.toolName || m.toolName===call?.name))
			: descriptor.ordinal!=null ? run?.state.messages[descriptor.ordinal] : undefined;
		const text = kind==='task' && run?.request ? taskRequestUserText(run.request) : message?.role==='user' ? userMessageText(message) : message?.content;
		// 只显示定位命中的原文。读取期间的版本、范围或来源变动都让这次展开失效。
		const [current,source]=await Promise.all([service.getRecord(context,record.id),service.getSource(context,chosen.id)]);
		if (current?.version!==record.version || !current.sourceIds.includes(chosen.id) || source?.status!=='active' ||
			source.fingerprint!==chosen.fingerprint) throw new MemoryV2Error('source-invalid','');
		return { text,role:message?.role==='assistant' ? 'assistant' as const : 'user' as const };
	}:undefined,[chosen,host,context,readOnly,record.id,record.version,service]);
	const excerpt=useRead(original);
	const inspect=(source:MemoryV2Source, navigate=false)=>void data.run(async()=>{
		if (readOnly || source.kind==='manual' || !source.conversationId) return;
		const fresh=await service.verifySource(context,source.id);
		const current=await service.getRecord(context,record.id);
		if (fresh.status!=='active' || fresh.fingerprint!==source.fingerprint || current?.version!==record.version ||
			!current.sourceIds.includes(source.id)) {
			setOpen(''); data.refresh();
			throw new MemoryV2Error('source-invalid','',{reason:fresh.status==='active'?'changed':fresh.status});
		}
		if (navigate && host?.openLinkedConversation) {
			await host.openLinkedConversation({conversationId:source.conversationId},source.taskId,excerpt?.value?.role);
		} else setOpen(source.id);
	});
	return <section className="mvc-section">
		<div className="mvc-between"><h3>{tr('memory-v2-sources')} · {record.independentSourceCount}</h3>
			{!readOnly && !!record.sourceIds.length && <Action icon="list-checks" disabled={busy} onClick={()=>void data.run(async()=>{
				const checked=await service.verifyRecordSources(context,record.id);
				setOpen('');data.refresh();data.message(verification(checked));
			})}>{tr('memory-v2-verify-sources')}</Action>}</div>
		{!snapshot && <small role="status">{tr('memory-v2-loading')}</small>}
		{snapshot?.error && <p role="alert">{snapshot.error}</p>}
		{sources && sources.length<record.sourceIds.length && <p className="mvc-caption">{reasonText('denied')}</p>}
		{!record.sourceIds.length && <small>{t('No linked original','没有关联原文','沒有關聯原文')}</small>}
		{sources?.map(source=><div className="mvc-source" key={source.id}>
			<div className="mvc-between">
				<div><strong>{sourceLabel(source)}</strong>{source.manualVersion ? ' · v'+source.manualVersion : ''}
					{source.kind==='receipt' && <small>{source.verification==='verified'?t('Successful receipt','成功回执','成功回執'):
						t('Receipt not verified','回执未经核验','回執未經驗證')}</small>}
					<small>{dateText(source.manualAt ?? source.createdAt)}</small></div>
				{!readOnly && source.kind!=='manual' && source.status==='active' && host && source.conversationId &&
					<Action icon="quote" disabled={busy} onClick={()=>open===source.id?setOpen(''):inspect(source)}>
						{open===source.id?t('Collapse','收起','收合'):t('View original','查看原话','檢視原文')}</Action>}
			</div>
			{source.status!=='active' && <small>{reasonText(source.status)}</small>}
			{!readOnly && source.status==='active' && source.kind!=='manual' && (!host || !source.conversationId) && <small>{reasonText('unavailable')}</small>}
			{readOnly && source.kind!=='manual' && <small>{tr('memory-v2-readonly-hint')}</small>}
			{chosen===source && !readOnly && <div className="mvc-preview">
				{source.kind==='conversation' ? <small>{t('This reference points to the full conversation.','这条来源指向整个会话。','這條來源指向整段對話。')}</small> :
					!excerpt ? <small role="status">{tr('memory-v2-loading')}</small> : excerpt.value?.text ?
					<p className="mvc-text">{excerpt.value.text}</p> : <p>{excerpt.error ?? reasonText('unlocatable')}</p>}
				{host?.openLinkedConversation && excerpt?.value &&
					<Action icon="external-link" disabled={busy} onClick={()=>inspect(source,true)}>{t('Open conversation','打开原会话','開啟原對話')}</Action>}
			</div>}
			{!readOnly && source.status==='active' && (block!==source.id ?
				<Action disabled={busy} onClick={()=>setBlock(source.id)}>{tr('memory-v2-mask-source')}</Action>
				:<div className="mvc-callout">
					<p>{t('Blocking this source also invalidates records that depend on it.','屏蔽会使依赖此来源的记录失效。','封鎖會使依賴此來源的記錄失效。')}</p>
					<Button disabled={busy} variant="danger" onClick={()=>void data.run(async()=>{
						await service.blockSource(context,{sourceId:source.id,reason:'user-blocked'});
						setBlock('');setOpen('');data.refresh();
					})}>{tr('memory-v2-mask-source')}</Button>
					<Action disabled={busy} onClick={()=>setBlock('')}>{tr('memory-v2-cancel')}</Action>
				</div>)}
		</div>)}
	</section>;
}

function relationLabel(kind:MemoryV2Relation['kind']) {
	switch (kind) {
		case 'conflict':return t('Conflicts with','冲突','衝突');
		case 'depends':return t('Depends on','依赖','依賴');
		case 'source':return t('Source','来源','來源');
		case 'supersedes':return t('Replaces','取代','取代');
		case 'supplement':return t('Supplements','补充','補充');
	}
}

function Relations({data,record}: {data:CenterData;record:MemoryV2Record}) {
	const [id,setId]=useState('');
	const [kind,setKind]=useState<MemoryV2Relation['kind']>('supplement');
	const created=data.links.filter(link=>(link.fromId===record.id && link.fromVersion===record.version) ||
		(link.toId===record.id && link.toVersion===record.version));
	const peers=data.records.filter(r=>r.id!==record.id && r.scope.type===record.scope.type && r.scope.key===record.scope.key &&
		r.status!=='forgotten' && r.status!=='purged');
	const related=peers.filter(peer=>peer.sourceIds.some(source=>record.sourceIds.includes(source)) ||
		(peer.subject && peer.subject===record.subject) || (peer.topic && peer.topic===record.topic));
	const target=peers.find(r=>r.id===id);
	const choices:MemoryV2Relation['kind'][]=['supplement','depends','conflict','source'];
	const pair=data.operations.filter(op=>op.action==='supersede' && op.targetIds.includes(record.id)
		&& !created.some(link=>link.kind==='supersedes' && op.targetIds.includes(link.fromId) && op.targetIds.includes(link.toId)));
	return <details className="mvc-section">
		<summary>{t('Links and replacements','关联与取代','關聯與取代')}</summary>
		{pair.flatMap(op=>peers.filter(r=>op.targetIds.includes(r.id))).map(r=>
			<Action key={r.id} onClick={()=>data.showRecord(r.id)}>{record.status==='superseded'?t('Replaced by','由此记录取代','由此記錄取代'):relationLabel('supersedes')} · {recordTitle(r)}</Action>)}
		{created.map(link=>{
			const incoming=link.toId===record.id;
			const r=peers.find(item=>item.id===(incoming?link.fromId:link.toId));
			return r && r.version===(incoming?link.fromVersion:link.toVersion) &&
				<Action key={link.id} onClick={()=>data.showRecord(r.id)}>{incoming?'← ':'→ '}{relationLabel(link.kind)} · {recordTitle(r)}</Action>;
		})}
		{related.length>0 && <><small>{t('Same subject, topic or source','相同对象、主题或来源','相同對象、主題或來源')}</small>
			{related.map(r=><Action key={r.id} icon="link" onClick={()=>data.showRecord(r.id)}>{recordTitle(r)}</Action>)}</>}
		{!data.readOnly && data.enabled && peers.length>0 && <div className="mvc-actions">
			<Select value={kind} aria-label={t('Link type','关联类型','關聯類型')} disabled={data.busy}
				onValueChange={v=>{const k=choices.find(choice=>choice===v);if(k)setKind(k);}}>
				{choices.map(choice=><SelectOption key={choice} value={choice}>{relationLabel(choice)}</SelectOption>)}
			</Select>
			<Select aria-label={t('Link to','关联目标','關聯目標')} value={target?.id ?? ''} disabled={data.busy} onValueChange={v=>setId(v ?? '')}>
				<SelectOption value="">{t('Choose a memory','选择记忆','選擇記憶')}</SelectOption>
				{peers.map(r=><SelectOption key={r.id} value={r.id}>{recordTitle(r)}</SelectOption>)}
			</Select>
			<Button disabled={!target || data.busy} onClick={()=>target && void data.run(async()=>{
				const result=await data.service.addRelation(data.context,{fromId:record.id,fromVersion:record.version,toId:target.id,toVersion:target.version,kind});
				data.addLink(result);setId('');data.refresh();
			})}>{t('Add link','添加关联','新增關聯')}</Button>
		</div>}
		{!pair.length && !created.length && !related.length && <small>{t('No matching records in this view.','当前视图没有匹配记录。','目前檢視沒有符合的記錄。')}</small>}
	</details>;
}

function Review({data,record}: {data:CenterData;record:MemoryV2Record}) {
	const others = data.records.filter(r=>r.id!==record.id && r.scope.type===record.scope.type && r.scope.key===record.scope.key &&
		['active','conflict','pending'].includes(r.status));
	const [compare,setCompare]=useState('');
	const other=others.find(r=>r.id===compare) ?? others.find(r=>(!!record.subject && (r.subject===record.subject || r.summary.includes(record.subject))) ||
		(!!record.topic && r.topic===record.topic));
	return <section className="mvc-callout">
		<h3>{statusLabel(record.status)}</h3>
		<p>{t('This proposal is excluded from automatic recall. Confirming it creates a manual replacement. Other memories stay unchanged.',
			'这项建议不会自动召回。确认后以手工结论取代建议，其他记录保持不变。','此建議不會自動召回。確認後以手動結論取代建議，其他記錄保持不變。')}</p>
		{others.length>0 && <Select aria-label={t('Compare with','对比记录','比較記錄')} value={other?.id ?? ''} onValueChange={value=>setCompare(value ?? '')}>
			<SelectOption value="">{t('Compare in the same scope','选择同范围对照','選擇同範圍對照')}</SelectOption>
			{others.map(r=><SelectOption value={r.id} key={r.id}>{recordTitle(r)}</SelectOption>)}
		</Select>}
		{other && <div className="mvc-pair">
			{[other,record].map(item=><div key={item.id}>
				<strong>{item===record?t('Proposal','建议','建議'):statusLabel(item.status)} · v{item.version}</strong>
				<p className="mvc-text">{item.summary}</p>
				<small>{item.conditions || scopeLabel(item.scope.type)} · {verification(item)}</small>
			</div>)}
		</div>}
		{!data.readOnly && data.enabled && record.kind!=='task' && record.kind!=='topic' &&
			<Button disabled={data.busy} variant="primary" onClick={()=>data.edit({record,review:true,pin:false})}>
				{t('Review and confirm','审核并确认','檢閱並確認')}</Button>}
	</section>;
}

function PinControl({data,record}:{data:CenterData;record:MemoryV2Record}) {
	const [open,setOpen]=useState(false);
	const [confirmation,setConfirmation]=useState('');
	const {service,context,busy}=data;
	const draft=useMemo(()=>({recordId:record.id,scopeType:record.scope.type,summary:record.summary,title:record.title,
		kind:record.kind,body:record.body,conditions:record.conditions,validity:record.validity,eventDate:record.eventDate,pinOnly:true,pinned:true}),[record]);
	const load=useMemo(()=>open ? ()=>service.previewForm(context,draft) : undefined,[service,context,draft,open]);
	const response=useRead(load);
	const preview=response?.value;
	const key=preview ? JSON.stringify(preview) : '';
	if (data.readOnly || !data.enabled || record.kind==='task' || record.kind==='topic') return null;
	if (!record.pinned && record.status!=='active') return null;
	if (!record.pinned && record.kind==='experience' && record.evidenceKind!=='verified')
		return <small>{tr('memory-v2-error-unverified-experience')}</small>;
	const toggle=()=>void data.run(async()=>{
		const latest=await service.getRecord(context,record.id);
		if (latest?.version!==record.version || latest.pinned!==record.pinned) throw new MemoryV2Error('conflict','');
		if (!record.pinned && (!key || confirmation!==key || JSON.stringify(await service.previewForm(context,draft))!==key)) {
			setConfirmation('');data.refresh();throw new MemoryV2Error('confirmation-required','');
		}
		await service.setPin(context,{...preview?.guard,id:record.id,expectedVersion:record.version,expectedPinned:record.pinned,pinned:!record.pinned,confirmations:{pin:!record.pinned}});
		setOpen(false);setConfirmation('');data.refresh();
		data.message(record.pinned?t('Removed from residents','已取消常驻','已取消常駐'):t('Pinned','已设为常驻','已設為常駐'));
	});
	if (record.pinned) return <Action icon="pin-off" onClick={toggle} disabled={busy}>{tr('memory-v2-unpin')}</Action>;
	if (!open) return <Action icon="pin" onClick={()=>setOpen(true)} disabled={busy}>{tr('memory-v2-pin')}</Action>;
	return <section className="mvc-stack">
		{preview ? <><Preview data={data} preview={preview}/>
			<Check checked={confirmation===key} label={tr('memory-v2-confirm-pin')} disabled={busy} onChange={value=>setConfirmation(value?key:'')}/></> :
			<small role="status">{response?.error ?? tr('memory-v2-loading')}</small>}
		<div className="mvc-actions">
			<Button variant="primary" disabled={busy || !key || confirmation!==key} onClick={toggle}>{tr('memory-v2-pin')}</Button>
			<Action disabled={busy} onClick={()=>{setOpen(false);setConfirmation('');}}>{tr('memory-v2-cancel')}</Action>
		</div>
	</section>;
}

function Removal({data,record}:{data:CenterData;record:MemoryV2Record}) {
	const {service,context,busy}=data;
	const [forget,setForget]=useState(false);
	const [purge,setPurge]=useState<MemoryV2PurgePreview>();
	const [confirmed,setConfirmed]=useState(false);
	const forgotten=record.status==='forgotten';
	const undoForget=data.operations.find(op=>op.targetIds.includes(record.id) && op.action==='forget');
	const change=(action:'restore'|'disable'|'forget')=>void data.run(async()=>{
		const input={id:record.id,expectedVersion:record.version};
		const result=action==='restore' ? await service.restoreRecord(context,input) :
			action==='disable' ? await service.disableRecord(context,input) : await service.forgetRecord(context,input);
		setForget(false); data.saved(result.record.id,result.operationId);
	});
	const warning=t('The original chat and requests already sent are unaffected.','不会删除原聊天，也无法撤回已发出的请求。','不會刪除原對話，也無法撤回已送出的請求。');
	return <section className="mvc-section">
		{forgotten && <p>{t('Automatic recall and extraction from the same source are blocked.','已阻止自动召回和同源再次提炼。','已阻止自動召回與同源再次提煉。')} {warning}</p>}
		{!data.readOnly && <>
			<div className="mvc-actions">
				{record.status==='disabled' && <Action disabled={busy} icon="play" onClick={()=>change('restore')}>{tr('memory-v2-restore')}</Action>}
				{['active','pending','conflict','invalid'].includes(record.status) && <Action disabled={busy} icon="pause" onClick={()=>change('disable')}>{tr('memory-v2-disable')}</Action>}
				{forgotten && undoForget && <Action disabled={busy} icon="undo-2" onClick={()=>data.undo(undoForget.operationId)}>
					{t('Undo forgetting','撤销忘记','復原忘記')}</Action>}
				{!forgotten && record.status!=='superseded' && !forget && !purge && <Action icon="archive" disabled={busy} onClick={()=>setForget(true)}>{tr('memory-v2-forget')}</Action>}
				{!purge && !forget && <Action disabled={busy} icon="trash-2" onClick={()=>void data.run(async()=>{
					const current=await service.getRecord(context,record.id,{includeForgotten:true});
					if (current?.version!==record.version) throw new MemoryV2Error('conflict','');
					setPurge(await service.preparePurge(context,record.id));setConfirmed(false);
				})}>{tr('memory-v2-purge')}</Action>}
			</div>
			{forget && <div className="mvc-callout">
				<p>{t('Stop loading this memory, invalidate its derivatives and block extraction from the same source?',
					'停止加载这条记忆，使派生内容失效并屏蔽同源提炼？','停止載入這條記憶，使衍生內容失效並封鎖同源提煉？')} {warning}</p>
				<Action danger disabled={busy} onClick={()=>change('forget')}>{tr('memory-v2-forget')}</Action>
				<Action disabled={busy} onClick={()=>setForget(false)}>{tr('memory-v2-cancel')}</Action>
			</div>}
			{purge && <div className="mvc-callout mvc-stack">
				<strong>{tr('memory-v2-confirm-purge')}</strong>
				<p>{tr('memory-v2-purge-impact',{versions:purge.versions,derived:purge.derivedItems})} {warning}</p>
				<small>{tr('memory-v2-sources')} {purge.sources} · {t('Links','关联','關聯')} {purge.relations} · {t('Undo entries','可撤销操作','可復原操作')} {purge.undoOperations}</small>
				<Check checked={confirmed} disabled={busy} onChange={setConfirmed} label={t('I understand this cannot be undone','我已了解此操作无法撤销','我已了解此操作無法復原')}/>
				<div className="mvc-actions">
					<Action danger disabled={busy || !confirmed} onClick={()=>void data.run(async()=>{
						try {
							const current=await service.getRecord(context,record.id,{includeForgotten:true});
							if (current?.version!==record.version) throw new MemoryV2Error('conflict','');
							await service.purgeRecord(context,{id:record.id,token:purge.token});
							data.showRecord('');data.refresh();data.message(statusLabel('purged'));
						} finally {setPurge(undefined);setConfirmed(false);}
					})}>{tr('memory-v2-confirm-purge')}</Action>
					<Action disabled={busy} onClick={()=>setPurge(undefined)}>{tr('memory-v2-cancel')}</Action>
				</div>
			</div>}
		</>}
	</section>;
}

function Versions({data,record}:{data:CenterData;record:MemoryV2Record}) {
	const [open,setOpen]=useState(false);
	const {context,service}=data;
	const load=useMemo(()=>open ? ()=>service.getVersions(context,record.id) : undefined,[service,context,open,record.id,data.revision]);
	const response=useRead(load);
	return <details className="mvc-section" open={open} onToggle={event=>setOpen(event.currentTarget.open)}>
		<summary>{t('Version history','版本历史','版本歷程')} · v{record.version}</summary>
		{open && (!response?.value ? <small>{response?.error ?? tr('memory-v2-loading')}</small> :
			response.value.slice().sort((a,b)=>b.version-a.version).map(version=>{
				const canShow=record.verification==='ok' && version.status!=='forgotten' && version.status!=='purged' &&
					version.status!=='invalid' && version.sourceIds.every(id=>record.sourceIds.includes(id));
				return <div key={version.version} className="mvc-source">
					<div className="mvc-between"><b>v{version.version} · {statusLabel(version.status)}</b><small>{dateText(version.createdAt)}</small></div>
					{canShow && <><p className="mvc-text">{version.summary}</p><small>{version.conditions}</small></>}
				</div>;
			}))}
	</details>;
}

export function CenterDetail({data,record}:{data:CenterData;record:MemoryV2Record}) {
	const hidden=record.status==='forgotten' || record.status==='purged';
	const review=record.status==='pending' || record.status==='conflict';
	const editable=!data.readOnly && data.enabled && !review && (record.status==='active' || record.status==='disabled') &&
		record.kind!=='task' && record.kind!=='topic';
	return <article className="mvc-stack mvc-detail">
		<div className="mvc-between">
			<div className="mvc-actions">
				{record.pinned && <Icon name="pin"/>}<span className="mvc-badge">{kindLabel(record.kind)}</span>
				<span>{scopeLabel(record.scope.type)}{record.scope.type==='workspace' && ' · '+workspaceLabel(data.workspace)}</span>
			</div>
			{editable && <Action disabled={data.busy} icon="pencil" onClick={()=>data.edit({record})}>{tr('memory-v2-edit')}</Action>}
		</div>
		<div><h2>{recordTitle(record)}</h2>
			<small>{loadingMode(record)} · {t('version','版本','版本')} {record.version} · {dateText(record.updatedAt)}</small></div>
		{!hidden && <>
			<div className="mvc-caption">{verification(record)}
				{record.manualLocked && ' · '+t('Manual lock','手工锁定','手動鎖定')}
				{record.subject && ' · '+record.subject}{record.topic && ' · '+record.topic}</div>
			{record.invalidationReason && <p className="mvc-callout">{reasonText(record.invalidationReason)}</p>}
			{review && <Review data={data} record={record}/>}
			<section className="mvc-preview">
				<div className="mvc-between"><strong>{tr('memory-v2-short-label')}</strong>
					<small>≈ {estimateTextTokens(record.summary)} Token</small></div>
				<p className="mvc-text">{record.summary}</p>
				{record.conditions && <p>{tr('memory-v2-conditions-label')} · {record.conditions}</p>}
				{record.eventDate && <p>{t('Event date','事件日期','事件日期')} · {record.eventDate}</p>}
				{(record.validity.from!=null || record.validity.until!=null) && <small>
					{dateText(record.validity.from)} — {dateText(record.validity.until)}</small>}
				<div className="mvc-caption">{t('A preview does not confirm delivery.','预览不代表已发出。','預覽不代表已送出。')}</div>
				<CenterLastRequest data={data} record={record}/>
			</section>
			<PinControl data={data} record={record}/>
			{record.body && <details className="mvc-section" open={record.body!==record.summary}>
				<summary>{tr('memory-v2-body-label')}</summary><p className="mvc-text">{record.body}</p>
			</details>}
			<Sources data={data} record={record}/>
			<Relations data={data} record={record}/>
			<Versions data={data} record={record}/>
		</>}
		{record.status!=='purged' && <Removal data={data} record={record}/>}
	</article>;
}

import { useEffect, useMemo, useState } from 'react';
import { Button } from '../../ui/Button';
import { Input } from '../../ui/Input';
import { Textarea } from '../../ui/Textarea';
import { Select, SelectOption } from '../../ui/Select';
import { tr } from '../locales/translate';
import { MemoryV2Error, type MemoryV2FormDraft, type MemoryV2FormPreview, type MemoryV2Kind,
	type MemoryV2Record, type MemoryV2ScopeType } from '../../orchestration/memoryV2/types';
import { Budget, Check, kindLabel, reasonText, scopeLabel, t, useRead, workspaceLabel,
	type CenterData, type EditorTarget } from './CenterShared';

interface Fields {
	title:string;
	summary:string;
	body:string;
	conditions:string;
	subject:string;
	topic:string;
	scopeType:MemoryV2ScopeType;
	kind:MemoryV2Kind;
	pinned:boolean;
	from:string;
	until:string;
	eventDate:string;
}

function iso(ms?: number) {
	return ms == null ? '' : new Date(ms).toISOString().slice(0,10);
}

function parseDate(value:string,previous?:number) {
	if (!value) return undefined;
	if (value === iso(previous)) return previous;
	const stamp = Date.parse(value + 'T00:00:00Z');
	if (!Number.isFinite(stamp) || iso(stamp) !== value) throw new MemoryV2Error('invalid','');
	return stamp;
}

function initialFields(target:EditorTarget, data:CenterData):Fields {
	const {record:r,seed} = target;
	const dialog = data.context.conversationKind === 'dialog';
	const manualKind = target.review && r?.kind === 'experience' ? 'cognition' : r?.kind;
	return {
		title:r?.title ?? '', summary:r?.summary ?? seed?.summary ?? '', body:r?.body ?? seed?.summary ?? '',
		kind:manualKind ?? 'cognition', subject:r?.subject ?? '', topic:r?.topic ?? '', conditions:r?.conditions ?? seed?.conditions ?? '',
		eventDate:r?.eventDate ?? '', from:iso(r?.validity.from), until:iso(r?.validity.until),
		scopeType:r?.scope.type ?? seed?.scopeType ?? (dialog ? 'conversation' : 'workspace'),
		pinned:target.pin ?? r?.pinned ?? false,
	};
}

function draftOf(fields:Fields, record?:MemoryV2Record):MemoryV2FormDraft {
	const changingScope = record && record.scope.type !== fields.scopeType;
	const summary = fields.summary.trim() || (!changingScope ? fields.body.trim() : '');
	const draft: MemoryV2FormDraft = {
		...(record && { recordId:record.id }), summary, kind:fields.kind, scopeType:fields.scopeType, pinned:fields.pinned,
	};
	if (changingScope) return draft;
	const from = parseDate(fields.from,record?.validity.from), until = parseDate(fields.until,record?.validity.until);
	if (from != null && until != null && until <= from) throw new MemoryV2Error('invalid','');
	return {...draft,eventDate:fields.eventDate || null,title:fields.title.trim(),body:fields.body.trim() || summary,conditions:fields.conditions.trim(),
		validity:{ ...(from != null && {from}), ...(until != null && {until}) }};
}

function visibility(scope:MemoryV2ScopeType) {
	switch (scope) {
		case 'personal': return tr('memory-v2-visibility-personal');
		case 'workspace': return tr('memory-v2-visibility-workspace');
		case 'conversation': return tr('memory-v2-visibility-conversation');
		case 'task': return tr('memory-v2-visibility-task');
	}
}

export function Preview({preview,data}: {preview:MemoryV2FormPreview;data:CenterData}) {
	return <section className="mvc-preview">
		<div className="mvc-between"><strong>{tr('memory-v2-preview-short')}</strong><small>≈ {preview.estimatedTokens} Token</small></div>
		<p className="mvc-text">{preview.shortText}</p>
		{preview.validityNotice && <p role="status">{preview.validityNotice==='future'
			? t('Not yet effective. Excluded from this budget.','尚未生效，当前不占用预算。','尚未生效，目前不占用預算。')
			: t('Expired. Excluded from this budget.','已过期，当前不占用预算。','已過期，目前不占用預算。')}</p>}
		<div className="mvc-caption">{tr('memory-v2-preview-visibility')} · {visibility(preview.scopeType)}
			{preview.scopeType === 'workspace' && ' · ' + workspaceLabel(data.workspace)}</div>
		<div className="mvc-meters"><Budget block="resident" data={preview.budget.resident}/><Budget block="recall" data={preview.budget.recall}/></div>
		{preview.overflow.length > 0 && <details>
			<summary>{t('Omitted in this preview','本次预览未装入','本次預覽未載入')} · {preview.overflow.length}</summary>
			{preview.overflow.map((item,i)=><div className="mvc-between" key={i}><bdi>{item.title}</bdi><small>{reasonText(item.reason)}</small></div>)}
			<small>{t('Shorten the text, change the order or adjust the budget.','可缩短短文、调整顺序或修改预算。','可縮短短文、調整順序或修改預算。')}</small>
		</details>}
	</section>;
}

export function CenterEditor({data,target,close}: {data:CenterData;target:EditorTarget;close:()=>void}) {
	const {context,service,busy} = data;
	const {record,review} = target;
	const [fields,setFields] = useState(()=>initialFields(target,data));
	const [retry,setRetry] = useState(0);
	const [share,setShare] = useState(false);
	const [pin,setPin] = useState(false);
	const [accepted,setAccepted] = useState(false);
	const [stale,setStale] = useState(false);
	const current = data.records.find(item=>item.id === record?.id);
	const origin=target.seed?.origin;
	const sourceStale=origin && !origin.inputs.every(input=>data.records.some(r=>r.id===input.recordId && r.version===input.version &&
		r.status==='active' && r.verification==='ok'));
	const conflict = (!!record && current?.version !== record.version) || !!sourceStale || stale;
	const changing = !!record && record.scope.type !== fields.scopeType;
	const needsShare = changing || ((!record || review) && fields.scopeType === 'personal');
	const rawDraft = useMemo(()=>{
		try { return draftOf(fields,record); } catch { return undefined; }
	},[fields,record]);
	const tooLong = (rawDraft && Array.from(rawDraft.summary).length > 240) || (!changing && Array.from(fields.conditions.trim()).length > 100);
	const verifiedEdit = !changing && !!record && record.kind === 'experience' && record.evidenceKind === 'verified' &&
		(record.summary !== rawDraft?.summary || record.body !== rawDraft?.body || record.conditions !== rawDraft?.conditions ||
			fields.subject.trim() !== (record.subject ?? '') || fields.topic.trim() !== (record.topic ?? '') || fields.eventDate !== (record.eventDate ?? ''));
	const draft = useMemo(()=>rawDraft && (verifiedEdit || review) ? {...rawDraft,pinned:false} : rawDraft,[rawDraft,verifiedEdit,review]);
	const needsPin = !!draft?.pinned && (!record?.pinned || changing);
	const canPreview = !!draft?.summary && !tooLong && !conflict && data.enabled && !data.readOnly;
	const previewLoad = useMemo(()=>canPreview && draft ? ()=>service.previewForm(context,draft) : undefined,
		[canPreview,service,context,draft,retry,data.revision]);
	const response = useRead(previewLoad,160);
	const preview = response?.value;
	const approvedContent=preview && JSON.stringify(preview);
	useEffect(()=>{
		setShare(false);setPin(false);setAccepted(false);
	},[approvedContent]);
	const update = (patch:Partial<Fields>) => {
		setFields(old=>({...old,...patch}));
		setShare(false); setPin(false); setAccepted(false);
	};
	const scopes:MemoryV2ScopeType[] = [];
	if (data.workspace && context.conversationKind !== 'dialog') scopes.push('workspace');
	scopes.push('personal');
	if (context.conversationId) scopes.push('conversation');
	const kinds:MemoryV2Kind[] = ['cognition','episode'];
	if (record?.kind === 'experience' && !review && !changing) kinds.push('experience');
	const canSave = !!preview && !busy && canPreview && (!needsShare || share) && (!needsPin || pin) && (!review || accepted);
	const save = () => {
		if (!draft || !canSave || !preview) return;
		void data.run(async()=>{
			try {
				if (origin) {
					const latestSource=await service.getDerivedItem(context,origin.id);
					if (!latestSource || latestSource.status!=='valid' || latestSource.content!==origin.content ||
						JSON.stringify(latestSource.inputs)!==JSON.stringify(origin.inputs)) throw new MemoryV2Error('conflict','');
				}
				const latest = await service.previewForm(context,draft);
				if (JSON.stringify(latest)!==JSON.stringify(preview)) {
					update({}); setRetry(i=>i+1);
					data.message(t('The preview changed. Check it again.','预览已变化，请重新核对。','預覽已變更，請重新核對。'));
					return;
				}
				const input = {
					...preview.guard,summary:draft.summary,kind:fields.kind,scopeType:fields.scopeType,pinned:draft.pinned,
					confirmations:{scopeExpansion:!!needsShare && share,pin:needsPin && pin},
					...(!changing && {title:draft.title,body:draft.body,conditions:draft.conditions,validity:draft.validity,
						subject:fields.subject.trim(),topic:fields.topic.trim(),eventDate:fields.eventDate || null}),
				};
				if (review && record && !changing) {
					// 用明确确认的手写结论取代待核版本，不把旧来源重新包装为工具实证。
					const result = await service.supersedeRecord(context,{...input,id:record.id,expectedVersion:record.version});
					data.saved(result.record.id,result.operationId);
				} else {
					const result = record ? await service.correctRecord(context,{...input,id:record.id,expectedVersion:record.version})
						: await service.createRecord(context,input);
					data.saved(result.record.id,result.operationId);
				}
			} catch (cause) {
				setPin(false); setShare(false); setAccepted(false);
				if (cause instanceof MemoryV2Error && cause.code==='conflict') { setStale(true); data.refresh(); return; }
				throw cause;
			}
		});
	};
	const permissionLabel = fields.scopeType==='personal' ? tr('memory-v2-confirm-share') :
		t('Save only this short text in the new scope','确认只把这段短文另存到新范围','確認只將這段短文另存到新範圍');
	const reviewLabel = t('Confirm as my own statement','确认为我的手工结论','確認為我的手動結論');
	const conflictText = current && current.status!=='forgotten' && current.status!=='purged' && current.verification!=='invalid' ? current : undefined;
	return <section className="mvc-stack mvc-editor">
		<div className="mvc-between"><h2>{review ? reviewLabel : record ? tr('memory-v2-edit') :
			fields.pinned ? tr('memory-v2-new-pin') : tr('memory-v2-new')}</h2>
			<Button variant="ghost" disabled={busy} onClick={close}>{tr('memory-v2-cancel')}</Button></div>
		{conflict && <section role="alert" className="mvc-callout">
			<p>{tr('memory-v2-conflict',{current:conflictText?.summary ?? '—'})}</p>
			{conflictText && <div className="mvc-pair">
				<div><strong>{t('Current version','当前版本','目前版本')} · v{conflictText.version}</strong>
					<p className="mvc-text">{[conflictText.title,conflictText.body,conflictText.conditions].filter(Boolean).join('\n')}</p></div>
				<div><strong>{t('Your draft','你的草稿','你的草稿')}</strong>
					<p className="mvc-text">{[fields.title,fields.summary,fields.body,fields.conditions].filter(Boolean).join('\n')}</p></div>
			</div>}
			<Button disabled={busy} onClick={close}>{t('Discard draft and reload','放弃草稿并重新加载','放棄草稿並重新載入')}</Button>
		</section>}
		{!conflict && <>
			<div className="mvc-pair">
				<label>{tr('memory-v2-scope-label')}
					<Select aria-label={tr('memory-v2-scope-label')} value={fields.scopeType} disabled={busy || review || !!origin}
						onValueChange={v=>{const scopeType=scopes.find(scope=>scope===v); if(scopeType) update({scopeType,
							...(record?.kind==='experience' && scopeType!==record.scope.type && {kind:'cognition'})});}}>
						{scopes.map(scope=><SelectOption value={scope} key={scope}>{scopeLabel(scope)}</SelectOption>)}
					</Select>
				</label>
				<label>{tr('memory-v2-kind-label')}
					<Select aria-label={tr('memory-v2-kind-label')} value={fields.kind} disabled={busy}
						onValueChange={v=>{const kind=kinds.find(item=>item===v); if(kind) update({kind});}}>
						{kinds.map(kind=><SelectOption key={kind} value={kind}>{kindLabel(kind)}</SelectOption>)}
					</Select>
				</label>
			</div>
			{changing ? <p className="mvc-callout">{t('The original stays in place. Only the short text will be copied, without sources or history.',
				'原记录留在原范围。仅另存确认的短文，不复制原文、来源和历史。','原記錄留在原範圍。僅另存確認的短文，不複製原文、來源和歷史。')}</p> :
				<label>{tr('memory-v2-title-label')}<Input aria-label={tr('memory-v2-title-label')} disabled={busy} value={fields.title}
					onChange={e=>update({title:e.currentTarget.value})}/></label>}
			<label>{tr('memory-v2-short-label')} · {Array.from(fields.summary).length}/240
				<Input aria-label={tr('memory-v2-short-label')} value={fields.summary} disabled={busy}
					onChange={e=>update({summary:e.currentTarget.value})}/></label>
			{!changing && <>
				<label>{tr('memory-v2-body-label')}<Textarea aria-label={tr('memory-v2-body-label')} rows={4}
					value={fields.body} disabled={busy} onChange={e=>update({body:e.currentTarget.value})}/></label>
				<div className="mvc-pair">
					<label>{t('Subject','对象','對象')}<Input value={fields.subject} disabled={busy} onChange={e=>update({subject:e.currentTarget.value})}/></label>
					<label>{t('Topic','主题','主題')}<Input value={fields.topic} disabled={busy} onChange={e=>update({topic:e.currentTarget.value})}/></label>
				</div>
				<label>{tr('memory-v2-conditions-label')} · {Array.from(fields.conditions).length}/100
					<Input aria-label={tr('memory-v2-conditions-label')} value={fields.conditions} disabled={busy}
						onChange={e=>update({conditions:e.currentTarget.value})}/></label>
				{(fields.kind==='episode' || fields.eventDate) && <label>{t('Date of event','发生日期','發生日期')}
					<Input type="date" disabled={busy} value={fields.eventDate} onChange={e=>update({eventDate:e.currentTarget.value})}/></label>}
				<div className="mvc-pair">
					<label>{tr('memory-v2-valid-from')}<Input aria-label={tr('memory-v2-valid-from')} type="date"
						disabled={busy} value={fields.from} onChange={e=>update({from:e.currentTarget.value})}/></label>
					<label>{tr('memory-v2-valid-until')}<Input aria-label={tr('memory-v2-valid-until')} type="date"
						disabled={busy} value={fields.until} onChange={e=>update({until:e.currentTarget.value})}/></label>
				</div>
				<small>{t('Validity starts at 00:00 UTC. The end date is excluded.','有效期按 UTC 零点计算，不含结束日期。','有效期按 UTC 零點計算，不含結束日期。')}</small>
			</>}
			{verifiedEdit && <p className="mvc-callout">{t('Editing a verified conclusion removes its verification and resident priority.',
				'更改已验证的结论后将失去实证标记和常驻资格。','變更已驗證的結論後將失去實證標記與常駐資格。')}</p>}
			<Check label={tr('memory-v2-pin-label')} checked={!!draft?.pinned} disabled={busy || !!verifiedEdit || !!review}
				onChange={pinned=>update({pinned})}/>
			{!draft && <p role="alert">{reasonText('invalid')}</p>}
			{tooLong && <p role="alert">{t('Use a short text up to 240 characters and conditions up to 100.',
				'请将短文缩至 240 字以内，条件缩至 100 字以内。','請將短文縮至 240 字以內，條件縮至 100 字以內。')}</p>}
			{response?.error && <p role="alert">{response.error}</p>}
			{canPreview && !response && <p role="status">{tr('memory-v2-loading')}</p>}
			{preview && <Preview data={data} preview={preview}/>}
			{preview && needsShare && <Check label={permissionLabel} checked={share} disabled={busy} onChange={setShare}/>}
			{preview && needsPin && <Check label={tr('memory-v2-confirm-pin')} checked={pin} disabled={busy} onChange={setPin}/>}
			{review && <Check label={reviewLabel} checked={accepted} disabled={busy} onChange={setAccepted}/>}
			<div className="mvc-actions">
				<Button disabled={!canPreview || busy} onClick={()=>{update({}); setRetry(i=>i+1);}}>{tr('memory-v2-preview')}</Button>
				<Button variant="primary" disabled={!canSave} onClick={save}>
					{review ? t('Confirm replacement','确认取代','確認取代') : record ? tr('memory-v2-save-edit') : tr('memory-v2-save')}
				</Button>
			</div>
		</>}
	</section>;
}

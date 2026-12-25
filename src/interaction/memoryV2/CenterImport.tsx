import { useMemo, useState } from 'react';
import { Button } from '../../ui/Button';
import { Input } from '../../ui/Input';
import { SnapshotExport } from './CenterTransfer';
import { memoryRoots } from '../../orchestration/memory/settings';
import type { LegacyImportItem, LegacyImportPreview, LegacyImportResult } from '../../orchestration/memoryV2/legacyImportV2';
import { tr } from '../locales/translate';
import { Action, Check, dateText, useRead, reasonText, scopeLabel, statusLabel, t, workspaceLabel, type CenterData } from './CenterShared';

function importReason(reason:string) {
	switch (reason) {
		case 'legacy-state-unknown': return t('Unrecognized legacy state','旧版状态无法识别','舊版狀態無法辨識');
		case 'identity-mismatch': return t('Other local identity excluded','已排除其他本地身份','已排除其他本機身分');
		case 'not-memory-file': return t('Ordinary file left untouched','普通文件不处理','一般檔案不處理');
		case 'invalid-markdown': case 'invalid-topic': return t('Invalid file format','文件格式无效','檔案格式無效');
		case 'deleted-or-invalid': return t('Deleted or invalid','已删除或已失效','已刪除或已失效');
		case 'topic-needs-confirm': return t('Topic requires review','主题需确认','主題需確認');
		case 'superseded': return statusLabel('superseded');
		case 'new-version-diff': return t('Source changed since import','导入后原文已更新','匯入後原文已更新');
		default:return reasonText(reason);
	}
}

function category(item:LegacyImportItem) {
	switch (item.category) {
		case 'preference':return tr('memory-category-preference');
		case 'experience':return tr('memory-category-experience');
		case 'decision':return tr('memory-category-decision');
		case 'topic':return t('Topic','主题','主題');
	}
}

function ImportHistory({data,select}:{data:CenterData;select:(id:string)=>void}) {
	const {service,context,revision,busy}=data;
	const [path,setPath]=useState<number[]>([]);
	const before=path.at(-1);
	const load=useMemo(()=>()=>service.listImportBatches(context,before),[service,context,revision,before]);
	const response=useRead(load);
	const page=response?.value;
	return <details>
		<summary>{t('Import batches in this scope','当前范围的导入批次','目前範圍的匯入批次')}</summary>
		{!response ? <p role="status">{tr('memory-v2-loading')}</p> : response.error ? <p role="alert">{response.error}</p> :
			!page?.rows.length ? <p>{tr('memory-v2-empty')}</p> :
			page.rows.map(batch=><div className="mvc-source" key={batch.id}>
				<strong>{dateText(batch.at)} · {batch.id}</strong>
				<small>{t('Entries','条目','項目')} × {batch.targetIds.length}</small>
				{batch.status==='active' && !data.readOnly ?
					<Action disabled={busy} onClick={()=>select(batch.id)}>{t('Select batch','选择批次','選取批次')}</Action> :
					batch.status==='undone' && <small>{t('Undone','已撤销','已復原')}</small>}
			</div>)}
		{path.length>0 && <Action disabled={busy} onClick={()=>setPath(prev=>prev.slice(0,-1))}>{t('Newer','较新批次','較新批次')}</Action>}
		{page?.next && <Action disabled={busy} onClick={()=>setPath(prev=>[...prev,page.next!])}>{t('Older','较早批次','較早批次')}</Action>}
	</details>;
}

function UndoBatch({data,batchId}:{data:CenterData;batchId:string}) {
	const [id,setId]=useState(batchId);
	const [confirm,setConfirm]=useState(false);
	const [result,setResult]=useState<{undone:number;protected:number}>();
	const label=t('Import batch ID','导入批次号','匯入批次編號');
	return <div className="mvc-section mvc-stack">
		<h3>{t('Undo an import','撤销导入','復原匯入')}</h3>
		<ImportHistory data={data} select={key=>{setId(key);setConfirm(false);setResult(undefined);}}/>
		<label>{label}<Input aria-label={label} value={id} disabled={data.busy} onChange={e=>{setId(e.currentTarget.value);setConfirm(false);setResult(undefined);}}/></label>
		<Check label={t('Undo this batch and keep subsequent manual changes','撤销该批次，保留后续手工修改','復原該批次，保留後續手動變更')}
			checked={confirm} onChange={setConfirm} disabled={data.busy || !id.trim()}/>
		<Button disabled={data.busy || !confirm || !id.trim()} onClick={()=>void data.run(async()=>{
			setConfirm(false);setResult(await data.service.undoLegacyImport(data.context,id.trim()));data.refresh();
		})}>{t('Undo batch','撤销批次','復原批次')}</Button>
		{result && <p role="status">{t('Undone','已撤销','已復原')} {result.undone} · {t('Protected','受保护','受保護')} {result.protected}</p>}
	</div>;
}

export function CenterImport({data}:{data:CenterData}) {
	const {host,workspace,context,service,busy}=data;
	const [preview,setPreview]=useState<LegacyImportPreview>();
	const [mapping,setMapping]=useState<Record<string,string>>({});
	const [mapped,setMapped]=useState<Record<string,string>>({});
	const [selected,setSelected]=useState<string[]>([]);
	const [shared,setShared]=useState(false);
	const [result,setResult]=useState<LegacyImportResult>();
	if (data.readOnly) return <p>{tr('memory-v2-readonly-hint')}</p>;
	const roots=memoryRoots(host?.services.settings.memory);
	const changed=JSON.stringify(mapped)!==JSON.stringify(mapping);
	const workspaces=[...new Set(preview?.items.flatMap(item=>item.scopeType==='workspace' && item.workspaceId?[item.workspaceId]:[]) ?? [])];
	const candidates=preview?.items.filter(item=>selected.includes(item.legacyKey)) ?? [];
	const sharing=candidates.some(item=>item.scopeType==='personal');
	const choose=(keys:string[])=>{setSelected(keys);setShared(false);};
	const scan=()=>void data.run(async()=>{
		setPreview(undefined);choose([]);
		const next=await service.previewLegacyImport(context,{memoryRoots:roots,workspaceMapping:mapping});
		setPreview(next);setMapped(mapping);
	});
	const allowed=(item:LegacyImportItem)=>item.status!=='disabled' && (item.scopeType==='personal' ||
		(item.scopeType==='workspace' && !!workspace && !!item.workspaceId && item.targetWorkspaceKey===workspace.key));
	const blocked=new Set(preview?.items.filter(item=>!allowed(item)).map(item=>item.legacyKey));
	return <section className="mvc-stack">
		<SnapshotExport data={data}/>
		<h2>{t('Import legacy memories','导入旧版记忆','匯入舊版記憶')}</h2>
		<p>{t('Scan the configured folders and your previous topic files. Original files stay unchanged. Imported pins require a separate review.',
			'按设置扫描默认、自定义和历史目录以及本人的旧主题。原文件保留，常驻需另行确认。','依設定掃描預設、自訂和歷史目錄以及本人的舊主題。原檔案保留，常駐需另行確認。')}</p>
		<small>{roots.join(' · ')}</small>
		<div className="mvc-actions"><Button disabled={busy || !data.enabled} onClick={scan}>
			{preview?t('Refresh preview','重新预览','重新預覽'):tr('memory-v2-preview')}</Button>
			{preview && <Action disabled={busy} onClick={()=>{setPreview(undefined);choose([]);setMapping({});}}>{tr('memory-v2-cancel')}</Action>}
		</div>
		{preview && <>
			<div className="mvc-preview">
				<strong>{t('Candidates','候选','候選')} {preview.counts.total}</strong>
				<p>Markdown {preview.counts.markdown} · {t('Topics','主题','主題')} {preview.counts.topics} · {t('My topics','本人主题','本人主題')} {preview.counts.ownIdentityTopics} · {t('Unprocessed','未处理','未處理')} {preview.counts.unprocessed}</p>
				{!!preview.skipped.length && <details><summary>{t('Skipped','已跳过','已略過')} · {preview.skipped.length}</summary>
					{preview.skipped.map((item,i)=><p key={i}>{importReason(item.reason)} {item.legacyKey.slice(-8)}</p>)}
				</details>}
			</div>
			{workspaces.length>0 && <section className="mvc-section mvc-stack">
				<h3>{t('Map legacy workspaces to','将旧工作区映射到','將舊工作區對應至')} {workspace?workspaceLabel(workspace):'—'}</h3>
				{workspace && <small>{workspace.canonicalPath}</small>}
				{workspaces.map(id=><Check key={id} disabled={busy || !workspace} label={id} checked={!!mapping[id]} onChange={value=>{
					const next={...mapping};if(value && workspace) next[id]=workspace.key;else delete next[id];
					setMapping(next);choose([]);
				}}/>)}
				{!workspace && <small>{reasonText('workspace-unavailable')}</small>}
				{changed && <Button disabled={busy || !data.enabled} onClick={scan}>{t('Update preview with mapping','按新映射重新预览','依新對應重新預覽')}</Button>}
			</section>}
			{(['markdown','topic'] as const).map(format=>{
				const group=preview.items.filter(item=>item.format===format);
				if (!group.length) return null;
				return <section className="mvc-stack" key={format}>
					<h3>{format==='markdown'?'Markdown':t('Topic files','旧主题文件','舊主題檔案')} · {group.length}</h3>
					{group.map((item,index)=>{
						const old=item.supersededRecordId && data.records.find(r=>r.id===item.supersededRecordId && r.status!=='forgotten' && r.status!=='purged');
						return <div className="mvc-source" key={item.legacyKey+index}>
							<Check checked={selected.includes(item.legacyKey)} label={item.title || item.summary}
								disabled={busy || changed || !data.enabled || blocked.has(item.legacyKey)}
								onChange={value=>choose(value?[...selected,item.legacyKey]:selected.filter(key=>key!==item.legacyKey))}/>
							<small>{category(item)} · {scopeLabel(item.scopeType)} · {statusLabel(item.status)}
								{item.pinned && ' · '+t('Previously pinned','旧版常驻','舊版常駐')}</small>
							{item.workspaceId && <small>{item.workspaceId} → {item.targetWorkspaceKey===workspace?.key && workspace?workspaceLabel(workspace):reasonText('workspace-unmapped')}</small>}
							{item.reason && <p className="mvc-caption">{importReason(item.reason)}</p>}
							<div className={old?'mvc-pair':''}>
								{old && <div><strong>{t('Existing','已导入','已匯入')} · v{old.version}</strong><p className="mvc-text">{old.summary}</p>
									<small>{old.conditions}</small></div>}
								<div><strong>{t('From legacy file','旧文件内容','舊檔案內容')}</strong><p className="mvc-text">{item.summary}</p><small>{item.conditions}</small></div>
							</div>
							<details><summary>{tr('memory-v2-body-label')}</summary>
								{item.sourcePath && <small>{item.sourcePath}</small>}
								{old && <p className="mvc-text">{old.body}</p>}<p className="mvc-text">{item.body}</p>
							</details>
						</div>;
					})}
				</section>;
			})}
			{sharing && <Check label={tr('memory-v2-confirm-share')} checked={shared} onChange={setShared} disabled={busy}/>}
			<Button variant="primary" disabled={busy || changed || !data.enabled || !selected.length || (sharing && !shared) || candidates.some(item=>!allowed(item))}
				onClick={()=>void data.run(async()=>{
					try {
						const batch=await service.confirmLegacyImport(context,{token:preview.token,selectedKeys:selected,workspaceMapping:mapped,confirmShared:sharing && shared});
						setResult(batch);data.refresh();
					} finally {setPreview(undefined);choose([]);setMapping({});}
				})}>{t('Confirm import','确认导入','確認匯入')} · {selected.length}</Button>
		</>}
		{result && <div className="mvc-preview" role="status">
			<strong>{t('Batch','批次','批次')} · {result.batchId}</strong>
			<p>{t('Imported','已导入','已匯入')} {result.imported} · {t('Skipped','已跳过','已略過')} {result.skipped} · {t('Duplicates','重复','重複')} {result.duplicates}</p>
		</div>}
		<UndoBatch key={result?.batchId ?? ''} data={data} batchId={result?.batchId ?? ''}/>
	</section>;
}

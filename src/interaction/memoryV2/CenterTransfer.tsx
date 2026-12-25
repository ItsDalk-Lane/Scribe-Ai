import { useState } from 'react';
import { Button } from '../../ui/Button';
import { MemoryV2Error, type MemoryV2RebindPreview, type MemoryV2Record } from '../../orchestration/memoryV2/types';
import type { MemoryV2Service } from '../../orchestration/memoryV2/service';
import type { MemoryHost } from '../memory/memoryCommon';
import { Action, t, type CenterData } from './CenterShared';

export function Rebind({service,host,busy,run,refresh}:{service:MemoryV2Service;host?:MemoryHost;busy:boolean;
	run:CenterData['run'];refresh:()=>void}) {
	const [preview,setPreview]=useState<MemoryV2RebindPreview>();
	if(!preview)return <Action disabled={busy} onClick={()=>void run(async()=>setPreview(await service.previewRebind()))}>
		{t('Preview rebinding','预览重新绑定','預覽重新繫結')}</Action>;
	return <section className="mvc-stack">
		<p>{t('Database version','数据库版本','資料庫版本')} {preview.schemaVersion}
			{preview.schemaVersion < preview.targetVersion && <> → {preview.targetVersion} {t('after confirmation','确认后升级','確認後升級')}</>}</p>
		<p>{t('Entries kept','保留条目','保留項目')} × {preview.entries} · {t('Grants to revoke','待撤销授权','待撤銷授權')} × {preview.grantsToRevoke}</p>
		<p>{t('Bind to this vault and local identity. Previous authorizations and unfinished jobs will expire.',
			'绑定到当前笔记库和本地身份。旧授权和未完成的任务将失效。','繫結到目前筆記庫和本機身分。舊授權和未完成的任務將失效。')}</p>
		<div className="mvc-actions">
			<Button variant="primary" disabled={busy} onClick={()=>void run(async()=>{
				if ((await service.status()).reason!=='rebind-required' || (host && host.services.memoryV2!==service)) throw new MemoryV2Error('conflict','');
				await service.confirmRebind(preview.token);
				const previous=host?.services.settings.memoryV2;
				if (previous && host?.saveMemoryV2Options) await host.saveMemoryV2Options({...previous,originalTextAuthorized:false,
					deep:previous.deep&&{...previous.deep,originalTextAuthorized:false},
					background:previous.background&&{...previous.background,skillsEnabled:false}});
				setPreview(undefined);
				refresh();
			})}>{t('Confirm rebinding','确认重新绑定','確認重新繫結')}</Button>
			<Action disabled={busy} onClick={()=>setPreview(undefined)}>{t('Cancel','取消','取消')}</Action>
		</div>
	</section>;
}

function active(records:MemoryV2Record[]) {
	return records.filter(record=>record.status==='active').sort((a,b)=>a.id.localeCompare(b.id));
}
export function markdownSnapshot(rows:MemoryV2Record[]) {
	// 用变长围栏将用户正文按纯文本导出，避免链接、嵌入和代码被笔记应用解析执行。
	return active(rows).map(record=>{
		const text=[record.title,record.summary,record.conditions,record.eventDate,record.body].filter(Boolean).join('\n\n');
		const fence='`'.repeat(Math.max(3,...(text.match(/`+/gu)??[]).map(run=>run.length+1)));
		return '## '+record.scope.type+' · v'+record.version+'\n\n'+fence+'text\n'+text+'\n'+fence;
	}).join('\n\n')+'\n';
}

export async function previewSnapshot(data:CenterData) {
	const {service,context,host}=data;
	if(data.readOnly || (host&&host.services.memoryV2!==service) || (await service.management(context)).readOnly) throw new MemoryV2Error('denied','');
	const rows=await service.snapshotRecords(context);
	if(host&&host.services.memoryV2!==service)throw new MemoryV2Error('denied','');
	return active(rows);
}

export async function checkedSnapshot(data:CenterData,expected:string) {
	const checked=await previewSnapshot(data);
	if(!checked.length || JSON.stringify(checked)!==expected)throw new MemoryV2Error('conflict','');
	return markdownSnapshot(checked);
}

export function SnapshotExport({data}:{data:CenterData}) {
	const [preview,setPreview]=useState<{expected:string;count:number}>();
	const rows=active(data.records);
	if(data.readOnly||!rows.length)return null;
	return <div className="mvc-stack">
		{!preview?<Action disabled={data.busy} onClick={()=>void data.run(async()=>{
			const checked=await previewSnapshot(data);
			if(!checked.length){
				data.message(t('No eligible memories to export.','当前没有可导出的生效记忆。','目前沒有可匯出的生效記憶。'));
				return;
			}
			setPreview({expected:JSON.stringify(checked),count:checked.length});
		})}>
			{t('Export Markdown snapshot','导出 Markdown 快照','匯出 Markdown 快照')}</Action>:<>
			<p role="alert">{t('Exports active entries in this view. The copy can appear in ordinary note searches and will survive forgetting the originals.',
				'将导出当前范围的生效条目。副本可能被普通笔记检索，遗忘原条目不会清除副本。',
				'將匯出目前範圍的生效項目。副本可能被一般筆記檢索，遺忘原項目不會清除副本。')} × {preview.count}</p>
			<div className="mvc-actions">
				<Button disabled={data.busy} onClick={event=>{
					const win=event.currentTarget.ownerDocument.defaultView ?? window;
					void data.run(async()=>{
						setPreview(undefined);
						const text=await checkedSnapshot(data,preview.expected);
						const link=win.createEl('a');
						const url=win.URL.createObjectURL(new win.Blob([text],{type:'text/markdown;charset=utf-8'}));
						link.href=url;
						link.download='scribe-memory-'+Date.now()+'.md';
						try{link.click();}finally{win.setTimeout(()=>win.URL.revokeObjectURL(url),1000);}
					});
				}}>{t('Download copy','下载副本','下載副本')}</Button>
				<Action disabled={data.busy} onClick={()=>setPreview(undefined)}>{t('Cancel','取消','取消')}</Action>
			</div>
		</>}
	</div>;
}

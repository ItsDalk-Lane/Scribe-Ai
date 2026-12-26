import { useCallback, useState } from 'react';
import { Input } from '../../ui/Input';
import { fitResident } from '../../orchestration/memoryV2/resident';
import { residentPayload } from '../../orchestration/memoryV2/budget';
import type { RuleChange,RuleRow } from '../../orchestration/memoryV2/habits';
import { Action,t,useRead,scopeLabel,type CenterData } from './CenterShared';

function RuleEditor({data,row,visible}:{data:CenterData;row?:RuleRow;visible?:boolean}) {
	const [text,setText]=useState(row?.text??'');
	const disabled=data.readOnly||data.busy||!data.enabled;
	const save=(change:RuleChange)=>data.run(async()=>{
		await data.service.changeRule(data.context,{id:row?.id,version:row?.version,...change});
		if(!row) setText('');
		data.refresh();
	});
	const channel=row?.channel==='observed'?t('Repeated feedback','多次反馈','多次回饋'):row?.channel==='identity'?
		t('Background','个人背景','個人背景'):row?.channel==='direct'?t('Explicit','直接指定','直接指定'):t('Manual','手工','手動');
	return <div className="mvc-preview mvc-stack">
		{row && <small>{channel} · {row.locked?t('Protected','人工保护','人工保護'):t('Automatic','自动','自動')} ·
			{visible?t('In opening','开场可见','開場可見'):t('Outside opening','未装入','未載入')} · {t('Evidence','证据','證據')} {(JSON.parse(row.evidence) as string[]).length} ·
			{t('Last used','最近触发','最近觸發')} {row.triggered?new Date(row.triggered).toLocaleDateString():'—'}</small>}
		<Input aria-label={t('Rule','铁律正文','鐵律正文')} placeholder={t('New personal rule, including conditions and exceptions','新建铁律，写明适用条件和例外','新增鐵律，寫明適用條件和例外')}
			value={text} disabled={disabled||!!row?.deleted} onChange={e=>setText(e.currentTarget.value)}/>
		<div className="mvc-actions">
			{!row?.deleted && <Action disabled={disabled||!text.trim()||text===row?.text||Array.from(text).length>80} onClick={()=>void save({text})}>{t('Save','保存','儲存')}</Action>}
			{row && !row.deleted && <Action disabled={disabled} onClick={()=>void save({rank:-Date.now()})}>{t('Move to top','移到最前','移至最前')}</Action>}
			{row && <Action disabled={disabled} onClick={()=>void save({deleted:!row.deleted})}>{row.deleted?t('Restore','恢复','恢復'):t('Remove','删除','刪除')}</Action>}
			{row?.record_id && <Action onClick={()=>data.showRecord(row.record_id!)}>{t('Evidence','查看依据','查看依據')}</Action>}
		</div>
	</div>;
}

export function LibraryPanel({data,rules}:{data:CenterData;rules:boolean}) {
	const {service,context,revision,readOnly}=data;
	const load=useCallback(async()=>{
		const view=await service.libraryView(context);
		const rows=rules&&!readOnly?await service.listRules(context):[];
		return {view,rows,revision};
	},[service,context,revision,rules,readOnly]);
	const response=useRead(load);
	if(!response?.value) return <p role="status">{response?.error??t('Loading…','读取中…','讀取中…')}</p>;
	const {view,rows}=response.value;
	const settings=data.settings.effective;
	const selected=data.enabled&&settings.residentEnabled?fitResident(view.sheet,{...settings,readAvailable:true,queryAvailable:true}):[];
	const opening=selected.length?residentPayload(selected):'';
	const visible=new Set(selected.map(c=>c.id));
	const order=new Map(view.sheet.topics.map((c,i)=>[c.id,i]));
	const topics=[...view.topics].sort((a,b)=>(order.get(a.id)??Infinity)-(order.get(b.id)??Infinity));
	return <section className="mvc-stack">
		<details className="mvc-section">
			<summary>{t('Opening preview for this scope','当前范围的开场预览','目前範圍的開場預覽')}</summary>
			<small>{opening?opening.split('\n').length:0} / {settings.residentLines} {t('lines','行','行')} · {new TextEncoder().encode(opening).length} / {settings.residentBytes} B (UTF-8)</small>
			<p className="mvc-text">{opening||'—'}</p>
		</details>
		{rules?<><h3>{t('Personal rules','个人铁律','個人鐵律')}</h3>
			<small>{t('One line per rule, up to 80 characters. Edits are protected.','每条不超过 80 字，手工编辑后受保护。','每條不超過 80 字，手動編輯後受保護。')}</small>
			{!readOnly && <RuleEditor data={data}/>}
			{rows.filter(row=>!!row.text).map(row=><RuleEditor data={data} key={row.id+row.version} row={row} visible={visible.has(row.id)}/>)}
			{readOnly && view.sheet.rules.map(r=><p key={r.id}>{r.text}</p>)}
			{view.candidates.map(c=><div className="mvc-source" key={c.id}><Action onClick={()=>data.showRecord(c.id)}>{c.summary}</Action>
				<small>{t('Independent tasks','独立任务','獨立任務')} {c.supports} · {c.demoted?t('Awaiting new evidence','降级后等待新证据','降級後等待新證據'):t('Requires two independent confirmations','需要两个独立任务印证','需要兩個獨立任務印證')}</small></div>)}
		</>:<><h3>{t('Topic directory','主题目录','主題目錄')} · {view.sheet.topics.length}</h3>
			{topics.map(topic=><details className="mvc-section" key={topic.id}>
				<summary>{topic.title} · {topic.cold?t('Cold archive','冷归档','冷歸檔'):visible.has(topic.id)?t('In opening','开场可见','開場可見'):t('Outside opening','未装入','未載入')}</summary>
				<p>{topic.id} · {new Date(topic.updated).toLocaleDateString()} · {scopeLabel(topic.members[0]!.scope.type)}</p>
				{topic.summary.map((text,i)=><p key={i}>{text}</p>)}
				{topic.states.map((state,i)=><p key={i}>{state.kind} · {state.text}</p>)}
				{topic.members.map(member=><div className="mvc-source" key={member.id}><Action onClick={()=>data.showRecord(member.id)}>{member.summary}</Action></div>)}
				<Action disabled={readOnly||data.busy||!data.enabled} onClick={()=>void data.run(async()=>{
					await service.archiveTopic(context,topic.id,topic.version,!topic.cold);
					data.refresh();
				})}>{topic.cold?t('Restore topic','恢复主题','恢復主題'):t('Archive and keep searchable','冷归档并保留检索','冷歸檔並保留檢索')}</Action>
			</details>)}</>}
	</section>;
}

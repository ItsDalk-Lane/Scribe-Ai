import { useState } from 'react';
import { Input } from '../../ui/Input';
import { Select, SelectOption } from '../../ui/Select';
import type { WikiEdit } from '../../orchestration/memoryV2/wikiGraph';
import { wikiStrategies } from '../../orchestration/memoryV2/wikiPresentation';
import { Action, Check, dateText, scopeLabel, t, type CenterData } from './CenterShared';

type Service=CenterData['service'];
type Topic=Awaited<ReturnType<Service['libraryView']>>['topics'][number];
type Data={data:CenterData;topic:Topic};
type Proposal={edit:WikiEdit;preview:Awaited<ReturnType<Service['editWiki']>>};

function DocumentSource({data,topic}:Data) {
	const [path,setPath]=useState('');
	const [chunk,setChunk]=useState('1');
	const [line,setLine]=useState('1');
	const [retain,setRetain]=useState(false);
	const [selected,setSelected]=useState<{path:string;chunk:number;line:number}[]>([]);
	const source={path:path.trim(),chunk:Number(chunk)-1,line:Number(line)};
	const sources=source.path?[...selected,source]:selected;
	const [result,setResult]=useState<Awaited<ReturnType<Service['wikiDocuments']>>>();
	const read=(confirm?:string)=>void data.run(async()=>{
		setResult(undefined);
		const batch=await data.service.wikiDocuments(data.context,{topic:topic.id,sources,retain,confirm});
		if(batch.saved.length) data.refresh();
		else setResult(batch);
	});
	return <details className="mvc-source">
		<summary>{t('Check an indexed document','核对已索引资料','核對已索引資料')}</summary>
		<div className="mvc-stack">
			<small>{t('Preview up to 20 lines locally. Count chunks and lines from 1.','本地预览最多 20 行。分块和块内行号均从 1 开始。','本機預覽最多 20 行。分塊和塊內行號均從 1 開始。')}</small>
			{([[t('Vault path','库内路径','庫內路徑'),path,setPath],[t('Chunk','分块','分塊'),chunk,setChunk],
				[t('Line in chunk','块内行号','塊內行號'),line,setLine]] as const).map(([label,value,update])=>
				<label key={label}>{label}<Input value={value} aria-label={label} disabled={data.busy}
					onChange={e=>{update(e.currentTarget.value);setResult(undefined);}}/></label>)}
			{selected.map((s,i)=><Action key={i} disabled={data.busy} onClick={()=>{
				setSelected(selected.filter((_,j)=>j!==i));setResult(undefined);
			}}>{t('Remove','移除','移除')} · {s.path} · {s.chunk+1} / {s.line}</Action>)}
			<Action disabled={data.busy||!source.path||selected.length>=19} onClick={()=>{
				setSelected(sources);setPath('');setResult(undefined);
			}}>{t('Add another line','继续添加一行','繼續新增一行')}</Action>
			<Check checked={retain} disabled={data.busy} onChange={v=>{setRetain(v);setResult(undefined);}}
				label={t('Keep these lines as workspace memory and allow its use under current model permissions.',
					'将选中行保留为工作区记忆，允许按现有权限提供给模型。','將選中行保留為工作區記憶，允許按現有權限提供給模型。')}/>
			<Action disabled={data.busy||!sources.length} onClick={()=>read()}>{t('Local preview','本地预览','本機預覽')}</Action>
			{result && <div className="mvc-preview">
				{result.entries.map(entry=><div key={entry.identity}><small>{entry.source.path} · {entry.source.chunk+1} / {entry.source.line}</small>
					<p className="mvc-text">{entry.text}</p></div>)}
				{retain && <><small>{t('No model call now. Later organization uses the configured budget and recipient.',
					'本次不调用模型。后续整理使用已配置的预算和接收方。','本次不呼叫模型。後續整理使用已設定的預算和接收方。')}
					{result.recipient.model??t('No organization model configured','未配置整理模型','未設定整理模型')} · {result.recipient.endpoint}</small>
					<Action disabled={data.busy} onClick={()=>read(result.confirm)}>{t('Confirm and keep','确认保留','確認保留')}</Action></>}
			</div>}
			{(result || selected.length>0) && <Action disabled={data.busy} onClick={()=>{
				setSelected([]);setPath('');setResult(undefined);setRetain(false);
			}}>{t('Cancel batch','取消批次','取消批次')}</Action>}
		</div>
	</details>;
}

function operation(edit:WikiEdit) {
	const labels={
		share:t('Also include in','同时引用到','同時引用到'),unshare:t('Remove reference from','移除附加引用','移除附加引用'),
		link:t('Link','建立关联','建立關聯'),unlink:t('Unlink','解除关系','解除關係'),
		split:t('Split','拆分','拆分'),merge:t('Merge into','合并到','合併到'),rename:t('Rename','改名','改名'),
		index:t('Create index','建立索引页','建立索引頁'),purpose:t('Change layout','更换页面结构','更換頁面結構'),
		reject:t('Reject claim','驳回结论','駁回結論'),dismiss:t('Dismiss','忽略建议','忽略建議'),
		undo:t('Undo last structural edit in this scope','撤销此范围上次结构调整','撤銷此範圍上次結構調整'),
	};
	return labels[edit.kind];
}
function Page({data,topic,topics,open,history}:Data & {topics:Topic[];open:(id:string)=>void;history?:()=>void}) {
	const [proposal,setProposal]=useState<Proposal>();
	const [target,setTarget]=useState('');
	const [record,setRecord]=useState('');
	const [title,setTitle]=useState('');
	const others=topics.filter(o=>o.scope===topic.scope && o.id!==topic.id);
	const peer=others.find(o=>o.id===target);
	const {busy,service,context}=data;
	const editable=!data.readOnly && data.enabled;
	const change=(edit:WikiEdit,confirm?:string)=>void data.run(async()=>{
		setProposal(undefined);
		const preview=await service.editWiki(context,{id:topic.id,version:topic.version,edit,confirm});
		if(!confirm) setProposal({edit,preview});
		else {
			if(edit.kind==='merge') open(edit.target);
			else if(preview.created) open(preview.created);
			data.refresh();
		}
	});
	const button=(edit:WikiEdit,text=operation(edit))=>editable && <Action disabled={busy} onClick={()=>change(edit)}>{text}</Action>;
	const refs=(ids:string[])=><div className="mvc-actions">{ids.map(id=>{
		const r=topic.members.find(m=>m.id===id);
		return r && <Action key={id} onClick={()=>data.showRecord(id)}>{r.title||r.summary} · v{r.version}</Action>;
	})}</div>;
	const page=topic.page;
	const layouts=[t('General','通用','通用'),t('Rules','规则','規則'),t('Architecture','架构','架構'),t('Decisions','决策','決策'),
		t('Debugging','排错','偵錯'),t('Progress','进展','進展'),t('Documents','原文核对','原文核對')];
	return <section className="mvc-section mvc-stack">
		<h3>{topic.title} · {scopeLabel(topic.scope)}</h3>
		<small>{topic.id} · {dateText(topic.updated)} {topic.serial && ' · #'+topic.serial}</small>
		{!page && !topic.index && <small>{t('No verified summary. See underlying memories below.','暂无已核验概要，可查看下方基础记忆。','暫無已驗證概要，可查看下方基礎記憶。')}</small>}
		{page && [...page.summary,...page.timeline].map((claim,i)=><div className="mvc-preview" key={i}>
			{'at' in claim && <small>{t('Timeline','时间线','時間軸')} · {String(claim.at)}</small>}
			<p className="mvc-text">{claim.text}</p>{refs(claim.ids)}{button({kind:'reject',position:i})}
		</div>)}
		{topic.states.map((state,i)=><p key={i}>{state.kind} · {state.text}</p>)}
		{page && !!page.links.length && refs(page.links)}
		{topic.links.map(link=><div className="mvc-actions" key={link.id+link.kind+link.incoming}>
			<Action onClick={()=>open(link.id)}>{link.kind==='related'?t('Related','相关','相關'):link.kind==='contains'?
				(link.incoming?t('Parent','上级','上級'):t('Child','下级','下級')):(link.incoming?t('Used by','被依赖','被依賴'):t('Depends on','依赖','依賴'))} · {link.title}</Action>
			{!link.incoming && button({kind:'unlink',target:link.id,relation:link.kind})}
		</div>)}
		{topic.documents.map(doc=><small key={JSON.stringify(doc)}>{doc.path} · {t('Chunk','分块','分塊')} {doc.chunk+1} · {t('Line','行','行')} {doc.line}</small>)}
		{topic.gaps.map(q=><small key={q}>{t('Unresolved','待核实','待核實')} · {q}</small>)}
		{editable && !!topic.gaps.length && history && <Action onClick={history}>{t('Choose chats for extraction','选择历史会话提炼','選擇歷程對話提煉')}</Action>}
		{topic.proposals.map(p=><div className="mvc-actions" key={p.key}>{button(p.edit)}{button({kind:'dismiss',key:p.key})}</div>)}
		{!!topic.members.length && <details><summary>{t('Underlying memories','基础记忆','基礎記憶')} · {topic.members.length}</summary>
			{topic.members.map(m=><div className="mvc-source" key={m.id}><Action onClick={()=>data.showRecord(m.id)}>{m.summary} · v{m.version}</Action></div>)}
		</details>}
		{editable && <>
			{topic.scope==='workspace' && !topic.index && <DocumentSource data={data} topic={topic}/>}
			<details><summary>{t('Edit structure','调整结构','調整結構')}</summary>
				<div className="mvc-stack">
					<Select aria-label={t('Layout','页面结构','頁面結構')} value={topic.purpose||'general'} disabled={busy}
						onValueChange={v=>v && change({kind:'purpose',purpose:v})}>
						{wikiStrategies.map((v,i)=><SelectOption key={v} value={v}>{layouts[i]!}</SelectOption>)}
					</Select>
					<Input disabled={busy} value={title} aria-label={t('New title','新标题','新標題')} placeholder={t('New title','新标题','新標題')} onChange={e=>setTitle(e.currentTarget.value)}/>
					{title && button({kind:'rename',title})}
					<Select aria-label={t('Member','选择成员','選擇成員')} value={record} disabled={busy} onValueChange={v=>setRecord(v||'')}>
						<SelectOption value="">{t('Choose memory','选择记忆','選擇記憶')}</SelectOption>
						{topic.members.map(m=><SelectOption key={m.id} value={m.id}>{m.summary}</SelectOption>)}
					</Select>
					{title && record && topic.members.length>1 && button({kind:'split',title,records:[record]})}
					<Select aria-label={t('Destination','目标主题','目標主題')} value={target} disabled={busy} onValueChange={v=>setTarget(v||'')}>
						<SelectOption value="">{t('Choose topic','选择目标主题','選擇目標主題')}</SelectOption>
						{others.map(o=><SelectOption key={o.id} value={o.id}>{o.title+' · '+o.id}</SelectOption>)}
					</Select>
					{peer && <div className="mvc-actions">
						{button({kind:'link',target,relation:'related'})}
						{button({kind:'link',target,relation:'contains'},t('Add child','设为下级','設為下級'))}
						{record && button({kind:'link',target,relation:'depends',proof:record},t('Add dependency','添加依赖','新增依賴'))}
						{record && !peer.index && button({kind:peer.members.some(m=>m.id===record)?'unshare':'share',target,record})}
						{!topic.index && !peer.index && button({kind:'merge',target})}
						{title && button({kind:'index',target,title})}
					</div>}
					{topic.undo && button({kind:'undo',action:topic.undo})}
				</div>
			</details>
			{proposal && <div className="mvc-preview mvc-stack">
				<strong>{operation(proposal.edit)} · {proposal.preview.source} {proposal.preview.target} {'title' in proposal.edit && proposal.edit.title}
					{'purpose' in proposal.edit && layouts[wikiStrategies.indexOf(proposal.edit.purpose as typeof wikiStrategies[number])]}</strong>
				<small>{t('Members','成员','成員')} {proposal.preview.members}{proposal.preview.targetMembers!==undefined && ' → '+proposal.preview.targetMembers} · {t('Links','链接','連結')} {proposal.preview.links.length}</small>
				{'record' in proposal.edit && refs([proposal.edit.record])}
				{'proof' in proposal.edit && proposal.edit.proof && refs([proposal.edit.proof])}
				{'position' in proposal.edit && page && <p>{[...page.summary,...page.timeline][proposal.edit.position]?.text}</p>}
				{['split','merge','reject','share','unshare','undo'].includes(proposal.edit.kind) && <small>
					{t('Affected summaries will be withdrawn for verification. Underlying records are kept.',
						'将撤下受影响的概要等待重新核验，基础记录保留。','將撤下受影響的概要等待重新驗證，基礎記錄保留。')}
				</small>}
				{'records' in proposal.edit && refs(proposal.edit.records)}
				<Action disabled={busy} onClick={()=>change(proposal.edit,proposal.preview.confirm)}>{t('Confirm change','确认变更','確認變更')}</Action>
				<Action disabled={busy} onClick={()=>setProposal(undefined)}>{t('Cancel','取消','取消')}</Action>
			</div>}
			<div className="mvc-actions">
				{!topic.index && <Action disabled={busy} onClick={()=>void data.run(async()=>{
					const count=await service.backgroundEnqueueConsolidation(context,{scopeType:topic.scope,topic:topic.title,topicId:topic.id});
					data.message(t('New queue entries','新增队列任务','新增佇列任務')+' · '+count);data.refresh();
				})}>{t('Rebuild topic and organize','重建主题并整理','重建主題並整理')}</Action>}
				<Action disabled={busy} onClick={()=>void data.run(async()=>{
					await service.archiveTopic(context,topic.id,topic.version,!topic.cold);data.refresh();
				})}>{topic.cold?t('Restore topic','恢复主题','恢復主題'):t('Archive and keep searchable','冷归档并保留检索','冷歸檔並保留檢索')}</Action>
			</div>
		</>}
	</section>;
}

export function WikiPanel({data,topics,visible,history}:{data:CenterData;topics:Topic[];visible?:Set<string>;history?:()=>void}) {
	const [id,open]=useState('');
	const topic=topics.find(o=>o.id===id)??topics[0];
	if(!topic) return <p>{t('No visible topics.','暂无可见主题。','暫無可見主題。')}</p>;
	return <>
		<Select aria-label={t('Topic pages','主题页','主題頁')} disabled={data.busy} value={topic.id} onValueChange={v=>open(v||'')}>
			{topics.map(o=><SelectOption key={o.id} value={o.id}>{[o.title,scopeLabel(o.scope),o.id,o.cold?t('Cold archive','冷归档','冷歸檔'):
				visible?.has(o.id)?t('In opening','开场可见','開場可見'):undefined].filter(Boolean).join(' · ')}</SelectOption>)}
		</Select>
		<Page key={topic.id+':'+topic.version} data={data} topic={topic} topics={topics} open={open} history={history}/>
	</>;
}

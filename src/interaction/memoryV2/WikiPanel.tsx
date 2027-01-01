import type { WikiQuestionTarget } from '../../orchestration/memoryV2/types';
import { useEffect, useRef, useState } from 'react';
import { Input } from '../../ui/Input';
import { Select, SelectOption } from '../../ui/Select';
import type { WikiEdit } from '../../orchestration/memoryV2/wikiGraph';
import { heading, assignedStrategy, wikiStrategies } from '../../orchestration/memoryV2/wikiPresentation';
import { Action, Check, dateText, scopeLabel, t, type CenterData } from './CenterShared';

type Service=CenterData['service'];
type Topic=Awaited<ReturnType<Service['libraryView']>>['topics'][number];
type Data={data:CenterData;topic:Topic};
type Proposal={edit:WikiEdit;preview:Awaited<ReturnType<Service['editWiki']>>};

const labels:Record<string,[string,string]>={
	'未决':['Unresolved','未決'],'备选方案':['Candidate','備選方案'],'预计':['Expected','預計'],
	'决定':['Decision','決定'],'复验通过':['Verified again','複驗通過'],'进展':['Progress','進展'],
	'偏好':['Preference','偏好'],'约束':['Constraint','約束'],'方法':['Method','方法'],'关系':['Relation','關係'],'目标':['Goal','目標'],
	'例外':['Exception','例外'],'规则':['Rule','規則'],'依赖与边界':['Dependencies and limits','依賴與邊界'],'职责':['Responsibility','職責'],
	'定义':['Definition','定義'],'理由':['Reason','理由'],'核心结论':['Key finding','核心結論'],'环境':['Environment','環境'],
	'结果与复验':['Result and verification','結果與複驗'],'尝试':['Attempt','嘗試'],'症状':['Symptom','症狀'],'资料核对':['Document check','資料核對'],
};
function sectionLabel(key:string) {
	const pair=labels[key];
	return pair?t(pair[0],key,pair[1]):key;
}

function DocumentSource({data,topic}:Data) {
	const [path,setPath]=useState('');
	const [chunk,setChunk]=useState('1');
	const [line,setLine]=useState('1');
	const [retain,setRetain]=useState(false);
	const [embed,setEmbed]=useState(false);
	const [selected,setSelected]=useState<{path:string;chunk:number;line:number}[]>([]);
	const source={path:path.trim(),chunk:Number(chunk)-1,line:Number(line)};
	const sources=source.path?[...selected,source]:selected;
	const [result,setResult]=useState<Awaited<ReturnType<Service['wikiDocuments']>>>();
	const generation=useRef(0);
	const request=useRef<AbortController|undefined>(undefined);
	const invalidate=()=>{
		request.current?.abort();request.current=undefined;
		generation.current++;setResult(undefined);
	};
	const discard=()=>{
		invalidate();
		setSelected([]);setPath('');setChunk('1');setLine('1');setResult(undefined);setRetain(false);setEmbed(false);
	};
	useEffect(()=>()=>{request.current?.abort();generation.current++;},[]);
	useEffect(()=>{
		if(!result?.review)return;
		const expiry=window.setTimeout(discard,Math.max(0,result.review.until-Date.now()));
		return ()=>window.clearTimeout(expiry);
	},[result]);
	const read=(confirm?:string,compare=false,review=false)=>void data.run(async()=>{
		if(!confirm)invalidate();
		const current=++generation.current;
		setResult(undefined);
		const controller=request.current??new AbortController();
		request.current=controller;
		const batch=await data.service.wikiDocuments(data.context,{topic:topic.id,sources,retain,embed,confirm,compare,review,signal:controller.signal});
		if(batch.saved.length) data.refresh();
		else if(generation.current===current) setResult(batch);
	});
	return <details className="mvc-source" onToggle={event=>{if(!event.currentTarget.open) discard();}}>
		<summary>{t('Check an indexed document','核对已索引资料','核對已索引資料')}</summary>
		<div className="mvc-stack">
			<small>{t('Preview up to 20 lines locally. Count chunks and lines from 1.','本地预览最多 20 行。分块和块内行号均从 1 开始。','本機預覽最多 20 行。分塊和塊內行號均從 1 開始。')}</small>
			{([[t('Vault path','库内路径','庫內路徑'),path,setPath],[t('Chunk','分块','分塊'),chunk,setChunk],
				[t('Line in chunk','块内行号','塊內行號'),line,setLine]] as const).map(([label,value,update])=>
				<label key={label}>{label}<Input value={value} aria-label={label} disabled={data.busy}
					onChange={e=>{update(e.currentTarget.value);invalidate();}}/></label>)}
			{selected.map((s,i)=><Action key={i} disabled={data.busy} onClick={()=>{
				setSelected(selected.filter((_,j)=>j!==i));invalidate();
			}}>{t('Remove','移除','移除')} · {s.path} · {s.chunk+1} / {s.line}</Action>)}
			<Action disabled={data.busy||!source.path||selected.length>=19} onClick={()=>{
				setSelected(sources);setPath('');invalidate();
			}}>{t('Add another line','继续添加一行','繼續新增一行')}</Action>
			<Check checked={retain} disabled={data.busy} onChange={v=>{setRetain(v);setEmbed(false);invalidate();}}
				label={t('Keep these lines as workspace memory and allow its use under current model permissions.',
					'将选中行保留为工作区记忆，允许按现有权限提供给模型。','將選中行保留為工作區記憶，允許按現有權限提供給模型。')}/>
			{retain&&<Check checked={embed} disabled={data.busy} onChange={v=>{setEmbed(v);invalidate();}}
				label={t('Also allow local embeddings of these lines with the current model.',
					'也允许当前本机模型为这些行计算检索向量。','也允許目前本機模型為這些行計算檢索向量。')}/>}
			<Action disabled={data.busy||!sources.length} onClick={()=>read()}>{t('Local preview','本地预览','本機預覽')}</Action>
			{!retain && <Action disabled={data.busy||sources.length<2} onClick={()=>read(undefined,true)}>{t('Compare these lines locally','仅本批逐行比对','僅本批逐行比對')}</Action>}
			{!retain && <Action disabled={data.busy||!sources.length} onClick={()=>read(undefined,false,true)}>
				{t('Preview one-time model review','预览本批模型核对','預覽本批模型核對')}</Action>}
			{result && <div className="mvc-preview">
				<small>{data.workspace?.canonicalPath} · {result.topic} · {topic.gaps.join(' / ')}</small>
				{result.comparison && <p>{result.comparison.some(c=>c.line!==c.sameAs)?
					t('Identical selections','完全相同的选项','完全相同的選項')+' '+result.comparison.filter(c=>c.line!==c.sameAs).map(c=>c.line+' = '+c.sameAs).join(', '):
					t('Each line differs','所选各行均不同','所選各行均不同')}</p>}
				{result.entries.map((entry,i)=><div key={entry.identity}><small>{i+1} · {entry.source.path} · {entry.identity.slice(0,12)} · {entry.source.chunk+1} / {entry.source.line}</small>
					<p className="mvc-text">{entry.text}</p></div>)}
				{result.review && <div className="mvc-stack">
					<small>{t('Only the lines above and anonymized positions will be sent once. No paths, history, or saved results.',
						'只发送以上行和匿名位置，限一次。路径不发送，不写入历史或保存核对结果。','只傳送以上行和匿名位置，限一次。路徑不傳送，不寫入歷程或保存核對結果。')}</small>
					<small>{result.recipient.model} · {result.recipient.endpoint}
						{' · '}{t('Estimated input tokens','预计输入词元','預計輸入詞元')} {result.review.budget.input}
						{' · '}{t('Maximum request bytes','请求字节上限','請求位元組上限')} {result.review.budget.wireLimit}
						{' · '}{t('Maximum output tokens','输出词元上限','輸出詞元上限')} {result.review.budget.output}</small>
					{result.review.selected===undefined?<Action disabled={data.busy} onClick={()=>read(result.confirm,false,true)}>
						{t('Confirm and send once','确认仅发送本批','確認僅傳送本批')}</Action>:
						<p>{result.review.selected.length?t('Verbatim lines selected by the model','模型选中且逐字一致的行','模型選中且逐字一致的行')+' · '+result.review.selected.join(', '):
							t('No verbatim match.','没有可逐字核实的结果。','沒有可逐字核實的結果。')}</p>}
				</div>}
				{retain && <><small>{t('No model call now. Later organization uses the configured budget and recipient.',
					'本次不调用模型。后续整理使用已配置的预算和接收方。','本次不呼叫模型。後續整理使用已設定的預算和接收方。')}
					{result.recipient.model??t('No organization model configured','未配置整理模型','未設定整理模型')} · {result.recipient.endpoint}
					{result.embeddingTarget && <> · {t('Local embeddings','本机向量','本機向量')} {result.embeddingTarget.identity} · {result.embeddingTarget.dimensions}</>}
					{result.recipient.chat && <> · {t('Chat','对话','對話')} {result.recipient.chat} · {result.recipient.chatEndpoint}</>}
					{result.recipient.deep && <> · {t('Deep search','深度查询','深度查詢')} {result.recipient.deep} · {result.recipient.deepEndpoint}</>}
					{t(' Future usage depends on later queries.',' 后续用量取决于实际查询。',' 後續用量取決於實際查詢。')}</small>
					<Action disabled={data.busy} onClick={()=>read(result.confirm)}>{t('Confirm and keep','确认保留','確認保留')}</Action></>}
			</div>}
			{(result || selected.length>0 || (data.busy&&sources.length>0)) && <Action onClick={discard}>{t('Cancel batch','取消批次','取消批次')}</Action>}
		</div>
	</details>;
}

function operation(edit:WikiEdit) {
	const labels={
		share:t('Also include in','同时引用到','同時引用到'),unshare:t('Remove reference from','移除附加引用','移除附加引用'),
		link:t('Link','建立关联','建立關聯'),unlink:t('Unlink','解除关系','解除關係'),
		collect:t('Create a shared page','建立综合页','建立綜合頁'),split:t('Split','拆分','拆分'),merge:t('Merge into','合并到','合併到'),rename:t('Rename','改名','改名'),
		index:t('Create index','建立索引页','建立索引頁'),purpose:t('Change layout','更换页面结构','更換頁面結構'),
		reject:t('Reject claim','驳回结论','駁回結論'),dismiss:t('Dismiss','忽略建议','忽略建議'),
		undo:t('Undo last structural edit in this scope','撤销此范围上次结构调整','撤銷此範圍上次結構調整'),
	};
	return labels[edit.kind];
}
function Page({data,topic,topics,open,history}:Data & {topics:Topic[];open:(id:string)=>void;history?:(target:WikiQuestionTarget)=>void}) {
	const [proposal,setProposal]=useState<Proposal>();
	const [target,setTarget]=useState('');
	const [record,setRecord]=useState('');
	const [moving,setMoving]=useState<string[]>([]);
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
		const r=topic.members.find(m=>m.id===id)??topics.find(other=>other.primary.includes(id))?.members.find(m=>m.id===id);
		return r && <Action key={id} onClick={()=>data.showRecord(id)}>{r.title||r.summary} · v{r.version}</Action>;
	})}</div>;
	const page=topic.page;
	const layouts=[t('General','通用','通用'),t('Rules','规则','規則'),t('Architecture','架构','架構'),t('Decisions','决策','決策'),
		t('Debugging','排错','偵錯'),t('Progress','进展','進展'),t('Documents','原文核对','原文核對')];
	const reading=assignedStrategy(topic.purpose,topic.title);
	const layoutName=(key:string)=>layouts[wikiStrategies.findIndex(p=>p===key)];
	return <section className="mvc-section mvc-stack">
		<h3>{topic.title} · {scopeLabel(topic.scope)}</h3>
		<small>{topic.id} · {dateText(topic.updated)} {topic.serial && ' · #'+topic.serial}</small>
		{!topic.index && <small>{t('Reading layout','当前阅读','目前閱讀')} · {layoutName(reading)}
			{topic.written && <> · {t('Last written as','上次编写','上次編寫')} · {layoutName(topic.written)}</>}
			{reading!==topic.written && (topic.written||reading!=='general') && <> · {t('Rebuild pending','待按新用途重建','待依新用途重建')}</>}</small>}
		{topic.failure && <small>{t('Last rebuild failed','最近一次重建失败','最近一次重建失敗')} · {topic.failure==='wiki-rejected'?
			t('Evidence rejected','依据未通过核验','依據未通過核驗'):t('See jobs for details','在任务与用量中查看原因','在任務與用量中查看原因')}</small>}
		{topic.checked!==undefined && <small>{t('Last review','上次核验','上次核驗')} · {dateText(topic.checked)}</small>}
		{topic.outcome==='wiki-rejected' && <small>{t('No supported claims. Check the evidence before rebuilding.',
			'本次归纳未获支持。请核对依据后再重建。','本次歸納未獲支持。請核對依據後再重建。')}</small>}
		{topic.outcome==='partial' && <small>{t('Only verified claims are shown.','仅展示通过核验的部分。','僅顯示通過核驗的部分。')}</small>}
		{!page && !topic.index && <small>{t('No verified summary. See underlying memories below.','暂无已核验概要，可查看下方基础记忆。','暫無已驗證概要，可查看下方基礎記憶。')}</small>}
		{page && [...page.summary,...page.timeline].map((claim,i)=><div className="mvc-preview" key={i}>
			{!('at' in claim) && <small>{sectionLabel(heading(claim.text,reading))}</small>}
			{'at' in claim && <small>{t('Timeline','时间线','時間軸')} · {String(claim.at)}</small>}
			<p className="mvc-text">{claim.text}</p>{refs(claim.ids)}{button({kind:'reject',position:i})}
		</div>)}
		{topic.states.map((state,i)=><p key={i}>{sectionLabel(state.kind)} · {state.text}</p>)}
		{page && !!page.links.length && refs(page.links)}
		{topic.links.map(link=><div className="mvc-actions" key={link.id+link.kind+link.incoming}>
			<Action onClick={()=>open(link.id)}>{link.kind==='related'?t('Related','相关','相關'):link.kind==='contains'?
				(link.incoming?t('Parent','上级','上級'):t('Child','下级','下級')):(link.incoming?t('Used by','被依赖','被依賴'):t('Depends on','依赖','依賴'))} · {link.title}</Action>
			{!link.incoming && button({kind:'unlink',target:link.id,relation:link.kind})}
		</div>)}
		{topic.documents.map(doc=><small key={JSON.stringify(doc)}>{doc.path} · {t('Chunk','分块','分塊')} {doc.chunk+1} · {t('Line','行','行')} {doc.line}</small>)}
		{topic.gaps.map(q=><small key={q}>{t('Unresolved','待核实','待核實')} · {q}</small>)}
		{topic.sharedQuestions?.map(({question,owner,other})=><div className="mvc-actions" key={question}>
			<small>{t('Same question and evidence','同一问题与依据','同一問題與依據')} · {question}</small>
			{other.map(id=><Action key={id} onClick={()=>open(id)}>{topics.find(o=>o.id===id)?.title}
				{id===owner?' · '+t('Review here','到此核对','到此核對'):''}</Action>)}
		</div>)}
		{editable && topic.scope==='workspace' && history && topic.gaps.filter(q=>!topic.sharedQuestions?.some(g=>g.question===q&&g.owner!==topic.id)).map(question=>
			<Action key={question} onClick={()=>history({topic:topic.id,version:topic.version,question})}>{t('Choose chats for extraction','选择历史会话提炼','選擇歷程對話提煉')} · {question}</Action>)}
		{topic.history.map(h=><div className="mvc-stack" key={h.job}>
			<small>{h.question} · {h.batch} · {h.status}</small>
			{h.linked.map(id=><Action key={id} onClick={()=>data.showRecord(id)}>{t('Extracted memory','提炼记录','提煉記錄')} · {id}</Action>)}
			{h.conflicts.map(id=><Action key={id} onClick={()=>data.showRecord(id)}>{t('Pending conflict','待裁决冲突','待裁決衝突')} · {id}</Action>)}
			{h.solution && <Action onClick={()=>data.showRecord(h.solution!)}>{t('Verified answer','已核实答案','已核實答案')} · {h.solution}</Action>}
		</div>)}
		{topic.proposals.map(p=><div className="mvc-actions" key={p.key}>
			{p.edit.kind==='unlink'&&<small>{t('Another link already connects these pages. Only the automatic related link would be removed.',
				'两页已有明确关系，建议只移除重复的自动相关链接。','兩頁已有明確關係，建議只移除重複的自動相關連結。')}</small>}
			{button(p.edit)}{button({kind:'dismiss',key:p.key})}</div>)}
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
					{title && topic.primary.length>1 && <details>
						<summary>{t('Move primary members','选择要拆出的主成员','選擇要拆出的主要成員')}</summary>
						{topic.members.filter(m=>topic.primary.includes(m.id)).map(m=><Check key={m.id} label={m.summary}
							disabled={busy} checked={moving.includes(m.id)} onChange={v=>setMoving(ids=>v?[...ids,m.id]:ids.filter(r=>r!==m.id))}/>)}
						{!!moving.length && moving.length<topic.primary.length && button({kind:'split',title,records:moving})}
					</details>}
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
				<small>{t('Primary','主成员','主要成員')} {proposal.preview.primary.length} · {t('Shared','附加引用','附加引用')} {proposal.preview.shared}
					{' · '}{t('Moving','移交','移交')} {proposal.preview.moved.length} · {t('Remaining','保留','保留')} {proposal.preview.remaining.length}</small>
				{proposal.preview.redirect && <small>{t('Redirect to','重定向至','重新導向至')} {proposal.preview.redirect}</small>}
				{!!proposal.preview.aliases.length && <small>{t('Aliases','别名','別名')} · {proposal.preview.aliases.join(' / ')}</small>}
				{!!proposal.preview.redirected.length && <small>{t('Earlier IDs','一并改指的旧编号','一併改指的舊編號')} · {proposal.preview.redirected.join(' / ')}</small>}
				{!!proposal.preview.conflicts.length && <div>{t('Conflicting values will remain separate.','以下取值冲突，将保留各自依据。','以下取值衝突，將保留各自依據。')}{refs(proposal.preview.conflicts)}</div>}
				{proposal.preview.impact.map(effect=><div className="mvc-stack" key={effect.id}>
					<small>{topics.find(o=>o.id===effect.id)?.title??('title' in proposal.edit?proposal.edit.title:'')} · {effect.id}
						{' · '}{t('Members','成员','成員')} {effect.before} → {effect.after}
						{' · '}{t('Tasks','使用任务数','使用任務數')} {effect.tasksBefore} → {effect.tasksAfter}
						{effect.protectedTitle && <> · {t('Manual title','人工固定标题','人工固定標題')}</>}
						{!!effect.assignments && <> · {t('Protected assignments','人工归属与引用','人工歸屬與引用')} {effect.assignments}</>}
						{effect.withdrawn && <> · {t('Summary withdrawn','撤下概要','撤下概要')}</>}</small>
					{([['−',effect.removed],['+',effect.added]] as const).map(([sign,links])=>links.map(l=>
						<small key={sign+l.kind+l.id+String(l.incoming)}>{sign} {l.kind==='related'?'↔':l.incoming?'←':'→'}
							{' '}{l.kind==='related'?t('Related','相关','相關'):l.kind==='contains'?t('Hierarchy','层级','層級'):t('Dependency','依赖','依賴')}
							{' · '}{l.title} · {l.id}</small>))}
				</div>)}
				{'record' in proposal.edit && refs([proposal.edit.record])}
				{'proof' in proposal.edit && proposal.edit.proof && refs([proposal.edit.proof])}
				{'position' in proposal.edit && page && <p>{[...page.summary,...page.timeline][proposal.edit.position]?.text}</p>}
				{['split','merge','reject','share','unshare','undo'].includes(proposal.edit.kind) && <small>
					{t('Affected summaries will be withdrawn for verification. Underlying records are kept.',
						'将撤下受影响的概要等待重新核验，基础记录保留。','將撤下受影響的概要等待重新驗證，基礎記錄保留。')}
				</small>}
				{proposal.edit.kind==='collect' && <small>{t('Both pages keep their primary records. The new general page references the same evidence.',
					'两页保留主归属。新建通用页仅附加引用原有依据。','兩頁保留主要歸屬。新建通用頁僅附加參照原有依據。')}</small>}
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

export function WikiPanel({data,topics,visible,history,selection,isCurrent}:{isCurrent?:()=>Promise<boolean>;data:CenterData;selection:[string,(id:string)=>void];topics:Topic[];visible?:Set<string>;history?:(target:WikiQuestionTarget)=>void}) {
	const [id,open]=selection;
	const {records,refresh}=data;
	// 另一窗口可能漏掉通知。仅在面板挂载时检查当前快照，串行执行，未变化不重建表单。
	useEffect(()=>{
		if(!isCurrent)return;
		let active=true;
		const check=async()=>{
			const valid=await isCurrent().catch(()=>false);
			if(!active)return;
			if(!valid)refresh();
			else timer=window.setTimeout(()=>void check(),1500);
		};
		let timer=window.setTimeout(()=>void check(),1500);
		return ()=>{active=false;window.clearTimeout(timer);};
	},[isCurrent,refresh]);
	// 资料到期本身不会产生编辑事件。界面只安排下一个有效期边界，漏掉后台通知时也会重读授权和页面。
	useEffect(()=>{
		const now=Date.now();
		let next=Infinity;
		for(const record of records){
			if(record.status!=='active'&&record.status!=='conflict')continue;
			for(const at of [record.validity.from,record.validity.until])if(at!=null&&at>now)next=Math.min(next,at);
		}
		// 异步读取期间已经越过截止时间的成员也要立即收回。
		for(const topic of topics)for(const member of topic.members){
			if(member.validity.until!=null)next=Math.min(next,member.validity.until);
		}
		if(!Number.isFinite(next))return;
		const timer=window.setTimeout(refresh,Math.max(0,Math.min(next-now,2_147_483_647)));
		return ()=>window.clearTimeout(timer);
	},[records,topics,refresh]);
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

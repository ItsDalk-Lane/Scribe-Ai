import { useEffect, useMemo, useRef, useState } from 'react';
import { Input } from '../../ui/Input';
import { Button } from '../../ui/Button';
import { Icon } from '../../ui/Icon';
import { Select, SelectOption } from '../../ui/Select';
import { tr } from '../locales/translate';
import { canTransferRecord } from '../../orchestration/memoryV2/materialPolicy';
import { planRecallBlock, planResidentBlock, recordBudgetCard, compareResidents } from '../../orchestration/memoryV2/budget';
import { MemoryV2Error, type MemoryV2Record, type MemoryV2Kind, type MemoryV2ScopeType, type MemoryV2Status } from '../../orchestration/memoryV2/types';
import { Action, Budget, kindLabel, loadingMode, reasonText, recordTitle, scopeLabel, statusLabel, t,
	workspaceLabel, type CenterData, type EditorTarget } from './CenterShared';
import { CenterDetail } from './CenterDetail';
import { CenterEditor } from './CenterEditor';

const scopes:MemoryV2ScopeType[]=['workspace','personal','conversation','task'];
const kinds:MemoryV2Kind[]=['cognition','episode','experience','topic','task'];
const statuses:MemoryV2Status[]=['active','pending','conflict','disabled','invalid','superseded','forgotten'];
const emptyFilters={needle:'',scope:'',kind:'',status:'',load:''};
type Filters=typeof emptyFilters;

function visible(item:MemoryV2Record,filters:Filters) {
	if (filters.scope && filters.scope!==item.scope.type) return false;
	if (filters.kind && filters.kind!==item.kind) return false;
	if (filters.status && filters.status!==item.status) return false;
	if (filters.load==='pinned' && !item.pinned) return false;
	if (filters.load==='recall' && (item.pinned || item.status!=='active')) return false;
	if (filters.load==='review' && item.status!=='pending' && item.status!=='conflict') return false;
	const needle=filters.needle.trim().toLocaleLowerCase();
	if (!needle) return true;
	if (item.status==='forgotten' || item.status==='purged') return recordTitle(item).toLocaleLowerCase().includes(needle);
	return [item.title,item.summary,item.body,item.conditions,item.subject,item.topic,item.eventDate].join('\n').toLocaleLowerCase().includes(needle);
}

function priority(item:MemoryV2Record) {
	return item.pinGroup==='manual'?0:item.pinGroup==='confirmed'?1:2;
}

function movable(records:MemoryV2Record[]) {
	return records.filter(item=>item.pinned && item.status==='active' && item.kind!=='task' && item.kind!=='topic')
		.sort((a,b)=>(a.pinOrder??0)-(b.pinOrder??0) || (a.id<b.id?-1:a.id===b.id?0:1));
}

function OrderControls({record,group,move}:{record:MemoryV2Record;group:MemoryV2Record[];move:(id:string,to:string)=>void}) {
	const index=group.indexOf(record);
	if (index<0 || group.length<2) return null;
	return <div className="mvc-order" role="group" aria-label={recordTitle(record)}>
		{[-1,1].map(n=>{
			const title=n<0?tr('memory-v2-move-up'):tr('memory-v2-move-down');
			const target=group[index+n];
			return <Button key={n} variant="ghost" size="sm" aria-label={title} aria-description={recordTitle(record)} title={title}
				disabled={!target} onClick={()=>target && move(record.id,target.id)}><Icon name={n<0?'arrow-up':'arrow-down'}/></Button>;
		})}
	</div>;
}

function BudgetSummary({data}:{data:CenterData}) {
	const {effective}=data.settings;
	const [resident,recall]=useMemo(()=>{
		const now=Date.now();
		const eligible=data.records.filter(item=>item.status==='active' && item.verification==='ok' &&
			(item.validity.from==null || item.validity.from<=now) && (item.validity.until==null || now<item.validity.until) &&
			item.kind!=='task' && canTransferRecord(item) && (!item.pinned || item.kind!=='experience' || item.evidenceKind==='verified'));
		return [
			planResidentBlock(eligible.filter(r=>r.pinned).map(recordBudgetCard).sort(compareResidents),
				effective.residentBudgetTokens,data.enabled && effective.residentEnabled),
			planRecallBlock(eligible.filter(r=>!r.pinned).map(recordBudgetCard),effective.recallBudgetTokens,data.enabled && effective.recallEnabled,effective.recallLimit)
		];
	},[data.records,effective,data.enabled]);
	return <details className="mvc-estimate">
		<summary>{t('Local budget preview','本地预算预览','本機預算預覽')} · {resident.usedTokens} / {resident.capTokens} Token
			{resident.overflow.length>0 && ' · '+t('Not loaded','未装入','未載入')+' '+resident.overflow.length}</summary>
		<small>{t('Visible candidates only. Actual selection depends on the task and authorization.',
			'按当前可见候选项估算，实际选择还取决于任务和授权。','按目前可見候選項估算，實際選擇還取決於任務與授權。')}</small>
		{([['resident',resident],['recall',recall]] as const).map(([block,budget])=><div key={block}>
			<Budget block={block} data={budget}/>
			{budget.overflow.length>0 && <details><summary>{t('Why omitted','未装入原因','未載入原因')}</summary>
				{budget.overflow.map(item=><div key={item.id} className="mvc-between">
					<Action onClick={()=>item.id && data.showRecord(item.id)}>{item.title}</Action><small>{reasonText(item.reason)}</small>
				</div>)}
			</details>}
		</div>)}
	</details>;
}

export function CenterList({data,selectedId,select,editor,closeEditor}:{data:CenterData;selectedId:string;select:(id:string)=>void;
	editor?:EditorTarget;closeEditor:()=>void}) {
	const [filters,setFilters]=useState(emptyFilters);
	const dragging=useRef('');
	const detailRef=useRef<HTMLDivElement>(null);
	const listRef=useRef<HTMLDivElement>(null);
	const previousDetail=useRef(false);
	const selected=data.records.find(r=>r.id===selectedId);
	const filtered=useMemo(()=>data.records.filter(r=>visible(r,filters)).sort((a,b)=>a.pinned && b.pinned?priority(a)-priority(b):0),
		[data.records,filters]);
	const filter=(patch:Partial<Filters>)=>{setFilters(old=>({...old,...patch}));select('');};
	const pins=useMemo(()=>movable(data.records),[data.records]);
	const reorderable=!data.readOnly && !data.busy && !editor && data.enabled;
	const groups=useMemo(()=>{
		const visibleRows=new Set(filtered);
		const groups=new Map<MemoryV2Record['pinGroup'],MemoryV2Record[]>();
		for (const pin of pins) {
			if (!visibleRows.has(pin)) continue;
			const group=groups.get(pin.pinGroup) ?? []; group.push(pin);groups.set(pin.pinGroup,group);
		}
		return groups;
	},[pins,filtered]);
	const groupOf=(r:MemoryV2Record)=>reorderable && r.pinned ? groups.get(r.pinGroup) ?? [] : [];
	const move=(id:string,to:string)=>{
		const from=pins.find(r=>r.id===id);
		if (!from || !reorderable || to===id) return;
		const group=groupOf(from);
		const order=group.map(item=>item.id);
		const destination=order.indexOf(to);
		if (destination<0 || !order.includes(id)) return;
		order.splice(order.indexOf(id),1);order.splice(destination,0,id);
		// 只调整可见同组内的槽位，保留筛选外条目与服务层要求的完整可调序集合。
		let i=0;
		const orderedIds=pins.map(r=>group.includes(r)?order[i++]!:r.id);
		void data.run(async()=>{
			const orderSnapshot=await data.service.getPinOrder(data.context);
			if (orderSnapshot.orderedIds.length!==pins.length || orderSnapshot.orderedIds.some((id,j)=>id!==pins[j]?.id))
				throw new MemoryV2Error('conflict','');
			const fresh=movable(await data.service.listRecords(data.context));
			if (fresh.length!==pins.length || fresh.some((r,j)=>r.id!==pins[j]?.id || r.version!==pins[j]?.version || r.pinGroup!==pins[j]?.pinGroup))
				throw new MemoryV2Error('conflict','');
			await data.service.reorderPins(data.context,{orderedIds,expectedConfigVersion:orderSnapshot.configVersion});
			data.refresh();data.message(t('Resident order saved','已保存常驻顺序','已儲存常駐順序'));
		});
	};
	const search=t('Search titles and content','搜索标题与内容','搜尋標題與內容');
	const modes=[['',t('All','全部','全部')],['pinned',t('Resident','常驻','常駐')],['recall',t('On demand','按需','按需')],['review',statusLabel('pending')]];
	const back=()=>{
		if (editor) {closeEditor();return;}
		select('');listRef.current?.focus();
	};
	useEffect(()=>{
		if (editor || selectedId) {
			previousDetail.current=true;
			detailRef.current?.focus({preventScroll:true});
			if(detailRef.current) detailRef.current.scrollTop=0;
		} else if (previousDetail.current) {
			previousDetail.current=false;
			const list=listRef.current;
			const focused=list?.ownerDocument.activeElement;
			if (!focused || !list?.contains(focused)) list?.querySelector<HTMLInputElement>('input[type=search]')?.focus();
		}
	},[editor,selectedId]);
	const locked=!!editor || data.busy;
	return <div className="mvc-split" data-detail={!!selectedId || !!editor}>
		<div className="mvc-list" ref={listRef} tabIndex={-1} aria-label={t('Memories','记忆列表','記憶清單')}>
			<div className="mvc-filters">
				<Input className="mvc-search" type="search" aria-label={search} placeholder={search} value={filters.needle}
					disabled={locked} onChange={e=>filter({needle:e.currentTarget.value})}/>
				<div className="mvc-modes" role="group" aria-label={t('Loading mode','加载方式','載入方式')}>
					{modes.map(([value,label])=><Button key={value} variant="ghost" size="sm" disabled={locked}
						aria-pressed={filters.load===value} onClick={()=>filter({load:value})}>{label}</Button>)}
				</div>
				<div className="mvc-facet">
					<Select aria-label={t('Filter by scope','按范围筛选','依範圍篩選')} value={filters.scope} disabled={locked} onValueChange={v=>filter({scope:v??''})}>
						<SelectOption value="">{t('All scopes','全部范围','全部範圍')}</SelectOption>
						{scopes.map(value=><SelectOption key={value} value={value}>{scopeLabel(value)}</SelectOption>)}
					</Select>
					<Select aria-label={t('Filter by kind','按类型筛选','依類型篩選')} value={filters.kind} disabled={locked} onValueChange={v=>filter({kind:v??''})}>
						<SelectOption value="">{t('All types','全部类别','全部類別')}</SelectOption>
						{kinds.map(value=><SelectOption key={value} value={value}>{kindLabel(value)}</SelectOption>)}
					</Select>
					<Select aria-label={t('Status','状态','狀態')} value={filters.status} disabled={locked} onValueChange={v=>filter({status:v??''})}>
						<SelectOption value="">{t('All states','全部状态','全部狀態')}</SelectOption>
						{statuses.map(value=><SelectOption key={value} value={value}>{statusLabel(value)}</SelectOption>)}
					</Select>
				</div>
				<div className="mvc-between"><small role="status">{filtered.length} / {data.records.length}</small>
					{Object.values(filters).some(Boolean) && <Action disabled={locked} onClick={()=>filter(emptyFilters)}>{t('Clear filters','清空筛选','清除篩選')}</Action>}
				</div>
			</div>
			<div className="mvc-results">
				{!filtered.length && <p className="mvc-empty">{data.records.length?t('No matches','没有匹配的记忆','沒有符合的記憶'):tr('memory-v2-empty')}</p>}
				{reorderable && pins.length>1 && <small>{t('Reorder residents by dragging or Alt + ↑ / ↓.','拖动或按 Alt + ↑ / ↓ 调整常驻顺序。','拖曳或按 Alt + ↑ / ↓ 調整常駐順序。')}</small>}
				{filtered.map(item=>{
					const group=groupOf(item);
					const i=group.indexOf(item);
					const canDrag=i>=0 && group.length>1;
					return <div className="mvc-item" key={item.id} data-selected={selectedId===item.id}
						draggable={canDrag} onDragStart={event=>{
							if (!canDrag) {event.preventDefault();return;}
							dragging.current=item.id;event.dataTransfer.effectAllowed='move';event.dataTransfer.setData('text/plain','');
						}} onDragEnd={()=>{dragging.current='';}}
						onDragOver={event=>{if(canDrag && dragging.current)event.preventDefault();}}
						onDrop={event=>{if(dragging.current){event.preventDefault();move(dragging.current,item.id);dragging.current='';}}}>
						<Button className="mvc-choose" aria-label={recordTitle(item)} variant="ghost" disabled={locked} aria-pressed={selectedId===item.id}
							onKeyDown={event=>{
								if (!canDrag || !event.altKey || !['ArrowUp','ArrowDown'].includes(event.key)) return;
								event.preventDefault();const to=group[i+(event.key==='ArrowUp'?-1:1)];if (to) move(item.id,to.id);
							}} onClick={()=>select(item.id)}>
							<span className="mvc-item-title">{item.pinned && <Icon name="pin"/>}<bdi>{recordTitle(item)}</bdi></span>
							<small>{scopeLabel(item.scope.type)}{item.scope.type==='workspace' && ' · '+workspaceLabel(data.workspace)}</small>
							<small>{kindLabel(item.kind)} · {loadingMode(item)}</small>
						</Button>
						{canDrag && <OrderControls record={item} group={group} move={move}/>}
					</div>;
				})}
			</div>
			{!editor && <BudgetSummary data={data}/>}
		</div>
		<div className="mvc-inspector" ref={detailRef} tabIndex={-1} onKeyDown={event=>{
			if (event.altKey && event.key==='ArrowLeft' && !data.busy && !editor) {event.preventDefault();back();}
		}}>
			{(editor || selectedId) && <div className="mvc-back"><Action disabled={data.busy} icon="arrow-left" onClick={back}>
				{editor?tr('memory-v2-cancel'):t('Back to list','返回列表','返回清單')}</Action></div>}
			{editor ? <CenterEditor data={data} target={editor} close={closeEditor}/> :
				selected ? <CenterDetail key={selected.id+':'+selected.version+':'+selected.pinned} record={selected} data={data}/> :
					<div className="mvc-empty"><Icon name="book-open"/>
						<p>{selectedId ? reasonText('not-found') : t('Select a memory to view its details','选择一条记忆查看详情','選擇一條記憶以檢視詳情')}</p>
						{selectedId && <Action onClick={back}>{t('Back to list','返回列表','返回清單')}</Action>}
					</div>}
		</div>
	</div>;
}

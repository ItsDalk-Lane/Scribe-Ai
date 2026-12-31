import { useEffect, useMemo, useRef, useState } from 'react';
import { Input } from '../../ui/Input';
import { Button } from '../../ui/Button';
import { Icon } from '../../ui/Icon';
import { Select, SelectOption } from '../../ui/Select';
import { tr } from '../locales/translate';
import { type MemoryV2Record, type MemoryV2Kind, type MemoryV2ScopeType, type MemoryV2Status } from '../../orchestration/memoryV2/types';
import { Action, kindLabel, loadingMode, reasonText, recordTitle, scopeLabel, statusLabel, t,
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
	if (filters.load==='recall' && (item.status!=='active')) return false;
	if (filters.load==='review' && item.status!=='pending' && item.status!=='conflict') return false;
	const needle=filters.needle.trim().toLocaleLowerCase();
	if (!needle) return true;
	if (item.status==='forgotten' || item.status==='purged') return recordTitle(item).toLocaleLowerCase().includes(needle);
	return [item.title,item.summary,item.body,item.conditions,item.subject,item.topic,item.eventDate].join('\n').toLocaleLowerCase().includes(needle);
}

export function CenterList({data,selectedId,select,editor,closeEditor}:{data:CenterData;selectedId:string;select:(id:string)=>void;
	editor?:EditorTarget;closeEditor:()=>void}) {
	const [filters,setFilters]=useState(emptyFilters);

	const detailRef=useRef<HTMLDivElement>(null);
	const listRef=useRef<HTMLDivElement>(null);
	const previousDetail=useRef(false);
	const selected=data.records.find(r=>r.id===selectedId);
	const filtered=useMemo(()=>data.records.filter(r=>visible(r,filters)),
		[data.records,filters]);
	const filter=(patch:Partial<Filters>)=>{setFilters(old=>({...old,...patch}));select('');};
	const search=t('Search titles and content','搜索标题与内容','搜尋標題與內容');
	const modes=[['',t('All','全部','全部')],['recall',t('On demand','按需','按需')],['review',statusLabel('pending')]];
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
				{filtered.map(item=>{
					return <div className="mvc-item" key={item.id} data-selected={selectedId===item.id}
						>
						<Button className="mvc-choose" aria-label={recordTitle(item)} variant="ghost" disabled={locked} aria-pressed={selectedId===item.id}
							onClick={()=>select(item.id)}>
							<span className="mvc-item-title"><bdi>{recordTitle(item)}</bdi></span>
							<small>{scopeLabel(item.scope.type)}{item.scope.type==='workspace' && ' · '+workspaceLabel(data.workspace)}</small>
							<small>{kindLabel(item.kind)} · {loadingMode(item)}</small>
						</Button>
					</div>;
				})}
			</div>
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

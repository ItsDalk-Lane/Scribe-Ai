import { LibraryPanel } from './LibraryPanel';
import { Tabs, TabList, Tab, TabPanel } from '../../ui/Tabs';
import { centerStyles } from './centerStyles';
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import type { App, FileSystemAdapter } from 'obsidian';
import { Button } from '../../ui/Button';
import { Icon } from '../../ui/Icon';
import { Select, SelectOption } from '../../ui/Select';
import { MemoryV2Error, type MemoryV2Context, type MemoryV2ManagementView, type MemoryV2Relation, type MemoryV2Record, type MemoryV2SettingsView } from '../../orchestration/memoryV2/types';
import type { MemoryV2Service } from '../../orchestration/memoryV2/service';
import { normalizeWorkspacePath } from '../../orchestration/memory/paths';
import { openMemoryModal } from '../memory/MemoryDialogs';
import type { MemoryHost } from '../memory/memoryCommon';
import { tr } from '../locales/translate';
import { Action, Check, centerError, reasonText, t, workspaceLabel, type CenterData, type CenterOptions,
	type CenterTab, type CenterOperation, type EditorTarget } from './CenterShared';
import { Rebind } from './CenterTransfer';
import { CenterList } from './CenterList';
import { CenterHistory } from './CenterHistory';
import { MemoryV2DeliveryPanel } from './MemoryV2DeliveryPanel';
import { MemoryV2SettingsPane } from './MemoryV2SettingsPane';

export type MemoryV2CenterOptions = CenterOptions;

interface View {
	context:MemoryV2Context;
	management:MemoryV2ManagementView;
	settings:MemoryV2SettingsView;
	readOnly:boolean;
	records:MemoryV2Record[];
	operations:CenterOperation[];
}
interface ContentProps {
	service:MemoryV2Service;
	context:MemoryV2Context;
	close?:()=>void;
	host?:MemoryHost;
	options?:CenterOptions;
}

function tabs():{id:CenterTab;label:string;icon:string}[] {
	return [
		{id:'rules',label:t('Personal rules','个人铁律','個人鐵律'),icon:'list-checks'},
		{id:'directory',label:t('Topics and archives','主题与档案','主題與檔案'),icon:'library'},
		{id:'list',label:t('Memories','记忆列表','記憶清單'),icon:'book-open'},
		{id:'sent',label:t('Sent this turn','本轮发送','本輪傳送'),icon:'send'},
		{id:'history',label:t('Organize & history','整理与历史','整理與歷程'),icon:'history'},
		{id:'settings',label:tr('memory-v2-settings'),icon:'settings'},
	];
}

// 每个上下文使用独立的组件树，避免跨区切换后复用旧表单、授权及异步返回值。
export function MemoryV2Content(props:ContentProps) {
	const {context,options}=props;
	const identity=JSON.stringify([context.actor,context.entry,context.workspace,context.workspaceBinding,context.conversationId,
		context.conversationKind,context.taskId,context.targetVersion,context.managementViewWorkspaceKey,options]);
	return <CenterShell key={identity} {...props}/>;
}

function CenterShell({service,context,close,host,options}:ContentProps) {
	const [selection,setSelection]=useState(context.managementViewWorkspaceKey);
	const [view,setView]=useState<View>();
	const [revision,setRevision]=useState(0);
	const [busy,setBusy]=useState(false);
	const [failure,setFailure]=useState('');
	const [rebind,setRebind]=useState(false);
	const [error,setError]=useState('');
	const [notice,setNotice]=useState('');
	const [tab,setTab]=useState<CenterTab>(options?.tab ?? (options?.requestId?'sent':'list'));
	const [selectedId,setSelectedId]=useState(options?.recordId ?? '');
	const [sent,setSent]=useState<CenterOptions>(options ?? {});
	const [editor,setEditor]=useState<EditorTarget>();
	const [listKey,setListKey]=useState(0);
	const [links,setLinks]=useState<MemoryV2Relation[]>([]);
	const [lastOperation,setLastOperation]=useState('');
	const active=useRef(false);
	const locked=useRef(false);
	const refresh=useCallback(()=>setRevision(value=>value+1),[]);
	const base=useMemo(()=>{
		const copy={...context};delete copy.managementViewWorkspaceKey;return copy;
	},[context]);
	useEffect(()=>{
		active.current=true;
		const stop=service.subscribe(refresh);
		return ()=>{active.current=false;stop();};
	},[service,refresh]);

	useEffect(()=>{
		let live=true;
		const read=async()=>{
			const status=await service.status();
			if (!live) return;
			setRebind(status.reason==='rebind-required');
			if (!status.available) {
				setFailure(tr('memory-v2-unavailable',{reason:reasonText(status.reason)}));setView(undefined);return;
			}
			const actual=await service.management(base);
			const target=selection ?? actual.workspaceKey ?? undefined;
			if (target!==undefined && !actual.workspaces.some(w=>w.key===target)) throw new MemoryV2Error('workspace-unavailable','');
			const ctx=target===undefined ? base : {...base,managementViewWorkspaceKey:target};
			const management=await service.management(ctx);
			const readOnly=status.readOnly || management.readOnly || management.workspaceKey!==actual.workspaceKey ||
				!!host && (host.services.memoryV2!==service || host.services.settings.memoryV2?.runtime==='legacy');
			const [records,settings,operations,relations]=await Promise.all([
				service.listRecords(ctx,{includeForgotten:true}),
				service.getSettings(ctx,target),
				readOnly?Promise.resolve([]):service.listUndoableOperations(ctx),
				service.listRelations(ctx),
			]);
			if (!live) return;
			setFailure('');
			setLinks(relations);
			setView(previous=>({
				context:previous && previous.context.managementViewWorkspaceKey===ctx.managementViewWorkspaceKey ? previous.context : ctx,
				management,settings,records,operations,readOnly,
			}));
			if (readOnly) setEditor(undefined);
		};
		void read().catch(cause=>{if(live){setFailure(centerError(cause));setView(undefined);}});
		return ()=>{live=false;};
	},[service,base,host,selection,revision]);

	const run=useCallback(async(action:()=>Promise<void>)=>{
		if (!active.current || locked.current) return;
		locked.current=true;setBusy(true);setError('');setNotice('');
		try {await action();}
		catch(cause) {
			if (active.current) {setError(centerError(cause));refresh();}
		} finally {
			locked.current=false;if(active.current)setBusy(false);
		}
	},[refresh]);
	const switchView=(key?:string)=>{
		if (locked.current || editor) return;
		setSelection(key);setSelectedId('');setLinks([]);setSent({});setView(undefined);setFailure('');setNotice('');setError('');
		setLastOperation('');setListKey(n=>n+1);refresh();
	};
	const showRecord=(id:string)=>{
		setEditor(undefined);setTab('list');setSelectedId(id);setListKey(n=>n+1);
	};
	const showSent=(recordId:string,requestId?:string,taskId?:string)=>{
		setSent({recordId,requestId,taskId});setTab('sent');
	};
	const saved=(id:string,op?:string)=>{
		// 提交后，旧快照中的“撤销”可能仍指向上一次操作。等新版本和操作列表一起读完再提供操作。
		setView(undefined);setLastOperation(op??'');setNotice(t('Memory updated','记忆已更新','記憶已更新'));refresh();showRecord(id);
	};
	const undo=(operationId:string)=>{
		if (!view || view.readOnly || !view.operations.some(op=>op.operationId===operationId)) return;
		void run(async()=>{
			const preview=await service.previewUndo(view.context,operationId);
			if (!preview.eligible) throw new MemoryV2Error('undo-invalid','',{reason:preview.reason});
			const result=await service.undo(view.context,{operationId,versions:preview.versions});
			if (!result.applied) throw new MemoryV2Error('undo-invalid','');
			setNotice(t('Change undone','已撤销变更','已復原變更'));setView(undefined);setLastOperation('');refresh();
			showRecord(result.records[0]?.id??'');
		});
	};
	const workspace=view?.management.workspaces.find(w=>w.key===view.management.workspaceKey);
	const enabled=!!view?.settings.effective.masterEnabled;
	const blocked=busy || !!editor;
	const latest=view?.operations.find(op=>op.operationId===lastOperation) ?? view?.operations[0];
	const data:CenterData|undefined=view && {
		...view,host,service,enabled,workspace,busy,revision,run,refresh,links,addLink:link=>setLinks(old=>old.some(r=>r.id===link.id) ? old : [...old,link]),message:setNotice,showRecord,showSent,saved,undo,
		edit:target=>{if(!view.readOnly && enabled && !busy){setTab('list');setEditor(target);setNotice('');setError('');}},
	};
	const pages=tabs();
	const choosePage=(id:CenterTab)=>{if(!blocked){setTab(id);setError('');setNotice('');}};
	// 宿主窗口未获系统焦点时，移动 DOM 焦点可能不产生 focusin。按键切页必须同步选择和焦点。
	const navigateTabs=(event:ReactKeyboardEvent<HTMLElement>)=>{
		if(blocked || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
		const keys=['ArrowLeft','ArrowRight','Home','End'];
		if(!keys.includes(event.key))return;
		const tabs=Array.from(event.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]'));
		const index=tabs.findIndex(node=>node.contains(event.target as Node));
		if(index<0 || tabs.length!==pages.length)return;
		const rtl=getComputedStyle(event.currentTarget).direction==='rtl';
		const step=(event.key==='ArrowRight')!==rtl?1:-1;
		const next=event.key==='Home'?0:event.key==='End'?tabs.length-1:(index+step+tabs.length)%tabs.length;
		event.preventDefault();event.stopPropagation();
		choosePage(pages[next]!.id);
		tabs[next]!.focus();
	};
	const currentLabel=t('Current','当前','目前');
	const reload=t('Refresh','刷新','重新整理');
	const panelProps=data && {service,context:data.context,host,readOnly:data.readOnly,onChanged:refresh,requestId:sent.requestId,
		taskId:sent.taskId,recordId:sent.recordId};
	return <Tabs className="scribe-ui scribe-memory-v2 mvc-center" value={tab} onValueChange={id=>{
		const page = pages.find(item => item.id === id);
		if (page) choosePage(page.id);
	}}>
		<style>{centerStyles}</style>
		<header className="mvc-head">
			<div className="mvc-between">
				<div className="mvc-location">
					{view && <Select aria-label={tr('memory-v2-workspace')} value={view.management.workspaceKey ?? ''} disabled={blocked}
						onValueChange={v=>{if(v!==null && v!==(view.management.workspaceKey ?? ''))switchView(v || undefined);}}>
						{!view.management.workspaces.some(row=>row.current) && <SelectOption value="">{tr('memory-v2-scope-conversation')}</SelectOption>}
						{view.management.workspaces.map(row=><SelectOption key={row.key} value={row.key} description={row.canonicalPath}>
							{workspaceLabel(row)+(row.current?' · '+currentLabel:'')}</SelectOption>)}
					</Select>}
					{workspace && <small title={workspace.canonicalPath}>{workspace.canonicalPath}</small>}
				</div>
				<div className="mvc-actions">
					{data && !data.readOnly && <>
						<Action icon="plus" disabled={!enabled || blocked} onClick={()=>choosePage('rules')}>{t('Personal rules','个人铁律','個人鐵律')}</Action>
						<Button variant="primary" disabled={!enabled || blocked} onClick={()=>data.edit({})}>
							<Icon name="plus"/>{tr('memory-v2-new')}</Button>
					</>}
					<Button variant="ghost" disabled={busy} title={reload} aria-label={reload} onClick={()=>{setFailure('');setError('');refresh();}}><Icon name="refresh-cw"/></Button>
					{close && <Button variant="ghost" disabled={busy} aria-label={tr('memory-v2-close')} title={tr('memory-v2-close')} onClick={close}><Icon name="x"/></Button>}
				</div>
			</div>
			{data && <div className="mvc-between">
				{data.readOnly ? <small><Icon name="lock-keyhole"/> {view?.management.readOnly?tr('memory-v2-readonly-hint'):
					t('This view is read-only. Check storage and the selected runtime.','当前视图为只读，请核对存储和运行时设置。','目前檢視為唯讀，請核對儲存空間與執行階段設定。')}</small> :
					host ? <Action icon="settings" disabled={blocked || tab==='settings'} onClick={()=>choosePage('settings')}>
						{t('Library memory','库级记忆','儲存庫記憶')} · {enabled?t('On','已开启','已開啟'):t('Off','已关闭','已關閉')}
					</Action> :
					<Check label={tr('memory-v2-enable')} checked={enabled} disabled={blocked}
						onChange={masterEnabled=>void run(async()=>{await service.updateLibrarySettings(data.context,{masterEnabled});refresh();})}/>}
				{latest && data && !data.readOnly && <Action icon="undo-2" disabled={blocked} onClick={()=>undo(latest.operationId)}>{tr('memory-v2-undo')}</Action>}
			</div>}
			{data && !enabled && <small>{tr('memory-v2-master-off-hint')}</small>}
			{data && <TabList className="mvc-tabs" onKeyDownCapture={navigateTabs} aria-label={tr('memory-v2-title')} activateOnFocus>
				{pages.map(page=><Tab key={page.id} value={page.id} disabled={blocked}><Icon name={page.icon}/>{page.label}</Tab>)}
			</TabList>}
			{error && <p role="alert" className="mvc-callout">{error}</p>}
			{(busy || notice) && <small aria-live="polite" role="status">{busy?tr('memory-v2-loading'):notice}</small>}
		</header>
		{failure ? <div className="mvc-empty"><p role="alert">{failure}</p>
			{rebind && <Rebind {...{service,host,busy,run,refresh}}/>}
			{selection && <Action onClick={()=>switchView()}>{t('Go to current workspace','回到当前工作区','回到目前工作區')}</Action>}</div> :
			data && panelProps ? <TabPanel className="mvc-panel" key={tab} value={tab} data-page={tab}>
				{tab==='list' && <CenterList key={listKey} data={data} selectedId={selectedId} select={setSelectedId} editor={editor}
					closeEditor={()=>{setEditor(undefined);setError('');}}/>}
				{(tab==='rules'||tab==='directory') && <LibraryPanel rules={tab==='rules'} data={data}/>}
				{tab==='history' && <CenterHistory data={data}/>}
				{tab==='sent' && <MemoryV2DeliveryPanel {...panelProps} onShowRecord={showRecord}/>}
				{tab==='settings' && <MemoryV2SettingsPane {...panelProps}/>}
			</TabPanel> : <p role="status">{tr('memory-v2-loading')}</p>}
	</Tabs>;
}

/** 从插件活动工作区与本地身份构造 V2 管理上下文；目录工作区必须保留并交由服务核验完整签名对象。 */
export function memoryV2ContextForApp(app: App, workspacePath: string | undefined, conversationId: string | undefined, deviceBinding: string, options: {
	conversationKind?: 'dialog';
	workspace?: import('../../orchestration/workspace').Workspace;
} = {}): MemoryV2Context {
	const base = (app.vault.adapter as FileSystemAdapter).getBasePath();
	const root = normalizeWorkspacePath(base);
	if (options.conversationKind === 'dialog') {
		if (!conversationId) throw new Error(t('A conversation ID is required to manage dialog memories.','普通对话需要会话编号才能绑定本对话记忆。','一般對話需要對話編號才能繫結本對話記憶。'));
		return { conversationId, conversationKind: 'dialog' };
	}
	if (!options.workspace) {
		// 存在活动会话但没有可核验的完整工作区对象时，明确拒绝而不是回退库根或凭路径重建目录。
		if (conversationId) throw new Error(t('This conversation has no verified workspace.','当前对话没有已验证的工作区。','目前對話沒有已驗證的工作區。'));
		if (workspacePath && workspacePath.trim()) {
			const path = normalizeWorkspacePath(workspacePath);
			if (!(path.startsWith('/') || /^[A-Za-z]:\//u.test(path))) throw new Error(t('The workspace path is unverified.','工作区路径未经验证。','工作區路徑未經驗證。'));
			if (path === root) return { workspace: { mode: 'vault' as const, path: root } };
			throw new Error(t('A verified directory binding is missing. The path is unverified.','目录工作区缺少完整已验证对象，路径未经验证。','目錄工作區缺少完整已驗證物件，路徑未經驗證。'));
		}
		// 命令面板且没有活动聊天时才使用库根管理视图。
		return { workspace: { mode: 'vault' as const, path: root } };
	}
	const workspace = options.workspace;
	if (workspace.mode !== 'vault' && workspace.mode !== 'directory') throw new Error(t('The workspace path is unverified.','工作区路径未经验证。','工作區路徑未經驗證。'));
	if (workspace.mode === 'directory') {
		if (!workspace.path || !(normalizeWorkspacePath(workspace.path).startsWith('/') || /^[A-Za-z]:\//u.test(workspace.path))) {
			throw new Error(t('The workspace path is unverified.','工作区路径未经验证。','工作區路徑未經驗證。'));
		}
		if (!workspace.device) throw new Error(t('The workspace is unavailable without the current device binding.','缺少当前设备绑定，不能使用该工作区。','缺少目前裝置繫結，無法使用該工作區。'));
		// 原样保留签名、设备与真实路径，不再重构目录对象，也不丢弃 version 签名。
		return { workspace, ...(conversationId ? { conversationId } : {}) };
	}
	const vaultPath = normalizeWorkspacePath(workspace.path || root);
	if (vaultPath !== root) throw new Error(t('The workspace path is unverified.','工作区路径未经验证。','工作區路徑未經驗證。'));
	return { workspace, ...(conversationId ? { conversationId } : {}) };
}

export function openMemoryV2Center(host: MemoryHost, context?: MemoryV2Context, options?: CenterOptions) {
	const service = host.services.memoryV2;
	const effectiveContext = context ?? memoryV2ContextForApp(host.app, host.workspacePath,
		host.activeChatConversationId, host.services.localState?.memoryScope ?? '', {
			...(host.activeChatConversationKind === 'dialog' ? { conversationKind: 'dialog' as const } : {}),
			...(host.activeChatWorkspace ? { workspace: host.activeChatWorkspace } : {}),
		});
	if (!service) {
		return openMemoryModal(host, tr('memory-v2-title'), 'scribe-memory-manager scribe-memory-v2-modal', close =>
			<div className="scribe-ui scribe-memory-v2">
				<p className="scribe-source-help" role="alert">{tr('memory-v2-unavailable', { reason: reasonText('unavailable') })}</p>
				{close && <Button onClick={close}>{tr('memory-v2-close')}</Button>}
			</div>);
	}
	return openMemoryModal(host, tr('memory-v2-title'), 'scribe-memory-manager scribe-memory-v2-modal', close =>
		<MemoryV2Content service={service} context={effectiveContext} host={host} options={options} close={close} />);
}

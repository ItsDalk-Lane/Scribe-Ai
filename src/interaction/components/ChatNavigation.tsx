import { updateDisclosure } from '../../ui/Disclosure';
import { lstat, realpath } from 'node:fs/promises';
import { relative } from 'node:path';
import { memo, type RefObject, useCallback, useEffectEvent, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Menu, Notice, type App, type FileSystemAdapter } from 'obsidian';
import { conversationDirectory, scribeConversationPaths } from '../../orchestration/storage/paths';
import { workspaceGroupPaths, type WorkspaceGroup as SavedWorkspaceGroup } from '../../orchestration/workspace';
import type { ConversationSummary, HistoryPage, HistoryRead, HistoryScope, SessionController } from '../../types';
import { Button } from '../../ui/Button';
import { Icon } from '../../ui/Icon';
import { IconButton } from '../../ui/IconButton';
import { ListItem } from '../../ui/ListItem';
import { Menu as PopupMenu, MenuItem } from '../../ui/Menu';
import { Popover } from '../../ui/Popover';
import { useOverlayHost } from '../../ui/host/PortalProvider';
import { setTooltip } from '../../ui/host/tooltip';
import { isImeComposing } from '../composerKeyboard';
import { openSystemDirectory } from '../openSystemDirectory';
import { updateOverflowTitle } from '../overflowTitle';
import { tr } from '../locales/translate';
import { uiText, type UiText } from '../uiText';
import { uiLanguage } from '../uiLanguage';
import { confirmAction } from '../ConfirmModal';
import { reviewChatDeletion, type BackupHistory } from '../confirmHistoryAction';
import EditableConversation from './EditableConversation';
import type { EditableConversationProps } from './EditableConversation';
import { openWorkspaceEditor, setWorkspacePathTooltip, workspaceItem } from './ConversationWorkspace';

export interface HistoryTrigger {
	button: HTMLElement;
	registerToggle: (toggle?: () => void) => void;
}

interface ConversationListProps extends Omit<EditableConversationProps, 'conversation'> {
	app: App;
	conversations: ConversationSummary[];
	conversationId: string;
	onSelect: (id: string, row?: ConversationSummary) => void;
	relativeTimes?: boolean;
	editingIds?: ReadonlySet<string>;
}

// 只在本次显示列表时复用。下次渲染仍会重新取得当前时间、时区和语言。
function chatClock(relativeTimes?: boolean) {
	const relative = relativeTimes ? new Intl.RelativeTimeFormat(uiLanguage(), { style: 'short', numeric: 'auto' }) : undefined;
	const now = Date.now();
	let absolute: Intl.DateTimeFormat | undefined;
	return (updatedAt: number) => {
		if (relative) {
			const minutes = Math.max(0, Math.floor((now - updatedAt) / 60_000));
			if (minutes < 60) return relative.format(-minutes, 'minute');
			const hours = Math.floor(minutes / 60);
			if (hours < 24) return relative.format(-hours, 'hour');
			if (hours < 168) return relative.format(-Math.floor(hours / 24), 'day');
		}
		const date = new Date(updatedAt);
		if (Number.isNaN(date.getTime())) return date.toString();
		absolute ??= new Intl.DateTimeFormat([], { dateStyle: 'short', timeStyle: 'short' });
		return absolute.format(date);
	};
}

export function ConversationList({ app, conversations, conversationId, disabled, onSelect, onRename, onArchive, onDelete, onEditing, relativeTimes }: ConversationListProps) {
	const text = uiText();
	const chatTime = chatClock(relativeTimes);
	const menu = useRef<Menu | null>(null);
	const vaultRoot = () => (app.vault.adapter as FileSystemAdapter).getBasePath();
	const folderFor = (id: string, root: string) => conversationDirectory(scribeConversationPaths(root).conversations, id);

	async function openFolder(id: string) {
		try {
			const folder = folderFor(id, await realpath(vaultRoot()));
			if (!(await lstat(folder)).isDirectory() || relative(folder, await realpath(folder)) !== '') throw new Error();
			await openSystemDirectory(folder);
		} catch {
			new Notice(text.chatConversationFolderUnavailable);
		}
	}

	function copy(value: string, doc: Document) {
		void doc.defaultView?.navigator.clipboard.writeText(value).then(() => new Notice(text.chatMessageCopied), () => {});
	}

	function showMenu(conversation: ConversationSummary, anchor: HTMLElement, point?: { x: number; y: number }) {
		const doc = anchor.ownerDocument;
		const bounds = anchor.getBoundingClientRect();
		menu.current?.hide();
		const next = new Menu();
		menu.current = next;
		next.onHide(() => {
			if (menu.current !== next) return;
			menu.current = null;
			if (doc.activeElement === doc.body) anchor.focus({ preventScroll: true });
		});
		next.addItem((item) => item.setTitle(text.chatCopyConversationId).setIcon('copy')
				.onClick(() => copy(conversation.id, doc)))
			.addItem((item) => item.setTitle(text.chatCopyConversationPath).setIcon('clipboard')
				.onClick(() => copy(folderFor(conversation.id, vaultRoot()), doc)))
			.addItem((item) => item.setTitle(text.chatOpenConversationFolder).setIcon('folder-open')
				.onClick(() => { void openFolder(conversation.id); }))
			.showAtPosition(point ?? { x: bounds.left, y: bounds.bottom, width: bounds.width, overlap: true }, doc);
	}

	// 操作要读到最新提交的完整记录和回调，不能绑定到上一次显示相同标题的会话快照。
	const events = { conversations, onRename, onArchive, onDelete, onSelect, showMenu };
	const actions = useRef(events);
	useLayoutEffect(() => { actions.current = events; });
	useLayoutEffect(() => () => {
		const current = menu.current;
		menu.current = null;
		current?.hide();
	}, []);
	return <ul className="scribe-conversation-list">
		{conversations.map((conversation, index) => <ConversationRow key={conversation.id} actions={actions} index={index} onEditing={onEditing}
			conversation={conversation} time={chatTime(conversation.updatedAt)}
			selected={conversation.id === conversationId} disabled={disabled} text={text} />)}
	</ul>;
}

interface RowProps {
	onEditing?: EditableConversationProps['onEditing'];
	conversation: ConversationSummary;
	index: number;
	time: string;
	text: UiText;
	selected: boolean;
	disabled: boolean;
	actions: RefObject<Pick<ConversationListProps, 'conversations' | 'onSelect' | 'onRename' | 'onArchive' | 'onDelete'> & {
		showMenu: (conversation: ConversationSummary, anchor: HTMLElement, point?: { x: number; y: number }) => void;
	}>;
}

const ConversationRow = memo(function ConversationRow({ actions, index, time, text, selected, disabled, conversation, onEditing }: RowProps) {
	function manage(action: 'onArchive' | 'onDelete', trigger: HTMLButtonElement) {
		const latest = actions.current;
		const row = latest.conversations[index];
		if (row?.id === conversation.id) latest[action](row, trigger);
	}

	return <ListItem>
		<EditableConversation conversation={conversation} disabled={disabled} onEditing={onEditing} onRename={(id, title, expected) => actions.current.onRename(id, title, expected)}
			onArchive={(_, trigger) => manage('onArchive', trigger)} onDelete={(_, trigger) => manage('onDelete', trigger)}>
			<Button variant="ghost" className="scribe-conversation-row" disabled={disabled}
				aria-current={selected || undefined} onClick={() => actions.current.onSelect(conversation.id, conversation)}
				onContextMenu={(event) => {
					event.preventDefault();
					actions.current.showMenu(conversation, event.currentTarget, { x: event.clientX, y: event.clientY });
				}}
				onKeyDown={(event) => {
					if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
					event.preventDefault();
					actions.current.showMenu(conversation, event.currentTarget);
				}}>
				<Icon name={conversation.kind === 'dialog' ? 'message-circle' : 'bot-message-square'} className="scribe-conversation-icon" />
				<span key={conversation.title} className="scribe-conversation-title"
					onPointerEnter={({ currentTarget }) => updateOverflowTitle(currentTarget, currentTarget, setTooltip)}>
					{conversation.title || text.chatUntitled}
				</span>
				<time>{time}</time>
			</Button>
		</EditableConversation>
	</ListItem>;
});

interface HistoryProps extends ConversationListProps {
	trigger: HistoryTrigger;
	sessions?: SessionController;
	localConversations?: ConversationSummary[];
	workspaceGroups?: WorkspaceGroups;
	noteConversations?: readonly string[];
	initiallyOpen?: boolean;
	failed?: boolean;
	onRefresh: (read: HistoryRead) => Promise<void>;
}

export interface WorkspaceGroups {
	items: readonly SavedWorkspaceGroup[];
	backupHistory?: BackupHistory;
	catalog?: (folders: string[]) => SavedWorkspaceGroup[];
	pagination?: {
		limits: ReadonlyMap<string, number>;
		more: readonly string[];
		change: (id: string, limit: number) => void;
	};
	rootName?: string;
	activePath: string;
	sessions?: SessionController;
	onNew: (path: string) => void;
}

function WorkspaceGroup({ group, name, expanded, onNew, groups, ...list }: ConversationListProps & {
	group: SavedWorkspaceGroup;
	name: string;
	expanded: boolean;
	onNew: (path: string) => void;
	groups: WorkspaceGroups;
}) {
	const [disclosed, setOpen] = useState(expanded);
	const pagination = groups.pagination;
	const limit = pagination?.limits.get(group.id);
	const open = pagination ? !!limit : disclosed;
	const [showAll, setShowAll] = useState(false);
	const [busy, setBusy] = useState(false);
	const menuTrigger = useRef<HTMLButtonElement>(null);
	const id = useId();
	const { sessions } = groups;
	const vault = group.id === groups.items[0]?.id;
	const newLabel = tr('workspace-new-conversation', { name });
	const actionsLabel = tr('workspace-actions', { name });
	const disabled = list.disabled || busy;
	const restoreFocus = () => {
		if (menuTrigger.current?.isConnected) menuTrigger.current.focus({ preventScroll: true });
	};
	const report = (cause: unknown) => new Notice(cause instanceof Error ? cause.message : String(cause));

	function edit() {
		if (!sessions?.editWorkspaceGroup) return;
		openWorkspaceEditor({ app: list.app, sessions, edit: group, restoreFocus,
			paths: groups.items.filter(item => item.id !== group.id).flatMap(workspaceGroupPaths) });
	}

	async function remove() {
		if (!sessions?.workspaceConversations || !sessions.deleteWorkspaceGroup || busy) return;
		setBusy(true);
		try {
			const targets = await sessions.workspaceConversations(group);
			const review = await reviewChatDeletion(list.app, targets, groups.backupHistory);
			if (!menuTrigger.current?.isConnected) { setBusy(false); return; }
			const title = tr('workspace-delete');
			const untitled = uiText().chatUntitled;
			confirmAction(list.app, {
				title, confirmText: title, cancelText: tr('cancel'),
				message: tr('workspace-delete-confirm', { name, count: targets.length }) + review.warning,
				secondary: review.secondary,
				items: { label: tr('workspace-delete-chat-list'), entries: targets.map((chat) => {
					const chatTitle = chat.title || untitled;
					return chat.archived ? tr('workspace-delete-archived-chat', { title: chatTitle }) : chatTitle;
				}) },
				onConfirm: async () => { if (await review.current()) await sessions.deleteWorkspaceGroup!(group, targets).catch(report); },
				onClose: () => { setBusy(false); menuTrigger.current?.ownerDocument.defaultView?.requestAnimationFrame(restoreFocus); },
			});
		} catch (cause) { setBusy(false); report(cause); }
	}

	function pin() {
		setBusy(true);
		void sessions?.pinWorkspaceGroup?.(group).catch(report).finally(() => setBusy(false));
	}
	// 会话更新时，保持正在改名的编辑器直到用户提交或取消。
	const visible = pagination || !open || showAll ? list.conversations : list.conversations.slice(0, 5);
	if (!pagination && open && !showAll && list.editingIds?.size) {
		for (let i = 5; i < list.conversations.length; i++) {
			const row = list.conversations[i]!;
			if (list.editingIds.has(row.id)) visible.push(row);
		}
	}
	const newButton = <IconButton icon="message-square-plus" variant="ghost" size="sm" className="scribe-workspace-new-chat"
		disabled={disabled} aria-label={newLabel} title={newLabel}
		onClick={group.folders.length === 1 ? () => onNew(group.folders[0]!) : undefined} />;
	return <section className="scribe-workspace-group">
		<div className="scribe-workspace-group-heading">
			<Button variant="ghost" size="sm" className="scribe-workspace-group-toggle"
				aria-expanded={open} aria-controls={id} aria-labelledby={id + '-name'} onClick={event => updateDisclosure(event.currentTarget, () => {
					if (pagination) pagination.change(group.id, open ? 0 : 5);
					else setOpen(!open);
				})}
				ref={element => {
					if (element) setWorkspacePathTooltip(element, name, group.folders);
				}}>
				<Icon name={open ? 'folder-open' : 'folder'} size="sm" /><bdi id={id + '-name'}>{name}</bdi>
			</Button>
			{sessions?.pinWorkspaceGroup && <PopupMenu align="end" sideOffset={4} finalFocus={false}
				className="scribe-workspace-actions-menu"
				trigger={<IconButton ref={menuTrigger} icon="ellipsis" variant="ghost" size="sm" className="scribe-workspace-actions"
					disabled={disabled} aria-label={actionsLabel} title={actionsLabel} />}
				onOpenChange={(next, detail) => { if (!next && detail.reason === 'escape-key') restoreFocus(); }}>
				<MenuItem disabled={vault || !sessions.editWorkspaceGroup} onClick={edit}><Icon name="folder-cog" size="sm" />{tr('workspace-edit')}</MenuItem>
				<MenuItem onClick={pin}><Icon name={group.pinned ? 'pin-off' : 'pin'} size="sm" />{tr(group.pinned ? 'workspace-unpin' : 'workspace-pin')}</MenuItem>
				<MenuItem disabled={vault || !sessions.deleteWorkspaceGroup} onClick={() => void remove()}><Icon name="trash-2" size="sm" />{tr('workspace-delete')}</MenuItem>
			</PopupMenu>}
			{group.folders.length > 1 ? <PopupMenu align="end" sideOffset={4} trigger={newButton}>
				{group.folders.map(path => <MenuItem key={path} onClick={() => onNew(path)} title={path}>
					<Icon name="folder" size="sm" />{workspaceItem(path).name}
				</MenuItem>)}
			</PopupMenu> : newButton}
		</div>
		<div className="scribe-workspace-group-chats" id={id} hidden={!open}>
			{open && list.conversations.length > 0 && <>
				<ConversationList {...list} relativeTimes conversations={visible} />
				{(pagination ? pagination.more.includes(group.id) : !showAll && list.conversations.length > visible.length)
					&& <Button variant="ghost" size="sm" className="scribe-workspace-more"
					onClick={() => pagination ? pagination.change(group.id, (limit ?? 5) + 32) : setShowAll(true)}>{tr('workspace-show-more')}</Button>}
			</>}
		</div>
	</section>;
}

export function WorkspaceConversationList({ groups, ...list }: ConversationListProps & { groups: WorkspaceGroups }) {
	const root = groups.items[0]?.id;
	const { byPath, rowsByGroup } = useMemo(() => {
		const byPath = new Map(groups.items.flatMap(group => workspaceGroupPaths(group).map(path => [path, group.id] as const)));
		const rowsByGroup = new Map<string, ConversationSummary[]>();
		for (const row of list.conversations) {
			const id = row.workspacePath ? byPath.get(row.workspacePath) : root;
			if (!id) continue;
			const rows = rowsByGroup.get(id);
			if (rows) rows.push(row);
			else rowsByGroup.set(id, [row]);
		}
		return { byPath, rowsByGroup };
	}, [groups.items, root, list.conversations]);
	const activeGroup = byPath.get(groups.activePath);
	const pinned = groups.items.filter(group => group.pinned);
	const pinnedLabel = useId();
	const renderGroup = (group: SavedWorkspaceGroup) => <WorkspaceGroup key={group.id} {...list} group={group} groups={groups}
		name={(group.id === root ? groups.rootName : undefined) ?? workspaceItem(group.folders[0]!).name}
		conversations={rowsByGroup.get(group.id) ?? []} expanded={group.id === activeGroup} onNew={groups.onNew} />;
	return <div className="scribe-workspace-groups" key={activeGroup}>
		{pinned.length > 0 && <section className="scribe-workspace-pinned" aria-labelledby={pinnedLabel}>
			<h3 className="scribe-history-group" id={pinnedLabel}>{tr('workspace-pinned')}</h3>
			{pinned.map(renderGroup)}
		</section>}
		{groups.items.filter(group => !group.pinned).map(renderGroup)}
	</div>;
}

export default function ChatNavigation({ app, trigger, conversations, conversationId, disabled,
	onSelect, onRename, onArchive, onDelete, onRefresh, noteConversations, initiallyOpen, failed, workspaceGroups, sessions, localConversations }: HistoryProps) {
	const text = uiText();
	const panelId = useId();
	const [panel, setPanel] = useState<HTMLDivElement | null>(null);
	const { button } = trigger;
	const anchor = button.closest<HTMLElement>('.view-header');
	const content = useOverlayHost()?.root;
	const [page, setPage] = useState<'history' | 'archived' | null>(initiallyOpen ? 'history' : null);
	const open = page !== null;
	const showArchived = page === 'archived';
	const [phase, setPhase] = useState<'loading' | 'ready' | 'error'>('loading');
	const [result, setResult] = useState<HistoryPage>();
	const continuation = useRef<HistoryPage>(undefined);
	const [limits, setLimits] = useState<ReadonlyMap<string, number>>();
	const [revision, setRevision] = useState(0);
	const paged = !!sessions?.historyPage;
	// 旧接口一次返回两个分区。切换归档页时只改变显示过滤，保留这次打开期间的读取。
	const requestPage = paged ? page : open;
	const activePath = workspaceGroups?.activePath;
	const groupRevision = paged && workspaceGroups ? sessions?.activity.groupRevision?.() : undefined;
	const noteKey = open && noteConversations?.join(',');
	const localKey = open && localConversations && JSON.stringify(localConversations.map(({ id, title, workspacePath }) => [id, title, workspacePath]));
	const [retry, setRetry] = useState(0);
	const [editingIds, setEditingIds] = useState<ReadonlySet<string>>(() => new Set());
	const onEditing = useCallback((id: string, editing: boolean) => {
		setEditingIds(previous => {
			if (previous.has(id) === editing) return previous;
			const next = new Set(previous);
			if (editing) next.add(id);
			else next.delete(id);
			return next;
		});
	}, []);
	const changeLimit = (id: string, limit: number) => {
		continuation.current = phase === 'ready' ? result : undefined;
		setLimits(previous => {
			const next = new Map(previous);
			if (limit) next.set(id, limit);
			else next.delete(id);
			return next;
		});
	};
	const initialLimits = useEffectEvent(() => {
		if (!workspaceGroups) return new Map([['', 16]]);
		const group = workspaceGroups.items.find(item => workspaceGroupPaths(item).includes(workspaceGroups.activePath));
		return new Map([[group?.id ?? workspaceGroups.activePath, 5]]);
	});
	const refresh = useEffectEvent(async (signal: AbortSignal, requested: ReadonlyMap<string, number>) => {
		const read = { signal, archived: showArchived };
		if (!sessions?.historyPage) return onRefresh(read);
		const scopes: HistoryScope[] = [];
		for (const [id, limit] of requested) {
			if (!workspaceGroups) scopes.push({ limit });
			else {
				const group = workspaceGroups.items.find(item => item.id === id);
				scopes.push({ group: id, limit, paths: group ? workspaceGroupPaths(group) : [id],
					includeVault: id === workspaceGroups.items[0]?.id });
			}
		}
		const previous = continuation.current;
		continuation.current = undefined;
		const value = await sessions.historyPage({ ...read, scopes, omitFolders: !workspaceGroups, linked: noteConversations, local: localConversations,
			previous, editing: editingIds });
		if (!read.signal.aborted) setResult(value);
	});

	useLayoutEffect(() => {
		trigger.registerToggle(() => setPage((previous) => previous ? null : 'history'));
		return () => trigger.registerToggle();
	}, [trigger]);

	useLayoutEffect(() => {
		if (!page || !panel) return;
		panel.scrollTop = 0;
		panel.focus({ preventScroll: true });
	}, [page, panel]);

	useLayoutEffect(() => {
		if (!open || !panel) return;
		button.setAttribute('aria-expanded', 'true');
		button.setAttribute('aria-controls', panelId);
		return () => {
			button.setAttribute('aria-expanded', 'false');
			button.removeAttribute('aria-controls');
		};
	}, [button, open, panel, panelId]);

	// 首次展开只接受完整排定的一页。关闭、切换和分组变更都不能沿用先前的行。
	useLayoutEffect(() => {
		continuation.current = undefined;
		setResult(undefined);
		setPhase('loading');
		setLimits(requestPage ? initialLimits() : undefined);
		if (!requestPage) return;
		return paged ? sessions?.activity.subscribeIndex(() => {
			continuation.current = undefined;
			setRevision(value => value + 1);
		}) : undefined;
	}, [requestPage, retry, conversationId, activePath, groupRevision, paged, sessions]);

	useLayoutEffect(() => {
		if (!open || !limits) return;
		const controller = new AbortController();
		const { signal } = controller;
		setPhase('loading');
		void refresh(signal, limits).then(() => {
			if (!signal.aborted) setPhase('ready');
		}, () => {
			if (!signal.aborted) { setResult(undefined); setPhase('error'); }
		});
		return () => controller.abort();
	}, [open, limits, revision, noteKey, localKey]);

	const rows = paged ? result?.rows : phase === 'ready' ? conversations : undefined;
	const catalog = workspaceGroups?.catalog;
	const folders = result?.folders;
	const items = useMemo(() => folders && catalog?.(folders), [folders, catalog]);
	const panelGroups = workspaceGroups && result && limits ? {
		...workspaceGroups, items: items ?? workspaceGroups.items,
		pagination: { limits, more: result.more, change: changeLimit },
	} : workspaceGroups;
	const entries = useMemo(() => open && rows ? rows.filter(row => Boolean(row.archived) === showArchived) : [], [open, rows, showArchived]);
	const groups = useMemo(() => {
		if (!noteConversations || !entries.length) return [{ label: '', rows: entries }];
		const noteIds = new Set(noteConversations);
		const linked: ConversationSummary[] = [], other: ConversationSummary[] = [];
		for (const row of entries) (noteIds.has(row.id) ? linked : other).push(row);
		return [{ label: tr('this-note-chats'), rows: linked }, { label: tr('other-chats'), rows: other }];
	}, [entries, noteConversations, text]);

	function passEscape(event: KeyboardEvent) {
		const win = panel?.ownerDocument.defaultView;
		return !win || !(event.target instanceof win.Element) || !panel?.contains(event.target)
			|| event.target.closest('.scribe-conversation-editor') !== null;
	}

	function close() {
		setPage(null);
		button.focus({ preventScroll: true });
	}

	const loadFailed = phase === 'error' || (!paged && phase === 'ready' && failed);
	const grouped = !loadFailed && rows && panelGroups?.items.length;
	return <Popover raised ref={setPanel} className={grouped ? 'scribe-history-panel is-grouped' : 'scribe-history-panel'}
		id={panelId} anchor={anchor} open={open}
		side="bottom" align="end" sideOffset={({ side }) => {
			if (side !== 'bottom' || !anchor) return 4;
			// The original gap starts at the padding edge of the host header.
			const border = anchor.ownerDocument.defaultView?.getComputedStyle(anchor).borderBottomWidth;
			return 4 - (Number.parseFloat(border ?? '') || 0);
		}} alignOffset={8} collisionPadding={{ left: 8, right: 8 }}
		aria-label={showArchived ? text.chatArchived : text.chatHistory} tabIndex={-1}
		initialFocus={false} finalFocus={false} passEscape={passEscape} onAnchorHidden={() => setPage(null)}
		onKeyDown={event => {
			if (event.key !== 'Tab' || event.defaultPrevented || isImeComposing(event.nativeEvent)) return;
			const controls = event.currentTarget.querySelectorAll<HTMLElement>('button:not(:disabled):not([tabindex="-1"]), input:not(:disabled):not([tabindex="-1"])');
			const edge = controls.item(event.shiftKey ? 0 : controls.length - 1);
			if (edge && event.target !== edge && !(event.shiftKey && event.target === event.currentTarget)) return;
			if (content?.ownerDocument === event.currentTarget.ownerDocument) {
				// Continue native tab traversal between the title bar and view content.
				const addTabIndex = !content.hasAttribute('tabindex');
				if (addTabIndex) content.tabIndex = -1;
				content.focus({ preventScroll: true });
				if (addTabIndex) content.removeAttribute('tabindex');
			}
		}} onOpenChange={(next, detail) => {
			if (next) return;
			if (detail.reason === 'escape-key' && (isImeComposing(detail.event) || passEscape(detail.event))) {
				detail.cancel();
				detail.allowPropagation();
				return;
			}
			if (detail.reason === 'focus-out' || (detail.reason === 'outside-press' && detail.event.composedPath().some((target) =>
				target === button || (target as Element).classList?.contains('modal-container')))) {
				detail.cancel();
				return;
			}
			if (detail.reason === 'escape-key' || detail.reason === 'imperative-action') close();
			else setPage(null);
		}}>
		{showArchived ? <header className="scribe-history-archive-header">
			<IconButton icon="arrow-left" variant="ghost" aria-label={text.back} title={text.back} onClick={() => setPage('history')} />
			<strong>{text.chatArchived}</strong>
		</header> : <Button variant="ghost" className="scribe-history-archive-entry" onClick={() => setPage('archived')}>
			<Icon name="archive" /><span>{text.chatArchived}</span><Icon name="chevron-right" />
		</Button>}
		{loadFailed ? <div role="alert">{text.chatHistoryError}
			<Button variant="ghost" onClick={() => setRetry(value => value + 1)}>{tr('automation-retry')}</Button>
		</div> : !rows ? null : panelGroups ? <WorkspaceConversationList key={page} editingIds={editingIds} onEditing={onEditing} groups={{ ...panelGroups, onNew: path => {
			close();
			panelGroups.onNew(path);
		} }} app={app} conversations={entries} conversationId={conversationId} disabled={disabled}
			onRename={onRename} onArchive={onArchive} onDelete={onDelete} onSelect={(id, row) => { close(); onSelect(id, row); }} />
		: !entries.length ? <p className="scribe-chat-loading" role="status">
			{showArchived ? text.chatNoArchivedConversations : text.chatNoSavedConversations}
		</p> : groups.filter(({ rows }) => rows.length).map(({ label, rows }) => <div key={label}>
			{label && <h3 className="scribe-history-group">{label}</h3>}
			<ConversationList app={app} conversations={rows} onEditing={onEditing} conversationId={conversationId} disabled={disabled}
				onRename={onRename} onArchive={onArchive} onDelete={onDelete} onSelect={(id, row) => {
					close();
					onSelect(id, row);
				}} />
		</div>)}
		{!panelGroups && result?.more.includes('') && <Button variant="ghost" size="sm" disabled={phase === 'loading'}
			onClick={() => changeLimit('', (limits?.get('') ?? 16) + 32)}>{tr('workspace-show-more')}</Button>}
		{phase === 'loading' && <p className="scribe-chat-loading" role="status">{text.chatLoadingHistory}</p>}
	</Popover>;
}

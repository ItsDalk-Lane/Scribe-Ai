import { updateDisclosure } from '../../ui/Disclosure';
import { lstat, realpath } from 'node:fs/promises';
import { relative } from 'node:path';
import { useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState } from 'react';
import { Menu, Notice, type App, type FileSystemAdapter } from 'obsidian';
import { conversationDirectory, scribeDataPaths } from '../../orchestration/storage/paths';
import { workspaceGroupPaths, type WorkspaceGroup as SavedWorkspaceGroup } from '../../orchestration/workspace';
import type { ConversationSummary, SessionController } from '../../types';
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
import { uiText } from '../uiText';
import { uiLanguage } from '../uiLanguage';
import { confirmAction } from '../ConfirmModal';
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
	onSelect: (id: string) => void;
	relativeTimes?: boolean;
}

function chatTime(updatedAt: number, now: number, relative: Intl.RelativeTimeFormat | undefined): string {
	if (relative) {
		const minutes = Math.max(0, Math.floor((now - updatedAt) / 60_000));
		if (minutes < 60) return relative.format(-minutes, 'minute');
		const hours = Math.floor(minutes / 60);
		if (hours < 24) return relative.format(-hours, 'hour');
		if (hours < 168) return relative.format(-Math.floor(hours / 24), 'day');
	}
	return new Date(updatedAt).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' });
}

export function ConversationList({ app, conversations, conversationId, disabled, onSelect, onRename, onArchive, onDelete, relativeTimes }: ConversationListProps) {
	const text = uiText();
	const relativeTime = relativeTimes ? new Intl.RelativeTimeFormat(uiLanguage(), { style: 'short', numeric: 'auto' }) : undefined;
	const now = Date.now();
	const menu = useRef<Menu | null>(null);
	const vaultRoot = () => (app.vault.adapter as FileSystemAdapter).getBasePath();
	const folderFor = (id: string, root: string) => conversationDirectory(scribeDataPaths(root).conversations, id);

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

	return <ul className="scribe-conversation-list">
		{conversations.map((conversation) => <ListItem key={conversation.id}>
			<EditableConversation conversation={conversation} disabled={disabled} onRename={onRename} onArchive={onArchive} onDelete={onDelete}>
				<Button variant="ghost" className="scribe-conversation-row" disabled={disabled}
					aria-current={conversation.id === conversationId || undefined} onClick={() => onSelect(conversation.id)}
					onContextMenu={(event) => {
						event.preventDefault();
						showMenu(conversation, event.currentTarget, { x: event.clientX, y: event.clientY });
					}}
					onKeyDown={(event) => {
						if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
						event.preventDefault();
						showMenu(conversation, event.currentTarget);
					}}>
					<Icon name={conversation.kind === 'dialog' ? 'message-circle' : 'bot-message-square'} className="scribe-conversation-icon" />
					<span key={conversation.title} className="scribe-conversation-title"
						onPointerEnter={({ currentTarget }) => updateOverflowTitle(currentTarget, currentTarget, setTooltip)}>
						{conversation.title || text.chatUntitled}
					</span>
					<time>{chatTime(conversation.updatedAt, now, relativeTime)}</time>
				</Button>
			</EditableConversation>
		</ListItem>)}
	</ul>;
}

interface HistoryProps extends ConversationListProps {
	trigger: HistoryTrigger;
	workspaceGroups?: WorkspaceGroups;
	noteConversations?: readonly string[];
	initiallyOpen?: boolean;
	onRefresh: () => Promise<void>;
}

export interface WorkspaceGroups {
	items: readonly SavedWorkspaceGroup[];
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
	const [open, setOpen] = useState(expanded);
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
			if (!menuTrigger.current?.isConnected) { setBusy(false); return; }
			const title = tr('workspace-delete');
			const untitled = uiText().chatUntitled;
			confirmAction(list.app, {
				title, confirmText: title, cancelText: tr('cancel'),
				message: tr('workspace-delete-confirm', { name, count: targets.length }),
				items: { label: tr('workspace-delete-chat-list'), entries: targets.map((chat) => {
					const chatTitle = chat.title || untitled;
					return chat.archived ? tr('workspace-delete-archived-chat', { title: chatTitle }) : chatTitle;
				}) },
				onConfirm: async () => { await sessions.deleteWorkspaceGroup!(group, targets).catch(report); },
				onClose: () => { setBusy(false); menuTrigger.current?.ownerDocument.defaultView?.requestAnimationFrame(restoreFocus); },
			});
		} catch (cause) { setBusy(false); report(cause); }
	}

	function pin() {
		setBusy(true);
		void sessions?.pinWorkspaceGroup?.(group).catch(report).finally(() => setBusy(false));
	}
	const newButton = <IconButton icon="message-square-plus" variant="ghost" size="sm" className="scribe-workspace-new-chat"
		disabled={disabled} aria-label={newLabel} title={newLabel}
		onClick={group.folders.length === 1 ? () => onNew(group.folders[0]!) : undefined} />;
	return <section className="scribe-workspace-group">
		<div className="scribe-workspace-group-heading">
			<Button variant="ghost" size="sm" className="scribe-workspace-group-toggle"
				aria-expanded={open} aria-controls={id} aria-labelledby={id + '-name'} onClick={event => updateDisclosure(event.currentTarget, () => setOpen(!open))}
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
				<ConversationList {...list} relativeTimes conversations={showAll ? list.conversations : list.conversations.slice(0, 5)} />
				{!showAll && list.conversations.length > 5 && <Button variant="ghost" size="sm" className="scribe-workspace-more"
					onClick={() => setShowAll(true)}>{tr('workspace-show-more')}</Button>}
			</>}
		</div>
	</section>;
}

export function WorkspaceConversationList({ groups, ...list }: ConversationListProps & { groups: WorkspaceGroups }) {
	const byPath = new Map(groups.items.flatMap(group => workspaceGroupPaths(group).map(path => [path, group.id] as const)));
	const root = groups.items[0]?.id;
	const rowsByGroup = new Map<string, ConversationSummary[]>();
	for (const row of list.conversations) {
		const id = row.workspacePath ? byPath.get(row.workspacePath) : root;
		if (!id) continue;
		const rows = rowsByGroup.get(id);
		if (rows) rows.push(row);
		else rowsByGroup.set(id, [row]);
	}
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
	onSelect, onRename, onArchive, onDelete, onRefresh, noteConversations, initiallyOpen, workspaceGroups }: HistoryProps) {
	const text = uiText();
	const panelId = useId();
	const [panel, setPanel] = useState<HTMLDivElement | null>(null);
	const { button } = trigger;
	const anchor = button.closest<HTMLElement>('.view-header');
	const content = useOverlayHost()?.root;
	const [page, setPage] = useState<'history' | 'archived' | null>(initiallyOpen ? 'history' : null);
	const open = page !== null;
	const showArchived = page === 'archived';
	const [refreshing, setRefreshing] = useState(false);
	const refresh = useEffectEvent(onRefresh);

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

	useEffect(() => {
		if (!open) return;
		let current = true;
		setRefreshing(true);
		void refresh().finally(() => {
			if (current) setRefreshing(false);
		});
		return () => { current = false; };
	}, [open]);

	const entries = open ? conversations.filter(({ archived }) => Boolean(archived) === showArchived) : [];

	const noteIds = new Set(noteConversations);
	const groups = noteConversations ? [
		{ label: tr('this-note-chats'), rows: entries.filter(({ id }) => noteIds.has(id)) },
		{ label: tr('other-chats'), rows: entries.filter(({ id }) => !noteIds.has(id)) },
	] : [{ label: '', rows: entries }];

	function passEscape(event: KeyboardEvent) {
		const win = panel?.ownerDocument.defaultView;
		return !win || !(event.target instanceof win.Element) || !panel?.contains(event.target)
			|| event.target.closest('.scribe-conversation-editor') !== null;
	}

	function close() {
		setPage(null);
		button.focus({ preventScroll: true });
	}

	return <Popover raised ref={setPanel} className="scribe-history-panel" id={panelId} anchor={anchor} open={open}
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
		{workspaceGroups ? <WorkspaceConversationList key={page} groups={{ ...workspaceGroups, onNew: path => {
			close();
			workspaceGroups.onNew(path);
		} }} app={app} conversations={entries} conversationId={conversationId} disabled={disabled}
			onRename={onRename} onArchive={onArchive} onDelete={onDelete} onSelect={id => { close(); onSelect(id); }} />
		: refreshing || !entries.length ? <p className="scribe-chat-loading" role="status">
			{refreshing ? text.chatLoadingHistory : showArchived ? text.chatNoArchivedConversations : text.chatNoSavedConversations}
		</p> : groups.filter(({ rows }) => rows.length).map(({ label, rows }) => <div key={label}>
			{label && <h3 className="scribe-history-group">{label}</h3>}
			<ConversationList app={app} conversations={rows} conversationId={conversationId} disabled={disabled}
				onRename={onRename} onArchive={onArchive} onDelete={onDelete} onSelect={(id) => {
					close();
					onSelect(id);
				}} />
		</div>)}
	</Popover>;
}

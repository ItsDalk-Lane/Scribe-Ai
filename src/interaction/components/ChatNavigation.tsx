import { lstat, realpath } from 'node:fs/promises';
import { relative } from 'node:path';
import { useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState } from 'react';
import { Menu, Notice, type App, type FileSystemAdapter } from 'obsidian';
import { conversationDirectory, scribeDataPaths } from '../../orchestration/storage/paths';
import type { ConversationSummary } from '../../types';
import { Button } from '../../ui/Button';
import { Icon } from '../../ui/Icon';
import { IconButton } from '../../ui/IconButton';
import { ListItem } from '../../ui/ListItem';
import { Popover } from '../../ui/Popover';
import { useOverlayHost } from '../../ui/host/PortalProvider';
import { setTooltip } from '../../ui/host/tooltip';
import { isImeComposing } from '../composerKeyboard';
import { openSystemDirectory } from '../openSystemDirectory';
import { updateOverflowTitle } from '../overflowTitle';
import { uiText } from '../uiText';
import EditableConversation from './EditableConversation';
import type { EditableConversationProps } from './EditableConversation';

export interface HistoryTrigger {
	button: HTMLElement;
	registerToggle: (toggle?: () => void) => void;
}

interface ConversationListProps extends Omit<EditableConversationProps, 'conversation'> {
	app: App;
	conversations: ConversationSummary[];
	conversationId: string;
	onSelect: (id: string) => void;
}

export function ConversationList({ app, conversations, conversationId, disabled, onSelect, onRename, onArchive, onDelete }: ConversationListProps) {
	const text = uiText();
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
					<Icon name="message-circle" className="scribe-conversation-icon" />
					<span key={conversation.title} className="scribe-conversation-title"
						onPointerEnter={({ currentTarget }) => updateOverflowTitle(currentTarget, currentTarget, setTooltip)}>
						{conversation.title || text.chatUntitled}
					</span>
					<time>{new Date(conversation.updatedAt).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' })}</time>
				</Button>
			</EditableConversation>
		</ListItem>)}
	</ul>;
}

interface HistoryProps extends ConversationListProps {
	trigger: HistoryTrigger;
	onRefresh: () => Promise<void>;
}

export default function ChatNavigation({ app, trigger, conversations, conversationId, disabled,
	onSelect, onRename, onArchive, onDelete, onRefresh }: HistoryProps) {
	const text = uiText();
	const panelId = useId();
	const [panel, setPanel] = useState<HTMLDivElement | null>(null);
	const { button } = trigger;
	const anchor = button.closest<HTMLElement>('.view-header');
	const content = useOverlayHost()?.root;
	const [page, setPage] = useState<'history' | 'archived' | null>(null);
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
		{refreshing || !entries.length ? <p className="scribe-chat-loading" role="status">
			{refreshing ? text.chatLoadingHistory : showArchived ? text.chatNoArchivedConversations : text.chatNoSavedConversations}
		</p> : <ConversationList app={app} conversations={entries} conversationId={conversationId} disabled={disabled}
			onRename={onRename} onArchive={onArchive} onDelete={onDelete} onSelect={(id) => {
				close();
				onSelect(id);
			}} />}
	</Popover>;
}

import { tr } from './locales/translate';
import { randomUUID } from 'node:crypto';
import { Notice } from 'obsidian';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import type ScribeAiPlugin from '../main';
import { MissingConversationError } from '../types';
import type { ConversationSnapshot, ConversationSummary, ExecutionMode, NoteRef } from '../types';
import { TabPanel, Tabs } from '../ui/Tabs';
import App from './App';
import { replaceActiveTabPane } from './chatTabWorkspace';
import type { HistoryTrigger } from './components/ChatNavigation';
import ChatTabBar from './components/ChatTabBar';
import { uiText } from './uiText';
import type { SkillDraft } from './components/skillMentionText';

export interface ChatInitialDraft extends SkillDraft {
	refs?: NoteRef[];
}

export type ChatReferenceAddResult = 'focused' | 'deferred' | 'busy';

export interface ChatTabActivity {
	status?: 'running' | 'attention' | 'error';
	title?: string;
	hasDraft: boolean;
}

interface Pane extends ChatTabActivity {
	conversation: ConversationSnapshot;
	executionMode: ExecutionMode;
	open: boolean;
	unread?: boolean;
	customTitle?: string;
	initialError?: string;
	initialDraft?: ChatInitialDraft;
	openedAt: number;
}

interface Workspace {
	activeId: string;
	panes: Pane[];
}

function newPane(executionMode: ExecutionMode, conversation: ConversationSnapshot = { id: randomUUID(), runs: [] }): Pane {
	return { conversation, executionMode, open: true, hasDraft: false, openedAt: Date.now() };
}

export type ChatTabRequest = (SkillDraft & { automationDraft?: (id: string) => void })
	| { conversationId: string } | { dialog: true } | { refs: NoteRef[]; blank?: boolean };
export type OpenChatTab = (request?: ChatTabRequest) => void | Promise<void>;

export default function ChatTabs({ plugin, registerTabOpener, historyTrigger }: {
	plugin: ScribeAiPlugin;
	registerTabOpener: (open?: OpenChatTab) => void;
	historyTrigger: HistoryTrigger;
}) {
	const text = uiText();
	const { localState } = plugin.services;
	const { conversations, sessions } = plugin.services.orchestration;
	const [workspace, setWorkspace] = useState<Workspace>();
	const [index, setIndex] = useState<ConversationSummary[]>([]);
	const mounted = useRef(false);
	const latestWorkspace = useRef<Workspace>(undefined);
	const unopenedPane = useRef<string>(undefined);
	const selection = useRef(0);
	const refreshVersion = useRef(0);
	const pendingTitles = useRef(new Map<string, string>());
	const referenceAdders = useRef(new Map<string, (refs: readonly NoteRef[]) => ChatReferenceAddResult>());
	const registerReferenceAdder = useCallback((id: string, add?: (refs: readonly NoteRef[]) => ChatReferenceAddResult) => {
		if (add) referenceAdders.current.set(id, add);
		else referenceAdders.current.delete(id);
	}, []);


	useEffect(() => {
		mounted.current = true;
		let closed = false;
		void Promise.allSettled([sessions.listConversations(), sessions.openConversation()]).then(([history, last]) => {
			if (closed) return;
			if (history.status === 'fulfilled') setIndex(history.value);
			const recent = last.status === 'fulfilled' ? last.value ?? undefined : undefined;
			const conversation = history.status === 'fulfilled' && history.value.some(({ id, archived }) => id === recent?.id && archived)
				? undefined : recent;
			const savedId = conversation && (conversation.runs.length || conversation.queue?.length || conversation.hasGoal || conversation.emptySaved) ? conversation.id : undefined;
			const pane = newPane(localState.loadExecutionMode(savedId), conversation);
			if (history.status === 'rejected' || last.status === 'rejected') pane.initialError = text.chatHistoryError;
			if (!conversation) unopenedPane.current = pane.conversation.id;
			setWorkspace({ activeId: pane.conversation.id, panes: [pane] });
		});
		return () => { closed = true; mounted.current = false; };
	}, [localState, sessions, text.chatHistoryError]);

	const activeId = workspace?.activeId;
	useLayoutEffect(() => { latestWorkspace.current = workspace; }, [workspace]);
	const active = workspace?.panes.find(({ conversation }) => conversation.id === activeId);
	const activeMode = active?.executionMode;
	useLayoutEffect(() => {
		if (!activeMode) return;
		registerTabOpener((draft) => {
			if (draft && 'conversationId' in draft) return openHistory(draft.conversationId);
			if (draft && 'dialog' in draft) {
				const pane = newPane(activeMode, { id: randomUUID(), kind: 'dialog', runs: [] });
				unopenedPane.current = pane.conversation.id;
				show(pane);
				return;
			}
			if (draft && 'refs' in draft) {
				if (draft.blank) {
					const pane = newPane(activeMode);
					pane.initialDraft = { instruction: '', refs: draft.refs };
					pane.hasDraft = true;
					unopenedPane.current = pane.conversation.id;
					selection.current++;
					setWorkspace((current) => current && replaceActiveTabPane(current, pane, pendingTitles.current));
					return undefined;
				}
				const currentActiveId = latestWorkspace.current?.activeId;
				const result = currentActiveId ? referenceAdders.current.get(currentActiveId)?.(draft.refs) : undefined;
				if (result === 'deferred') {
					new Notice(tr('added-to-the-current-chat-draft-it-will-appear'));
				} else if (!result || result === 'busy') {
					new Notice(tr('cannot-add-references-to-this-chat-right-now'));
				}
				return undefined;
			}
			const pane = newPane(draft?.automationDraft ? 'ask' : activeMode);
			if (draft) {
				const { automationDraft, ...content } = draft;
				automationDraft?.(pane.conversation.id);
				pane.initialDraft = content;
				pane.hasDraft = true;
				unopenedPane.current = pane.conversation.id;
			}
			selection.current++;
			setWorkspace((current) => current && { activeId: pane.conversation.id, panes: [...current.panes, pane] });
			return undefined;
		});
		return () => registerTabOpener();
	}, [activeMode, registerTabOpener]);
	const hasSavedConversation = Boolean(active && (active.title || active.conversation.runs.length || active.conversation.queue?.length || active.conversation.hasGoal || active.conversation.emptySaved));
	useLayoutEffect(() => {
		if (!activeId || !activeMode || active?.conversation.kind === 'dialog') return;
		void localState.saveExecutionMode(activeMode, hasSavedConversation ? activeId : undefined).catch(() => new Notice(text.saveFailed));
	}, [activeId, activeMode, active?.conversation.kind, localState, hasSavedConversation, text.saveFailed]);
	const remember = activeId !== unopenedPane.current || Boolean(active?.status || active?.title);
	useEffect(() => {
		if (activeId && remember) void conversations.setLastOpened(activeId).catch(() => {
			if (mounted.current) new Notice(text.saveFailed);
		});
	}, [activeId, conversations, remember, text.saveFailed]);

	const refresh = useCallback(async () => {
		const version = ++refreshVersion.current;
		const rows = await sessions.listConversations();
		for (const row of rows) {
			const title = pendingTitles.current.get(row.id);
			if (!title) continue;
			await sessions.renameConversation(row.id, title);
			if (pendingTitles.current.get(row.id) === title) pendingTitles.current.delete(row.id);
			row.title = title;
		}
		if (mounted.current && version === refreshVersion.current) setIndex(rows);
	}, [sessions]);

	function show(pane: Pane, activate = true) {
		const id = pane.conversation.id;
		if (activate) selection.current++;
		setWorkspace((current) => {
			if (!current) return current;
			const exists = current.panes.some(({ conversation }) => conversation.id === id);
			return {
				activeId: activate ? id : current.activeId,
				panes: exists ? current.panes.map((tab) => tab.conversation.id === id
					? { ...tab, open: true, unread: activate ? false : tab.unread } : tab)
					: [...current.panes, pane],
			};
		});
	}

	function titledPane(title?: string) {
		const pane = newPane(activeMode ?? localState.loadExecutionMode(), { id: randomUUID(), kind: active?.conversation.kind, runs: [] });
		if (title) {
			pane.customTitle = title;
			pendingTitles.current.set(pane.conversation.id, title);
		}
		unopenedPane.current = pane.conversation.id;
		return pane;
	}

	function newConversationInActiveTab(title?: string) {
		selection.current++;
		const pane = titledPane(title);
		setWorkspace((current) => current && replaceActiveTabPane(current, pane, pendingTitles.current));
	}

	async function openWorkspaceChat(path: string, isVault: boolean) {
		const pane = newPane(activeMode ?? localState.loadExecutionMode());
		const version = ++selection.current;
		try {
			if (!isVault) {
				const result = await sessions.previewWorkspace?.(path);
				if (!result || !sessions.changeWorkspace || !mounted.current || version !== selection.current) return;
				if (result.workspace.path !== path || result.workspace.mode !== 'directory') throw new Error(tr('workspace-new-chat-unavailable'));
				await sessions.changeWorkspace(pane.conversation.id, result.workspace);
				pane.conversation.workspaceStatus = { workspace: result.workspace, locked: false };
			}
			if (mounted.current) show(pane, version === selection.current);
		} catch (cause) {
			if (mounted.current) new Notice(cause instanceof Error ? cause.message : text.chatHistoryError);
		}
	}

	async function openHistory(id: string) {
		const existing = latestWorkspace.current?.panes.find(({ conversation }) => conversation.id === id);
		if (existing) {
			show(existing);
			return;
		}
		const version = ++selection.current;
		const snapshot = await conversations.load(id);
		if (!mounted.current || version !== selection.current) return;
		if (!snapshot.runs.length && !snapshot.queue?.length && !snapshot.hasGoal && !snapshot.emptySaved) {
			setIndex((previous) => previous.filter((row) => row.id !== id));
			throw new MissingConversationError(text.chatHistoryError);
		}
		show(newPane(localState.loadExecutionMode(id), snapshot));
	}

	const close = useCallback((id: string, remove = false) => {
		if (!latestWorkspace.current?.panes.some(pane => pane.conversation.id === id)) return;
		selection.current++;
		const fallback = newPane(activeMode ?? localState.loadExecutionMode());
		setWorkspace((current) => {
			if (!current) return current;
			const open = current.panes.filter((pane) => pane.open);
			const index = open.findIndex(({ conversation }) => conversation.id === id);
			const next = open[index + 1] ?? open[index - 1];
			let panes = current.panes.flatMap((pane) => pane.conversation.id !== id ? [pane]
				: remove || (!pane.hasDraft && !pane.status && !pane.title && !pane.customTitle && !pane.conversation.runs.length
					&& !pane.conversation.queue?.length && !pane.conversation.hasGoal && !pane.conversation.emptySaved) ? [] : [{ ...pane, open: false }]);
			let selected = current.activeId;
			if (selected === id) {
				selected = (next ?? fallback).conversation.id;
				panes = next ? panes.map((pane) => pane.conversation.id === selected ? { ...pane, unread: false } : pane)
					: [...panes, fallback];
			}
			const idle = panes.filter((pane) => !pane.open && !pane.status && !pane.unread && !pane.hasDraft
				&& !pendingTitles.current.has(pane.conversation.id));
			if (idle.length > 3) {
				const evicted = new Set(idle.slice(0, -3));
				panes = panes.filter((pane) => !evicted.has(pane));
			}
			return { activeId: selected, panes };
		});
	}, [activeMode, localState]);

	const updateActivity = useCallback((id: string, activity: ChatTabActivity) => {
		setWorkspace((current) => {
			if (!current) return current;
			const pane = current.panes.find(({ conversation }) => conversation.id === id);
			if (!pane || (pane.status === activity.status && pane.title === activity.title && pane.hasDraft === activity.hasDraft)) return current;
			const needsAttention = current.activeId !== id && pane.status !== activity.status && (
				activity.status === 'attention' || activity.status === 'error' || (Boolean(pane.status) && !activity.status)
			);
			return { ...current, panes: current.panes.map((tab) => tab === pane ? {
				...tab, ...activity, unread: needsAttention || pane.unread,
			} : tab) };
		});
	}, []);

	async function rename(id: string, title: string) {
		const name = title.trim();
		if (!name || name.length > 120) return false;
		try {
			const snapshot = await conversations.load(id);
			if (snapshot.runs.length || snapshot.queue?.length || snapshot.hasGoal || snapshot.emptySaved) {
				await sessions.renameConversation(id, name);
				pendingTitles.current.delete(id);
			} else if (workspace?.panes.some(({ conversation }) => conversation.id === id)) {
				pendingTitles.current.set(id, name);
			} else return false;
			refreshVersion.current++;
			setIndex((previous) => previous.map((row) => row.id === id ? { ...row, title: name } : row));
			setWorkspace((current) => current && { ...current, panes: current.panes.map((pane) =>
				pane.conversation.id === id ? { ...pane, customTitle: name } : pane) });
			return true;
		} catch {
			new Notice(text.chatRenameError);
			return false;
		}
	}

	const forgetConversation = useCallback((id: string) => {
		pendingTitles.current.delete(id);
		refreshVersion.current++;
		setIndex((previous) => previous.filter((row) => row.id !== id));
		close(id, true);
	}, [close]);
	useLayoutEffect(() => sessions.activity.subscribeDeletions(forgetConversation), [sessions, forgetConversation]);

	async function setArchived(id: string, archived: boolean) {
		await sessions.setConversationArchived(id, archived);
		await refresh();
		if (archived) close(id);
	}

	const activityVersion = useSyncExternalStore(sessions.activity.subscribe, sessions.activity.indexRevision, sessions.activity.indexRevision);
	useEffect(() => {
		if (activityVersion) void refresh().catch(() => {});
	}, [activityVersion, refresh]);

	if (!workspace) return <div className="scribe-chat-workspace"><p className="scribe-chat-loading" role="status">{text.chatLoadingHistory}</p></div>;

	const saved = new Map(index.map((row) => [row.id, row]));
	const all = index.concat(workspace.panes.flatMap((pane) => {
		const { id } = pane.conversation;
		if (saved.has(id) || (pane.open && !pane.status) || !(pane.hasDraft || pane.status || pane.title || pane.customTitle)) return [];
		return [{ id, kind: pane.conversation.kind, title: pane.customTitle ?? pane.title ?? text.chatUntitled, updatedAt: pane.openedAt,
			workspacePath: pane.conversation.workspaceStatus?.workspace.mode === 'directory' ? pane.conversation.workspaceStatus.workspace.path : undefined }];
	}));
	const tabs = workspace.panes.filter((pane) => pane.open).map((pane) => ({
		id: pane.conversation.id,
		title: pane.customTitle ?? saved.get(pane.conversation.id)?.title ?? pane.title ?? text.chatUntitled,
		status: pane.status,
	}));

	return <Tabs value={workspace.activeId} className="scribe-chat-workspace">
		<ChatTabBar tabs={tabs} activeId={workspace.activeId}
			onActivate={(id) => { const pane = workspace.panes.find(({ conversation }) => conversation.id === id); if (pane) show(pane); }}
			onClose={close} onRename={rename} />
		{workspace.panes.map(({ conversation, initialError, executionMode, initialDraft, open }) => {
			const selected = conversation.id === workspace.activeId;
			return <TabPanel value={conversation.id} keepMounted key={conversation.id} className="scribe-chat-tab-panel" id={`scribe-tab-panel-${conversation.id}`}
				aria-labelledby={`scribe-tab-${conversation.id}`} hidden={!selected} tabIndex={undefined}>
				<App plugin={plugin} historyTrigger={historyTrigger} conversation={conversation} mode={executionMode} selected={selected}
					open={open} conversations={all} initialError={initialError ?? ''} initialDraft={initialDraft}
					registerReferenceAdder={registerReferenceAdder}
					onModeChange={(mode) => setWorkspace((current) => current && { ...current, panes: current.panes.map((pane) =>
						pane.conversation.id === conversation.id ? { ...pane, executionMode: mode } : pane) })}
					onNew={newConversationInActiveTab} onArchive={setArchived}
					onNewInWorkspace={(path, isVault) => void openWorkspaceChat(path, isVault)}
					onOpen={openHistory} onRename={rename} onDelete={id => sessions.deleteConversation(id)} onRefresh={refresh}
					onFork={(snapshot) => show(newPane(executionMode, snapshot),
						latestWorkspace.current?.activeId === conversation.id)} onActivity={updateActivity} />
			</TabPanel>;
		})}
	</Tabs>;
}

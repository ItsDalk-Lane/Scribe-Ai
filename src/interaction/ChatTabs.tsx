import { tr } from './locales/translate';
import { randomUUID } from 'node:crypto';
import { Notice } from 'obsidian';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type ScribeAiPlugin from '../main';
import { MissingConversationError } from '../types';
import type { ConversationSnapshot, ConversationSummary, ExecutionMode, HistoryRead, NoteRef } from '../types';
import { mergeSummary, sameConversation, withConversationMetadata } from '../orchestration/conversationVersion';
import { TabPanel, Tabs } from '../ui/Tabs';
import App from './App';
import { replaceActiveTabPane, restoreChat } from './chatTabWorkspace';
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

export type ChatTabRequest = (SkillDraft & { automationDraft?: true })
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
	const [complete, setComplete] = useState(false);
	const [reading, setReading] = useState(false);
	const [readFailed, setReadFailed] = useState(false);
	const pendingIndex = useRef<{ promise: Promise<void>; controller: AbortController; dirty: Set<string>; removed: Set<string>; interrupted: Set<string>; invalidated: boolean }>(undefined);
	const targetReads = useRef(new Map<string, { promise: Promise<void>; controller: AbortController; repeat: boolean; revision: number }>());
	const opening = useRef<{ id: string; version: number }>(undefined);
	const mounted = useRef(false);
	const latestWorkspace = useRef<Workspace>(undefined);
	const unopenedPane = useRef<string>(undefined);
	const selection = useRef(0);
	const refreshVersion = useRef(0);
	const pendingTitles = useRef(new Map<string, string>());
	const changes = useRef(new Map<string, number>());
	const draining = useRef(false);
	const [changeVersion, wakeReader] = useState(0);
	const localRows = useRef(new WeakMap<ConversationSummary, Pane>());
	const referenceAdders = useRef(new Map<string, (refs: readonly NoteRef[]) => ChatReferenceAddResult>());
	const registerReferenceAdder = useCallback((id: string, add?: (refs: readonly NoteRef[]) => ChatReferenceAddResult) => {
		if (add) referenceAdders.current.set(id, add);
		else referenceAdders.current.delete(id);
	}, []);

	useEffect(() => {
		mounted.current = true;
		let closed = false;
		const restore = async () => {
			const version = refreshVersion.current;
			const { conversation, rows, complete, failed } = await restoreChat(sessions);
			if (closed) return;
			// 恢复期间若收到删除事件，已读入的快照和标题都不再可信。
			if (version !== refreshVersion.current) { void restore(); return; }
			setIndex(rows);
			setComplete(complete);
			const savedId = conversation && (conversation.runs.length || conversation.queue?.length || conversation.hasGoal || conversation.emptySaved) ? conversation.id : undefined;
			const pane = newPane(localState.loadExecutionMode(savedId), conversation);
			if (failed) pane.initialError = text.chatHistoryError;
			if (!conversation) unopenedPane.current = pane.conversation.id;
			setWorkspace({ activeId: pane.conversation.id, panes: [pane] });
		};
		void restore();
		return () => {
			closed = true;
			mounted.current = false;
			selection.current++;
			pendingIndex.current?.controller.abort();
			pendingIndex.current = undefined;
			for (const read of targetReads.current.values()) read.controller.abort();
			targetReads.current.clear();
			changes.current.clear();
		};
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
				pane.initialDraft = draft;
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

	const refresh = useCallback((changedId?: string, panel?: HistoryRead,
		recovered?: Promise<ConversationSummary | undefined>, fromRevision?: number): Promise<void> => {
		const pending = pendingIndex.current;
		async function applyTitle(row: ConversationSummary) {
			const title = pendingTitles.current.get(row.id);
			if (!title || !mounted.current) return row;
			await sessions.renameConversation(row.id, title, row);
			if (pendingTitles.current.get(row.id) === title) pendingTitles.current.delete(row.id);
			return withConversationMetadata(row, { title });
		}
		if (changedId) {
			changes.current.delete(changedId);
			if (pending && !pending.controller.signal.aborted) {
				pending.dirty.add(changedId);
				pending.interrupted.add(changedId);
				return pending.promise;
			}
			const existing = targetReads.current.get(changedId);
			if (existing) {
				const revision = fromRevision ?? (recovered ? sessions.activity.indexRevision() : undefined);
				if (existing.revision !== revision) existing.repeat = true;
				return existing.promise;
			}
			const request = { promise: Promise.resolve(), controller: new AbortController(), repeat: false, revision: sessions.activity.indexRevision() };
			const valid = () => mounted.current && targetReads.current.get(changedId) === request;
			targetReads.current.set(changedId, request);
			request.promise = (async () => {
				try {
					do {
						request.repeat = false;
						request.revision = sessions.activity.indexRevision();
						let row = recovered && await recovered;
						recovered = undefined;
						if (!valid()) return;
						if (row?.id !== changedId) [row] = await sessions.listConversations(changedId, { signal: request.controller.signal, archived: false });
						if (!valid()) return;
						if (row && pendingTitles.current.size) row = await applyTitle(row);
						if (valid() && !request.repeat) setIndex(previous => mergeSummary(previous, changedId, row));
					} while (valid() && request.repeat);
				} catch (error) {
					if (!valid()) return;
					setIndex(previous => mergeSummary(previous, changedId));
					setComplete(false);
					setReadFailed(true);
					throw error;
				} finally {
					if (valid()) targetReads.current.delete(changedId);
				}
			})();
			return request.promise;
		}

		// 打开、换页和重试必须从本次操作开始读。首页可以共享正在进行的读取。
		if (!panel && pending && !pending.controller.signal.aborted) return pending.promise;
		if (panel?.signal.aborted) return Promise.resolve();
		pending?.controller.abort();
		// 若本次读取也被关闭，仍要补做被替代的单行更新。
		const interrupted = pending?.interrupted ?? new Set<string>();
		for (const id of changes.current.keys()) interrupted.add(id);
		changes.current.clear();
		for (const [id, read] of targetReads.current) {
			interrupted.add(id);
			read.controller.abort();
		}
		targetReads.current.clear();
		const controller = new AbortController();
		const { signal } = controller;
		const cancel = () => controller.abort();
		panel?.signal.addEventListener('abort', cancel, { once: true });
		const request = { promise: Promise.resolve(), controller, dirty: new Set<string>(), removed: new Set<string>(), interrupted, invalidated: false };
		pendingIndex.current = request;
		setReading(true);
		setReadFailed(false);
		request.promise = Promise.resolve().then(async () => {
			try {
				if (signal.aborted) return;
				let rows: ConversationSummary[];
				// 兼容旧列表接口。并发删除或整体失效时，旧的成员清单也可能漏掉新成员。
				do {
					request.invalidated = false;
					rows = await sessions.listConversations(undefined, { signal, archived: panel?.archived ?? false });
				} while (!signal.aborted && request.invalidated);
				if (signal.aborted) return;
				for (let i = 0; pendingTitles.current.size && i < rows.length && !signal.aborted; i++) {
					const row = rows[i]!;
					if (!request.removed.has(row.id) && !request.dirty.has(row.id) && pendingTitles.current.has(row.id)) rows[i] = await applyTitle(row);
				}
				// 期间的改动逐个合入，不因改名或一条任务结束重读整库。
				while (request.dirty.size && !signal.aborted) {
					const id = request.dirty.values().next().value!;
					request.dirty.delete(id);
					let [row] = await sessions.listConversations(id, { signal, archived: panel?.archived ?? false });
					if (signal.aborted) return;
					if (row && pendingTitles.current.has(id)) row = await applyTitle(row);
					rows = mergeSummary(rows, id, row);
				}
				if (!signal.aborted && mounted.current) {
					if (request.removed.size) rows = rows.filter(row => !request.removed.has(row.id));
					setIndex(previous => previous.length === rows.length && rows.every((row, i) =>
						sameConversation(previous[i], row) && row.unreadResult === previous[i]?.unreadResult) ? previous : rows);
					setComplete(true);
				}
			} catch (error) {
				if (!signal.aborted) {
					if (mounted.current) { setComplete(false); setReadFailed(true); }
					throw error;
				}
			} finally {
				panel?.signal.removeEventListener('abort', cancel);
				if (pendingIndex.current === request) {
					pendingIndex.current = undefined;
					if (mounted.current) {
						if (signal.aborted && interrupted.size) {
							for (const id of interrupted) changes.current.set(id, sessions.activity.indexRevision());
							wakeReader(value => value + 1);
						}
						setReading(false);
					}
				}
			}
		});
		return request.promise;
	}, [sessions]);
	const ensureIndex = useCallback(() => refresh(), [refresh]);

	// 没有分页能力的存储会用无编号通知使列表失效。只恢复过当前标题时仍只读当前会话。
	useLayoutEffect(() => {
		if (sessions.historyPage || !activeId) return;
		const { activity } = sessions;
		let revision = activity.groupRevision();
		return activity.subscribe(() => {
			const next = activity.groupRevision();
			if (next === revision) return;
			revision = next;
			const pending = pendingIndex.current;
			if (pending && !pending.controller.signal.aborted) pending.invalidated = true;
			else void refresh(complete ? undefined : activeId).catch(() => {});
		});
	}, [sessions, activeId, complete, refresh]);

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

	async function openHistory(id: string, selected?: ConversationSummary) {
		// 分页结果不覆盖完整列表，选中时把已核实的标题同步给对应标签。
		if (selected?.id === id && !localRows.current.has(selected)) {
			setIndex(previous => mergeSummary(previous, id, selected));
		}
		const existing = latestWorkspace.current?.panes.find(({ conversation }) => conversation.id === id);
		if (existing) {
			show(existing);
			return;
		}
		const version = ++selection.current;
		opening.current = { id, version };
		try {
			let recovered: Promise<ConversationSummary | undefined> | undefined;
			const revision = sessions.activity.indexRevision();
			const snapshot = await conversations.load(id, row => { recovered = row; });
			if (!mounted.current || version !== selection.current) return;
			if (!snapshot.runs.length && !snapshot.queue?.length && !snapshot.hasGoal && !snapshot.emptySaved) {
				setIndex(previous => mergeSummary(previous, id));
				throw new MissingConversationError(text.chatHistoryError);
			}
			const summary = await recovered;
			if (!mounted.current || version !== selection.current) return;
			if (summary && sessions.activity.indexRevision() === revision) setIndex(previous => mergeSummary(previous, id, summary));
			else void refresh(id).catch(() => {});
			show(newPane(localState.loadExecutionMode(id), snapshot));
			void sessions.prepareConversation?.(snapshot);
		} finally {
			if (opening.current?.version === version) opening.current = undefined;
		}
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

	async function rename(id: string, title: string, expected?: ConversationSummary) {
		const name = title.trim();
		if (!name || name.length > 120) return false;
		try {
			const local = expected && localRows.current.get(expected);
			const saved = local ? undefined : expected ?? index.find(row => row.id === id) ?? (await sessions.listConversations(id))[0];
			if (local) await checkLocal(id, local);
			if (saved) {
				await sessions.renameConversation(id, name, saved);
				pendingTitles.current.delete(id);
				setIndex(previous => {
					const row = previous.find(item => item.id === id);
					return row && sameConversation(row, saved) ? mergeSummary(previous, id, withConversationMetadata(row, { title: name })) : previous;
				});
			} else if (workspace?.panes.some(({ conversation }) => conversation.id === id)) {
				pendingTitles.current.set(id, name);
			} else return false;
			setWorkspace(current => current && { ...current, panes: current.panes.map(pane =>
				pane.conversation.id === id ? { ...pane, customTitle: saved ? undefined : name } : pane) });
			return true;
		} catch {
			if (!pendingTitles.current.has(id)) void refresh(id).catch(() => {});
			new Notice(text.chatRenameError);
			return false;
		}
	}

	const forgetConversation = useCallback((id: string) => {
		pendingTitles.current.delete(id);
		if (opening.current?.id === id && opening.current.version === selection.current) selection.current++;
		targetReads.current.get(id)?.controller.abort();
		targetReads.current.delete(id);
		pendingIndex.current?.dirty.add(id);
		refreshVersion.current++;
		setIndex(previous => mergeSummary(previous, id));
		close(id, true);
	}, [close]);
	useLayoutEffect(() => sessions.activity.subscribeDeletions(forgetConversation), [sessions, forgetConversation]);

	// 未落盘的草稿只能修改本窗口中的原标签，不能把后来出现的同编号持久记录当作该草稿。
	async function checkLocal(id: string, pane: Pane) {
		if ((await sessions.listConversations(id)).length || !mounted.current
			|| !latestWorkspace.current?.panes.includes(pane) || pane.status) throw new Error(text.chatHistoryError);
	}

	async function remove(id: string, expected?: ConversationSummary) {
		const local = expected && localRows.current.get(expected);
		if (!local) return sessions.deleteConversation(id, expected);
		await checkLocal(id, local);
		forgetConversation(id);
	}

	async function setArchived(id: string, archived: boolean, expected?: ConversationSummary) {
		await sessions.setConversationArchived(id, archived, expected);
		if (archived) close(id);
	}

	// 批量通知也保留每一个编号。分组配置变化不会使会话正文失效。
	useLayoutEffect(() => sessions.activity.subscribeIndex((id, _sideRecords, deleted) => {
		const pending = pendingIndex.current;
		if (deleted) {
			// 删除通知已同步移除标签和摘要，避免再为整组已删除的会话逐一发起读取。
			if (pending && !sessions.historyPage) pending.invalidated = true;
			changes.current.delete(id);
			pending?.interrupted.delete(id);
			pending?.dirty.delete(id);
			pending?.removed.add(id);
			return;
		}
		pending?.removed.delete(id);
		if (pending && !pending.controller.signal.aborted) {
			pending.dirty.add(id);
			pending.interrupted.add(id);
		} else {
			const start = !draining.current && changes.current.size === 0;
			changes.current.set(id, sessions.activity.indexRevision());
			if (start) wakeReader(value => value + 1);
		}
	}), [sessions]);
	useEffect(() => {
		if (!activeId || draining.current || !changes.current.size) return;
		draining.current = true;
		void (async () => {
			try {
				while (mounted.current && changes.current.size) {
					const [id, revision] = changes.current.entries().next().value!;
					await refresh(id, undefined, undefined, revision).catch(() => {});
				}
			} finally { draining.current = false; }
		})();
	}, [activeId, changeVersion, refresh]);
	const saved = useMemo(() => {
		const rows = new Map<string, ConversationSummary>();
		for (const row of index) rows.set(row.id, row);
		return rows;
	}, [index]);
	const { all, localConversations } = useMemo(() => {
		let rows = index;
		for (const pane of workspace?.panes ?? []) {
			const { id } = pane.conversation;
			if (saved.has(id) || (pane.open && !pane.status) || !(pane.hasDraft || pane.status || pane.title || pane.customTitle)) continue;
			if (rows === index) rows = index.slice();
			const row = { id, kind: pane.conversation.kind, title: pane.customTitle ?? pane.title ?? text.chatUntitled, updatedAt: pane.openedAt,
				workspacePath: pane.conversation.workspaceStatus?.workspace.mode === 'directory' ? pane.conversation.workspaceStatus.workspace.path : undefined };
			localRows.current.set(row, pane);
			rows.push(row);
		}
		return { all: rows, localConversations: rows === index ? undefined : rows.slice(index.length) };
	}, [index, saved, workspace?.panes, text.chatUntitled]);

	if (!workspace) return <div className="scribe-chat-workspace"><p className="scribe-chat-loading" role="status">{text.chatLoadingHistory}</p></div>;

	const tabs = workspace.panes.filter((pane) => pane.open).map((pane) => ({
		id: pane.conversation.id,
		row: saved.get(pane.conversation.id),
		title: saved.get(pane.conversation.id)?.title ?? pane.customTitle ?? pane.title ?? text.chatUntitled,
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
					open={open} conversations={all} localConversations={localConversations} readingHistory={reading} historyFailed={readFailed} ensureIndex={complete ? undefined : ensureIndex} initialError={initialError ?? ''} initialDraft={initialDraft}
					registerReferenceAdder={registerReferenceAdder}
					onModeChange={(mode) => setWorkspace((current) => current && { ...current, panes: current.panes.map((pane) =>
						pane.conversation.id === conversation.id ? { ...pane, executionMode: mode } : pane) })}
					onNew={newConversationInActiveTab} onArchive={setArchived}
					onNewInWorkspace={(path, isVault) => void openWorkspaceChat(path, isVault)}
					onOpen={openHistory} onRename={rename} onDelete={remove} onRefresh={refresh}
					onFork={(snapshot) => show(newPane(executionMode, snapshot),
						latestWorkspace.current?.activeId === conversation.id)} onActivity={updateActivity} />
			</TabPanel>;
		})}
	</Tabs>;
}

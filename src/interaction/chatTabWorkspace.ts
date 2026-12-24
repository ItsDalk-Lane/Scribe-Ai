import type { ConversationSummary, SessionController } from '../types';

/** 恢复有内容的会话时只需其标题和归档状态。没有指针时直接沿用选出最近会话所用的列表。 */
export async function restoreChat(sessions: Pick<SessionController, 'openConversation' | 'listConversations' | 'prepareConversation'>) {
	let failed = false;
	let listed: ConversationSummary[] | undefined;
	let selected: ConversationSummary[] | Promise<ConversationSummary[] | undefined> | undefined;
	const unavailable = () => { failed = true; return undefined; };
	const recent = await sessions.openConversation(undefined, (id, rows, summary) => {
		listed = rows;
		if (id && !rows) selected = summary?.id === id ? [summary] : sessions.listConversations(id).catch(unavailable);
	}, { prepare: false }).catch(unavailable);
	const current = await selected;
	const archived = (rows?: ConversationSummary[]) => rows?.some(row => row.id === recent?.id && row.archived);
	// 空白页本身就要展示最近对话。指针失效或单条摘要有问题时也以完整列表为准。
	if (!listed && (!current?.length || archived(current) || (!recent?.runs.length && !recent?.queue?.length))) {
		listed = await sessions.listConversations().catch(unavailable);
	}
	const rows = listed ?? current ?? [];
	const conversation = archived(rows) || archived(current) ? undefined : recent ?? undefined;
	if (conversation) await sessions.prepareConversation?.(conversation);
	return { conversation, rows, complete: listed !== undefined, failed };
}

export interface TabPaneState {
	conversation: { id: string; runs: readonly unknown[]; queue?: readonly unknown[]; hasGoal?: true };
	open: boolean;
	unread?: boolean;
	hasDraft: boolean;
	status?: string;
	title?: string;
	customTitle?: string;
}

// 当前标签页内新开对话：新页占原标签位，脏页收起保留，避免切页丢失草稿或运行中的任务。
export function replaceActiveTabPane<P extends TabPaneState>(
	workspace: { activeId: string; panes: readonly P[] },
	replacement: P,
	pendingTitles: ReadonlyMap<string, unknown>,
): { activeId: string; panes: P[] } {
	const index = workspace.panes.findIndex(({ conversation }) => conversation.id === workspace.activeId);
	const previous = workspace.panes[index];
	if (!previous) return { activeId: workspace.activeId, panes: [...workspace.panes] };
	const keep = previous.hasDraft || Boolean(previous.status) || Boolean(previous.title) || Boolean(previous.customTitle)
		|| previous.conversation.runs.length > 0 || Boolean(previous.conversation.queue?.length) || previous.conversation.hasGoal;
	let panes: P[] = workspace.panes.map((pane, at) => at === index ? replacement : pane);
	if (keep) panes = [...panes, { ...previous, open: false, unread: false }];
	const idle = panes.filter((pane) => !pane.open && !pane.status && !pane.unread && !pane.hasDraft
		&& !pendingTitles.has(pane.conversation.id));
	if (idle.length > 3) {
		const evicted = new Set(idle.slice(0, -3));
		panes = panes.filter((pane) => !evicted.has(pane));
	}
	return { activeId: replacement.conversation.id, panes };
}

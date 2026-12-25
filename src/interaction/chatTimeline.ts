import type { McpRestoreReason, Message, NoteRef, RunEvent, ShellOutputPreview, SkillMention, ToolCall, ToolResult } from '../types';
import { isSubagentTool } from '../tools/subagentTools';
import { isConversationSend } from './conversationPresentation';
import { displayToolCall, toolPresentation } from './toolPresentation';
import { fileTool } from './toolCardDetails';

export function toolRowId(messageId: string, callId: string): string {
	return `tool:${messageId}:${callId}`;
}

export type TextRow = { kind: 'text'; id: string; messageId: string; content: string; draft?: boolean; abandoned?: boolean; final?: true; progressUpdate?: true; segmentSummary?: string };
export type ThinkingRow = {
	kind: 'thinking'; id: string; messageId: string; content: string; pending?: boolean; durationMs?: number; draft?: boolean;
};
export type ToolRow = {
	kind: 'tool'; id: string; call: ToolCall; result?: ToolResult; shellOutput?: ShellOutputPreview; skipped?: boolean; resolved?: boolean;
};
export type NoticeRow = {
	kind: 'notice'; id: string;
	code: 'reconnect' | 'connection' | 'context' | 'failed' | 'cancelled' | 'interrupted' | 'limit' | 'partial' | 'collaboration'
		| 'mcp-waiting' | 'mcp-timed-out' | 'mcp-unavailable' | 'mcp-recovered';
	tone: 'info' | 'warning' | 'error'; detail?: string; reasons?: McpRestoreReason[]; resolved?: boolean; messageId?: string;
};
export type SubagentRow = { kind: 'subagent'; id: string; activity: NonNullable<Message['subagentActivity']>; content: string };
/** 用户插话按正常用户气泡显示；live 表示模型刚读到、尚未写入记录。 */
export type SteerRow = { kind: 'steer'; id: string; instruction: string; refs: NoteRef[]; quotes: string[];
	skillMentions?: SkillMention[]; skillScope?: string[]; timestamp?: number; live?: boolean };
type ConversationDeliveryRow = { kind: 'conversation-delivery'; id: string; source: NonNullable<Message['conversationSource']>; content: string };
export type TimelineItem = ConversationDeliveryRow | TextRow | ThinkingRow | ToolRow | NoticeRow | SubagentRow | SteerRow;
export type TimelineRow = TimelineItem | { kind: 'tool-group'; id: string; members: [ToolRow, ...ToolRow[]] };

export type TimelineChange =
	| { type: 'put'; item: TimelineItem }
	| { type: 'delta'; kind: 'text' | 'thinking'; messageId: string; contentIndex: number; text: string; segmentSummary?: string }
	| { type: 'thinking-end'; messageId: string; contentIndex: number; durationMs: number };

export function blockId(messageId: string, kind: 'text' | 'thinking', contentIndex: number): string {
	return `${messageId}:${kind}:${contentIndex}`;
}

export function attemptGroup(messageId: string): string {
	return messageId.split(':retry:', 1)[0] ?? messageId;
}

export function retryNotice(event: Extract<RunEvent, { type: 'model-retry' }>): NoticeRow {
	const messageId = attemptGroup(event.messageId);
	const code = event.reason === 'context' ? 'context' : event.waiting ? 'connection' : 'reconnect';
	return { kind: 'notice', id: `retry:${messageId}`, code, tone: 'warning', messageId };
}

/** 本地 MCP 连接等待/恢复提示：只显示状态，不携带服务名称或身份。 */
export function mcpRestoreNotice(event: Extract<RunEvent, { type: 'mcp-restore' }>): NoticeRow {
	const code = event.phase === 'waiting' ? 'mcp-waiting' : event.phase === 'recovered' ? 'mcp-recovered'
		: event.phase === 'timed-out' ? 'mcp-timed-out' : 'mcp-unavailable';
	return { kind: 'notice', id: 'mcp-restore', code,
		tone: event.phase === 'recovered' || event.phase === 'waiting' ? 'info' : 'warning',
		...(event.reasons?.length && { reasons: [...event.reasons] }),
		...(event.phase === 'recovered' && { resolved: true }) };
}

export function applyTimelineChange(items: readonly TimelineItem[], change: TimelineChange): readonly TimelineItem[] {
	const id = change.type === 'put' ? change.item.id
		: blockId(change.messageId, change.type === 'delta' ? change.kind : 'thinking', change.contentIndex);
	const index = items.findIndex((item) => item.id === id);
	const previous = items[index];
	let next: TimelineItem;
	if (change.type === 'put') {
		next = change.item;
	} else if (change.type === 'thinking-end') {
		if (previous?.kind !== 'thinking') return items;
		next = { ...previous, pending: false, durationMs: change.durationMs };
	} else {
		if (!change.text) return items;
		const content = (previous?.kind === change.kind ? previous.content : '') + change.text;
		const block = { id, messageId: change.messageId, content, draft: true };
		const segmentSummary = change.kind === 'text'
			? change.segmentSummary ?? (previous?.kind === 'text' ? previous.segmentSummary : undefined)
			: undefined;
		next = change.kind === 'thinking'
			? { ...block, kind: 'thinking', pending: true }
			: { ...block, kind: 'text', ...(segmentSummary && { segmentSummary }) };
	}
	return index < 0 ? [...items, next] : items.map((item, position) => position === index ? next : item);
}

function groupKind({ id, call }: ToolRow): string {
	if (fileTool(call.name) || call.name === 'read_skill' || isSubagentTool(call.name) || isConversationSend(call.name)) return `single:${id}`;
	const [, category, kind] = toolPresentation(call.name);
	return !kind || category === 'page' ? 'tool:' + call.name : kind === 'notebook' ? 'edit' : kind;
}

export function timelineRows(items: readonly TimelineItem[]): TimelineRow[] {
	const rows: TimelineRow[] = [];
	let group: Extract<TimelineRow, { kind: 'tool-group' }> | undefined;
	for (const original of items) {
		// 只在界面投影中解开按需调用。保存的请求、参数和工具回执继续按原始编号配对。
		let item = original;
		if (original.kind === 'tool') {
			const call = displayToolCall(original.call);
			if (call !== original.call) item = { ...original, call };
		}
		const last = rows.at(-1);
		if (item.kind === 'tool' && group && groupKind(group.members[0]) === groupKind(item)) {
			group.members.push(item);
			continue;
		}
		group = undefined;
		if (item.kind === 'text' && last?.kind === 'text' && item.messageId === last.messageId && item.abandoned === last.abandoned) {
			const segmentSummary = last.segmentSummary ?? item.segmentSummary;
			rows[rows.length - 1] = { ...last, content: last.content + item.content, ...(segmentSummary && { segmentSummary }) };
			continue;
		}
		if (item.kind === 'tool' && last?.kind === 'tool' && groupKind(last) === groupKind(item)) {
			group = { kind: 'tool-group', id: `group:${last.id}`, members: [last, item] };
			rows[rows.length - 1] = group;
		} else {
			rows.push(item);
		}
	}
	return rows;
}

const expansionLimit = 256;

export function restoredTimelineExpansion(input: unknown): ReadonlySet<string> {
	return new Set(Array.isArray(input)
		? input.filter((value): value is string => typeof value === 'string').slice(-expansionLimit) : []);
}

export function toggleTimelineExpansion(expanded: ReadonlySet<string>, id: string): ReadonlySet<string> {
	if (expanded.has(id)) return new Set([...expanded].filter((key) => key !== id));
	return restoredTimelineExpansion([...expanded, id]);
}

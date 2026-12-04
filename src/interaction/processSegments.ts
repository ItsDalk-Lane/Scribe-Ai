import { normalizeSegmentSummary } from '../runtime/responseIntent';
import { backupToolName, deleteToolName, restoreToolName } from '../tools/backupTools';
import { chatTaskToolNames } from '../tools/chatTaskTools';
import { planToolNames } from '../tools/planTools';
import { isSubagentTool } from '../tools/subagentTools';
import type { ToolCall } from '../types';
import { isConversationSend } from './conversationPresentation';
import type { ChatRow } from './subagentTimeline';
import { toolKind } from './toolCardDetails';

export type ProcessSegment = {
	kind: 'segment';
	id: string;
	icon: string;
	summary: string;
	rows: [ChatRow, ...ChatRow[]];
};

export type ProcessTimelineEntry = ChatRow | ProcessSegment;

type ActionCategory = 'read' | 'search' | 'edit' | 'terminal' | 'plan' | 'collab' | 'other';

const toolKindIcons: Record<ReturnType<typeof toolKind>, string> = {
	read: 'file-text',
	search: 'search',
	write: 'file-plus',
	edit: 'file-pen',
	notebook: 'notebook-pen',
	terminal: 'terminal',
	generic: 'wrench',
};

function isInlineText(row: ChatRow): row is Extract<ChatRow, { kind: 'text' }> {
	return row.kind === 'text' && !row.abandoned;
}

function isSegmentMember(row: ChatRow): boolean {
	return row.kind === 'thinking' || row.kind === 'tool' || row.kind === 'tool-group'
		|| row.kind === 'collaboration' || (row.kind === 'text' && Boolean(row.abandoned));
}

function flattenSegmentRows(rows: readonly ChatRow[]): [ChatRow, ...ChatRow[]] {
	return rows.flatMap((row): ChatRow[] => row.kind === 'tool-group' ? [...row.members] : [row]) as [ChatRow, ...ChatRow[]];
}

function callIcon(call: ToolCall): string {
	if (call.name === 'read_skill') return 'book-open';
	if (isConversationSend(call.name)) return 'message-circle';
	return toolKindIcons[toolKind(call.name)];
}

function callCategory(name: string): ActionCategory {
	if (isSubagentTool(name)) return 'collab';
	if (planToolNames.has(name) || chatTaskToolNames.has(name) || name === 'ReportGoal') return 'plan';
	if (name === 'read_skill' || name === 'list_skills' || name === 'MemoryRead'
		|| name === 'list_conversations' || name === 'read_conversation') return 'read';
	if ((name === 'search_tools' || name === 'search_mcp_tools') || name === 'MemorySearch' || name === 'HistorySearch') return 'search';
	if (name === deleteToolName || name === backupToolName || name === restoreToolName || name === 'MemorySave') return 'edit';
	const kind = toolKind(name);
	if (kind === 'read') return 'read';
	if (kind === 'search') return 'search';
	if (kind === 'write' || kind === 'edit' || kind === 'notebook') return 'edit';
	if (kind === 'terminal') return 'terminal';
	return 'other';
}

function categoryPhrase(category: ActionCategory, count: number): string {
	switch (category) {
		case 'read': return `读取 ${count} 个文件`;
		case 'terminal': return `运行 ${count} 条命令`;
		case 'edit': return `修改 ${count} 个文件`;
		case 'search': return `搜索 ${count} 次资料`;
		case 'plan': return `更新 ${count} 项计划`;
		case 'collab': return `协作 ${count} 次`;
		case 'other': return `调用 ${count} 次工具`;
	}
}

function collectCalls(rows: readonly ChatRow[]): ToolCall[] {
	const calls: ToolCall[] = [];
	for (const row of rows) {
		if (row.kind === 'tool') calls.push(row.call);
		else if (row.kind === 'tool-group') calls.push(...row.members.map(({ call }) => call));
	}
	return calls;
}

/** 选取当前折叠区域中调用次数最多工具的图标；无工具调用时回退为思考或协作图标。 */
export function dominantSegmentIcon(rows: readonly ChatRow[]): string {
	const calls = collectCalls(rows);
	if (calls.length > 0) {
		const counts = new Map<string, number>();
		let best = callIcon(calls[0]!);
		let bestCount = 0;
		for (const call of calls) {
			const icon = callIcon(call);
			const next = (counts.get(icon) ?? 0) + 1;
			counts.set(icon, next);
			if (next > bestCount) {
				best = icon;
				bestCount = next;
			}
		}
		return best;
	}
	if (rows.some((row) => row.kind === 'thinking')) return 'brain';
	if (rows.some((row) => row.kind === 'collaboration')) return 'users';
	return 'wrench';
}

/** 统一按工具类别统计生成内层折叠标题（读取文件、运行命令、修改文件、搜索资料等，不超过 20 字）。 */
export function summarizeProcessSegment(rows: readonly ChatRow[]): string {
	const calls = collectCalls(rows);
	let collaborations = 0;
	let thinkingCount = 0;
	let thinkingMs = 0;
	for (const row of rows) {
		if (row.kind === 'collaboration') collaborations++;
		else if (row.kind === 'thinking') {
			thinkingCount++;
			if (row.durationMs) thinkingMs += Math.max(0, row.durationMs);
		}
	}

	const counts = new Map<ActionCategory, number>();
	for (const call of calls) {
		const category = callCategory(call.name);
		counts.set(category, (counts.get(category) ?? 0) + 1);
	}
	if (collaborations > 0) counts.set('collab', (counts.get('collab') ?? 0) + collaborations);

	const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1]);
	let candidate: string | undefined;
	if (ranked.length === 1) {
		candidate = categoryPhrase(ranked[0]![0], ranked[0]![1]);
	} else if (ranked.length === 2) {
		candidate = `${categoryPhrase(ranked[0]![0], ranked[0]![1])}、${categoryPhrase(ranked[1]![0], ranked[1]![1])}`;
	} else if (ranked.length > 2) {
		const firstTwo = `${categoryPhrase(ranked[0]![0], ranked[0]![1])}、${categoryPhrase(ranked[1]![0], ranked[1]![1])}`;
		const allThree = `${firstTwo}、${categoryPhrase(ranked[2]![0], ranked[2]![1])}`;
		candidate = Array.from(allThree).length <= 20 && ranked.length === 3 ? allThree : `${firstTwo}等`;
	} else if (thinkingCount > 0) {
		const seconds = Math.round(thinkingMs / 1000);
		candidate = seconds > 0 ? `思考了 ${seconds} 秒` : '思考过程';
	}

	return normalizeSegmentSummary(candidate) ?? '处理过程';
}

/**
 * 当过程流中存在阶段性正文时，将每段正文之间已经封口的操作块打包为内层折叠段，
 * 并展开段内的同类工具分组避免嵌套折叠。运行中最新未封口段保持展开以便实时观察进度。
 */
export function processTimelineSegments(
	rows: readonly ChatRow[],
	options: { hasFinalReply: boolean; running: boolean },
): ProcessTimelineEntry[] {
	// 只读数组没有 findLastIndex，用反向扫描找最后一段正文。
	let lastTextIndex = -1;
	for (let i = rows.length - 1; i >= 0; i--) {
		if (isInlineText(rows[i]!)) { lastTextIndex = i; break; }
	}
	if (lastTextIndex < 0) return [...rows];

	const entries: ProcessTimelineEntry[] = [];
	let pending: ChatRow[] = [];
	const flushSealed = () => {
		if (!pending.length) return;
		const segmentRows = flattenSegmentRows(pending);
		entries.push({
			kind: 'segment',
			id: `segment:${segmentRows[0].id}`,
			icon: dominantSegmentIcon(segmentRows),
			summary: summarizeProcessSegment(segmentRows),
			rows: segmentRows,
		});
		pending = [];
	};
	const flushOpen = () => {
		if (!pending.length) return;
		entries.push(...pending);
		pending = [];
	};

	for (const [index, row] of rows.entries()) {
		if (isSegmentMember(row)) {
			pending.push(row);
			continue;
		}
		if (isInlineText(row)) {
			flushSealed();
		} else if (row.kind === 'notice') {
			if (index < lastTextIndex) flushSealed();
			else flushOpen();
		} else {
			flushSealed();
		}
		entries.push(row);
	}

	if (pending.length) {
		if (options.hasFinalReply && !options.running) flushSealed();
		else flushOpen();
	}

	return entries;
}

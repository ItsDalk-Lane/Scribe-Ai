import { MAX_SEGMENT_SUMMARY_CHARS } from '../runtime/responseIntent';
import type { ToolCall } from '../types';
import type { ChatRow } from './subagentTimeline';
import { categoryPhrase, displayToolCall, toolPresentation, type ActionCategory } from './toolPresentation';
import type { UiLanguage } from './uiLanguage';

export type ProcessSegment = {
	kind: 'segment';
	id: string;
	icon: string;
	summary: string;
	rows: [ChatRow, ...ChatRow[]];
};

export type ProcessTimelineEntry = ChatRow | ProcessSegment;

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

function collectCalls(rows: readonly ChatRow[]): ToolCall[] {
	const calls: ToolCall[] = [];
	for (const row of rows) {
		if (row.kind === 'tool') calls.push(displayToolCall(row.call));
		else if (row.kind === 'tool-group') calls.push(...row.members.map(({ call }) => displayToolCall(call)));
	}
	return calls;
}

/** 选取当前折叠区域中调用次数最多工具的图标；无工具调用时回退为思考或协作图标。 */
export function dominantSegmentIcon(rows: readonly ChatRow[]): string {
	const calls = collectCalls(rows);
	if (calls.length > 0) {
		const counts = new Map<string, number>();
		let best = calls[0]!.name;
		let bestCount = 0;
		for (const { name } of calls) {
			const next = (counts.get(name) ?? 0) + 1;
			counts.set(name, next);
			if (next > bestCount) {
				best = name;
				bestCount = next;
			}
		}
		return toolPresentation(best)[0];
	}
	if (rows.some((row) => row.kind === 'thinking')) return 'brain';
	if (rows.some((row) => row.kind === 'collaboration')) return 'users';
	return 'wrench';
}

/** 统一按工具类别统计生成内层折叠标题（读取文件、运行命令、修改文件、搜索资料等，不超过 20 字）。 */
export function summarizeProcessSegment(rows: readonly ChatRow[], language: UiLanguage = 'zh-CN'): string {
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
		const [, category] = toolPresentation(call.name);
		counts.set(category, (counts.get(category) ?? 0) + 1);
	}
	if (collaborations > 0) counts.set('collab', (counts.get('collab') ?? 0) + collaborations);

	const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1]);
	if (ranked.length) {
		const more = language === 'en' ? '…' : '等';
		let title = '';
		for (const [category, count] of ranked) {
			const phrase = categoryPhrase(category, count, language);
			const next = title ? title + (language === 'en' ? ', ' : '、') + phrase : phrase;
			if (Array.from(next).length > MAX_SEGMENT_SUMMARY_CHARS) {
				return Array.from(title || next).slice(0, MAX_SEGMENT_SUMMARY_CHARS - 1).join('') + more;
			}
			title = next;
		}
		return title;
	}
	if (thinkingCount > 0) {
		const seconds = Math.round(thinkingMs / 1000);
		if (language === 'en') return seconds > 0 ? `Thought for ${seconds}s` : 'Thinking';
		return seconds > 0 ? `思考了 ${seconds} 秒` : language === 'zh-TW' ? '思考過程' : '思考过程';
	}
	return language === 'en' ? 'Activity' : language === 'zh-TW' ? '處理過程' : '处理过程';
}

/**
 * 最终答复也是分段边界。它离开时间线时，保留流式输出期间已生成的折叠和展开状态。
 * 当前尚未结束的一段保持可见，已结束的段内不嵌套同类工具分组。
 */
export function processTimelineSegments(
	rows: readonly ChatRow[],
	options: { hasFinalReply: boolean; running: boolean; language?: UiLanguage },
): ProcessTimelineEntry[] {
	const completed = options.hasFinalReply && !options.running;
	let lastTextIndex = -1;
	for (let i = rows.length - 1; i >= 0; i--) {
		if (isInlineText(rows[i]!)) { lastTextIndex = i; break; }
	}
	if (!completed && lastTextIndex < 0) return [...rows];
	// 纯问答只有一张独立思考卡时，无须再套一层相同的思考标题。
	if (!rows.some(row => row.kind === 'tool' || row.kind === 'tool-group' || row.kind === 'collaboration')) return [...rows];

	const entries: ProcessTimelineEntry[] = [];
	let pending: ChatRow[] = [];
	const flushSealed = () => {
		if (!pending.length) return;
		const segmentRows = flattenSegmentRows(pending);
		entries.push({
			kind: 'segment',
			id: `segment:${segmentRows[0].id}`,
			icon: dominantSegmentIcon(segmentRows),
			summary: summarizeProcessSegment(segmentRows, options.language),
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
		if (row.kind === 'notice' && !completed && index > lastTextIndex) flushOpen();
		else flushSealed();
		entries.push(row);
	}

	if (completed) flushSealed();
	else flushOpen();

	return entries;
}

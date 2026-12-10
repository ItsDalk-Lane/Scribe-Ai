import { obsidianSearchToolName } from '../tools/workspaceTools';
import type { Message, TaskRequest } from '../types';

/** The heading is the instruction. Subsequent lines are the records being retained. */
export function chatAcknowledgement(request: TaskRequest): string | undefined {
	if (request.refs.length || request.selection || request.target || request.intent || request.goalRound
		|| request.approvedPlanTaskId || request.conversationSource || request.subagentNotice
		|| request.skillMentions?.length || request.workspace?.mode === 'directory') return;
	const heading = request.instruction.trim().split(/\r?\n/u, 1)[0]!;
	const match = /[，,。；;]\s*(?:请)?(?:只|仅)(?:回复|回答)\s*[“「『"'](已记|已记录|已收到|已收|收到)[”」』"']\s*[。！!：:]?$/u.exec(heading);
	if (!match) return;
	const instruction = heading.slice(0, match.index).replace(/^(?:请\s*)?/u, '')
		.replace(/[，,、]\s*(?:后续|之后|以后|稍后)(?:再|一起)?(?:整理|核对|处理)$/u, '');
	const retain = /^(?:先)?(?:留存|保留|记下|记录|保存)(?:以下|下面|这段|这些|这份|本次|本轮)?(?:独立)?(?:工作|会议)?(?:记录|内容|信息|材料)$/u;
	const target = /^(?:(?:只|仅)?在)?(?:本次|当前|本)?(?:聊天|对话)(?:里|中|内)?\s*|(?:放在|在|到)(?:本次|当前|本)?(?:聊天|对话)(?:里|中|内)?$/gu;
	const action = instruction.replace(target, '').replace(/^把/u, '').trim();
	return retain.test(action) ? match[1] : undefined;
}

export function wantsOnlyTable(instruction: string): boolean {
	return /(?:^|[。！？\n，；,;])\s*(?:请\s*)?(?:只|仅)(?:交付|回复|输出|给出|返回)\s*(?:一张\s*)?(?:Markdown\s*)?表格(?:[。！？\n，；,;]|$)/iu.test(instruction);
}

function evidencedLines(messages: Message[]) {
	const notes = new Map<string, Map<string, number>>();
	for (const message of messages) {
		if (message.role !== 'tool' || message.toolName !== obsidianSearchToolName || message.isError !== false
			|| message.skipped || message.truncated || message.incomplete) continue;
		try {
			const page = JSON.parse(message.content) as { notes?: {
				path: string;
				fields?: { kind: string; matches: { bodyFirstLine?: number; lastLine: number; quote: string; truncated?: boolean }[] }[];
			}[] };
			for (const { path, fields } of page.notes ?? []) {
				const quotes = notes.get(path) ?? new Map<string, number>();
				for (const field of fields ?? []) {
					if (field.kind !== 'section') continue;
					for (const hit of field.matches) {
						if (hit.truncated || !Number.isSafeInteger(hit.bodyFirstLine) || hit.bodyFirstLine !== hit.lastLine) continue;
						const quote = hit.quote.split('\n').at(-1)?.trim();
						if (!quote) continue;
						const prior = quotes.get(quote);
						quotes.set(quote, prior === undefined || prior === hit.lastLine ? hit.lastLine : 0);
					}
				}
				if (quotes.size) notes.set(path, quotes);
			}
		} catch { /* Only structured source results can correct a citation. */ }
	}
	return notes;
}

const cellSeparator = /(?<!\\)\|/u;

function citeBodyLine(row: string, citations: ReturnType<typeof evidencedLines>): string {
	const cells = row.split(cellSeparator);
	const paths = new Set(cells.map(cell => {
		const text = cell.trim();
		return /^\[\[([^\]#\\]+)(?:#[^\]\\]+)?(?:\\\|[^\]]+)?\]\]$/u.exec(text)?.[1] ?? text.replace(/^`([^`]+)`$/u, '$1');
	}));
	const matches = [...paths].filter(path => citations.has(path));
	if (matches.length !== 1) return row;
	const quotes = citations.get(matches[0]!)!;
	return cells.map(cell => {
		for (const [quote, line] of quotes) {
			if (!line) continue;
			const literal = quote.replace(/[\\^$.*+?()[\]{}|]/gu, '\\$&');
			const citation = new RegExp(`(${literal}[\\x60”」』"]?)\\s*[(（]\\s*(?:第\\s*|L)?\\d+\\s*(?:[-–—至到]\\s*\\d+\\s*)?行?\\s*[)）]`, 'u');
			cell = cell.replace(citation, (_whole, original: string) => `${original}（第 ${line} 行）`);
		}
		return cell;
	}).join('|');
}

/** Keep complete GFM tables, with optional outer pipes and escaped pipes in cells. */
export function tableOnlyReply(text: string, messages: Message[]): string {
	const citations = evidencedLines(messages);
	const count = (line: string) => {
		const trimmed = line.trim().replace(/^\|/u, '').replace(/(?<!\\)\|$/u, '');
		return trimmed.split(cellSeparator).length;
	};
	const lines = text.split(/\r?\n/u);
	const tables: string[] = [];
	for (let i = 1; i < lines.length; i++) {
		const divider = lines[i]!.trim().replace(/^\|/u, '').replace(/\|$/u, '');
		const columns = count(lines[i]!);
		if (columns < 2 || count(lines[i - 1]!) !== columns
			|| !divider.split('|').every(cell => /^\s*:?-+:?\s*$/u.test(cell))) continue;
		const start = i - 1;
		while (i + 1 < lines.length && count(lines[i + 1]!) === columns) i++;
		if (i > start + 1) tables.push([...lines.slice(start, start + 2), ...lines.slice(start + 2, i + 1).map(row => citeBodyLine(row, citations))].join('\n'));
	}
	return tables.length ? tables.join('\n\n') : text;
}

import { COMPLETION_TUNING } from './settings';
import { back, blockHabit, forward, sentenceEnds } from './text';

export type CompletionMode = 'prose' | 'list' | 'quote' | 'table' | 'heading' | 'inline' | 'code' | 'unsupported';

export interface CompletionInput {
	doc: string;
	/** UTF-16 索引，窗口按码点截取。 */
	cursor: number;
	docVersion: number;
	/** 开启标题上下文时用作全局主题。 */
	title?: string;
}

export interface CompletionContext {
	mode: CompletionMode;
	prefix: string;
	suffix: string;
	lineBefore: string;
	lineAfter: string;
	suffixHead: string;
	prefixTrailingSpaceStripped: boolean;
	fence?: string;
	stop: string[];
	maxTokens: number;
	/** 步骤 6 用的块分隔符，已按文档习惯解析。 */
	blockSeparator: string;
}

const LIST_ITEM = /^(?:[-*+]|\d+[.)])[ \t]/u;
const HEADING = /^ {0,3}#{1,6}[ \t]/u;
const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/u;

interface Scan {
	mode: CompletionMode;
	fence?: string;
	fenceLine?: string;
	fenceLineStart?: number;
}

/** 一次本地扫描定出模式：frontmatter 与数学块不发请求，其次围栏内，再按行首标记。 */
function scan(doc: string, cursor: number, lineBefore: string, lineAfter: string): Scan {
	if (/^---[ \t]*(?:\n|$)/u.test(doc)) {
		const firstBreak = doc.indexOf('\n');
		const body = firstBreak < 0 ? '' : doc.slice(firstBreak + 1);
		const end = /^[ \t]*(?:---|\.\.\.)[ \t]*$/m.exec(body);
		if (end && cursor <= firstBreak + 1 + end.index + end[0].length) return { mode: 'unsupported' };
	}
	const before = doc.slice(0, cursor);
	if ((before.split('$$').length - 1) % 2 === 1) return { mode: 'unsupported' };

	let fence: string | undefined;
	let fenceLine: string | undefined;
	let fenceLineStart: number | undefined;
	let at = 0;
	for (const line of before.split('\n')) {
		const match = FENCE.exec(line);
		const run = match?.[1] ?? '';
		if (run) {
			const marker = run.charAt(0).repeat(3);
			if (!fence) {
				fence = marker;
				fenceLine = line;
				fenceLineStart = at;
			} else if (run.charAt(0) === fence.charAt(0) && run.length >= fence.length) {
				fence = undefined;
				fenceLine = undefined;
				fenceLineStart = undefined;
			}
		}
		at += line.length + 1;
	}
	// 光标所在行本身也可能是开栏行，此时光标已在块内。
	if (fence) return { mode: 'code', fence, fenceLine, fenceLineStart };

	const trimmed = lineBefore.replace(/^[ \t]+/u, '');
	if (HEADING.test(lineBefore)) return { mode: 'heading' };
	if (/\S/u.test(lineAfter)) return { mode: 'inline' };
	if (trimmed.startsWith('|')) return { mode: 'table' };
	if (trimmed.startsWith('>')) return { mode: 'quote' };
	if (LIST_ITEM.test(trimmed)) return { mode: 'list' };
	return { mode: 'prose' };
}

/** 前文起点对齐：在缩短不超过四成预算的范围内找段落起点，其次行首，都没有就用原始起点。 */
function alignStart(doc: string, cursor: number, rawStart: number): number {
	if (rawStart === 0) return 0;
	const limit = Math.min(cursor, rawStart + Math.floor(COMPLETION_TUNING.prefixMax * COMPLETION_TUNING.alignShrinkMax));
	let firstLine = -1;
	for (let i = rawStart + 1; i <= limit; i++) {
		if (doc[i - 1] !== '\n') continue;
		if (firstLine < 0) firstLine = i;
		const previousStart = doc.lastIndexOf('\n', i - 2) + 1;
		if (!doc.slice(previousStart, i - 1).trim()) return i;
	}
	return firstLine >= 0 ? firstLine : rawStart;
}

/** 后文只裁远端：空行 > 换行 > 句末标点，且不得裁掉同一行光标之后的内容。 */
function trimSuffix(head: string, overBudget: boolean): string {
	if (!overBudget) return head;
	const lineEnd = head.indexOf('\n');
	const sameLine = lineEnd < 0 ? head.length : lineEnd;
	const minCut = Math.max(Math.ceil(COMPLETION_TUNING.suffixMax * COMPLETION_TUNING.suffixMinCutRatio), sameLine);
	let blank = -1;
	for (const match of head.matchAll(/\n[ \t]*\n/gu)) blank = match.index + 1;
	const candidates = [blank, head.lastIndexOf('\n'), sentenceEnds(head).at(-1) ?? -1];
	const cut = candidates.find((position) => position >= minCut);
	return cut === undefined ? head : head.slice(0, cut);
}

/** 起点之前的标题层级路径，最多 3 级、总长不超过 200 字符。 */
function headingPath(doc: string, start: number, title: string | undefined): string {
	const chain: { level: number; text: string }[] = [];
	for (const match of doc.slice(0, start).matchAll(/^ {0,3}(#{1,6})[ \t]+(.*)$/gm)) {
		const level = (match[1] ?? '').length;
		while (chain.length && (chain[chain.length - 1]?.level ?? 0) >= level) chain.pop();
		chain.push({ level, text: (match[2] ?? '').trim() });
	}
	const lines = [...(title ? [`# ${title}`] : []), ...chain.slice(-3).map(({ level, text }) => '#'.repeat(level) + ' ' + text)];
	let kept = '';
	for (const line of lines) {
		if (kept.length + line.length + 1 > 200) break;
		kept += (kept ? '\n' : '') + line;
	}
	return kept ? kept + '\n\n' : '';
}

const LIMITS: Record<Exclude<CompletionMode, 'unsupported' | 'code'>, { stop: string[]; maxTokens: number }> = {
	prose: { stop: ['\n\n'], maxTokens: 160 },
	list: { stop: ['\n\n'], maxTokens: 160 },
	quote: { stop: ['\n\n'], maxTokens: 160 },
	table: { stop: ['\n\n'], maxTokens: 160 },
	heading: { stop: ['\n'], maxTokens: 48 },
	inline: { stop: ['\n'], maxTokens: 64 },
};

/** 本地计算实际发送的前后文；返回 null 表示该位置不支持补全。 */
export function analyzeContext(input: CompletionInput, options: { includeHeadingContext?: boolean } = {}): CompletionContext | null {
	const { doc, cursor } = input;
	if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > doc.length) return null;
	const lineStart = doc.lastIndexOf('\n', cursor - 1) + 1;
	const nextBreak = doc.indexOf('\n', cursor);
	const lineEnd = nextBreak < 0 ? doc.length : nextBreak;
	const lineBefore = doc.slice(lineStart, cursor);
	const lineAfter = doc.slice(cursor, lineEnd);
	const found = scan(doc, cursor, lineBefore, lineAfter);
	if (found.mode === 'unsupported') return null;

	const rawStart = back(doc, cursor, COMPLETION_TUNING.prefixMax);
	let start = alignStart(doc, cursor, rawStart);
	let prepended = '';
	if (found.mode === 'code' && found.fenceLineStart !== undefined && found.fenceLineStart < start) {
		if (cursor - found.fenceLineStart <= COMPLETION_TUNING.fenceExtendMax) start = found.fenceLineStart;
		else prepended = (found.fenceLine ?? '') + '\n';
	}
	let prefix = doc.slice(start, cursor);
	// 只去掉行尾空格，缩进携带结构信息不能动。
	const stripped = /\S/u.test(lineBefore) && /[ \t]+$/u.test(lineBefore);
	if (stripped) prefix = prefix.replace(/[ \t]+$/u, '');
	if (options.includeHeadingContext && start > 0 && found.mode !== 'code') {
		prepended = headingPath(doc, start, input.title) + prepended;
	}
	prefix = prepended + prefix;

	const headEnd = forward(doc, cursor, COMPLETION_TUNING.suffixMax);
	const suffixHead = doc.slice(cursor, headEnd);
	const limits = found.mode === 'code'
		? { stop: [found.fence ?? '```'], maxTokens: 160 }
		: LIMITS[found.mode];
	return {
		mode: found.mode,
		prefix,
		suffix: trimSuffix(suffixHead, headEnd < doc.length),
		lineBefore,
		lineAfter,
		suffixHead,
		prefixTrailingSpaceStripped: stripped,
		...(found.fence && { fence: found.fence }),
		stop: limits.stop,
		maxTokens: limits.maxTokens,
		blockSeparator: blockHabit(doc),
	};
}

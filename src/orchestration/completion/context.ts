import type { TextFormat } from '../../textFormat';
import { COMPLETION_TUNING } from './settings';
import { back, forward, sentenceEnds } from './text';
import { noteLines } from './evidence';

export type CompletionMode = 'prose' | 'list' | 'quote' | 'table' | 'heading' | 'inline' | 'code' | 'unsupported';

export interface CompletionInput {
	format?: TextFormat;
	doc: string;
	/** UTF-16 索引，窗口按码点截取。 */
	cursor: number;
	docVersion: number;
	automatic?: boolean;
	/** 开启标题上下文时用作全局主题。 */
	title?: string;
}

export interface CompletionContext {
	format?: TextFormat;
	mode: CompletionMode;
	prefix: string;
	suffix: string;
	lineBefore: string;
	lineAfter: string;
	suffixHead: string;
	fence?: string;
	stop: string[];
	maxTokens: number;
	knownContinuation?: string;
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

/** 仅附带同节内有唯一原句可接续的证据，避免把相似但无关的段落拼进前文。 */
function supplementalPrefix(input: CompletionInput, start: number, lineBefore: string, mode: CompletionMode): { text: string; sentence?: string } {
	const { doc, cursor, title } = input;
	const noteTitle = title?.replace(/[\r\n]+/gu, ' ').trim();
	const chain: { level: number; text: string; start: number }[] = [];
	const cue = lineBefore.trimStart();
	const seek = (mode === 'prose' || mode === 'inline') && cue.length <= 80 &&
		(/\p{Script=Han}/u.test(cue) ? (cue.match(/\p{Script=Han}/gu)?.length ?? 0) >= 6 : /(?:[a-z]+[^a-z]+){2}[a-z]+/iu.test(cue));
	let evidence: string | undefined;
	let ambiguous = false;
	let earlier = false;
	for (const line of noteLines(doc.slice(0, cursor - lineBefore.length))) {
		if (line.heading) {
			const level = (line.heading[1] ?? '').length;
			while ((chain.at(-1)?.level ?? 0) >= level) chain.pop();
			chain.push({ level, text: (line.heading[2] ?? '').trim(), start: line.start });
			evidence = undefined;
			ambiguous = false;
			earlier = false;
		} else if (seek && line.start >= cursor - COMPLETION_TUNING.evidenceDistance) {
			const head = line.text.trimStart().slice(0, 161);
			if (!head.startsWith(cue)) continue;
			const end = sentenceEnds(head)[0];
			if (end === undefined || end <= cue.length || end > 160) continue;
			const sentence = head.slice(0, end);
			if (evidence !== undefined && evidence !== sentence) ambiguous = true;
			evidence = sentence;
			earlier = line.start + line.text.length <= start;
		}
	}
	const lines = chain.slice(-3).filter((row) => row.start < start).map(({ level, text }) => '#'.repeat(level) + ' ' + text);
	const root = chain.find(({ level }) => level === 1);
	if (noteTitle && (mode === 'prose' || mode === 'inline') && (!root || (root.start < start && root.text !== noteTitle))) {
		lines.unshift(`# ${noteTitle}`);
	}
	let headings = '';
	for (const line of lines) {
		if (headings.length + line.length + 1 <= 200) headings += line + '\n';
	}
	const sentence = ambiguous ? undefined : evidence;
	return { text: (headings ? headings + '\n' : '') + (earlier && sentence ? sentence + '\n\n' : ''), sentence };
}

const LIMITS: Record<Exclude<CompletionMode, 'unsupported' | 'code'>, { stop: string[]; maxTokens: number }> = {
	prose: { stop: ['\n'], maxTokens: 56 },
	list: { stop: ['\n'], maxTokens: 40 },
	quote: { stop: ['\n'], maxTokens: 48 },
	table: { stop: ['\n'], maxTokens: 48 },
	heading: { stop: ['\n'], maxTokens: 32 },
	inline: { stop: ['\n'], maxTokens: 40 },
};

/** 本地计算实际发送的前后文；返回 null 表示该位置不支持补全。 */
export function analyzeContext(input: CompletionInput, options: { includeHeadingContext?: boolean } = {}): CompletionContext | null {
	const { doc, cursor } = input;
	if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > doc.length) return null;
	const lineStart = cursor > 0 ? doc.lastIndexOf('\n', cursor - 1) + 1 : 0;
	const nextBreak = doc.indexOf('\n', cursor);
	const lineEnd = nextBreak < 0 ? doc.length : nextBreak;
	const lineBefore = doc.slice(lineStart, cursor);
	const lineAfter = doc.slice(cursor, lineEnd);
	// 原生编辑器也可以承载普通文本和整份源码，不能把 YAML 文档头、注释等当作笔记标记。
	const format = input.format?.kind === 'markdown' ? undefined : input.format;
	const found: Scan = format?.kind === 'code' ? { mode: 'code' }
		: format ? { mode: /\S/u.test(lineAfter) ? 'inline' : 'prose' }
		: scan(doc, cursor, lineBefore, lineAfter);
	if (found.mode === 'unsupported') return null;

	const rawStart = back(doc, cursor, COMPLETION_TUNING.prefixMax);
	let start = alignStart(doc, cursor, rawStart);
	let prepended = '';
	let knownContinuation: string | undefined;
	if (found.mode === 'code' && found.fenceLineStart !== undefined && found.fenceLineStart < start) {
		if (cursor - found.fenceLineStart <= COMPLETION_TUNING.fenceExtendMax) start = found.fenceLineStart;
		else prepended = (found.fenceLine ?? '') + '\n';
	}
	if (!format && options.includeHeadingContext && found.mode !== 'code' && doc.slice(start, cursor).trim()) {
		const { text, sentence } = supplementalPrefix(input, start, lineBefore, found.mode);
		prepended = text;
		// 两侧原文均能精确对齐同一个已有句子时，直接补中间缺字。
		if (sentence && /[。！？.!?]\s*$/u.test(lineAfter) && sentence.endsWith(lineAfter.trimEnd())) {
			knownContinuation = sentence.slice(lineBefore.trimStart().length, sentence.length - lineAfter.trimEnd().length);
		}
		if (prepended) {
			const remaining = COMPLETION_TUNING.prefixMax - [...prepended].length;
			start = Math.max(start, back(doc, cursor, remaining));
		}
	}
	const prefix = prepended + doc.slice(start, cursor);

	const headEnd = forward(doc, cursor, COMPLETION_TUNING.suffixMax);
	const suffixHead = doc.slice(cursor, headEnd);
	const limits = found.mode === 'code'
		? { stop: [found.fence ?? '```'], maxTokens: 96 }
		: LIMITS[found.mode];
	return {
		mode: found.mode,
		...(format && { format }),
		prefix,
		suffix: trimSuffix(suffixHead, headEnd < doc.length),
		lineBefore,
		lineAfter,
		suffixHead,
		...(found.fence && { fence: found.fence }),
		stop: limits.stop,
		maxTokens: limits.maxTokens,
		...(knownContinuation?.trim() && { knownContinuation }),
	};
}

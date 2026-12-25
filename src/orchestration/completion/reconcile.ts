import type { CompletionContext } from './context';
import { COMPLETION_TUNING } from './settings';
import { clauseEnds, sentenceEnds, unpaired } from './text';

export type DiscardReason =
	| 'unsupported' | 'circuit_open' | 'aborted' | 'timeout' | 'http_error'
	| 'finish_reason' | 'empty' | 'no_boundary' | 'unbalanced_markdown'
	| 'unclosed_fence' | 'duplicate_suffix' | 'block_conflict' | 'stale' | 'unverified_fact';

export interface RawFim {
	text: string;
	finishReason: string | null;
}

type Outcome = { text: string } | { discard: DiscardReason };
const CONTROL_TOKEN = /<｜[^｜]*｜>/u;
const FENCE_LINE = /^ {0,3}(?:`{3,}|~{3,})/u;
const CLOSING_ONLY = /^[\])）】》」』”’*_~=`$。！？，；：、.!?,;:-]+$/u;
const PUNCTUATION = '[。！？，；：、.!?,;:]';
const LEADING_PUNCTUATION = new RegExp('^' + PUNCTUATION, 'u');
const TRAILING_PUNCTUATION = new RegExp(PUNCTUATION + '+[ \\t]*$', 'u');
const LIST_ITEM = /^([ \t]*)(?:[-*+]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/u;
const BLOCK_MARKER = /^ {0,3}(#{1,6}[ \t]+|(?:[-*+]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?|>[ \t]*|`{3,}|~{3,})/u;
/** 用户刚敲下的半个标记，可能还没补空格。 */
const TYPED_MARKER = /^(#{1,6}|(?:[-*+]|\d+[.)])(?:[ \t]+\[[ xX]\])?|>)$/u;
const MAX_PROSE_CHARS = 120;

const markerKind = (marker: string): string => {
	if (marker.startsWith('#')) return 'heading';
	if (marker.startsWith('>')) return 'quote';
	return /^\d/u.test(marker) ? 'ordered' : 'list';
};

/** 步骤 2：length 时按模式回退到最后一个安全边界。 */
function lengthFallback(text: string, ctx: CompletionContext, clauseFallback: boolean): Outcome {
	if (ctx.mode === 'heading' || ctx.mode === 'inline') return { discard: 'no_boundary' };
	const newlineOnly = ctx.mode === 'table' || ctx.mode === 'code';
	const candidates: number[] = [];
	for (let i = 0; i < text.length; i++) if (text[i] === '\n') candidates.push(i + 1);
	if (!newlineOnly) {
		candidates.push(...sentenceEnds(text));
		if (clauseFallback) candidates.push(...clauseEnds(text));
	}
	const cut = candidates.length ? Math.max(...candidates) : -1;
	return cut > 0 ? { text: text.slice(0, cut) } : { discard: 'no_boundary' };
}

/** 剥掉补全开头对前文末尾的复述，包括整段原样回显。 */
function stripRepeat(text: string, prefix: string): string {
	const candidate = text.trimStart();
	const previous = prefix.trimEnd();
	if (/^\p{Script=Han}{2}$/u.test(candidate.trimEnd()) && previous.endsWith(candidate.trimEnd())) return '';
	const max = Math.min(previous.length, candidate.length);
	for (let length = max; length >= COMPLETION_TUNING.minRepeat; length--) {
		if (candidate.startsWith(previous.slice(-length))) return candidate.slice(length);
	}
	return text;
}

/** 步骤 4：与后文去重。重叠剥离、重写检测、包含检测。 */
function dedupe(text: string, ctx: CompletionContext): Outcome {
	let result = text;
	const head = ctx.suffixHead;
	const compare = result.trimEnd();
	const maxOverlap = Math.min(compare.length, head.length);
	for (let length = maxOverlap; length >= 1; length--) {
		const tail = compare.slice(-length);
		if (tail !== head.slice(0, length)) continue;
		if (length >= COMPLETION_TUNING.minOverlap || /^\p{Script=Han}{2}$/u.test(tail) || CLOSING_ONLY.test(tail)) {
			result = compare.slice(0, -length);
		}
		break;
	}
	const rewritten = [...head.replace(/^\s+/u, '')].slice(0, 10).join('');
	if ([...rewritten].length >= 6) {
		const at = result.indexOf(rewritten);
		if (at >= 0) result = result.slice(0, at);
	}
	const candidate = result.trim();
	if (!candidate || ([...candidate].length >= 4 && head.trimStart().startsWith(candidate))) return { discard: 'duplicate_suffix' };
	return { text: result };
}

/** 步骤 5 的回退边界：句末、分句、空白，从后往前。 */
function earlierBoundaries(text: string): number[] {
	const positions = new Set<number>([...sentenceEnds(text), ...clauseEnds(text)]);
	for (let i = 0; i < text.length; i++) if (/\s/u.test(text.charAt(i))) positions.add(i);
	return [...positions].sort((a, b) => b - a);
}

/** 步骤 5：围栏与行内标记完整性。补全不能新增未闭合的标记。 */
function integrity(text: string, ctx: CompletionContext): Outcome {
	if (ctx.format || ctx.mode === 'code') return { text };
	if (FENCE_LINE.test(text)) return { discard: 'unclosed_fence' };
	const ceiling = unpaired(ctx.lineBefore + ctx.lineAfter);
	if (unpaired(ctx.lineBefore + text + ctx.lineAfter) <= ceiling) return { text };
	for (const cut of earlierBoundaries(text)) {
		const shorter = text.slice(0, cut).trimEnd();
		if (!shorter) continue;
		if (unpaired(ctx.lineBefore + shorter + ctx.lineAfter) <= ceiling) return { text: shorter };
	}
	return { discard: 'unbalanced_markdown' };
}

function repeatsListItem(text: string, ctx: CompletionContext): boolean {
	const line = ctx.lineBefore + text + ctx.lineAfter;
	const marker = LIST_ITEM.exec(line);
	if (!marker) return false;
	const item = line.slice(marker[0].length).trim();
	if (!item) return false;
	const before = ctx.prefix.split(/\n[ \t]*\n/u).at(-1)?.split('\n').slice(0, -1) ?? [];
	const after = ctx.suffixHead.split(/\n[ \t]*\n/u, 1)[0]?.split('\n').slice(1) ?? [];
	return [...before, ...after].some((other) => {
		const prefix = LIST_ITEM.exec(other);
		return prefix && prefix[1] === marker[1] && other.slice(prefix[0].length).trim() === item;
	});
}

/** 保留光标所在的句子或条目，拒绝把行中缺口扩成新块。 */
function writingUnit(text: string, ctx: CompletionContext): Outcome {
	if (ctx.format || ctx.mode === 'code') return { text };
	if (/^\s*<br\s*\/?>\s*$/iu.test(text)) return { discard: 'block_conflict' };
	const marker = BLOCK_MARKER.exec(text);
	if (marker && ctx.lineBefore.trim() && !FENCE_LINE.test(text)) {
		const typed = TYPED_MARKER.exec(ctx.lineBefore.trim())?.[1];
		if (!typed || /\S/u.test(ctx.lineAfter) || markerKind(typed) !== markerKind(marker[1] ?? '')) {
			return { discard: 'block_conflict' };
		}
		const space = /[ \t]$/u.test(ctx.lineBefore) ? '' : ' ';
		text = space + text.slice(marker[0].length).trimStart();
	}

	if (ctx.mode === 'prose' || ctx.mode === 'list' || ctx.mode === 'quote') {
		const end = sentenceEnds(text)[0];
		if (end !== undefined) text = text.slice(0, end);
	}
	const right = ctx.lineAfter.trimStart();
	if (ctx.mode === 'inline') {
		const left = ctx.lineBefore.trimEnd();
		const endsSentence = sentenceEnds(left).at(-1) === left.length;
		const breaksSentence = /^[\p{L}\p{N}]/u.test(right) && /[\p{L}\p{N}]/u.test(text) && sentenceEnds(text).length > 0;
		const splitsWord = /[\p{Script=Latin}\d]$/u.test(ctx.lineBefore) && /^[\p{Script=Latin}\d]/u.test(ctx.lineAfter);
		if ((breaksSentence && !endsSentence) || (splitsWord && /\s/u.test(text))) return { discard: 'block_conflict' };
	}
	if (right && LEADING_PUNCTUATION.test(right)) text = text.replace(TRAILING_PUNCTUATION, '');
	if ([...text].length > MAX_PROSE_CHARS) return { discard: 'no_boundary' };
	return { text };
}

/** 纯函数：把模型原始响应修到可以直接插入文档，或者给出丢弃原因。 */
export function reconcile(raw: RawFim, ctx: CompletionContext, options: { clauseFallback?: boolean } = {}): Outcome {
	// 步骤 0：只有 stop 与 length 的文本可信。
	if (raw.finishReason !== 'stop' && raw.finishReason !== 'length') return { discard: 'finish_reason' };
	if (!raw.text) return { discard: 'empty' };

	// 清除残留停止串。光标在空行时允许模型先回一个换行。
	let text = raw.text.replace(/\r\n?/gu, '\n');
	if (ctx.format?.kind === 'code') {
		// 聊天模型偶尔给代码套上围栏。只处理开头的包装，保留正文缩进。
		text = text.replace(/^```[^\n]*\n/u, '').replace(/\n```[ \t]*$/u, '');
		if (/^[ \t]+$/u.test(ctx.lineBefore) && text.startsWith(ctx.lineBefore)) text = text.slice(ctx.lineBefore.length);
	}
	if (!ctx.lineBefore) text = text.replace(/^\n+/u, '');
	const control = CONTROL_TOKEN.exec(text);
	if (control) text = text.slice(0, control.index);
	const firstLine = ctx.mode === 'code' ? -1 : text.indexOf('\n');
	for (const stop of ctx.stop) {
		const at = text.indexOf(stop);
		if (at >= 0) text = text.slice(0, at);
	}

	// 步骤 2：length 回退裁剪。
	if (raw.finishReason === 'length' && firstLine < 0) {
		const fallback = lengthFallback(text, ctx, options.clauseFallback === true);
		if ('discard' in fallback) return fallback;
		text = fallback.text;
	}

	// 比较用的空白可以忽略，真正插入时保留分隔英文词或代码的空格。
	text = stripRepeat(text, ctx.prefix);
	if (ctx.mode !== 'code' && /[ \t]$/u.test(ctx.lineBefore)) text = text.replace(/^[ \t]+/u, '');
	if (!text.trim()) return { discard: 'empty' };

	// 步骤 4：与后文去重。
	const deduped = dedupe(text, ctx);
	if ('discard' in deduped) return deduped;
	text = deduped.text;

	const unit = writingUnit(text, ctx);
	if ('discard' in unit) return unit;
	const joined = /^\S/u.test(ctx.lineAfter) ? unit.text : unit.text.trimEnd();
	if (!joined.trim()) return { discard: 'empty' };
	if (ctx.mode === 'list' && repeatsListItem(joined, ctx)) return { discard: 'duplicate_suffix' };
	return integrity(joined, ctx);
}

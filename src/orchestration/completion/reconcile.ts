import type { CompletionContext } from './context';
import { COMPLETION_TUNING } from './settings';
import { clauseEnds, sentenceEnds, unpaired } from './text';

export type DiscardReason =
	| 'unsupported' | 'circuit_open' | 'aborted' | 'timeout' | 'http_error'
	| 'finish_reason' | 'empty' | 'no_boundary' | 'unbalanced_markdown'
	| 'unclosed_fence' | 'duplicate_suffix' | 'block_conflict' | 'stale';

export interface RawFim {
	text: string;
	finishReason: string | null;
}

type Outcome = { text: string } | { discard: DiscardReason };
type Step = { text: string; truncated: boolean } | { discard: DiscardReason };

const CONTROL_TOKEN = /<｜[^｜]*｜>/u;
const FENCE_LINE = /^ {0,3}(?:`{3,}|~{3,})/u;
const CLOSING_ONLY = /^[\])）】》」』”’*_~=`$。！？，；：、.!?,;:-]+$/u;
const QUOTE_PREFIX = /^[ \t]*(?:>[ \t]*)+/u;
const LIST_ITEM = /^([ \t]*)([-*+]|\d{1,3}[.)])[ \t]+/u;
const BLOCK_MARKER = /^ {0,3}(#{1,6}[ \t]|[-*+][ \t]|\d{1,3}[.)][ \t]|>|`{3,}|~{3,})/u;
/** 用户刚敲下的半个标记，可能还没补空格。 */
const TYPED_MARKER = /^(#{1,6}|[-*+]|\d{1,3}[.)]|>|`{3,}|~{3,})$/u;

const markerKind = (marker: string): string => {
	if (marker.startsWith('#')) return 'heading';
	if (marker.startsWith('>')) return 'quote';
	if (/^[`~]/u.test(marker)) return 'fence';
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

/** 步骤 3.5：剥掉补全开头对前文末尾的复述。 */
function stripRepeat(text: string, prefix: string): string {
	const max = Math.min(prefix.length, text.length - 1);
	for (let length = max; length >= COMPLETION_TUNING.minRepeat; length--) {
		if (text.startsWith(prefix.slice(-length))) return text.slice(length);
	}
	return text;
}

/** 步骤 4：与后文去重。重叠剥离、重写检测、包含检测。 */
function dedupe(text: string, ctx: CompletionContext): Outcome {
	let result = text;
	const head = ctx.suffixHead;
	const maxOverlap = Math.min(result.length, head.length);
	for (let length = maxOverlap; length >= 1; length--) {
		const tail = result.slice(-length);
		if (tail !== head.slice(0, length)) continue;
		if (length >= COMPLETION_TUNING.minOverlap || CLOSING_ONLY.test(tail)) result = result.slice(0, -length);
		break;
	}
	const rewritten = [...head.replace(/^\s+/u, '')].slice(0, 10).join('');
	if ([...rewritten].length >= 6) {
		const at = result.indexOf(rewritten);
		if (at >= 0) result = result.slice(0, at);
	}
	if (!result.trim()) return { discard: 'duplicate_suffix' };
	if ([...result].length >= 4 && head.includes(result)) return { discard: 'duplicate_suffix' };
	return { text: result.trimEnd() };
}

/** 步骤 5 的回退边界：句末、分句、空白，从后往前。 */
function earlierBoundaries(text: string): number[] {
	const positions = new Set<number>([...sentenceEnds(text), ...clauseEnds(text)]);
	for (let i = 0; i < text.length; i++) if (/\s/u.test(text.charAt(i))) positions.add(i);
	return [...positions].sort((a, b) => b - a);
}

/** 步骤 5：围栏与行内标记完整性。补全不能新增未闭合的标记。 */
function integrity(text: string, ctx: CompletionContext): Step {
	let result = text;
	let truncated = false;
	const fenceLines = result.split('\n').filter((line) => FENCE_LINE.test(line)).length;
	if (ctx.mode === 'code') {
		const at = result.split('\n').findIndex((line) => FENCE_LINE.test(line));
		if (at >= 0) {
			result = result.split('\n').slice(0, at).join('\n').trimEnd();
			truncated = true;
		}
	} else if (['prose', 'list', 'quote'].includes(ctx.mode) && fenceLines % 2 === 1) {
		return { discard: 'unclosed_fence' };
	}
	const ceiling = unpaired(ctx.lineBefore + ctx.lineAfter);
	if (unpaired(ctx.lineBefore + result + ctx.lineAfter) <= ceiling) return { text: result, truncated };
	for (const cut of earlierBoundaries(result)) {
		const shorter = result.slice(0, cut).trimEnd();
		if (!shorter) continue;
		if (unpaired(ctx.lineBefore + shorter + ctx.lineAfter) <= ceiling) return { text: shorter, truncated: true };
	}
	return { discard: 'unbalanced_markdown' };
}

/** 步骤 6.5：多行结构校验，遇到不合格行就在其前截断。 */
function structureCut(text: string, ctx: CompletionContext): { text: string; truncated: boolean } {
	const lines = text.split('\n');
	if (lines.length < 2) return { text, truncated: false };
	const quote = ctx.lineBefore.match(QUOTE_PREFIX)?.[0];
	const list = ctx.lineBefore.match(LIST_ITEM);
	const baseIndent = (list?.[1] ?? '').length;
	const contentColumn = list ? baseIndent + (list[2] ?? '').length + 1 : 0;
	let keep = lines.length;
	for (let i = 1; i < lines.length; i++) {
		const line = lines[i] ?? '';
		if (!line.trim()) continue;
		if (ctx.mode === 'quote' && quote && !line.startsWith(quote)) { keep = i; break; }
		if (ctx.mode === 'table' && !line.trimStart().startsWith('|')) { keep = i; break; }
		if (ctx.mode === 'list' && list) {
			const item = line.match(LIST_ITEM);
			const indent = line.match(/^[ \t]*/u)?.[0].length ?? 0;
			if (!item && indent < contentColumn) { keep = i; break; }
			if (item && (item[1] ?? '').length < baseIndent) { keep = i; break; }
		}
	}
	return keep === lines.length
		? { text, truncated: false }
		: { text: lines.slice(0, keep).join('\n').trimEnd(), truncated: true };
}

/** 步骤 6：块级标记与前后文的衔接。 */
function blocks(text: string, ctx: CompletionContext): Step {
	const marker = text.match(BLOCK_MARKER)?.[1];
	let result = text;
	if (marker) {
		if (/\S/u.test(ctx.lineAfter)) return { discard: 'block_conflict' };
		const kind = markerKind(marker);
		const typed = ctx.lineBefore.trim();
		const typedMarker = typed.match(TYPED_MARKER)?.[1];
		if (typedMarker) {
			if (markerKind(typedMarker) !== kind) return { discard: 'block_conflict' };
			result = text.slice(marker.length).replace(/^ /u, '');
		} else if (typed) {
			const indent = ctx.lineBefore.match(/^[ \t]*/u)?.[0] ?? '';
			const quote = ctx.lineBefore.match(QUOTE_PREFIX)?.[0];
			const sibling = kind === 'list' || kind === 'ordered';
			// 引用前缀本身就是标记，补全自带的那份要去掉，避免叠成嵌套引用。
			result = sibling && ctx.lineBefore.match(LIST_ITEM) ? '\n' + indent + text
				: kind === 'quote' && quote ? '\n' + quote + text.replace(/^ {0,3}>[ \t]?/u, '')
					: ctx.blockSeparator + text;
		}
	}
	const cut = structureCut(result, ctx);
	return { text: cut.text, truncated: cut.truncated };
}

/** 步骤 7：同一句子出现两次以上时在第二次出现前截断。 */
function dropRepeatedSentence(text: string): string {
	const bounds = [...new Set([0, ...sentenceEnds(text), text.length])].sort((a, b) => a - b);
	for (let i = 0; i < bounds.length - 1; i++) {
		const from = bounds[i] ?? 0;
		const sentence = text.slice(from, bounds[i + 1] ?? text.length);
		if ([...sentence.trim()].length < COMPLETION_TUNING.repeatSentenceMin) continue;
		const again = text.indexOf(sentence, from + sentence.length);
		if (again >= 0) return text.slice(0, again).trimEnd();
	}
	return text;
}

/** 纯函数：把模型原始响应修到可以直接插入文档，或者给出丢弃原因。 */
export function reconcile(raw: RawFim, ctx: CompletionContext, options: { clauseFallback?: boolean } = {}): Outcome {
	// 步骤 0：只有 stop 与 length 的文本可信。
	if (raw.finishReason !== 'stop' && raw.finishReason !== 'length') return { discard: 'finish_reason' };
	if (!raw.text) return { discard: 'empty' };

	// 步骤 1：清理回车、残留停止串和模型控制标记。
	let text = raw.text.replace(/\r/gu, '');
	for (const stop of ctx.stop) {
		const at = text.indexOf(stop);
		if (at >= 0) text = text.slice(0, at);
	}
	const control = CONTROL_TOKEN.exec(text);
	if (control) text = text.slice(0, control.index);

	// 步骤 2：length 回退裁剪。
	if (raw.finishReason === 'length') {
		const fallback = lengthFallback(text, ctx, options.clauseFallback === true);
		if ('discard' in fallback) return fallback;
		text = fallback.text;
	}

	// 步骤 3：接缝规范化。
	if (ctx.prefixTrailingSpaceStripped || /[ \t]$/u.test(ctx.lineBefore)) text = text.replace(/^[ \t]+/u, '');
	if (!ctx.lineBefore) text = text.replace(/^\n+/u, '');
	text = text.trimEnd();
	text = stripRepeat(text, ctx.prefix);
	if (!text.trim()) return { discard: 'empty' };

	// 步骤 4：与后文去重。
	const deduped = dedupe(text, ctx);
	if ('discard' in deduped) return deduped;
	text = deduped.text;

	// 步骤 5 与 6：结构截断后回到完整性检查，最多两轮。
	for (let round = 0; ; round++) {
		const checked = integrity(text, ctx);
		if ('discard' in checked) return checked;
		const joined = blocks(checked.text, ctx);
		if ('discard' in joined) return joined;
		text = joined.text;
		if (!joined.truncated || round >= 1) break;
	}

	// 步骤 7：终态。
	if (!text.trim()) return { discard: 'empty' };
	text = dropRepeatedSentence(text);
	return text.trim() ? { text } : { discard: 'empty' };
}

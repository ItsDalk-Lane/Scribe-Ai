import { markdownText } from '../../textFormat';
import { createHash } from 'node:crypto';
import type { ChangeDesc } from '@codemirror/state';
import type { Annotation } from './model';

/** 引文前后各保存多少个字符 */
export const contextLength = 40;
/** 核对前后文时，只比较紧挨引文的这一段 */
const anchorLength = 16;
/** 相似度达到它算小改动并跟随，否则算失联 */
export const followAt = 0.5;
/** 唯一一处引文的前后文都低于它，算完全对不上 */
const contraryAt = 0.3;
/** 多处引文时，最高分的领先幅度 */
const leadAt = 0.2;
const kindOrder = { comment: 0, remark: 1 };

export interface TextRange { from: number; to: number }
export interface Placement extends TextRange { record: Annotation; lost?: true; fuzzy?: true }
interface Match extends TextRange { how: 'position' | 'search' | 'fuzzy'; score: number }
type Locator = Pick<Annotation, 'quote' | 'before' | 'after' | 'from' | 'to' | 'repeatCount'>;

export function overlaps(a: TextRange, b: TextRange): boolean {
	return a.from < b.to && b.from < a.to;
}

/** 两个文字的相似度，0 到 1。短文字按改动了多少个字算，改一个错字仍算小改动；长文字按相邻两字为一组比较。 */
export function similarity(a: string, b: string): number {
	if (a === b) return 1;
	if (!a.length || !b.length) return 0;
	if (a.length <= 40 && b.length <= 40) {
		let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
		for (let i = 1; i <= a.length; i++) {
			const current = [i];
			for (let j = 1; j <= b.length; j++) {
				current[j] = Math.min(previous[j]! + 1, current[j - 1]! + 1, previous[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
			}
			previous = current;
		}
		return 1 - previous[b.length]! / Math.max(a.length, b.length);
	}
	const counts = new Map<string, number>();
	let total = 0, common = 0, other = 0;
	for (let i = 0; i + 1 < a.length; i++) {
		const gram = a.slice(i, i + 2);
		counts.set(gram, (counts.get(gram) ?? 0) + 1);
		total++;
	}
	for (let i = 0; i + 1 < b.length; i++) {
		const gram = b.slice(i, i + 2);
		other++;
		const count = counts.get(gram);
		if (count) { common++; counts.set(gram, count - 1); }
	}
	return 2 * common / (total + other);
}

/** 选区首尾的空白不计入批注范围。 */
export function trimRange(doc: string, from: number, to: number): TextRange {
	const blank = (character: string | undefined) => Boolean(character && /\s/u.test(character));
	from = Math.max(0, from);
	to = Math.min(doc.length, to);
	while (from < to && blank(doc[from])) from++;
	while (to > from && blank(doc[to - 1])) to--;
	return { from, to };
}

export function contextOf(doc: string, from: number, to: number) {
	return { before: doc.slice(Math.max(0, from - contextLength), from), after: doc.slice(to, Math.min(doc.length, to + contextLength)) };
}

function occurrences(text: string, quote: string): number[] | undefined {
	const found: number[] = [];
	for (let at = text.indexOf(quote); at >= 0; at = text.indexOf(quote, at + 1)) {
		if (found.length === 200) return undefined;
		found.push(at);
	}
	return found;
}

export function repeatedQuote(doc: string, quote: string): number | undefined {
	if (!quote) return undefined;
	const count = occurrences(doc, quote)?.length ?? 201;
	return count > 1 ? count : undefined;
}

/** 前文取末尾、后文取开头各一段来比较，两侧取一样长；没有存下这一侧时不参与判断。 */
function contextScores(text: string, from: number, to: number, record: Locator) {
	const side = (expected: string, actual: string, tail: boolean) => {
		if (!expected) return undefined;
		const length = Math.min(expected.length, anchorLength);
		return similarity(tail ? expected.slice(-length) : expected.slice(0, length), tail ? actual.slice(-length) : actual.slice(0, length));
	};
	return {
		before: side(record.before, text.slice(Math.max(0, from - contextLength), from), true),
		after: side(record.after, text.slice(to, Math.min(text.length, to + contextLength)), false),
	};
}

/** 所在的标题小节：从前一个标题行到下一个同级或更高级的标题行。没有标题时是整篇。 */
export function sectionAround(text: string, position: number): TextRange {
	const headings: { level: number; from: number }[] = [];
	for (const match of text.matchAll(/^(#{1,6})[ \t]+\S.*$/gmu)) headings.push({ level: match[1]!.length, from: match.index });
	let start: (typeof headings)[number] | undefined;
	for (const heading of headings) {
		if (heading.from > position) break;
		start = heading;
	}
	if (!start) return { from: 0, to: text.length };
	const next = headings.find(heading => heading.from > start.from && heading.level <= start.level);
	return { from: start.from, to: next?.from ?? text.length };
}

/** 模糊匹配：引文找不到时，按引文首尾的文字找近似段落，依次在旧位置附近、所在小节、整篇里找。 */
function fuzzy(text: string, record: Locator): Match | undefined {
	const { quote } = record;
	const anchors: [string, number][] = quote.length >= 4 ? [[quote.slice(0, 2), 0], [quote.slice(-2), quote.length - 2]] : [[quote, 0]];
	const regions: TextRange[] = [
		{ from: Math.max(0, record.from - contextLength - quote.length - 60), to: Math.min(text.length, record.to + contextLength + 60) },
		sectionAround(text, record.from),
		{ from: 0, to: text.length },
	];
	const slack = quote.length <= 40 ? 8 : Math.ceil(quote.length / 5);
	// 长度从原长向两侧展开，得分相同时取最接近原长的那一段。
	const lengths = Array.from({ length: slack * 2 + 1 }, (_, index) => {
		const step = Math.ceil(index / 2);
		return quote.length + (index % 2 ? step : -step);
	}).filter(length => length > 0);
	for (const region of regions) {
		let best: Match | undefined, seen = 0;
		for (const [anchor, offset] of anchors) {
			for (let at = text.indexOf(anchor, region.from); at >= 0 && at + anchor.length <= region.to; at = text.indexOf(anchor, at + 1)) {
				if (++seen > 400) break;
				const start = at - offset;
				for (const length of lengths) {
					if (start < 0 || start + length > text.length) continue;
					const score = similarity(quote, text.slice(start, start + length));
					if (score >= followAt && score > (best?.score ?? 0)) best = { from: start, to: start + length, how: 'fuzzy', score };
				}
			}
		}
		if (best) return best;
	}
	return undefined;
}

function locateExact(text: string, record: Locator): Match | undefined {
	const { quote } = record;
	if (!quote || quote.length > text.length) return undefined;
	// 1. 核对位置：位置上的文字等于当前引文，前后文也对得上。
	if (record.from >= 0 && record.to <= text.length && record.to - record.from === quote.length && text.slice(record.from, record.to) === quote) {
		const score = contextScores(text, record.from, record.to, record);
		if ((score.before === undefined || score.before >= followAt) && (score.after === undefined || score.after >= followAt)) {
			return { from: record.from, to: record.to, how: 'position', score: 1 };
		}
	}
	// 2. 查找引文。
	const found = occurrences(text, quote);
	if (!found) return undefined;
	if (found.length === 1) {
		const score = contextScores(text, found[0]!, found[0]! + quote.length, record);
		const contrary = score.before !== undefined && score.after !== undefined && score.before < contraryAt && score.after < contraryAt;
		return contrary ? undefined : { from: found[0]!, to: found[0]! + quote.length, how: 'search', score: 1 };
	}
	if (found.length > 1) {
		const ranked = found.map(from => {
			const score = contextScores(text, from, from + quote.length, record);
			const sides = [score.before, score.after].filter((value): value is number => value !== undefined);
			return { from, score: sides.length ? sides.reduce((sum, value) => sum + value, 0) / sides.length : undefined };
		}).filter((item): item is { from: number; score: number } => item.score !== undefined).sort((a, b) => b.score - a.score);
		const [best, second] = ranked;
		// 多处时按前后文打分，最高分明显领先才采用。
		if (best && best.score >= followAt && best.score - (second?.score ?? 0) >= leadAt) {
			return { from: best.from, to: best.from + quote.length, how: 'search', score: best.score };
		}
	}
	return undefined;
}

/** 找回顺序 1、2、4，第 3 步的一对一校验由 locateAll 统一做。引文一处都没有时才做模糊匹配；有引文但分不清或前后文对不上的，直接算失联。 */
export function locateRecord(doc: string, record: Locator): Match | undefined {
	if (!record.quote) return undefined;
	if (record.repeatCount && repeatedQuote(doc.replace(/\r\n?/gu, '\n'), record.quote.replace(/\r\n?/gu, '\n')) !== record.repeatCount) return undefined;
	const first = locateExact(doc, record);
	if (first || doc.includes(record.quote)) return first;
	if (doc.includes('\r') || record.quote.includes('\r')) {
		const normalize = (value: string) => value.replace(/\r\n?/gu, '\n');
		const original = [0];
		for (let i = 0; i < doc.length; i++) {
			if (doc[i] === '\r' && doc[i + 1] === '\n') i++;
			original.push(i + 1);
		}
		const second = locateExact(normalize(doc), { ...record, quote: normalize(record.quote), before: normalize(record.before), after: normalize(record.after) });
		// 第 5 步：第一遍按原文比较，失败后统一换行符再比一遍，位置始终按原文计算。
		if (second || normalize(doc).includes(normalize(record.quote))) {
			return second && { from: original[second.from]!, to: original[second.to]!, how: second.how, score: second.score };
		}
	}
	return fuzzy(doc, record);
}

/** 对整篇笔记的全部批注统一定位，含一对一校验：同类型的批注不能挂在重叠的文字上，有冲突的一律不挂载。 */
export function locateAll(doc: string, records: readonly Annotation[]): Placement[] {
	const matches = new Map<Annotation, Match>();
	for (const record of records) {
		const match = locateRecord(doc, record);
		if (match) matches.set(record, match);
	}
	const conflicts = new Set<Annotation>();
	for (const kind of ['comment', 'remark'] as const) {
		const located = records.filter(record => record.kind === kind && matches.has(record))
			.sort((a, b) => matches.get(a)!.from - matches.get(b)!.from);
		for (let index = 1; index < located.length; index++) {
			if (overlaps(matches.get(located[index - 1]!)!, matches.get(located[index]!)!)) {
				conflicts.add(located[index - 1]!);
				conflicts.add(located[index]!);
			}
		}
	}
	return records.map((record): Placement => {
		const match = matches.get(record);
		if (!match || conflicts.has(record)) {
			const at = Math.min(Math.max(0, record.from), doc.length);
			return { record, from: at, to: at, lost: true };
		}
		return { record, from: match.from, to: match.to, ...(match.how === 'fuzzy' && { fuzzy: true }) };
	}).sort((a, b) => a.from - b.from || kindOrder[a.record.kind] - kindOrder[b.record.kind]);
}

export function placementOf(record: Annotation): Placement {
	const { from, to } = record.fuzzy ?? record;
	return record.lost ? { record, from: Math.max(0, record.from), to: Math.max(0, record.from), lost: true }
		: { record, from, to, ...(record.fuzzy && { fuzzy: true }) };
}

/** 编辑器里的实时跟踪：把一次文档变化映射到一条批注。返回 false 表示对不上，需要整体重新定位。 */
export function followsEdit(record: Annotation, doc: string, changes: ChangeDesc): boolean {
	const known = record.fuzzy ?? record;
	const quote = record.fuzzy?.quote ?? record.quote;
	const from = changes.mapPos(known.from, -1), to = changes.mapPos(known.to, -1);
	const text = doc.slice(from, to);
	let touched = false;
	changes.iterChangedRanges((start, end) => { if (start < known.to && end > known.from) touched = true; });
	if (text !== quote && (!touched || !text.trim() || similarity(quote, text) < followAt)) return false;
	if (record.fuzzy) record.fuzzy = { from, to, quote: text };
	else Object.assign(record, { quote: text, plain: annotationPlain(record.path, text), from, to, repeatCount: repeatedQuote(doc, text), ...contextOf(doc, from, to) });
	record.lost = undefined;
	return true;
}

/** 去掉加粗、链接等标记后的文字，供阅读视图按纯文本查找。 */
export function annotationPlain(path: string, source: string): string {
	return markdownText(path) ? markdownPlain(source) : source;
}

export function markdownPlain(source: string): string {
	return source
		.replace(/!?\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/gu, (_match, target: string, alias?: string) => alias ?? target.split('/').pop()!)
		.replace(/!?\[([^\]]*)\]\([^)]*\)/gu, '$1')
		.replace(/\[([^\]]*)\]\[[^\]]*\]/gu, '$1')
		.replace(/(\*\*|__|~~|==|\*|`)(.+?)\1/gsu, '$2')
		.split('\n').map(line => line.replace(/^[ \t]{0,3}(?:#{1,6}[ \t]+|>[ \t]?|[-*+][ \t]+(?:\[[ xX]\][ \t]+)?|\d+[.)][ \t]+)/u, '')).join('\n');
}

export function lineOffsets(doc: string): number[] {
	const offsets = [0];
	for (const match of doc.matchAll(/\r\n|[\n\r]/gu)) offsets.push(match.index + match[0].length);
	return offsets;
}

/** 行号从 1 开始、含首尾。空范围（失联批注的最后已知位置）落在行首也算在这一行里。 */
export function inLines(range: TextRange, lines: [number, number], offsets: number[]): boolean {
	const from = offsets[lines[0] - 1] ?? 0, to = offsets[lines[1]] ?? Number.MAX_SAFE_INTEGER;
	return range.from === range.to ? range.from >= from && range.from < to : range.from < to && range.to > from;
}

function lineNumber(offsets: number[], position: number): number {
	let low = 0, high = offsets.length;
	while (low + 1 < high) {
		const mid = Math.floor((low + high) / 2);
		if (offsets[mid]! <= position) low = mid;
		else high = mid;
	}
	return low + 1;
}

export function annotationLocation(doc: string, item: TextRange & { record?: Annotation }, offsets = lineOffsets(doc), includeHeading = true) {
	const start = lineNumber(offsets, item.from), end = lineNumber(offsets, Math.max(item.from, item.to - 1));
	const headings: { depth: number; text: string }[] = [];
	if (includeHeading && (!item.record || markdownText(item.record.path))) {
		let fence: string | undefined;
		for (const line of doc.slice(0, offsets[start - 1]).split(/\r\n|[\r\n]/u)) {
			const marker = /^ {0,3}(`{3,}|~{3,})/u.exec(line)?.[1];
			if (marker) {
				if (!fence) fence = marker;
				else if (marker.startsWith(fence) && line.trim() === marker) fence = undefined;
			}
			const match = !fence && /^ {0,3}(#{1,6})[ \t]+(.+)/u.exec(line);
			if (!match) continue;
			const depth = match[1]!.length;
			while (headings.length && headings.at(-1)!.depth >= depth) headings.pop();
			headings.push({ depth, text: match[2]!.trim() });
		}
	}
	return { lines: [start, end], column: item.from - offsets[start - 1]! + 1, ...(headings.length && { headings: headings.map(h => h.text) }) };
}

/** 编号稳定；写入凭据另绑定当前批注内容和本次定位。 */
export function annotationKey(item: Placement, doc: string, headings = annotationLocation(doc, item).headings) {
	const { record } = item;
	const quote = doc.slice(item.from, item.to);
	const occurrence = quote ? doc.slice(0, item.from).split(quote).length : 0;
	const version = createHash('sha256').update(JSON.stringify([record.path, record.body, quote, record.updatedAt, headings, occurrence])).digest('hex').slice(0, 20);
	return record.id + '.' + version;
}

export function annotationBlock(doc: string, records: readonly Annotation[], lines?: [number, number]): string | undefined {
	const offsets = lineOffsets(doc);
	const entries = locateAll(doc, records).flatMap(item => {
		const { record } = item;
		const location = annotationLocation(doc, item, offsets, !lines);
		if (lines && (item.lost || item.fuzzy || location.lines[0]! < lines[0] || location.lines[1]! > lines[1])) return [];
		const status = record.applied ? 'applied' : item.lost ? 'detached' : item.fuzzy ? 'approximate' : 'pending';
		return [{ id: record.id, kind: record.kind, status,
			...(!item.lost && location), quote: item.lost ? record.original : doc.slice(item.from, item.to),
			body: record.body, ...(!lines && !item.lost && !item.fuzzy && !record.applied && { annotation_key: annotationKey(item, doc, location.headings) }) }];
	});
	if (!entries.length) return undefined;
	return 'Note annotations ' + JSON.stringify(records[0]!.path) + '\n' + entries.map(entry => JSON.stringify(entry)).join('\n');
}

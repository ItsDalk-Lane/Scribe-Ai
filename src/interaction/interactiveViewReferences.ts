import { VIEW_FILENAME_PATTERN } from '../orchestration/storage/interactiveViews';

export interface InteractiveViewReference {
	path: string;
	title?: string;
	mode?: 'wide';
}

export type InteractiveViewPart =
	| { kind: 'text'; text: string }
	| { kind: 'view'; reference: InteractiveViewReference; offset: number; raw: string }
	| { kind: 'pending'; raw: string }
	| { kind: 'invalid'; raw: string };

const BACKTICK = '\x60';
const TILDE = '~';
const DIRECTIVE_PREFIX = '::visualize';
const LEGACY_OPEN = '\uE200visualize\uE202';
const LEGACY_CLOSE = '\uE201';

/** 找出 Markdown 代码围栏和行内代码片段的字节区间，其内部出现的引用指令按普通代码保留。 */
function findMarkdownCodeRanges(text: string): Array<readonly [number, number]> {
	const ranges: Array<readonly [number, number]> = [];
	let openFence: { char: string; length: number; start: number } | undefined;
	for (const match of text.matchAll(/([^\r\n]*)(?:\r\n?|\n|$)/gu)) {
		const raw = match[0];
		const line = match[1] ?? '';
		const lineStart = match.index;
		if (!raw && lineStart === text.length) break;
		const indent = line.match(/^ */u)?.[0].length ?? 0;
		const ch = line[indent];
		let fenceLen = 0;
		if (indent <= 3 && (ch === BACKTICK || ch === TILDE)) {
			while (line[indent + fenceLen] === ch) fenceLen++;
		}
		if (openFence) {
			if (ch === openFence.char && fenceLen >= openFence.length && !line.slice(indent + fenceLen).trim()) {
				ranges.push([openFence.start, lineStart + raw.length]);
				openFence = undefined;
			}
			continue;
		}
		if (fenceLen >= 3 && ch) {
			const info = line.slice(indent + fenceLen);
			if (!(ch === BACKTICK && info.includes(BACKTICK))) {
				openFence = { char: ch, length: fenceLen, start: lineStart };
				continue;
			}
		}
		// 扫描行内代码反引号片段。
		let cursor = 0;
		while (cursor < line.length) {
			const tickStart = line.indexOf(BACKTICK, cursor);
			if (tickStart < 0) break;
			let ticks = 0;
			while (line[tickStart + ticks] === BACKTICK) ticks++;
			let search = tickStart + ticks;
			let closed = -1;
			while (search < line.length) {
				const next = line.indexOf(BACKTICK, search);
				if (next < 0) break;
				let closeTicks = 0;
				while (line[next + closeTicks] === BACKTICK) closeTicks++;
				if (closeTicks === ticks) {
					closed = next + closeTicks;
					break;
				}
				search = next + closeTicks;
			}
			if (closed >= 0) {
				ranges.push([lineStart + tickStart, lineStart + closed]);
				cursor = closed;
			} else {
				cursor = tickStart + ticks;
			}
		}
	}
	if (openFence) ranges.push([openFence.start, text.length]);
	return ranges;
}

function insideRanges(ranges: ReadonlyArray<readonly [number, number]>, index: number): boolean {
	return ranges.some(([from, to]) => index >= from && index < to);
}

/** 扫描从 `{` 开始的配对 `}`，正确处理双引号字符串及转义。返回闭合 `}` 之后的索引，未闭合返回 -1。 */
function scanBracedBlock(text: string, openBrace: number): number {
	let depth = 0;
	let inString = false;
	let escaped = false;
	for (let i = openBrace; i < text.length; i++) {
		const ch = text[i]!;
		if (inString) {
			if (escaped) escaped = false;
			else if (ch === '\\') escaped = true;
			else if (ch === '"') inString = false;
			else if (ch === '\n' || ch === '\r') return -1;
			continue;
		}
		if (ch === '"') {
			inString = true;
		} else if (ch === '{') {
			depth++;
		} else if (ch === '}') {
			depth--;
			if (depth === 0) return i + 1;
		}
	}
	return -1;
}

/** 兼容 key="value" 形式的属性参数（如 ::visualize{path="..." title="..."}）。 */
function parseKeyValueParams(body: string): Record<string, string> | undefined {
	const result: Record<string, string> = {};
	let cursor = 0;
	const length = body.length;
	while (cursor < length) {
		while (cursor < length && /\s/u.test(body[cursor]!)) cursor++;
		if (cursor >= length) break;
		const keyStart = cursor;
		while (cursor < length && /[a-zA-Z0-9_-]/u.test(body[cursor]!)) cursor++;
		const key = body.slice(keyStart, cursor);
		if (!key) return;
		while (cursor < length && /\s/u.test(body[cursor]!)) cursor++;
		if (body[cursor] !== '=') return;
		cursor++;
		while (cursor < length && /\s/u.test(body[cursor]!)) cursor++;
		if (body[cursor] !== '"') return;
		cursor++;
		let value = '';
		let closed = false;
		while (cursor < length) {
			const ch = body[cursor++]!;
			if (ch === '\\') {
				if (cursor >= length) return;
				const next = body[cursor++]!;
				value += next === 'n' ? '\n' : next === 'r' ? '\r' : next === 't' ? '\t' : next;
			} else if (ch === '"') {
				closed = true;
				break;
			} else {
				value += ch;
			}
		}
		if (!closed) return;
		if (Object.prototype.hasOwnProperty.call(result, key)) return;
		result[key] = value;
	}
	return result;
}

function decodeDirectiveBody(braced: string): unknown {
	const trimmed = braced.trim();
	try {
		return JSON.parse(trimmed) as unknown;
	} catch {
		const inner = trimmed.startsWith('{') && trimmed.endsWith('}') ? trimmed.slice(1, -1) : '';
		return parseKeyValueParams(inner);
	}
}

function validateReference(raw: unknown): InteractiveViewReference | undefined {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
	const record = raw as Record<string, unknown>;
	for (const key of Object.keys(record)) {
		if (key !== 'path' && key !== 'title' && key !== 'mode') return;
	}
	const { path, title, mode } = record;
	if (typeof path !== 'string' || !path.trim() || path.length > 4096 || path.includes('\0') || /[\r\n]/u.test(path)) return;
	const segments = path.split(/[\\/]/u);
	if (segments.includes('..') || !VIEW_FILENAME_PATTERN.test(segments.at(-1) ?? '')) return;
	if (title !== undefined && (typeof title !== 'string' || title.length > 250)) return;
	if (mode !== undefined && mode !== 'wide') return;
	return {
		path,
		...(title !== undefined && { title }),
		...(mode !== undefined && { mode }),
	};
}

interface Candidate {
	start: number;
	end: number;
	decode(): unknown;
}

const jsonStringPattern = String.raw`"(?:[^"\\\r\n]|\\.)*"`;
const jsonPartialStringPattern = String.raw`"(?:[^"\\\r\n]|\\.)*"?`;
const jsonParamPrefix = new RegExp(
	String.raw`^\s*(?:${jsonStringPattern}\s*:\s*${jsonStringPattern}\s*,\s*)*(?:${jsonPartialStringPattern}(?:\s*:\s*(?:${jsonPartialStringPattern})?)?)?\s*$`,
	'u',
);
const kvParamPrefix = /^\s*(?:[a-zA-Z0-9_-]+\s*=\s*"(?:[^"\\\r\n]|\\.)*"\s*)*(?:[a-zA-Z0-9_-]+(?:\s*=\s*(?:"(?:[^"\\\r\n]|\\.)*"?)?)?)?\s*$/u;

/**
 * 解析回复里的 ::visualize{...} 引用行。
 * - 代码围栏和行内代码里的写法原样保留为 Markdown。
 * - 本轮尚未完成（completed = false）时只占位不运行，避免半截引用闪烁。
 * - 完成后严格校验参数结构，仅把合法引用转成视图部件。
 */
export function parseInteractiveViewParts(text: string, completed: boolean): InteractiveViewPart[] {
	if (!text) return [];
	const ranges = findMarkdownCodeRanges(text);
	const candidates: Candidate[] = [];

	// 1. 扫描 ::visualize{...}
	let search = 0;
	while (search < text.length) {
		const start = text.indexOf(DIRECTIVE_PREFIX, search);
		if (start < 0) break;
		const afterPrefix = start + DIRECTIVE_PREFIX.length;
		if (insideRanges(ranges, start) || text[afterPrefix] !== '{') {
			search = afterPrefix;
			continue;
		}
		const end = scanBracedBlock(text, afterPrefix);
		if (end > 0) {
			const braced = text.slice(afterPrefix, end);
			candidates.push({ start, end, decode: () => decodeDirectiveBody(braced) });
			search = end;
		} else {
			// 未闭合的指令只在流式末尾且参数仍形似有效前缀时作为 pending，不吞掉后续普通正文。
			if (!completed) {
				const rest = text.slice(afterPrefix + 1);
				if (!rest.includes('\n') && (jsonParamPrefix.test(rest) || kvParamPrefix.test(rest))) {
					candidates.push({ start, end: text.length, decode: () => undefined });
					break;
				}
			}
			search = afterPrefix + 1;
		}
	}

	// 2. 兼容 ZCode 旧版 Unicode 标记
	let legacySearch = 0;
	while (legacySearch < text.length) {
		const start = text.indexOf(LEGACY_OPEN, legacySearch);
		if (start < 0) break;
		const bodyStart = start + LEGACY_OPEN.length;
		if (insideRanges(ranges, start)) {
			legacySearch = bodyStart;
			continue;
		}
		const closeIndex = text.indexOf(LEGACY_CLOSE, bodyStart);
		if (closeIndex >= 0) {
			const body = text.slice(bodyStart, closeIndex);
			candidates.push({
				start,
				end: closeIndex + 1,
				decode: () => {
					try { return JSON.parse(body) as unknown; } catch { return undefined; }
				},
			});
			legacySearch = closeIndex + 1;
		} else {
			if (!completed) {
				candidates.push({ start, end: text.length, decode: () => undefined });
			}
			break;
		}
	}

	candidates.sort((left, right) => left.start - right.start);

	const parts: InteractiveViewPart[] = [];
	let cursor = 0;
	for (const candidate of candidates) {
		if (candidate.start < cursor || insideRanges(ranges, candidate.start)) continue;
		if (candidate.start > cursor) {
			parts.push({ kind: 'text', text: text.slice(cursor, candidate.start) });
		}
		const raw = text.slice(candidate.start, candidate.end);
		cursor = candidate.end;
		if (!completed) {
			parts.push({ kind: 'pending', raw });
			continue;
		}
		const reference = validateReference(candidate.decode());
		if (reference) {
			parts.push({ kind: 'view', reference, offset: candidate.start, raw });
		} else {
			parts.push({ kind: 'invalid', raw });
		}
	}

	// 流式末尾如果正停在 "::visualize{" 的不完整前缀上，先暂不作为正文显示。
	let tailEnd = text.length;
	if (!completed) {
		const fullPrefix = `${DIRECTIVE_PREFIX}{`;
		const colonIndex = text.lastIndexOf(':');
		const maybeStart = colonIndex > 0 && text[colonIndex - 1] === ':' ? colonIndex - 1 : colonIndex;
		if (maybeStart >= cursor && !insideRanges(ranges, maybeStart) && fullPrefix.startsWith(text.slice(maybeStart))) {
			tailEnd = maybeStart;
		}
		const legacyIndex = text.lastIndexOf('\uE200');
		if (legacyIndex >= cursor && !insideRanges(ranges, legacyIndex) && LEGACY_OPEN.startsWith(text.slice(legacyIndex))) {
			tailEnd = Math.min(tailEnd, legacyIndex);
		}
	}

	if (tailEnd > cursor) {
		parts.push({ kind: 'text', text: text.slice(cursor, tailEnd) });
	}
	return parts;
}

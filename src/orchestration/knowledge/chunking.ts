import { chunkContentHash } from './hashing';
import {
	knowledgeError,
	type ChunkLocator,
	type DocumentBlock,
	type ParsedChunk,
	type SourceLocator,
} from './types';

export function normalizeNewlines(value: string): string {
	return value.replace(/\r\n?/gu, '\n');
}

function isHighSurrogate(code: number): boolean {
	return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
	return code >= 0xdc00 && code <= 0xdfff;
}

const SENTENCE_END = new Set(['\n', '。', '！', '？', '!', '?', '；', ';']);
const SOFT_BREAK = new Set([' ', '\t', '，', ',', '、', '：', ':']);

export interface TextPiece {
	text: string;
	start: number;
	end: number;
}

/** 按最大字符数切分长文本，优先句末、换行、空白，绝不拆开 UTF-16 代理对。 */
export function splitTextIntoPieces(text: string, maxChars: number): TextPiece[] {
	if (maxChars < 1) throw knowledgeError('invalid-argument', '分块字符上限必须是正整数。');
	const pieces: TextPiece[] = [];
	let cursor = 0;
	while (cursor < text.length) {
		let end = Math.min(text.length, cursor + maxChars);
		if (end < text.length && end > cursor && isLowSurrogate(text.charCodeAt(end))) end--;
		if (end <= cursor) {
			// maxChars 为 1 且遇到代理对时，保留完整字符。
			end = Math.min(text.length, cursor + 2);
			if (end < text.length && isLowSurrogate(text.charCodeAt(end))) end--;
		}
		if (end < text.length) {
			const floor = cursor + Math.max(1, Math.floor((end - cursor) / 2));
			let sentenceCut = -1;
			let softCut = -1;
			for (let i = end - 1; i >= floor; i--) {
				const ch = text[i]!;
				if (SENTENCE_END.has(ch)) {
					sentenceCut = i + 1;
					break;
				}
				if (softCut < 0 && SOFT_BREAK.has(ch)) softCut = i + 1;
			}
			if (sentenceCut > cursor) end = sentenceCut;
			else if (softCut > cursor) end = softCut;
			// 切点可能落在高代理之后，回退一个单位。
			if (end < text.length && end > cursor + 1 && isHighSurrogate(text.charCodeAt(end - 1))) end--;
		}
		let start = cursor;
		let pieceEnd = end;
		while (start < pieceEnd && /\s/u.test(text[start]!)) start++;
		while (pieceEnd > start && /\s/u.test(text[pieceEnd - 1]!)) pieceEnd--;
		if (pieceEnd > start) pieces.push({ text: text.slice(start, pieceEnd), start, end: pieceEnd });
		if (end <= cursor) break;
		cursor = end;
	}
	return pieces;
}

function countNewlines(value: string): number {
	let count = 0;
	for (const ch of value) if (ch === '\n') count++;
	return count;
}

interface ChunkItem {
	block: DocumentBlock;
	text: string;
	/** piece 在 block.text 中的起止位置；整块时为 0..text.length。 */
	start: number;
	end: number;
}

function boundaryKey(block: DocumentBlock): string {
	return JSON.stringify([block.page ?? null, block.sheet ?? null, block.headingPath]);
}

function lineBounds(item: ChunkItem): { lineStart?: number; lineEnd?: number } {
	const base = item.block.locator.lineStart;
	if (base === undefined) return {};
	const lineStart = base + countNewlines(item.block.text.slice(0, item.start));
	const lineEnd = lineStart + countNewlines(item.text);
	return { lineStart, lineEnd };
}

function charBounds(item: ChunkItem): { charStart?: number; charEnd?: number } {
	const base = item.block.locator.charStart;
	if (base === undefined) return {};
	return { charStart: base + item.start, charEnd: base + item.end };
}

function buildChunk(index: number, items: ChunkItem[]): ParsedChunk {
	const first = items[0]!;
	const headingPath = [...first.block.headingPath];
	const text = items.map((item) => item.text).join('\n');
	const locator: ChunkLocator = { path: first.block.locator.path };
	let pageStart: number | undefined;
	let pageEnd: number | undefined;
	let rowStart: number | undefined;
	let rowEnd: number | undefined;
	let lineStart: number | undefined;
	let lineEnd: number | undefined;
	let charStart: number | undefined;
	let charEnd: number | undefined;
	for (const item of items) {
		const page = item.block.page ?? item.block.locator.page;
		if (page !== undefined) {
			pageStart = pageStart === undefined ? page : Math.min(pageStart, page);
			pageEnd = pageEnd === undefined ? page : Math.max(pageEnd, page);
		}
		const row = item.block.row ?? item.block.locator.rowStart;
		if (row !== undefined) {
			rowStart = rowStart === undefined ? row : Math.min(rowStart, row);
			rowEnd = rowEnd === undefined ? row : Math.max(rowEnd, row);
		}
		if (first.block.sheet !== undefined) locator.sheet = first.block.sheet;
		const lines = lineBounds(item);
		if (lines.lineStart !== undefined) lineStart = lineStart === undefined ? lines.lineStart : Math.min(lineStart, lines.lineStart);
		if (lines.lineEnd !== undefined) lineEnd = lineEnd === undefined ? lines.lineEnd : Math.max(lineEnd, lines.lineEnd);
		const chars = charBounds(item);
		if (chars.charStart !== undefined) charStart = charStart === undefined ? chars.charStart : Math.min(charStart, chars.charStart);
		if (chars.charEnd !== undefined) charEnd = charEnd === undefined ? chars.charEnd : Math.max(charEnd, chars.charEnd);
	}
	if (pageStart !== undefined) locator.page = pageStart;
	if (pageEnd !== undefined) locator.pageEnd = pageEnd;
	if (rowStart !== undefined) locator.rowStart = rowStart;
	if (rowEnd !== undefined) locator.rowEnd = rowEnd;
	if (lineStart !== undefined) locator.lineStart = lineStart;
	if (lineEnd !== undefined) locator.lineEnd = lineEnd;
	if (charStart !== undefined) locator.charStart = charStart;
	if (charEnd !== undefined) locator.charEnd = charEnd;
	if (headingPath.length) locator.headingPath = [...headingPath];
	const blockIndexes = [...new Set(items.map((item) => item.block.index))];
	return {
		index,
		text,
		contentHash: chunkContentHash(text, headingPath),
		...(charStart !== undefined ? { charStart } : {}),
		...(charEnd !== undefined ? { charEnd } : {}),
		locator,
		headingPath,
		blockIndexes,
	};
}

export interface ChunkLimits {
	maxCharsPerChunk: number;
	maxChunks: number;
}

/** 将文档块合并为分块；不跨页、不跨工作表、不跨标题路径。 */
export function chunkDocumentBlocks(blocks: readonly DocumentBlock[], limits: ChunkLimits): ParsedChunk[] {
	const chunks: ParsedChunk[] = [];
	let current: ChunkItem[] = [];
	let currentKey = '';
	let currentLength = 0;
	const pushChunk = (items: ChunkItem[]) => {
		if (!items.length) return;
		if (chunks.length >= limits.maxChunks) {
			throw knowledgeError('too-many-items', `分块数量超过上限（${limits.maxChunks}）。`, { details: { item: 'chunks', limit: limits.maxChunks } });
		}
		chunks.push(buildChunk(chunks.length, items));
	};
	const flush = () => {
		pushChunk(current);
		current = [];
		currentKey = '';
		currentLength = 0;
	};
	for (const block of blocks) {
		if (!block.text) continue;
		const key = boundaryKey(block);
		if (block.text.length > limits.maxCharsPerChunk) {
			flush();
			for (const piece of splitTextIntoPieces(block.text, limits.maxCharsPerChunk)) {
				pushChunk([{ block, text: piece.text, start: piece.start, end: piece.end }]);
			}
			continue;
		}
		const separator = current.length ? 1 : 0;
		if (current.length && (key !== currentKey || currentLength + separator + block.text.length > limits.maxCharsPerChunk)) {
			flush();
		}
		if (!current.length) currentKey = key;
		current.push({ block, text: block.text, start: 0, end: block.text.length });
		currentLength += (current.length > 1 ? 1 : 0) + block.text.length;
	}
	flush();
	return chunks;
}

/** 校验块数/分块数上限并生成最终分块。 */
export function finalizeChunks(
	blocks: readonly DocumentBlock[],
	limits: { maxBlocks: number; maxChunks: number; maxCharsPerChunk: number },
): ParsedChunk[] {
	if (blocks.length > limits.maxBlocks) {
		throw knowledgeError('too-many-items', `文档块数超过上限（${limits.maxBlocks}）。`, { details: { item: 'blocks', limit: limits.maxBlocks, actual: blocks.length } });
	}
	return chunkDocumentBlocks(blocks, { maxCharsPerChunk: limits.maxCharsPerChunk, maxChunks: limits.maxChunks });
}

export function normalizeBlockIndexes(blocks: DocumentBlock[]): DocumentBlock[] {
	return blocks.map((block, index) => ({ ...block, index, locator: { ...block.locator, blockIndex: index } }));
}

export function makeLocator(path: string, extra: Partial<SourceLocator> = {}): SourceLocator {
	return { path, ...extra };
}
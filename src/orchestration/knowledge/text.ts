import { normalizeNewlines } from './chunking';
import { fileNameWithoutExtension } from './formats';
import {
	EMPTY_OBSIDIAN_METADATA,
	knowledgeError,
	type DocumentBlock,
	type ParsedDocumentContent,
	type KnowledgeDiagnostic,
} from './types';

const SENTENCE_TERMINATORS = new Set(['。', '！', '？', '!', '?', '；', ';']);
const CLOSING_MARKS = new Set(['”', '’', '」', '』', '）', ')', ']', '】', '》', '"', "'"]);

function isDecimalPoint(text: string, index: number): boolean {
	if (text[index] !== '.') return false;
	const before = text[index - 1];
	const after = text[index + 1];
	if (before && after && /\d/u.test(before) && /\d/u.test(after)) return true;
	return false;
}

/** 按中英文句末标点、换行与句点切分句子；标点及紧随的引号归入前一句。 */
export function splitSentences(text: string): string[] {
	const sentences: string[] = [];
	let start = 0;
	let index = 0;
	const push = (end: number) => {
		const piece = text.slice(start, end).trim();
		if (piece) sentences.push(piece);
	};
	while (index < text.length) {
		const ch = text[index]!;
		let boundary = false;
		if (SENTENCE_TERMINATORS.has(ch)) {
			boundary = true;
			index++;
		} else if (ch === '.') {
			const next = text[index + 1];
			if (!isDecimalPoint(text, index) && (next === undefined || /[\s\n]/u.test(next))) {
				boundary = true;
				index++;
			}
		} else if (ch === '\n') {
			boundary = true;
			index++;
		}
		if (!boundary) {
			index++;
			continue;
		}
		while (index < text.length && CLOSING_MARKS.has(text[index]!)) index++;
		push(index);
		start = index;
	}
	if (start < text.length) push(text.length);
	return sentences;
}

export function parseText(path: string, rawText: string, options: { maxItems: number }): ParsedDocumentContent {
	const text = normalizeNewlines(rawText);
	const diagnostics: KnowledgeDiagnostic[] = [];
	const blocks: DocumentBlock[] = [];
	let start = 0;
	let lineNumber = 1;
	let paragraphStart = -1;
	let paragraphEnd = -1;
	let paragraphStartLine = -1;
	let paragraphEndLine = -1;
	let items = 0;

	const flush = () => {
		if (paragraphStart < 0) return;
		const raw = text.slice(paragraphStart, paragraphEnd);
		const trimmed = raw.trim();
		if (trimmed) {
			items++;
			if (items > options.maxItems) throw knowledgeError('too-many-items', `解析项数超过上限（${options.maxItems}）。`, { path, details: { item: 'items', limit: options.maxItems } });
			const leading = raw.length - raw.trimStart().length;
			const charStart = paragraphStart + leading;
			blocks.push({
				index: blocks.length,
				kind: 'paragraph',
				text: trimmed,
				sentences: splitSentences(trimmed),
				headingPath: [],
				locator: {
					path,
					lineStart: paragraphStartLine,
					lineEnd: paragraphEndLine,
					charStart,
					charEnd: charStart + trimmed.length,
					blockIndex: blocks.length,
				},
			});
		}
		paragraphStart = paragraphEnd = paragraphStartLine = paragraphEndLine = -1;
	};

	for (;;) {
		const newline = text.indexOf('\n', start);
		const lineEnd = newline < 0 ? text.length : newline;
		const line = text.slice(start, lineEnd);
		if (!line.trim()) {
			// 空白行结束当前段落；记录上一行行尾。
			if (paragraphStart >= 0) {
				// paragraphEnd 已指向最后一个非空行行尾。
				flush();
			}
		} else if (paragraphStart < 0) {
			paragraphStart = start;
			paragraphEnd = lineEnd;
			paragraphStartLine = lineNumber;
			paragraphEndLine = lineNumber;
		} else {
			paragraphEnd = lineEnd;
			paragraphEndLine = lineNumber;
		}
		if (newline < 0) break;
		start = newline + 1;
		lineNumber++;
	}
	flush();
	return {
		title: fileNameWithoutExtension(path),
		blocks,
		metadata: { ...EMPTY_OBSIDIAN_METADATA, aliases: [], tags: [], properties: {}, links: [], wikilinks: [], headings: [] },
		structure: {},
		diagnostics,
	};
}

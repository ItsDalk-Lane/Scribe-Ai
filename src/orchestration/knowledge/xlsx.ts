import { posix } from 'node:path';
import { fileNameWithoutExtension } from './formats';
import { iterateXmlEvents, xmlAttr } from './xml';
import { openZipArchive } from './zip';
import {
	EMPTY_OBSIDIAN_METADATA,
	knowledgeError,
	type DocumentBlock,
	type ParsedDocumentContent,
} from './types';

interface WorkbookSheet {
	name: string;
	relId?: string;
}

function parseWorkbook(xml: string): WorkbookSheet[] {
	const sheets: WorkbookSheet[] = [];
	for (const event of iterateXmlEvents(xml)) {
		if (event.type === 'open' && event.local === 'sheet') {
			const name = (xmlAttr(event.attrs, 'name') ?? '').trim();
			if (!name) continue;
			sheets.push({ name, relId: xmlAttr(event.attrs, 'id') });
		}
	}
	return sheets;
}

function parseRelationships(xml: string): Map<string, { target: string; type: string }> {
	const relationships = new Map<string, { target: string; type: string }>();
	for (const event of iterateXmlEvents(xml)) {
		if (event.type === 'open' && event.local === 'Relationship') {
			const id = xmlAttr(event.attrs, 'Id');
			const target = xmlAttr(event.attrs, 'Target');
			const type = xmlAttr(event.attrs, 'Type') ?? '';
			if (id && target) relationships.set(id, { target, type });
		}
	}
	return relationships;
}

function parseSharedStrings(xml: string, maxItems: number): string[] {
	const strings: string[] = [];
	let parts: string[] | undefined;
	let inText = false;
	let phoneticDepth = 0;
	for (const event of iterateXmlEvents(xml)) {
		if (event.type === 'open') {
			if (event.local === 'si') {
				if (strings.length >= maxItems) {
					throw knowledgeError('too-many-items', `共享字符串数量超过上限（${maxItems}）。`, { details: { item: 'xlsx-shared-strings', limit: maxItems } });
				}
				parts = [];
			} else if (event.local === 'rPh') {
				phoneticDepth++;
			} else if (event.local === 't' && parts && !event.selfClosing) {
				inText = true;
			}
		} else if (event.type === 'text') {
			if (inText && parts && phoneticDepth === 0) parts.push(event.text);
		} else if (event.type === 'close') {
			if (event.local === 't') inText = false;
			else if (event.local === 'rPh') phoneticDepth = Math.max(0, phoneticDepth - 1);
			else if (event.local === 'si' && parts) {
				strings.push(parts.join(''));
				parts = undefined;
				inText = false;
			}
		}
	}
	return strings;
}

function columnNumber(reference: string | undefined): number | undefined {
	if (!reference) return undefined;
	const match = /^([A-Za-z]+)(\d+)$/u.exec(reference.trim());
	if (!match) return undefined;
	let column = 0;
	for (const ch of match[1]!.toUpperCase()) column = column * 26 + (ch.charCodeAt(0) - 64);
	return column > 0 && column <= 16384 ? column : undefined;
}

function resolveSheetPath(target: string): string | undefined {
	const normalizedTarget = target.replace(/\\/gu, '/');
	const joined = normalizedTarget.startsWith('/')
		? posix.normalize(normalizedTarget.slice(1))
		: posix.normalize(posix.join('xl', normalizedTarget));
	if (!joined || joined.startsWith('../') || joined.startsWith('/') || joined === '..') return undefined;
	return joined;
}

function parseSheet(
	xml: string,
	sheetName: string,
	path: string,
	sharedStrings: readonly string[],
	options: { maxItems: number },
): DocumentBlock[] {
	const blocks: DocumentBlock[] = [];
	let inSheetData = false;
	let inRow = false;
	let rowNumber = 0;
	let nextRow = 1;
	const cells = new Map<number, string>();
	let cellColumn = 0;
	let cellRef: string | undefined;
	let cellType: string | undefined;
	let cellValue = '';
	let inValue = false;
	let inlineDepth = 0;
	let inInlineText = false;
	let totalItems = 0;
	const finishRow = () => {
		if (!inRow) return;
		inRow = false;
		if (!cells.size) return;
		let maxColumn = 0;
		for (const column of cells.keys()) if (column > maxColumn) maxColumn = column;
		totalItems += 1 + maxColumn;
		if (totalItems > options.maxItems) {
			throw knowledgeError('too-many-items', `工作表解析项数超过上限（${options.maxItems}）。`, { path, details: { item: 'xlsx-items', limit: options.maxItems } });
		}
		const rowCells: string[] = Array.from({ length: maxColumn }, () => '');
		for (const [column, value] of cells) rowCells[column - 1] = value;
		const text = rowCells.join('\t').replace(/\t+$/u, '');
		if (!text) return;
		blocks.push({
			index: blocks.length,
			kind: 'sheet-row',
			text,
			sheet: sheetName,
			row: rowNumber,
			cells: rowCells,
			headingPath: [],
			locator: { path, sheet: sheetName, rowStart: rowNumber, rowEnd: rowNumber, blockIndex: blocks.length },
		});
	};
	for (const event of iterateXmlEvents(xml)) {
		if (event.type === 'open') {
			if (event.local === 'sheetData') inSheetData = true;
			else if (!inSheetData) continue;
			else if (event.local === 'row') {
				finishRow();
				const parsedRow = Number.parseInt(xmlAttr(event.attrs, 'r') ?? '', 10);
				rowNumber = Number.isInteger(parsedRow) && parsedRow > 0 ? parsedRow : nextRow;
				nextRow = rowNumber + 1;
				inRow = !event.selfClosing;
				cells.clear();
				if (event.selfClosing) inRow = false;
			} else if (event.local === 'c' && inRow) {
				cellRef = xmlAttr(event.attrs, 'r');
				cellColumn = columnNumber(cellRef) ?? 0;
				cellType = xmlAttr(event.attrs, 't');
				cellValue = '';
				inValue = false;
				inlineDepth = 0;
				inInlineText = false;
				if (event.selfClosing) {
					cellColumn = 0;
				}
			} else if (event.local === 'v' && inRow) {
				inValue = !event.selfClosing;
			} else if (event.local === 'is' && inRow) {
				inlineDepth++;
			} else if (event.local === 't' && inRow && inlineDepth > 0) {
				inInlineText = !event.selfClosing;
			}
		} else if (event.type === 'text') {
			if (!inRow) continue;
			if (inValue) cellValue += event.text;
			else if (inInlineText) cellValue += event.text;
		} else if (event.type === 'close') {
			if (event.local === 'sheetData') {
				finishRow();
				inSheetData = false;
			} else if (!inSheetData) {
				continue;
			} else if (event.local === 'v') {
				inValue = false;
			} else if (event.local === 't') {
				inInlineText = false;
			} else if (event.local === 'is') {
				inlineDepth = Math.max(0, inlineDepth - 1);
			} else if (event.local === 'c' && inRow) {
				if (cellColumn > 0) {
					let value: string;
					if (cellType === 's') {
						const index = Number.parseInt(cellValue.trim(), 10);
						value = Number.isInteger(index) && index >= 0 && index < sharedStrings.length ? sharedStrings[index]! : '';
					} else if (cellType === 'b') {
						const trimmed = cellValue.trim();
						value = trimmed === '1' ? 'TRUE' : trimmed === '0' ? 'FALSE' : trimmed;
					} else if (cellType === 'inlineStr') {
						value = cellValue;
					} else {
						value = cellValue.trim();
					}
					if (value.trim()) cells.set(cellColumn, value);
				}
				cellColumn = 0;
				cellRef = undefined;
				cellValue = '';
			} else if (event.local === 'row') {
				finishRow();
			}
		}
	}
	finishRow();
	return blocks;
}

export async function parseXlsx(path: string, bytes: Uint8Array, options: { maxItems: number; maxBytes: number }): Promise<ParsedDocumentContent> {
	const archive = await openZipArchive(bytes, { maxEntryBytes: Math.max(options.maxBytes, 64 * 1024 * 1024) });
	try {
		const workbookXml = await archive.read('xl/workbook.xml');
		if (!workbookXml) throw knowledgeError('corrupt-archive', 'XLSX 缺少 xl/workbook.xml。', { path });
		const sheets = parseWorkbook(workbookXml.toString('utf8'));
		const relsXml = await archive.read('xl/_rels/workbook.xml.rels');
		const relationships = relsXml ? parseRelationships(relsXml.toString('utf8')) : new Map<string, { target: string; type: string }>();
		const sharedXml = await archive.read('xl/sharedStrings.xml');
		const sharedStrings = sharedXml ? parseSharedStrings(sharedXml.toString('utf8'), options.maxItems) : [];
		const blocks: DocumentBlock[] = [];
		const sheetNames: string[] = [];
		for (const sheet of sheets) {
			sheetNames.push(sheet.name);
			if (!sheet.relId) continue;
			const relationship = relationships.get(sheet.relId);
			if (!relationship || !/\/worksheet$/u.test(relationship.type)) continue;
			const sheetPath = resolveSheetPath(relationship.target);
			if (!sheetPath || !archive.has(sheetPath)) {
				throw knowledgeError('corrupt-archive', `工作表缺少文件：${sheet.name}`, { path, details: { sheet: sheet.name } });
			}
			const sheetXml = await archive.read(sheetPath);
			if (!sheetXml) throw knowledgeError('corrupt-archive', `工作表文件为空：${sheet.name}`, { path, details: { sheet: sheet.name } });
			const sheetBlocks = parseSheet(sheetXml.toString('utf8'), sheet.name, path, sharedStrings, options);
			for (const block of sheetBlocks) {
				blocks.push({
					...block,
					index: blocks.length,
					locator: { ...block.locator, blockIndex: blocks.length },
				});
			}
			if (blocks.length > options.maxItems) {
				throw knowledgeError('too-many-items', `解析项数超过上限（${options.maxItems}）。`, { path, details: { item: 'xlsx-blocks', limit: options.maxItems } });
			}
		}
		return {
			title: fileNameWithoutExtension(path),
			blocks,
			metadata: { ...EMPTY_OBSIDIAN_METADATA, aliases: [], tags: [], properties: {}, links: [], wikilinks: [], headings: [] },
			structure: { sheetNames },
			diagnostics: [],
		};
	} finally {
		archive.close();
	}
}
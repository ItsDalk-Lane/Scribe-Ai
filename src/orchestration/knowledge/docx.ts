import { fileNameWithoutExtension } from './formats';
import { iterateXmlEvents, xmlAttr } from './xml';
import { openZipArchive } from './zip';
import {
	EMPTY_OBSIDIAN_METADATA,
	knowledgeError,
	type DocumentBlock,
	type ParsedDocumentContent,
} from './types';

interface StyleInfo {
	name?: string;
	outlineLevel?: number;
}

function parseHeadingLevel(value: string | undefined): number | undefined {
	if (!value) return undefined;
	const trimmed = value.trim();
	if (/^(?:title|标题)$/iu.test(trimmed)) return 1;
	const match = /^(?:heading|标题)\s*([1-9])$/iu.exec(trimmed);
	return match ? Number(match[1]) : undefined;
}

function parseStyles(xml: string): Map<string, StyleInfo> {
	const styles = new Map<string, StyleInfo>();
	let current: { id: string; info: StyleInfo } | undefined;
	for (const event of iterateXmlEvents(xml)) {
		if (event.type === 'open' && event.local === 'style') {
			const id = xmlAttr(event.attrs, 'styleId');
			if (id) current = { id, info: {} };
		} else if (event.type === 'open' && current) {
			if (event.local === 'name') {
				const value = xmlAttr(event.attrs, 'val');
				if (value) current.info.name = value;
			} else if (event.local === 'outlineLvl') {
				const value = Number.parseInt(xmlAttr(event.attrs, 'val') ?? '', 10);
				if (Number.isInteger(value) && value >= 0 && value <= 8) current.info.outlineLevel = value;
			}
		} else if (event.type === 'close' && event.local === 'style' && current) {
			styles.set(current.id, current.info);
			current = undefined;
		}
	}
	return styles;
}

function parseCoreTitle(xml: string): string | undefined {
	let inTitle = false;
	let text = '';
	for (const event of iterateXmlEvents(xml)) {
		if (event.type === 'open' && event.local === 'title') {
			inTitle = !event.selfClosing;
		} else if (event.type === 'close' && event.local === 'title') {
			inTitle = false;
		} else if (event.type === 'text' && inTitle) {
			text += event.text;
		}
	}
	const trimmed = text.trim();
	return trimmed || undefined;
}

interface TableState {
	index: number;
	rows: string[][];
	row?: string[];
	cellParts?: string[];
}

interface ParagraphState {
	parts: string[];
	styleId?: string;
	outlineLevel?: number;
}

export async function parseDocx(path: string, bytes: Uint8Array, options: { maxItems: number }): Promise<ParsedDocumentContent> {
	const archive = await openZipArchive(bytes);
	try {
		const documentXml = await archive.read('word/document.xml');
		if (!documentXml) throw knowledgeError('corrupt-archive', 'DOCX 缺少 word/document.xml。', { path });
		const stylesXml = await archive.read('word/styles.xml');
		const styles = stylesXml ? parseStyles(stylesXml.toString('utf8')) : new Map<string, StyleInfo>();
		const coreXml = await archive.read('docProps/core.xml');
		const title = (coreXml ? parseCoreTitle(coreXml.toString('utf8')) : undefined) ?? fileNameWithoutExtension(path);

		const blocks: DocumentBlock[] = [];
		const headingStack: { level: number; text: string }[] = [];
		const tableStack: TableState[] = [];
		let nextTableIndex = 0;
		let paragraph: ParagraphState | undefined;
		let inText = false;
		let items = 0;
		const countItem = () => {
			items++;
			if (items > options.maxItems) {
				throw knowledgeError('too-many-items', `解析项数超过上限（${options.maxItems}）。`, { path, details: { item: 'docx-items', limit: options.maxItems } });
			}
		};
		const headingLevelFor = (state: ParagraphState): number | undefined => {
			if (state.outlineLevel !== undefined) return Math.min(9, state.outlineLevel + 1);
			if (!state.styleId) return undefined;
			const info = styles.get(state.styleId);
			return parseHeadingLevel(info?.name) ?? parseHeadingLevel(state.styleId)
				?? (info?.outlineLevel !== undefined ? Math.min(9, info.outlineLevel + 1) : undefined);
		};
		const currentHeadingPath = () => headingStack.map((heading) => heading.text);
		const finishParagraph = () => {
			if (!paragraph) return;
			const text = paragraph.parts.join('').replace(/[\t ]+\n/gu, '\n').trim();
			const level = headingLevelFor(paragraph);
			const inCell = tableStack.length > 0 && tableStack[tableStack.length - 1]!.cellParts !== undefined;
			if (text && level) {
				while (headingStack.length && headingStack[headingStack.length - 1]!.level >= level) headingStack.pop();
				headingStack.push({ level, text });
				if (!inCell) {
					const headingPath = currentHeadingPath();
					countItem();
					blocks.push({
						index: blocks.length,
						kind: 'heading',
						text,
						level,
						headingPath: [...headingPath],
						locator: { path, blockIndex: blocks.length, headingPath: [...headingPath] },
					});
				}
			} else if (text && !inCell) {
				const headingPath = currentHeadingPath();
				countItem();
				blocks.push({
					index: blocks.length,
					kind: 'paragraph',
					text,
					headingPath: [...headingPath],
					locator: { path, blockIndex: blocks.length, ...(headingPath.length ? { headingPath: [...headingPath] } : {}) },
				});
			}
			if (text && inCell) {
				const cellParts = tableStack[tableStack.length - 1]!.cellParts!;
				cellParts.push(text);
			}
			paragraph = undefined;
			inText = false;
		};
		const finishTable = (table: TableState) => {
			table.rows.forEach((cells, rowIndex) => {
				if (!cells.some((cell) => cell.trim())) return;
				countItem();
				const headingPath = currentHeadingPath();
				blocks.push({
					index: blocks.length,
					kind: 'table-row',
					text: cells.join('\t'),
					cells: [...cells],
					tableIndex: table.index,
					rowIndex,
					headingPath: [...headingPath],
					locator: { path, blockIndex: blocks.length, ...(headingPath.length ? { headingPath: [...headingPath] } : {}) },
				});
			});
		};

		for (const event of iterateXmlEvents(documentXml.toString('utf8'))) {
			if (event.type === 'open') {
				if (event.local === 'p') {
					finishParagraph();
					paragraph = { parts: [] };
					if (event.selfClosing) finishParagraph();
				} else if (event.local === 'pStyle' && paragraph) {
					const value = xmlAttr(event.attrs, 'val');
					if (value) paragraph.styleId = value;
				} else if (event.local === 'outlineLvl' && paragraph) {
					const value = Number.parseInt(xmlAttr(event.attrs, 'val') ?? '', 10);
					if (Number.isInteger(value) && value >= 0 && value <= 8) paragraph.outlineLevel = value;
				} else if (event.local === 't' && paragraph) {
					inText = !event.selfClosing;
				} else if (event.local === 'tab' && paragraph) {
					paragraph.parts.push('\t');
				} else if ((event.local === 'br' || event.local === 'cr') && paragraph) {
					paragraph.parts.push('\n');
				} else if (event.local === 'tbl') {
					const table: TableState = { index: nextTableIndex++, rows: [] };
					tableStack.push(table);
				} else if (event.local === 'tr' && tableStack.length) {
					const table = tableStack[tableStack.length - 1]!;
					table.row = [];
				} else if (event.local === 'tc' && tableStack.length) {
					const table = tableStack[tableStack.length - 1]!;
					table.cellParts = [];
				}
			} else if (event.type === 'text') {
				if (inText && paragraph) paragraph.parts.push(event.text);
			} else if (event.type === 'close') {
				if (event.local === 't') {
					inText = false;
				} else if (event.local === 'p') {
					finishParagraph();
				} else if (event.local === 'tc' && tableStack.length) {
					const table = tableStack[tableStack.length - 1]!;
					const cellText = (table.cellParts ?? []).join('\n').trim();
					table.cellParts = undefined;
					if (table.row) table.row.push(cellText);
				} else if (event.local === 'tr' && tableStack.length) {
					const table = tableStack[tableStack.length - 1]!;
					if (table.row) {
						table.rows.push(table.row);
						table.row = undefined;
					}
				} else if (event.local === 'tbl' && tableStack.length) {
					const table = tableStack.pop()!;
					finishTable(table);
				}
			}
		}
		finishParagraph();
		while (tableStack.length) finishTable(tableStack.pop()!);
		return {
			title,
			blocks,
			metadata: { ...EMPTY_OBSIDIAN_METADATA, aliases: [], tags: [], properties: {}, links: [], wikilinks: [], headings: [] },
			structure: {},
			diagnostics: [],
		};
	} finally {
		archive.close();
	}
}

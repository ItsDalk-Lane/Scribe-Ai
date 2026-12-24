import { fileNameWithoutExtension } from './formats';
import type { ResolvedParseLimits } from './limits';
import {
	EMPTY_OBSIDIAN_METADATA,
	KnowledgeError,
	knowledgeError,
	type DocumentBlock,
	type ParsedDocumentContent,
} from './types';

export interface PdfTextItem {
	str?: string;
	hasEOL?: boolean;
	/** pdfjs 文本变换矩阵；第 6 项为纵坐标，用于推断换行。 */
	transform?: number[];
}

export interface PdfTextContent {
	items?: PdfTextItem[];
}

export interface PdfViewport {
	width: number;
	height: number;
}

export interface PdfRenderTask {
	promise: Promise<void>;
	cancel?(): void;
}

export interface PdfPageProxy {
	getTextContent(): Promise<PdfTextContent>;
	cleanup?(): void;
	/** 扫描件转写用：宿主 pdfjs 页面支持视口与渲染；缺失时转写入口不可用。 */
	getViewport?(params: { scale: number }): PdfViewport;
	render?(params: { canvasContext: unknown; viewport: PdfViewport }): PdfRenderTask;
}

export interface PdfDocumentProxy {
	numPages: number;
	getPage(pageNumber: number): Promise<PdfPageProxy>;
	destroy?(): Promise<void> | void;
}

export interface PdfJsLib {
	getDocument(source: { data: Uint8Array }): { promise: Promise<PdfDocumentProxy> };
}

/** 与 Obsidian `loadPdfJs` 兼容的加载器；返回宿主提供的 pdfjsLib 对象。 */
export type PdfJsLoader = () => Promise<PdfJsLib>;

/** 把 Obsidian 的 loadPdfJs 适配为可注入的 PDF 加载器。 */
export function createPdfJsLoader(loadPdfJs: () => Promise<unknown>): PdfJsLoader {
	return async () => {
		const lib = await loadPdfJs();
		if (!lib || typeof (lib as { getDocument?: unknown }).getDocument !== 'function') {
			throw knowledgeError('pdf-loader-unavailable', '宿主未返回有效的 PDF 解析器（缺少 getDocument）。');
		}
		return lib as PdfJsLib;
	};
}

function pageTextFromItems(items: readonly PdfTextItem[]): string {
	let output = '';
	let lastY: number | undefined;
	for (const item of items) {
		if (typeof item.str !== 'string' || !item.str) continue;
		const transform = item.transform;
		const y = Array.isArray(transform) && transform.length >= 6 && Number.isFinite(transform[5]) ? transform[5] : undefined;
		if (lastY !== undefined && y !== undefined && Math.abs(y - lastY) > 1 && output && !output.endsWith('\n')) output += '\n';
		output += item.str;
		if (item.hasEOL && !output.endsWith('\n')) output += '\n';
		lastY = y;
	}
	return output.replace(/[ \t]+\n/gu, '\n').replace(/\n{3,}/gu, '\n\n').trim();
}

function hasPdfHeader(bytes: Uint8Array): boolean {
	const head = Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(bytes.byteLength, 1024)).toString('latin1');
	return /%PDF-[12]\.\d/u.test(head);
}

export async function parsePdf(
	path: string,
	bytes: Uint8Array,
	options: { limits: ResolvedParseLimits; loadPdfJs?: PdfJsLoader | null },
): Promise<ParsedDocumentContent> {
	if (!hasPdfHeader(bytes)) throw knowledgeError('parse-failed', '文件缺少有效的 PDF 文件头。', { path, details: { reason: 'invalid-header' } });
	const loader = options.loadPdfJs;
	if (!loader) {
		throw knowledgeError('pdf-loader-unavailable', '未提供 PDF 解析器；请注入宿主 Obsidian 的 loadPdfJs 或兼容的 pdfjs-dist。', { path });
	}
	let lib: PdfJsLib;
	try {
		lib = await loader();
	} catch (error) {
		if (error instanceof KnowledgeError) throw error;
		throw knowledgeError('pdf-loader-unavailable', '加载 PDF 解析器失败：' + (error instanceof Error ? error.message : String(error)), { path });
	}
	if (!lib || typeof lib.getDocument !== 'function') {
		throw knowledgeError('pdf-loader-unavailable', 'PDF 解析器缺少 getDocument。', { path });
	}
	let document: PdfDocumentProxy;
	try {
		document = await lib.getDocument({ data: new Uint8Array(bytes) }).promise;
	} catch (error) {
		const name = error instanceof Error ? error.name : '';
		if (/password/i.test(name) || /password|encrypted/i.test(error instanceof Error ? error.message : '')) {
			throw knowledgeError('parse-failed', 'PDF 已加密，无法本地解析文字。', { path, details: { reason: 'encrypted' } });
		}
		throw knowledgeError('parse-failed', 'PDF 解析失败：' + (error instanceof Error ? error.message : String(error)), { path });
	}
	const blocks: DocumentBlock[] = [];
	try {
		const numPages = Number(document.numPages);
		if (!Number.isInteger(numPages) || numPages < 0) throw knowledgeError('parse-failed', 'PDF 页数无效。', { path });
		if (numPages > options.limits.maxItems) {
			throw knowledgeError('too-many-items', `PDF 页数超过上限（${options.limits.maxItems}）。`, {
				path,
				details: { item: 'pdf-pages', limit: options.limits.maxItems, actual: numPages },
			});
		}
		for (let pageNumber = 1; pageNumber <= numPages; pageNumber++) {
			let page: PdfPageProxy;
			try {
				page = await document.getPage(pageNumber);
			} catch (error) {
				throw knowledgeError('parse-failed', `PDF 第 ${pageNumber} 页读取失败：` + (error instanceof Error ? error.message : String(error)), { path });
			}
			let items: readonly PdfTextItem[] = [];
			try {
				const content = await page.getTextContent();
				items = content.items ?? [];
			} finally {
				page.cleanup?.();
			}
			const text = pageTextFromItems(items);
			if (!text) continue;
			blocks.push({
				index: blocks.length,
				kind: 'page',
				text,
				page: pageNumber,
				headingPath: [],
				locator: { path, page: pageNumber, pageEnd: pageNumber, blockIndex: blocks.length },
			});
		}
	} finally {
		await document.destroy?.();
	}
	if (!blocks.length) {
		throw knowledgeError('no-extractable-text', `PDF 没有可提取的文字（共 ${Number(document.numPages) || 0} 页，可能是扫描件；当前版本不做 OCR）。`, {
			path,
			details: { scanned: true, pages: Number(document.numPages) || 0 },
		});
	}
	return {
		title: fileNameWithoutExtension(path),
		blocks,
		metadata: { ...EMPTY_OBSIDIAN_METADATA, aliases: [], tags: [], properties: {}, links: [], wikilinks: [], headings: [] },
		structure: { pageCount: Number(document.numPages) },
		diagnostics: [],
	};
}
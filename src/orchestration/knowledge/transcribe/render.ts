import { knowledgeError } from '../types';
import type { PdfJsLoader, PdfPageProxy } from '../pdf';

/** 默认渲染缩放：约 144 DPI，兼顾清晰度与图片体积。 */
export const DEFAULT_RENDER_SCALE = 2;
/** 单份扫描件页数上限；超限提示分批处理。 */
export const DEFAULT_MAX_PAGES = 200;
/** 单页图片字节上限（base64 解码后）。 */
export const DEFAULT_MAX_IMAGE_BYTES = 4 * 1024 * 1024;

export interface RenderedPdfPage {
	page: number;
	/** base64 编码的 JPEG 数据。 */
	data: string;
	mimeType: string;
	width: number;
	height: number;
}

export interface RenderCanvas {
	getContext(kind: '2d'): unknown;
	toDataURL(mimeType: string, quality?: number): string;
}

export type CanvasFactory = (width: number, height: number) => RenderCanvas;

export interface RenderPdfPagesOptions {
	loadPdfJs: PdfJsLoader;
	scale?: number;
	maxPages?: number;
	maxImageBytes?: number;
	/** 测试注入；缺省使用渲染进程的 DOM canvas。 */
	createCanvas?: CanvasFactory;
	signal?: AbortSignal;
	onPage?: (page: number, total: number) => void;
}

function domCanvasFactory(width: number, height: number): RenderCanvas {
	if (typeof document === 'undefined') {
		throw knowledgeError('pdf-render-unavailable', '当前环境没有可用的画布，无法在本机渲染 PDF 页面。');
	}
	return createEl('canvas', { attr: { width: String(width), height: String(height) } });
}

function pageRenderable(page: PdfPageProxy): page is PdfPageProxy & Required<Pick<PdfPageProxy, 'getViewport' | 'render'>> {
	return typeof page.getViewport === 'function' && typeof page.render === 'function';
}

/** 检查宿主 PDF 页面是否支持本机渲染（转写入口可用性）。 */
export async function pdfRenderSupport(bytes: Uint8Array, loadPdfJs: PdfJsLoader): Promise<{ pages: number; renderable: boolean }> {
	const lib = await loadPdfJs();
	const document = await lib.getDocument({ data: bytes }).promise;
	try {
		const pages = Number(document.numPages) || 0;
		if (!pages) return { pages: 0, renderable: false };
		const first = await document.getPage(1);
		return { pages, renderable: pageRenderable(first) };
	} finally {
		await document.destroy?.();
	}
}

/** 本机逐页渲染 PDF 为 JPEG；全程离线，不外发任何数据。 */
export async function renderPdfPages(bytes: Uint8Array, options: RenderPdfPagesOptions): Promise<RenderedPdfPage[]> {
	const scale = options.scale && options.scale > 0 ? options.scale : DEFAULT_RENDER_SCALE;
	const maxPages = options.maxPages && options.maxPages >= 1 ? Math.floor(options.maxPages) : DEFAULT_MAX_PAGES;
	const maxImageBytes = options.maxImageBytes && options.maxImageBytes >= 1 ? Math.floor(options.maxImageBytes) : DEFAULT_MAX_IMAGE_BYTES;
	const createCanvas = options.createCanvas ?? domCanvasFactory;
	const lib = await options.loadPdfJs();
	const document = await lib.getDocument({ data: bytes }).promise;
	const result: RenderedPdfPage[] = [];
	try {
		const total = Number(document.numPages) || 0;
		if (!total) throw knowledgeError('no-extractable-text', 'PDF 没有页面。');
		if (total > maxPages) {
			throw knowledgeError('too-many-items', `扫描件页数超过上限（${maxPages}），请分批处理。`, { details: { item: 'pages', limit: maxPages, actual: total } });
		}
		for (let number = 1; number <= total; number++) {
			options.signal?.throwIfAborted();
			const page = await document.getPage(number);
			if (!pageRenderable(page)) {
				throw knowledgeError('pdf-render-unavailable', '宿主 PDF 解析器不支持页面渲染，请改用外部 OCR 工具转成文字后入库。');
			}
			const viewport = page.getViewport({ scale });
			const width = Math.max(1, Math.ceil(viewport.width));
			const height = Math.max(1, Math.ceil(viewport.height));
			const canvas = createCanvas(width, height);
			await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
			const dataUrl = canvas.toDataURL('image/jpeg', 0.85);
			const separator = dataUrl.indexOf(',');
			const data = separator >= 0 ? dataUrl.slice(separator + 1) : '';
			if (!data) throw knowledgeError('pdf-render-unavailable', `第 ${number} 页渲染结果为空。`);
			const byteLength = Buffer.byteLength(data, 'base64');
			if (byteLength > maxImageBytes) {
				throw knowledgeError('too-many-items', `第 ${number} 页图片超过单页体积上限，请降低清晰度或分批处理。`, {
					details: { item: 'image-bytes', limit: maxImageBytes, actual: byteLength, page: number },
				});
			}
			result.push({ page: number, data, mimeType: 'image/jpeg', width, height });
			page.cleanup?.();
			options.onPage?.(number, total);
		}
		return result;
	} finally {
		await document.destroy?.();
	}
}
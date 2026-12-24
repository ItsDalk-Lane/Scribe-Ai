export interface KnowledgeParseLimits {
	/** 单个源文件大小上限，默认 64 MiB。 */
	maxBytes?: number;
	/** 单个分块最大字符数，默认 1200。 */
	maxCharsPerChunk?: number;
	/** 单文档块数上限，默认 20000。 */
	maxBlocks?: number;
	/** 单文档分块数上限，默认 20000。 */
	maxChunks?: number;
	/** 解析项数上限（PDF 页数、DOCX 段落+表格行、XLSX 单元格/行等），默认 200000。 */
	maxItems?: number;
}

export const DEFAULT_MAX_FILE_BYTES = 64 * 1024 * 1024;
export const DEFAULT_MAX_CHARS_PER_CHUNK = 1200;
export const DEFAULT_MAX_BLOCKS = 20_000;
export const DEFAULT_MAX_CHUNKS = 20_000;
export const DEFAULT_MAX_ITEMS = 200_000;

export interface ResolvedParseLimits {
	maxBytes: number;
	maxCharsPerChunk: number;
	maxBlocks: number;
	maxChunks: number;
	maxItems: number;
}

function positiveInteger(value: number | undefined, fallback: number, label: string): number {
	if (value === undefined) return fallback;
	if (!Number.isInteger(value) || value < 1) throw new Error(`${label}必须是正整数。`);
	return value;
}

export function resolveParseLimits(limits: KnowledgeParseLimits = {}): ResolvedParseLimits {
	return {
		maxBytes: positiveInteger(limits.maxBytes, DEFAULT_MAX_FILE_BYTES, '文件大小上限'),
		maxCharsPerChunk: positiveInteger(limits.maxCharsPerChunk, DEFAULT_MAX_CHARS_PER_CHUNK, '分块字符上限'),
		maxBlocks: positiveInteger(limits.maxBlocks, DEFAULT_MAX_BLOCKS, '块数上限'),
		maxChunks: positiveInteger(limits.maxChunks, DEFAULT_MAX_CHUNKS, '分块数上限'),
		maxItems: positiveInteger(limits.maxItems, DEFAULT_MAX_ITEMS, '解析项数上限'),
	};
}
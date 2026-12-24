import { estimateTextTokens } from './gateway';
import { batchExtractionUserPrompt } from './extraction';

/** 单包块数上限：防止超长输出质量下降与单包失败面过大。 */
export const BATCH_MAX_CHUNKS = 32;
/** 模型上下文未知时的保守窗口；算不下两块自然退回单块路径。 */
export const BATCH_FALLBACK_CONTEXT_WINDOW = 8192;
/** 模型输出上限未知时的保守输出预留封顶。 */
export const BATCH_FALLBACK_MAX_OUTPUT = 4096;
/** 上下文安全余量比例：吸收 token 估算误差与协议开销波动。 */
export const BATCH_SAFETY_RATIO = 0.15;
/** 批量 JSON 外层协议的固定输出开销估算（token）。 */
export const BATCH_OUTPUT_PROTOCOL_OVERHEAD = 64;

export interface BatchCandidate {
	contentHash: string;
	text: string;
	headingPath: string[];
}

export interface ExtractionBatchPlanOptions {
	path: string;
	title: string;
	/** 批量系统提示词全文（参与输入预算）。 */
	system: string;
	context?: { contextWindow: number; maxTokens: number } | undefined;
	/** 单块输出 token 估算；与预扫描共用同一口径。 */
	estimateOutput: (text: string) => number;
	maxChunksPerBatch?: number;
}

export interface ExtractionBatch<T extends BatchCandidate> {
	items: T[];
	/** 本包输出预留，同时作为请求的输出上限。 */
	outputReserve: number;
	/** 预计输入 token（系统提示词 + 用户内容）。 */
	inputTokens: number;
}

function positive(value: number | undefined, fallback: number): number {
	return typeof value === 'number' && Number.isFinite(value) && value >= 1 ? Math.floor(value) : fallback;
}

/**
 * 上下文自适应打包：把同文档的待提炼块按模型上下文窗口贪心装包。
 * 只决定"怎么发请求"，不改变存储分块与指纹；单块装不下的包由调用方走单块路径。
 */
export function planExtractionBatches<T extends BatchCandidate>(
	items: readonly T[],
	options: ExtractionBatchPlanOptions,
): ExtractionBatch<T>[] {
	if (!items.length) return [];
	const window = positive(options.context?.contextWindow, BATCH_FALLBACK_CONTEXT_WINDOW);
	const outputCap = positive(options.context?.maxTokens, BATCH_FALLBACK_MAX_OUTPUT);
	const maxChunks = positive(options.maxChunksPerBatch, BATCH_MAX_CHUNKS);
	const margin = Math.ceil(window * BATCH_SAFETY_RATIO);
	const systemTokens = estimateTextTokens(options.system);
	const batches: ExtractionBatch<T>[] = [];
	let current: T[] = [];
	let currentOutput = BATCH_OUTPUT_PROTOCOL_OVERHEAD;
	const flush = () => {
		if (!current.length) return;
		batches.push({
			items: current,
			outputReserve: Math.min(outputCap, currentOutput),
			inputTokens: systemTokens + estimateTextTokens(batchExtractionUserPrompt({
				path: options.path,
				title: options.title,
				chunks: current.map((item) => ({ id: item.contentHash, headingPath: item.headingPath, text: item.text })),
			})),
		});
		current = [];
		currentOutput = BATCH_OUTPUT_PROTOCOL_OVERHEAD;
	};
	for (const item of items) {
		const nextOutput = currentOutput + options.estimateOutput(item.text);
		const nextInput = systemTokens + estimateTextTokens(batchExtractionUserPrompt({
			path: options.path,
			title: options.title,
			chunks: [...current, item].map((entry) => ({ id: entry.contentHash, headingPath: entry.headingPath, text: entry.text })),
		}));
		const fits = current.length < maxChunks
			&& nextInput + Math.min(outputCap, nextOutput) + margin <= window;
		if (current.length && !fits) flush();
		current.push(item);
		currentOutput = current.length === 1
			? BATCH_OUTPUT_PROTOCOL_OVERHEAD + options.estimateOutput(item.text)
			: currentOutput + options.estimateOutput(item.text);
	}
	flush();
	return batches;
}
import type { EmbeddingRef } from '../semantic/backend';
import type { KnowledgeConfig, KnowledgeModelChoice } from './config';
import { scopeOptionsFrom } from './config';
import {
	estimateTextTokens,
	type KnowledgeGateway,
} from './gateway';
import {
	batchExtractionSystemPrompt,
	extractionSystemPrompt,
	extractionUserPrompt,
} from './extraction';
import { planExtractionBatches } from './batching';
import { parseKnowledgeFile } from './parse';
import { scanKnowledgeScope } from './scope';
import type { KnowledgeDocumentKind, KnowledgeDiagnostic, ParsedDocument } from './types';

export const ESTIMATED_EXTRACTION_OUTPUT_BASE = 160;
export const ESTIMATED_EXTRACTION_OUTPUT_RATIO = 0.8;
export const ESTIMATED_EXTRACTION_OUTPUT_CAP = 1024;

export function estimateExtractionOutputTokens(text: string): number {
	const tokens = estimateTextTokens(text);
	return Math.min(ESTIMATED_EXTRACTION_OUTPUT_CAP, ESTIMATED_EXTRACTION_OUTPUT_BASE + Math.ceil(tokens * ESTIMATED_EXTRACTION_OUTPUT_RATIO));
}

export function extractionInputTokens(parsed: Pick<ParsedDocument, 'path' | 'title'> & { chunks: readonly { text: string; headingPath: string[] }[] }, chunkIndex: number): number {
	const chunk = parsed.chunks[chunkIndex]!;
	return estimateTextTokens(extractionSystemPrompt())
		+ estimateTextTokens(extractionUserPrompt({ path: parsed.path, title: parsed.title, headingPath: chunk.headingPath, text: chunk.text }));
}

export interface KnowledgePreScanExtraction {
	requests: number;
	/** 逐块单独调用时的请求次数；与 requests 对比展示打包收益。 */
	requestsBeforeBatching: number;
	inputTokens: number;
	outputTokens: number;
	/** 仅在模型连接能给出费率时提供，单位 USD；缺少费率时为 null，不按免费处理。 */
	cost: number | null;
	model: KnowledgeModelChoice | null;
}

export interface KnowledgePreScanEmbedding {
	/** 需要向量化的原文片段数；同一文档内相同片段只计一次，知识点、标题、实体、关系等派生文本在提炼后才知道数量。 */
	texts: number;
	/** 仅同一文档内去重后的原文片段嵌入 Token 估算；派生文本向量未计入，实际嵌入 Token 会更多。 */
	tokens: number;
	/** 仅在模型连接能给出费率时提供，单位 USD；缺少费率时为 null，不按免费处理。 */
	cost: number | null;
	model: EmbeddingRef;
}

export interface KnowledgePreScanResult {
	documents: number;
	chunks: number;
	uniqueChunks: number;
	parseFailures: number;
	skipped: number;
	byKind: Record<KnowledgeDocumentKind, { documents: number; chunks: number }>;
	extraction: KnowledgePreScanExtraction;
	embedding: KnowledgePreScanEmbedding;
	diagnostics: KnowledgeDiagnostic[];
	/** 整个范围扫描失败时为 true；此时没有可确认的扫描结果，必须重新预扫。 */
	scanFailed?: boolean;
}

export interface KnowledgePreScanOptions {
	vaultRoot: string;
	config: Pick<KnowledgeConfig, 'scope' | 'excludeDirectories' | 'excludeFiles' | 'categories' | 'extractionModel' | 'embeddingModel' | 'extractionBatching'>;
	gateway?: Pick<KnowledgeGateway, 'modelPrice' | 'contextLimits'> | null;
	loadPdfJs?: import('./pdf').PdfJsLoader | null;
	configDir?: string;
	pluginDataDir?: string;
	memoryRoots?: readonly string[];
	parseLimits?: import('./limits').KnowledgeParseLimits;
	signal?: AbortSignal;
}

function emptyByKind(): Record<KnowledgeDocumentKind, { documents: number; chunks: number }> {
	return {
		markdown: { documents: 0, chunks: 0 },
		text: { documents: 0, chunks: 0 },
		pdf: { documents: 0, chunks: 0 },
		docx: { documents: 0, chunks: 0 },
		xlsx: { documents: 0, chunks: 0 },
	};
}

function priceCost(tokens: { input: number; output?: number }, price: { input: number; output: number } | undefined): number | null {
	if (!price) return null;
	const input = (tokens.input / 1_000_000) * price.input;
	const output = ((tokens.output ?? 0) / 1_000_000) * price.output;
	return Number.isFinite(input + output) ? input + output : null;
}

/** 本机预扫描：只读取和解析本地文件，不写索引、不调用任何网络或模型。 */
export async function preScanKnowledge(options: KnowledgePreScanOptions): Promise<KnowledgePreScanResult> {
	const scan = await scanKnowledgeScope(options.vaultRoot, options.config.scope, {
		...scopeOptionsFrom(options.config, {
			configDir: options.configDir, pluginDataDir: options.pluginDataDir, memoryRoots: options.memoryRoots,
		}),
	});
	const byKind = emptyByKind();
	const diagnostics: KnowledgeDiagnostic[] = [];
	if (!scan.ok) {
		return {
			documents: 0, chunks: 0, uniqueChunks: 0, parseFailures: 0, skipped: 0,
			byKind,
			// 范围扫描失败时没有有效估算，费用按未知处理，不显示为免费。
			extraction: { requests: 0, requestsBeforeBatching: 0, inputTokens: 0, outputTokens: 0, cost: null, model: options.config.extractionModel },
			embedding: { texts: 0, tokens: 0, cost: null, model: options.config.embeddingModel },
			diagnostics: scan.diagnostics,
			scanFailed: true,
		};
	}
	let documents = 0;
	let chunks = 0;
	let uniqueChunks = 0;
	let parseFailures = 0;
	let requests = 0;
	let inputTokens = 0;
	let outputTokens = 0;
	let embeddingTokens = 0;
	const systemTokens = estimateTextTokens(extractionSystemPrompt());
	const batching = options.config.extractionBatching !== 'off' && Boolean(options.config.extractionModel);
	const batchSystem = batchExtractionSystemPrompt();
	const batchContext = batching && options.config.extractionModel
		? options.gateway?.contextLimits?.(options.config.extractionModel) : undefined;
	for (const file of scan.files) {
		options.signal?.throwIfAborted();
		const parsed = await parseKnowledgeFile(options.vaultRoot, file, {
			...(options.parseLimits ?? {}),
			...(options.loadPdfJs !== undefined ? { loadPdfJs: options.loadPdfJs } : {}),
		});
		if (!parsed.ok) {
			parseFailures++;
			diagnostics.push(parsed.diagnostic);
			continue;
		}
		documents++;
		byKind[file.kind].documents++;
		const document = parsed.document;
		const seen = new Set<string>();
		const unique: { contentHash: string; text: string; headingPath: string[] }[] = [];
		for (const chunk of document.chunks) {
			chunks++;
			byKind[file.kind].chunks++;
			if (seen.has(chunk.contentHash)) continue;
			seen.add(chunk.contentHash);
			uniqueChunks++;
			unique.push({ contentHash: chunk.contentHash, text: chunk.text, headingPath: chunk.headingPath });
			embeddingTokens += estimateTextTokens(chunk.text);
			outputTokens += estimateExtractionOutputTokens(chunk.text);
		}
		// 同一片段可能在文档内重复，提炼请求与原文嵌入都按唯一指纹计。
		if (batching) {
			// 与运行时同一预算函数模拟装包：请求次数与输入按包估算，输出仍按块累计。
			const batches = planExtractionBatches(unique, {
				path: document.path, title: document.title, system: batchSystem,
				context: batchContext, estimateOutput: estimateExtractionOutputTokens,
			});
			requests += batches.length;
			for (const batch of batches) inputTokens += batch.inputTokens;
		} else {
			requests += unique.length;
			for (const chunk of unique) {
				inputTokens += systemTokens + estimateTextTokens(extractionUserPrompt({
					path: document.path, title: document.title, headingPath: chunk.headingPath, text: chunk.text,
				}));
			}
		}
	}
	const extractionPrice = options.config.extractionModel && options.gateway?.modelPrice
		? options.gateway.modelPrice(options.config.extractionModel) : undefined;
	const embeddingPrice = options.gateway?.modelPrice
		? options.gateway.modelPrice({ providerId: options.config.embeddingModel.providerId, model: options.config.embeddingModel.model })
		: undefined;
	const extractionCost = priceCost({ input: inputTokens, output: outputTokens }, extractionPrice);
	const embeddingCost = priceCost({ input: embeddingTokens }, embeddingPrice);
	diagnostics.push(...scan.diagnostics);
	return {
		documents,
		chunks,
		uniqueChunks,
		parseFailures,
		skipped: scan.skipped.length,
		byKind,
		extraction: {
			requests,
			requestsBeforeBatching: uniqueChunks,
			inputTokens,
			outputTokens,
			cost: extractionCost,
			model: options.config.extractionModel,
		},
		embedding: {
			texts: uniqueChunks,
			tokens: embeddingTokens,
			cost: embeddingCost,
			model: options.config.embeddingModel,
		},
		diagnostics,
	};
}
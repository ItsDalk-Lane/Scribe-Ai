import { Buffer } from 'node:buffer';
import { EmbeddingPause } from '../../communication/embeddingLimits';
import { reportedCost } from '../../communication/reportedUsage';
import { isLoopbackHost, isSecureServiceUrl } from '../../communication/serviceAddress';
import type { ModelRequest, ModelResponse, ModelService, ScribeSettings } from '../../types';
import type { EmbeddingRef, EmbeddingService, EmbeddingTarget } from '../semantic/backend';
import { guardModelConnection, queuedModelDestination } from '../settings/modelConnection';
import { isModelAvailable } from '../settings/modelAvailability';
import type { KnowledgeModelChoice } from './config';
import { sha256Hex } from './hashing';
import { KnowledgeError, knowledgeError } from './types';

export interface KnowledgeReceiverBindingInfo {
	providerId: string;
	model: string;
	identity: string;
	address: string;
	api?: string;
	local?: boolean;
	restricted?: boolean;
}

export interface KnowledgeEmbeddingBindingInfo extends KnowledgeReceiverBindingInfo {
	space: string;
	dimensions?: number;
	endpoint: string;
	/** 接收端分批约束：单批条数、单条输入上限与单批总输入上限。 */
	batch?: number;
	inputLimit?: number;
	totalLimit?: number;
}

export interface KnowledgeCompletionRequest {
	choice: KnowledgeModelChoice;
	purpose: 'extract' | 'extract-batch' | 'query-entities' | 'rerank';
	system: string;
	user: string;
	maxTokens: number;
	signal: AbortSignal;
	responseSchema?: Record<string, unknown>;
	authorize: (info: { binding: KnowledgeReceiverBindingInfo; address?: string }) => void;
	onUsage?: (usage: { inputTokens?: number; outputTokens?: number; cost?: number }) => void;
}

export interface KnowledgeEmbeddingRequest {
	ref: EmbeddingRef;
	texts: string[];
	query: boolean;
	signal: AbortSignal;
	authorize: (binding: KnowledgeEmbeddingBindingInfo) => void;
	onUsage?: (usage: { count: number; tokens?: number; durationMs?: number }) => void;
}

/** 知识库对模型层的唯一依赖面：生产走 ModelService + EmbeddingService，测试可注入假实现。 */
export interface KnowledgeGateway {
	embeddingBinding(ref: EmbeddingRef): KnowledgeEmbeddingBindingInfo | undefined;
	completionBinding(choice: KnowledgeModelChoice): KnowledgeReceiverBindingInfo | undefined;
	embed(request: KnowledgeEmbeddingRequest): Promise<Float32Array[]>;
	complete(request: KnowledgeCompletionRequest): Promise<{ content: string; usage: { inputTokens?: number; outputTokens?: number; cost?: number } }>;
	/** 仅由用户主动恢复触发：清除无重置时间的额度暂停；带重置时间的限制保持到时间到。 */
	retryEmbeddingQuota?(ref: EmbeddingRef): Promise<void>;
	modelPrice?(choice: KnowledgeModelChoice): { input: number; output: number; endpoint: string } | undefined;
	modelCapabilities?(choice: KnowledgeModelChoice): { structuredOutput?: boolean } | undefined;
	contextLimits?(choice: KnowledgeModelChoice): { contextWindow: number; maxTokens: number } | undefined;
}

export function estimateTextTokens(text: string): number {
	// 与运行时上下文预算一致，按 UTF-8 2 字节/token 保守估算。
	return Math.ceil(Buffer.byteLength(text, 'utf8') / 2);
}

function asTokenCount(value: number | undefined): number | undefined {
	return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function responseUsage(
	response: ModelResponse,
	fallback: { inputEstimate: number; outputEstimate: number },
): { inputTokens: number; outputTokens: number; cost?: number } {
	const reported = response.reportedUsage;
	const evaluated = response.estimatedUsage;
	const prompt = asTokenCount(reported?.prompt)
		?? asTokenCount((reported?.input ?? 0) + (reported?.cacheRead ?? 0) + (reported?.cacheWrite ?? 0));
	const completion = asTokenCount(reported?.output);
	const inputTokens = prompt ?? asTokenCount(evaluated?.prompt) ?? fallback.inputEstimate;
	const outputTokens = completion ?? asTokenCount(evaluated?.output) ?? fallback.outputEstimate;
	const cost = reportedCost(response.usage) ?? reportedCost(response.raw?.usage);
	return { inputTokens, outputTokens, ...(cost !== undefined ? { cost } : {}) };
}

function abortError(signal: AbortSignal): Error {
	const reason: unknown = signal.reason;
	return reason instanceof Error ? reason : new DOMException('知识库任务已中止。', 'AbortError');
}

export interface ProductionGatewayOptions {
	settings: ScribeSettings;
	models: ModelService;
	embeddings: EmbeddingService;
}

/** 生产模型适配：所有外部内容都经 ModelService.send 与 EmbeddingService，原文不进入诊断快照。 */
export class ProductionKnowledgeGateway implements KnowledgeGateway {
	constructor(private readonly options: ProductionGatewayOptions) {}

	private get settings(): ScribeSettings {
		return this.options.settings;
	}

	embeddingBinding(ref: EmbeddingRef): KnowledgeEmbeddingBindingInfo | undefined {
		const target = this.options.embeddings.target(ref);
		if (!target) return undefined;
		return this.bindingFromTarget(ref, target);
	}

	async retryEmbeddingQuota(ref: EmbeddingRef): Promise<void> {
		const { embeddings } = this.options;
		await embeddings.budget.retry(embeddings.account(ref.providerId));
	}

	private bindingFromTarget(ref: EmbeddingRef, target: EmbeddingTarget): KnowledgeEmbeddingBindingInfo {
		return {
			providerId: target.providerId,
			model: target.model,
			identity: target.identity,
			address: target.endpoint || 'local',
			api: target.local ? 'local' : 'embedding',
			local: target.local,
			restricted: target.restricted,
			space: target.space,
			endpoint: target.endpoint,
			dimensions: target.dimensions,
			batch: target.batch,
			...(target.inputLimit !== undefined ? { inputLimit: target.inputLimit } : {}),
			...(target.totalLimit !== undefined ? { totalLimit: target.totalLimit } : {}),
		};
	}

	completionBinding(choice: KnowledgeModelChoice): KnowledgeReceiverBindingInfo | undefined {
		const { settings, models } = this.options;
		if (!isModelAvailable(settings, choice, models.modelType)) return undefined;
		const route = models.modelConnection(choice.providerId, choice.model);
		const destination = queuedModelDestination(choice, models.modelConnection);
		if (!route || route.issue || !destination) return undefined;
		const parsed = URL.parse(destination.baseUrl);
		if (!parsed || !isSecureServiceUrl(parsed)) return undefined;
		const identity = sha256Hex(JSON.stringify([
			'completion', choice.providerId, choice.model, route.api, destination.baseUrl, destination.fingerprint,
			settings.communication.credentialIds?.[choice.providerId] ?? '',
			settings.communication.proxyUrl ?? '',
			settings.communication.proxyCredentialId ?? '',
		]));
		return {
			providerId: choice.providerId,
			model: choice.model,
			identity,
			address: destination.baseUrl,
			api: route.api,
			local: isLoopbackHost(parsed.hostname),
			restricted: false,
		};
	}

	modelCapabilities(choice: KnowledgeModelChoice): { structuredOutput?: boolean } | undefined {
		return this.options.models.modelCapabilities?.(choice.providerId, choice.model);
	}

	modelPrice(choice: KnowledgeModelChoice): { input: number; output: number; endpoint: string } | undefined {
		return this.options.models.modelPrice?.({ providerId: choice.providerId, model: choice.model });
	}

	contextLimits(choice: KnowledgeModelChoice): { contextWindow: number; maxTokens: number } | undefined {
		const limits = this.options.models.contextLimits?.({ providerId: choice.providerId, model: choice.model });
		return limits ? { contextWindow: limits.contextWindow, maxTokens: limits.maxTokens ?? 0 } : undefined;
	}

	async embed(request: KnowledgeEmbeddingRequest): Promise<Float32Array[]> {
		const target = this.options.embeddings.target(request.ref);
		if (!target) throw knowledgeError('embedding-failed', '所选嵌入模型当前不可用。');
		const check = (live: EmbeddingTarget) => {
			request.signal.throwIfAborted();
			request.authorize(this.bindingFromTarget(request.ref, live));
		};
		check(target);
		try {
			return await this.options.embeddings.embed(request.ref, request.texts, {
				query: request.query,
				signal: request.signal,
				dimensions: target.dimensions,
				authorize: (live) => check(live),
				onUsage: (usage) => request.onUsage?.({ count: usage.count, tokens: usage.tokens, durationMs: usage.duration }),
			});
		} catch (error) {
			if (request.signal.aborted) throw abortError(request.signal);
			if (error instanceof EmbeddingPause || error instanceof KnowledgeError) throw error;
			throw knowledgeError('embedding-failed', '嵌入调用失败（' + (error instanceof Error ? error.name : 'unknown') + '）。');
		}
	}

	async complete(request: KnowledgeCompletionRequest): Promise<{ content: string; usage: { inputTokens?: number; outputTokens?: number; cost?: number } }> {
		request.signal.throwIfAborted();
		const { settings, models } = this.options;
		const choice = request.choice;
		const binding = this.completionBinding(choice);
		if (!binding) throw knowledgeError('model-failed', '所选提炼或深度模型当前不可用。');
		const guard = guardModelConnection(settings, choice, models.modelConnection, models.modelType);
		const check = (address?: string) => {
			request.signal.throwIfAborted();
			guard();
			const live = this.completionBinding(choice);
			if (!live || live.identity !== binding.identity) throw knowledgeError('authorization-required', '模型接收方在发送前发生变化。');
			if (address) {
				const actual = URL.parse(address);
				const base = URL.parse(live.address);
				if (!actual || !base || !isSecureServiceUrl(actual) || actual.origin !== base.origin
					|| (base.pathname.replace(/\/+$/u, '') !== '' && !actual.pathname.startsWith(base.pathname.replace(/\/+$/u, '')))) {
					throw knowledgeError('authorization-required', '实际发送地址与已授权接收方不一致。');
				}
			}
			request.authorize({ binding: live, ...(address ? { address } : {}) });
		};
		check();
		let lastReceipt: import('../../types').ModelUsageReceipt | undefined;
		const payload: ModelRequest = {
			providerId: choice.providerId,
			model: choice.model,
			system: request.system,
			messages: [{ role: 'user', content: request.user }],
			tools: [],
			maxTokens: request.maxTokens,
			signal: request.signal,
			...(request.responseSchema ? { responseSchema: request.responseSchema } : {}),
			// 原文与提炼结果不得进入诊断日志或独立调用轨迹正文；轨迹只保留发送元数据。
			containsLocalEvidence: true,
			usageKind: 'knowledge',
			maxRetries: 0,
			beforeSend: async (address) => { check(address); },
			onTransmission: async (address) => { check(address); },
		};
		try {
			const response = await models.send(payload, (receipt) => { lastReceipt = receipt; });
			request.signal.throwIfAborted();
			if (response.toolCalls.length || response.stopReason !== 'end' || response.progressOnly) {
				throw knowledgeError('model-failed', '模型未完整返回结果。');
			}
			const usage = responseUsage(response, {
				inputEstimate: estimateTextTokens(request.system + request.user),
				outputEstimate: estimateTextTokens(response.content ?? ''),
			});
			const merged = {
				inputTokens: usage.inputTokens,
				outputTokens: usage.outputTokens,
				...((usage.cost ?? lastReceipt?.cost) !== undefined ? { cost: usage.cost ?? lastReceipt?.cost } : {}),
			};
			request.onUsage?.(merged);
			return { content: response.content, usage: merged };
		} catch (error) {
			if (request.signal.aborted) throw abortError(request.signal);
			if (error instanceof KnowledgeError) throw error;
			throw knowledgeError('model-failed', '模型调用失败（' + (error instanceof Error ? error.name : 'unknown') + '）。');
		}
	}
}

export function createProductionKnowledgeGateway(options: ProductionGatewayOptions): KnowledgeGateway {
	return new ProductionKnowledgeGateway(options);
}
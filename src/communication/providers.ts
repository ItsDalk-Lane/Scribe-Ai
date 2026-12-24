import { modelStopReason, modelStreamEvent, replayPiReply, savePiReply } from './piConversation';
import { createHash } from 'node:crypto';
import { recordAuxiliaryStream } from './auxiliaryStreamAudit';
import type { OutgoingRequest, TransmissionObserver } from './requestSnapshot';
import { randomUUID } from 'node:crypto';
import { access } from 'node:fs/promises';
import { clearTimeout, setTimeout } from 'node:timers';
import type {
	AnyModel,
	AssistantMessage,
	AssistantMessageEventStream,
	Api,
	Context,
	ImageContent,
	JsonObject,
	Message as PiMessage,
	Model,
	MutableModels,
	Provider,
	SimpleStreamOptions,
	ThinkingLevel,
} from '@earendil-works/pi-ai';
import { builtinModels } from '@earendil-works/pi-ai/providers/all';
import { registerLazyOAuthFlows } from '@earendil-works/pi-ai/lazy-oauth';
import { clampThinkingLevel, createProvider, getSupportedThinkingLevels, isContextOverflow, isRetryableAssistantError } from '@earendil-works/pi-ai';
import * as anthropicMessages from '@earendil-works/pi-ai/api/anthropic-messages';
import * as azureOpenaiResponses from '@earendil-works/pi-ai/api/azure-openai-responses';
import * as bedrockConverseStream from '@earendil-works/pi-ai/api/bedrock-converse-stream';
import * as googleGenerativeAi from '@earendil-works/pi-ai/api/google-generative-ai';
import * as googleVertex from '@earendil-works/pi-ai/api/google-vertex';
import * as mistralConversations from '@earendil-works/pi-ai/api/mistral-conversations';
import * as openaiCodexResponses from '@earendil-works/pi-ai/api/openai-codex-responses';
import * as openaiCompletions from '@earendil-works/pi-ai/api/openai-completions';
import * as openaiResponses from '@earendil-works/pi-ai/api/openai-responses';
import * as piMessages from '@earendil-works/pi-ai/api/pi-messages';
import { fetchArkPublicModelCatalog } from './arkModelCatalog';
import { BAILIAN_TOKEN_PLAN_BASE_URL, checkMiniMaxPlanKey, EXTRA_IMAGE_LIMITS, EXTRA_PROVIDERS, MINIMAX_M_PLAN_ORIGINS, miniMaxPlanBaseUrl } from './extraProviders';
import { documentedModelDetails, documentedRouteDetails, enrichModelsDevIntrinsicDetails, fetchLmStudioModelDetails, fetchOllamaModels, fetchModelList, fetchPiModelCatalog,
	mergeModelCatalogDetails, ModelCatalogHttpError, readModelsDevCatalog, sourceModelCatalogDetails, stripProtocolCatalogDetails,
	stripProtocolCatalogMap, thinkingOffOf } from './modelCatalog';
import { createPublicCatalogCache, type PublicCatalogCache } from './publicCatalogCache';
import { fetchBailianTokenPlanCatalog } from './bailianModelCatalog';
import { ACCOUNT_CATALOGS, fetchAccountModelCatalog } from './modelCatalogAccounts';
import { fetchOfficialModelCatalog } from './modelCatalogProviders';
import { openCodeConnection } from './openCodeModels';
import { embeddingConnection } from './embeddingConnection';
import { providerEmbeddings } from './embeddings';
import { supplementEmbeddings } from './embeddingCatalog';
import { embeddingCandidates, embeddingName, isQwenPayg } from './embeddingProfiles';
import { resolveModelConnection } from './modelConnection';
import { applyResponseSchema, supportsResponseSchema } from './modelFeatures';
import { bufferedGroqSchemaFetch, needsBufferedGroqSchema } from './groqSchema';
import { addRollingCacheBreakpoint, ANTHROPIC_CACHE_LOOKBACK_POSITIONS, anthropicBlockFingerprint, extractAnthropicCacheBreakpoints, findAnthropicMessageByText, messageBreakpointReferences, type SavedCacheBreakpoint } from './prefixCache';
import { CacheWarmer, summarizeWarmingForNextRequest, type CacheWarmingCaptureMeta, type CacheWarmingReason, type SavedCacheWarmingEvent } from './cacheWarmer';
import {
	PREFIX_FINGERPRINT_VERSION,
	PREFIX_RECORD_VERSION,
	PrefixTracker,
	canReusePreviousBreakpoints,
	preparePrefixPayload,
	prefixRouteKey,
	type PreparedPrefixInput,
	type PrefixCacheRetention,
	type PrefixOutcome,
	type PrefixProviderCache,
	type PrefixTransport,
	type SavedPrefixBaseline,
	type SavedPrefixDiagnostic,
} from './prefixStability';
import { applyModelFileRef, DEEPSEEK_FILE_CONNECTION, DEEPSEEK_FILE_ORIGIN, FILE_PARSING_MODEL } from './modelFiles';
import { applyModelPdf, redactPdfError, supportsPdfInput } from './modelPdf';
import { applyModelVideo, catalogVideoInput, nativeVideoFormat, videoTakesOnlyUrls } from './modelVideo';
import { bindRequestConfirmation, confirmModelRequest, releaseRequestConfirmation } from './modelRequestConfirmation';
import type { ModelRequestConfirmation } from './modelRequestConfirmation';
import { createNodeFetch, diagnosticFetch, modelNodeFetch, nodeFetch } from './nodeFetch';
import { diagnostics } from './diagnostics';
import { toLogEntry } from './events';
import { captureRequest, noteResponse, outgoingOf, providerRequestId } from './requestSnapshot';
import { isLoopbackHost, isSecureServiceUrl, traceServiceAddress } from './serviceAddress';
import { captureReportedUsage, reportedCost } from './reportedUsage';
import { usageCheckpoints } from './usageCheckpoints';
import { estimatePromptTokens } from './inputUsage';
import { parseContextOverflowLimits } from './overflowLimits';
import { contextComposition } from './contextComposition';
import { ContextOverflowError, RetryableModelError } from '../types';
import { knownMediaModelType, confirmedCatalogModelType } from '../orchestration/settings/mediaSettings';
import { isTextModel } from '../orchestration/settings/modelAvailability';
import { isBuiltInThinkingLevel, isThinkingLevel } from '../orchestration/settings/thinking';
import type {
	ConfiguredModelType,
	CredentialStore,
	Message,
	CustomProviderDef,
	ModelCatalogDetails,
	ModelCatalogResult,
	ModelConnection,
	ModelConnectionIssue,
	ModelOverride,
	ModelProviderInfo,
	ModelRequest,
	ModelResponse,
	ModelService,
	ModelStream,
	ModelStreamEvent,
	ReportedUsage,
	Transport,
	UploadedFile,
} from '../types';

import { promptText } from '../orchestration/context/promptXml';
import type { ToolTransport } from '../tools/toolWindow';
import { applyAnthropicDeferredToolSearch, supportsAnthropicDeferredToolSearch } from './anthropicToolSearch';

// 文件上传与解析最多各用 120 秒，模型请求的默认首字节超时不适用于这个端点。
const fileUploadFetch = createNodeFetch(undefined, {
	timeouts: { connectMs: 60_000, firstByteMs: 300_000, streamIdleMs: 300_000 },
	observer: (event, owner) => diagnostics.record(toLogEntry(event), owner),
});

function toPiMessage(message: Message, images?: ImageContent[]): PiMessage {
	const timestamp = Date.now();
	const text = promptText(message);
	if (message.role === 'system') return {
		role: 'system', content: text, timestamp,
		...(message.toolsAdded?.length && { toolsAdded: message.toolsAdded.map(({ name, description, inputSchema }) => ({
			name, description, parameters: inputSchema,
		})) }),
		...(message.toolsRemoved?.length && { toolsRemoved: message.toolsRemoved.map((name) => ({ name })) }),
	};
	if (message.role === 'user') return { role: 'user', content: images?.length
		? [...(text ? [{ type: 'text' as const, text: text }] : []), ...images] : text, timestamp };
	if (message.role === 'tool') {
		if (!message.toolCallId) throw new Error('Tool messages require toolCallId');
		return {
			role: 'toolResult',
			toolCallId: message.toolCallId,
			toolName: message.toolName ?? message.toolCallId,
			content: [{ type: 'text', text: message.imageRefs?.length && !images?.length
				? text + '\n(This model request did not include the image returned by this tool.)' : text }, ...(images ?? [])],
			isError: message.isError ?? false,
			timestamp,
		};
	}
	const raw = message.rawAssistant;
	if (raw) return replayPiReply(raw);
	return {
		role: 'assistant',
		content: [
			...(text ? [{ type: 'text' as const, text: text }] : []),
			...(message.toolCalls ?? []).map((call) => ({
				type: 'toolCall' as const,
				id: call.id,
				name: call.name,
				arguments: call.input as JsonObject,
			})),
		],
		api: 'openai-completions',
		provider: 'scribe-history',
		model: 'unknown',
		usage: {
			input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: message.toolCalls?.length ? 'toolUse' : 'stop',
		timestamp,
	};
}

/** 按最终解析出的模型能力决定声明方式，不能只按服务商或协议名字猜。 */
export function toolTransportForModel(model: Pick<Model<Api>, 'api' | 'compat'>): ToolTransport {
	const compat = model.compat as Record<string, unknown> | undefined;
	const mid = compat?.supportsMidConvoSystemMessages === true;
	switch (model.api) {
		case 'anthropic-messages':
			return mid && compat?.supportsMidConvoToolChanges === true ? 'native-changes' : 'flat';
		case 'openai-responses':
		case 'azure-openai-responses':
		case 'openai-codex-responses':
			// 与本地 openai-responses-shared 的 getResponsesToolSupport 一致：
			// additional_tools 需要 mid，而 tool search 本身就是增量追加能力。
			if (mid && compat?.supportsAdditionalTools === true) return 'native-changes';
			if (compat?.supportsToolSearch === true) return 'native-additions';
			return 'flat';
		case 'openai-completions':
			return mid && compat?.supportsMidConvoToolAdditions === true ? 'native-additions' : 'flat';
		default:
			return 'flat';
	}
}

const incrementalToolCompatKeys = [
	'supportsMidConvoToolChanges', 'supportsMidConvoToolAdditions', 'supportsAdditionalTools', 'supportsToolSearch',
] as const;

/** 改写地址或 cloneFrom 后只撤销未确认的增量工具能力，其它推理、严格模式等兼容项保持原样。 */
function stripUnconfirmedIncrementalToolCompat(compat: Model<Api>['compat']): Model<Api>['compat'] | undefined {
	if (!compat) return compat;
	const record = compat as Record<string, unknown>;
	if (!incrementalToolCompatKeys.some((key) => record[key] === true)) return compat;
	const next = { ...record };
	for (const key of incrementalToolCompatKeys) delete next[key];
	return next;
}

function openAiGpt54OrLater(id: string): boolean {
	const match = /^gpt-(\d+)(?:\.(\d+))?(?:$|[-_])/iu.exec(id);
	if (!match) return false;
	const major = Number(match[1]);
	const minor = Number(match[2] ?? 0);
	return major > 5 || (major === 5 && minor >= 4);
}

function toContext(request: ModelRequest, toolsEnabled: boolean, images?: Map<number, ImageContent[]>): Context {
	return {
		systemPrompt: request.system,
		messages: request.messages.map((message, index) => toPiMessage(message, images?.get(index))),
		tools: toolsEnabled ? request.tools.map((tool) => ({
			name: tool.name,
			description: tool.description,
			parameters: tool.inputSchema,
		})) : [],
	};
}

function configuredThinking(override: ModelOverride | undefined): string[] | undefined {
	return Array.isArray(override?.thinkingLevels) ? override.thinkingLevels : override?.thinkingLevel ? [override.thinkingLevel] : undefined;
}

function reasoningLevels(model: Model<Api>, override: ModelOverride | undefined, off = false): string[] {
	const required = model.thinkingLevelMap?.off === null;
	const enabled = override?.capabilities?.reasoning;
	if ((!model.reasoning && enabled !== true) || (enabled === false && !required)) return [];
	const supported = getSupportedThinkingLevels({ ...model, reasoning: true });
	const configured = configuredThinking(override);
	if (!configured) return supported;
	const allowed = [...new Set(configured.filter((level) => isThinkingLevel(level) && (
		(isBuiltInThinkingLevel(level) && supported.includes(level))
		|| (override?.literalThinkingLevels && level !== 'off' && level !== 'minimal')
	)))];
	const levels = required && !allowed.length ? supported : allowed;
	// 目录确认能关闭而目录档位里没有「关」时补到首位；默认档位仍取目录档位的第一档。
	return off && levels.length && supported.includes('off') && !levels.includes('off') ? ['off', ...levels] : levels;
}

function defaultReasoning(model: Model<Api>, override: ModelOverride | undefined, levels: string[]): string | undefined {
	const configured = configuredThinking(override)?.find((level) => levels.includes(level));
	if (configured) return configured;
	if (model.thinkingLevelMap?.off !== null && override?.capabilities?.reasoning !== true) return undefined;
	const low = clampThinkingLevel({ ...model, reasoning: true }, 'low');
	return low !== 'off' && levels.includes(low) ? low : levels.find((level) => level !== 'off');
}

function selectedReasoning(model: Model<Api>, override: ModelOverride | undefined, levels: string[], preferred?: string | null): string | undefined {
	if (preferred && levels.includes(preferred)) return preferred;
	return defaultReasoning(model, override, levels) ?? (preferred ? levels[0] : undefined);
}

/** 关闭值已知时随请求发送原值，否则按服务商默认方式关闭。 */
function offValue(model: Model<Api>): true | string {
	return typeof model.thinkingLevelMap?.off === 'string' ? model.thinkingLevelMap.off : true;
}

function resolveReasoning(model: Model<Api>, override: ModelOverride | undefined, requested?: string | null, off = false): string | undefined {
	if (requested === null && model.thinkingLevelMap?.off !== null) return undefined;
	const levels = reasoningLevels(model, override, off);
	const level = selectedReasoning(model, override, levels, requested);
	return level === 'off' ? undefined : level;
}

function payloadIncludesEffort(payload: unknown, effort: string): boolean {
	const fields = payload as {
		reasoning_effort?: unknown;
		reasoningEffort?: unknown;
		reasoning?: { effort?: unknown };
		thinking?: unknown;
		output_config?: { effort?: unknown };
		additionalModelRequestFields?: unknown;
	} | undefined;
	return !!fields && (fields.reasoning_effort === effort || fields.reasoningEffort === effort
		|| fields.reasoning?.effort === effort || fields.thinking === effort || fields.output_config?.effort === effort
		|| payloadIncludesEffort(fields.additionalModelRequestFields, effort));
}

function toResponse(message: AssistantMessage, reportedUsage: ReportedUsage, pdfInput: boolean): ModelResponse {
	const error = pdfInput ? redactPdfError(message.errorMessage) : message.errorMessage;
	if (isContextOverflow(message)) throw new ContextOverflowError(error, parseContextOverflowLimits(error));
	if (isRetryableAssistantError(message)) throw new RetryableModelError(error);
	if (message.stopReason === 'error' || message.stopReason === 'aborted') {
		throw new Error(error || `Model request ${message.stopReason}`);
	}
	const stopReason = modelStopReason(message.stopReason);
	const raw = savePiReply(message);
	let thinking = '', content = '';
	const toolCalls: ModelResponse['toolCalls'] = [];
	for (const block of raw.content) {
		if (block.type === 'text') content += block.text;
		else if (block.type === 'thinking') thinking += block.thinking;
		else if (block.type === 'toolCall') toolCalls.push({ id: block.id, name: block.name, input: block.input });
	}
	return {
		content, ...(thinking && { thinking }), toolCalls,
		stopReason,
		usage: raw.usage,
		reportedUsage,
		raw,
	};
}

class PiModelStream implements ModelStream {
	inputComplete = false;
	private completed?: Promise<ModelResponse>;
	private failure?: Error;

	constructor(
		private source: AssistantMessageEventStream | Promise<AssistantMessageEventStream>,
		private controller: AbortController,
		private cleanup: ((settle: boolean) => void) | undefined,
		private usage: ReturnType<typeof captureReportedUsage>,
		private confirmation: ModelRequestConfirmation | undefined,
		private structuredOutput: boolean,
		private pdfInput: boolean,
		private publishUsage: ((receipt: import('../types').ModelUsageReceipt) => Promise<void>) | undefined,
		private onOutcome?: (outcome: { status: 'ended' | 'limit' | 'failed' | 'cancelled'; output?: string; error?: string }) => void,
	) {}

	private close() {
		const cleanup = this.cleanup;
		this.cleanup = undefined;
		this.failure ??= this.confirmation?.failure;
		this.confirmation = undefined;
		this.publishUsage = undefined;
		cleanup?.(true);
	}

	[Symbol.asyncIterator](): AsyncIterator<ModelStreamEvent> {
		const iterate = async function* (this: PiModelStream) {
			let finished = false;
			try {
				const source = await this.source;
				// The SDK resolves result() at the terminal event independently of consumption.
				// Observe it without peeking into its private queue or reading ahead.
				void source.result().then(() => { this.inputComplete = true; }, () => {});
				for await (const event of source) {
					const update = modelStreamEvent(event);
					if (update) yield update;
				}
				finished = true;
			} finally {
				// 正常结束还要等 result 合入最终费用。提前退出则关闭上游，结算已知用量。
				if (finished) this.cleanup?.(false);
				else this.cancel();
			}
		};
		return iterate.call(this)[Symbol.asyncIterator]();
	}

	result(): Promise<ModelResponse> {
		return this.completed ??= this.finish();
	}

	private async finish(): Promise<ModelResponse> {
		try {
			const response = await (await this.source).result();
			const failure = this.confirmation?.failure ?? this.failure;
			if (failure) throw failure;
			const reportedUsage = this.usage.read();
			const estimatedUsage = this.usage.estimate();
			const usageStatus = Object.keys(reportedUsage).length || estimatedUsage ? this.usage.status()
				: response.stopReason === 'error' || response.stopReason === 'aborted' ? 'provisional' : 'final';
			await this.publishUsage?.({ reportedUsage, ...(estimatedUsage && { estimatedUsage }), cost: reportedCost(response.usage), usageStatus });
			const result = toResponse(response, reportedUsage, this.pdfInput);
			if (estimatedUsage) result.estimatedUsage = estimatedUsage;
			if (usageStatus === 'provisional') result.usageStatus = usageStatus;
			const outcomeStatus = response.stopReason === 'aborted' ? 'cancelled'
				: response.stopReason === 'error' ? 'failed'
					: result.stopReason === 'limit' ? 'limit' : 'ended';
			this.onOutcome?.({ status: outcomeStatus, output: result.content, error: response.errorMessage });
			if (!this.structuredOutput) return result;
			if (result.stopReason === 'end' && !result.toolCalls.length) {
				try { JSON.parse(result.content); } catch { throw new Error('模型未返回有效的结构化 JSON。'); }
			}
			return { ...result, structuredOutput: true };
		} catch (cause) {
			const cancelled = this.controller.signal.aborted;
			this.onOutcome?.({ status: cancelled ? 'cancelled' : 'failed', error: cause instanceof Error ? cause.message : String(cause) });
			throw cause;
		} finally {
			this.close();
			this.usage.reset();
		}
	}

	cancel(reason?: unknown): void {
		if (!this.cleanup) return;
		const error = reason instanceof Error ? reason : new Error(typeof reason === 'string' ? reason : 'Cancelled');
		this.controller.abort(error);
		// 先解除上游监听。即使调用方不再取结果，仍由同一个结算任务提交末帧用量和费用。
		this.cleanup(false);
		this.usage.releaseText();
		void this.result().catch(() => {});
	}
}

/** 服务商自带地址：provider 级字段优先，其次取模型里唯一的那个地址（各模型不一致时返回空） */
function providerBaseUrl(provider: Provider): string {
	const urls = new Set(
		provider.getModels()
			.map((model) => model.baseUrl)
			.filter((url): url is string => Boolean(url)),
	);
	return provider.baseUrl ?? (urls.size === 1 ? [...urls][0] ?? '' : '');
}

function specializedCatalogModels(catalog: ModelCatalogResult): string[] {
	return [...catalog.details ?? []].flatMap(([id, { type }]) => type && type !== 'text' ? [id] : []);
}

function catalogSignal(signal?: AbortSignal): AbortSignal {
	const timeout = AbortSignal.timeout(15_000);
	return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function normalizeModelAddress(address?: string): string {
	return (URL.parse(address ?? '')?.href ?? address ?? '').replace(/\/+$/u, '');
}

function piNonChatType(model: AnyModel): 'image' | 'other' | undefined {
	return model.type === 'image' ? 'image' : model.type === 'classifier' ? 'other' : undefined;
}

function piNonChatTypes(provider: Provider): Map<string, ConfiguredModelType> {
	const types = new Map<string, ConfiguredModelType>();
	const chat = new Set(provider.getModels().map(({ id }) => id));
	for (const model of provider.getAllModels?.() ?? []) {
		const type = piNonChatType(model);
		if (type && !chat.has(model.id)) types.set(model.id, type);
	}
	return types;
}

function piCatalogDetails(provider: Provider): Map<string, ModelCatalogDetails> {
	const details = new Map<string, ModelCatalogDetails>(provider.getModels().map((model) => [model.id, {
		type: 'text',
		...(model.contextWindow > 0 && { contextWindow: model.contextWindow }),
		...(model.maxTokens > 0 && { maxTokens: model.maxTokens }),
		inputModalities: model.input,
		outputModalities: ['text'],
		reasoning: model.reasoning,
		thinkingLevels: getSupportedThinkingLevels(model).filter((level) => level !== 'off'),
	}]));
	for (const [id, type] of piNonChatTypes(provider)) details.set(id, { type });
	return details;
}

const API_MODULES = {
	'anthropic-messages': anthropicMessages,
	'azure-openai-responses': azureOpenaiResponses,
	'bedrock-converse-stream': bedrockConverseStream,
	'google-generative-ai': googleGenerativeAi,
	'google-vertex': googleVertex,
	'mistral-conversations': mistralConversations,
	'openai-codex-responses': openaiCodexResponses,
	'openai-completions': openaiCompletions,
	'openai-responses': openaiResponses,
	'pi-messages': piMessages,
};

/** 服务商自带协议：各模型协议一致时返回该协议，不一致时返回空 */
function providerProtocol(provider: Provider): string {
	const protocols = new Set(provider.getModels().map((model) => model.api));
	return protocols.size === 1 ? [...protocols][0] ?? '' : '';
}

/** 可切换的协议：pi-ai 内置的全部对话协议实现 */
export const API_PROTOCOLS = Object.keys(API_MODULES);

const CONNECTION_ERRORS: Record<ModelConnectionIssue, string> = {
	'unknown-provider': '未找到模型服务商。',
	'missing-protocol': '无法确认此模型的 API 协议，请在模型配置中选择。',
	'unsupported-protocol': '插件未接通此 API 协议，请重新选择。',
	'missing-address': '无法确认此协议的 Base URL，请填写对应的请求地址。',
	'invalid-address': '远程模型服务需要 HTTPS 地址；本机回环地址可以使用 HTTP。',
	'incompatible-address': 'Base URL 与所选 API 协议或 OpenCode 套餐不匹配，请更正地址或清空以自动选择。',
};
const redirectStatuses = new Set([301, 302, 303, 307, 308]);

/** 这些协议强制要求请求体携带 max_tokens；其他协议在模型输出上限未知时应省略，交由服务端决定。 */
const MAX_TOKENS_REQUIRED_APIS = new Set(['anthropic-messages', 'bedrock-converse-stream']);
const PROTOCOL_REQUIRED_MAX_TOKENS_FALLBACK = 16384;

function stripUnknownMaxTokensPayload(payload: unknown, api: string): unknown {
	if (MAX_TOKENS_REQUIRED_APIS.has(api) || !payload || typeof payload !== 'object' || Array.isArray(payload)) return payload;
	const record = payload as Record<string, unknown>;
	if (api === 'google-generative-ai' || api === 'google-vertex') {
		const generationConfig = record.generationConfig;
		if (!generationConfig || typeof generationConfig !== 'object' || Array.isArray(generationConfig)
			|| !('maxOutputTokens' in generationConfig)) return payload;
		const { maxOutputTokens: _omitted, ...restConfig } = generationConfig as Record<string, unknown>;
		return { ...record, generationConfig: restConfig };
	}
	if (!('max_tokens' in record) && !('max_completion_tokens' in record) && !('max_output_tokens' in record)) return payload;
	const next = { ...record };
	delete next.max_tokens;
	delete next.max_completion_tokens;
	delete next.max_output_tokens;
	return next;
}

interface ModelServiceOptions {
	additionalProviders?: Provider[];
	/** 运行时读取，保存设置后无需重建服务；空值表示用服务商自带地址 */
	baseUrls?: () => Record<string, string>;
	/** 运行时读取；空值表示用模型自带协议 */
	protocols?: () => Record<string, string>;
	/** 每模型覆盖配置，优先级高于服务商级 baseUrls/protocols */
	modelOverrides?: () => Record<string, Record<string, ModelOverride>>;
	/** 自建服务商（自定义端点/本地模型）：按设置现算，模型 ID 由用户手填 */
	customProviders?: () => CustomProviderDef[];
	/** 跨服务实例共享的第三方模型目录缓存（含内存/磁盘与 ETag 条件请求）。 */
	publicCatalogCache?: PublicCatalogCache;
	catalogProtocol?: (providerId: string, model: string) => string | undefined;
	catalogDetails?: (providerId: string, model: string, baseUrl?: string) => ModelCatalogDetails | undefined;
	/** 每次实际发出的请求结算后调用；不传则不记用量账本。 */
	recordUsage?: (usage: import('../types').ModelUsageEvent) => Promise<void>;
	/** 无对话捕获上下文的非对话请求（如快捷操作、行内补全、独立摘要）结算后调用；用于写入轻量调用轨迹。 */
	recordStandaloneTrace?: (trace: {
		at: number; endedAt: number; providerId: string; model: string; api: string; baseUrl: string; address: string;
		kind: import('../types').ModelUsageKind; status: 'ended' | 'limit' | 'failed' | 'cancelled';
		httpStatus?: number; receipt: import('../types').ModelUsageReceipt;
		system?: string; messages: ReadonlyArray<{ role: string; content: string }>; output?: string; error?: string;
	}) => Promise<void>;
}

/** pi-ai 负责全部内置 Provider 的协议与能力差异，本层只转换插件契约并注入连接条件。 */
export function createModelService(
	credentials: CredentialStore,
	transport: Transport,
	serviceOptions: ModelServiceOptions = {},
): ModelService & { refreshRadiusMediaLogin: (signal: AbortSignal, check?: () => void) => Promise<void> } {
	registerLazyOAuthFlows();
	const publicCatalogCache = serviceOptions.publicCatalogCache ?? createPublicCatalogCache();
	const models: MutableModels = builtinModels({ credentials, authContext: {
		env: async () => undefined,
		async fileExists(path) {
			const credential = await credentials.read('google-vertex');
			if (credential?.type !== 'api_key' || !path || path !== credential.env?.GOOGLE_APPLICATION_CREDENTIALS) return false;
			return access(path).then(() => true, () => false);
		},
	} });
	const bundledFileModel = models.getModel(FILE_PARSING_MODEL.providerId, FILE_PARSING_MODEL.model);
	for (const provider of serviceOptions.additionalProviders ?? []) models.setProvider(provider);
	// 目录外第一方服务商：带完整元数据注册成普通 Provider，与内置服务商共用请求/覆盖/聚合逻辑
	const zeroCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	for (const def of EXTRA_PROVIDERS) {
		const cloned = def.cloneFrom
			? (models.getProvider(def.cloneFrom)?.getModels() ?? [])
				.filter((model) => !def.cloneModelIds || def.cloneModelIds.includes(model.id))
				.map<Model<Api>>((model) => ({ ...model, api: def.api, provider: def.id, baseUrl: def.baseUrl }))
			: [];
		const extra = def.models.map<Model<Api>>((model) => ({
			...model,
			api: def.api,
			provider: def.id,
			baseUrl: def.baseUrl,
			cost: zeroCost,
			inputLimits: model.inputLimits ?? EXTRA_IMAGE_LIMITS,
		}));
		const byId = new Map([...cloned, ...extra].map((model) => [model.id, model]));
		models.setProvider(createProvider({
			id: def.id,
			name: def.name,
			baseUrl: def.baseUrl,
			auth: {
				apiKey: {
					name: def.name,
					resolve: async ({ credential }) => {
						if (credential?.type !== 'api_key' || !credential.key) return;
						checkMiniMaxPlanKey(def.id, credential.key);
						return { auth: { apiKey: credential.key } };
					},
				},
			},
			models: [...byId.values()],
			api: API_MODULES,
		}));
	}

	// 自建服务商没有目录元数据：使用中性聊天模型，避免继承任意内置模型的推理/模态行为
	const registered = new Set<string>();
	let customVersion = '';
	const syncCustomProviders = (): void => {
		const defs = serviceOptions.customProviders?.() ?? [];
		const version = JSON.stringify(defs);
		if (version === customVersion) return;
		customVersion = version;
		const live = new Set<string>();
		for (const def of defs) {
			live.add(def.id);
			models.setProvider(createProvider({
				id: def.id,
				name: def.label || def.id,
				baseUrl: def.baseUrl,
				auth: {
					apiKey: {
						name: def.label || def.id,
						// 只认本插件密钥库里的 API key；本地服务可无 key，给占位值避免 SDK 拒绝空 key
						resolve: async ({ credential }) => ({
							auth: { apiKey: credential?.type === 'api_key' && credential.key ? credential.key : 'local' },
						}),
					},
				},
				models: def.models.map<Model<Api>>((id) => ({
					id,
					name: id,
					provider: def.id,
					baseUrl: def.baseUrl,
					api: def.protocol || 'openai-completions',
					reasoning: false,
					input: ['text'],
					cost: zeroCost,
					// 无官方元数据时保持 0（未知），避免用伪造上限冒充真实规格或截断长输出
					contextWindow: 0,
					maxTokens: 0,
				})),
				api: API_MODULES,
			}));
		}
		for (const id of registered) if (!live.has(id)) models.deleteProvider(id);
		registered.clear();
		for (const id of live) registered.add(id);
	};

	const effectiveContextWindow = (configured: number, loaded?: number) =>
		loaded && loaded > 0 ? (configured > 0 ? Math.min(configured, loaded) : loaded) : configured;

	const contextLimits = ({ providerId, model: modelId }: Pick<ModelRequest, 'providerId' | 'model'>) => {
		const route = resolve(providerId, modelId);
		const { override, exact } = route;
		const details = connectionCatalogDetails(providerId, modelId, route);
		// 自建服务商目录中的窗口只是占位；推理端明确上报运行时加载长度时，以不超过该运行时上限为准。
		const model = registered.has(providerId) ? undefined : exact;
		const configured = override?.contextWindow || details?.contextWindow || model?.contextWindow || 0;
		return {
			contextWindow: effectiveContextWindow(configured, details?.loadedContextWindow),
			maxTokens: override?.maxTokens || details?.maxTokens || model?.maxTokens || 0,
		};
	};
	const extended = new Map<string, Provider>();
	const ensureAdapter = (provider: Provider, api: string) => {
		const native = (selected: string) => Boolean(openCodeConnection(provider.id, selected))
			|| provider.getModels().some((entry) => entry.api === selected);
		if (registered.has(provider.id) || extended.get(provider.id) === provider || native(api)) return;
		// 按每个请求的协议选适配器，保留服务商的目录和原生请求处理。
		const generic = createProvider({ id: provider.id, auth: provider.auth, models: [], api: API_MODULES });
		const adapter = (model: Model<Api>) => native(model.api) ? provider : generic;
		const updated: Provider = {
			...provider,
			stream: (model, context, options) => adapter(model).stream(model, context, options),
			streamSimple: (model, context, options) => adapter(model).streamSimple(model, context, options),
		};
		models.setProvider(updated);
		extended.set(provider.id, updated);
	};
	const resolve = (providerId: string, id: string, useModelOverride = true) => {
		syncCustomProviders();
		const provider = models.getProvider(providerId);
		const exact = models.getModel(providerId, id);
		const override = serviceOptions.modelOverrides?.()[providerId]?.[id];
		const connection = resolveModelConnection({
			provider, model: exact, modelOverride: useModelOverride ? override : undefined, protocols: API_PROTOCOLS,
			catalogProtocol: serviceOptions.catalogProtocol?.(providerId, id),
			providerOverride: { protocol: serviceOptions.protocols?.()[providerId], baseUrl: serviceOptions.baseUrls?.()[providerId] },
		});
		// A chat protocol (or lack of a unique one) never chooses the embedding endpoint.
		const configured = serviceOptions.baseUrls?.()[providerId] || (registered.has(providerId) ? provider?.baseUrl : undefined);
		const catalogBase = provider && !registered.has(providerId)
			&& normalizeModelAddress(providerBaseUrl(provider)) === normalizeModelAddress(configured) ? undefined : configured;
		const maybeEmbedding = !exact || registered.has(providerId) || !!override?.embedding || override?.type === 'embedding';
		const type = maybeEmbedding ? serviceOptions.catalogDetails?.(providerId, id, catalogBase)?.type : undefined;
		const embedding = type === 'embedding' || (!type && (override?.type === 'embedding' || !!override?.embedding
			|| embeddingName(id) && embeddingCandidates(providerId, configured || provider?.baseUrl || '').includes(id)));
		if (embedding && provider) {
			const resource = ['google-vertex', 'amazon-bedrock', 'cloudflare-workers-ai', 'cloudflare-ai-gateway', 'azure'].includes(providerId)
				? credentials.embeddingResources?.(providerId) : undefined;
			return { provider, exact, override, embeddingType: type === 'embedding' || (!override?.type && !registered.has(providerId)),
				connection: embeddingConnection(providerId, connection, useModelOverride ? override?.embedding : undefined, resource) };
		}
		return { provider, exact, override, connection };
	};
	/** 本服务商的官方连接：不是自建服务商，也没有给服务商另填地址。 */
	const ownConnection = (providerId: string, provider: Provider<Api> | undefined, override: ModelOverride | undefined) => {
		const configured = serviceOptions.baseUrls?.()[providerId];
		return !registered.has(providerId) && !override?.baseUrl
			&& !(provider && configured && normalizeModelAddress(configured) !== normalizeModelAddress(providerBaseUrl(provider)));
	};
	const confirmedOfficialRoute = (providerId: string, provider: Provider<Api>, exact: Model<Api> | undefined,
		override: ModelOverride | undefined, api: string) => Boolean(exact && provider
		&& builtinProviderIds.has(providerId) && !extraProviderIds.has(providerId) && !additionalProviderIds.has(providerId)
		&& !registered.has(providerId) && ownConnection(providerId, provider, override)
		&& exact.provider === providerId && exact.api === api);
	/** 仅已确认的 OpenAI 官方 Responses 路由补客户端 tool_search 能力，保留更强的已有 compat。 */
	const routeCompat = (providerId: string, provider: Provider<Api>, exact: Model<Api> | undefined,
		override: ModelOverride | undefined, api: string): Model<Api>['compat'] | undefined => {
		if (!exact || exact.api !== api) return undefined;
		const confirmed = confirmedOfficialRoute(providerId, provider, exact, override, api);
		let compat = exact.compat;
		if (confirmed && providerId === 'openai' && exact.api === 'openai-responses' && api === 'openai-responses'
			&& openAiGpt54OrLater(exact.id)
			&& (exact.compat as Record<string, unknown> | undefined)?.supportsMidConvoSystemMessages === true
			&& (exact.compat as Record<string, unknown> | undefined)?.supportsToolSearch !== true) {
			compat = { ...(exact.compat ?? {}), supportsToolSearch: true };
		}
		return confirmed ? compat : stripUnconfirmedIncrementalToolCompat(compat);
	};
	const anthropicDeferredRoute = (providerId: string, provider: Provider<Api> | undefined, override: ModelOverride | undefined,
		model: Model<Api> | undefined) => Boolean(provider && model && providerId === 'anthropic' && !registered.has(providerId)
		&& ownConnection(providerId, provider, override) && model.api === 'anthropic-messages'
		&& supportsAnthropicDeferredToolSearch(model.id, model.compat as Record<string, unknown> | undefined));

	/** 能否关闭推理：本连接的目录说明优先；官方连接沿用本服务商的内置记录；自建、另填地址或手动添加的型号看任一内置服务商的同名记录。 */
	function offSupport(providerId: string, id: string, details: ModelCatalogDetails | undefined, exact: Model<Api> | undefined, own: boolean) {
		const off = thinkingOffOf(details);
		if (off !== undefined) return off;
		const bundled = exact && !registered.has(providerId) ? exact : undefined;
		const verdict = (model: Model<Api>) => !model.reasoning ? undefined : model.thinkingLevelMap?.off !== null ? offValue(model) : false;
		if (own && bundled) return verdict(bundled);
		for (const provider of models.getProviders()) {
			for (const model of provider.getModels()) {
				if (model.id === id && model.reasoning && model.thinkingLevelMap?.off !== null) return offValue(model);
			}
		}
		return bundled && verdict(bundled);
	}

	const thinkingOptions: ModelService['thinkingOptions'] = ({ providerId, model: modelId }, preferred) => {
		const { model, override, off } = requestModel(providerId, modelId);
		if (!model) return { levels: [] };
		const levels = reasoningLevels(model, override, off);
		const level = selectedReasoning(model, override, levels, preferred);
		return { levels, level };
	};

	function requestModel(providerId: string, id: string) {
		const route = resolve(providerId, id);
		const { provider, exact, override, connection } = route;
		const { api, baseUrl, issue } = connection;
		if (issue || !provider) return { provider, connection, override, model: undefined, off: false, withoutReasoning: false, omitUnknownMaxTokens: false };
		const details = connectionCatalogDetails(providerId, id, route);
		const knownBundled = exact && !registered.has(providerId) ? exact : undefined;
		const knownContextWindow = effectiveContextWindow(
			override?.contextWindow || details?.contextWindow || knownBundled?.contextWindow || 0,
			details?.loadedContextWindow,
		);
		const knownMaxTokens = override?.maxTokens || details?.maxTokens || knownBundled?.maxTokens || 0;
		const compat = exact ? routeCompat(providerId, provider, exact, override, api) : undefined;
		const model: Model<Api> = exact
			? {
				...exact, api, baseUrl, ...(exact.api !== api ? { compat: undefined } : compat !== exact.compat ? { compat } : {}),
				contextWindow: knownContextWindow,
				maxTokens: knownMaxTokens || PROTOCOL_REQUIRED_MAX_TOKENS_FALLBACK,
			}
			: {
				id, name: id, provider: providerId, api, baseUrl, reasoning: false,
				input: ['text'], cost: zeroCost,
				contextWindow: knownContextWindow,
				maxTokens: knownMaxTokens || PROTOCOL_REQUIRED_MAX_TOKENS_FALLBACK,
			};
		const inputs = override?.input ?? (details?.evidence?.inputModalities?.conflict ? undefined : details?.inputModalities);
		if (inputs) model.input = inputs.includes('image') ? ['text', 'image'] : ['text'];
		const reported = details?.reportedThinkingLevels?.filter(isThinkingLevel);
		const capabilities = { reasoning: details?.reasoning, ...override?.capabilities };
		const support = offSupport(providerId, id, details, exact, ownConnection(providerId, provider, override));
		// 官方资料说能关闭，也就确认了这个型号支持推理；用户或本连接的目录另有说明时除外。
		if (capabilities.reasoning === true || (capabilities.reasoning === undefined && support !== undefined && support !== false)) model.reasoning = true;
		if (support === false) {
			// 明确不能关闭：有自带映射或走 OpenAI 兼容格式的模型按不能关闭处理。
			if (model.thinkingLevelMap?.off !== null && (model.thinkingLevelMap || model.api === 'openai-completions')) {
				model.thinkingLevelMap = { ...model.thinkingLevelMap, off: null };
			}
		} else if (support !== undefined) {
			const off = typeof support === 'string' ? support : undefined;
			// 官方资料说能而内置记录标成不能时解锁；没有自带映射的模型只在 OpenAI 兼容格式下写入关闭值。
			if (model.thinkingLevelMap?.off === null || (off !== undefined && (!exact || registered.has(providerId)) && model.api === 'openai-completions')) {
				model.thinkingLevelMap = { ...model.thinkingLevelMap, off };
			}
		}
		const literal = reported?.some((level) => level !== 'off' && level !== 'minimal' && !getSupportedThinkingLevels(model).includes(level as ThinkingLevel));
		const effective: ModelOverride = {
			contextWindow: knownContextWindow || undefined, maxTokens: details?.maxTokens,
			...(!override?.thinkingLevel && !override?.thinkingLevels && reported?.length && {
				thinkingLevels: [...reported],
				...(literal && { literalThinkingLevels: true as const }),
			}),
			...override,
			...(knownContextWindow > 0 && { contextWindow: knownContextWindow }),
			capabilities,
		};
		const bundled = !registered.has(providerId) && exact?.api === api
			&& normalizeModelAddress(exact.baseUrl) === normalizeModelAddress(baseUrl) ? exact : undefined;
		// 补全只采信本连接的目录或匹配此端点的内置记录，不能用同名模型推断另一端点的行为。
		const routeOff = thinkingOffOf(details) ?? (bundled?.reasoning
			? bundled.thinkingLevelMap?.off !== null && offValue(bundled) : undefined);
		const withoutReasoning = !details?.evidence?.thinkingOff?.conflict && !details?.evidence?.reasoning?.conflict
			&& routeOff !== false && model.thinkingLevelMap?.off !== null
			&& (model.reasoning ? routeOff !== undefined : (details?.reasoning ?? bundled?.reasoning) === false);
		// 百炼的动态型号可能没有 SDK 内置的协议映射。仅为明确要求关闭的请求补开关，
		// 日期快照只继承同端点已知系列的参数格式，不改变目录、默认档位或补全资格。
		const bailianSwitch = providerId === 'bailian-token-plan' && api === 'openai-completions'
			&& normalizeModelAddress(baseUrl) === normalizeModelAddress(BAILIAN_TOKEN_PLAN_BASE_URL)
			&& model.reasoning && capabilities.reasoning !== false && model.thinkingLevelMap?.off === undefined
			&& !details?.evidence?.thinkingOff?.conflict && !details?.evidence?.reasoning?.conflict
			&& (routeOff === true || (routeOff === undefined && support !== false
				&& documentedModelDetails(providerId).get(id.replace(/-\d{4}(?:-\d{2}-\d{2})?$/u, ''))?.thinkingOff === true));
		return { provider, connection, override: effective, model, withoutReasoning, bailianSwitch,
			omitUnknownMaxTokens: !knownMaxTokens,
			off: support !== undefined && support !== false && !override?.thinkingLevel && !override?.thinkingLevels };
	}

	function connectionCatalogDetails(providerId: string, id: string, { provider, connection, override }: Pick<ReturnType<typeof resolve>, 'provider' | 'connection' | 'override'>) {
		if (connection.issue) return undefined;
		const hasConnectionOverride = Boolean(override?.protocol || override?.baseUrl);
		const catalogConnection = hasConnectionOverride ? resolve(providerId, id, false).connection : connection;
		let details: ModelCatalogDetails | undefined;
		const sameBase = Boolean(provider && normalizeModelAddress(catalogConnection.baseUrl) === normalizeModelAddress(connection.baseUrl));
		if (provider && sameBase) {
			const configuredAddress = serviceOptions.baseUrls?.()[providerId] || (registered.has(providerId) ? provider.baseUrl : undefined);
			const configuredProtocol = serviceOptions.protocols?.()[providerId];
			const catalogAddress = (registered.has(providerId) || (configuredAddress && normalizeModelAddress(configuredAddress) !== normalizeModelAddress(providerBaseUrl(provider))))
				? configuredAddress : undefined;
			details = serviceOptions.catalogDetails?.(providerId, id, catalogAddress);
			const bundled = provider.getModels().find((model) => model.id === id);
			const catalogApi = details?.connectionProtocol || (!catalogAddress ? bundled?.api : undefined);
			const protocolChanged = catalogConnection.api !== connection.api || Boolean(catalogApi && catalogApi !== connection.api);
			if (protocolChanged) {
				// 切换协议时只剥离协议级契约（Layer B），保留上下文窗口、输出上限等模型固有规格（Layer A）。
				details = stripProtocolCatalogDetails(details);
			}
			if (!catalogAddress) {
				const documented = documentedModelDetails(providerId).get(id);
				const usableDoc = protocolChanged || (configuredProtocol && configuredProtocol !== providerProtocol(provider))
					? stripProtocolCatalogDetails(documented) : documented;
				if (usableDoc) details = mergeModelCatalogDetails(new Map([[id, usableDoc]]), details && new Map([[id, details]])).get(id);
			}
		}
		const routeDetails = documentedRouteDetails(providerId, id, connection.api, connection.baseUrl);
		return routeDetails ? mergeModelCatalogDetails(new Map([[id, routeDetails]]), details && new Map([[id, details]])).get(id) : details;
	}

	const modelType: NonNullable<ModelService['modelType']> = (providerId, id) => {
		const mediaType = knownMediaModelType(providerId, id);
		if (mediaType) return mediaType;
		if (providerId === 'typesafe' && !registered.has(providerId)) {
			const address = normalizeModelAddress(serviceOptions.modelOverrides?.()[providerId]?.[id]?.baseUrl
				|| serviceOptions.baseUrls?.()[providerId]);
			if (!address || address === 'https://api.typesafe.ai/v1') return 'other';
		}
		const route = resolve(providerId, id);
		const { provider, exact, connection, override } = route;
		if (route.embeddingType) return 'embedding';
		const details = connectionCatalogDetails(providerId, id, route);
		const catalogType = confirmedCatalogModelType(details);
		if (catalogType || details?.evidence?.type?.conflict) return catalogType;
		if (!provider || registered.has(providerId)) return undefined;
		if (exact) return !connection.issue && exact.api === connection.api
			&& normalizeModelAddress(exact.baseUrl) === normalizeModelAddress(connection.baseUrl) ? 'text' : undefined;
		const known = provider.getAllModels?.().find((entry) => entry.id === id && piNonChatType(entry));
		if (!known) return undefined;
		const endpoint = normalizeModelAddress(known.baseUrl);
		const address = normalizeModelAddress(override?.baseUrl?.trim() || serviceOptions.baseUrls?.()[providerId]);
		const protocol = override?.protocol?.trim() || serviceOptions.protocols?.()[providerId];
		const matchingProtocol = !protocol || protocol === known.api
			|| provider.getModels().some((entry) => entry.api === protocol && normalizeModelAddress(entry.baseUrl) === endpoint);
		if ((!address || address === endpoint) && matchingProtocol) return piNonChatType(known);
		return undefined;
	};

	function modelFeatures(providerId: string, id: string, route: Pick<ReturnType<typeof requestModel>, 'connection' | 'override' | 'model' | 'provider'>) {
		const { connection, override } = route;
		const details = connectionCatalogDetails(providerId, id, route);
		const structuredOutput = (override?.capabilities?.structuredOutput
			?? (details?.evidence?.structuredOutput?.conflict ? undefined : details?.structuredOutput)) === true
			&& supportsResponseSchema(connection.api, connection.baseUrl, id);
		const videoInput = override?.input?.includes('video') ?? catalogVideoInput(details);
		const pdfFormat = supportsPdfInput(connection, id, route.model?.input.includes('image') ?? false, details, override?.input);
		const tools = override?.capabilities?.tools ?? details?.tools ?? true;
		return { structuredOutput, videoInput, pdfFormat, tools };
	}

	const stream = (request: ModelRequest, onUsage?: Parameters<ModelService['send']>[1]): ModelStream => {
		const file = request.file;
		const checkModelType = () => {
			if (!file && !isTextModel({ modelOverrides: serviceOptions.modelOverrides?.() ?? {} }, request, modelType)) {
				throw new Error('所选模型无法处理文字对话，请重新选择。');
			}
		};
		checkModelType();
		if (file && (request.providerId !== FILE_PARSING_MODEL.providerId || request.model !== FILE_PARSING_MODEL.model)) {
			throw new Error('请使用固定的 DeepSeek 文件解析模型。');
		}
		const route = file ? {
			provider: models.getProvider(FILE_PARSING_MODEL.providerId),
			connection: DEEPSEEK_FILE_CONNECTION,
			override: undefined,
			off: false, withoutReasoning: false, omitUnknownMaxTokens: false, bailianSwitch: false,
			model: bundledFileModel && { ...bundledFileModel, api: DEEPSEEK_FILE_CONNECTION.api, baseUrl: DEEPSEEK_FILE_ORIGIN },
		} : requestModel(request.providerId, request.model);
		const { provider, override, model: selectedModel } = route;
		const connection: ModelConnection = route.connection;
		if (!provider || !selectedModel) throw new Error(CONNECTION_ERRORS[connection.issue ?? 'unknown-provider']);
		if (request.requireReasoningOff && !route.withoutReasoning) throw new Error('无法确认所选模型连接可以关闭推理。');
		const features = file
			? { structuredOutput: false, videoInput: undefined, pdfFormat: undefined, tools: false }
			: modelFeatures(request.providerId, request.model, route);
		const vision = selectedModel.input.includes('image');
		if (request.images?.required && !vision) throw new Error('当前模型连接未启用图片输入，请选择支持图片的模型。');
		const schema = request.responseSchema;
		if (schema && !features.structuredOutput) throw new Error('当前模型连接未启用结构化输出。');
		const video = request.video;
		const videoFormat = video && features.videoInput ? nativeVideoFormat(connection, selectedModel.id) : undefined;
		const videoMarker = video ? `[scribe-video-${randomUUID()}]\n` : undefined;
		if (video && !videoFormat) throw new Error('当前模型连接无法发送视频，请选择已接通视频输入的模型。');
		if (video?.hasFiles && videoTakesOnlyUrls(videoFormat)) throw new Error('当前模型接口接受 HTTPS 视频链接，请以 Markdown 视频嵌入链接提交。');
		const pdf = request.pdf;
		const pdfMarker = pdf ? `[scribe-pdf-${randomUUID()}]\n` : undefined;
		if (pdf && !features.pdfFormat) throw new Error('当前模型连接无法发送 PDF，请选择已接通 PDF 输入的模型。');
		if (pdf && (video || request.images || request.tools.length || request.file)) throw new Error('PDF 只能由独立解析请求发送。');
		if (file && (video || request.images || request.tools.length || pdf)) throw new Error('文件只能由独立解析请求发送。');
		ensureAdapter(provider, selectedModel.api);
		let model = selectedModel;
		if (override?.contextWindow) model = { ...model, contextWindow: override.contextWindow };
		if (override?.maxTokens) model = { ...model, maxTokens: override.maxTokens };
		const level = resolveReasoning(model, override, request.requireReasoningOff ? null : request.reasoning, route.off);
		// null 沿用“不请求档位”的语义，不能擅自把服务端默认模式改成强制关闭。
		if (!level && route.bailianSwitch && (request.requireReasoningOff || request.reasoning === 'off')) {
			const compat = model.compat;
			if (!compat || !('thinkingFormat' in compat) || !compat.thinkingFormat) {
				model = { ...model, compat: { ...compat, thinkingFormat: 'qwen' } };
			}
		}
		let reasoning: ThinkingLevel | undefined;
		let onPayload: SimpleStreamOptions['onPayload'];
		if (level) {
			const native = isBuiltInThinkingLevel(level) && level !== 'off' && getSupportedThinkingLevels(model).includes(level);
			if (override?.literalThinkingLevels && level !== 'minimal' && configuredThinking(override)?.includes(level)) {
				// 让 SDK 按服务商自己的参数格式发送原值，任意英文档位共用一个内部档位。
				reasoning = native ? level : 'low';
				model = { ...model, thinkingLevelMap: { ...model.thinkingLevelMap, [reasoning]: level } };
				if (!native) onPayload = (payload) => {
					if (!payloadIncludesEffort(payload, level)) throw new Error(`The model does not accept a text reasoning effort (${level}).`);
				};
			} else if (native) reasoning = level;
		}
		const omitUnknownMaxTokens = route.omitUnknownMaxTokens && request.maxTokens === undefined && !MAX_TOKENS_REQUIRED_APIS.has(model.api);
		if (schema || video || pdf || file || omitUnknownMaxTokens) {
			const validateThinking = onPayload;
			onPayload = async (payload, activeModel) => {
				const validated = await validateThinking?.(payload, activeModel);
				const basePayload = omitUnknownMaxTokens ? stripUnknownMaxTokensPayload(validated ?? payload, model.api) : (validated ?? payload);
				const fields = schema ? applyResponseSchema(basePayload, model.api, schema, model.baseUrl) : basePayload;
				if (pdf && features.pdfFormat && pdfMarker) {
					return applyModelPdf(fields, features.pdfFormat, pdfMarker, await pdf.load(controller.signal));
				}
				if (file) return applyModelFileRef(fields, file.fileId);
				return video && videoFormat && videoMarker
					? applyModelVideo(fields, videoFormat, videoMarker, await video.load(controller.signal))
					: fields;
			};
		}
		const controller = new AbortController();
		const parent = request.signal;
		const onAbort = () => controller.abort(parent?.reason);
		// 用量账本：每次实际发送记一条，在下一次发送或请求收尾时结算上一次。
		const recordUsage = serviceOptions.recordUsage;
		const recordStandaloneTrace = serviceOptions.recordStandaloneTrace;
		let usageSend: {
			send: number; at: number; address: string; status?: number; receipt: import('../types').ModelUsageReceipt;
			outcome?: { status: 'ended' | 'limit' | 'failed' | 'cancelled'; output?: string; error?: string };
		} | undefined;
		const settleUsage = () => {
			const settled = usageSend;
			usageSend = undefined;
			if (!settled) return;
			const endedAt = Date.now();
			const kind = request.usageKind ?? 'main';
			if (recordUsage) {
				void recordUsage({ at: endedAt, providerId: request.providerId, model: request.model, kind, receipt: settled.receipt })
					.catch(() => {});
			}
			if (recordStandaloneTrace && !request.requestCapture) {
				const traceStatus = settled.outcome?.status
					?? ((settled.status ?? 0) >= 400 ? 'failed' : controller.signal.aborted ? 'cancelled' : 'ended');
				const redact = request.containsLocalEvidence === true || kind === 'knowledge';
				void recordStandaloneTrace({
					at: settled.at, endedAt, providerId: request.providerId, model: request.model, api: model.api,
					baseUrl: redact ? traceServiceAddress(connection.baseUrl) : connection.baseUrl,
					address: redact ? traceServiceAddress(settled.address) : settled.address,
					kind, status: traceStatus,
					...(settled.status !== undefined && { httpStatus: settled.status }),
					receipt: settled.receipt,
					// 知识库或含本地证据的请求不把正文、输出、错误详情或地址参数交给轨迹存储。
					...(redact ? {
						redactContent: true,
						messages: [],
					} : {
						...(request.system && { system: request.system }),
						messages: request.messages.map(({ role, content }) => ({ role, content })),
						...(settled.outcome?.output !== undefined && { output: settled.outcome.output }),
						...(settled.outcome?.error && { error: settled.outcome.error }),
					}),
				}).catch(() => {});
			}
		};
		let closed = false;
		let detached = false;
		let dispatchedMain = false;
		let mainDispatchedAt: number | undefined;
		let warmingToken: number | undefined;
		const cleanup = (settle = true) => {
			if (!detached) {
				detached = true;
				parent?.removeEventListener('abort', onAbort);
				releaseRequestConfirmation(controller.signal);
			}
			if (!dispatchedMain && warmingToken !== undefined) {
				cacheWarmer.abandonRequest(warmingToken);
			}
			if (!settle || closed) return;
			closed = true;
			settleUsage();
		};
		const configuredAddress = override?.baseUrl?.trim() || serviceOptions.baseUrls?.()[request.providerId]?.trim() || registered.has(request.providerId);
		const expectedBase = (pdf || file || configuredAddress) && connection.baseUrl ? new URL(connection.baseUrl) : undefined;
		const reportedUsage = captureReportedUsage(model.api);
		const capture = request.requestCapture;
		const audit = capture?.audit;
		let promptEstimate: number | undefined;
		const checkpoint = usageCheckpoints(capture, controller);
		const publishUsage = (receipt: import('../types').ModelUsageReceipt) => {
			if (usageSend) usageSend.receipt = receipt;
			onUsage?.(receipt);
			return checkpoint(receipt);
		};
		const publishCurrentUsage = () => {
			const estimatedUsage = reportedUsage.estimate();
			return publishUsage({ reportedUsage: reportedUsage.read(), ...(estimatedUsage && { estimatedUsage }), usageStatus: reportedUsage.status() });
		};
		const confirmation: import('./modelRequestConfirmation').ModelRequestConfirmation = { beforeSend: request.beforeSend, expectedBase, controller, onSend: async (address: string) => {
			checkModelType();
			await request.onTransmission?.(address);
			controller.signal.throwIfAborted();
			checkModelType();
		} };
		const scopedFetch = diagnosticFetch(transport.fetch, request.diagnosticOwner);
		confirmation.capture = capture;
		if (capture) {
			capture.maxRetries = request.maxRetries ?? 2;
			if (request.auditInputs?.length) capture.inputs = [...request.auditInputs];
		}
		// SDK 会把 fetch 的普通异常当作连接故障重试。本地记录失败时必须保留原错误并停止重发。
		const recordingFailed = (error: unknown): never => {
			confirmation.failure ??= error instanceof Error ? error : new Error(String(error));
			controller.abort(confirmation.failure);
			throw confirmation.failure;
		};
		let unrecordedSend = 0;
		let latestDispatch = -1;
		const recordWire = async (outgoing: Pick<OutgoingRequest, 'address' | 'method' | 'headers' | 'body'>): Promise<TransmissionObserver> => {
			const send = capture ? capture.sends ?? 0 : unrecordedSend++;
			const address = outgoing.address;
			const observe = await captureRequest(capture, { providerId: request.providerId, model: model.id, api: model.api,
				baseUrl: connection.baseUrl, ...outgoing, source: 'wire', ...(model.api === 'bedrock-converse-stream' && { policy: 'bedrock-sdk' }) }).catch(recordingFailed);
			return async (event) => {
				try {
					await observe?.(event);
					if (event.status !== undefined && usageSend?.send === send) usageSend.status = event.status;
					if (event.phase === 'dispatched' && latestDispatch < send) {
						latestDispatch = send;
						// 同源重定向会紧接着为跳转后的地址再发一次，跳转本身不算一次模型请求。
						const redirected = usageSend?.status !== undefined && redirectStatuses.has(usageSend.status);
						if (!redirected) {
							settleUsage();
							usageSend = { send, at: Date.now(), address, receipt: {} };
						} else if (usageSend) {
							usageSend.send = send;
							usageSend.address = address;
							usageSend.status = undefined;
						}
						try {
							await request.onDispatch?.(address, send);
							if (latestDispatch !== send) return;
							reportedUsage.reset(promptEstimate);
							if (promptEstimate !== undefined || audit) await publishCurrentUsage();
						} finally {
							if (closed && usageSend?.send === send) settleUsage();
						}
					}
				} catch (error) { recordingFailed(error); }
			};
		};
		if (model.api === 'bedrock-converse-stream') confirmation.observeBedrock = recordWire;
		const confirmedFetch: typeof fetch = async (input, init) => {
			const url = new URL(input instanceof Request ? input.url : input);
			// Anthropic 的凭据交换也用同一个 fetch，聊天请求固定走 messages。
			if (model.api === 'anthropic-messages' && url.pathname.endsWith('/v1/oauth/token') && isSecureServiceUrl(url)) {
				return scopedFetch(input, init);
			}
			if (transport.fetch === nodeFetch) {
				return modelNodeFetch(input, { ...init, diagnosticOwner: request.diagnosticOwner }, confirmation, recordWire);
			}
			await confirmModelRequest(url, confirmation);
			const observe = await recordWire(capture
				? { address: url.toString(), ...await outgoingOf(input, init) }
				: { address: url.toString(), method: 'POST', headers: {} });
			if (controller.signal.aborted) await observe?.({ phase: 'cancelled' });
			controller.signal.throwIfAborted();
			const sending = scopedFetch(input, init);
			void sending.catch(() => {});
			try { await observe({ phase: 'dispatched' }); }
			catch (error) {
				void sending.then(response => response.body?.cancel()).catch(() => {});
				throw error;
			}
			let response: Response;
			try { response = await sending; }
			catch (error) {
				await observe?.({ phase: controller.signal.aborted ? 'cancelled' : 'error', message: String(error) });
				throw error;
			}
			try { await observe({ phase: 'response', status: response.status, providerRequestId: providerRequestId(response.headers) }); }
			catch (error) {
				void response.body?.cancel().catch(() => {});
				throw error;
			}
			return response;
		};
		const fetchModel = confirmedFetch;
		const anthropicDeferredToolSearch = anthropicDeferredRoute(request.providerId, provider, route.override, model);
		const deferredToolCandidates = request.toolSearchDeferred === undefined ? undefined : new Set(request.toolSearchDeferred);
		const shapePayload: NonNullable<SimpleStreamOptions['onPayload']> = async (payload, activeModel) => {
			const outgoing = await onPayload?.(payload, activeModel);
			let final = outgoing ?? payload;
			if (anthropicDeferredToolSearch) final = applyAnthropicDeferredToolSearch(final, deferredToolCandidates);
			// 在稳定内容边界补滚动缓存断点：尾部临时提示上的断点移到它们之前（仅 Anthropic、未达 4 断点上限时生效）。
			let transientEnd = request.messages.length;
			while (transientEnd > 0 && request.messages[transientEnd - 1]!.transient) transientEnd--;
			const transientTail = transientEnd < request.messages.length
				? request.messages.slice(transientEnd).map((message) => promptText(message)) : undefined;
			pendingTransientTail = transientTail;
			const residentMessage = activeModel.api === 'anthropic-messages'
				? request.messages.find((message) => message.role === 'user' && message.residentMemory === true) : undefined;
			const residentMemoryMessage = residentMessage
				? findAnthropicMessageByText(final, 'user', promptText(residentMessage)) : undefined;
			const previousBaseline = prefixHost?.previousBaseline;
			const preview = (previousBaseline && previousBaseline.route === routeKey)
				|| (activeModel.api === 'anthropic-messages' && request.sessionId && threadMirrors.has(request.sessionId))
				? preparePrefixPayload(final, { api: activeModel.api, route: routeKey }) : undefined;
			let previousBreakpoints: { position: number; fingerprint: string }[] = [];
			if (previousBaseline && previousBaseline.route === routeKey) {
				// 与首差异比对各用同一保守判定：同路由、同档位、同系统、同常驻工具，且工具表只做合法尾部延迟追加；
				// 历史内容本身再由断点指纹逐项复核。
				if (preview && canReusePreviousBreakpoints(previousBaseline, preview)) {
					previousBreakpoints = messageBreakpointReferences(previousBaseline.cacheBreakpoints);
				}
			}
			// 线程增量续接只发送后缀：按镜像的线程状态确认本次确实会续接，并告诉断点排布哪些消息会被裁去。
			let threadContinue: { prefixMessages: number } | undefined;
			if (activeModel.api === 'anthropic-messages' && request.sessionId && options.disableContinuation !== true && preview) {
				const mirror = threadMirrors.get(request.sessionId);
				const prefixCount = mirror ? mirror.messageCount + 1 : -1;
				if (mirror && preview.messageCount > prefixCount && preview.itemHashes.length >= mirror.messageCount
					&& preview.itemBlockCounts?.length === preview.messageCount) {
					const subsetHash = createHash('sha256')
						.update(`msgs:${mirror.messageCount}:${preview.itemHashes.slice(0, mirror.messageCount).join(':')}`)
						.digest('hex').slice(0, 32);
					const messages = (final as Record<string, unknown>).messages;
					const reply = Array.isArray(messages) ? messages[mirror.messageCount] as Record<string, unknown> | undefined : undefined;
					const optionsMatch = preview.systemHash === mirror.systemHash && preview.toolsHash === mirror.toolsHash
						&& Object.entries(preview.optionHashes).every(([category, hash]) =>
							category === 'media' || mirror.optionHashes[category] === hash);
					if (subsetHash === mirror.messagesHash && reply?.role === 'assistant' && optionsMatch) {
						threadContinue = { prefixMessages: prefixCount };
					}
				}
			}
			final = addRollingCacheBreakpoint(final, activeModel.api, {
				...(transientTail ? { transientTail } : {}),
				...(previousBreakpoints.length ? { previous: previousBreakpoints } : {}),
				...(residentMemoryMessage !== undefined && { residentMemoryMessage }),
				...(threadContinue && { threadContinue }),
			});
			return final === payload ? outgoing : final;
		};
		const options: SimpleStreamOptions = {
			...(file && { apiKey: file.apiKey }),
			signal: controller.signal,
			maxTokens: override?.maxTokens && request.maxTokens !== undefined
				? Math.min(request.maxTokens, override.maxTokens)
				: request.maxTokens,
			temperature: request.temperature,
			reasoning,
			...(request.requireReasoningOff && !request.tools.length && model.api === 'openai-codex-responses' && { toolChoice: 'none' as const }),
			onPayload: async (payload, activeModel) => {
				const outgoing = await onPayload?.(payload, activeModel);
				const final = outgoing ?? payload;
				if (onUsage || audit || recordUsage) promptEstimate = estimatePromptTokens(activeModel.api, final);

				return outgoing;
			},
			onResponse: (response) => {
				// 已由实际发送的观察者记录的响应，不能被较晚到达的 SDK 通知覆盖。
				if (!closed && !capture?.response) noteResponse(capture, response.status, response.headers);
			},
			sessionId: request.sessionId,
			maxRetries: request.maxRetries ?? 2,
			maxRetryDelayMs: 60_000,
			// shortcut: SDK total timeout is capped at 24.8 days; remove when SDK supports disabling it.
			timeoutMs: 2_147_483_647,
			transport: 'sse',
			onProviderStreamEvent: (event) => {
				if (!closed && !controller.signal.aborted && reportedUsage.observe(event)) void publishCurrentUsage();
			},
			// Bedrock 通过 AWS 客户端发送，签名请求在该客户端的中间件中确认。
			...(model.api === 'bedrock-converse-stream' ? {} : {
				fetch: schema && needsBufferedGroqSchema(connection) ? bufferedGroqSchemaFetch(fetchModel) : fetchModel,
			}),
		};
		try {
			if (parent?.aborted) onAbort();
			else parent?.addEventListener('abort', onAbort, { once: true });
			const marker = pdfMarker ?? videoMarker;
			const messageIndex = pdf?.messageIndex ?? video?.messageIndex;
			const input = marker ? {
				...request,
				messages: request.messages.map((message, index) => index === messageIndex
					? { ...message, content: marker + message.content } : message),
			} : request;
			const start = (images?: Map<number, ImageContent[]>) => {
				controller.signal.throwIfAborted();
				const context = toContext(input, features.tools, images);
				request.onContextComposition?.(contextComposition(request, context, Boolean(video || pdf || file)));
				bindRequestConfirmation(confirmation);
				return models.streamSimple(model, context, options);
			};
			const onImage = capture && ((messageIndex: number, path: string, data: string) => {
				(capture.inputs ??= []).push({ kind: 'image', messageIndex, path, fingerprint: createHash('sha256').update(data, 'base64').digest('hex') });
			});
			const source = vision && request.images ? request.images.load(controller.signal, onImage).then(start) : start();
			return new PiModelStream(source, controller, cleanup, reportedUsage, confirmation, Boolean(schema), Boolean(pdf), publishUsage,
				outcome => { if (usageSend) usageSend.outcome = outcome; });
		} catch (error) {
			cleanup();
			throw error;
		}
	};

	async function discoverOfficialModels(provider: Provider, baseUrl: string, signal?: AbortSignal): Promise<ModelCatalogResult | undefined> {
		const providerId = provider.id;
		const bundled = provider.getModels();
		const nonChat = new Set(provider.getAllModels?.().filter((model) => model.type && model.type !== 'chat').map((model) => model.id));
		for (const model of bundled) nonChat.delete(model.id);
		try {
			const requestSignal = catalogSignal(signal);
			if (ACCOUNT_CATALOGS.has(providerId)) {
				const credential = await credentials.read(providerId, { signal: requestSignal });
				const resolved = credential ? await models.getAuth(providerId, { signal: requestSignal }) : undefined;
				const catalog = await fetchAccountModelCatalog(providerId, baseUrl, credential, resolved, transport.fetch, requestSignal, nonChat,
					providerId === 'amazon-bedrock' ? new Set(bundled.map(({ id }) => id)) : undefined);
				signal?.throwIfAborted();
				if (catalog) return catalog;
			} else {
				const catalog = await fetchOfficialModelCatalog(providerId, baseUrl, credentials, transport.fetch, requestSignal, nonChat);
				signal?.throwIfAborted();
				if (catalog) return catalog;
			}
		} catch {
			signal?.throwIfAborted();
		}
		try {
			const catalog = await fetchArkPublicModelCatalog(providerId, transport.fetch, catalogSignal(signal));
			signal?.throwIfAborted();
			if (catalog) return catalog;
		} catch {
			signal?.throwIfAborted();
		}
		return undefined;
	}

	function bundledIntrinsicForIds(providerId: string, modelIds: readonly string[]): Map<string, ModelCatalogDetails> {
		const target = new Set(modelIds);
		const result = new Map<string, ModelCatalogDetails>();
		const own = !registered.has(providerId) ? models.getProvider(providerId) : undefined;
		if (own) {
			for (const [id, entry] of piCatalogDetails(own)) {
				if (!target.has(id)) continue;
				const intrinsic = stripProtocolCatalogDetails(entry);
				if (intrinsic) result.set(id, intrinsic);
			}
		}
		if (result.size >= target.size) return sourceModelCatalogDetails(result, 'bundled');
		// 对自定义地址/中转站中未命中本服务商的模型，用内置全量目录按精确 ID 补齐固有规格（最低优先级）。
		const byLower = new Map<string, ModelCatalogDetails>();
		for (const provider of models.getProviders()) {
			if (registered.has(provider.id)) continue;
			for (const [id, entry] of piCatalogDetails(provider)) {
				const key = id.toLowerCase();
				if (byLower.has(key)) continue;
				const intrinsic = stripProtocolCatalogDetails(entry);
				if (intrinsic) byLower.set(key, intrinsic);
			}
		}
		for (const id of target) {
			if (result.has(id)) continue;
			const lower = id.toLowerCase();
			const tail = lower.includes('/') ? lower.split('/').at(-1) : undefined;
			const matched = byLower.get(lower) ?? (tail ? byLower.get(tail) : undefined);
			if (matched) result.set(id, matched);
		}
		return sourceModelCatalogDetails(result, 'bundled');
	}

	async function readCustomModelCatalog(providerId: string, baseUrl: string, signal?: AbortSignal): ReturnType<ModelService['listCustomModels']> {
		syncCustomProviders();
		const requestSignal = catalogSignal(signal);
		const url = new URL(baseUrl.trim());
		let endpoint = url.href.replace(/\/+$/, '');
		if (!isSecureServiceUrl(url) || url.search || url.hash) {
			throw new Error(CONNECTION_ERRORS['invalid-address']);
		}
		const credential = await credentials.read(providerId, { signal: requestSignal });
		const headers: Record<string, string> = { accept: 'application/json' };
		const configuredProtocol = serviceOptions.protocols?.()[providerId];
		const builtinProvider = !registered.has(providerId) ? models.getProvider(providerId) : undefined;
		const finish = async (catalog: ModelCatalogResult) => {
			const checkedAt = new Date().toISOString();
			const protocol = configuredProtocol || (providerId === 'azure' ? 'azure-openai-responses' : '');
			catalog = builtinProvider ? supplementEmbeddings(providerId, endpoint, catalog, catalog) : catalog;
			const specialized = specializedCatalogModels(catalog);
			const allIds = [...new Set([...catalog.models, ...specialized])];
			// 自定义地址同样走 Stage 2 Enrichment：用第三方目录/内置目录/文档补齐 Layer A 固有规格，端点实测值始终最高优先。
			const [modelsDevResult, planResult] = await Promise.all([
				allIds.length ? publicCatalogCache.readModelsDev(transport.fetch, signal).catch(() => ({ data: undefined, notice: undefined })) : Promise.resolve({ data: undefined, notice: undefined }),
				allIds.length && providerId === 'bailian-token-plan' && builtinProvider
					? fetchBailianTokenPlanCatalog(providerId, providerBaseUrl(builtinProvider), 'openai-completions', transport.fetch, catalogSignal(signal)).catch(() => undefined)
					: Promise.resolve(undefined),
			]);
			signal?.throwIfAborted();
			const bundledIntrinsic = bundledIntrinsicForIds(providerId, allIds);
			const modelsDevIntrinsic = enrichModelsDevIntrinsicDetails(providerId, allIds, modelsDevResult.data, checkedAt);
			const planIntrinsic = planResult?.details
				? stripProtocolCatalogMap(sourceModelCatalogDetails(new Map([...planResult.details].filter(([id]) => allIds.includes(id))), 'docs', checkedAt))
				: undefined;
			const docsIntrinsic = builtinProvider
				? stripProtocolCatalogMap(new Map([...documentedModelDetails(providerId)].filter(([id]) => allIds.includes(id))))
				: undefined;
			const confirmed = new Map<string, ModelCatalogDetails>();
			for (const model of catalog.models) {
				const details = documentedRouteDetails(providerId, model, protocol, endpoint);
				if (details) confirmed.set(model, details);
			}
			const mergedDetails = mergeModelCatalogDetails(
				bundledIntrinsic,
				modelsDevIntrinsic,
				planIntrinsic,
				docsIntrinsic,
				sourceModelCatalogDetails(catalog.details, 'provider', checkedAt),
				confirmed,
			);
			const notices = modelsDevResult.notice ? [modelsDevResult.notice] : undefined;
			return {
				models: catalog.models,
				specializedModels: specialized,
				partial: catalog.partial,
				...(catalog.embeddingNotice && { embeddingNotice: catalog.embeddingNotice }),
				...(catalog.unavailable && { unavailable: catalog.unavailable }),
				details: mergedDetails,
				baseUrl: endpoint,
				...(notices && { notices }),
			};
		};
		if (['azure', 'cloudflare-ai-gateway', 'cloudflare-workers-ai', 'amazon-bedrock', 'bailian-payg', 'google-vertex'].includes(providerId)) {
			const catalog = await fetchAccountModelCatalog(providerId, endpoint, credential, undefined, transport.fetch, requestSignal).catch(() => undefined);
			requestSignal.throwIfAborted();
			if (catalog) return finish(catalog);
			if (providerId !== 'bailian-payg' && embeddingCandidates(providerId, endpoint).length) {
				return finish({ models: [], source: 'docs', partial: true, embeddingNotice: 'unavailable' });
			}
		}
		const protocol = configuredProtocol
			|| serviceOptions.customProviders?.().find(({ id }) => id === providerId)?.protocol
			|| (providerId === 'anthropic' || /^minimax(?:-cn)?$/u.test(providerId) || MINIMAX_M_PLAN_ORIGINS.has(providerId) ? 'anthropic-messages' : '')
			|| (providerId === 'google' ? 'google-generative-ai' : '');
		if (credential?.type === 'api_key' && credential.key) {
			checkMiniMaxPlanKey(providerId, credential.key);
			if (providerId === 'baseten' && url.hostname.endsWith('.api.baseten.co')) headers.authorization = 'Api-Key ' + credential.key;
			else if (protocol === 'anthropic-messages') headers['x-api-key'] = credential.key;
			else if (protocol === 'google-generative-ai') headers['x-goog-api-key'] = credential.key;
			else headers.authorization = `Bearer ${credential.key}`;
		}
		if (protocol === 'anthropic-messages') headers['anthropic-version'] = '2023-06-01';
		const localCompatible = protocol === 'openai-completions' && isLoopbackHost(url.hostname);
		const ollama = localCompatible && (url.port === '11434' || /ollama/iu.test(serviceOptions.customProviders?.().find(p => p.id === providerId)?.label ?? ''));
		if (ollama && /^\/api\/?$/u.test(url.pathname)) {
			return finish(await fetchOllamaModels(transport.fetch, url, headers, requestSignal));
		}
		const read = (address: string) => fetchModelList(transport.fetch, new URL(address + '/models'), headers, requestSignal, providerId);
		let catalog: ModelCatalogResult;
		try {
			catalog = await read(endpoint);
		} catch (error) {
			requestSignal.throwIfAborted();
			if (builtinProvider && (isQwenPayg(providerId) || providerId === 'baseten') && embeddingCandidates(providerId, endpoint).length) {
				return finish({ models: [], source: 'docs', partial: true, embeddingNotice: 'unavailable' });
			}
			if (!(error instanceof ModelCatalogHttpError) || ![404, 405].includes(error.status) || /\/v1$/iu.test(endpoint)) throw error;
			// 与原连接保持在同一服务及路径下，验证版本前缀后才用作聊天地址。
			endpoint += '/v1';
			catalog = await read(endpoint);
		}
		if (localCompatible && /^(?:\/v1)?\/?$/u.test(url.pathname)) {
			if (ollama) {
				return finish(await fetchOllamaModels(transport.fetch, url, headers, requestSignal, catalog));
			}
			const signal = AbortSignal.any([requestSignal, AbortSignal.timeout(1500)]);
			const extra = await fetchLmStudioModelDetails(transport.fetch, url, headers, signal).catch(() => undefined);
			if (extra?.size) {
				const filtered = new Map([...extra].flatMap(([id, entry]) => {
					const existing = catalog.details?.get(id);
					if (!existing) return [];
					if (existing.loadedContextWindow && !entry.loadedContextWindow && entry.contextWindow) {
						const { contextWindow: _ignored, ...rest } = entry;
						return [[id, rest]];
					}
					return [[id, entry]];
				}));
				const details = mergeModelCatalogDetails(catalog.details, filtered);
				catalog = { ...catalog, details, models: catalog.models.filter((id) => !details.get(id)?.type || details.get(id)?.type === 'text') };
			}
		}
		requestSignal.throwIfAborted();
		return finish(catalog);
	}

	return {
		contextLimits,
		modelPrice: ({ providerId, model }) => {
			const { provider, exact, override, connection } = resolve(providerId, model);
			if (connection.issue || connection.addressFromAuth || !ownConnection(providerId, provider, override)) return;
			// Official DeepSeek pay-as-you-go peak USD per million tokens. The off-peak ratio is identical for the two tiers.
			// https://api-docs.deepseek.com/quick_start/pricing/
			const current = providerId === 'deepseek' && URL.parse(connection.baseUrl)?.origin === 'https://api.deepseek.com'
				? model === 'deepseek-v4-pro' ? { input: 1.32, output: 3.96, cacheRead: 0.044, cacheWrite: 0 }
					: model === 'deepseek-flash' ? { input: 0.30, output: 1.20, cacheRead: 0.006, cacheWrite: 0 } : undefined
				: undefined;
			const price = current ?? exact?.cost;
			if (!price) return;
			const { input, output, cacheRead, cacheWrite } = price;
			if (input <= 0 || output <= 0 || ![input, output, cacheRead, cacheWrite].every(Number.isFinite)) return;
			return { input, output, cacheRead, cacheWrite, endpoint: JSON.stringify([connection.api, connection.baseUrl]) };
		},
		modelConnection: (providerId, id) => resolve(providerId, id).connection,
		embed: request => {
			const { connection, override } = resolve(request.providerId, request.model);
			return providerEmbeddings(request, connection, credentials, transport.fetch, override?.embedding);
		},
		modelType,
		modelOrigin: ({ providerId, model: id }) => {
			const { connection } = resolve(providerId, id);
			return connection.issue ? undefined : URL.parse(connection.baseUrl)?.origin;
		},
		thinkingOptions,
		canRunWithoutReasoning: (providerId, id) => requestModel(providerId, id).withoutReasoning,
		thinkingOffSupport: (providerId, id) => {
			const route = resolve(providerId, id);
			return offSupport(providerId, id, connectionCatalogDetails(providerId, id, route), route.exact,
				ownConnection(providerId, route.provider, route.override));
		},
		providers: (): ModelProviderInfo[] => {
			syncCustomProviders();
			return models.getProviders().map((provider) => {
				const nonChatModelTypes = registered.has(provider.id) ? undefined : piNonChatTypes(provider);
				return {
					id: provider.id,
					label: provider.name,
					models: provider.getModels().map((model) => ({
						id: model.id,
						contextWindow: model.contextWindow ?? 0,
						maxTokens: model.maxTokens ?? 0,
						input: [...model.input],
						reasoning: model.reasoning,
						requiresReasoning: model.reasoning && model.thinkingLevelMap?.off === null,
						baseUrl: model.baseUrl,
						api: model.api,
						thinkingLevels: getSupportedThinkingLevels(model).filter((level) => level !== 'off'),
					})),
					baseUrl: providerBaseUrl(provider),
					protocol: providerProtocol(provider),
					protocols: API_PROTOCOLS,
					...(nonChatModelTypes?.size && { nonChatModelTypes }),
					...(provider.auth.oauth ? { oauth: { subscription: provider.auth.oauth.isSubscription ?? false } } : {}),
				};
			});
		},
		login: (providerId, interaction, options) => models.login(providerId, 'oauth', interaction, options),
		refreshRadiusMediaLogin: async (signal, check) => {
			if ((await credentials.read('radius', { signal }))?.type === 'oauth') {
				check?.();
				await models.getAuth('radius', { signal, minOAuthValidityMs: 0 });
			}
		},
		listProviderModels: async (providerId, signal) => {
			signal?.throwIfAborted();
			syncCustomProviders();
			const provider = models.getProvider(providerId);
			if (!provider) throw new Error('Unknown model provider');
			if (registered.has(providerId)) {
				const catalog = await readCustomModelCatalog(providerId, providerBaseUrl(provider), signal);
				return { ...catalog, source: 'provider' };
			}
			const bundled = piCatalogDetails(provider);
			const configured = serviceOptions.protocols?.()[providerId];
			const planAddress = configured && miniMaxPlanBaseUrl(providerId, configured);
			const baseUrl = planAddress || providerBaseUrl(provider);
			const protocol = planAddress ? configured : providerProtocol(provider);
			const protocolSwitched = Boolean(configured && configured !== protocol);
			const known = provider.getAllModels?.() ?? provider.getModels();
			const connection = {
				baseUrl,
				protocol: protocolSwitched ? configured! : protocol,
				models: planAddress || protocolSwitched
					? known.map((model) => ({ ...model, api: configured || protocol, baseUrl }))
					: known,
			};
			const defaultConnection = { baseUrl, protocol, models: known };
			const [official, plan, pi, modelsDevResult] = await Promise.all([
				discoverOfficialModels(provider, baseUrl, signal),
				fetchBailianTokenPlanCatalog(providerId, baseUrl, protocolSwitched ? protocol : (configured || protocol), transport.fetch, catalogSignal(signal)).catch(() => undefined),
				fetchPiModelCatalog(providerId, transport.fetch, catalogSignal(signal), protocolSwitched ? defaultConnection : connection).catch(() => undefined),
				publicCatalogCache.readModelsDev(transport.fetch, signal),
			]);
			signal?.throwIfAborted();
			const checkedAt = new Date().toISOString();
			const notices = modelsDevResult.notice ? [modelsDevResult.notice] : undefined;
			const publicModels = readModelsDevCatalog(providerId, modelsDevResult.data, connection, checkedAt);
			const officialDetails = (planAddress || protocolSwitched) && official?.details
				? new Map([...official.details].map(([id, entry]) => [id, { ...entry, connectionProtocol: configured || protocol }])) : official?.details;
			if (protocolSwitched) {
				// 切换协议时剥离原协议的 Layer B 契约，完整保留 Layer A 固有规格，并叠加新协议的路由级文档确认。
				const bundledIntrinsic = stripProtocolCatalogMap(sourceModelCatalogDetails(bundled, 'bundled'));
				const piIntrinsic = stripProtocolCatalogMap(sourceModelCatalogDetails(pi?.details, 'pi', checkedAt));
				const publicIntrinsic = stripProtocolCatalogMap(publicModels.details);
				const planIntrinsic = stripProtocolCatalogMap(sourceModelCatalogDetails(plan?.details, 'docs', checkedAt));
				const docsIntrinsic = stripProtocolCatalogMap(documentedModelDetails(providerId));
				const candidates = official ? official.models : plan?.models.length ? plan.models : provider.getModels().map(({ id }) => id);
				const routeDetails = new Map<string, ModelCatalogDetails>();
				for (const id of new Set([...candidates, ...provider.getModels().map(({ id }) => id)])) {
					const route = documentedRouteDetails(providerId, id, configured!, baseUrl);
					if (route) routeDetails.set(id, route);
				}
				const details = mergeModelCatalogDetails(
					bundledIntrinsic,
					piIntrinsic,
					publicIntrinsic,
					planIntrinsic,
					docsIntrinsic,
					official && sourceModelCatalogDetails(officialDetails, official.source, checkedAt),
					routeDetails,
				);
				return supplementEmbeddings(providerId, baseUrl, {
					models: official ? official.models : candidates,
					source: official?.source ?? (plan?.models.length ? plan.source : 'bundled'),
					details,
					partial: official?.partial,
					...(notices && { notices }),
				}, official);
			}
			const details = mergeModelCatalogDetails(
				sourceModelCatalogDetails(bundled, 'bundled'),
				sourceModelCatalogDetails(pi?.details, 'pi', checkedAt),
				publicModels.details,
				sourceModelCatalogDetails(plan?.details, 'docs', checkedAt),
				official && sourceModelCatalogDetails(officialDetails, official.source, checkedAt),
				documentedModelDetails(providerId),
			);
			const publicCandidates = [pi, publicModels].filter((catalog): catalog is ModelCatalogResult =>
				Boolean(catalog && (catalog.models.length || (catalog.specializedModels ?? specializedCatalogModels(catalog)).length)));
			const catalogs = official ? [official] : plan?.models.length ? [plan] : publicCandidates;
			const source = catalogs[0]?.source ?? 'bundled';
			const candidates = source === 'bundled' ? provider.getModels().map(({ id }) => id) : catalogs.flatMap(({ models }) => models);
			const specialized = new Set(catalogs.flatMap((catalog) => catalog.specializedModels ?? specializedCatalogModels(catalog)));
			const modelIds = [...new Set(candidates)].filter((id) => {
				const type = confirmedCatalogModelType(details.get(id));
				if (!type || type === 'text') return true;
				specialized.add(id);
				return false;
			});
			return supplementEmbeddings(providerId, baseUrl, {
				models: modelIds,
				source,
				specializedModels: source === 'bundled' ? undefined : [...specialized],
				details,
				partial: official?.partial,
				...(notices && { notices }),
			}, official);
		},
		listCustomModels: readCustomModelCatalog,
		toolTransport: (selection) => {
			const route = requestModel(selection.providerId, selection.model);
			if (!route.model) return 'flat';
			const mode = toolTransportForModel(route.model);
			return mode === 'flat' && anthropicDeferredRoute(selection.providerId, route.provider, route.override, route.model)
				? 'native-deferred' : mode;
		},
		modelCapabilities: (providerId, id) => {
			const route = requestModel(providerId, id);
			if (!route.model) return { structuredOutput: false, imageInput: false };
			const { structuredOutput, tools, videoInput, pdfFormat } = modelFeatures(providerId, id, route);
			const format = videoInput ? nativeVideoFormat(route.connection, id) : undefined;
			return { structuredOutput, tools, imageInput: route.model.input.includes('image'),
				...(format && { videoAnalysis: videoTakesOnlyUrls(format) ? 'link' as const : 'file' as const }),
				...(pdfFormat && { pdfAnalysis: true }) };
		},
		stream,
		tracksDispatch: true,
		send(request, onUsage) {
			const streaming = stream(request, onUsage);
			const capture = request.requestCapture;
			if (!capture?.stream) return streaming.result();
			return recordAuxiliaryStream(streaming, capture, Date.now(), request.signal).then(() => streaming.result(), async (error: unknown) => {
				streaming.cancel(error);
				await capture.pendingUsage;
				throw error;
			});
		},
		async uploadFile(options) {
			// 固定端点的独立服务：显式密钥直连官方 Files API，不查模型注册与凭据映射。
			if (!options.apiKey) throw new Error('文件解析需要 DeepSeek API 密钥。');
			const endpoint = new URL('/files', DEEPSEEK_FILE_ORIGIN);
			const controller = new AbortController();
			const abort = () => controller.abort(options.signal?.reason);
			options.signal?.addEventListener('abort', abort, { once: true });
			const timeout = setTimeout(() => controller.abort(new Error('文件上传或解析超时，请稍后重试。')), 300_000);
			const confirmation: ModelRequestConfirmation = {
				beforeSend: options.beforeSend, onSend: options.onTransmission, expectedBase: endpoint, controller,
			};
			let uploaded: UploadedFile | undefined;
			try {
				options.signal?.throwIfAborted();
				const form = new FormData();
				// DeepSeek 要求在 file 字段之前提交 purpose。
				form.append('purpose', options.purpose);
				form.append('expires_after[anchor]', 'created_at');
				form.append('expires_after[seconds]', '3600');
				form.append('file', options.blob, options.filename);
				options.signal?.throwIfAborted();
				const headers = { authorization: `Bearer ${options.apiKey}`, accept: 'application/json' };
				const init = { method: 'POST', headers, body: form, signal: controller.signal, diagnosticOwner: options.diagnosticOwner };
				const response = transport.fetch === nodeFetch
					? await fileUploadFetch(endpoint, init, (url) => confirmModelRequest(url, confirmation))
					: await (async () => {
						await confirmModelRequest(endpoint, confirmation);
						return diagnosticFetch(transport.fetch, options.diagnosticOwner)(endpoint, init);
					})();
				const value = await response.json().catch(() => undefined) as { id?: unknown; expires_at?: unknown; error?: { message?: unknown } } | undefined;
				if (!response.ok) throw new Error(uploadFailure(response.status, value));
				if (!value || typeof value.id !== 'string' || !/^file-api-[a-z0-9_-]+$/iu.test(value.id)) {
					throw new Error('文件解析服务没有返回有效的 file_id。');
				}
				const id = value.id;
				const expiresAt = typeof value.expires_at === 'number' && Number.isFinite(value.expires_at)
					? value.expires_at * 1000 : undefined;
				uploaded = {
					id,
					...(expiresAt && { expiresAt }),
					async remove() {
						const removal = new AbortController();
						const removalTimeout = setTimeout(() => removal.abort(new Error('删除远程文件超时。')), 30_000);
						try {
							const target = new URL(`/files/${encodeURIComponent(id)}`, endpoint);
							const requestInit = { method: 'DELETE', headers, signal: removal.signal, diagnosticOwner: options.diagnosticOwner };
							const deleted = transport.fetch === nodeFetch
								? await fileUploadFetch(target, requestInit)
								: await diagnosticFetch(transport.fetch, options.diagnosticOwner)(target, requestInit);
							if (!deleted.ok) throw new Error('远程文件删除失败。');
						} finally {
							clearTimeout(removalTimeout);
						}
					},
				};
				return uploaded;
			} finally {
				clearTimeout(timeout);
				options.signal?.removeEventListener('abort', abort);
			}
		},
	};

}

function uploadFailure(status: number, value: { error?: { message?: unknown } } | undefined): string {
	const detail = typeof value?.error?.message === 'string' ? value.error.message : '';
	const label = status === 400 ? '文件无法解析、格式不受支持或设有打开密码。'
		: status === 408 ? '文件上传过慢。'
			: status === 413 ? '文件超过大小限制。'
				: status === 429 ? '同时进行的文件上传过多，请稍后重试。'
					: status === 500 ? '服务商没有完成文件解析。'
						: status === 503 ? '文件解析服务繁忙，请稍后重试。'
							: status === 504 ? '文件解析超过时限。' : '文件上传失败。';
	return label + (detail ? ' ' + detail : '');
}

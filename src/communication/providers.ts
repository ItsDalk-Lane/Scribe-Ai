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
	CacheRetention,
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
import { bundledEfforts, documentedEffort, effortRoute, fillDocumentEfforts, verifiedEfforts } from './providerCapabilityEvidence';
import { BAILIAN_TOKEN_PLAN_BASE_URL, checkMiniMaxPlanKey, EXTRA_IMAGE_LIMITS, EXTRA_PROVIDERS, MINIMAX_M_PLAN_ORIGINS, miniMaxPlanBaseUrl } from './extraProviders';
import { documentedModelDetails, documentedRouteDetails, enrichModelsDevIntrinsicDetails, fetchLmStudioModelDetails, fetchOllamaModels, fetchModelList, fetchPiModelCatalog,
	mergeModelCatalogDetails, ModelCatalogHttpError, readEffortSite, readModelsDevCatalog, sourceModelCatalogDetails, stripProtocolCatalogDetails,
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
import { addRollingCacheBreakpoint, ANTHROPIC_CACHE_LOOKBACK_POSITIONS, anthropicBlockFingerprint, anthropicMessageTextAt, extractAnthropicCacheBreakpoints, messageBreakpointReferences, type SavedCacheBreakpoint } from './prefixCache';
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
import { captureRequest, noteResponse, outgoingOf, providerRequestId, redactModelError } from './requestSnapshot';
import { isLoopbackHost, isSecureServiceUrl, traceServiceAddress } from './serviceAddress';
import { captureReportedUsage, reportedCost } from './reportedUsage';
import { usageCheckpoints } from './usageCheckpoints';
import { estimatePromptTokens } from './inputUsage';
import { parseContextOverflowLimits } from './overflowLimits';
import { contextComposition } from './contextComposition';
import { ContextOverflowError, RetryableModelError } from '../types';
import { knownMediaModelType, confirmedCatalogModelType } from '../orchestration/settings/mediaSettings';
import { isTextModel } from '../orchestration/settings/modelAvailability';
import { isBuiltInThinkingLevel, isThinkingLevel, THINKING_LEVEL_PRESETS } from '../orchestration/settings/thinking';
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

import { promptText, promptMessage } from '../orchestration/context/promptXml';
import { hasSignedRawAssistant, isMemoryToolCall } from '../orchestration/memoryV2/sanitize';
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

const signedToolBatchApis = new Set<string>([
	'pi-messages', 'anthropic-messages', 'google-generative-ai', 'google-vertex', 'bedrock-converse-stream',
	'openai-responses', 'azure-openai-responses', 'openai-codex-responses',
]);

/** 签名协议中，无法安全重放的历史混合签名记忆批次不得只改一个参数；整批省略，保留普通正文与其他结果。当前任务合法调用与回执照常配对保留。 */
function projectSignedMemoryBatches(messages: readonly Message[], api: string | undefined): Message[] | undefined {
	if (!api || !signedToolBatchApis.has(api)) return undefined;
	let omitted: Map<string, string | undefined> | undefined;
	let changed = false;
	const out: Message[] = [];
	for (const message of messages) {
		if (message.role === 'assistant') {
			const calls = message.toolCalls?.length ? message.toolCalls
				: (message.rawAssistant?.content.flatMap(block => block.type === 'toolCall'
					? [{ id: block.id, name: block.name, input: block.input }] : []) ?? []);
			const unreplayableSignedBatch = message.historicalSignedMemoryBatch === true
				|| (calls.length > 1 && hasSignedRawAssistant(message.rawAssistant) && calls.some(call => isMemoryToolCall(call)));
			if (unreplayableSignedBatch && calls.length > 0) {
				// 间接调用必须结合原始参数判断目标。编号重复、配对不符或敏感目标均不复用结果。
				omitted = new Map();
				for (const call of calls) {
					omitted.set(call.id, omitted.has(call.id) || isMemoryToolCall(call) ? undefined : call.name);
				}
				changed = true;
				const content = message.content.trim();
				out.push(content ? { role: 'assistant', content }
					: promptMessage({ tag: 'reference-material', text: 'A signed tool batch containing a memory call was omitted from tool records.' }));
				continue;
			}
			omitted = undefined;
		} else if (message.role === 'tool' && message.toolCallId && omitted?.has(message.toolCallId)) {
			const memory = !message.toolName || omitted.get(message.toolCallId) !== message.toolName;
			out.push(promptMessage({ tag: 'reference-material', text: memory
				? 'This historical item must be re-queried under current permissions.'
				: `Earlier tool result (${message.toolName}, ${message.isError ? 'failed' : 'completed'})\n${message.content}` }));
			changed = true;
			continue;
		}
		out.push(message);
	}
	return changed ? out : undefined;
}

function toContext(request: ModelRequest, toolsEnabled: boolean, images?: Map<number, ImageContent[]>, modelApi?: string): Context {
	const signedProjected = projectSignedMemoryBatches(request.messages, modelApi);
	const messages = signedProjected ?? request.messages;
	return {
		systemPrompt: request.system,
		messages: messages.map((message, index) => toPiMessage(message, images?.get(index))),
		tools: toolsEnabled ? request.tools.map((tool) => ({
			name: tool.name,
			description: tool.description,
			parameters: tool.inputSchema,
		})) : [],
	};
}

/** 用受控位置映射定位常驻块；适配器合并/删减导致数量不一致时无法证明边界，返回 undefined 跳过断点。 */
function locateAnthropicResidentMessage(request: ModelRequest, final: unknown): number | undefined {
	const residentIndexes = request.messages.flatMap((message, index) =>
		message.role === 'user' && message.residentMemory === true ? [index] : []);
	if (residentIndexes.length !== 1) return undefined;
	const residentIndex = residentIndexes[0]!;
	const payloadMessages = final && typeof final === 'object' && !Array.isArray(final)
		? (final as Record<string, unknown>).messages : undefined;
	if (!Array.isArray(payloadMessages)) return undefined;
	let finalTotal = 0;
	let residentFinal: number | undefined;
	let previousWasTool = false;
	let pendingSystemMessages = 0;
	for (let index = 0; index < request.messages.length; index++) {
		const message = request.messages[index]!;
		if (message.role === 'system') {
			if (message.content.trim() || message.toolsAdded?.length || message.toolsRemoved?.length) pendingSystemMessages++;
			continue;
		}
		if (message.role === 'tool') {
			if (!previousWasTool) finalTotal++;
			previousWasTool = true;
			continue;
		}
		previousWasTool = false;
		if (message.role === 'user') {
			const text = promptText(message);
			const hasMedia = request.images?.references.has(index) === true;
			if (!text.trim() && !hasMedia) continue;
			if (index === residentIndex) residentFinal = finalTotal;
			finalTotal++;
			continue;
		}
		if (message.role === 'assistant') {
			if (!message.rawAssistant && !message.content.trim() && !message.toolCalls?.length) continue;
			finalTotal += pendingSystemMessages;
			pendingSystemMessages = 0;
			finalTotal++;
			continue;
		}
		return undefined;
	}
	finalTotal += pendingSystemMessages;
	if (residentFinal === undefined || payloadMessages.length !== finalTotal) return undefined;
	const target = payloadMessages[residentFinal] as { role?: unknown } | undefined;
	if (!target || typeof target !== 'object' || target.role !== 'user') return undefined;
	const expected = promptText(request.messages[residentIndex]!);
	if (!expected.trim()) return undefined;
	return anthropicMessageTextAt(final, residentFinal) === expected ? residentFinal : undefined;
}

import {
	inspectMemoryV2WireBody,
	isMemoryV2ServerReplyEntry,
	verifyMemoryV2WirePayload,
	type MemoryV2ContinuationProof,
	type MemoryV2WireSnapshot,
	type MemoryV2WireVerificationResult,
} from './memoryWire';
export { verifyMemoryV2WirePayload } from './memoryWire';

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

/** 只在发出后台请求时补全缺失信息，不写回在线目录、用户设置或前台默认档。 */
function reducedEffort(model: Model<Api>, override: ModelOverride | undefined, details: ModelCatalogDetails | undefined,
	preference: ModelRequest['reasoningPreference'], off: boolean, official: boolean): string | undefined {
	if (!details || !preference || preference === 'off' || override?.capabilities?.reasoning === false
		|| details.reasoning === false || (details.type && details.type !== 'text')) return;
	const { evidence, reportedThinkingLevels } = details;
	if (evidence?.reasoning?.conflict || evidence?.thinkingOff?.conflict || evidence?.type?.conflict
		|| evidence?.lmStudioReasoningOff?.conflict) return;
	const route = official ? effortRoute(model.provider, model.baseUrl, model.api, model.id) : undefined;
	if (evidence?.reportedThinkingLevels?.conflict || evidence?.supportedEfforts?.conflict || evidence?.defaultEffort?.conflict) return;
	if (reportedThinkingLevels?.[0] === 'off') return;
	const normal = resolveReasoning(model, override, undefined, off);
	const compat = model.api === 'openai-completions' ? model.compat : undefined;
	if (compat && 'supportsReasoningEffort' in compat && compat.supportsReasoningEffort === false) return;
	const format = compat && 'thinkingFormat' in compat ? compat.thinkingFormat : undefined;
	// 客户端会主动发送关闭值或开关时，服务端默认并不生效。不能为了降档把它重新打开。
	if (!normal && model.reasoning && (model.api !== 'openai-completions' || typeof model.thinkingLevelMap?.off === 'string'
		|| (model.provider === 'openrouter' && model.thinkingLevelMap?.off !== null)
		|| (format && format !== 'openai'))) return;
	const { options, ordered, current } = verifiedEfforts(details, route);
	const declared = (evidence?.supportedEfforts?.source === 'provider' || !evidence?.supportedEfforts ? options : undefined)
		?? (evidence?.reportedThinkingLevels?.source === 'provider' || !evidence?.reportedThinkingLevels ? ordered : undefined);
	// 此连接在手动刷新时取得的新资料优先于出厂快照，不能混用两版声明。
	const refreshed = (options && evidence?.supportedEfforts?.source === 'docs' && evidence.supportedEfforts.effortRoute)
		|| (current && evidence?.defaultEffort?.source === 'docs' && evidence.defaultEffort.effortRoute);
	const docs = official && !refreshed ? documentedEffort(model.provider, model.baseUrl, model.api, model.id) : undefined;
	const advertised = declared ?? docs?.supportedEfforts ?? options ?? ordered ?? (official ? bundledEfforts(model.thinkingLevelMap) : undefined);
	if (!advertised?.length) return;
	if (current && evidence?.defaultEffort?.effortRoute && evidence.defaultEffort.source !== 'provider' && docs && current !== docs.defaultEffort) return;
	const defaultEffort = current ?? (normal ? undefined : docs?.defaultEffort);
	const baseline = normal ?? defaultEffort;
	if (!baseline || !advertised.includes(baseline) || (defaultEffort !== undefined && !advertised.includes(defaultEffort))) return;
	const order = THINKING_LEVEL_PRESETS;
	const rank = (name: string) => order.findIndex(level => level === name);
	const limit = Math.min(rank(baseline), rank(defaultEffort ?? baseline));
	if (limit <= rank(preference)) return;
	const selectable = reasoningLevels({ ...model, reasoning: true }, override, off);
	for (const level of order.slice(rank(preference), limit)) {
		if (!advertised.includes(level) || !selectable.includes(level) || (!declared && options && !options.includes(level))
			|| (!normal && !current && docs && !docs.supportedEfforts.includes(level))
			|| (reportedThinkingLevels && !reportedThinkingLevels.includes(level))) continue;
		// 不能让协议映射把建议档位转换成另一种含义或不支持的档位。
		const mapped = model.thinkingLevelMap?.[level];
		// Google 适配器可能改发思考词元预算。只有明确逐档映射时使用离散档位。
		if (model.api === 'google-generative-ai' && mapped !== level) continue;
		if (mapped === undefined || mapped === level) return level;
	}
	return undefined;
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
		private onFinalize?: (outcome: { status: 'ended' | 'limit' | 'failed' | 'cancelled'; response?: ModelResponse; responseId?: string }) => Promise<void> | void,
		private redactErrors = false,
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
			if (this.structuredOutput && result.stopReason === 'end' && !result.toolCalls.length) {
				try { JSON.parse(result.content); } catch { throw new Error('模型未返回有效的结构化 JSON。'); }
			}
			try {
				await this.onFinalize?.({
					status: outcomeStatus,
					response: result,
					...(typeof response.responseId === 'string' && response.responseId ? { responseId: response.responseId } : {}),
				});
			} catch { /* 诊断收尾不得阻断主请求 */ }
			return this.structuredOutput ? { ...result, structuredOutput: true } : result;
		} catch (cause) {
			const cancelled = this.controller.signal.aborted;
			const status = cancelled ? 'cancelled' : 'failed';
			const safe = this.redactErrors && !cancelled ? redactModelError(cause) : cause;
			this.onOutcome?.({ status, error: safe instanceof Error ? safe.message : String(safe) });
			try { await this.onFinalize?.({ status }); } catch { /* 诊断收尾不得阻断主请求 */ }
			throw safe;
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
	/** 前缀缓存偏好：retention 映射服务商缓存档位（缺省 short）；warming 为空闲保温开关（缺省关闭）。 */
	promptCache?: () => { retention?: CacheRetention; warming?: boolean } | undefined;
	/** 运行时核验模型与服务商是否仍可用，防止保温重放已停用或切换的路由。 */
	isModelRouteUsable?: (providerId: string, model: string) => boolean;
	/** 路由连接与凭据的不可逆摘要（仅内存比对，不落盘），用于检测凭据或代理变化后立即终止保温。 */
	routeAuthDigest?: (providerId: string, model: string) => string | undefined;
	/** 服务实例启动标识，用于区分重启前后的保温与前缀基准记录（测试可注入）。 */
	runtimeInstanceId?: string;
	/** 插件构建标识（随本地诊断记录保存，不注入模型输入）。 */
	buildId?: string;
	/** 自定义时钟（测试可注入）。 */
	now?: () => number;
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
		redactContent?: boolean;
	}) => Promise<void>;
}

/** pi-ai 负责全部内置 Provider 的协议与能力差异，本层只转换插件契约并注入连接条件。 */
function parseWireBody(body: unknown): Record<string, unknown> | undefined {
	if (body === undefined || body === null) return undefined;
	if (typeof body === 'string') {
		try { const parsed: unknown = JSON.parse(body); return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined; }
		catch { return undefined; }
	}
	if (Buffer.isBuffer(body)) {
		try { const parsed: unknown = JSON.parse(body.toString('utf8')); return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined; }
		catch { return undefined; }
	}
	if (typeof body === 'object' && !Array.isArray(body)) return body as Record<string, unknown>;
	return undefined;
}

interface ThreadMirrorState {
	/** 上一次实际发送请求转换后的消息数与归一化消息哈希，用来判断 SDK 线程是否仍可续接。 */
	messageCount: number;
	messagesHash: string;
	blockCounts: number[];
	totalBytes: number;
	/** 上一次请求的 pi 上下文快照（仅哈希与条数在内存保留），用于无转换误差地确认逻辑前缀未变。 */
	contextCount: number;
	contextHash: string;
	/** SDK 线程指纹同样覆盖系统、工具、关键选项与原始上下文；这些变化时不能假定仍会续接。 */
	systemHash: string;
	toolsHash: string;
	optionHashes: Record<string, string>;
	requestKey: string;
}

/** 已确认、已通过完整载荷核验的进程内远端续接前缀记录（仅内存，绝不落盘）。 */
interface VerifiedContinuationState {
	continuationId: string;
	sessionId: string;
	api: string;
	routeKey: string;
	expectedBaseHref?: string;
	authDigest?: string;
	systemHash: string;
	toolsHash: string;
	logicalItemHashes: string[];
	verifiedResidentPrompt?: string;
	verifiedRecallPrompt?: string;
	verifiedTaskPrompt?: string;
	residentEntryIndex?: number;
	recallEntryIndex?: number;
	taskEntryIndex?: number;
	at: number;
}

function hashPiContextMessages(messages: readonly PiMessage[]): string {
	const payload = JSON.stringify(messages, (key, value: unknown) => key === 'timestamp' ? undefined : value);
	return createHash('sha256').update(payload).digest('hex').slice(0, 32);
}

/** 预测 pi 上下文按 Anthropic 协议转换后的消息块位置（只保留角色与块是否可标记，不保存正文）。 */
function predictAnthropicMessages(messages: readonly PiMessage[], model: Model<Api>): { role: string; blocks: boolean[] }[] {
	const out: { role: string; blocks: boolean[] }[] = [];
	const compat = model.compat as Record<string, unknown> | undefined;
	const allowEmptySignature = compat?.allowEmptySignature === true;
	for (let index = 0; index < messages.length; index++) {
		const raw = messages[index] as unknown as Record<string, unknown>;
		const role = raw.role;
		if (role === 'system') {
			const text = typeof raw.content === 'string' ? raw.content : '';
			if (text.trim()) out.push({ role: 'system', blocks: [true] });
			continue;
		}
		if (role === 'user') {
			const content = raw.content;
			if (typeof content === 'string') {
				if (content.trim()) out.push({ role: 'user', blocks: [true] });
				continue;
			}
			if (Array.isArray(content)) {
				const blocks: boolean[] = [];
				for (const item of content) {
					if (!item || typeof item !== 'object') continue;
					const entry = item as Record<string, unknown>;
					if (entry.type === 'text') { if (typeof entry.text === 'string' && entry.text.trim()) blocks.push(true); }
					else blocks.push(true);
				}
				if (blocks.length) out.push({ role: 'user', blocks });
			}
			continue;
		}
		if (role === 'assistant') {
			const content = Array.isArray(raw.content) ? raw.content as unknown[] : [];
			const sameModel = raw.provider === model.provider && raw.api === model.api && raw.model === model.id;
			const blocks: boolean[] = [];
			for (const item of content) {
				if (!item || typeof item !== 'object') continue;
				const block = item as Record<string, unknown>;
				if (block.type === 'text') {
					if (typeof block.text === 'string' && block.text.trim()) blocks.push(true);
				} else if (block.type === 'thinking') {
					if (!sameModel) continue;
					if (block.redacted || (typeof block.thinkingSignature === 'string' && block.thinkingSignature.trim())) {
						blocks.push(false);
						continue;
					}
					if (typeof block.thinking !== 'string' || !block.thinking.trim()) continue;
					blocks.push(allowEmptySignature ? false : true);
				} else blocks.push(true);
			}
			if (blocks.length) out.push({ role: 'assistant', blocks });
			continue;
		}
		if (role === 'toolResult') {
			const blocks: boolean[] = [];
			let j = index;
			const extras: boolean[] = [];
			while (j < messages.length && (messages[j] as unknown as Record<string, unknown>).role === 'toolResult') {
				const msg = messages[j] as unknown as Record<string, unknown>;
				blocks.push(true);
				if (msg.isError === true && Array.isArray(msg.content)) {
					const images = msg.content.filter((item) => item && typeof item === 'object' && (item as Record<string, unknown>).type === 'image').length;
					if (images) { extras.push(true); for (let n = 0; n < images; n++) extras.push(true); }
				}
				j++;
			}
			out.push({ role: 'user', blocks: [...blocks, ...extras] });
			index = j - 1;
		}
	}
	return out;
}

function wireTransportInfo(body: unknown, api: string): { transport?: PrefixTransport; wireMessageCount?: number; record?: Record<string, unknown> } {
	const record = parseWireBody(body);
	if (!record) return {};
	const list = Array.isArray(record.messages) ? record.messages
		: Array.isArray(record.input) ? record.input
			: typeof record.input === 'string' ? [record.input] : undefined;
	const wireMessageCount = list?.length;
	if (api === 'anthropic-messages') {
		const thread = record.thread;
		const type = thread && typeof thread === 'object' && !Array.isArray(thread) ? (thread as { type?: unknown }).type : undefined;
		const transport: PrefixTransport = type === 'continue' ? 'thread-continue' : type === 'create' ? 'thread-create' : 'full';
		return { transport, ...(wireMessageCount !== undefined && { wireMessageCount }), record };
	}
	if (typeof record.previous_response_id === 'string' && record.previous_response_id.length > 0) {
		return { transport: 'thread-continue', ...(wireMessageCount !== undefined && { wireMessageCount }), record };
	}
	return { transport: 'full', ...(wireMessageCount !== undefined && { wireMessageCount }), record };
}

/** 从最终实际发送体提取传输方式与真实写入的断点位置（线程增量会把位置映射回完整逻辑输入）。 */
function wireBreakpointEvidence(body: unknown, api: string, prepared: PreparedPrefixInput | undefined, logicalBody: unknown): {
	transport?: PrefixTransport;
	wireMessageCount?: number;
	cacheBreakpoints?: SavedCacheBreakpoint[];
} {
	const info = wireTransportInfo(body, api);
	if (!info.transport || api !== 'anthropic-messages' || !info.record) {
		return { ...(info.transport && { transport: info.transport }), ...(info.wireMessageCount !== undefined && { wireMessageCount: info.wireMessageCount }) };
	}
	const wireBreakpoints = extractAnthropicCacheBreakpoints(info.record).slice(0, 8);
	if (info.transport !== 'thread-continue' || !prepared) {
		return { transport: info.transport, ...(info.wireMessageCount !== undefined && { wireMessageCount: info.wireMessageCount }),
			cacheBreakpoints: wireBreakpoints };
	}
	// 线程续接只发送完整输入的后缀：按归一化消息哈希对齐到逻辑位置，映射失败时不记录不可信断点。
	const wirePrepared = preparePrefixPayload(info.record, { api });
	if (!wirePrepared || wirePrepared.messageCount > prepared.messageCount) {
		return { transport: info.transport, ...(info.wireMessageCount !== undefined && { wireMessageCount: info.wireMessageCount }), cacheBreakpoints: [] };
	}
	const offset = prepared.messageCount - wirePrepared.messageCount;
	const matches = wirePrepared.itemHashes.every((hash, index) => prepared.itemHashes[offset + index] === hash);
	if (!matches || !prepared.itemBlockCounts) {
		return { transport: info.transport, ...(info.wireMessageCount !== undefined && { wireMessageCount: info.wireMessageCount }), cacheBreakpoints: [] };
	}
	const blockOffset = prepared.itemBlockCounts.slice(0, offset).reduce((sum, count) => sum + count, 0);
	const mapped = wireBreakpoints.map((breakpoint): SavedCacheBreakpoint | undefined => {
		if (breakpoint.segment !== 'messages') return breakpoint;
		const position = breakpoint.position + blockOffset;
		const fingerprint = anthropicBlockFingerprint(logicalBody, position);
		return fingerprint ? { ...breakpoint, position, fingerprint } : undefined;
	}).filter((breakpoint): breakpoint is SavedCacheBreakpoint => breakpoint !== undefined);
	return { transport: info.transport, ...(info.wireMessageCount !== undefined && { wireMessageCount: info.wireMessageCount }),
		cacheBreakpoints: mapped.slice(0, 8) };
}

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
	const builtinProviderIds = new Set(models.getProviders().map((provider) => provider.id));
	const extraProviderIds = new Set(EXTRA_PROVIDERS.map((provider) => provider.id));
	const additionalProviderIds = new Set((serviceOptions.additionalProviders ?? []).map((provider) => provider.id));
	const bundledFileModel = models.getModel(FILE_PARSING_MODEL.providerId, FILE_PARSING_MODEL.model);
	const runtimeInstanceId = serviceOptions.runtimeInstanceId ?? randomUUID();
	const buildId = serviceOptions.buildId ?? 'unknown';
	const now = serviceOptions.now ?? (() => Date.now());
	const warmExpectedBases = new WeakMap<CacheWarmingCaptureMeta, URL | undefined>();
	// 空闲缓存保温：重放走干净选项（剥离原请求捕获、业务用量回调、前缀追踪），但仍通过安全地址与非交互权限核验。
	const cacheWarmer = new CacheWarmer({
		enabled: () => serviceOptions.promptCache?.()?.warming === true,
		bootId: runtimeInstanceId,
		now,
		replay: (warmModel, warmContext, warmOptions, meta, guard) => {
			const warmController = new AbortController();
			const parentSignal = warmOptions.signal;
			const onWarmAbort = () => warmController.abort(parentSignal?.reason);
			if (parentSignal?.aborted) onWarmAbort();
			else parentSignal?.addEventListener('abort', onWarmAbort, { once: true });
			const expectedBase = meta ? warmExpectedBases.get(meta) : undefined;
			let blockedReason: CacheWarmingReason | undefined;
			const warmConfirmation: ModelRequestConfirmation = {
				expectedBase,
				controller: warmController,
				beforeSend: async (address: string, _destinationFingerprint?: string, _routeFingerprint?: string, search?: string) => {
					if (serviceOptions.promptCache?.()?.warming !== true) {
						blockedReason = 'disabled';
						throw new Error('缓存保温已关闭。');
					}
					const revalidate = guard ?? meta?.revalidate;
					if (revalidate) {
						let check: { ok: true } | { ok: false; reason: CacheWarmingReason };
						try {
							check = await revalidate(address, search);
						} catch {
							check = { ok: false, reason: 'permission-invalid' };
						}
						if (!check.ok) {
							blockedReason = check.reason;
							throw new Error(`Cache warming blocked: ${check.reason}`);
						}
					}
				},
			};
			const verifyWarmWire = (body: unknown): void => {
				if (!meta?.memoryV2Wire) return;
				try {
					verifyMemoryV2WirePayload(meta.memoryV2Wire, body, meta.memoryV2Protocol ?? warmModel.api);
				} catch (error) {
					if (!blockedReason) blockedReason = 'permission-invalid';
					throw error instanceof Error ? error : new Error(String(error));
				}
			};
			// 只观察已经发出的保温请求，不沿用主请求的回执、诊断或记忆交付回调。
			const warmingUsage = captureReportedUsage(warmModel.api);
			let warmingSent = false;
			const settleWarming = (cost?: number) => {
				if (!warmingSent || !meta || !serviceOptions.recordUsage) return;
				warmingSent = false;
				const receipt = { reportedUsage: warmingUsage.read(), ...(cost !== undefined ? {cost} : {}) };
				try {
					void serviceOptions.recordUsage({ at: Date.now(), providerId: meta.providerId,
						model: meta.modelId, kind: 'cache-warming', receipt }).catch(() => {});
				} catch { /* 单独计量失败不应触发重发。 */ }
			};
			const warmingDispatched = () => {
				settleWarming();
				warmingUsage.reset();
				warmingSent = true;
			};
			const observeWarming = async (wire: { body?: unknown }) => {
				verifyWarmWire(wire.body);
				let sent = false;
				const observe: import('./requestSnapshot').TransmissionObserver = event => {
					if (!sent && event.phase === 'dispatched') { sent = true; warmingDispatched(); }
					return undefined;
				};
				return observe;
			};
			if (warmModel.api === 'bedrock-converse-stream') warmConfirmation.observeBedrock = observeWarming;
			const warmFetch: typeof fetch = async (input, init) => {
				const url = new URL(input instanceof Request ? input.url : input);
				if (warmModel.api === 'anthropic-messages' && url.pathname.endsWith('/v1/oauth/token') && isSecureServiceUrl(url)) {
					return transport.fetch(input, init);
				}
				if (transport.fetch === nodeFetch) {
					return modelNodeFetch(input, { ...init, signal: warmController.signal }, warmConfirmation, observeWarming);
				}
				await confirmModelRequest(url, warmConfirmation);
				const outgoing = await outgoingOf(input, init);
				verifyWarmWire(outgoing.body);
				warmController.signal.throwIfAborted();
				const sending = transport.fetch(input, { ...init, signal: warmController.signal });
				warmingDispatched();
				return sending;
			};
			bindRequestConfirmation(warmConfirmation);
			const stream = models.streamSimple(warmModel, warmContext, {
				...warmOptions,
				signal: warmController.signal,
				onResponse: undefined,
				onProviderStreamEvent: serviceOptions.recordUsage ? event => {
					if (warmingSent) warmingUsage.observe(event);
				} : undefined,
				...(warmModel.api === 'bedrock-converse-stream' ? {} : { fetch: warmFetch }),
			});
			const cleanupWarm = () => {
				settleWarming();
				warmingUsage.releaseText();
				parentSignal?.removeEventListener('abort', onWarmAbort);
				releaseRequestConfirmation(warmController.signal);
			};
			return {
				result: () => stream.result().then(result => {
					settleWarming(reportedCost(result?.usage));
					return result;
				}).finally(cleanupWarm),
				blockedReason: () => blockedReason,
			};
		},
	});
	// 前缀稳定性可观测：仅对实际派发的主会话请求按分段指纹比对并持久化基准。
	const prefixTracker = new PrefixTracker();
	// 镜像 pi-ai 进程内线程续接状态，用来在发请求前判断是否需要本次改走全量；只保留哈希与计数。
	const threadMirrors = new Map<string, ThreadMirrorState>();
	// 仅在内存记录已成功派发且获真实服务端响应 ID 的已授权前缀，供远端续接核验使用。
	const verifiedContinuations = new Map<string, VerifiedContinuationState>();
	const latestContinuations = new Map<string, VerifiedContinuationState>();
	const continuationStoreKey = (sessionId: string, api: string, continuationId: string) => `${sessionId}\0${api.toLowerCase()}\0${continuationId}`;
	const latestContinuationKey = (sessionId: string, api: string) => `${sessionId}\0${api.toLowerCase()}`;
	const rememberVerifiedContinuation = (state: VerifiedContinuationState): void => {
		const key = continuationStoreKey(state.sessionId, state.api, state.continuationId);
		verifiedContinuations.delete(key);
		verifiedContinuations.set(key, state);
		while (verifiedContinuations.size > 256) {
			const oldest = verifiedContinuations.keys().next().value;
			if (oldest !== undefined) verifiedContinuations.delete(oldest);
		}
		const latestKey = latestContinuationKey(state.sessionId, state.api);
		latestContinuations.delete(latestKey);
		latestContinuations.set(latestKey, state);
		while (latestContinuations.size > 128) {
			const oldest = latestContinuations.keys().next().value;
			if (oldest !== undefined) latestContinuations.delete(oldest);
		}
	};
	const forgetVerifiedContinuations = (sessionId: string): void => {
		const prefix = `${sessionId}\0`;
		for (const key of [...verifiedContinuations.keys()]) {
			if (key.startsWith(prefix)) verifiedContinuations.delete(key);
		}
		for (const key of [...latestContinuations.keys()]) {
			if (key.startsWith(prefix)) latestContinuations.delete(key);
		}
	};
	// 同一进程启动内已向某会话回报过“已重启”，后续失败重试不再持续误报。
	const prefixBootSeen = new Map<string, string>();
	const rememberThreadMirror = (sessionId: string, state: ThreadMirrorState): void => {
		threadMirrors.delete(sessionId);
		threadMirrors.set(sessionId, state);
		while (threadMirrors.size > 128) {
			const oldest = threadMirrors.keys().next().value;
			if (oldest !== undefined) threadMirrors.delete(oldest);
		}
	};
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
		// 关闭推理只采信本连接的目录或匹配此端点的内置记录，不能用同名模型推断另一端点的行为。
		const routeOff = thinkingOffOf(details) ?? (bundled?.reasoning
			? bundled.thinkingLevelMap?.off !== null && offValue(bundled) : undefined);
		const offAllowed = !details?.evidence?.thinkingOff?.conflict && !details?.evidence?.reasoning?.conflict
			&& routeOff !== false && model.thinkingLevelMap?.off !== null;
		const withoutReasoning = offAllowed
			&& (model.reasoning ? routeOff !== undefined : (details?.reasoning ?? bundled?.reasoning) === false);
		// 百炼的动态型号可能没有 SDK 内置的协议映射。仅为明确要求关闭的请求补开关，
		// 日期快照只继承同端点已知系列的参数格式，不改变目录、默认档位或补全资格。
		const bailianSwitch = providerId === 'bailian-token-plan' && api === 'openai-completions'
			&& normalizeModelAddress(baseUrl) === normalizeModelAddress(BAILIAN_TOKEN_PLAN_BASE_URL)
			&& model.reasoning && capabilities.reasoning !== false && model.thinkingLevelMap?.off === undefined
			&& !details?.evidence?.thinkingOff?.conflict && !details?.evidence?.reasoning?.conflict
			&& (routeOff === true || (routeOff === undefined && support !== false
				&& documentedModelDetails(providerId).get(id.replace(/-\d{4}(?:-\d{2}-\d{2})?$/u, ''))?.thinkingOff === true));
		const lmStudioOff = offAllowed && details?.lmStudioReasoningOff === true && (api === 'openai-completions' || api === 'openai-responses')
			&& isLoopbackHost(URL.parse(baseUrl)?.hostname ?? '') && capabilities.reasoning !== false
			&& (typeof routeOff !== 'string' || routeOff === 'none') && !details.evidence?.lmStudioReasoningOff?.conflict;
		// 在匹配的原始路由上才能使用本地规格。未收录的新型号仍可按精确的官方文档补全。
		const officialEffort = !connection.addressFromAuth && !additionalProviderIds.has(providerId)
			&& (builtinProviderIds.has(providerId) || extraProviderIds.has(providerId)) && ownConnection(providerId, provider, override)
			&& (exact ? Boolean(bundled && exact.provider === providerId && exact.id === id)
				: normalizeModelAddress(baseUrl) === normalizeModelAddress(providerBaseUrl(provider))
					&& provider.getModels().some(m => m.api === api && normalizeModelAddress(m.baseUrl) === normalizeModelAddress(baseUrl)));
		const effortDetails = override?.thinkingLevel || override?.thinkingLevels ? undefined : details ?? (officialEffort ? {} : undefined);
		return { provider, connection, override: effective, model, withoutReasoning, bailianSwitch, lmStudioOff, effortDetails,
			officialEffort,
			omitUnknownMaxTokens: !knownMaxTokens,
			off: support !== undefined && support !== false && !override?.thinkingLevel && !override?.thinkingLevels };
	}

	function connectionCatalogDetails(providerId: string, id: string, { provider, connection, override }: Pick<ReturnType<typeof resolve>, 'provider' | 'connection' | 'override'>) {
		if (connection.issue) return undefined;
		const hasConnectionOverride = Boolean(override?.protocol || override?.baseUrl);
		const catalogConnection = hasConnectionOverride ? resolve(providerId, id, false).connection : connection;
		let details: ModelCatalogDetails | undefined;
		const sameBase = Boolean(provider && normalizeModelAddress(catalogConnection.baseUrl) === normalizeModelAddress(connection.baseUrl));
		// 多协议服务的新型号尚无默认协议。用户为型号选定协议后，只恢复逐字段确认属于该路由的后台档位。
		if (provider && catalogConnection.issue === 'missing-protocol' && ownConnection(providerId, provider, override)
			&& normalizeModelAddress(connection.baseUrl) === normalizeModelAddress(providerBaseUrl(provider))) {
			const saved = serviceOptions.catalogDetails?.(providerId, id, undefined);
			const key = effortRoute(providerId, connection.baseUrl, connection.api, id);
			if (saved && saved.reasoning !== false && (!saved.type || saved.type === 'text')
				&& saved.evidence?.supportedEfforts?.effortRoute === key && saved.evidence.defaultEffort?.effortRoute === key) {
				return { supportedEfforts: saved.supportedEfforts, defaultEffort: saved.defaultEffort, evidence: saved.evidence };
			}
		}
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
		// 旧目录可能只有本连接的明确值，尚无逐字段来源。补充强制推理的资料时也保留该值。
		if (routeDetails?.thinkingOff === false && details?.thinkingOff !== undefined && !details.evidence?.thinkingOff) return details;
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
			off: false, withoutReasoning: false, omitUnknownMaxTokens: false, bailianSwitch: false, lmStudioOff: false,
			effortDetails: undefined, officialEffort: false,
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
		const preference = request.reasoning === undefined && !request.requireReasoningOff ? request.reasoningPreference : undefined;
		const preferOff = preference === 'off';
		const localOff = preferOff && route.lmStudioOff;
		const reduced = reducedEffort(model, override, route.effortDetails, preference, route.off, route.officialEffort);
		// 实例别名只影响本次请求，不改变前台默认档位、补全资格或其他连接的参数。
		if (localOff) model = { ...model, reasoning: true, thinkingLevelMap: { ...model.thinkingLevelMap, off: 'none' } };
		else if (reduced) {
			// 新型号没有 SDK 的型号配置时，服务商级猜测可能只发送“开启”。精确官网声明
			// 确认了本连接的标准参数才在这一次请求指定格式，不覆盖已有型号映射或关闭值。
			const proof = route.effortDetails?.evidence;
			const standard = route.officialEffort && !model.reasoning && !model.compat && !model.thinkingLevelMap
				&& model.api === 'openai-completions' && [proof?.supportedEfforts, proof?.defaultEffort].some(field =>
					field?.source === 'docs' && field.effortRoute === effortRoute(model.provider, model.baseUrl, model.api, model.id));
			model = { ...model, reasoning: true, ...(standard && { compat: { thinkingFormat: 'openai' as const, supportsReasoningEffort: true } }) };
		}
		const disableReasoning = request.requireReasoningOff || localOff || (preferOff && route.withoutReasoning);
		const level = resolveReasoning(model, override, disableReasoning ? null : reduced ?? request.reasoning, route.off);
		// null 沿用“不请求档位”的语义，不能擅自把服务端默认模式改成强制关闭。
		if (!level && route.bailianSwitch && (disableReasoning || request.reasoning === 'off')) {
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
				const redact = request.containsLocalEvidence === true || request.containsMemoryEvidence === true || kind === 'knowledge';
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
		const prefixHost = request.prefixDiagnostic;
		const routeKey = prefixRouteKey({
			providerId: request.providerId,
			model: model.id,
			api: model.api,
			baseUrl: connection.baseUrl,
		});
		const promptCacheAtStart = serviceOptions.promptCache?.();
		const initialRetention = promptCacheAtStart?.retention ?? 'short';
		const warmingEnabledAtStart = Boolean(prefixHost && promptCacheAtStart?.warming === true);
		let initialAuthDigest: string | undefined;
		let authCheckUnavailable = false;
		// 保温关闭时不读取凭据摘要；开启时若核验钩子异常也不得妨碍主请求，仅禁止本次保温。
		if (warmingEnabledAtStart && serviceOptions.routeAuthDigest) {
			try {
				initialAuthDigest = serviceOptions.routeAuthDigest(request.providerId, request.model);
			} catch {
				authCheckUnavailable = true;
			}
		}
		if (prefixHost) {
			if (warmingEnabledAtStart) warmingToken = cacheWarmer.beginRequest(prefixHost.sessionId);
			else cacheWarmer.cancelForNewRequest(prefixHost.sessionId);
		}
		let pendingWarmingSnapshot = prefixHost ? cacheWarmer.latestSessionEvent(prefixHost.sessionId) : undefined;
		let pendingPrefix: PreparedPrefixInput | undefined;
		let pendingLogicalBody: unknown;
		let pendingLogicalSnapshot: MemoryV2WireSnapshot | undefined;
		let pendingLogicalBlocks: MemoryV2WireVerificationResult | undefined;
		let wireVerifiedForSend = false;
		let latestStreamResponseId: string | undefined;
		let pendingTransientTail: readonly string[] | undefined;
		let currentContext: Context | undefined;
		let currentContinuationDisabled = false;
		let currentRequestKey: string | undefined;
		const readCurrentAuthDigest = (): { ok: true; digest?: string } | { ok: false } => {
			if (!serviceOptions.routeAuthDigest) return { ok: true, digest: undefined };
			try {
				return { ok: true, digest: serviceOptions.routeAuthDigest(request.providerId, request.model) };
			} catch {
				return { ok: false };
			}
		};
		let cachedStartAuthDigest: ({ ok: true; digest?: string } | { ok: false }) | undefined;
		const getStartAuthDigest = (): { ok: true; digest?: string } | { ok: false } => {
			if (cachedStartAuthDigest) return cachedStartAuthDigest;
			if (warmingEnabledAtStart) {
				cachedStartAuthDigest = authCheckUnavailable ? { ok: false } : { ok: true, digest: initialAuthDigest };
				return cachedStartAuthDigest;
			}
			cachedStartAuthDigest = readCurrentAuthDigest();
			return cachedStartAuthDigest;
		};
		interface PendingPrefixRecord {
			send: number; at: number; requestId: string; attempt: number;
			prepared: PreparedPrefixInput; wire: ReturnType<typeof wireBreakpointEvidence>;
			previousBaseline?: SavedPrefixBaseline; previousWarming?: SavedCacheWarmingEvent;
			previousAt?: number; warmingEnabled: boolean; retention: PrefixCacheRetention;
			consumedWarming?: SavedCacheWarmingEvent; completed: boolean;
			context?: Context; continuationDisabled: boolean; requestKey?: string;
		}
		const pendingPrefixRecords = new Map<number, PendingPrefixRecord>();
		let latestPendingPrefixSend = -1;
		const finalizePrefixRecord = async (send: number, outcome: {
			status: 'ended' | 'limit' | 'failed' | 'cancelled'; response?: ModelResponse;
		}): Promise<void> => {
			const record = pendingPrefixRecords.get(send);
			if (!record || record.completed) return;
			record.completed = true;
			pendingPrefixRecords.delete(send);
			const host = prefixHost;
			if (!host) return;
			let status: PrefixOutcome;
			if (outcome.status === 'failed') status = 'failed';
			else if (outcome.status === 'cancelled') status = 'cancelled';
			else {
				// 空结果和只有失败/取消的流不能证明服务商写入了这段缓存，不推进可用候选。
				const response = outcome.response;
				const empty = !response || (response.content.trim() === '' && response.toolCalls.length === 0);
				status = empty ? 'empty' : 'confirmed';
			}
			const confirmed = status === 'confirmed';
			const usage = reportedUsage.read();
			const providerCache: PrefixProviderCache = {
				...(usage.cacheRead !== undefined && { read: usage.cacheRead }),
				...(usage.cacheWrite !== undefined && { write: usage.cacheWrite }),
			};
			const hasProviderCache = providerCache.read !== undefined || providerCache.write !== undefined;
			try {
				const committed = prefixTracker.commit(host.sessionId, record.prepared, {
					persistedBaseline: record.previousBaseline,
					hadInvalidBaseline: host.hadInvalidBaseline,
					hasPriorHistory: host.hasPriorHistory,
					requestId: record.requestId,
					attempt: record.attempt,
					send,
					at: record.at,
					bootId: runtimeInstanceId,
					warmingEnabled: record.warmingEnabled,
					...(record.wire.transport && { transport: record.wire.transport }),
					...(record.wire.cacheBreakpoints !== undefined && { cacheBreakpoints: record.wire.cacheBreakpoints }),
					confirmed,
					...(hasProviderCache && { providerCache }),
				});
				const consumedWarming = record.consumedWarming;
				const warming = summarizeWarmingForNextRequest({
					enabledNow: serviceOptions.promptCache?.()?.warming === true,
					currentBootId: runtimeInstanceId,
					previousEvent: record.previousWarming,
					previousBaseline: committed.previous,
					inProcessEvent: consumedWarming,
				});
				const previous = committed.previous;
				let restarted = previous?.bootId !== undefined ? previous.bootId !== runtimeInstanceId : undefined;
				const seenBoot = prefixBootSeen.get(host.sessionId);
				if (seenBoot === runtimeInstanceId) {
					if (restarted === true) restarted = false;
				} else {
					prefixBootSeen.delete(host.sessionId);
					prefixBootSeen.set(host.sessionId, runtimeInstanceId);
					while (prefixBootSeen.size > 128) {
						const oldest = prefixBootSeen.keys().next().value;
						if (oldest !== undefined) prefixBootSeen.delete(oldest);
					}
				}
				const transport = record.wire.transport;
				// 连续两次新建或重建都按实际传输方式标记，不再要求前一次是续接或检测到重启。
				const threadRebuilt = transport && previous?.transport !== undefined
					? transport === 'thread-create' && previous.transport !== 'full'
					: undefined;
				const currentBreakpoints = committed.baseline.cacheBreakpoints;
				const previousBreakpoints = previous?.cacheBreakpoints;
				const breakpoints = currentBreakpoints?.length || previousBreakpoints?.length
					? { ...(previousBreakpoints ? { previous: previousBreakpoints } : {}), current: currentBreakpoints ?? [],
						lookbackPositions: ANTHROPIC_CACHE_LOOKBACK_POSITIONS }
					: undefined;
				const stablePrefix = record.prepared.stableMessageCount !== undefined ? {
					messages: record.prepared.stableMessageCount,
					...(record.prepared.stableBlockCount !== undefined && { blocks: record.prepared.stableBlockCount }),
				} : undefined;
				const diagnostic: SavedPrefixDiagnostic = {
					version: PREFIX_FINGERPRINT_VERSION,
					requestId: committed.baseline.requestId,
					attempt: committed.baseline.attempt,
					send: committed.baseline.send,
					at: committed.baseline.at,
					sessionId: host.sessionId,
					api: model.api,
					verdict: committed.verdict,
					outcome: status,
					...(confirmed && committed.baselineChanged && { baseline: committed.baseline }),
					warming,
					...(committed.optionsChanged.length && { options: { changed: committed.optionsChanged } }),
					pluginBuild: buildId,
					recordVersion: PREFIX_RECORD_VERSION,
					cacheRetention: record.retention,
					...(record.previousAt !== undefined && { previousAt: record.previousAt }),
					...(committed.previousSuccessfulAt !== undefined && { previousSuccessfulAt: committed.previousSuccessfulAt }),
					...(host.lastWarmedAt !== undefined && { lastWarmedAt: host.lastWarmedAt }),
					...(restarted !== undefined && { restarted }),
					...(transport !== undefined && { transport }),
					...(threadRebuilt !== undefined && { threadRebuilt }),
					...(record.wire.wireMessageCount !== undefined && { wireMessageCount: record.wire.wireMessageCount }),
					logicalMessageCount: record.prepared.messageCount,
					...(breakpoints && { breakpoints }),
					...(committed.toolChanges && { tools: committed.toolChanges }),
					...(committed.differences && { differences: committed.differences }),
					...(committed.estimatedStableTokens !== undefined && { estimatedStableTokens: committed.estimatedStableTokens }),
					...(committed.reusableStableTokens !== undefined && { reusableStableTokens: committed.reusableStableTokens }),
					...(committed.messageReuse !== undefined && { messageReuse: committed.messageReuse }),
					...(hasProviderCache && { providerCache }),
					...(stablePrefix && { stablePrefix }),
				};
				await host.recordDiagnostic(diagnostic);
				if (confirmed) {
					prefixTracker.markPersisted(host.sessionId, committed.baseline);
					host.onBaselineCommitted?.(committed.baseline);
					if (consumedWarming && pendingWarmingSnapshot === consumedWarming) {
						cacheWarmer.consumeSessionEvent(host.sessionId, consumedWarming);
						pendingWarmingSnapshot = undefined;
					}
					if (model.api === 'anthropic-messages' && request.sessionId && record.context) {
						if (record.wire.transport === 'thread-create' || record.wire.transport === 'thread-continue') {
							const totalBytes = (record.prepared.systemBytes ?? 0) + (record.prepared.toolsBytes ?? 0)
								+ (record.prepared.itemBytes?.reduce((sum, bytes) => sum + bytes, 0) ?? 0);
							rememberThreadMirror(request.sessionId, {
								messageCount: record.prepared.messageCount,
								messagesHash: record.prepared.messagesHash,
								blockCounts: [...(record.prepared.itemBlockCounts ?? [])],
								totalBytes,
								contextCount: record.context.messages.length,
								contextHash: hashPiContextMessages(record.context.messages),
								systemHash: record.prepared.systemHash,
								toolsHash: record.prepared.toolsHash,
								optionHashes: { ...record.prepared.optionHashes },
								requestKey: record.requestKey ?? '',
							});
						} else if (record.wire.transport === 'full' && !record.continuationDisabled) {
							threadMirrors.delete(request.sessionId);
						}
					}
				}
			} catch { /* 前缀诊断或基准落盘异常不得阻断主聊天 */ }
			try { host.onDispatch?.(record.at); } catch { /* 诊断计时回调异常不影响主请求 */ }
		};
		const finalizeLatestPrefix = async (outcome: {
			status: 'ended' | 'limit' | 'failed' | 'cancelled'; response?: ModelResponse; responseId?: string;
		}): Promise<void> => {
			const latest = latestPendingPrefixSend;
			if (latest >= 0) await finalizePrefixRecord(latest, outcome);
			for (const [other, record] of [...pendingPrefixRecords]) {
				if (other === latest || record.completed) continue;
				await finalizePrefixRecord(other, { status: 'failed' });
			}
			// 仅当本次请求启用了记忆（或存在需维护的记忆续接），且真正出网并正常完成、拿到真实服务端响应 ID，才记录为后续合法续接的已验证前缀。
			if (dispatchedMain && (outcome.status === 'ended' || outcome.status === 'limit')
				&& request.sessionId && request.memoryV2Wire && pendingLogicalSnapshot && !pendingLogicalSnapshot.continuationDeclared) {
				const responseId = (outcome.responseId || latestStreamResponseId || '').trim();
				const memoryReady = wireVerifiedForSend && pendingLogicalBlocks !== undefined;
				const authState = responseId && memoryReady ? getStartAuthDigest() : undefined;
				if (responseId && memoryReady && authState?.ok) {
					rememberVerifiedContinuation({
						continuationId: responseId,
						sessionId: request.sessionId,
						api: model.api,
						routeKey,
						expectedBaseHref: expectedBase?.href,
						authDigest: authState.digest,
						systemHash: pendingLogicalSnapshot.systemHash,
						toolsHash: pendingLogicalSnapshot.toolsHash,
						logicalItemHashes: [...pendingLogicalSnapshot.itemHashes],
						...(request.memoryV2Wire?.residentPrompt !== undefined && { verifiedResidentPrompt: request.memoryV2Wire.residentPrompt }),
						...(request.memoryV2Wire?.recallPrompt !== undefined && { verifiedRecallPrompt: request.memoryV2Wire.recallPrompt }),
						...(request.memoryV2Wire?.taskPrompt !== undefined && { verifiedTaskPrompt: request.memoryV2Wire.taskPrompt }),
						...(pendingLogicalBlocks?.residentEntryIndex !== undefined && { residentEntryIndex: pendingLogicalBlocks.residentEntryIndex }),
						...(pendingLogicalBlocks?.recallEntryIndex !== undefined && { recallEntryIndex: pendingLogicalBlocks.recallEntryIndex }),
						...(pendingLogicalBlocks?.taskEntryIndex !== undefined && { taskEntryIndex: pendingLogicalBlocks.taskEntryIndex }),
						at: now(),
					});
				}
			}
		};
		const recordWire = async (outgoing: Pick<OutgoingRequest, 'address' | 'method' | 'headers' | 'body'>): Promise<TransmissionObserver> => {
			const send = capture ? capture.sends ?? 0 : unrecordedSend++;
			const address = outgoing.address;
			const wireFallbackPrefix = !pendingPrefix && prefixHost
				? preparePrefixPayload(outgoing.body, { api: model.api, route: routeKey,
					...(pendingTransientTail?.length && { transientTail: pendingTransientTail }) }) : undefined;
			const wireFallbackBody = !pendingPrefix ? outgoing.body : pendingLogicalBody;
			const observe = await captureRequest(capture, { providerId: request.providerId, model: model.id, api: model.api,
				baseUrl: connection.baseUrl, ...outgoing, source: 'wire', ...(model.api === 'bedrock-converse-stream' && { policy: 'bedrock-sdk' }) }).catch(recordingFailed);
			return async (event) => {
				try {
					// 可信实际派发时刻必须在等待日志/审计落盘之前取，避免异步写盘吃掉保温余量。
					const observedAt = event.phase === 'dispatched' ? now() : undefined;
					let auditFailure: { error: unknown } | undefined;
					try { await observe?.(event); }
					catch (error) {
						if (event.phase !== 'dispatched') throw error;
						// 传输已经发生。先通知本次材料确认，再按原路径报错并停止 SDK 重试。
						auditFailure = { error };
					}
					if (event.status !== undefined && usageSend?.send === send) usageSend.status = event.status;
					if (event.phase === 'response' && event.status !== undefined && event.status >= 400) {
						await finalizePrefixRecord(send, { status: 'failed' });
					} else if (event.phase === 'error') {
						await finalizePrefixRecord(send, { status: 'failed' });
					} else if (event.phase === 'cancelled') {
						await finalizePrefixRecord(send, { status: 'cancelled' });
					}
					if (event.phase === 'dispatched' && latestDispatch < send) {
						latestDispatch = send;
						// 同源重定向会紧接着为跳转后的地址再发一次，跳转本身不算一次模型请求。
						const redirected = usageSend?.status !== undefined && redirectStatuses.has(usageSend.status);
						if (!redirected) {
							dispatchedMain = true;
							settleUsage();
							usageSend = { send, at: observedAt ?? now(), address, receipt: {} };
							mainDispatchedAt = usageSend.at;
							if (prefixHost) {
								const prepared = pendingPrefix ?? wireFallbackPrefix;
								if (prepared) {
									// 断点与传输方式以最终实际发送体为准；线程增量只映射真实发送的断点。
									const wire = wireBreakpointEvidence(outgoing.body, model.api, prepared, wireFallbackBody);
									pendingPrefixRecords.set(send, {
										send,
										at: observedAt ?? now(),
										requestId: capture?.requestId ?? `req:${send}`,
										attempt: capture?.attempt ?? 0,
										prepared, wire,
										previousBaseline: prefixHost.previousBaseline,
										previousWarming: prefixHost.previousWarming,
										previousAt: prefixHost.lastDispatchAt ?? prefixHost.previousBaseline?.at,
										warmingEnabled: serviceOptions.promptCache?.()?.warming === true,
										retention: promptCacheAtStart?.retention ?? 'short',
										consumedWarming: pendingWarmingSnapshot,
										completed: false,
										context: currentContext,
										continuationDisabled: currentContinuationDisabled,
										requestKey: currentRequestKey,
									});
									latestPendingPrefixSend = send;
								}
							}
						} else if (usageSend) {
							usageSend.send = send;
							usageSend.address = address;
							usageSend.status = undefined;
						}
						try {
							await request.onDispatch?.(address, send);
							if (auditFailure) throw auditFailure.error;
							if (latestDispatch !== send) return;
							reportedUsage.reset(promptEstimate);
							if (promptEstimate !== undefined || audit) await publishCurrentUsage();
						} finally {
							if (closed && usageSend?.send === send) settleUsage();
						}
					}
					if (auditFailure) throw auditFailure.error;
				} catch (error) { recordingFailed(error); }
			};
		};
		const buildContinuationProof = (body: unknown): MemoryV2ContinuationProof | undefined => {
			if (!request.memoryV2Wire || !request.sessionId) return undefined;
			const wireSnapshot = inspectMemoryV2WireBody(body, model.api);
			if (!wireSnapshot || !wireSnapshot.continuationDeclared || !wireSnapshot.continuationId) return undefined;
			const history = verifiedContinuations.get(continuationStoreKey(request.sessionId, model.api, wireSnapshot.continuationId));
			if (!history) return undefined;
			if (history.sessionId !== request.sessionId || history.api.toLowerCase() !== model.api.toLowerCase()
				|| history.routeKey !== routeKey || history.expectedBaseHref !== expectedBase?.href) {
				return undefined;
			}
			const liveAuth = readCurrentAuthDigest();
			if (!liveAuth.ok || history.authDigest !== liveAuth.digest) return undefined;
			if (!pendingLogicalSnapshot || pendingLogicalSnapshot.continuationDeclared || !pendingLogicalBlocks) return undefined;
			if (pendingLogicalSnapshot.systemHash !== history.systemHash
				|| pendingLogicalSnapshot.toolsHash !== history.toolsHash) return undefined;
			const prevLen = history.logicalItemHashes.length;
			const curLen = pendingLogicalSnapshot.itemHashes.length;
			const suffixLen = wireSnapshot.itemHashes.length;
			const cut = curLen - suffixLen;
			// 续接必须严格接在已确认历史输入 + 至少一条服务端输出之后，且前缀与后缀均逐项对齐。
			if (suffixLen <= 0 || cut <= prevLen || curLen <= prevLen) return undefined;
			for (let index = 0; index < prevLen; index++) {
				if (pendingLogicalSnapshot.itemHashes[index] !== history.logicalItemHashes[index]) return undefined;
			}
			if (model.api.toLowerCase() === 'anthropic-messages' && cut !== prevLen + 1) return undefined;
			for (let index = prevLen; index < cut; index++) {
				const replyEntry = pendingLogicalSnapshot.entries[index];
				if (!replyEntry || !isMemoryV2ServerReplyEntry(replyEntry, model.api)) return undefined;
			}
			for (let index = 0; index < suffixLen; index++) {
				if (wireSnapshot.itemHashes[index] !== pendingLogicalSnapshot.itemHashes[cut + index]) return undefined;
			}
			// 若历史已确认前缀中曾包含常驻/动态记忆，当前授权发生变化或已被移除时绝不允许复用远端前缀。
			const expected = request.memoryV2Wire;
			if (history.verifiedResidentPrompt !== undefined && history.verifiedResidentPrompt !== expected.residentPrompt) {
				return undefined;
			}
			if (history.verifiedRecallPrompt !== undefined && history.verifiedRecallPrompt !== expected.recallPrompt) {
				return undefined;
			}
			const residentInPrefix = expected.residentPrompt !== undefined
				&& pendingLogicalBlocks.residentEntryIndex !== undefined
				&& pendingLogicalBlocks.residentEntryIndex < prevLen
				&& history.residentEntryIndex === pendingLogicalBlocks.residentEntryIndex
				&& history.verifiedResidentPrompt === expected.residentPrompt;
			const taskInPrefix = expected.taskPrompt !== undefined
				&& pendingLogicalBlocks.taskEntryIndex !== undefined
				&& pendingLogicalBlocks.taskEntryIndex < prevLen
				&& history.taskEntryIndex === pendingLogicalBlocks.taskEntryIndex
				&& history.verifiedTaskPrompt === expected.taskPrompt;
			const recallInPrefix = expected.recallPrompt !== undefined
				&& pendingLogicalBlocks.recallEntryIndex !== undefined
				&& pendingLogicalBlocks.recallEntryIndex < prevLen
				&& history.recallEntryIndex === pendingLogicalBlocks.recallEntryIndex
				&& history.verifiedRecallPrompt === expected.recallPrompt;
			return {
				continuationId: wireSnapshot.continuationId,
				...(history.verifiedResidentPrompt !== undefined && { verifiedResidentPrompt: history.verifiedResidentPrompt }),
				...(history.verifiedTaskPrompt !== undefined && { verifiedTaskPrompt: history.verifiedTaskPrompt }),
				...(history.verifiedRecallPrompt !== undefined && { verifiedRecallPrompt: history.verifiedRecallPrompt }),
				residentInPrefix,
				taskInPrefix,
				recallInPrefix,
			};
		};
		const verifyWireBody = (body: unknown): void => {
			if (!request.memoryV2Wire) {
				// 即使本轮关闭了记忆，也不能通过远端续接沿用曾包含记忆的历史服务端前缀。
				if (request.sessionId) {
					const wireSnap = inspectMemoryV2WireBody(body, model.api);
					if (wireSnap?.continuationDeclared && wireSnap.continuationId) {
						const history = verifiedContinuations.get(continuationStoreKey(request.sessionId, model.api, wireSnap.continuationId));
						if (history && (history.verifiedResidentPrompt !== undefined || history.verifiedRecallPrompt !== undefined)) {
							recordingFailed(new Error('记忆最终传输的远端续接前缀仍残留已停用或撤权的记忆。'));
						}
					}
				}
				return;
			}
			try {
				const proof = buildContinuationProof(body);
				verifyMemoryV2WirePayload(request.memoryV2Wire, body, model.api, proof);
				wireVerifiedForSend = true;
			} catch (error) {
				wireVerifiedForSend = false;
				recordingFailed(error);
			}
		};
		const checkWire = async (address: string, body: unknown) => {
			if (!request.authorizeWire) return;
			const bytes = typeof body === 'string' ? Buffer.byteLength(body, 'utf8')
				: body instanceof ArrayBuffer || ArrayBuffer.isView(body) ? body.byteLength : undefined;
			try {
				controller.signal.throwIfAborted();
				if (bytes === undefined) throw new Error('无法核对后台请求的最终发送体。');
				await request.authorizeWire(address, bytes);
			} catch (error) { recordingFailed(error); }
		};
		const observeWire: typeof recordWire = async (outgoing) => {
			verifyWireBody(outgoing.body);
			const observe = await recordWire(outgoing);
			await checkWire(outgoing.address, outgoing.body);
			return observe;
		};
		if (model.api === 'bedrock-converse-stream') confirmation.observeBedrock = observeWire;
		const confirmedFetch: typeof fetch = async (input, init) => {
			const url = new URL(input instanceof Request ? input.url : input);
			// Anthropic 的凭据交换也用同一个 fetch，聊天请求固定走 messages。
			if (model.api === 'anthropic-messages' && url.pathname.endsWith('/v1/oauth/token') && isSecureServiceUrl(url)) {
				return scopedFetch(input, init);
			}
			if (transport.fetch === nodeFetch) {
				return modelNodeFetch(input, { ...init, diagnosticOwner: request.diagnosticOwner }, confirmation, observeWire);
			}
			await confirmModelRequest(url, confirmation);
			const outgoing = await outgoingOf(input, init);
			// 最终传输前核对转换后的实际载荷；不一致即中止，不进入记录或网络。
			verifyWireBody(outgoing.body);
			const observe = await recordWire(capture || prefixHost
				? { address: url.toString(), ...outgoing }
				: { address: url.toString(), method: 'POST', headers: {} });
			if (controller.signal.aborted) await observe?.({ phase: 'cancelled' });
			controller.signal.throwIfAborted();
			await checkWire(url.toString(), outgoing.body);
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
			const reverseNonTransient = [...request.messages].reverse().findIndex(message => !message.transient);
			const transientCount = reverseNonTransient === -1 ? request.messages.length : reverseNonTransient;
			const transientStart = request.messages.length - transientCount;
			const transientIndices = transientCount > 0
				? Array.from({ length: transientCount }, (_, index) => transientStart + index) : [];
			const transientTail = transientIndices.length
				? request.messages.slice(transientStart).map((message) => promptText(message)) : undefined;
			pendingTransientTail = transientTail;
			const residentMemoryMessage = activeModel.api === 'anthropic-messages'
				? locateAnthropicResidentMessage(request, final) : undefined;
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
				...(transientIndices.length && { transientTailIndices: transientIndices }),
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
			// 仅在已验证的本机兼容接口使用确定性采样，不给其他服务商添加温度参数。
			temperature: request.temperature ?? (localOff ? 0 : undefined),
			reasoning,
			...(request.requireReasoningOff && !request.tools.length && model.api === 'openai-codex-responses' && { toolChoice: 'none' as const }),
			onPayload: async (payload, activeModel) => {
				const shaped = await shapePayload(payload, activeModel);
				const final = shaped ?? payload;
				if (onUsage || audit || recordUsage) promptEstimate = estimatePromptTokens(activeModel.api, final);
				if (prefixHost) {
					pendingPrefix = preparePrefixPayload(final, {
						api: activeModel.api, route: routeKey,
						...(pendingTransientTail?.length && { transientTail: pendingTransientTail }),
					});
					pendingLogicalBody = final;
				}
				if (request.sessionId || request.memoryV2Wire) {
					const snap = inspectMemoryV2WireBody(final, activeModel.api);
					if (snap && !snap.continuationDeclared) {
						pendingLogicalSnapshot = snap;
						if (request.memoryV2Wire) {
							try {
								pendingLogicalBlocks = verifyMemoryV2WirePayload(request.memoryV2Wire, final, activeModel.api);
							} catch {
								pendingLogicalBlocks = undefined;
							}
						} else {
							pendingLogicalBlocks = undefined;
						}
					} else {
						pendingLogicalSnapshot = undefined;
						pendingLogicalBlocks = undefined;
					}
				}
				return shaped;
			},
			onResponse: (response) => {
				// 已由实际发送的观察者记录的响应，不能被较晚到达的 SDK 通知覆盖。
				if (!closed && !capture?.response) noteResponse(capture, response.status, response.headers);
			},
			sessionId: request.sessionId,
			...(serviceOptions.promptCache?.()?.retention && { cacheRetention: serviceOptions.promptCache?.()?.retention }),
			maxRetries: request.maxRetries ?? 2,
			maxRetryDelayMs: 60_000,
			// shortcut: SDK total timeout is capped at 24.8 days; remove when SDK supports disabling it.
			timeoutMs: 2_147_483_647,
			transport: 'sse',
			onProviderStreamEvent: (event) => {
				if (event && typeof event === 'object') {
					const record = event as { type?: unknown; message?: { id?: unknown }; response?: { id?: unknown } };
					if (record.type === 'message_start' && typeof record.message?.id === 'string' && record.message.id) {
						latestStreamResponseId = record.message.id;
					} else if ((record.type === 'response.created' || record.type === 'response.completed')
						&& typeof record.response?.id === 'string' && record.response.id) {
						latestStreamResponseId = record.response.id;
					}
				}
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
			const shouldDisableContinuation = (context: Context): boolean => {
				if (model.api !== 'anthropic-messages' || !request.sessionId) return false;
				const retention = options.cacheRetention ?? serviceOptions.promptCache?.()?.retention ?? 'short';
				if (retention === 'none') return false;
				const mirror = threadMirrors.get(request.sessionId);
				if (!mirror) return false;
				const previousBaseline = prefixHost?.previousBaseline;
				if (!previousBaseline || previousBaseline.route !== routeKey || previousBaseline.api !== 'anthropic-messages') return false;
				const messageBreakpoints = (previousBaseline.cacheBreakpoints ?? [])
					.filter((item) => item.segment === 'messages' && item.fingerprint !== undefined);
				if (!messageBreakpoints.length) return false;
				const oldPosition = Math.max(...messageBreakpoints.map((item) => item.position));
				if (context.messages.length <= mirror.contextCount + 1) return false;
				if (hashPiContextMessages(context.messages.slice(0, mirror.contextCount)) !== mirror.contextHash) return false;
				if (!currentRequestKey || currentRequestKey !== mirror.requestKey) return false;
				const predicted = predictAnthropicMessages(context.messages, model);
				if (predicted.length <= mirror.messageCount + 1) return false;
				const prefixBlockTotal = predicted.slice(0, mirror.messageCount).reduce((sum, message) => sum + message.blocks.length, 0);
				if (prefixBlockTotal !== mirror.blockCounts.reduce((sum, count) => sum + count, 0)) return false;
				const reply = predicted[mirror.messageCount];
				if (!reply || reply.role !== 'assistant' || !reply.blocks.length) return false;
				let position = prefixBlockTotal + reply.blocks.length;
				let firstMarkable: number | undefined;
				outer: for (let index = mirror.messageCount + 1; index < predicted.length; index++) {
					for (const markable of predicted[index]!.blocks) {
						position++;
						if (markable) { firstMarkable = position; break outer; }
					}
				}
				if (firstMarkable === undefined) return false;
				if (firstMarkable - oldPosition <= ANTHROPIC_CACHE_LOOKBACK_POSITIONS - 1) return false;
				// 只有旧前缀本身足够大、重新上传成本高于收益时才本次改走全量。
				return mirror.totalBytes >= 512;
			};
			const start = (images?: Map<number, ImageContent[]>) => {
				controller.signal.throwIfAborted();
				const context = toContext(input, features.tools, images, model.api);
				request.onContextComposition?.(contextComposition(request, context, Boolean(video || pdf || file)));
				bindRequestConfirmation(confirmation);
				currentContext = context;
				currentContinuationDisabled = false;
				currentRequestKey = createHash('sha256').update(JSON.stringify([model.provider, model.baseUrl ?? '', model.id, context.systemPrompt ?? '',
					context.tools, options.reasoning ?? null, options.toolChoice ?? null, options.cacheRetention ?? null, schema ?? null])).digest('hex').slice(0, 32);
				const shouldDisableUnverifiedMemoryContinuation = (): boolean => {
					if (!request.sessionId) return false;
					const latest = latestContinuations.get(latestContinuationKey(request.sessionId, model.api));
					if (!request.memoryV2Wire) {
						// 本轮记忆已关闭或无权限时，不得沿用曾携带记忆的远端线程，改走完整请求。
						return Boolean(latest && (latest.verifiedResidentPrompt !== undefined || latest.verifiedRecallPrompt !== undefined));
					}
					// 无法核实既有远端续接前缀（例如常驻记忆变更/停用、路由或凭据变化）时主动退回经验证的完整请求。
					if (!latest) return model.api === 'anthropic-messages' && threadMirrors.has(request.sessionId);
					if (latest.routeKey !== routeKey || latest.expectedBaseHref !== expectedBase?.href) return true;
					const authState = getStartAuthDigest();
					if (!authState.ok || latest.authDigest !== authState.digest) return true;
					if (latest.verifiedResidentPrompt !== undefined && latest.verifiedResidentPrompt !== request.memoryV2Wire.residentPrompt) return true;
					if (latest.verifiedRecallPrompt !== undefined && latest.verifiedRecallPrompt !== request.memoryV2Wire.recallPrompt) return true;
					return false;
				};
				if (options.disableContinuation !== true && (shouldDisableContinuation(context) || shouldDisableUnverifiedMemoryContinuation())) {
					options.disableContinuation = true;
					currentContinuationDisabled = true;
				}
				const stream = models.streamSimple(model, context, options);
				if (prefixHost && warmingEnabledAtStart && warmingToken !== undefined) {
					const warmEligible = !file && !pdf && !video && !schema && !request.images;
					const recordWarmEvent = async (event: import('./cacheWarmer').SavedCacheWarmingEvent) => {
						prefixHost.onWarmingEvent?.(event);
						await prefixHost.recordWarming(event);
					};
					if (!warmEligible || authCheckUnavailable) {
						void stream.result().then((settled) => {
							if (!dispatchedMain || settled.stopReason === 'error' || settled.stopReason === 'aborted') {
								cacheWarmer.abandonRequest(warmingToken);
								return;
							}
							cacheWarmer.noteIneligible({
								sessionId: prefixHost.sessionId,
								providerId: request.providerId,
								modelId: model.id,
								recordEvent: recordWarmEvent,
							}, authCheckUnavailable ? 'permission-invalid' : 'ineligible', warmingToken);
						}, () => {
							cacheWarmer.abandonRequest(warmingToken);
						});
					} else {
						const warmMeta: CacheWarmingCaptureMeta = {
							sessionId: prefixHost.sessionId,
							providerId: request.providerId,
							modelId: model.id,
							isDispatched: () => dispatchedMain,
							dispatchedAt: () => mainDispatchedAt,
							recordEvent: recordWarmEvent,
							...(request.memoryV2Wire ? { memoryV2Wire: request.memoryV2Wire, memoryV2Protocol: model.api } : {}),
							revalidate: async (outgoingAddress?: string, search?: string): Promise<{ ok: true } | { ok: false; reason: CacheWarmingReason }> => {
								if (authCheckUnavailable) return { ok: false, reason: 'permission-invalid' };
								if (serviceOptions.promptCache?.()?.warming !== true) return { ok: false, reason: 'disabled' };
								const currentRetention = serviceOptions.promptCache?.()?.retention ?? 'short';
								if (currentRetention === 'none' || currentRetention !== initialRetention) {
									return { ok: false, reason: 'settings-changed' };
								}
								if (prefixHost.canWarm) {
									let canWarm = false;
									try { canWarm = prefixHost.canWarm(); } catch { return { ok: false, reason: 'permission-invalid' }; }
									if (!canWarm) return { ok: false, reason: 'session-switched' };
								}
								if (serviceOptions.isModelRouteUsable) {
									let usable = false;
									try { usable = serviceOptions.isModelRouteUsable(request.providerId, request.model); }
									catch { return { ok: false, reason: 'permission-invalid' }; }
									if (!usable) return { ok: false, reason: 'route-changed' };
								}
								try { checkModelType(); } catch { return { ok: false, reason: 'route-changed' }; }
								let currentRoute: ReturnType<typeof requestModel>;
								try { currentRoute = requestModel(request.providerId, request.model); }
								catch { return { ok: false, reason: 'route-changed' }; }
								if (!currentRoute.model || !currentRoute.provider) return { ok: false, reason: 'route-changed' };
								const currentRouteKey = prefixRouteKey({
									providerId: request.providerId,
									model: currentRoute.model.id,
									api: currentRoute.model.api,
									baseUrl: currentRoute.connection.baseUrl,
								});
								if (currentRouteKey !== routeKey) return { ok: false, reason: 'route-changed' };
								if (serviceOptions.routeAuthDigest) {
									let currentAuthDigest: string | undefined;
									try { currentAuthDigest = serviceOptions.routeAuthDigest(request.providerId, request.model); }
									catch { return { ok: false, reason: 'permission-invalid' }; }
									if (currentAuthDigest !== initialAuthDigest) return { ok: false, reason: 'permission-invalid' };
								}
								if (request.revalidateForWarming) {
									try {
										const allowed = await request.revalidateForWarming(outgoingAddress ?? connection.baseUrl, search);
										if (!allowed) return { ok: false, reason: 'permission-invalid' };
									} catch {
										return { ok: false, reason: 'permission-invalid' };
									}
								}
								return { ok: true };
							},
						};
						warmExpectedBases.set(warmMeta, expectedBase);
						const warmOptions: SimpleStreamOptions = {
							temperature: options.temperature,
							reasoning: options.reasoning,
							...(options.toolChoice !== undefined && { toolChoice: options.toolChoice }),
							sessionId: options.sessionId,
							...(options.cacheRetention !== undefined && { cacheRetention: options.cacheRetention }),
							onPayload: shapePayload,
							timeoutMs: 60_000,
							transport: 'sse',
						};
						cacheWarmer.note(model, context, warmOptions, stream.result(), warmMeta, warmingToken);
					}
				}
				return stream;
			};
			const onImage = capture && ((messageIndex: number, path: string, data: string) => {
				(capture.inputs ??= []).push({ kind: 'image', messageIndex, path, fingerprint: createHash('sha256').update(data, 'base64').digest('hex') });
			});
			const source = vision && request.images ? request.images.load(controller.signal, onImage).then(start) : start();
			return new PiModelStream(source, controller, cleanup, reportedUsage, confirmation, Boolean(schema), Boolean(pdf), publishUsage,
				outcome => { if (usageSend) usageSend.outcome = outcome; },
				outcome => finalizeLatestPrefix(outcome),
				request.containsLocalEvidence === true || request.containsMemoryEvidence === true);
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
		const localCompatible = (protocol === 'openai-completions' || protocol === 'openai-responses') && isLoopbackHost(url.hostname);
		const ollama = localCompatible && protocol === 'openai-completions' && (url.port === '11434' || /ollama/iu.test(serviceOptions.customProviders?.().find(p => p.id === providerId)?.label ?? ''));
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
			const details = new Map<string, ModelCatalogDetails>();
			for (const [id, existing] of catalog.details ?? []) {
				const entry = { ...extra?.get(id) };
				// 同一连接的原生目录与兼容目录若相互矛盾，不用其中一份证明另一份的档位。
				const disagreement = (existing.defaultEffort && entry.defaultEffort && existing.defaultEffort !== entry.defaultEffort)
					|| (existing.supportedEfforts && entry.supportedEfforts && THINKING_LEVEL_PRESETS.some(level =>
						level !== 'off' && existing.supportedEfforts!.includes(level) !== entry.supportedEfforts!.includes(level)));
				const efforts: ModelCatalogDetails = {
					supportedEfforts: entry.supportedEfforts ?? existing.supportedEfforts,
					defaultEffort: entry.defaultEffort ?? existing.defaultEffort,
					...(disagreement && { evidence: { ...existing.evidence, supportedEfforts: { source: 'provider', conflict: true } } }),
				};
				// Responses 仅补充后台可用的选项，不改变前台默认思考、上下文窗口或补全资格。
				if (protocol === 'openai-responses') {
					details.set(id, { ...existing, ...efforts, lmStudioReasoningOff: entry.lmStudioReasoningOff === true });
					continue;
				}
				if (existing.loadedContextWindow && !entry.loadedContextWindow) delete entry.contextWindow;
				// 每次刷新都更新实例确认结果，旧别名消失、重名或改为强制推理时不能沿用旧值。
				if (existing.thinkingOff === false || existing.reasoning === false) {
					delete entry.reasoning;
					delete entry.thinkingOff;
					delete entry.lmStudioReasoningOff;
				}
				details.set(id, {
					...existing, ...entry, ...efforts, lmStudioReasoningOff: entry.lmStudioReasoningOff === true,
				});
			}
			catalog = { ...catalog, details, models: catalog.models.filter((id) => !details.get(id)?.type || details.get(id)?.type === 'text') };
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
		listProviderModels: async (providerId, signal, refresh) => {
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
			const publicModels = readModelsDevCatalog(providerId, modelsDevResult.data, connection, checkedAt, Boolean(modelsDevResult.notice));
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
			if (refresh === 'manual' && official?.source === 'provider' && ownConnection(providerId, provider, undefined)
				&& !additionalProviderIds.has(providerId)) {
				const site = !modelsDevResult.notice && !planAddress && (builtinProviderIds.has(providerId) || extraProviderIds.has(providerId))
					? readEffortSite(providerId, modelsDevResult.data, baseUrl, protocol) : undefined;
				await fillDocumentEfforts(providerId, baseUrl, protocol, modelIds, details, publicCatalogCache, transport.fetch, signal, site);
				signal?.throwIfAborted();
			}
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
		runtimeInstanceId,
		cacheWarmingStatus: () => cacheWarmer.status(),
		subscribeCacheWarming: (listener) => cacheWarmer.subscribe(listener),
		cancelCacheWarming: (reason, sessionId) => cacheWarmer.cancel(reason, sessionId),
		resetPrefixSession: (sessionId) => {
			prefixTracker.reset(sessionId);
			threadMirrors.delete(sessionId);
			forgetVerifiedContinuations(sessionId);
			cacheWarmer.forgetSession(sessionId);
		},
		dispose: () => {
			cacheWarmer.dispose();
			prefixTracker.clear();
			verifiedContinuations.clear();
			latestContinuations.clear();
		},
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

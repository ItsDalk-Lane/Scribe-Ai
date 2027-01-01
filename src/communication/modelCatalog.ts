import { PI_AI_VERSION } from '@earendil-works/pi-ai';
import { embeddingName } from './embeddingProfiles';
import type { ModelCatalogDetails, ModelCatalogEvidence, ModelCatalogField, ModelCatalogModelType, ModelCatalogResult, ProviderModelInfo, Transport } from '../types';
import { openCodeCatalogProtocol } from './openCodeModels';
import { addProviderCapabilityEvidence, bundledEfforts, documentedEffort, effortRoute } from './providerCapabilityEvidence';
import { isVolcengineSubscriptionProvider } from './extraProviders';
import { officialEffortSite } from './effortDiscovery';

interface ModelsDevProviderMapping {
	readonly catalogId: string;
	readonly fallbackCatalogIds?: readonly string[];
	/** 同一产品线的官方等价接入地址（多域名/多路径），不跨区也不跨套餐。 */
	readonly equivalentAddresses?: readonly string[];
	/** 针对同产品动态子域名（如 Copilot 个人/企业版）的显式等价判断。 */
	readonly matchAddress?: (address: string, publicAddress: string) => boolean;
	/** 仅用同厂商条目补齐已发现模型的固有规格，不扩充本服务商的可用模型清单。 */
	readonly enrichmentOnly?: boolean;
}

const BAILIAN_TOKEN_PLAN_CN_ADDRESSES = [
	'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
	'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1',
] as const;

const MINIMAX_CN_ADDRESSES = [
	'https://api.minimaxi.com/anthropic',
	'https://api.minimax.cn/anthropic',
	'https://api.minimax.cn/anthropic/v1',
] as const;

const FIREWORKS_ADDRESSES = [
	'https://api.fireworks.ai/inference',
	'https://api.fireworks.ai/inference/v1',
] as const;

// 映射本插件服务商到 models.dev 条目；区分「同产品等价地址」与「仅补齐固有规格」。
const MODELS_DEV_PROVIDERS: ReadonlyMap<string, ModelsDevProviderMapping> = new Map<string, ModelsDevProviderMapping>([
	['bailian-payg', { catalogId: 'alibaba-cn' }],
	['bailian-token-plan', { catalogId: 'alibaba-token-plan-cn', equivalentAddresses: BAILIAN_TOKEN_PLAN_CN_ADDRESSES }],
	['bailian-coding-plan', { catalogId: 'alibaba-coding-plan-cn' }],
	['qwen-token-plan', { catalogId: 'alibaba-token-plan' }],
	['qwen-token-plan-cn', { catalogId: 'alibaba-token-plan-cn', equivalentAddresses: BAILIAN_TOKEN_PLAN_CN_ADDRESSES }],
	['qwen-token-plan-individual', { catalogId: 'alibaba-token-plan' }],
	['qwen-token-plan-individual-cn', { catalogId: 'alibaba-token-plan-cn', equivalentAddresses: BAILIAN_TOKEN_PLAN_CN_ADDRESSES }],
	['minimax-cn', { catalogId: 'minimax-cn', equivalentAddresses: MINIMAX_CN_ADDRESSES }],
	['github-copilot', {
		catalogId: 'github-copilot',
		matchAddress: (address, publicAddress) => publicAddress === 'https://api.githubcopilot.com'
			&& /^https:\/\/api(?:\.[a-z0-9-]+)?\.githubcopilot\.com$/iu.test(address),
	}],
	['kimi-coding', { catalogId: 'kimi-code-plan-cn' }],
	['ant-ling', { catalogId: 'bailing' }],
	['fireworks', { catalogId: 'fireworks-ai', equivalentAddresses: FIREWORKS_ADDRESSES }],
	['together', { catalogId: 'togetherai' }],
	['vercel-ai-gateway', { catalogId: 'vercel' }],
	['volcengine-doubao', { catalogId: 'volcengine' }],
	['zai', { catalogId: 'zai-coding-plan' }],
	['zai-coding-cn', { catalogId: 'zhipuai-coding-plan' }],
	// 以下按量/套餐服务商在 models.dev 无独立产品条目，仅复用同厂商主条目补齐模型固有规格，不扩充可用清单。
	['zai-payg', { catalogId: 'zai', fallbackCatalogIds: ['zai-coding-plan'], enrichmentOnly: true }],
	['zai-payg-cn', { catalogId: 'zhipuai', fallbackCatalogIds: ['zhipuai-coding-plan'], enrichmentOnly: true }],
	['minimax-m-plan', { catalogId: 'minimax', enrichmentOnly: true }],
	['minimax-m-plan-cn', { catalogId: 'minimax-cn', enrichmentOnly: true }],
	['volcengine-agent-plan', { catalogId: 'volcengine', enrichmentOnly: true }],
	['volcengine-coding-plan', { catalogId: 'volcengine', enrichmentOnly: true }],
	['openai-codex', { catalogId: 'openai', enrichmentOnly: true }],
]);

interface CatalogRow {
	pipeline_tag?: unknown;
	kind?: unknown;
	modelLifecycle?: { status?: unknown };
	lifecycle_status?: unknown;
	api?: unknown;
	baseUrl?: unknown;
	provider?: unknown;
	recommended_api?: unknown;
	id?: unknown;
	name?: unknown;
	slug?: unknown;
	model?: unknown;
	modelId?: unknown;
	model_id?: unknown;
	type?: unknown;
	model_type?: unknown;
	domain?: unknown;
	task?: string | { name?: unknown };
	request_formats?: unknown;
	enabled?: unknown;
	supportsServerless?: unknown;
	conversationConfig?: unknown;
	model_picker_enabled?: unknown;
	policy?: { state?: unknown };
	archived?: unknown;
	status?: unknown;
	supports_image_in?: unknown;
	supports_video_in?: unknown;
	supports_reasoning?: unknown;
	responseStreamingSupported?: unknown;
	inputModalities?: unknown;
	outputModalities?: unknown;
	max_context_length?: unknown;
	loaded_context_length?: unknown;
	max_model_len?: unknown;
	num_ctx?: unknown;
	n_ctx?: unknown;
	n_ctx_train?: unknown;
	meta?: { n_ctx_train?: unknown; context_length?: unknown };
	effort?: { supported_levels?: unknown; default_level?: unknown };
	supported_reasoning_levels?: unknown;
	supported_reasoning_efforts?: unknown;
	default_reasoning_level?: unknown;
	default_reasoning_effort?: unknown;
	features?: { tools?: { function_calling?: unknown }; structured_outputs?: { json_schema?: unknown } };
	token_limits?: { context_window?: unknown; max_output_token_length?: unknown };
	supportedGenerationMethods?: unknown;
	architecture?: { input_modalities?: unknown; output_modalities?: unknown };
	modalities?: { input?: unknown; output?: unknown; input_modalities?: unknown; output_modalities?: unknown };
	capabilities?: Record<string, unknown>;
	supported_parameters?: unknown;
	thinkingLevelMap?: unknown;
	input_modalities?: unknown;
	output_modalities?: unknown;
	thinking?: unknown;
	reasoning?: unknown;
	input?: unknown;
	tool_call?: unknown;
	structured_output?: unknown;
	context_length?: unknown;
	inputTokenLimit?: unknown;
	outputTokenLimit?: unknown;
	max_input_tokens?: unknown;
	max_tokens?: unknown;
	contextWindow?: unknown;
	context_window?: unknown;
	max_output_tokens?: unknown;
	max_completion_tokens?: unknown;
	max_output_token_length?: unknown;
	maxTokens?: unknown;
	top_provider?: { context_length?: unknown; max_completion_tokens?: unknown };
	limit?: { context?: unknown; output?: unknown };
	reasoning_options?: unknown;
}

interface CatalogPage {
	data?: CatalogRow[];
	models?: CatalogRow[] | Record<string, CatalogRow>;
	has_more?: boolean;
	last_id?: string;
	hasMore?: boolean;
	lastId?: string;
	nextPageToken?: string;
	next_page_token?: string;
	links?: { next?: string | null };
	total_count?: number;
	success?: boolean;
	result?: CatalogRow[];
	result_info?: { page?: number; per_page?: number; total_pages?: number; total_count?: number };
	modelSummaries?: CatalogRow[];
	publisherModels?: CatalogRow[];
	items?: CatalogRow[];
	output?: { models?: CatalogRow[]; page_no?: number; page_size?: number; total?: number };
}

function catalogId(row: CatalogRow | null | undefined): string {
	for (const field of [row?.id, row?.slug, row?.model, row?.modelId, row?.model_id, row?.name]) {
		if (typeof field === 'string' && field.trim()) return field.trim();
	}
	return '';
}

function positiveInteger(...values: unknown[]): number | undefined {
	return values.find((value): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0);
}

function catalogFlag(value: unknown): boolean | undefined {
	const flag = typeof value === 'object' && value !== null ? (value as { supported?: unknown }).supported : value;
	return typeof flag === 'boolean' ? flag : undefined;
}

function catalogStrings(value: unknown): string[] | undefined {
	if (!Array.isArray(value)) return undefined;
	return [...new Set(value.filter((item): item is string => typeof item === 'string' && /^[a-z][a-z0-9_-]*$/i.test(item)))];
}

function catalogModalities(value: unknown): string[] | undefined {
	if (!Array.isArray(value)) return undefined;
	return catalogStrings(value.map((item: unknown) => {
		if (typeof item !== 'string') return item;
		const modality = item.toLowerCase();
		if (modality === 'application/pdf') return 'pdf';
		return /^(?:image|audio|video|text)\//u.test(modality) ? modality.split('/')[0] : modality;
	}));
}

function modelModalities(row: CatalogRow) {
	return {
		input: catalogModalities(row.architecture?.input_modalities) ?? catalogModalities(row.modalities?.input)
			?? catalogModalities(row.modalities?.input_modalities) ?? catalogModalities(row.input_modalities)
			?? catalogModalities(row.inputModalities) ?? catalogModalities(row.input),
		output: catalogModalities(row.architecture?.output_modalities) ?? catalogModalities(row.modalities?.output)
			?? catalogModalities(row.modalities?.output_modalities) ?? catalogModalities(row.output_modalities) ?? catalogModalities(row.outputModalities),
	};
}

const CATALOG_MODEL_TYPES: Record<string, ModelCatalogModelType> = {
	text: 'text', chat: 'text', language: 'text', llm: 'text', vlm: 'text', code: 'text',
	'text-generation': 'text', 'text-completion': 'text',
	image: 'image', imagegeneration: 'image', 'image-generation': 'image', 'text-to-image': 'image', 'image-to-image': 'image',
	video: 'video', videogeneration: 'video', 'video-generation': 'video', 'text-to-video': 'video', 'image-to-video': 'video',
	audio: 'audio', speech: 'audio', realtime: 'audio',
	tts: 'speech-synthesis', 'text-to-speech': 'speech-synthesis', 'speech-synthesis': 'speech-synthesis',
	asr: 'speech-recognition', transcribe: 'speech-recognition', transcription: 'speech-recognition',
	'speech-to-text': 'speech-recognition', 'speech-recognition': 'speech-recognition',
	embedding: 'embedding', embeddings: 'embedding', 'text-embedding': 'embedding', 'text-embeddings': 'embedding',
	'feature-extraction': 'embedding', 'multimodal-embedding': 'embedding', 'embedding-model': 'embedding',
	rerank: 'rerank', reranker: 'rerank', reranking: 'rerank', 're-ranking': 'rerank',
	other: 'other', classification: 'other', classifier: 'other', decision: 'other', evaluation: 'other', extraction: 'other',
	moderation: 'other', '3d-generation': 'other', '3dgeneration': 'other',
};

// https://mimo.mi.com/docs/zh-CN/quick-start/summary/model
const MIMO_SPEECH_MODELS: ReadonlyMap<string, ModelCatalogModelType> = new Map([
	['mimo-v2.5-asr', 'speech-recognition'], ['mimo-v2.5-tts', 'speech-synthesis'],
	['mimo-v2.5-tts-voiceclone', 'speech-synthesis'], ['mimo-v2.5-tts-voicedesign', 'speech-synthesis'],
]);

// https://developers.cloudflare.com/workers-ai/models/
const CLOUDFLARE_TASK_TYPES: ReadonlyMap<string, ModelCatalogModelType> = new Map([
	['text generation', 'text'], ['image to text', 'text'], ['text embeddings', 'embedding'],
	['automatic speech recognition', 'speech-recognition'], ['text to speech', 'speech-synthesis'], ['text to image', 'image'],
	['text classification', 'other'], ['image classification', 'other'], ['object detection', 'other'],
	['voice activity detection', 'other'], ['summarization', 'other'], ['translation', 'other'],
]);

function cloudflareTask(row: CatalogRow): string {
	const name = typeof row.task === 'string' ? row.task : row.task?.name;
	return typeof name === 'string' ? name.trim().toLowerCase().replace(/[_-]+/gu, ' ') : '';
}

/** 类型来自服务商目录或已核对的官方模型资料。 */
function catalogModelType(row: CatalogRow, providerId = ''): ModelCatalogModelType | undefined {
	// The TypeSafe directory only lists models for its System One classification API.
	if (providerId === 'typesafe') return 'other';
	if (providerId === 'vercel-ai-gateway' && row.type === 'speech') return 'speech-synthesis';
	let type: ModelCatalogModelType | undefined;
	for (const raw of [row.type, row.model_type, row.domain, row.pipeline_tag, row.kind]) {
		if (typeof raw !== 'string') continue;
		const normalized = raw.trim().toLowerCase().replace(/[\s_]+/gu, '-').replace(/-+/gu, '-');
		if (!Object.prototype.hasOwnProperty.call(CATALOG_MODEL_TYPES, normalized)) continue;
		const candidate = CATALOG_MODEL_TYPES[normalized];
		if (!type || type === 'audio' && (candidate === 'speech-synthesis' || candidate === 'speech-recognition')) type = candidate;
	}
	if (!type && row.enabled !== false && row.archived !== true) {
		const methods = catalogStrings(row.supportedGenerationMethods);
		const task = cloudflareTask(row);
		const operations = catalogStrings(row.request_formats);
		if (operations?.some(op => op === 'embeddings' || op === 'embedding')
			|| methods?.some(method => method === 'embedContent' || method === 'batchEmbedContents')
			|| modelModalities(row).output?.includes('embedding') || row.capabilities?.embeddings === true
			|| /^(?:(?:text |multimodal )?embeddings?|feature extraction)$/u.test(task)) return 'embedding';
		// Many OpenAI-compatible /models endpoints supply only the ID. Keep explicit types authoritative.
		const name = catalogId(row).split('/').pop() ?? '';
		if (/(?:^|[-_.])rerank(?:er|ing)?(?:$|[-_.])/iu.test(name)) return 'rerank';
		if (/^text-embedding-async-/iu.test(name)) return 'other';
		if (embeddingName(name)) return 'embedding';
	}
	if ((!type || type === 'audio') && (providerId === 'xiaomi' || providerId.startsWith('xiaomi-token-plan-'))) {
		return MIMO_SPEECH_MODELS.get(catalogId(row)) ?? type;
	}
	if (providerId.startsWith('cloudflare-')) return type ?? CLOUDFLARE_TASK_TYPES.get(cloudflareTask(row));
	return type;
}

function isChatModel(row: CatalogRow, id: string, providerId: string, nonChat?: ReadonlySet<string>): boolean {
	const catalogType = catalogModelType(row, providerId);
	if (catalogType && catalogType !== 'text') return false;
	if (row.enabled === false) return false;
	if (row.archived === true || row.responseStreamingSupported === false) return false;
	if (catalogFlag(row.capabilities?.completion_chat ?? row.capabilities?.chat_completion) === false) return false;
	if (providerId === 'github-copilot' && (row.policy?.state === 'disabled' || (row.model_picker_enabled === false && row.policy?.state !== 'enabled'))) return false;
	if (providerId.startsWith('cloudflare-')) {
		const task = cloudflareTask(row);
		if (task && !['text generation', 'image to text'].includes(task)) return false;
		const formats = catalogStrings(row.request_formats);
		if (formats?.length && !formats.some((format) => ['chat-completions', 'responses', 'messages', 'generate-content'].includes(format))) return false;
	}
	if (providerId === 'fireworks' && row.supportsServerless !== undefined && (row.supportsServerless !== true || !row.conversationConfig)) return false;
	if (providerId === 'google' && Array.isArray(row.supportedGenerationMethods)
		&& !catalogStrings(row.supportedGenerationMethods)?.includes('generateContent')) return false;
	if ((providerId === 'google' || providerId === 'google-vertex')
		&& /^(?:imagen|veo|lyria|embedding)(?:-|$)|(?:-image|-tts|-native-audio|-embedding)(?:-|$)/i.test(id)) return false;
	if (providerId === 'openai' && /^(?:text-embedding-|tts-|whisper-|dall-e-|sora(?:-|$)|gpt-image-|omni-moderation-|text-moderation-)|(?:-realtime|-transcribe|-tts)(?:-|$)/i.test(id)) return false;
	if (providerId.startsWith('xiaomi') && /-(?:tts|asr)(?:-|$)/i.test(id)) return false;
	if (providerId === 'meta' && /^(?:muse-image-|muse-voice-transcribe-|sam-)/i.test(id)) return false;
	if (providerId === 'groq' && /^(?:whisper-|canopylabs\/orpheus-|playai-tts)/i.test(id)) return false;
	if (providerId === 'nvidia' && (/(?:^|[-/])embed(?:ding|qa)?(?:[-/]|$)/i.test(id)
		|| ['nvidia/nvclip', 'fastino/gliner2-pii', 'nvidia/ai-synthetic-video-detector'].includes(id))) return false;
	if (catalogType === 'text') return true;
	if (nonChat?.has(id)) return false;
	const { input, output } = modelModalities(row);
	return (!input?.length || input.includes('text')) && (!output?.length || output.includes('text'));
}

/** 只认明确说能关闭的写法；没有说明的目录不据此推断不能关闭。 */
function catalogThinkingOff(row: CatalogRow, efforts: readonly string[], map: { off?: unknown } | undefined): ModelCatalogDetails['thinkingOff'] {
	const offValue = efforts.includes('none') ? 'none' : undefined;
	if (map) return map.off === null ? undefined : typeof map.off === 'string' ? map.off : offValue ?? true;
	// Pi 的完整模型定义不写映射表时，按它的约定各档（含关闭）都可用。
	if (row.reasoning === true && typeof row.api === 'string' && typeof row.baseUrl === 'string' && typeof row.provider === 'string') return offValue ?? true;
	const reported = row.reasoning as { mandatory?: unknown } | null;
	const toggle = Array.isArray(row.reasoning_options)
		&& row.reasoning_options.some((option) => (option as { type?: unknown } | null)?.type === 'toggle');
	// 服务商官方目录明确标成必须推理时以它为准，其余来源只说能不说不能。
	if (reported?.mandatory === true) return false;
	return offValue ?? (toggle || reported?.mandatory === false ? true : undefined);
}

/** 可选项没有顺序语义。显式的默认关闭、空列表和互相矛盾的声明都不能被其他目录补成高档。 */
function catalogEfforts(row: CatalogRow): Pick<ModelCatalogDetails, 'supportedEfforts' | 'defaultEffort'> {
	const reasoning = row.reasoning as { supported_efforts?: unknown; default_effort?: unknown; default_enabled?: unknown } | null;
	const choices = [reasoning?.supported_efforts, row.supported_reasoning_levels, row.supported_reasoning_efforts]
		.filter(Array.isArray).map(items => catalogStrings(items.map((item: unknown) =>
			typeof item === 'object' && item !== null && 'effort' in item ? item.effort : item)) ?? []);
	const supportedEfforts = choices.reduce<string[] | undefined>((a, b) => a?.filter(level => b.includes(level)) ?? b, undefined);
	const defaults = [reasoning?.default_effort, row.effort?.default_level, row.default_reasoning_level, row.default_reasoning_effort]
		.filter(value => value != null);
	const first = defaults[0];
	if (reasoning?.default_enabled === false) return { supportedEfforts, defaultEffort: 'off' };
	if (first !== undefined && (typeof first !== 'string' || !/^[a-z][a-z0-9_-]*$/iu.test(first) || defaults.some(v => v !== first))) {
		return { supportedEfforts: [] };
	}
	return { supportedEfforts, defaultEffort: typeof first === 'string' ? first : undefined };
}

/** 账户目录缺少档位时，从本服务的公开目录批量补缺。只查固定地址，绝不附带账户凭据或查询的型号。 */
export async function supplementAccountEfforts(account: ModelCatalogResult, fetch: Transport['fetch'],
	signal: AbortSignal): Promise<ModelCatalogResult> {
	const ids = new Set(account.models.filter(id => {
		const row = account.details?.get(id);
		return row?.reasoning !== false && (!row?.type || row.type === 'text')
			&& row?.supportedEfforts === undefined && row?.reportedThinkingLevels === undefined && row?.defaultEffort === undefined;
	}));
	if (!ids.size) return account;
	const base = 'https://openrouter.ai/api/v1';
	const timed = AbortSignal.any([signal, AbortSignal.timeout(3000)]);
	const page = await fetchCatalogJson(fetch, new URL(base + '/models'), { accept: 'application/json' }, timed)
		.catch(() => undefined) as CatalogPage | undefined;
	signal.throwIfAborted();
	if (!Array.isArray(page?.data)) return account;
	const details = new Map(account.details);
	const seen = new Set<string>();
	for (const row of page.data) {
		const id = row?.id;
		if (typeof id !== 'string' || !ids.has(id)) continue;
		if (seen.has(id)) {
			details.set(id, account.details?.get(id) ?? {});
			continue;
		}
		seen.add(id);
		if (row.enabled === false || row.archived === true || row.reasoning === false || !isChatModel(row, id, 'openrouter')) continue;
		const { supportedEfforts, defaultEffort } = catalogEfforts(row);
		if (!supportedEfforts?.length || !defaultEffort) continue;
		const proof = { source: 'provider' as const, effortRoute: effortRoute('openrouter', base, 'openai-completions', id) };
		const entry = details.get(id);
		details.set(id, { ...entry, supportedEfforts, defaultEffort,
			evidence: { ...entry?.evidence, supportedEfforts: proof, defaultEffort: proof } });
	}
	return { ...account, details };
}

function readCatalogDetails(row: CatalogRow, providerId: string): ModelCatalogDetails {
	const parameters = catalogStrings(row.supported_parameters);
	const caps = row.capabilities;
	const reportedLevels = Array.isArray(row.reasoning_options)
		? row.reasoning_options.flatMap((option: { type?: unknown; values?: unknown } | null) =>
			option?.type === 'effort' ? catalogStrings(option.values) ?? [] : [])
		: undefined;
	const anthropicEffort = caps?.effort;
	const effortLevels = anthropicEffort && typeof anthropicEffort === 'object'
		? Object.entries(anthropicEffort).filter(([key, value]) => key !== 'supported' && catalogFlag(value) === true).map(([key]) => key)
		: undefined;
	const { input: inputModalities, output: outputModalities } = modelModalities(row);
	const supportsImage = catalogFlag(caps?.image_input) ?? catalogFlag(caps?.vision) ?? catalogFlag(row.supports_image_in);
	const supportsVideo = catalogFlag(caps?.video_input) ?? catalogFlag(row.supports_video_in);
	const supportsPdf = catalogFlag(caps?.pdf_input);
	const structured = caps?.structured_outputs as { json_schema?: unknown } | undefined;
	const genericJson = catalogFlag(row.structured_output) ?? catalogFlag(caps?.structured_outputs) ?? catalogFlag(caps?.structured_output)
		?? (parameters?.includes('response_format') ? true : undefined);
	const reasoning = caps?.reasoning as { effort?: unknown } | undefined;
	const levels = reportedLevels?.length ? reportedLevels : effortLevels ?? catalogStrings(reasoning?.effort) ?? catalogStrings(row.effort?.supported_levels);
	const map = row.thinkingLevelMap && typeof row.thinkingLevelMap === 'object' && !Array.isArray(row.thinkingLevelMap)
		? row.thinkingLevelMap as { off?: unknown } : undefined;
	const { supportedEfforts, defaultEffort } = catalogEfforts(row);
	const offOptions = catalogStrings((row.reasoning as { supported_efforts?: unknown } | null)?.supported_efforts);
	const thinkingOff = catalogThinkingOff(row, [...levels ?? [], ...offOptions ?? []], map);
	const loadedContextWindow = positiveInteger(row.loaded_context_length);
	const fields: ModelCatalogDetails = {
		type: catalogModelType(row, providerId),
		contextWindow: positiveInteger(loadedContextWindow, row.top_provider?.context_length, row.context_length, row.inputTokenLimit, row.max_input_tokens,
			row.contextWindow, row.context_window, row.max_context_length, row.max_model_len, row.num_ctx, row.n_ctx, row.n_ctx_train,
			row.meta?.n_ctx_train, row.meta?.context_length, row.token_limits?.context_window, row.limit?.context),
		loadedContextWindow,
		maxTokens: positiveInteger(row.top_provider?.max_completion_tokens, row.outputTokenLimit, row.max_tokens,
			row.max_output_tokens, row.max_completion_tokens, row.max_output_token_length, row.maxTokens,
			row.token_limits?.max_output_token_length, row.limit?.output),
		reasoning: catalogFlag(row.reasoning) ?? catalogFlag(row.thinking) ?? catalogFlag(caps?.thinking) ?? catalogFlag(reasoning) ?? catalogFlag(row.supports_reasoning)
			?? (['reasoning', 'reasoning_effort', 'include_reasoning'].some((key) => parameters?.includes(key)) ? true : undefined),
		tools: catalogFlag(row.tool_call) ?? catalogFlag(caps?.tool_calling) ?? catalogFlag(caps?.tools)
			?? catalogFlag(caps?.function_calling) ?? catalogFlag(row.features?.tools?.function_calling) ?? (parameters?.includes('tools') ? true : undefined),
		structuredOutput: catalogFlag(structured?.json_schema) ?? catalogFlag(row.features?.structured_outputs?.json_schema)
			?? (providerId === 'cerebras' ? catalogFlag(caps?.structured_outputs) : undefined)
			?? (parameters?.includes('structured_outputs') ? true : genericJson === false ? false : undefined),
		jsonOutput: genericJson,
		inputModalities: inputModalities ?? (supportsImage !== undefined || supportsPdf !== undefined
			? ['text', ...(supportsImage ? ['image'] : []), ...(supportsPdf ? ['pdf'] : [])] : undefined),
		videoInput: supportsVideo,
		outputModalities,
		// 关闭值由 thinkingOff 带走：排在首位时在原位换成标准的「关」，保持默认档位不变。
		reportedThinkingLevels: levels?.map((level, index) => index === 0 && level === thinkingOff ? 'off' : level)
			.filter((level) => level !== thinkingOff),
		supportedEfforts,
		defaultEffort,
		thinkingOff,
	};
	// 缺失字段保留给其他来源补齐，明确的 false 则保留。
	return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
}

/** 目录确认可以关闭推理的值；来源冲突时视为没有说明。 */
export function thinkingOffOf(details?: ModelCatalogDetails): ModelCatalogDetails['thinkingOff'] {
	return details?.evidence?.thinkingOff?.conflict ? undefined : details?.thinkingOff;
}

function addCatalogRow(details: Map<string, ModelCatalogDetails>, id: string, row: CatalogRow, providerId = ''): void {
	const fields = readCatalogDetails(row, providerId);
	const protocol = providerId && openCodeCatalogProtocol(providerId, row.api, row.recommended_api, row.baseUrl);
	if (protocol) fields.connectionProtocol = protocol;
	details.set(id, { ...details.get(id), ...fields });
}

const evidenceRanks: Record<ModelCatalogEvidence['source'], number> = {
	bundled: 1, pi: 2, 'models.dev': 3, docs: 4, provider: 5,
};

const INTRINSIC_CATALOG_FIELDS: ReadonlySet<ModelCatalogField> = new Set([
	'type', 'contextWindow', 'loadedContextWindow', 'maxTokens', 'reasoning', 'tools', 'inputModalities', 'outputModalities',
]);

/** 仅保留模型固有规格（Layer A），剥离依赖特定协议或路由的契约字段（Layer B）。 */
export function stripProtocolCatalogDetails(details?: ModelCatalogDetails): ModelCatalogDetails | undefined {
	if (!details) return undefined;
	const kept: ModelCatalogDetails = {};
	const evidence: Partial<Record<ModelCatalogField, ModelCatalogEvidence>> = {};
	for (const field of catalogFields(details)) {
		if (!INTRINSIC_CATALOG_FIELDS.has(field)) continue;
		if (field === 'inputModalities') {
			// 视频输入依赖当前协议与编解码路由，不跨协议继承。
			const filtered = details.inputModalities?.filter((value) => value !== 'video');
			if (!filtered?.length) continue;
			kept.inputModalities = filtered;
		} else {
			Object.assign(kept, { [field]: details[field] });
		}
		if (details.evidence?.[field]) evidence[field] = details.evidence[field];
	}
	if (!catalogFields(kept).length) return undefined;
	if (Object.keys(evidence).length) kept.evidence = evidence;
	return kept;
}

export function stripProtocolCatalogMap(details?: ReadonlyMap<string, ModelCatalogDetails>): Map<string, ModelCatalogDetails> | undefined {
	if (!details) return undefined;
	const result = new Map<string, ModelCatalogDetails>();
	for (const [id, entry] of details) {
		const stripped = stripProtocolCatalogDetails(entry);
		if (stripped) result.set(id, stripped);
	}
	return result;
}

function catalogFields(details: ModelCatalogDetails): ModelCatalogField[] {
	return (Object.keys(details) as (keyof ModelCatalogDetails)[])
		.filter((field): field is ModelCatalogField => field !== 'evidence' && details[field] !== undefined);
}

export function sourceModelCatalogDetails(details: ReadonlyMap<string, ModelCatalogDetails> | undefined,
	source: ModelCatalogEvidence['source'], checkedAt?: string): Map<string, ModelCatalogDetails> {
	const evidence = { source, ...(checkedAt && { checkedAt }) };
	return new Map([...details ?? []].map(([id, row]) => [id, {
		...row, ...(catalogFields(row).length && {
			evidence: Object.fromEntries(catalogFields(row).map((field) => {
				const existing = row.evidence?.[field];
				const mark = existing?.effortRoute && checkedAt && !existing.checkedAt ? { ...existing, checkedAt } : existing;
				return [field, mark ?? evidence];
			})),
		}),
	}]));
}

function hasDifferentValue(a: unknown, b: unknown): boolean {
	return Array.isArray(a) && Array.isArray(b) ? a.length !== b.length || a.some((value) => !b.includes(value)) : a !== b;
}

export function mergeModelCatalogDetails(...sources: (ReadonlyMap<string, ModelCatalogDetails> | undefined)[]): Map<string, ModelCatalogDetails> {
	const merged = new Map<string, ModelCatalogDetails>();
	for (const source of sources) {
		for (const [id, details] of source ?? []) {
			const saved = merged.get(id);
			const previous = saved?.connectionProtocol && details.connectionProtocol && saved.connectionProtocol !== details.connectionProtocol
				? undefined : saved;
			const row = { ...previous };
			const evidence = { ...previous?.evidence };
			for (const field of catalogFields(details)) {
				const existing = evidence[field];
				const incoming = details.evidence?.[field];
				const previousRank = existing ? evidenceRanks[existing.source] : 0;
				const incomingRank = incoming ? evidenceRanks[incoming.source] : 0;
				const modalities = field === 'inputModalities' || field === 'outputModalities' ? details[field] : undefined;
				if (row[field] !== undefined && previousRank > incomingRank) {
					if ((field === 'inputModalities' || field === 'outputModalities') && modalities?.includes('pdf')
						&& row[field]?.includes('file') && !row[field]?.includes('pdf')) row[field] = [...row[field], 'pdf'];
					continue;
				}
				const disagreement = row[field] !== undefined && existing && incoming && previousRank === incomingRank
					&& existing.source !== incoming.source && hasDifferentValue(row[field], details[field]);
				if (disagreement && existing.source === 'provider') {
					evidence[field] = { ...existing };
					continue;
				}
				if (incoming) evidence[field] = incoming;
				// A generic file category doesn't discard a known subtype from the same connection.
				if ((field === 'inputModalities' || field === 'outputModalities') && modalities?.includes('file')
					&& row[field]?.includes('pdf')) row[field] = [...new Set([...modalities, 'pdf'])];
				else Object.assign(row, { [field]: details[field] });
			}
			if (Object.keys(evidence).length) row.evidence = evidence;
			merged.set(id, row);
		}
	}
	return merged;
}

const documentedStructuredOutput = new Map<string, readonly string[]>([
	// https://developers.openai.com/api/docs/guides/structured-outputs
	['openai', ['gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-5.4', 'gpt-4o', 'gpt-4o-mini',
		'gpt-4o-mini-2024-07-18', 'gpt-4o-2024-08-06', 'gpt-4o-2024-11-20', 'gpt-4.1', 'gpt-4.1-mini', 'gpt-4.1-nano',
		'gpt-5', 'gpt-5-mini', 'gpt-5-nano', 'gpt-5.1', 'gpt-5.2', 'gpt-5.4-mini', 'gpt-5.4-nano', 'o3']],
	// https://platform.claude.com/docs/en/build-with-claude/structured-outputs
	['anthropic', ['claude-opus-5-5', 'claude-opus-4-6', 'claude-sonnet-4-6', 'claude-fable-5-2', 'claude-sonnet-5-5', 'claude-haiku-5-5']],
	// https://aistudio.google.com/docs/structured-output
	['google', ['gemini-4-carbon', 'gemini-4-argon', 'gemini-4-hydrogen', 'gemini-4-neon', 'gemini-3.8-flash',
		'gemini-3.6-flash', 'gemini-3.5-flash-lite', 'gemini-3.1-pro-preview', 'gemini-3-flash-preview',
		'gemini-2.5-pro', 'gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-2.0-flash']],
	// https://docs.x.ai/developers/model-capabilities/text/structured-outputs
	['xai', ['grok-4.7']],
	// https://console.volcengine.com/ark/region:cn-beijing/docs/structured-output-beta
	['volcengine-doubao', ['doubao-seed-2-1-pro-260915']],
	// https://docs.modelstudio.console.alibabacloud.com/en/model-studio/qwen-structured-output
	['bailian-payg', ['qwen4-max', 'qwen3.7-plus', 'qwen3.7-flash', 'qwen3.7-max', 'qwen3.8-max', 'qwen3.8-flash',
		'deepseek-v4.1-flash', 'deepseek-v4.1-flash-1017', 'deepseek-v4-pro']],
	// https://docs.together.ai/docs/serverless/models
	['together', ['deepseek-ai/DeepSeek-V4-Pro-0813', 'deepseek-ai/DeepSeek-V4.1-Flash', 'deepseek-ai/DeepSeek-V4.1-Flash-1017',
		'deepseek-ai/DeepSeek-V4.1-Flash-1017-fast', 'elorian-labs/glimpse-1.0', 'meta-models/Muse-Glimmer-30B',
		'meta-models/Muse-Spark-Open-816B-A42B', 'MiniMaxAI/MiniMax-M3.1-Flash', 'moonshotai/Kimi-K3', 'moonshotai/Kimi-K3.1-Pro',
		'nvidia/NVIDIA-Nemotron-3.5-Super-VL', 'Qwen/Qwen3.5-9B', 'Qwen/Qwen3.6-Plus', 'Qwen/Qwen3.7-Max', 'Qwen/Qwen3.7-Plus']],
]);

export function documentedModelDetails(providerId: string): ReadonlyMap<string, ModelCatalogDetails> {
	if (isVolcengineSubscriptionProvider(providerId)) {
		return sourceModelCatalogDetails(new Map([
			['doubao-embedding-vision', { type: 'embedding', contextWindow: 128_000, inputModalities: ['text', 'image', 'video'] }],
		]), 'docs', '2026-11-28');
	}
	const details = new Map<string, ModelCatalogDetails>();
	for (const id of documentedStructuredOutput.get(providerId) ?? []) details.set(id, { ...details.get(id), structuredOutput: true });
	addProviderCapabilityEvidence(providerId, details);
	if (providerId === 'zai-coding-cn') {
		// Live Coding Plan Chat Completions probes on 2026-11-24, including streaming schema output.
		details.set('glm-5.3-flash', { structuredOutput: true, videoInput: true });
	}
	if (providerId === 'kimi-coding') {
		// https://www.kimi.com/code/docs/en/kimi-code/models.html
		for (const id of ['k3.1-pro', 'k3.1-pro-highspeed', 'k3', 'k3-256k', 'kimi-for-coding', 'kimi-for-coding-highspeed']) {
			details.set(id, { ...details.get(id), inputModalities: id === 'k3-256k' ? ['text', 'image'] : ['text', 'image', 'video'] });
		}
	}
	if (providerId === 'bailian-payg') {
		// https://www.alibabacloud.com/help/en/model-studio/vision
		for (const id of ['qwen4-max', 'qwen3.6-flash']) {
			details.set(id, { ...details.get(id), inputModalities: ['text', 'image', 'video'] });
		}
	}
	return sourceModelCatalogDetails(details, 'docs', '2026-11-24');
}

export function documentedRouteDetails(providerId: string, model: string, api: string, baseUrl: string): ModelCatalogDetails | undefined {
	const url = URL.parse(baseUrl);
	if (url?.protocol !== 'https:') return undefined;
	// 当前官方路由明确要求推理时，不能借另一服务商的同名型号发送关闭值。
	const effort = documentedEffort(providerId, baseUrl, api, model);
	if (effort?.requiresReasoning) {
		return { thinkingOff: false, evidence: { thinkingOff: { source: 'docs', checkedAt: effort.checkedAt } } };
	}
	const path = url.pathname.replace(/\/$/u, '');
	if (providerId === 'azure' && /\.(?:openai\.azure\.com|services\.ai\.azure\.com)$/u.test(url.hostname)
		&& /^\/(?:openai(?:\/v1)?\/?)?$/u.test(url.pathname)
		&& (api === 'azure-openai-responses' || api === 'openai-completions')) {
		const details = documentedModelDetails(providerId).get(model);
		if (api === 'azure-openai-responses') return details;
		if (details?.structuredOutput && path === '/openai/v1') return { structuredOutput: true, evidence: { structuredOutput: details.evidence?.structuredOutput } };
	}
	if (providerId === 'meta' && model === 'muse-spark-1.3' && api === 'openai-completions' && url.origin === 'https://api.meta.ai' && path === '/v1') {
		// https://dev.meta.ai/docs/structured-output (Chat Completions).
		return { structuredOutput: true, evidence: { structuredOutput: { source: 'docs', checkedAt: '2026-11-24' } } };
	}
	const schema = { structuredOutput: true, evidence: { structuredOutput: { source: 'docs' as const, checkedAt: '2026-11-24' } } };
	// https://huggingface.co/docs/inference-providers/guides/structured-output
	if (providerId === 'huggingface' && url.origin === 'https://router.huggingface.co' && api === 'openai-completions'
		&& path === '/cerebras/v1' && model === 'Qwen/Qwen3-32B') return schema;
	if (api !== 'openai-responses') return undefined;
	if (providerId === 'volcengine-doubao' && url.origin === 'https://ark.cn-beijing.volces.com' && path === '/api/v3') return documentedModelDetails(providerId).get(model);
	// https://huggingface.co/docs/inference-providers/main/guides/responses-api
	if (providerId === 'huggingface' && url.origin === 'https://router.huggingface.co' && path === '/v1'
		&& model === 'deepseek-ai/DeepSeek-V4.1-Flash') return schema;
	const moonshot = providerId === 'moonshotai' ? 'api.moonshot.ai' : providerId === 'moonshotai-cn' ? 'api.moonshot.cn' : '';
	// https://platform.kimi.com/docs/api/responses
	if (url.hostname === moonshot && path === '/v1' && ['kimi-k3.1-pro', 'kimi-k3'].includes(model)) return schema;
	return undefined;
}

export async function fetchCatalogJson(fetch: Transport['fetch'], url: URL, headers: HeadersInit, signal: AbortSignal): Promise<unknown> {
	const response = await fetch(url, { headers, signal });
	if (!response.ok) {
		await response.body?.cancel();
		throw new ModelCatalogHttpError(response.status);
	}
	return response.json();
}

/** Ollama aliases can hide the underlying encoder. Only query models the same local server listed. */
export async function fetchOllamaModels(fetch: Transport['fetch'], url: URL, headers: HeadersInit,
	signal: AbortSignal, compatible?: ModelCatalogResult): Promise<ModelCatalogResult> {
	const details = new Map(compatible?.details);
	if (!compatible) {
		const body = await fetchCatalogJson(fetch, new URL('/api/tags', url), headers, signal) as { models?: { name?: unknown }[] };
		if (!Array.isArray(body?.models)) throw new Error('Invalid Ollama model list.');
		for (const row of body.models) {
			const id = typeof row?.name === 'string' && row.name.trim();
			if (id) details.set(id, embeddingName(id) ? { type: 'embedding' } : {});
		}
	}
	const ids = [...details.keys()];
	const deadline = AbortSignal.any([signal, AbortSignal.timeout(4000)]);
	let next = 0;
	let partial = false;
	const requestHeaders = new Headers(headers);
	requestHeaders.set('content-type', 'application/json');
	const inspect = async () => {
		while (next < ids.length && !deadline.aborted) {
			const model = ids[next++]!;
			try {
				const response = await fetch(new URL('/api/show', url), { method: 'POST', redirect: 'error',
					headers: requestHeaders,
					body: JSON.stringify({ model }), signal: deadline });
				if (!response.ok) {
					await response.body?.cancel();
					partial = true;
					continue;
				}
				const { capabilities } = await response.json() as { capabilities?: unknown };
				if (!Array.isArray(capabilities)) continue;
				const type = capabilities.includes('embedding') ? 'embedding' : capabilities.includes('completion') ? 'text' : undefined;
				if (type) details.set(model, { ...details.get(model), type });
			} catch { partial = true; }
		}
	};
	await Promise.all(Array.from({ length: Math.min(4, ids.length) }, inspect));
	signal.throwIfAborted();
	// /api/embed is native. Chat needs Ollama's /v1 compatible address.
	const models = compatible ? ids.filter(id => details.get(id)?.type === 'text'
		|| !details.get(id)?.type && compatible.models.includes(id)) : [];
	return { ...compatible, source: 'provider', details, models,
		...(partial || next < ids.length ? { partial: true, embeddingNotice: 'partial' } : {}) };
}

/** LM Studio 的 OpenAI 兼容目录只列型号，原生目录公布可用推理档位以及实际加载的上下文长度。 */
export async function fetchLmStudioModelDetails(fetch: Transport['fetch'], url: URL, headers: HeadersInit,
	signal: AbortSignal): Promise<Map<string, ModelCatalogDetails>> {
	const raw = await fetchCatalogJson(fetch, new URL('/api/v1/models', url), headers, signal) as { models?: unknown } | null;
	const details = new Map<string, ModelCatalogDetails>();
	if (!Array.isArray(raw?.models)) return details;
	type LmStudioLoadedInstance = { id?: unknown; config?: { context_length?: unknown }; context_length?: unknown } | null;
	type LmStudioEntry = {
		key?: unknown;
		type?: unknown;
		loaded_context_length?: unknown;
		context_length?: unknown;
		max_context_length?: unknown;
		loaded_instances?: LmStudioLoadedInstance[];
		capabilities?: { reasoning?: { allowed_options?: unknown; default?: unknown } };
	} | null;
	// 兼容目录可能只给实例名。仅采纳唯一归属的精确别名，不覆盖原生型号或将它的其他规格复制到实例。
	const aliases = new Map<string, ModelCatalogDetails | undefined>();
	const keys = new Set<string>();
	for (const entry of raw.models as LmStudioEntry[]) {
		if (typeof entry?.key === 'string') keys.add(entry.key);
		const reasoning = entry?.type === 'llm' ? entry.capabilities?.reasoning : undefined;
		const levels = catalogStrings(reasoning?.allowed_options);
		// 是否允许关闭与能否在多个推理档位间选择是两件事。原生选项的顺序不代表默认值。
		const effort: ModelCatalogDetails | undefined = levels?.length ? {
			lmStudioReasoningOff: levels.includes('off'),
			supportedEfforts: levels,
			...(typeof reasoning?.default === 'string' && { defaultEffort: reasoning.default }),
		} : undefined;
		if (Array.isArray(entry?.loaded_instances)) {
			for (const instance of entry.loaded_instances) {
				const id = instance?.id;
				if (typeof id === 'string' && id) {
					aliases.set(id, typeof entry.key === 'string' && entry.key && !aliases.has(id) ? effort : undefined);
				}
			}
		}
		if (typeof entry?.key !== 'string' || typeof entry.type !== 'string') continue;
		if (entry.type === 'llm') {
			const loadedInstances = Array.isArray(entry.loaded_instances)
				? entry.loaded_instances
					.map((instance) => positiveInteger(instance?.config?.context_length, instance?.context_length))
					.filter((value): value is number => value !== undefined)
				: [];
			const loadedContextWindow = loadedInstances.length
				? Math.min(...loadedInstances)
				: positiveInteger(entry.loaded_context_length);
			const contextWindow = loadedContextWindow ?? positiveInteger(entry.context_length, entry.max_context_length);
			// 原生目录用 off，OpenAI 兼容请求对应 reasoning_effort: "none"。
			details.set(entry.key, {
				type: 'text',
				...(contextWindow && { contextWindow }),
				...(loadedContextWindow && { loadedContextWindow }),
				...(levels?.length && { reasoning: true, thinkingOff: levels.includes('off') ? 'none' : false }),
				...effort,
			});
		} else if (entry.type === 'embedding' || entry.type === 'decision') {
			details.set(entry.key, { type: entry.type === 'embedding' ? 'embedding' : 'other' });
		}
	}
	for (const [id, effort] of aliases) {
		if (effort && !keys.has(id)) details.set(id, effort);
	}
	return details;
}

export class ModelCatalogHttpError extends Error {
	constructor(readonly status: number) {
		super(`HTTP ${status}`);
	}
}

function catalogRows(page: CatalogPage | null, providerId = ''): CatalogRow[] {
	const keyedModels = page?.models && !Array.isArray(page.models) && typeof page.models === 'object'
		&& (providerId === 'openai-codex' || providerId === 'radius') ? Object.entries(page.models).map(([id, model]) => ({ ...model, id: catalogId(model) || id })) : undefined;
	const rows: unknown = Array.isArray(page) ? page : Array.isArray(page?.data) ? page.data
		: page?.output?.models ?? page?.result ?? page?.modelSummaries ?? page?.publisherModels ?? keyedModels ?? page?.models ?? page?.items;
	if (!Array.isArray(rows) || (rows.length && !rows.some(catalogId))) throw new Error('Invalid model catalog');
	return (rows as unknown[]).filter((row): row is CatalogRow => Boolean(row && typeof row === 'object'));
}

export async function fetchModelList(
	fetch: Transport['fetch'], url: URL, headers: HeadersInit, signal: AbortSignal, providerId = '', nonChat: ReadonlySet<string> = new Set(),
): Promise<ModelCatalogResult> {
	const requestHeaders = new Headers(headers);
	// 百炼等目录会拒绝缺少客户端标识的请求。
	if (!requestHeaders.has('user-agent')) requestHeaders.set('user-agent', 'Scribe-Ai');
	const details = new Map<string, ModelCatalogDetails>();
	const models = new Set<string>();
	const visited = new Set<string>();
	const unavailable = new Set<string>();
	let current = new URL(url);
	let returned = 0;

	for (let count = 0; count < 100; count += 1) {
		signal.throwIfAborted();
		if (visited.has(current.href)) throw new Error('Model catalog pagination repeated a page');
		visited.add(current.href);
		const page = await fetchCatalogJson(fetch, current, requestHeaders, signal) as CatalogPage | null;
		if (providerId === 'bailian-payg' && page?.success === false) throw new Error('Bailian rejected the model catalog request');
		const rows = catalogRows(page, providerId);
		returned += rows.length;
		for (const row of rows) {
			const id = catalogId(row).replace(/^(?:publishers\/google\/)?models\//u, '');
			if (!id) continue;
			const state = row.modelLifecycle?.status ?? row.lifecycle_status ?? row.status;
			if (row.enabled === false || row.archived === true || row.policy?.state === 'disabled'
				|| (typeof state === 'string' && /^(disabled|retired|inactive|offline|archived)$/iu.test(state))) {
				unavailable.add(id);
				details.delete(id);
				models.delete(id);
				continue;
			}
			if (unavailable.has(id)) continue;
			const capability = url.searchParams.get('capabilities');
			const vectorPage = providerId === 'bailian-payg' && (capability === 'TR' || capability === 'ME')
				|| providerId === 'amazon-bedrock' && url.searchParams.get('byOutputModality') === 'EMBEDDING'
				|| providerId === 'openrouter' && url.pathname === '/api/v1/embeddings/models';
			if ((vectorPage || providerId === 'baseten' && id === 'not-required' && url.hostname.endsWith('.api.baseten.co'))
				&& !catalogModelType(row, providerId)) row.type = 'embedding';
			const chat = isChatModel(row, id, providerId, nonChat);
			if (chat) models.add(id);
			if (chat || catalogModelType(row, providerId) !== undefined) addCatalogRow(details, id, row, providerId);
			if (chat && providerId === 'openrouter' && url.origin === 'https://openrouter.ai'
				&& (url.pathname === '/api/v1/models/user' || url.pathname === '/api/v1/models')) {
				confirmPublicEfforts(details.get(id), 'provider', effortRoute(providerId, 'https://openrouter.ai/api/v1', 'openai-completions', id));
			}
		}
		const nextLink = page?.links?.next;
		if (typeof nextLink === 'string' && nextLink) {
			const next = new URL(nextLink, current);
			if (next.origin !== url.origin || next.pathname !== url.pathname || next.username || next.password || next.hash) {
				throw new Error('Model catalog pagination changed the endpoint');
			}
			current = next;
			continue;
		}
		const token = page?.nextPageToken ?? page?.next_page_token;
		if (typeof token === 'string' && token) {
			current.searchParams.set(page?.nextPageToken ? 'pageToken' : 'page_token', token);
			continue;
		}
		const pageNumber = page?.result_info?.page;
		const perPage = page?.result_info?.per_page;
		const total = page?.result_info?.total_count;
		const pages = page?.result_info?.total_pages ?? (perPage && typeof total === 'number' ? Math.ceil(total / perPage) : undefined);
		if (typeof pageNumber === 'number' && typeof pages === 'number' && pageNumber < pages) {
			current.searchParams.set('page', String(pageNumber + 1));
			continue;
		}
		const workspace = page?.output;
		if (workspace && typeof workspace.page_no === 'number' && typeof workspace.page_size === 'number'
			&& typeof workspace.total === 'number' && workspace.page_no * workspace.page_size < workspace.total) {
			current.searchParams.set('page_no', String(workspace.page_no + 1));
			continue;
		}
		if (page?.has_more === true || page?.hasMore === true) {
			const cursor = page.last_id ?? page.lastId ?? catalogId(rows.at(-1));
			if (typeof cursor !== 'string' || !cursor) throw new Error('Model catalog pagination has no cursor');
			current.searchParams.set('after_id', cursor);
			continue;
		}
		const reportedTotal = workspace?.total ?? page?.total_count;
		if (typeof reportedTotal === 'number' && returned < reportedTotal) throw new Error('Model catalog returned an incomplete list');
		return { models: [...models], source: 'provider', details, ...(unavailable.size && { unavailable: [...unavailable] }) };
	}
	throw new Error('Model catalog has too many pages');
}

export async function fetchModelsDevCatalog(fetch: Transport['fetch'], signal: AbortSignal): Promise<unknown> {
	const data = await fetchCatalogJson(fetch, new URL('https://models.dev/api.json'), { accept: 'application/json' }, signal);
	if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid Models.dev catalog');
	return data;
}

type CatalogConnection = {
	baseUrl: string; protocol: string; models: readonly Pick<ProviderModelInfo, 'id' | 'api' | 'baseUrl'>[];
};

const publicCatalogProtocols: ReadonlyMap<string, string> = new Map([
	['@ai-sdk/openai-compatible', 'openai-completions'],
	['@openrouter/ai-sdk-provider', 'openai-completions'],
	['@ai-sdk/anthropic', 'anthropic-messages'],
	['@ai-sdk/google', 'google-generative-ai'],
]);

function normalizeCatalogAddress(address: string): string {
	return address.replace(/\/+$/u, '').replace(/\$\{/gu, '{');
}

/** 只对同一连接的具体字段背书。等价域名、跨协议和仅补充固有规格的条目不参与选档。 */
function confirmPublicEfforts(details: ModelCatalogDetails | undefined, source: 'provider' | 'pi' | 'models.dev',
	route: string, checkedAt?: string) {
	if (!details) return;
	for (const field of ['supportedEfforts', 'defaultEffort', 'reportedThinkingLevels'] as const) {
		if (details[field] === undefined) continue;
		(details.evidence ??= {})[field] = { source, effortRoute: route, ...(checkedAt && { checkedAt }) };
	}
}

type ModelsDevProviderEntry = { id?: string; doc?: string; api?: string; npm?: string; models?: Record<string, CatalogRow | null> };

function resolveModelsDevProvider(
	providerId: string,
	providers: Record<string, ModelsDevProviderEntry> | undefined,
): { mapping?: ModelsDevProviderMapping; entry?: ModelsDevProviderEntry } {
	const mapping = MODELS_DEV_PROVIDERS.get(providerId);
	if (!providers) return { mapping };
	if (!mapping) return { entry: providers[providerId] };
	const ids = [mapping.catalogId, ...(mapping.fallbackCatalogIds ?? [])];
	for (const id of ids) {
		if (providers[id]) return { mapping, entry: providers[id] };
	}
	return { mapping };
}

/** 只把新鲜目录当作官网线索。通用接入包必须有完全一致的 API 地址，专属包可由目录身份和官方域名共同核对。 */
export function readEffortSite(providerId: string, data: unknown, baseUrl: string, protocol: string) {
	const { mapping, entry } = resolveModelsDevProvider(providerId, data as Record<string, ModelsDevProviderEntry> | undefined);
	if (!entry || mapping?.enrichmentOnly || entry.id !== (mapping?.catalogId ?? providerId) || typeof entry.doc !== 'string') return;
	const declared = entry.npm && publicCatalogProtocols.get(entry.npm);
	if (declared && protocol !== declared) return;
	if (entry.api === undefined) {
		if (entry.npm !== '@ai-sdk/' + entry.id) return;
	} else if (typeof entry.api !== 'string' || normalizeCatalogAddress(entry.api) !== normalizeCatalogAddress(baseUrl)) return;
	return officialEffortSite(providerId, baseUrl, protocol, entry.doc);
}

function isEquivalentCatalogAddress(
	address: string,
	publicAddress: string | undefined,
	protocol: string,
	mapping?: ModelsDevProviderMapping,
): boolean {
	if (publicAddress === undefined) return true;
	const messagesVersion = protocol === 'anthropic-messages' && publicAddress === address + '/v1';
	if (address === publicAddress || messagesVersion) return true;
	if (mapping?.equivalentAddresses) {
		const normalized = mapping.equivalentAddresses.map(normalizeCatalogAddress);
		const matchesAddress = normalized.includes(address)
			|| (protocol === 'anthropic-messages' && normalized.includes(address + '/v1'));
		if (matchesAddress && normalized.includes(publicAddress)) return true;
	}
	return Boolean(mapping?.matchAddress?.(address, publicAddress));
}

export function readModelsDevCatalog(providerId: string, data: unknown, connection: CatalogConnection, checkedAt?: string, stale = false) {
	const providers = data as Record<string, ModelsDevProviderEntry> | undefined;
	const { mapping, entry: provider } = resolveModelsDevProvider(providerId, providers);
	const details = new Map<string, ModelCatalogDetails>();
	const models: string[] = [];
	const specializedModels: string[] = [];
	const routes = new Map(connection.models.map((model) => [model.id, model]));
	const publicProtocol = provider?.npm && publicCatalogProtocols.get(provider.npm);
	const publicAddress = typeof provider?.api === 'string' ? normalizeCatalogAddress(provider.api) : undefined;
	const enrichmentOnly = Boolean(mapping?.enrichmentOnly);
	for (const [id, row] of Object.entries(provider?.models ?? {})) {
		if (!row || typeof row !== 'object') continue;
		if (enrichmentOnly) {
			const intrinsic = stripProtocolCatalogDetails(readCatalogDetails(row, providerId));
			if (intrinsic) details.set(id, intrinsic);
			continue;
		}
		const route = routes.get(id);
		const baseUrl = route?.baseUrl || connection.baseUrl;
		if (!baseUrl) continue;
		const address = normalizeCatalogAddress(baseUrl);
		const protocol = route?.api ?? connection.protocol;
		const sharedRouterCatalog = providerId === 'openrouter' && provider?.api === 'https://openrouter.ai/api/v1'
			&& route?.api === 'anthropic-messages' && address === 'https://openrouter.ai/api';
		const exactAddress = isEquivalentCatalogAddress(address, publicAddress, protocol, mapping);
		if (!sharedRouterCatalog && publicAddress !== undefined && !exactAddress) continue;
		const protocolMatches = sharedRouterCatalog || !publicProtocol || !protocol || publicProtocol === protocol;
		if (!protocolMatches) {
			// 地址等价但切换了协议：不扩充 Discovery 清单，但保留模型固有规格（Layer A）。
			const intrinsic = stripProtocolCatalogDetails(readCatalogDetails(row, providerId));
			if (intrinsic) details.set(id, intrinsic);
			continue;
		}
		// Parallel protocols of a gateway can expose different features on the same host.
		if (!sharedRouterCatalog && typeof provider?.api === 'string' && !connection.protocol && route?.api !== 'openai-completions'
			&& !(providerId === 'openrouter' && !route)) continue;
		addCatalogRow(details, id, row, providerId);
		if (!stale && address === publicAddress && protocol && publicProtocol === protocol
			&& (!row.id || row.id === id) && row.status !== 'deprecated' && row.archived !== true && row.enabled !== false) {
			confirmPublicEfforts(details.get(id), 'models.dev', effortRoute(providerId, baseUrl, protocol, id), checkedAt);
		}
		if (exactAddress && publicProtocol === protocol && row.status !== 'deprecated' && row.archived !== true && row.enabled !== false) {
			const type = catalogModelType(row, providerId);
			if (type && type !== 'text') specializedModels.push(id);
			else if ((type === 'text' || modelModalities(row).output?.includes('text')) && isChatModel(row, id, providerId)) models.push(id);
		}
		if (providerId === 'fireworks' && route?.api === 'openai-completions' && row.structured_output === true) {
			// The documented Fireworks Chat capability uses a JSON Schema, on this route only.
			// https://docs.fireworks.ai/structured-responses/structured-response-formatting
			details.set(id, { ...details.get(id), structuredOutput: true });
		}
		if (sharedRouterCatalog || providerId === 'vercel-ai-gateway') {
			const input = details.get(id)?.inputModalities;
			// Chat and Messages share the model registry. The published video codec is Chat-only.
			details.set(id, { ...details.get(id), ...input && { inputModalities: input.filter((value) => value !== 'video') },
				structuredOutput: undefined });
		}
	}
	return { models, specializedModels, source: 'models.dev' as const, details: sourceModelCatalogDetails(details, 'models.dev', checkedAt) };
}

/** 从 models.dev 为指定模型清单补齐固有规格（Layer A）：用于自定义地址、中转与跨协议场景。 */
export function enrichModelsDevIntrinsicDetails(
	providerId: string,
	modelIds: readonly string[],
	data: unknown,
	checkedAt?: string,
): Map<string, ModelCatalogDetails> {
	const providers = data as Record<string, ModelsDevProviderEntry> | undefined;
	if (!providers || typeof providers !== 'object' || !modelIds.length) return new Map();
	const { entry: ownProvider } = resolveModelsDevProvider(providerId, providers);
	const exactIndex = new Map<string, CatalogRow[]>();
	const bareIndex = new Map<string, CatalogRow[]>();
	const addRow = (index: Map<string, CatalogRow[]>, key: string, row: CatalogRow) => {
		const normalized = key.toLowerCase();
		const list = index.get(normalized);
		if (list) list.push(row);
		else index.set(normalized, [row]);
	};
	for (const [catalogProviderId, entry] of Object.entries(providers)) {
		if (!entry?.models || typeof entry.models !== 'object') continue;
		for (const [id, row] of Object.entries(entry.models)) {
			if (!row || typeof row !== 'object') continue;
			addRow(exactIndex, id, row);
			if (!id.includes('/')) {
				addRow(bareIndex, id, row);
				addRow(exactIndex, `${catalogProviderId}/${id}`, row);
			} else {
				const tail = id.split('/').at(-1);
				if (tail) addRow(bareIndex, tail, row);
			}
		}
	}
	const details = new Map<string, ModelCatalogDetails>();
	for (const id of modelIds) {
		const ownRow = ownProvider?.models?.[id];
		if (ownRow && typeof ownRow === 'object') {
			const intrinsic = stripProtocolCatalogDetails(readCatalogDetails(ownRow, providerId));
			if (intrinsic) {
				details.set(id, intrinsic);
				continue;
			}
		}
		const normalized = id.toLowerCase();
		const tail = normalized.includes('/') ? normalized.split('/').at(-1) : undefined;
		const candidates = exactIndex.get(normalized) ?? (tail ? bareIndex.get(tail) : bareIndex.get(normalized));
		if (!candidates?.length) continue;
		// 多条上游记录存在时，取第一条带完整规格的记录，并对上下文字段/布尔能力只保留有明确值的字段。
		let chosen: ModelCatalogDetails | undefined;
		for (const row of candidates) {
			const parsed = stripProtocolCatalogDetails(readCatalogDetails(row, ''));
			if (!parsed) continue;
			if (!chosen) {
				chosen = { ...parsed };
			} else {
				for (const field of catalogFields(parsed)) {
					if (chosen[field] === undefined) Object.assign(chosen, { [field]: parsed[field] });
				}
			}
			if (chosen.contextWindow !== undefined && chosen.maxTokens !== undefined && chosen.inputModalities !== undefined) break;
		}
		if (chosen) details.set(id, chosen);
	}
	return sourceModelCatalogDetails(details, 'models.dev', checkedAt);
}

export async function fetchPiModelCatalog(providerId: string, fetch: Transport['fetch'], signal: AbortSignal,
	connection: CatalogConnection): Promise<ModelCatalogResult> {
	const url = new URL(`https://pi.dev/api/models/providers/${encodeURIComponent(providerId)}`);
	url.searchParams.set('pi-version', PI_AI_VERSION);
	return readPiModelCatalog(await fetchCatalogJson(fetch, url, { accept: 'application/json' }, signal), providerId, connection);
}

export function readPiModelCatalog(catalog: unknown, providerId = '', connection?: CatalogConnection): ModelCatalogResult {
	if (!catalog || typeof catalog !== 'object' || Array.isArray(catalog)) throw new Error('Invalid Pi model catalog');
	const entries = Object.values(catalog) as Array<CatalogRow | null>;
	const details = new Map<string, ModelCatalogDetails>();
	const models = new Set<string>();
	const routes = new Map(connection?.models.map((model) => [model.id, model]));
	for (const row of entries) {
		if (!row) continue;
		const type = catalogModelType(row);
		if (!type) continue;
		const id = catalogId(row);
		if (!id) continue;
		let routeKey: string | undefined;
		if (connection) {
			const route = routes.get(id);
			const protocol = route?.api || connection.protocol;
			const baseUrl = route?.baseUrl || connection.baseUrl;
			if (row.provider !== providerId || typeof row.baseUrl !== 'string') continue;
			const matches = Boolean(protocol && baseUrl && row.api === protocol
				&& normalizeCatalogAddress(row.baseUrl) === normalizeCatalogAddress(baseUrl));
			if (!matches && !openCodeCatalogProtocol(providerId, row.api, row.recommended_api, row.baseUrl)) continue;
			if (matches && row.id === id) routeKey = effortRoute(providerId, baseUrl, protocol, id);
		}
		if (type === 'text') models.add(id);
		addCatalogRow(details, id, row, providerId);
		const entry = details.get(id);
		if (entry) {
			if (routeKey && type === 'text') {
				const levels = bundledEfforts(row.thinkingLevelMap);
				if (levels.length && !entry.supportedEfforts) entry.supportedEfforts = levels;
				confirmPublicEfforts(entry, 'pi', routeKey);
			}
			// Pi's input modalities describe the model, not the video format accepted by Scribe's route.
			if (entry.inputModalities?.includes('video')) {
				const confirmed = entry.inputModalities.filter((value) => value !== 'video');
				if (confirmed.length) entry.inputModalities = confirmed;
				else delete entry.inputModalities;
			}
			delete entry.videoInput;
		}
	}
	if (entries.length && !details.size) throw new Error('Invalid Pi model catalog');
	return { models: [...models], source: 'pi', details };
}

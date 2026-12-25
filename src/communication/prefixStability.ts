// 前缀稳定性诊断：对最终发出的模型输入计算有界、版本化、不可逆的分段指纹，
// 支持跨进程重启定位第一处真实差异，不额外保存正文、请求体、密钥或附件，也不注入模型输入。
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { traceServiceAddress } from './serviceAddress';
import { extractAnthropicCacheBreakpoints, type SavedCacheBreakpoint } from './prefixCache';

export const PREFIX_FINGERPRINT_VERSION = 1 as const;
/** 本地诊断记录格式版本（与旧记录兼容，只增可选字段）。 */
export const PREFIX_RECORD_VERSION = 2 as const;
/** 单条基准最多保存的消息类别；与消息哈希分桶对齐。 */
export const MAX_PREFIX_TOOL_REFERENCES = 64;
export const MAX_PREFIX_CACHE_BREAKPOINTS = 8;
/** 单条基准最多保存的分段哈希数；超过后自动按固定桶宽聚合，确保落盘与内存有界。 */
export const MAX_PREFIX_MESSAGE_HASHES = 256;
const MAX_TRACKED_SESSIONS = 128;
const MAX_BASELINE_BYTES = 16 * 1024;
const MAX_PREFIX_DIAGNOSTIC_BYTES = 32 * 1024;
const HASH_PATTERN = /^[a-f0-9]{32,64}$/u;

export type PrefixBreakReason = 'system' | 'tools' | 'history' | 'shrink';
export type PrefixOptionCategory = 'toolChoice' | 'thinkingBudget' | 'reasoningEffort' | 'cacheSettings' | 'media' | 'outputFormat';
export const PREFIX_OPTION_CATEGORIES: readonly PrefixOptionCategory[] = ['toolChoice', 'thinkingBudget', 'reasoningEffort', 'cacheSettings', 'media', 'outputFormat'];
export interface PrefixOptionsDiff { changed: PrefixOptionCategory[] }
export type PrefixSegment = 'system' | 'tools' | 'messages';
export type PrefixDiffCategory =
	| 'rules' | 'skills' | 'memory' | 'attachments' | 'receipt' | 'summary' | 'transient-tail'
	| 'opening' | 'agents' | 'mcp' | 'reminder' | 'other' | 'mixed';
export const PREFIX_DIFF_CATEGORIES: readonly PrefixDiffCategory[] = [
	'rules', 'skills', 'memory', 'attachments', 'receipt', 'summary', 'transient-tail',
	'opening', 'agents', 'mcp', 'reminder', 'other', 'mixed',
];
export type PrefixTransport = 'full' | 'thread-create' | 'thread-continue';
export const PREFIX_TRANSPORTS: readonly PrefixTransport[] = ['full', 'thread-create', 'thread-continue'];
export type PrefixCacheRetention = 'short' | 'long' | 'none';
export const PREFIX_CACHE_RETENTIONS: readonly PrefixCacheRetention[] = ['short', 'long', 'none'];

export interface PrefixToolChanges {
	/** 顶层工具声明（原始归一化结果）是否变化。 */
	changed: boolean;
	residentChanged: boolean;
	deferredChanged: boolean;
	deferredAdded?: number;
	referencesChanged: boolean;
	breakpointsChanged: boolean;
}

export type PrefixMessageEvidenceKind = 'identical' | 'append' | 'break' | 'shrink';
export interface PrefixMessageEvidence {
	kind: PrefixMessageEvidenceKind;
	/** 首个消息差异位置或首个受改写/缩短影响的位置（0-based）。 */
	atMessage?: number;
	atMessageEnd?: number;
	previousCount: number;
	currentCount: number;
	added?: number;
	category?: PrefixDiffCategory;
}
/** 与首差异结论分开保存的有界证据：同路由系统是否变化，以及消息层首个差异；不存原文。 */
export interface PrefixDifferenceEvidence {
	systemChanged: boolean;
	messages: PrefixMessageEvidence;
}

export interface PrefixCacheDiagnostics {
	previous?: SavedCacheBreakpoint[];
	current: SavedCacheBreakpoint[];
	lookbackPositions: number;
}

export type PrefixVerdict =
	| { kind: 'first' }
	| { kind: 'no-baseline'; reason: 'legacy' | 'invalid' }
	| { kind: 'route-changed' }
	| { kind: 'identical' }
	| { kind: 'append'; added: number }
	| {
		kind: 'break';
		reason: PrefixBreakReason;
		segment: PrefixSegment;
		/** 首个发生差异的消息索引（0-based）。 */
		atMessage?: number;
		/** 消息数超过单条哈希上限而分桶时，差异桶的末位索引（0-based，含）。 */
		atMessageEnd?: number;
		previousCount?: number;
		currentCount?: number;
		/** 首个差异消息的内容类别（来自消息段落标签；旧基准未知时不填）。 */
		category?: PrefixDiffCategory;
	};

export type PrefixOutcome = 'confirmed' | 'empty' | 'failed' | 'cancelled' | 'unknown';
export type PrefixMessageReuse = 'reusable' | 'uncertain' | 'unknown';
export interface PrefixProviderCache {
	/** 服务商实报的缓存读取/写入量；未报告时保持缺省。 */
	read?: number;
	write?: number;
}

export interface SavedPrefixBaseline {
	version: typeof PREFIX_FINGERPRINT_VERSION;
	sessionId: string;
	/** 不可逆路由指纹（providerId / model / api / 规范化 baseUrl），不含凭据或查询参数。 */
	route: string;
	api: string;
	requestId: string;
	attempt: number;
	send: number;
	at: number;
	/** 进程启动标识，用于识别重启边界，不注入模型输入。 */
	bootId?: string;
	/** 该次基准发出时缓存保温开关是否开启（仅用于重启后区分未启用与保温中断）。 */
	warmingEnabled?: boolean;
	systemHash: string;
	toolsHash: string;
	messagesHash: string;
	messageCount: number;
	bucketSize: number;
	messageHashes: string[];
	/** 模型选项设置的分段不可逆指纹（工具选择、思考预算、推理强度、缓存设置、关键媒体），不含选项明文。 */
	optionsHash?: string;
	optionHashes?: Partial<Record<PrefixOptionCategory, string>>;
	/** 与消息哈希分桶对齐的消息类别（只存类别代码）。 */
	messageKinds?: string[];
	/** 仅单桶时与消息对齐的分段摘要（空串表示单段，问号表示段数过多不可判定；只存类别与 8 位哈希）。 */
	messageSegments?: string[];
	/** Anthropic 工具分段：常驻声明、延迟声明、实际引用位置与工具断点分别记录。 */
	residentToolsHash?: string;
	deferredToolsHash?: string;
	deferredToolCount?: number;
	toolCount?: number;
	toolReferenceHash?: string;
	toolReferences?: { message: number; block: number }[];
	toolBreakpointHash?: string;
	/** 本次请求实际使用（经传输层证据确认）的缓存断点与前缀指纹。 */
	cacheBreakpoints?: SavedCacheBreakpoint[];
	/** 最终传输方式：全量、服务端新建线程或线程增量续接。 */
	transport?: PrefixTransport;
	/** 该次成功响应的服务商实报缓存读写量（可选，旧记录缺省）。 */
	providerCache?: PrefixProviderCache;
}

export type PrefixWarmingSummaryState =
	| 'disabled'
	| 'disabled-before-restart'
	| 'stopped-on-unload'
	| 'stopped-on-restart'
	| 'warmed'
	| 'cancelled'
	| 'skipped'
	| 'failed'
	| 'not-scheduled';

export interface PrefixWarmingSummary {
	state: PrefixWarmingSummaryState;
	reason?: string;
	restarted?: true;
	at?: number;
	model?: string;
}

export interface SavedPrefixDiagnostic {
	version: typeof PREFIX_FINGERPRINT_VERSION;
	requestId: string;
	attempt: number;
	send: number;
	at: number;
	sessionId: string;
	api: string;
	verdict: PrefixVerdict;
	/** 仅在基准相对上次落盘发生变化时写入，避免重复存储。 */
	baseline?: SavedPrefixBaseline;
	/** 本次请求之前的保温事实状态，与前缀变化及服务商缓存实报严格区分。 */
	warming?: PrefixWarmingSummary;
	/** 模型选项差异独立于系统、工具和正文；只记类别，不落盘选项值。 */
	options?: PrefixOptionsDiff;
	/** 插件构建标识与记录格式版本（仅本机诊断，不进模型输入）。 */
	pluginBuild?: string;
	recordVersion?: number;
	/** 上一次同会话主请求的实际派发时刻与最近一次成功保温时刻。 */
	previousAt?: number;
	lastWarmedAt?: number;
	restarted?: boolean;
	cacheRetention?: PrefixCacheRetention;
	transport?: PrefixTransport;
	threadRebuilt?: boolean;
	wireMessageCount?: number;
	logicalMessageCount?: number;
	breakpoints?: PrefixCacheDiagnostics;
	tools?: PrefixToolChanges;
	/** 多项同时改变时仍保留系统与消息层证据；旧记录可缺省。 */
	differences?: PrefixDifferenceEvidence;
	/** 本地估算的相同内容前缀 Token（与服务商实报缓存读取严格分开）。 */
	estimatedStableTokens?: number;
	/** 按协议与选项变化保守估算的可复用 Token，避免把相同内容误当成一定可复用。 */
	reusableStableTokens?: number;
	/** 思考/工具选择/图片等选项变化下消息层是否仍可复用；旧记录或缺基线为未知。 */
	messageReuse?: PrefixMessageReuse;
	/** 本次派发结果：只有 confirmed 才推进可用的成功候选基准。 */
	outcome?: PrefixOutcome;
	/** 本次请求服务商确认（实报）的缓存读写量。 */
	providerCache?: PrefixProviderCache;
	/** 上一次有成功响应的可用候选的派发时刻。 */
	previousSuccessfulAt?: number;
	/** 稳定前缀截至位置：逻辑消息数（不含本轮临时尾部）与转换后的内容块数。 */
	stablePrefix?: { messages: number; blocks?: number };
}

export interface PrefixRouteInfo {
	providerId: string;
	model: string;
	api: string;
	baseUrl?: string;
}

export interface PreparedPrefixInput {
	api: string;
	route: string;
	systemHash: string;
	toolsHash: string;
	messagesHash: string;
	messageCount: number;
	/** 仅在本次请求内存中持有，用于与旧基准按桶对齐比对，绝不落盘。 */
	itemHashes: string[];
	optionsHash: string;
	optionHashes: Record<PrefixOptionCategory, string>;
	/** 以下字段只在内存中用于本次比对与估算，不写入诊断记录。 */
	itemKinds?: PrefixDiffCategory[];
	itemSegments?: string[];
	itemBytes?: number[];
	/** 每条归一化消息对应的转换后内容块数（仅内存，用于把线程增量断点映射回逻辑位置）。 */
	itemBlockCounts?: number[];
	/** 本轮末尾按 sending 层 transient 标志识别出的临时尾部消息数（仅内存）。 */
	transientTailCount?: number;
	/** 不含临时尾部的稳定前缀消息数与内容块数（仅内存）。 */
	stableMessageCount?: number;
	stableBlockCount?: number;
	systemBytes?: number;
	toolsBytes?: number;
	residentToolsBytes?: number;
	/** 归一化后的顶层工具数组（仅内存，用于确认延迟工具只做尾部追加）。 */
	toolsNormalized?: unknown[];
	toolReferenceNames?: string[];
	residentToolsHash?: string;
	deferredToolsHash?: string;
	deferredToolCount?: number;
	toolCount?: number;
	toolReferenceHash?: string;
	toolReferences?: { message: number; block: number }[];
	toolBreakpointHash?: string;
	cacheBreakpoints?: SavedCacheBreakpoint[];
}

export interface PrefixCompareOptions {
	hadInvalidBaseline?: boolean;
	hasPriorHistory?: boolean;
	compareRoute?: boolean;
}

type Fields = Record<string, unknown>;

function fields(value: unknown): Fields | undefined {
	return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Fields : undefined;
}

function digest(text: string): string {
	return createHash('sha256').update(text).digest('hex').slice(0, 32);
}

/** 容错序列化：避免循环引用、BigInt 或异常 getter 阻断聊天。 */
function safeSerialize(value: unknown, seen = new WeakSet<object>()): string {
	if (value === undefined) return 'undefined';
	if (value === null) return 'null';
	if (typeof value === 'boolean' || typeof value === 'number') return Number.isFinite(value) || typeof value === 'boolean' ? String(value) : 'null';
	if (typeof value === 'string') return JSON.stringify(value);
	if (typeof value === 'bigint') return JSON.stringify(value.toString());
	if (typeof value !== 'object') return 'null';
	if (seen.has(value)) return '"[circular]"';
	seen.add(value);
	try {
		if (Array.isArray(value)) {
			const parts: string[] = [];
			for (let i = 0; i < value.length; i++) parts.push(safeSerialize(value[i], seen));
			return `[${parts.join(',')}]`;
		}
		const entries: string[] = [];
		for (const key of Object.keys(value)) {
			let child: unknown;
			try { child = (value as Fields)[key]; } catch { child = '[unreadable]'; }
			if (child === undefined || typeof child === 'function' || typeof child === 'symbol') continue;
			entries.push(`${JSON.stringify(key)}:${safeSerialize(child, seen)}`);
		}
		return `{${entries.join(',')}}`;
	} finally {
		seen.delete(value);
	}
}

function hashValue(tag: string, value: unknown): string {
	return digest(`${tag}:${safeSerialize(value ?? null)}`);
}

/** 计算模型路由的不可逆指纹（仅包含服务商、模型、协议与去敏后的地址）。 */
export function prefixRouteKey({ providerId, model, api, baseUrl }: PrefixRouteInfo): string {
	const cleanBase = baseUrl ? traceServiceAddress(baseUrl).replace(/\/+$/u, '') : '';
	return hashValue('prefix-route-v1', [providerId, model, api, cleanBase]);
}

function isProtocolCacheControl(value: unknown): boolean {
	const item = fields(value);
	if (!item || typeof item.type !== 'string') return false;
	for (const key of Object.keys(item)) {
		if (key !== 'type' && key !== 'ttl' && key !== 'scope') return false;
	}
	return true;
}

/**
 * 仅剥离协议规定位置（消息 content 直接块顶层）上的滚动缓存断点标记，
 * 绝不递归进入 tool_use.input、tool_calls 或任意用户/工具嵌套业务字段。
 */
function stripProtocolContentCacheControl(record: Fields, api: string): Fields {
	if (!Array.isArray(record.content)) return record;
	const blocks: unknown[] = record.content;
	let changed = false;
	const nextContent = blocks.map((block): unknown => {
		const item = fields(block);
		if (!item || !('cache_control' in item) || !isProtocolCacheControl(item.cache_control)) return block;
		if (api === 'openai-completions') {
			if (item.type !== 'text') return block;
		} else if (typeof item.type !== 'string') {
			return block;
		}
		changed = true;
		const { cache_control: _ignored, ...rest } = item;
		return rest;
	});
	return changed ? { ...record, content: nextContent } : record;
}

function isPlainTextBlock(block: unknown): block is { type: 'text'; text: string } {
	const item = fields(block);
	if (!item || item.type !== 'text' || typeof item.text !== 'string') return false;
	const keys = Object.keys(item).filter((key) => item[key] !== undefined);
	return keys.length === 2;
}

/**
 * 归一化各协议因滚动缓存断点或运行期时间戳带来的非内容差异，
 * 避免相邻续聊把正常的断点前移误判为历史改写，同时保留嵌套业务数据变化。
 */
function normalizeMessageItem(item: unknown, api: string): unknown {
	const record = fields(item);
	if (!record) return item;
	if (api === 'pi-messages') {
		if (!('timestamp' in record)) return item;
		const { timestamp: _ignored, ...rest } = record;
		return rest;
	}
	if (api === 'bedrock-converse-stream') {
		if (!Array.isArray(record.content)) return item;
		const filtered = record.content.filter((block) => {
			const entry = fields(block);
			if (!entry || !('cachePoint' in entry)) return true;
			return Object.keys(entry).filter((key) => entry[key] !== undefined).length > 1;
		});
		return filtered.length === record.content.length ? item : { ...record, content: filtered };
	}
	if (api === 'anthropic-messages' || api === 'openai-completions' || api === 'auto') {
		const normalized = stripProtocolContentCacheControl(record, api);
		if (Array.isArray(normalized.content) && normalized.content.length === 1 && isPlainTextBlock(normalized.content[0])) {
			return { ...normalized, content: normalized.content[0].text };
		}
		return normalized;
	}
	return item;
}

function isLeadingSystemItem(item: unknown): boolean {
	const record = fields(item);
	if (!record) return false;
	const role = record.role;
	if (role !== 'system' && role !== 'developer') return false;
	// 中途增量工具声明（如 Kimi 的 role=system + tools）属于对话流，不并入静态系统块。
	if ('tools' in record && record.tools !== undefined) return false;
	return true;
}

function splitLeadingSystem(items: readonly unknown[]): { leading: unknown[]; rest: unknown[] } {
	let index = 0;
	while (index < items.length && isLeadingSystemItem(items[index])) index++;
	if (index === 0) return { leading: [], rest: [...items] };
	return { leading: items.slice(0, index), rest: items.slice(index) };
}

function combineSystem(explicit: unknown, leading: readonly unknown[]): unknown {
	if (!leading.length) return explicit ?? null;
	if (explicit === undefined || explicit === null) return leading;
	return { explicit, leading };
}

interface ExtractedSegments {
	api: string;
	system: unknown;
	tools: unknown;
	messages: unknown[];
}

function extractSegments(payload: unknown, api?: string): ExtractedSegments | undefined {
	let candidate = payload;
	if (typeof candidate === 'string') {
		try { candidate = JSON.parse(candidate) as unknown; } catch { return undefined; }
	} else if (Buffer.isBuffer(candidate)) {
		try { candidate = JSON.parse(candidate.toString('utf8')) as unknown; } catch { return undefined; }
	}
	const body = fields(candidate);
	if (!body) return undefined;
	// 服务端有状态续接只发送增量 input，不能按整段前缀口径比对，避免误报缩短/断裂。
	if (typeof body.previous_response_id === 'string' && body.previous_response_id.length > 0) return undefined;
	const resolvedApi = api || 'auto';

	switch (resolvedApi) {
		case 'openai-responses':
		case 'azure-openai-responses':
		case 'openai-codex-responses': {
			if (typeof body.input !== 'string' && !Array.isArray(body.input)) return undefined;
			const rawInput = typeof body.input === 'string' ? [body.input] : body.input;
			const { leading, rest } = splitLeadingSystem(rawInput);
			return {
				api: resolvedApi,
				system: combineSystem(body.instructions, leading),
				tools: body.tools ?? null,
				messages: rest,
			};
		}
		case 'anthropic-messages': {
			if (!Array.isArray(body.messages)) return undefined;
			return {
				api: resolvedApi,
				system: body.system ?? null,
				tools: body.tools ?? null,
				messages: body.messages,
			};
		}
		case 'openai-completions':
		case 'mistral-conversations': {
			if (!Array.isArray(body.messages)) return undefined;
			const { leading, rest } = splitLeadingSystem(body.messages);
			return {
				api: resolvedApi,
				system: combineSystem(body.system, leading),
				tools: body.tools ?? null,
				messages: rest,
			};
		}
		case 'google-generative-ai':
		case 'google-vertex': {
			if (!Array.isArray(body.contents)) return undefined;
			const config = fields(body.config);
			return {
				api: resolvedApi,
				system: config?.systemInstruction ?? body.systemInstruction ?? null,
				tools: config?.tools ?? body.tools ?? null,
				messages: body.contents,
			};
		}
		case 'bedrock-converse-stream': {
			if (!Array.isArray(body.messages)) return undefined;
			const toolConfig = fields(body.toolConfig);
			return {
				api: resolvedApi,
				system: body.system ?? null,
				tools: toolConfig?.tools ?? body.tools ?? null,
				messages: body.messages,
			};
		}
		case 'pi-messages': {
			const context = fields(body.context);
			if (!context || !Array.isArray(context.messages)) return undefined;
			return {
				api: resolvedApi,
				system: context.systemPrompt ?? null,
				tools: context.tools ?? null,
				messages: context.messages,
			};
		}
		default: {
			if (Array.isArray(body.messages)) {
				const { leading, rest } = body.system === undefined && body.instructions === undefined
					? splitLeadingSystem(body.messages)
					: { leading: [] as unknown[], rest: body.messages };
				return {
					api: resolvedApi,
					system: combineSystem(body.system ?? body.instructions, leading),
					tools: body.tools ?? null,
					messages: rest,
				};
			}
			if (Array.isArray(body.input) || typeof body.input === 'string') {
				const rawInput = typeof body.input === 'string' ? [body.input] : body.input;
				const { leading, rest } = splitLeadingSystem(rawInput);
				return {
					api: resolvedApi,
					system: combineSystem(body.instructions ?? body.system, leading),
					tools: body.tools ?? null,
					messages: rest,
				};
			}
			if (Array.isArray(body.contents)) {
				const config = fields(body.config);
				return {
					api: resolvedApi,
					system: config?.systemInstruction ?? body.systemInstruction ?? null,
					tools: config?.tools ?? body.tools ?? null,
					messages: body.contents,
				};
			}
			const context = fields(body.context);
			if (context && Array.isArray(context.messages)) {
				return {
					api: 'pi-messages',
					system: context.systemPrompt ?? null,
					tools: context.tools ?? null,
					messages: context.messages,
				};
			}
			return undefined;
		}
	}
}

function parsePayloadBody(value: unknown): Fields | undefined {
	let candidate = value;
	if (typeof candidate === 'string') {
		try { candidate = JSON.parse(candidate) as unknown; } catch { return undefined; }
	} else if (Buffer.isBuffer(candidate)) {
		try { candidate = JSON.parse(candidate.toString('utf8')) as unknown; } catch { return undefined; }
	}
	return fields(candidate);
}

/** 去掉静态段（系统、工具）顶层协议缓存标记，只改协议字段，不递归触碰 schema 业务属性。 */
function normalizeStaticSegment(value: unknown): unknown {
	if (!Array.isArray(value)) return value;
	let changed = false;
	const next = value.map((item): unknown => {
		const record = fields(item);
		if (!record || !('cache_control' in record) || !isProtocolCacheControl(record.cache_control)) return item;
		changed = true;
		const { cache_control: _ignored, ...rest } = record;
		return rest;
	});
	return changed ? next : value;
}

function collectCacheMarkers(segments: ExtractedSegments): string[] {
	const markers = new Set<string>();
	const visit = (value: unknown) => {
		if (!Array.isArray(value)) return;
		for (const block of value) {
			const item = fields(block);
			if (!item || !isProtocolCacheControl(item.cache_control)) continue;
			const control = fields(item.cache_control)!;
			markers.add(JSON.stringify([typeof control.type === 'string' ? control.type : null, typeof control.ttl === 'string' ? control.ttl : null]));
		}
	};
	visit(segments.system);
	visit(segments.tools);
	for (const message of segments.messages) visit(fields(message)?.content);
	return [...markers].sort();
}

const optionKeys: Record<PrefixOptionCategory, readonly string[]> = {
	toolChoice: ['tool_choice', 'toolChoice', 'parallel_tool_calls'],
	thinkingBudget: ['thinking', 'thinkingConfig', 'thinking_budget', 'max_thinking_tokens'],
	reasoningEffort: ['reasoning', 'reasoning_effort', 'effort', 'output_config', 'reasoning_config'],
	cacheSettings: ['prompt_cache_retention', 'prompt_cache_options', 'cache_retention', 'cacheRetention', 'prompt_cache_key'],
	media: ['modalities', 'audio', 'video', 'media', 'image_config', 'image_detail'],
	outputFormat: [],
};

/** 只读协议规定的媒体字段：类型、MIME 与关键选项；绝不读取 data、文件名或工具参数正文。 */
function dataMime(value: unknown): string | undefined {
	if (typeof value !== 'string' || !value.startsWith('data:')) return undefined;
	const comma = value.indexOf(',');
	const header = value.slice(5, comma < 0 ? undefined : comma);
	const mime = header.split(';', 1)[0]!.trim().toLowerCase();
	return /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/u.test(mime) ? mime : undefined;
}

const responseMediaTypes = new Set(['input_image', 'input_file', 'input_audio', 'image', 'audio', 'video']);
const chatMediaTypes = new Set(['image_url', 'input_audio', 'audio', 'file', 'image', 'video']);

function mediaDescriptor(type: string, detail?: unknown, mime?: string): string {
	return [type, typeof detail === 'string' ? detail.slice(0, 32) : '', mime ?? ''].join('|');
}

function contentPartMedia(part: unknown, protocol: 'responses' | 'chat'): string | undefined {
	const item = fields(part);
	if (!item || typeof item.type !== 'string') return undefined;
	if (protocol === 'responses') {
		if (!responseMediaTypes.has(item.type)) return undefined;
		const detail = item.detail;
		const mime = item.type === 'input_image' ? dataMime(item.image_url) : item.type === 'input_file' ? dataMime(item.file_data) : undefined;
		return mediaDescriptor(item.type, detail, mime);
	}
	if (!chatMediaTypes.has(item.type)) return undefined;
	if (item.type === 'image_url') {
		const image = fields(item.image_url);
		return mediaDescriptor(item.type, image?.detail ?? item.detail, dataMime(image?.url));
	}
	if (item.type === 'input_audio') {
		const audio = fields(item.input_audio);
		return mediaDescriptor(item.type, audio?.format);
	}
	if (item.type === 'file') {
		const file = fields(item.file);
		return mediaDescriptor(item.type, file?.file_id ? 'id' : undefined, dataMime(file?.file_data));
	}
	return mediaDescriptor(item.type, item.detail, dataMime(item.url));
}

function messageMedia(api: string, messages: readonly unknown[]): string[] {
	const found: string[] = [];
	for (const raw of messages) {
		const message = fields(raw);
		if (!message) continue;
		if (api === 'anthropic-messages') {
			if (!Array.isArray(message.content)) continue;
			for (const rawBlock of message.content) {
				const block = fields(rawBlock);
				if (!block) continue;
				if (block.type === 'image' || block.type === 'document') {
					const source = fields(block.source);
					const mime = typeof source?.media_type === 'string' ? source.media_type.slice(0, 64) : undefined;
					found.push(mediaDescriptor(block.type, undefined, mime));
				} else if (block.type === 'tool_result' && Array.isArray(block.content)) {
					for (const rawInner of block.content) {
						const inner = fields(rawInner);
						if (!inner || (inner.type !== 'image' && inner.type !== 'document')) continue;
						const source = fields(inner.source);
						const mime = typeof source?.media_type === 'string' ? source.media_type.slice(0, 64) : undefined;
						found.push(mediaDescriptor('tool_result.' + inner.type, undefined, mime));
					}
				}
			}
			continue;
		}
		if (api === 'openai-responses' || api === 'azure-openai-responses' || api === 'openai-codex-responses') {
			if (typeof message.type === 'string' && responseMediaTypes.has(message.type)) {
				const descriptor = contentPartMedia(message, 'responses');
				if (descriptor) found.push(descriptor);
			}
			if (Array.isArray(message.content)) {
				for (const part of message.content) {
					const descriptor = contentPartMedia(part, 'responses');
					if (descriptor) found.push(descriptor);
				}
			}
			if ((message.type === 'function_call_output' || message.type === 'custom_tool_call_output') && Array.isArray(message.output)) {
				for (const part of message.output) {
					const descriptor = contentPartMedia(part, 'responses');
					if (descriptor) found.push('tool_output.' + descriptor);
				}
			}
			continue;
		}
		if (api === 'openai-completions' || api === 'mistral-conversations') {
			if (Array.isArray(message.content)) {
				for (const part of message.content) {
					const descriptor = contentPartMedia(part, 'chat');
					if (descriptor) found.push(descriptor);
				}
			}
			continue;
		}
		if (api === 'google-generative-ai' || api === 'google-vertex') {
			if (!Array.isArray(message.parts)) continue;
			for (const rawPart of message.parts) {
				const part = fields(rawPart);
				const inline = fields(part?.inlineData);
				const file = fields(part?.fileData);
				const mime = typeof inline?.mimeType === 'string' ? inline.mimeType
					: typeof file?.mimeType === 'string' ? file.mimeType : undefined;
				if (inline || file) found.push(mediaDescriptor(inline ? 'inlineData' : 'fileData', undefined, mime?.slice(0, 64)));
			}
			continue;
		}
		if (api === 'bedrock-converse-stream') {
			if (!Array.isArray(message.content)) continue;
			for (const rawBlock of message.content) {
				const block = fields(rawBlock);
				for (const type of ['image', 'document', 'video'] as const) {
					const media = fields(block?.[type]);
					if (!media) continue;
					const format = typeof media.format === 'string' ? media.format.slice(0, 32) : undefined;
					found.push(mediaDescriptor(type, format));
				}
			}
		}
	}
	return found;
}

/** 结构化输出格式按各协议位置提取：只参与哈希，不保存 schema 或选项原文。 */
function outputFormatOf(body: Fields): unknown {
	const fieldsOf = (value: unknown) => fields(value);
	const outputConfig = fieldsOf(body.output_config);
	const config = fieldsOf(body.config);
	const generation = fieldsOf(body.generationConfig);
	return {
		response_format: body.response_format ?? null,
		text: fieldsOf(body.text)?.format ?? null,
		output_config: outputConfig && 'format' in outputConfig ? outputConfig.format : null,
		google: [config?.responseMimeType ?? null, config?.responseJsonSchema ?? null],
		bedrock: fieldsOf(body.outputConfig)?.textFormat ?? null,
		generation: [generation?.responseMimeType ?? null, generation?.responseJsonSchema ?? null],
		responseSchema: body.responseSchema ?? null,
	};
}

function optionHashesOf(body: Fields, segments: ExtractedSegments): Record<PrefixOptionCategory, string> {
	const hashes = {} as Record<PrefixOptionCategory, string>;
	for (const category of PREFIX_OPTION_CATEGORIES) {
		const selected: Record<string, unknown> = {};
		for (const key of optionKeys[category]) {
			if (!(key in body) || body[key] === undefined) continue;
			const value = body[key];
			// Anthropic 的 output_config 同时承载推理强度与结构化输出格式，格式由独立类别记录。
			if (category === 'reasoningEffort' && key === 'output_config' && value && typeof value === 'object' && !Array.isArray(value)) {
				const { format: _format, ...rest } = value as Record<string, unknown>;
				if (Object.keys(rest).length) selected[key] = rest;
				continue;
			}
			selected[key] = value;
		}
		if (category === 'cacheSettings') selected.cacheControlMarkers = collectCacheMarkers(segments);
		if (category === 'media') selected.embedded = messageMedia(segments.api, segments.messages);
		if (category === 'outputFormat') selected.format = outputFormatOf(body);
		hashes[category] = hashValue(`option:${category}`, selected);
	}
	return hashes;
}

export function comparePrefixOptionCategories(previous: SavedPrefixBaseline | undefined, current: PreparedPrefixInput): PrefixOptionCategory[] {
	if (!previous?.optionHashes) return [];
	return PREFIX_OPTION_CATEGORIES.filter((category) => previous.optionHashes![category] !== undefined
		&& previous.optionHashes![category] !== current.optionHashes[category]);
}

export function hashMessageBucket(itemHashes: readonly string[], start: number, end: number): string {
	if (end - start === 1) return itemHashes[start]!;
	return digest(`b:${itemHashes.slice(start, end).join(':')}`);
}

const prefixDiffCategorySet = new Set<string>(PREFIX_DIFF_CATEGORIES);

const segmentTagSet = new Set([
	'project-rules', 'available-skills', 'available-subagents', 'mcp-context', 'memory-index',
	'session-snapshot', 'session-context', 'session-supplement', 'reference-material',
	'selected-material', 'quoted-conversation', 'system-reminder', 'user-request', 'goal-context',
	'approved-plan', 'skill-instructions', 'subagent-state', 'subagent-assignment', 'subagent-notice',
	'collaboration-update', 'resident_memory', 'recalled_memory',
]);

interface SegmentInfo { kind: PrefixDiffCategory; hash: string }

function textParts(value: unknown): string {
	if (typeof value === 'string') return value;
	if (!Array.isArray(value)) return '';
	const parts: string[] = [];
	for (const raw of value) {
		const item = fields(raw);
		if (!item) continue;
		if (typeof item.text === 'string') parts.push(item.text);
	}
	return parts.join('\n');
}

/** 按最终协议提取消息的可比较文本与“工具回执”身份；不落盘正文。 */
function messageTextFacts(message: Fields, api: string): { text: string; receipt: boolean } {
	const role = typeof message.role === 'string' ? message.role : '';
	const type = typeof message.type === 'string' ? message.type : '';
	const responses = api === 'openai-responses' || api === 'azure-openai-responses' || api === 'openai-codex-responses';
	if (responses) {
		if (role === 'tool' || type === 'function_call_output' || type === 'custom_tool_call_output'
			|| type === 'function_call' || type === 'custom_tool_call') return { text: '', receipt: true };
		const contentText = textParts(message.content);
		const outputText = textParts(message.output);
		return { text: contentText || outputText || (typeof message.text === 'string' ? message.text : ''), receipt: false };
	}
	if (api === 'google-generative-ai' || api === 'google-vertex') {
		const parts = Array.isArray(message.parts) ? message.parts : [];
		let text = '';
		let receipt = role === 'function' || role === 'tool';
		for (const raw of parts) {
			const part = fields(raw);
			if (!part) continue;
			if (part.functionResponse) receipt = true;
			if (typeof part.text === 'string') text += (text ? '\n' : '') + part.text;
		}
		return { text, receipt };
	}
	if (api === 'bedrock-converse-stream') {
		const content = Array.isArray(message.content) ? message.content : [];
		let text = '';
		let receipt = role === 'tool';
		for (const raw of content) {
			const block = fields(raw);
			if (!block) continue;
			if (block.toolResult) receipt = true;
			if (typeof block.text === 'string') text += (text ? '\n' : '') + block.text;
		}
		return { text, receipt };
	}
	if (api === 'pi-messages') {
		if (role === 'toolResult' || role === 'tool') return { text: '', receipt: true };
		if (typeof message.content === 'string') return { text: message.content, receipt: false };
		const blocksList = Array.isArray(message.content) ? message.content : [];
		let text = '';
		let receipt = false;
		for (const raw of blocksList) {
			const block = fields(raw);
			if (!block) continue;
			if (block.type === 'tool_result' || block.type === 'toolResult') receipt = true;
			if (typeof block.text === 'string') text += (text ? '\n' : '') + block.text;
		}
		return { text, receipt };
	}
	// Anthropic Messages、OpenAI Completions 与默认兼容形态。
	if (role === 'tool') return { text: '', receipt: true };
	if (typeof message.content === 'string') return { text: message.content, receipt: false };
	const content = Array.isArray(message.content) ? message.content : [];
	let text = '';
	let receipt = false;
	for (const raw of content) {
		const block = fields(raw);
		if (!block) continue;
		if (block.type === 'tool_result' || block.type === 'toolResult'
			|| block.type === 'function_call_output' || block.type === 'custom_tool_call_output') receipt = true;
		if (typeof block.text === 'string') text += (text ? '\n' : '') + block.text;
	}
	return { text, receipt };
}

function segmentHash(kind: PrefixDiffCategory, material: string): string {
	return digest(`seg:${kind}:${material}`).slice(0, 8);
}

function segmentKindForTag(tag: string, inner: string, transient: boolean): PrefixDiffCategory {
	switch (tag) {
		case 'project-rules': return 'rules';
		case 'available-skills': return 'skills';
		case 'available-subagents': return 'agents';
		case 'mcp-context': return 'mcp';
		case 'memory-index':
		case 'resident_memory': return 'memory';
		case 'recalled_memory': return transient ? 'transient-tail' : 'memory';
		case 'session-snapshot':
		case 'session-context':
		case 'session-supplement': return 'opening';
		case 'reference-material':
			return /(?:Earlier conversation summary \(reference only\)|Current task handoff summary \(reference only\)|Task handoff summary \(reference only\))/u.test(inner)
				? 'summary' : 'attachments';
		case 'selected-material':
		case 'quoted-conversation': return 'attachments';
		case 'system-reminder':
			if (/<memories\b/u.test(inner)) return 'memory';
			return transient ? 'transient-tail' : 'reminder';
		default: return 'other';
	}
}

function plainSegmentKind(transient: boolean): PrefixDiffCategory {
	return transient ? 'transient-tail' : 'other';
}

function parseSegments(text: string, transient: boolean): SegmentInfo[] {
	const segments: SegmentInfo[] = [];
	let cursor = 0;
	const pattern = /<([a-z][a-z0-9-]*)>([\s\S]*?)<\/\1>/gu;
	let match: RegExpExecArray | null;
	while ((match = pattern.exec(text))) {
		const tag = match[1]!;
		if (!segmentTagSet.has(tag)) continue;
		const before = text.slice(cursor, match.index).trim();
		if (before) {
			const kind = plainSegmentKind(transient);
			segments.push({ kind, hash: segmentHash(kind, before) });
		}
		const kind = segmentKindForTag(tag, match[2] ?? '', transient);
		segments.push({ kind, hash: segmentHash(kind, match[0]) });
		cursor = match.index + match[0].length;
	}
	const rest = text.slice(cursor).trim();
	if (rest) {
		const kind = plainSegmentKind(transient);
		segments.push({ kind, hash: segmentHash(kind, rest) });
	}
	if (!segments.length) {
		const kind = plainSegmentKind(transient);
		segments.push({ kind, hash: segmentHash(kind, text) });
	}
	return segments;
}

/** 生成消息类别与有界分段摘要（单段为空串；超过 8 段标记问号不可判定；只保存类别与 8 位哈希）。 */
function classifyMessageSegments(message: unknown, api: string, transient: boolean): { kind: PrefixDiffCategory; summary: string } {
	const record = fields(message);
	if (!record) return { kind: 'other', summary: '' };
	const facts = messageTextFacts(record, api);
	if (facts.receipt) {
		// 回执整体归为 receipt；具体内容变化由消息哈希检测，不保存原文或附件细节。
		const kind: PrefixDiffCategory = 'receipt';
		return { kind, summary: '' };
	}
	const text = facts.text;
	const segments = parseSegments(text, transient);
	const kinds = new Set(segments.map((segment) => segment.kind));
	const kind = kinds.size === 1 ? [...kinds][0]! : 'mixed';
	const summary = segments.length <= 1 ? '' : segments.length > 8 ? '?' : segments.map((segment) => `${segment.kind}:${segment.hash}`).join('|');
	return { kind, summary };
}

function messageKindAt(baseline: SavedPrefixBaseline, index: number): PrefixDiffCategory | undefined {
	const kinds = baseline.messageKinds;
	if (!kinds?.length) return undefined;
	const slot = baseline.bucketSize === 1 ? index : Math.floor(index / baseline.bucketSize);
	const value = kinds[slot];
	return typeof value === 'string' && prefixDiffCategorySet.has(value) ? value as PrefixDiffCategory : undefined;
}

function meaningfulCategory(kind: PrefixDiffCategory | undefined): PrefixDiffCategory | undefined {
	return kind && kind !== 'other' && kind !== 'mixed' ? kind : undefined;
}

function decodeSegments(summary: string | undefined, kind: PrefixDiffCategory | undefined): SegmentInfo[] | undefined {
	if (summary === undefined || summary === '?') return undefined;
	if (summary === '') return [{ kind: kind ?? 'other', hash: '' }];
	return summary.split('|').map((part) => {
		const [rawKind, hash] = part.split(':');
		return { kind: rawKind && prefixDiffCategorySet.has(rawKind) ? rawKind as PrefixDiffCategory : 'other', hash: hash ?? '' };
	});
}

/** 按真正变化的段落定位首个差异类别；旧基准没有分段摘要时保持未知，不按单标签猜错。 */
function firstDiffCategory(previous: SavedPrefixBaseline, current: PreparedPrefixInput, index: number): PrefixDiffCategory | undefined {
	if (previous.messageSegments === undefined || previous.bucketSize !== 1) return undefined;
	const previousSummary = previous.messageSegments[index];
	const currentSummary = current.itemSegments?.[index];
	if (previousSummary === undefined || currentSummary === undefined) return undefined;
	const previousKind = messageKindAt(previous, index);
	const currentKind = current.itemKinds?.[index];
	const previousSegments = decodeSegments(previousSummary, previousKind);
	const currentSegments = decodeSegments(currentSummary, currentKind);
	if (!previousSegments || !currentSegments) return 'mixed';
	if (previousSummary === '' && currentSummary === '') {
		if (previousKind === 'transient-tail' || currentKind === 'transient-tail') return 'transient-tail';
		return meaningfulCategory(currentKind) ?? meaningfulCategory(previousKind);
	}
	if (previousSummary === '' || currentSummary === '') {
		if (previousKind === 'transient-tail' || currentKind === 'transient-tail'
			|| previousSegments.some((segment) => segment.kind === 'transient-tail')
			|| currentSegments.some((segment) => segment.kind === 'transient-tail')) return 'transient-tail';
		const own = previousSummary === '' ? meaningfulCategory(previousKind) : meaningfulCategory(currentKind);
		return own ?? meaningfulCategory(previousSummary === '' ? currentKind : previousKind) ?? 'mixed';
	}
	let i = 0;
	while (i < previousSegments.length && i < currentSegments.length
		&& previousSegments[i]!.kind === currentSegments[i]!.kind && previousSegments[i]!.hash === currentSegments[i]!.hash) i++;
	if (i === previousSegments.length && i === currentSegments.length) return 'mixed';
	if (i >= previousSegments.length) return meaningfulCategory(currentSegments[i]?.kind) ?? 'mixed';
	if (i >= currentSegments.length) return meaningfulCategory(previousSegments[i]?.kind) ?? 'mixed';
	const before = previousSegments[i]!;
	const after = currentSegments[i]!;
	if (before.kind === after.kind) return meaningfulCategory(before.kind) ?? 'mixed';
	if (before.kind === 'transient-tail' || after.kind === 'transient-tail') return 'transient-tail';
	if (i + 1 < currentSegments.length && before.kind === currentSegments[i + 1]!.kind
		&& before.hash === currentSegments[i + 1]!.hash) return meaningfulCategory(after.kind) ?? 'mixed';
	if (i + 1 < previousSegments.length && after.kind === previousSegments[i + 1]!.kind
		&& after.hash === previousSegments[i + 1]!.hash) return meaningfulCategory(before.kind) ?? 'mixed';
	return meaningfulCategory(after.kind) ?? meaningfulCategory(before.kind) ?? 'mixed';
}

function toolIsDeferred(tool: unknown): boolean {
	return fields(tool)?.defer_loading === true;
}

/** 缓存档位签名：只按断点实际 TTL（短档为空/短，长档为 1h）区分，混档不视为同档。 */
function cacheTierSignature(prepared: { cacheBreakpoints?: readonly SavedCacheBreakpoint[] }): string {
	const tiers = new Set((prepared.cacheBreakpoints ?? []).map((item) => item.ttl ?? 'short'));
	return [...tiers].sort().join(',');
}

/** 供发送层与比对共用：只有同路由、同档位、同系统、同常驻工具且工具表仅合法尾部延迟追加时，才复用前次断点位置。 */
export function canReusePreviousBreakpoints(previous: SavedPrefixBaseline | undefined, current: PreparedPrefixInput | undefined): boolean {
	if (!previous || !current) return false;
	if (previous.route !== current.route) return false;
	if (previous.api !== 'anthropic-messages' || current.api !== 'anthropic-messages') return false;
	if (previous.systemHash !== current.systemHash) return false;
	if (!previous.cacheBreakpoints?.length || !current.cacheBreakpoints?.length) return false;
	if (cacheTierSignature(previous) !== cacheTierSignature(current)) return false;
	if (previous.toolsHash === current.toolsHash) {
		return previous.residentToolsHash === undefined || current.residentToolsHash === undefined
			|| previous.residentToolsHash === current.residentToolsHash;
	}
	return anthropicDeferredOnlyAddition(previous, current);
}

/** Anthropic 延迟工具：仅当上一次归一化工具表原样成为当前前缀，且尾部新增项全带 defer_loading。 */
function anthropicDeferredOnlyAddition(previous: SavedPrefixBaseline, current: PreparedPrefixInput): boolean {
	if (previous.api !== 'anthropic-messages' || current.api !== 'anthropic-messages') return false;
	if (previous.residentToolsHash === undefined || previous.toolCount === undefined || previous.toolsHash === undefined) return false;
	if (current.residentToolsHash === undefined || current.toolCount === undefined || !Array.isArray(current.toolsNormalized)) return false;
	if (previous.residentToolsHash !== current.residentToolsHash) return false;
	if (current.toolCount <= previous.toolCount) return false;
	const prefix = current.toolsNormalized.slice(0, previous.toolCount);
	if (hashValue('tools', prefix) !== previous.toolsHash) return false;
	return current.toolsNormalized.slice(previous.toolCount).every(toolIsDeferred);
}

function leadingStableMessageCount(previous: SavedPrefixBaseline, current: PreparedPrefixInput): number {
	let stable = 0;
	const bucketSize = previous.bucketSize;
	for (let bucket = 0; bucket < previous.messageHashes.length; bucket++) {
		const start = bucket * bucketSize;
		const end = Math.min(previous.messageCount, start + bucketSize);
		if (current.messageCount < end) break;
		if (hashMessageBucket(current.itemHashes, start, end) !== previous.messageHashes[bucket]) break;
		stable = end;
	}
	return stable;
}

/** 本地估算稳定可复用前缀长度（UTF-8 字节 / 4），绝不当作服务商实报缓存读取。 */
export function estimateStablePrefixTokens(previous: SavedPrefixBaseline | undefined, current: PreparedPrefixInput): number | undefined {
	if (!previous || previous.route !== current.route) return undefined;
	let bytes = 0;
	const anthropic = previous.api === 'anthropic-messages' && current.api === 'anthropic-messages';
	if (anthropic) {
		// Claude 的协议顺序是工具 → 系统 → 消息；常驻工具变化时，其后的系统与消息都不能算稳定复用。
		if (previous.toolsHash === current.toolsHash) {
			// 工具声明未变时也排除顶层延期工具定义字节；延期工具只通过消息里的引用生效。
			bytes += current.residentToolsBytes ?? current.toolsBytes ?? 0;
		} else if (anthropicDeferredOnlyAddition(previous, current)) {
			bytes += current.residentToolsBytes ?? 0;
		} else {
			return 0;
		}
		if (previous.systemHash !== current.systemHash) return Math.ceil(bytes / 4);
		bytes += current.systemBytes ?? 0;
	} else {
		// 其他协议保持原有系统 → 工具 → 消息顺序，不盲套 Claude 的延迟工具与工具优先规则。
		if (previous.systemHash !== current.systemHash) return 0;
		bytes += current.systemBytes ?? 0;
		if (previous.toolsHash !== current.toolsHash) return Math.ceil(bytes / 4);
		bytes += current.toolsBytes ?? 0;
	}
	if (!current.itemBytes || current.itemBytes.length !== current.messageCount) return undefined;
	const stable = leadingStableMessageCount(previous, current);
	for (let index = 0; index < stable; index++) bytes += current.itemBytes[index] ?? 0;
	return Math.ceil(bytes / 4);
}

const MESSAGE_AFFECTING_OPTIONS: readonly PrefixOptionCategory[] = ['toolChoice', 'thinkingBudget', 'reasoningEffort', 'media', 'outputFormat', 'cacheSettings'];

/** 按协议保守估计真正可复用的前缀；思考、工具选择、图片等变化可能让消息层失效，只保留工具与系统层。 */
export function assessPrefixReuse(previous: SavedPrefixBaseline | undefined, current: PreparedPrefixInput,
	optionsChanged: readonly PrefixOptionCategory[]): { reusableStableTokens?: number; messageReuse?: PrefixMessageReuse } {
	if (!previous || previous.route !== current.route) return { messageReuse: 'unknown' };
	let bytes = 0;
	const anthropic = previous.api === 'anthropic-messages' && current.api === 'anthropic-messages';
	if (anthropic) {
		if (previous.toolsHash === current.toolsHash) bytes += current.residentToolsBytes ?? current.toolsBytes ?? 0;
		else if (anthropicDeferredOnlyAddition(previous, current)) bytes += current.residentToolsBytes ?? 0;
		else return { reusableStableTokens: 0, messageReuse: 'unknown' };
		if (previous.systemHash !== current.systemHash) return { reusableStableTokens: Math.ceil(bytes / 4), messageReuse: 'unknown' };
		bytes += current.systemBytes ?? 0;
	} else {
		if (previous.systemHash !== current.systemHash) return { reusableStableTokens: 0, messageReuse: 'unknown' };
		bytes += current.systemBytes ?? 0;
		if (previous.toolsHash !== current.toolsHash) return { reusableStableTokens: Math.ceil(bytes / 4), messageReuse: 'unknown' };
		bytes += current.toolsBytes ?? 0;
	}
	const affecting = optionsChanged.filter((category) => MESSAGE_AFFECTING_OPTIONS.includes(category));
	if (affecting.length) return { reusableStableTokens: Math.ceil(bytes / 4), messageReuse: 'uncertain' };
	if (!current.itemBytes || current.itemBytes.length !== current.messageCount) {
		return { reusableStableTokens: Math.ceil(bytes / 4), messageReuse: 'unknown' };
	}
	const stable = leadingStableMessageCount(previous, current);
	for (let index = 0; index < stable; index++) bytes += current.itemBytes[index] ?? 0;
	return { reusableStableTokens: Math.ceil(bytes / 4), messageReuse: 'reusable' };
}

function summarizeToolChanges(previous: SavedPrefixBaseline | undefined, current: PreparedPrefixInput): PrefixToolChanges | undefined {
	if (!previous || previous.api !== 'anthropic-messages' || current.api !== 'anthropic-messages') return undefined;
	if (previous.residentToolsHash === undefined || current.residentToolsHash === undefined) return undefined;
	const deferredAdded = previous.deferredToolCount !== undefined && current.deferredToolCount !== undefined
		? Math.max(0, current.deferredToolCount - previous.deferredToolCount) : undefined;
	const residentChanged = previous.residentToolsHash !== current.residentToolsHash;
	const deferredChanged = previous.deferredToolsHash !== current.deferredToolsHash;
	const referencesChanged = previous.toolReferenceHash !== current.toolReferenceHash;
	const breakpointsChanged = previous.toolBreakpointHash !== current.toolBreakpointHash;
	return {
		// changed 汇总任一维度变化；常驻/延迟声明、引用与断点各自独立保留。
		changed: previous.toolsHash !== current.toolsHash || referencesChanged || breakpointsChanged,
		residentChanged,
		deferredChanged,
		...(deferredAdded !== undefined && { deferredAdded }),
		referencesChanged,
		breakpointsChanged,
	};
}

/** 为最终发出的请求载荷生成不可逆分段指纹（纯计算，不改动任何基准状态）。 */
export function preparePrefixPayload(
	payload: unknown,
	options: PrefixPrepareOptions = {},
): PreparedPrefixInput | undefined {
	try {
		const segments = extractSegments(payload, options.api);
		const body = parsePayloadBody(payload);
		if (!segments || !body) return undefined;
		const normalizedSystem = normalizeStaticSegment(segments.system);
		const normalizedTools = normalizeStaticSegment(segments.tools);
		const systemHash = hashValue('sys', normalizedSystem);
		const toolsHash = hashValue('tools', normalizedTools);
		const normalizedItems = segments.messages.map((message) => normalizeMessageItem(message, segments.api));
		const itemHashes = normalizedItems.map((message) => hashValue('msg', message));
		// 只有请求末尾、按顺序匹配发送层 transient 标志文本的消息才算临时尾部；普通持久提醒不因标签相同被误判。
		const transientIndices = new Set<number>();
		const transientTail = options.transientTail ?? [];
		let transientCursor = segments.messages.length - 1;
		for (let tailIndex = transientTail.length - 1; tailIndex >= 0 && transientCursor >= 0; tailIndex--) {
			const candidate = fields(segments.messages[transientCursor]);
			const candidateText = candidate ? messageTextFacts(candidate, segments.api).text : '';
			if (candidateText !== transientTail[tailIndex] && candidateText.trim() !== transientTail[tailIndex]?.trim()) break;
			transientIndices.add(transientCursor);
			transientCursor--;
		}
		const itemDescriptions = segments.messages.map((message, index) =>
			classifyMessageSegments(message, segments.api, transientIndices.has(index)));
		const itemKinds = itemDescriptions.map((item) => item.kind);
		const itemSegments = itemDescriptions.map((item) => item.summary);
		const itemBytes = normalizedItems.map((message) => Buffer.byteLength(JSON.stringify(message ?? null)));
		const itemBlockCounts = normalizedItems.map((message) => {
			const content = fields(message)?.content;
			if (typeof content === 'string') return 1;
			return Array.isArray(content) ? content.filter((block) => Boolean(fields(block))).length : 0;
		});
		const messagesHash = digest(`msgs:${itemHashes.length}:${itemHashes.join(':')}`);
		const optionHashes = optionHashesOf(body, segments);
		const optionsHash = hashValue('options', optionHashes);
		const transientTailCount = transientIndices.size;
		const stableMessageCount = itemHashes.length - transientTailCount;
		const stableBlockCount = itemBlockCounts.slice(0, stableMessageCount).reduce((sum, count) => sum + count, 0);
		const prepared: PreparedPrefixInput = {
			api: segments.api,
			route: options.route ?? hashValue('prefix-route-v1', [segments.api]),
			systemHash,
			toolsHash,
			messagesHash,
			messageCount: itemHashes.length,
			itemHashes,
			optionsHash,
			optionHashes,
			itemKinds,
			itemSegments,
			itemBytes,
			itemBlockCounts,
			transientTailCount,
			stableMessageCount,
			stableBlockCount,
			systemBytes: Buffer.byteLength(JSON.stringify(normalizedSystem ?? null)),
			toolsBytes: Buffer.byteLength(JSON.stringify(normalizedTools ?? null)),
		};
		if (segments.api === 'anthropic-messages' && Array.isArray(normalizedTools)) {
			const list = normalizedTools as unknown[];
			const resident = list.filter((tool) => !toolIsDeferred(tool));
			const deferred = list.filter((tool) => toolIsDeferred(tool));
			prepared.residentToolsHash = hashValue('tools-resident', resident);
			prepared.deferredToolsHash = hashValue('tools-deferred', deferred);
			prepared.deferredToolCount = deferred.length;
			prepared.toolCount = list.length;
			prepared.toolsNormalized = list;
			prepared.residentToolsBytes = Buffer.byteLength(JSON.stringify(resident));
			const rawTools = Array.isArray(segments.tools) ? segments.tools as unknown[] : [];
			prepared.toolBreakpointHash = hashValue('tool-breakpoints', rawTools.map((tool, index) => {
				const control = fields(tool)?.cache_control;
				return isProtocolCacheControl(control) ? [index, fields(control)?.type ?? null, fields(control)?.ttl ?? null] : null;
			}).filter(Boolean));
			const references: { message: number; block: number; inner?: number; name: string }[] = [];
			for (let messageIndex = 0; messageIndex < segments.messages.length; messageIndex++) {
				const content = fields(segments.messages[messageIndex])?.content;
				if (!Array.isArray(content)) continue;
				for (let blockIndex = 0; blockIndex < content.length; blockIndex++) {
					const block = fields(content[blockIndex]);
					if (block?.type === 'tool_reference' && typeof block.tool_name === 'string') {
						references.push({ message: messageIndex, block: blockIndex, name: block.tool_name });
					}
					// Anthropic 实际工具引用位于 tool_result.content 内嵌块中。
					if (block?.type === 'tool_result' && Array.isArray(block.content)) {
						for (let innerIndex = 0; innerIndex < block.content.length; innerIndex++) {
							const inner = fields(block.content[innerIndex]);
							if (inner?.type === 'tool_reference' && typeof inner.tool_name === 'string') {
								references.push({ message: messageIndex, block: blockIndex, inner: innerIndex, name: inner.tool_name });
							}
						}
					}
				}
			}
			const bounded = references.slice(0, MAX_PREFIX_TOOL_REFERENCES);
			prepared.toolReferences = bounded.map(({ message, block }) => ({ message, block }));
			prepared.toolReferenceNames = bounded.map(({ name }) => name);
			prepared.toolReferenceHash = hashValue('tool-references', bounded.map(({ message, block, inner, name }) => [message, block, inner ?? null, name]));
			prepared.cacheBreakpoints = extractAnthropicCacheBreakpoints(body).slice(0, MAX_PREFIX_CACHE_BREAKPOINTS);
		}
		return prepared;
	} catch {
		return undefined;
	}
}

/** 把本次准备好的分段哈希压缩为有界、可落盘的不可逆基准。 */
export function toSavedPrefixBaseline(
	prepared: PreparedPrefixInput,
	meta: { sessionId: string; requestId: string; attempt: number; send: number; at: number; bootId?: string; warmingEnabled?: boolean;
		transport?: PrefixTransport; cacheBreakpoints?: SavedCacheBreakpoint[]; providerCache?: PrefixProviderCache },
): SavedPrefixBaseline {
	const count = prepared.messageCount;
	const breakpoints = meta.cacheBreakpoints ?? prepared.cacheBreakpoints;
	const build = (bucketSize: number, includeSegments: boolean, includeKinds: boolean): SavedPrefixBaseline => {
		const messageHashes: string[] = [];
		const messageKinds: string[] = [];
		for (let start = 0; start < count; start += bucketSize) {
			const end = Math.min(count, start + bucketSize);
			messageHashes.push(hashMessageBucket(prepared.itemHashes, start, end));
			if (includeKinds && prepared.itemKinds?.length === count) {
				const kinds = new Set(prepared.itemKinds.slice(start, end));
				messageKinds.push(kinds.size === 1 ? [...kinds][0]! : 'mixed');
			}
		}
		const messageSegments = includeSegments && bucketSize === 1 && prepared.itemSegments?.length === count ? [...prepared.itemSegments] : undefined;
		return {
			version: PREFIX_FINGERPRINT_VERSION,
			sessionId: meta.sessionId,
			route: prepared.route,
			api: prepared.api,
			requestId: meta.requestId,
			attempt: meta.attempt,
			send: meta.send,
			at: meta.at,
			...(meta.bootId && { bootId: meta.bootId }),
			...(meta.warmingEnabled !== undefined && { warmingEnabled: meta.warmingEnabled }),
			systemHash: prepared.systemHash,
			toolsHash: prepared.toolsHash,
			messagesHash: prepared.messagesHash,
			messageCount: count,
			bucketSize,
			messageHashes,
			optionsHash: prepared.optionsHash,
			optionHashes: prepared.optionHashes,
			...(messageKinds.length === messageHashes.length && { messageKinds }),
			...(messageSegments && messageSegments.length === messageHashes.length && { messageSegments }),
			...(prepared.residentToolsHash !== undefined && { residentToolsHash: prepared.residentToolsHash }),
			...(prepared.deferredToolsHash !== undefined && { deferredToolsHash: prepared.deferredToolsHash }),
			...(prepared.deferredToolCount !== undefined && { deferredToolCount: prepared.deferredToolCount }),
			...(prepared.toolCount !== undefined && { toolCount: prepared.toolCount }),
			...(prepared.toolReferenceHash !== undefined && { toolReferenceHash: prepared.toolReferenceHash }),
			...(prepared.toolReferences?.length && { toolReferences: prepared.toolReferences.map((item) => ({ ...item })) }),
			...(prepared.toolBreakpointHash !== undefined && { toolBreakpointHash: prepared.toolBreakpointHash }),
			...(breakpoints?.length && { cacheBreakpoints: breakpoints.map((item) => ({ ...item })) }),
			...(meta.transport && { transport: meta.transport }),
			...((meta.providerCache?.read !== undefined || meta.providerCache?.write !== undefined) && { providerCache: { ...meta.providerCache } }),
		};
	};
	// 写入前就用与读取端相同的校验器（含 16 KiB 上限）检查；超限先丢可选的逐段摘要，再逐步扩大分组宽度，
	// 始终保留路由、核心指纹、时间与实际发送的断点。
	const baseBucketSize = count <= MAX_PREFIX_MESSAGE_HASHES ? 1 : Math.ceil(count / MAX_PREFIX_MESSAGE_HASHES);
	const hasSegments = baseBucketSize === 1 && prepared.itemSegments?.length === count;
	if (hasSegments) {
		const withSegments = build(baseBucketSize, true, true);
		if (isSavedPrefixBaseline(withSegments)) return withSegments;
	}
	const withoutSegments = build(baseBucketSize, false, true);
	if (isSavedPrefixBaseline(withoutSegments)) return withoutSegments;
	const widths: number[] = [];
	for (let divisor = 192; divisor >= 1; divisor = Math.floor(divisor * 0.75)) {
		const width = divisor <= 1 ? count : Math.ceil(count / divisor);
		if (width > baseBucketSize && width < count && !widths.includes(width)) widths.push(width);
	}
	widths.push(count);
	for (const width of widths) {
		const candidate = build(width, false, true);
		if (isSavedPrefixBaseline(candidate)) return candidate;
	}
	const minimal = build(count, false, false);
	if (isSavedPrefixBaseline(minimal)) return minimal;
	throw new Error('前缀基准超出体积上限。');
}

/** 只比对消息层，返回首个差异（与系统/工具是否变化无关）。 */
function comparePrefixMessages(previous: SavedPrefixBaseline, current: PreparedPrefixInput): PrefixVerdict {
	const prevCount = previous.messageCount;
	const currCount = current.messageCount;
	if (prevCount === currCount && previous.messagesHash === current.messagesHash) {
		return { kind: 'identical' };
	}
	const bucketSize = previous.bucketSize;
	const categoryAt = (index: number): PrefixDiffCategory | undefined => firstDiffCategory(previous, current, index);
	for (let bucket = 0; bucket < previous.messageHashes.length; bucket++) {
		const start = bucket * bucketSize;
		const end = Math.min(prevCount, start + bucketSize);
		if (currCount < end) {
			if (bucketSize === 1 || currCount <= start) {
				const found = categoryAt(currCount) ?? categoryAt(start);
				return {
					kind: 'break', reason: 'shrink', segment: 'messages',
					atMessage: currCount, previousCount: prevCount, currentCount: currCount,
					...(found && { category: found }),
				};
			}
			const found = categoryAt(start) ?? categoryAt(currCount);
			return {
				kind: 'break', reason: 'shrink', segment: 'messages',
				atMessage: start, atMessageEnd: currCount, previousCount: prevCount, currentCount: currCount,
				...(found && { category: found }),
			};
		}
		const candidate = hashMessageBucket(current.itemHashes, start, end);
		if (candidate !== previous.messageHashes[bucket]) {
			const category = categoryAt(start);
			return {
				kind: 'break',
				reason: 'history',
				segment: 'messages',
				atMessage: start,
				...(end - 1 > start && { atMessageEnd: end - 1 }),
				previousCount: prevCount,
				currentCount: currCount,
				...(category && { category }),
			};
		}
	}
	if (currCount === prevCount) return { kind: 'identical' };
	return { kind: 'append', added: currCount - prevCount };
}

/** 比对上一次基准与本次实际发出的分段指纹，返回第一处真实差异（Claude 按常驻工具→系统→消息，其余协议按系统→工具→消息）。 */
export function comparePrefixInput(
	previous: SavedPrefixBaseline | undefined,
	current: PreparedPrefixInput,
	options: PrefixCompareOptions = {},
): PrefixVerdict {
	if (!previous) {
		if (options.hadInvalidBaseline) return { kind: 'no-baseline', reason: 'invalid' };
		if (options.hasPriorHistory) return { kind: 'no-baseline', reason: 'legacy' };
		return { kind: 'first' };
	}
	if (options.compareRoute !== false && previous.route !== current.route) {
		return { kind: 'route-changed' };
	}
	const anthropic = previous.api === 'anthropic-messages' && current.api === 'anthropic-messages';
	const systemChanged = previous.systemHash !== current.systemHash;
	const toolsChanged = previous.toolsHash !== current.toolsHash && !anthropicDeferredOnlyAddition(previous, current);
	if (anthropic) {
		if (toolsChanged) return { kind: 'break', reason: 'tools', segment: 'tools' };
		if (systemChanged) return { kind: 'break', reason: 'system', segment: 'system' };
	} else {
		if (systemChanged) return { kind: 'break', reason: 'system', segment: 'system' };
		if (toolsChanged) return { kind: 'break', reason: 'tools', segment: 'tools' };
	}
	return comparePrefixMessages(previous, current);
}

/** 同路由时独立保留系统与消息层证据，避免系统/工具优先差异遮住消息层首个差异。 */
export function comparePrefixEvidence(
	previous: SavedPrefixBaseline | undefined,
	current: PreparedPrefixInput,
): PrefixDifferenceEvidence | undefined {
	if (!previous || previous.route !== current.route) return undefined;
	const diff = comparePrefixMessages(previous, current);
	const messages: PrefixMessageEvidence = diff.kind === 'break'
		? {
			kind: diff.reason === 'shrink' ? 'shrink' : 'break',
			...(diff.atMessage !== undefined && { atMessage: diff.atMessage }),
			...(diff.atMessageEnd !== undefined && { atMessageEnd: diff.atMessageEnd }),
			previousCount: diff.previousCount ?? previous.messageCount,
			currentCount: diff.currentCount ?? current.messageCount,
			...(diff.category && { category: diff.category }),
		}
		: diff.kind === 'append'
			? { kind: 'append', added: diff.added, previousCount: previous.messageCount, currentCount: current.messageCount }
			: { kind: 'identical', previousCount: previous.messageCount, currentCount: current.messageCount };
	return { systemChanged: previous.systemHash !== current.systemHash, messages };
}

export function samePrefixBaselineContent(a: SavedPrefixBaseline | undefined, b: SavedPrefixBaseline): boolean {
	return Boolean(a && a.version === b.version && a.sessionId === b.sessionId && a.route === b.route
		&& a.api === b.api && a.systemHash === b.systemHash && a.toolsHash === b.toolsHash
		&& a.messagesHash === b.messagesHash && a.messageCount === b.messageCount
		&& a.optionsHash === b.optionsHash
		&& a.residentToolsHash === b.residentToolsHash
		&& a.deferredToolsHash === b.deferredToolsHash
		&& a.deferredToolCount === b.deferredToolCount && a.toolCount === b.toolCount
		&& a.toolReferenceHash === b.toolReferenceHash && a.toolBreakpointHash === b.toolBreakpointHash
		&& a.transport === b.transport
		&& JSON.stringify(a.messageSegments ?? null) === JSON.stringify(b.messageSegments ?? null)
		&& JSON.stringify(a.cacheBreakpoints ?? null) === JSON.stringify(b.cacheBreakpoints ?? null));
}

function nonEmptyText(value: unknown, max = 512): value is string {
	return typeof value === 'string' && value.length > 0 && value.length <= max;
}

function nonNegInt(value: unknown): value is number {
	return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isHexHash(value: unknown): value is string {
	return typeof value === 'string' && HASH_PATTERN.test(value);
}

function isSavedBreakpoint(value: unknown): value is SavedCacheBreakpoint {
	const item = fields(value);
	if (!item) return false;
	return (item.segment === 'system' || item.segment === 'tools' || item.segment === 'messages')
		&& nonNegInt(item.position) && item.position >= 1
		&& (item.fingerprint === undefined || isHexHash(item.fingerprint))
		&& (item.ttl === undefined || nonEmptyText(item.ttl, 32));
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
	return Object.keys(value).every((key) => allowed.includes(key));
}

function isToolReferencePosition(value: unknown): boolean {
	const item = fields(value);
	return Boolean(item) && nonNegInt(item!.message) && nonNegInt(item!.block) && hasOnlyKeys(item!, ['message', 'block']);
}

function isPrefixToolChanges(value: unknown): value is PrefixToolChanges {
	const item = fields(value);
	if (!item) return false;
	return typeof item.changed === 'boolean' && typeof item.residentChanged === 'boolean'
		&& typeof item.deferredChanged === 'boolean'
		&& (item.deferredAdded === undefined || nonNegInt(item.deferredAdded))
		&& typeof item.referencesChanged === 'boolean' && typeof item.breakpointsChanged === 'boolean';
}

function isPrefixMessageEvidence(value: unknown): value is PrefixMessageEvidence {
	const item = fields(value);
	if (!item || !hasOnlyKeys(item, ['kind', 'atMessage', 'atMessageEnd', 'previousCount', 'currentCount', 'added', 'category'])) return false;
	if (!nonNegInt(item.previousCount) || !nonNegInt(item.currentCount)) return false;
	if (item.category !== undefined && (typeof item.category !== 'string' || !prefixDiffCategorySet.has(item.category))) return false;
	switch (item.kind) {
		case 'identical':
			return item.added === undefined && item.atMessage === undefined && item.atMessageEnd === undefined && item.category === undefined;
		case 'append':
			return nonNegInt(item.added) && item.added > 0 && item.atMessage === undefined && item.atMessageEnd === undefined && item.category === undefined;
		case 'break':
		case 'shrink':
			return nonNegInt(item.atMessage)
				&& (item.atMessageEnd === undefined || (nonNegInt(item.atMessageEnd) && item.atMessageEnd >= item.atMessage))
				&& item.added === undefined;
		default:
			return false;
	}
}

function isPrefixDifferenceEvidence(value: unknown): value is PrefixDifferenceEvidence {
	const item = fields(value);
	return Boolean(item) && hasOnlyKeys(item!, ['systemChanged', 'messages'])
		&& typeof item!.systemChanged === 'boolean' && isPrefixMessageEvidence(item!.messages);
}

function isPrefixCacheDiagnostics(value: unknown): boolean {
	const item = fields(value);
	if (!item) return false;
	return (item.previous === undefined || (Array.isArray(item.previous) && item.previous.length <= MAX_PREFIX_CACHE_BREAKPOINTS && item.previous.every(isSavedBreakpoint)))
		&& Array.isArray(item.current) && item.current.length <= MAX_PREFIX_CACHE_BREAKPOINTS && item.current.every(isSavedBreakpoint)
		&& nonNegInt(item.lookbackPositions) && item.lookbackPositions >= 1 && item.lookbackPositions <= 256;
}

export function isSavedPrefixBaseline(value: unknown): value is SavedPrefixBaseline {
	const item = fields(value);
	if (!item) return false;
	if (item.version !== PREFIX_FINGERPRINT_VERSION) return false;
	if (!nonEmptyText(item.sessionId, 128) || !isHexHash(item.route) || !nonEmptyText(item.api, 128)
		|| !nonEmptyText(item.requestId, 256) || !nonNegInt(item.attempt) || !nonNegInt(item.send) || !nonNegInt(item.at)) {
		return false;
	}
	if (item.bootId !== undefined && !nonEmptyText(item.bootId, 128)) return false;
	if (item.warmingEnabled !== undefined && typeof item.warmingEnabled !== 'boolean') return false;
	if (!isHexHash(item.systemHash) || !isHexHash(item.toolsHash) || !isHexHash(item.messagesHash)) return false;
	if (!nonNegInt(item.messageCount) || !nonNegInt(item.bucketSize) || item.bucketSize < 1) return false;
	if (!Array.isArray(item.messageHashes) || item.messageHashes.length > MAX_PREFIX_MESSAGE_HASHES) return false;
	const expectedBuckets = item.messageCount === 0 ? 0 : Math.ceil(item.messageCount / item.bucketSize);
	if (item.messageHashes.length !== expectedBuckets) return false;
	if (!item.messageHashes.every(isHexHash)) return false;
	if (item.optionsHash !== undefined && !isHexHash(item.optionsHash)) return false;
	if (item.optionHashes !== undefined) {
		const hashes = fields(item.optionHashes);
		if (!hashes || Object.keys(hashes).some((key) => !(PREFIX_OPTION_CATEGORIES as readonly string[]).includes(key)
			|| !isHexHash(hashes[key]))) return false;
	}
	if (item.messageKinds !== undefined) {
		if (!Array.isArray(item.messageKinds) || item.messageKinds.length !== item.messageHashes.length
			|| !item.messageKinds.every((kind: unknown) => typeof kind === 'string' && kind.length > 0 && kind.length <= 16
				&& prefixDiffCategorySet.has(kind))) return false;
	}
	if (item.messageSegments !== undefined) {
		if (!Array.isArray(item.messageSegments) || item.messageSegments.length !== item.messageHashes.length
			|| !item.messageSegments.every((summary: unknown) => typeof summary === 'string' && summary.length <= 256
				&& (summary === '' || summary === '?' || summary.split('|').every((part) => {
					const [kind, hash, ...extra] = part.split(':');
					return extra.length === 0 && typeof kind === 'string' && prefixDiffCategorySet.has(kind)
						&& typeof hash === 'string' && /^[a-f0-9]{8}$/u.test(hash);
				})))) return false;
	}
	for (const key of ['residentToolsHash', 'deferredToolsHash', 'toolReferenceHash', 'toolBreakpointHash'] as const) {
		if (item[key] !== undefined && !isHexHash(item[key])) return false;
	}
	for (const key of ['deferredToolCount', 'toolCount'] as const) {
		if (item[key] !== undefined && !nonNegInt(item[key])) return false;
	}
	if (item.toolReferences !== undefined) {
		if (!Array.isArray(item.toolReferences) || item.toolReferences.length > MAX_PREFIX_TOOL_REFERENCES
			|| !item.toolReferences.every(isToolReferencePosition)) return false;
	}
	if (item.cacheBreakpoints !== undefined) {
		if (!Array.isArray(item.cacheBreakpoints) || item.cacheBreakpoints.length > MAX_PREFIX_CACHE_BREAKPOINTS
			|| !item.cacheBreakpoints.every(isSavedBreakpoint)) return false;
	}
	if (item.transport !== undefined && !(PREFIX_TRANSPORTS as readonly unknown[]).includes(item.transport)) return false;
	if (item.providerCache !== undefined && !isProviderCache(item.providerCache)) return false;
	return Buffer.byteLength(JSON.stringify(item)) <= MAX_BASELINE_BYTES;
}

function isProviderCache(value: unknown): value is PrefixProviderCache {
	const item = fields(value);
	if (!item || !hasOnlyKeys(item, ['read', 'write'])) return false;
	return (item.read === undefined || nonNegInt(item.read)) && (item.write === undefined || nonNegInt(item.write));
}

const warmingSummaryStates = new Set<string>([
	'disabled', 'disabled-before-restart', 'stopped-on-unload', 'stopped-on-restart',
	'warmed', 'cancelled', 'skipped', 'failed', 'not-scheduled',
]);

export function isPrefixVerdict(value: unknown): value is PrefixVerdict {
	const item = fields(value);
	if (!item) return false;
	switch (item.kind) {
		case 'first':
		case 'route-changed':
		case 'identical':
			return true;
		case 'no-baseline':
			return item.reason === 'legacy' || item.reason === 'invalid';
		case 'append':
			return nonNegInt(item.added) && item.added > 0;
		case 'break':
			return (item.reason === 'system' || item.reason === 'tools' || item.reason === 'history' || item.reason === 'shrink')
				&& (item.segment === 'system' || item.segment === 'tools' || item.segment === 'messages')
				&& (item.atMessage === undefined || nonNegInt(item.atMessage))
				&& (item.atMessageEnd === undefined || (nonNegInt(item.atMessageEnd) && item.atMessage !== undefined && item.atMessageEnd >= item.atMessage))
				&& (item.previousCount === undefined || nonNegInt(item.previousCount))
				&& (item.currentCount === undefined || nonNegInt(item.currentCount))
				&& (item.category === undefined || (typeof item.category === 'string' && prefixDiffCategorySet.has(item.category)));
		default:
			return false;
	}
}

export function isPrefixWarmingSummary(value: unknown): value is PrefixWarmingSummary {
	const item = fields(value);
	if (!item) return false;
	return typeof item.state === 'string' && warmingSummaryStates.has(item.state)
		&& (item.reason === undefined || nonEmptyText(item.reason, 128))
		&& (item.restarted === undefined || item.restarted === true)
		&& (item.at === undefined || nonNegInt(item.at))
		&& (item.model === undefined || nonEmptyText(item.model, 256));
}

export function isSavedPrefixDiagnostic(value: unknown): value is SavedPrefixDiagnostic {
	const item = fields(value);
	if (!item) return false;
	return item.version === PREFIX_FINGERPRINT_VERSION
		&& nonEmptyText(item.requestId, 256)
		&& nonNegInt(item.attempt)
		&& nonNegInt(item.send)
		&& nonNegInt(item.at)
		&& nonEmptyText(item.sessionId, 128)
		&& nonEmptyText(item.api, 128)
		&& isPrefixVerdict(item.verdict)
		&& (item.baseline === undefined || (isSavedPrefixBaseline(item.baseline) && item.baseline.sessionId === item.sessionId))
		&& (item.warming === undefined || isPrefixWarmingSummary(item.warming))
		&& (item.options === undefined || (() => {
			const diff = fields(item.options);
			return Boolean(diff) && Array.isArray(diff!.changed)
				&& diff!.changed.every((category: unknown) => (PREFIX_OPTION_CATEGORIES as readonly unknown[]).includes(category));
		})())
		&& (item.pluginBuild === undefined || nonEmptyText(item.pluginBuild, 160))
		&& (item.recordVersion === undefined || nonNegInt(item.recordVersion))
		&& (item.previousAt === undefined || nonNegInt(item.previousAt))
		&& (item.lastWarmedAt === undefined || nonNegInt(item.lastWarmedAt))
		&& (item.restarted === undefined || typeof item.restarted === 'boolean')
		&& (item.cacheRetention === undefined || (PREFIX_CACHE_RETENTIONS as readonly unknown[]).includes(item.cacheRetention))
		&& (item.transport === undefined || (PREFIX_TRANSPORTS as readonly unknown[]).includes(item.transport))
		&& (item.threadRebuilt === undefined || typeof item.threadRebuilt === 'boolean')
		&& (item.wireMessageCount === undefined || nonNegInt(item.wireMessageCount))
		&& (item.logicalMessageCount === undefined || nonNegInt(item.logicalMessageCount))
		&& (item.breakpoints === undefined || isPrefixCacheDiagnostics(item.breakpoints))
		&& (item.tools === undefined || isPrefixToolChanges(item.tools))
		&& (item.differences === undefined || isPrefixDifferenceEvidence(item.differences))
		&& (item.estimatedStableTokens === undefined || nonNegInt(item.estimatedStableTokens))
		&& (item.reusableStableTokens === undefined || nonNegInt(item.reusableStableTokens))
		&& (item.messageReuse === undefined || item.messageReuse === 'reusable' || item.messageReuse === 'uncertain' || item.messageReuse === 'unknown')
		&& (item.outcome === undefined || item.outcome === 'confirmed' || item.outcome === 'empty' || item.outcome === 'failed'
			|| item.outcome === 'cancelled' || item.outcome === 'unknown')
		&& (item.providerCache === undefined || isProviderCache(item.providerCache))
		&& (item.previousSuccessfulAt === undefined || nonNegInt(item.previousSuccessfulAt))
		&& (item.stablePrefix === undefined || isStablePrefix(item.stablePrefix))
		&& Buffer.byteLength(JSON.stringify(item)) <= MAX_PREFIX_DIAGNOSTIC_BYTES;
}

function isStablePrefix(value: unknown): boolean {
	const item = fields(value);
	if (!item || !hasOnlyKeys(item, ['messages', 'blocks'])) return false;
	return nonNegInt(item.messages) && (item.blocks === undefined || nonNegInt(item.blocks));
}

export interface PrefixPrepareOptions {
	api?: string;
	route?: string;
	/** 仅本次请求携带的临时尾部文本（来自实际 transient 标志）；用于区分临时尾部与普通持久提醒。 */
	transientTail?: readonly string[];
}

export interface PrefixCommitOptions extends PrefixCompareOptions {
	persistedBaseline?: SavedPrefixBaseline;
	requestId: string;
	attempt: number;
	send: number;
	at?: number;
	bootId?: string;
	warmingEnabled?: boolean;
	/** 最终传输层证据；缺失时保持基线原本由逻辑输入推导的断点。 */
	transport?: PrefixTransport;
	cacheBreakpoints?: SavedCacheBreakpoint[];
	/** 本次派发是否得到可确认的成功响应；失败、取消与空结果不推进可用候选。 */
	confirmed?: boolean;
	providerCache?: PrefixProviderCache;
}

export interface PrefixCommitResult {
	verdict: PrefixVerdict;
	baseline: SavedPrefixBaseline;
	/** 与上一次基准内容不同，需落盘更新；相同时可省略重复基准。 */
	baselineChanged: boolean;
	/** 仅模型选项变化的类别（独立于系统、工具和正文）。 */
	optionsChanged: PrefixOptionCategory[];
	/** 分离常驻/延迟工具、引用与工具断点后的原始变化摘要。 */
	toolChanges?: PrefixToolChanges;
	/** 同路由系统与消息层的独立证据（不受首差异结论遮罩）。 */
	differences?: PrefixDifferenceEvidence;
	/** 本地估算的相同内容前缀 Token（无法比较时为 undefined）。 */
	estimatedStableTokens?: number;
	reusableStableTokens?: number;
	messageReuse?: PrefixMessageReuse;
	previousSuccessfulAt?: number;
	previous?: SavedPrefixBaseline;
}

export class PrefixTracker {
	private readonly last = new Map<string, SavedPrefixBaseline>();
	private readonly persisted = new Map<string, SavedPrefixBaseline>();

	private remember(map: Map<string, SavedPrefixBaseline>, sessionId: string, baseline: SavedPrefixBaseline): void {
		if (map.has(sessionId)) map.delete(sessionId);
		map.set(sessionId, baseline);
		while (map.size > MAX_TRACKED_SESSIONS) {
			const oldest = map.keys().next().value;
			if (oldest !== undefined) map.delete(oldest);
		}
	}

	/** 请求真正派发且有结果后调用：与内存中或磁盘恢复的上一次成功候选比对；只有确认成功才推进候选基准。 */
	commit(sessionId: string, prepared: PreparedPrefixInput, options: PrefixCommitOptions): PrefixCommitResult {
		const validPersisted = options.persistedBaseline && options.persistedBaseline.sessionId === sessionId
			&& isSavedPrefixBaseline(options.persistedBaseline) ? options.persistedBaseline : undefined;
		const previous = this.last.get(sessionId) ?? validPersisted;
		const lastPersisted = this.persisted.get(sessionId) ?? validPersisted;
		const confirmed = options.confirmed !== false;
		const verdict = comparePrefixInput(previous, prepared, options);
		const baseline = toSavedPrefixBaseline(prepared, {
			sessionId,
			requestId: options.requestId,
			attempt: options.attempt,
			send: options.send,
			at: options.at ?? Date.now(),
			bootId: options.bootId,
			warmingEnabled: options.warmingEnabled,
			transport: options.transport,
			cacheBreakpoints: options.cacheBreakpoints,
			providerCache: options.providerCache,
		});
		const baselineChanged = confirmed && (!samePrefixBaselineContent(lastPersisted, baseline)
			|| lastPersisted?.bootId !== baseline.bootId
			|| lastPersisted?.warmingEnabled !== baseline.warmingEnabled);
		if (confirmed) this.remember(this.last, sessionId, baseline);
		const optionsChanged = comparePrefixOptionCategories(previous, prepared);
		const toolChanges = summarizeToolChanges(previous, prepared);
		const differences = comparePrefixEvidence(previous, prepared);
		const estimatedStableTokens = estimateStablePrefixTokens(previous, prepared);
		const reuse = assessPrefixReuse(previous, prepared, optionsChanged);
		return { verdict, baseline, baselineChanged, optionsChanged,
			...(toolChanges && { toolChanges }), ...(differences && { differences }),
			...(estimatedStableTokens !== undefined && { estimatedStableTokens }),
			...(reuse.reusableStableTokens !== undefined && { reusableStableTokens: reuse.reusableStableTokens }),
			...(reuse.messageReuse !== undefined && { messageReuse: reuse.messageReuse }),
			...(previous?.at !== undefined && { previousSuccessfulAt: previous.at }),
			...(previous && { previous }) };
	}

	/** 基准落盘成功后记下已确认版本，避免后续完全一致的发送（如原样重试）重复写盘。 */
	markPersisted(sessionId: string, baseline: SavedPrefixBaseline): void {
		this.remember(this.persisted, sessionId, baseline);
	}

	/** 兼容直接单步观测（内存比对，不改写请求体）。 */
	observe(sessionId: string, payload: unknown, options: PrefixPrepareOptions = {}): PrefixVerdict | undefined {
		const prepared = preparePrefixPayload(payload, options);
		if (!prepared) return undefined;
		return this.commit(sessionId, prepared, {
			requestId: 'direct',
			attempt: 0,
			send: 0,
			compareRoute: options.route !== undefined,
		}).verdict;
	}

	peek(sessionId: string): SavedPrefixBaseline | undefined {
		return this.last.get(sessionId);
	}

	reset(sessionId: string): void {
		this.last.delete(sessionId);
		this.persisted.delete(sessionId);
	}

	clear(): void {
		this.last.clear();
		this.persisted.clear();
	}
}

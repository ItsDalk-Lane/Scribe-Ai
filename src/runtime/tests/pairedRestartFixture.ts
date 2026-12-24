import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createProvider, type Api, type Model, type Provider } from '@earendil-works/pi-ai';
import { anthropicProvider } from '@earendil-works/pi-ai/providers/anthropic';
import * as openaiCompletions from '@earendil-works/pi-ai/api/openai-completions';
import * as openaiResponses from '@earendil-works/pi-ai/api/openai-responses';
import type { App } from 'obsidian';
import { createModelService } from '../../communication/providers';
import { createContextBuilder } from '../../orchestration/context/contextBuilder';
import { createSessionController } from '../../orchestration/sessionController';
import { createConversationStore } from '../../orchestration/storage/conversationStore';
import { createToolLayer } from '../../tools';
import { createToolExecutor } from '../../tools/executor';
import type { ConversationEntry, CredentialStore, RuntimeLayer, ScribeSettings, Transport } from '../../types';
import { createAgentLoop } from '../agentLoop';
import { bindAgent } from '../createAgent';
import { createModelCoordinator } from '../modelCoordinator';
import { createRunState } from '../runState';
import { createToolCoordinator } from '../toolCoordinator';

/** 仅替换授权凭据：任何服务商都拿到测试密钥；网络请求由 transport.fetch 模拟。 */
const fixtureCredentials: CredentialStore = {
	read: async () => ({ type: 'api_key', key: 'fixture-key' }),
	readSecret: async () => ({ type: 'api_key', key: 'fixture-key' }),
	list: async () => [],
	modify: async () => undefined,
	delete: async () => {},
};

export interface PairedHostOptions {
	bootId: string;
	settings: ScribeSettings;
	fetch: typeof fetch;
	/** 在真实 SDK 协议转换后、线程裁剪前收到完整逻辑请求体。 */
	onLogicalBody: (body: unknown) => void;
	buildId?: string;
}

type PayloadHook = (payload: unknown, model: Model<Api>) => unknown;

function capturePayload(provider: Provider, capture: (body: unknown) => void): Provider {
	const optionsWithCapture = <T extends { onPayload?: PayloadHook } | undefined>(options: T): T => ({
		...options,
		onPayload: async (payload, model) => {
			const transformed = await options?.onPayload?.(payload, model);
			// 与产品记录 logical body 的位置一致：取本次回调实际交给 SDK 的最终载荷。
			capture(JSON.parse(JSON.stringify(transformed ?? payload)));
			return transformed;
		},
	});
	return {
		...provider,
		stream: (model, context, options) => provider.stream(model, context, optionsWithCapture(options)),
		streamSimple: (model, context, options) => provider.streamSimple(model, context, optionsWithCapture(options)),
	};
}

function pairedProviders(capture: (body: unknown) => void): Provider[] {
	const completionsModel: Model<Api> = {
		id: 'gpt-completions', name: 'GPT Completions', provider: 'fixture-openai',
		api: 'openai-completions', baseUrl: 'https://openai.fixture.invalid/v1',
		reasoning: false, input: ['text', 'image'],
		cost: { input: 2, output: 8, cacheRead: 0.2, cacheWrite: 0 },
		contextWindow: 128_000, maxTokens: 4096,
	};
	const responsesModel: Model<Api> = {
		id: 'gpt-responses', name: 'GPT Responses', provider: 'fixture-openai',
		api: 'openai-responses', baseUrl: 'https://openai.fixture.invalid/v1',
		reasoning: false, input: ['text', 'image'],
		cost: { input: 2, output: 8, cacheRead: 0.2, cacheWrite: 0 },
		contextWindow: 128_000, maxTokens: 4096,
	};
	const openAi = createProvider({
		id: 'fixture-openai', name: 'Fixture OpenAI', baseUrl: 'https://openai.fixture.invalid/v1',
		auth: { apiKey: { name: 'Key', resolve: async () => ({ auth: { apiKey: 'sk-oai-fixture-secret-key' } }) } },
		models: [completionsModel, responsesModel],
		api: { 'openai-completions': openaiCompletions, 'openai-responses': openaiResponses },
	});
	return [capturePayload(anthropicProvider(), capture), capturePayload(openAi, capture)];
}

export function createPairedHost(app: App, transcriptDir: string, opts: PairedHostOptions) {
	const transport: Transport = { fetch: opts.fetch, configure() {}, logs: () => [] };
	const models = createModelService(fixtureCredentials, transport, {
		additionalProviders: pairedProviders(opts.onLogicalBody),
		promptCache: () => opts.settings.promptCache,
		runtimeInstanceId: opts.bootId,
		...(opts.buildId && { buildId: opts.buildId }),
	});
	const registry = createToolLayer(undefined, undefined, undefined, undefined, app).registry;
	const coordinator = createModelCoordinator(models, createContextBuilder(registry, app));
	const toolCoordinator = createToolCoordinator(app, createToolExecutor(registry));
	const bind = bindAgent(createAgentLoop(coordinator, toolCoordinator));
	const runtime: RuntimeLayer = {
		newState: createRunState,
		models: coordinator,
		tools: toolCoordinator,
		createAgent: bind,
	};
	const store = createConversationStore(transcriptDir, undefined, undefined, undefined, true);
	const sessions = createSessionController(app, opts.settings, runtime, store, undefined, models);
	return { settings: opts.settings, models, store, sessions };
}

export async function readPairedLog(transcriptDir: string, conversationId: string): Promise<ConversationEntry[]> {
	const raw = await readFile(join(transcriptDir, conversationId, `${conversationId}.jsonl`), 'utf8');
	return raw.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as ConversationEntry);
}

const serialize = (value: unknown): string => JSON.stringify(value, (key: string, item: unknown): unknown => key === 'cache_control' ? undefined : item);
export const digest = (value: unknown): string => createHash('sha256').update(serialize(value) ?? 'null').digest('hex');
export const messageList = (body: Record<string, unknown>): unknown[] => {
	const value = body.messages ?? body.input;
	return Array.isArray(value) ? value : [];
};

/** Claude 可能因断点把单文本字符串包成单元素文本块；只统一这一种等价表示。 */
const canonicalTextMessage = (message: unknown): unknown => {
	const value = (message as { content?: unknown } | undefined)?.content;
	if (!Array.isArray(value) || value.length !== 1) return message;
	const block = value[0] as { type?: unknown; text?: unknown; [key: string]: unknown } | undefined;
	if (block?.type !== 'text' || typeof block.text !== 'string'
		|| Object.keys(block).some((key) => !['type', 'text', 'cache_control'].includes(key))) return message;
	return { ...(message as object), content: block.text };
};

export const pairedMessageDigest = (message: unknown): string => digest(canonicalTextMessage(message));

export interface PairedLogicalSummary {
	system: string;
	tools: string;
	history: string[];
	settings: string;
	key: string | undefined;
}

export function slimPairedBody(body: Record<string, unknown>, exclude: readonly string[] = []): PairedLogicalSummary {
	const ignored = new Set(['messages', 'input', 'tools', 'instructions', 'system', 'thread', ...exclude]);
	const settings = Object.fromEntries(Object.entries(body).filter(([key]) => !ignored.has(key)));
	return {
		system: digest(body.system ?? body.instructions),
		tools: digest(body.tools),
		history: messageList(body).map((message) => digest(canonicalTextMessage(message))),
		settings: digest(settings),
		key: typeof body.prompt_cache_key === 'string' ? body.prompt_cache_key : undefined,
	};
}

export function pairedStrings(value: unknown, out: string[] = []): string[] {
	if (typeof value === 'string') out.push(value);
	else if (Array.isArray(value)) for (const item of value) pairedStrings(item, out);
	else if (value && typeof value === 'object') for (const item of Object.values(value)) pairedStrings(item, out);
	return out;
}

export function pairedToolNames(body: Record<string, unknown>): string[] {
	const tools = Array.isArray(body.tools) ? body.tools : [];
	return tools.flatMap((tool) => {
		if (!tool || typeof tool !== 'object') return [];
		const item = tool as { name?: unknown; function?: { name?: unknown } };
		const name = typeof item.name === 'string' ? item.name : item.function?.name;
		return typeof name === 'string' ? [name] : [];
	});
}

export function pairedSse(text: string): string {
	const events = [
		{ type: 'message_start', message: { id: 'msg_fixture', type: 'message', role: 'assistant', model: 'claude', content: [],
			stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } },
		{ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
		{ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
		{ type: 'content_block_stop', index: 0 },
		{ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 2 } },
		{ type: 'message_stop' },
	];
	return events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');
}

export function pairedReadToolSse(count: number): string {
	const blocks = pairedSse('ok').split('\n\n');
	const frames = [blocks[0]!];
	for (let index = 0; index < count; index++) {
		for (const frame of blocks.slice(1, 4)) {
			const [first, data] = frame.split('\n');
			const event = JSON.parse((data ?? '').slice(6)) as { type?: string; index?: number; content_block?: unknown; delta?: unknown };
			event.index = index;
			if (event.type === 'content_block_start') event.content_block = { type: 'tool_use', id: `read-${index}`, name: 'Read', input: {} };
			if (event.type === 'content_block_delta') event.delta = { type: 'input_json_delta', partial_json: JSON.stringify({ file_path: `synthetic${index}.md` }) };
			frames.push(`${first}\ndata: ${JSON.stringify(event)}`);
		}
	}
	return [...frames, ...blocks.slice(4)].join('\n\n').replace('"end_turn"', '"tool_use"');
}

export function pairedOpenAiResponsesSse(text: string): Response {
	const events = [
		{ type: 'response.created', response: { id: 'resp_fixture', status: 'in_progress' } },
		{ type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'msg_fixture', role: 'assistant', status: 'in_progress', content: [] } },
		{ type: 'response.content_part.added', item_id: 'msg_fixture', output_index: 0, content_index: 0, part: { type: 'output_text', text: '' } },
		{ type: 'response.output_text.delta', item_id: 'msg_fixture', output_index: 0, content_index: 0, delta: text },
		{ type: 'response.output_text.done', item_id: 'msg_fixture', output_index: 0, content_index: 0, text },
		{ type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'msg_fixture', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text }] } },
		{ type: 'response.completed', response: { id: 'resp_fixture', status: 'completed',
			usage: { input_tokens: 120, output_tokens: 5, total_tokens: 125, input_tokens_details: { cached_tokens: 0 } } } },
	];
	return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), {
		status: 200, headers: { 'content-type': 'text/event-stream' },
	});
}

export function pairedOpenAiCompletionsSse(text: string): Response {
	const chunks = [
		{ id: 'chatcmpl-fixture', object: 'chat.completion.chunk', created: 1, model: 'gpt-fixture',
			choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] },
		{ id: 'chatcmpl-fixture', object: 'chat.completion.chunk', created: 1, model: 'gpt-fixture',
			choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
			usage: { prompt_tokens: 120, completion_tokens: 5, total_tokens: 125, prompt_tokens_details: { cached_tokens: 0 } } },
	];
	return new Response(chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n', {
		status: 200, headers: { 'content-type': 'text/event-stream' },
	});
}

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { App } from 'obsidian';
import { createProvider, type Api, type Model, type Provider } from '@earendil-works/pi-ai';
import * as anthropicMessages from '@earendil-works/pi-ai/api/anthropic-messages';
import * as openaiResponses from '@earendil-works/pi-ai/api/openai-responses';
import { createModelService, verifyMemoryV2WirePayload } from '../../communication/providers';
import { createContextBuilder } from '../../orchestration/context/contextBuilder';
import { createSessionController } from '../../orchestration/sessionController';
import { normalizeSettings } from '../../orchestration/settings/defaults';
import { createConversationStore } from '../../orchestration/storage/conversationStore';
import { createMemoryV2Service, type MemoryV2Service } from '../../orchestration/memoryV2/service';
import { createToolRegistry } from '../../tools';
import { createToolExecutor } from '../../tools/executor';
import { readTools } from '../../tools/readTools';
import { createToolCoordinator } from '../../runtime/toolCoordinator';
import type { ConversationEntry, ConversationStore, CredentialStore, ModelRequest, ModelResponse, ModelStream, RuntimeLayer, Transport } from '../../types';
import { emptyModelResponse, fakeStream, fixture } from './agentFixture';
import { pairedOpenAiResponsesSse, pairedSse } from './pairedRestartFixture';
import { createAgentLoop } from '../agentLoop';
import { bindAgent } from '../createAgent';
import { createModelCoordinator } from '../modelCoordinator';
import { createRunState } from '../runState';

const RESPONSES_BASE = 'https://responses.fixture.invalid/v1';
const RECIPIENT_RESPONSES = {
	providerId: 'fixture-responses', model: 'gpt-responses', protocol: 'openai-responses',
	baseUrl: RESPONSES_BASE, fingerprint: 'fp-responses-fixture',
};
const RECIPIENT_COMPLETIONS = {
	providerId: 'fixture-openai', model: 'gpt-completions', protocol: 'openai-completions',
	baseUrl: 'https://openai.fixture.invalid/v1', fingerprint: 'fp-openai-fixture',
};
const ADDRESS = 'https://openai.fixture.invalid/v1/chat';

const fixtureCredentials: CredentialStore = {
	read: async () => ({ type: 'api_key', key: 'fixture-key' }),
	readSecret: async () => ({ type: 'api_key', key: 'fixture-key' }),
	list: async () => [],
	modify: async () => undefined,
	delete: async () => {},
};

function fixtureResponsesProvider(apiModule: unknown = openaiResponses): Provider {
	const model: Model<Api> = {
		id: 'gpt-responses', name: 'GPT Responses', provider: 'fixture-responses',
		api: 'openai-responses', baseUrl: RESPONSES_BASE,
		reasoning: false, input: ['text', 'image'],
		cost: { input: 2, output: 8, cacheRead: 0.2, cacheWrite: 0 },
		contextWindow: 128_000, maxTokens: 4096,
	};
	return createProvider({
		id: 'fixture-responses', name: 'Fixture OpenAI Responses', baseUrl: RESPONSES_BASE,
		auth: { apiKey: { name: 'Key', resolve: async () => ({ auth: { apiKey: 'sk-resp-fixture-key' } }) } },
		models: [model],
		api: { 'openai-responses': apiModule as never },
	});
}

function threadedAnthropicProvider(apiModule: unknown = anthropicMessages, warming = false): Provider {
	const model: Model<Api> = {
		id: 'claude-threaded', name: 'Claude Threaded Fixture', provider: 'fixture-threaded-anthropic',
		api: 'anthropic-messages', baseUrl: 'https://threaded.fixture.invalid',
		reasoning: false, input: ['text', 'image'],
		cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
		contextWindow: 200_000, maxTokens: 8192,
		compat: { supportsMessageThreads: true },
		...(warming ? { promptCache: { short: 11, long: 3600 } } : {}),
	};
	return createProvider({
		id: 'fixture-threaded-anthropic', name: 'Fixture Threaded Anthropic', baseUrl: 'https://threaded.fixture.invalid',
		auth: { apiKey: { name: 'Key', resolve: async () => ({ auth: { apiKey: 'sk-ant-thread-fixture-key' } }) } },
		models: [model],
		api: { 'anthropic-messages': apiModule as never },
	});
}

function warmingSse(text: string, id = 'msg_warm'): Response {
	const events = [
		{ type: 'message_start', message: { id, type: 'message', role: 'assistant', model: 'claude-threaded', content: [], stop_reason: null, stop_sequence: null,
			usage: { input_tokens: 300_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 } } },
		{ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
		{ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
		{ type: 'content_block_stop', index: 0 },
		{ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 8 } },
		{ type: 'message_stop' },
	];
	return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), {
		status: 200, headers: { 'content-type': 'text/event-stream' },
	});
}

function anthropicToolSse(id: string, messageId: string, name: string, input: Record<string, unknown>): Response {
	const events = [
		{ type: 'message_start', message: { id: messageId, type: 'message', role: 'assistant', model: 'claude-threaded', content: [],
			stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } },
		{ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id, name, input: {} } },
		{ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } },
		{ type: 'content_block_stop', index: 0 },
		{ type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 2 } },
		{ type: 'message_stop' },
	];
	return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), {
		status: 200, headers: { 'content-type': 'text/event-stream' },
	});
}

function openAiResponsesToolSse(responseId: string, callId: string, name: string, args: Record<string, unknown>): Response {
	const jsonArgs = JSON.stringify(args);
	const item = { type: 'function_call', id: `fc_${callId}`, call_id: callId, name, arguments: jsonArgs, status: 'completed' };
	const events = [
		{ type: 'response.created', response: { id: responseId, status: 'in_progress' } },
		{ type: 'response.output_item.added', output_index: 0, item: { ...item, arguments: '', status: 'in_progress' } },
		{ type: 'response.function_call_arguments.delta', item_id: item.id, output_index: 0, delta: jsonArgs },
		{ type: 'response.function_call_arguments.done', item_id: item.id, output_index: 0, arguments: jsonArgs },
		{ type: 'response.output_item.done', output_index: 0, item },
		{ type: 'response.completed', response: { id: responseId, status: 'completed',
			usage: { input_tokens: 100, output_tokens: 12, total_tokens: 112, input_tokens_details: { cached_tokens: 0 } } } },
	];
	return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), {
		status: 200, headers: { 'content-type': 'text/event-stream' },
	});
}

function wrappedResponses(mutate: (payload: Record<string, unknown>, callIndex: number) => void): unknown {
	let callIndex = 0;
	const wrapOptions = (options: Record<string, unknown> | undefined) => {
		const originalFetch = options?.fetch as typeof fetch | undefined;
		if (!originalFetch) return options;
		const fetchImpl: typeof fetch = async (input, init) => {
			let bodyInit = init?.body;
			if (typeof bodyInit === 'string') {
				const parsed = JSON.parse(bodyInit) as Record<string, unknown>;
				mutate(parsed, callIndex++);
				bodyInit = JSON.stringify(parsed);
			}
			return originalFetch(input, { ...init, body: bodyInit });
		};
		return { ...options, fetch: fetchImpl };
	};
	return {
		...openaiResponses,
		stream(model: unknown, context: unknown, options: Record<string, unknown>) {
			return (openaiResponses.stream as unknown as (m: unknown, c: unknown, o: unknown) => unknown)(model, context, wrapOptions(options));
		},
		streamSimple(model: unknown, context: unknown, options: Record<string, unknown>) {
			return (openaiResponses.streamSimple as unknown as (m: unknown, c: unknown, o: unknown) => unknown)(model, context, wrapOptions(options));
		},
	};
}

function wrappedAnthropic(mutate: (payload: Record<string, unknown>) => void): unknown {
	const wrapOptions = (options: Record<string, unknown> | undefined) => {
		const originalFetch = options?.fetch as typeof fetch | undefined;
		if (!originalFetch) return options;
		const fetchImpl: typeof fetch = async (input, init) => {
			let bodyInit = init?.body;
			if (typeof bodyInit === 'string') {
				const parsed = JSON.parse(bodyInit) as Record<string, unknown>;
				mutate(parsed);
				bodyInit = JSON.stringify(parsed);
			}
			return originalFetch(input, { ...init, body: bodyInit });
		};
		return { ...options, fetch: fetchImpl };
	};
	return {
		...anthropicMessages,
		stream(model: unknown, context: unknown, options: Record<string, unknown>) {
			return (anthropicMessages.stream as unknown as (m: unknown, c: unknown, o: unknown) => unknown)(model, context, wrapOptions(options));
		},
		streamSimple(model: unknown, context: unknown, options: Record<string, unknown>) {
			return (anthropicMessages.streamSimple as unknown as (m: unknown, c: unknown, o: unknown) => unknown)(model, context, wrapOptions(options));
		},
	};
}

function parseBody(init?: RequestInit): Record<string, unknown> {
	const raw = typeof init?.body === 'string' ? init.body : init?.body instanceof Uint8Array ? Buffer.from(init.body).toString('utf8') : '{}';
	return JSON.parse(raw) as Record<string, unknown>;
}

function memoryContext(cwd: string, conversationId = cwd, recipient = RECIPIENT_RESPONSES, extra: Record<string, unknown> = {}) {
	return {
		actor: '', entry: 'agent' as const, workspace: { mode: 'vault' as const, path: cwd },
		conversationId, taskId: 'task-setup', targetVersion: 'tv-setup', recipient, ...extra,
	};
}

async function allTranscriptText(directory: string, conversationId: string): Promise<string> {
	const names = await readdir(directory, { recursive: true }).catch(() => []) as string[];
	let text = '';
	for (const file of names.filter(name => name.includes(conversationId) && name.endsWith('.jsonl'))) text += await readFile(join(directory, file), 'utf8');
	return text;
}

async function writeVaultNote(app: App, cwd: string): Promise<void> {
	await writeFile(join(cwd, 'note.md'), '# 模拟笔记\n第一行正文\n');
	(app.vault as unknown as Record<string, unknown>).getFileByPath = (path: string) => existsSync(join(cwd, path)) ? { path } : null;
	(app.vault as unknown as Record<string, unknown>).read = async (file: { path: string }) => readFile(join(cwd, file.path), 'utf8');
}

async function seedReceiptConversation(store: ConversationStore, vault: string, conversationId: string, taskId: string, instruction: string): Promise<void> {
	const entries: ConversationEntry[] = [
		{
			type: 'start',
			task: {
				id: taskId, status: 'pending', createdAt: 1, updatedAt: 1,
				request: { conversationId, instruction, refs: [], workspace: { mode: 'vault', path: vault } },
			},
			model: { providerId: 'p', model: 'm' },
		},
		{
			type: 'messages', taskId,
			messages: [
				{ role: 'user', content: instruction },
				{ role: 'assistant', content: '', toolCalls: [{ id: 'call-1', name: 'Bash', input: { command: 'npm test' } }] },
				{ role: 'tool', toolCallId: 'call-1', toolName: 'Bash', content: '9 tests passed', isError: false, shellStatus: 'success' },
				{ role: 'assistant', content: '已完成。' },
			],
		},
		{ type: 'finish', taskId, status: 'done', turn: 1, finishedAt: 20 },
	];
	await store.append(conversationId, entries);
}

async function openProtocolVault(t: TestContext, options: {
	suffix: string;
	providerId: string;
	modelId: string;
	provider: Provider;
	fetchImpl: typeof fetch;
	warming?: boolean;
}) {
	const f = await fixture(t);
	await writeVaultNote(f.app, f.cwd);
	const transcripts = join(f.cwd, 'transcripts-' + options.suffix);
	await mkdir(transcripts, { recursive: true });
	const store = createConversationStore(transcripts);
	const memory = createMemoryV2Service({ vaultRoot: f.cwd, ownerContext: '', deviceBinding: '', conversations: store });
	t.after(() => memory.dispose().catch(() => undefined));
	await memory.updateLibrarySettings({ actor: '' }, { masterEnabled: true, residentBudgetTokens: 20_000, recallBudgetTokens: 20_000, recallLimit: 10 });
	const settings = normalizeSettings({
		providerId: options.providerId, model: options.modelId, providerModels: { [options.providerId]: [options.modelId] },
	});
	settings.memoryV2 = { runtime: 'v2' };
	settings.memory = { enabled: false };
	if (options.warming) settings.promptCache = { retention: 'short', warming: true };
	const transport: Transport = { fetch: options.fetchImpl, configure() {}, logs: () => [] };
	const models = createModelService(fixtureCredentials, transport, {
		additionalProviders: [options.provider],
		promptCache: () => settings.promptCache,
		runtimeInstanceId: 's3-fix4-' + options.suffix,
	});
	const registry = createToolRegistry([readTools]);
	const coordinator = createModelCoordinator(models, createContextBuilder(registry, f.app));
	const tools = createToolCoordinator(f.app, createToolExecutor(registry));
	const runtime: RuntimeLayer = {
		newState: createRunState, tools, models: coordinator,
		createAgent: bindAgent(createAgentLoop(coordinator, tools)),
	};
	const sessions = createSessionController(f.app, settings, runtime, store, undefined, models, undefined, undefined,
		undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, memory);
	t.after(() => sessions.dispose());
	return { app: f.app, cwd: f.cwd, transcripts, store, memory, settings, sessions, models };
}

function openFakeHost(t: TestContext, app: App, cwd: string, memory: MemoryV2Service, store: ConversationStore, steps: (string | ModelResponse)[]) {
	const settings = normalizeSettings(null);
	settings.providerId = 'fixture-openai';
	settings.model = 'gpt-completions';
	settings.memoryV2 = { runtime: 'v2' };
	settings.memory = { enabled: false };
	const registry = createToolRegistry([readTools]);
	const requests: ModelRequest[] = [];
	const queue = [...steps];
	const stream = (request: ModelRequest): ModelStream => {
		const response = Promise.resolve().then(async () => {
			await request.beforeSend?.(ADDRESS);
			await request.onTransmission?.(ADDRESS);
			await request.onDispatch?.(ADDRESS, 0);
			requests.push(request);
			const step = queue.shift();
			if (step === undefined) throw new Error('意外的模型请求');
			return typeof step === 'string' ? emptyModelResponse(step) : step;
		});
		return {
			async *[Symbol.asyncIterator]() { yield* fakeStream(await response, request.signal); },
			result: () => response,
			cancel() {},
		};
	};
	const coordinator = createModelCoordinator({
		stream, tracksDispatch: true as const,
		contextLimits: () => ({ contextWindow: 128_000, maxTokens: 8_192 }),
	}, createContextBuilder(registry, app));
	const tools = createToolCoordinator(app, createToolExecutor(registry));
	const runtime: RuntimeLayer = {
		newState: createRunState, tools, models: coordinator,
		createAgent: bindAgent(createAgentLoop(coordinator, tools)),
	};
	const models = {
		...coordinator,
		modelConnection: (providerId: string, model: string) => ({
			api: 'openai-completions', baseUrl: 'https://openai.fixture.invalid/v1', providerId, model, source: 'configured' as const,
		}),
	} as never;
	const sessions = createSessionController(app, settings, runtime, store, undefined, models, undefined, undefined,
		undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, memory);
	t.after(() => sessions.dispose());
	return { requests, sessions };
}

const waitFor = async (predicate: () => boolean, limit = 8_000) => {
	for (let index = 0; index < limit; index++) {
		if (predicate()) return true;
		await new Promise<void>(resolve => setImmediate(resolve));
	}
	return predicate();
};

void test('S3-FIX4-WIRING 1：真实会话派发前第二次来源回调新建冲突首轮即剔除；保温复核亦取消', async t => {
	// (a) 真实会话：prepare 完成后，派发前第二次 authorizeSource 回调新建冲突并等待写入成功，首轮与次轮均 0 条包含原条目。
	const f = await fixture(t);
	await writeVaultNote(f.app, f.cwd);
	const transcripts = join(f.cwd, 'transcripts-fix4-conflict-dispatch');
	const store = createConversationStore(transcripts);
	const conversationId = 'conv-fix4-dispatch-conflict';
	const taskId = 'task-fix4-dispatch-conflict';
	await seedReceiptConversation(store, f.cwd, conversationId, taskId, '执行虚构验证并记录来源');
	let armed = false;
	let validateAuthCalls = 0;
	let expId = '';
	let rivalId = '';
	const expText = '派发冲突经验 S3-FIX4-CONFLICT-EXP：仅采用方案甲。';
	const rivalText = '派发冲突对端 S3-FIX4-CONFLICT-RIVAL：仅采用方案乙。';
	const ctx = memoryContext(f.cwd, conversationId, RECIPIENT_COMPLETIONS, { taskId, targetVersion: 'tv-fix4-dispatch' });
	const service = createMemoryV2Service({
		vaultRoot: f.cwd, ownerContext: '', deviceBinding: '', conversations: store,
		authorizeSource: async () => {
			if (armed) {
				validateAuthCalls += 1;
				if (validateAuthCalls === 2) {
					armed = false;
					await service.addRelation(ctx, { fromId: expId, toId: rivalId, kind: 'conflict' });
				}
			}
			return { allowed: true };
		},
	});
	t.after(() => service.dispose().catch(() => undefined));
	await service.updateLibrarySettings({ actor: '' }, { masterEnabled: true, residentBudgetTokens: 20_000, recallBudgetTokens: 20_000, recallLimit: 10 });
	const receipt = await service.createSource(ctx, { kind: 'receipt', conversationId, taskId, callId: 'call-1' });
	const exp = await service.createRecord(ctx, {
		summary: expText, kind: 'experience', evidenceKind: 'verified', sourceIds: [receipt.id], scopeType: 'workspace',
	});
	const rival = await service.createRecord(ctx, {
		summary: rivalText, kind: 'cognition', evidenceKind: 'manual', scopeType: 'workspace',
	});
	expId = exp.record.id;
	rivalId = rival.record.id;
	let armedOnce = false;
	// eslint-disable-next-line @typescript-eslint/unbound-method -- 包装准备钩子以在首次派发前复核期间建立冲突，仍通过原服务对象调用
	const originalPrepare = service.quickPrepare;
	service.quickPrepare = async (...args) => {
		const res = await originalPrepare.apply(service, args);
		if (!armedOnce && res.recallCards.some(card => card.recordId === expId)) {
			armedOnce = true;
			validateAuthCalls = 0;
			armed = true;
		}
		return res;
	};
	const host = openFakeHost(t, f.app, f.cwd, service, store, ['首轮答复。', '次轮答复。']);
	const id = await host.sessions.createConversation();
	const run1 = await host.sessions.submit({ conversationId: id, instruction: '派发冲突经验 方案甲', refs: [] },
		{}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(run1.status, 'done', run1.error);
	const run2 = await host.sessions.submit({ conversationId: id, instruction: '派发冲突经验 方案甲', refs: [] },
		{}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(run2.status, 'done', run2.error);
	assert.equal(host.requests.length, 2, '两轮各实际发送一次请求');
	for (let index = 0; index < host.requests.length; index++) {
		const text = host.requests[index]!.messages.map(message => `${message.content}\n${(message.promptSections ?? []).map(section => section.text).join('\n')}`).join('\n');
		assert.equal(text.includes(expText), false, `第 ${index + 1} 轮不得发送已在末次回调中冲突落败的条目`);
	}
	const log = await allTranscriptText(transcripts, id);
	assert.equal(log.includes(expText), false);

	// (b) 保温复核期间在第二次来源回调中新建冲突关系：必须取消保温且不发保温网络请求。
	t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
	const bodies: Record<string, unknown>[] = [];
	const f2 = await fixture(t);
	await writeVaultNote(f2.app, f2.cwd);
	const store2 = createConversationStore(join(f2.cwd, 'transcripts-fix4-warm-conflict'));
	const conv2 = 'conv-fix4-warm-conflict';
	const task2 = 'task-fix4-warm-conflict';
	await seedReceiptConversation(store2, f2.cwd, conv2, task2, '执行虚构验证并记录来源');
	let warmArmed = false;
	let warmCalls = 0;
	let warmExpId = '';
	let warmRivalId = '';
	const warmCtx = memoryContext(f2.cwd, conv2, {
		providerId: 'fixture-threaded-anthropic', model: 'claude-threaded', protocol: 'anthropic-messages',
		baseUrl: 'https://threaded.fixture.invalid', fingerprint: 'fp-warm',
	}, { taskId: task2, targetVersion: 'tv-fix4-warm' });
	const warmService = createMemoryV2Service({
		vaultRoot: f2.cwd, ownerContext: '', deviceBinding: '', conversations: store2,
		authorizeSource: async () => {
			if (warmArmed) {
				warmCalls += 1;
				if (warmCalls === 2) {
					warmArmed = false;
					await warmService.addRelation(warmCtx, { fromId: warmExpId, toId: warmRivalId, kind: 'conflict' });
				}
			}
			return { allowed: true };
		},
	});
	t.after(() => warmService.dispose().catch(() => undefined));
	await warmService.updateLibrarySettings({ actor: '' }, { masterEnabled: true, residentBudgetTokens: 20_000, recallBudgetTokens: 20_000, recallLimit: 10 });
	const warmReceipt = await warmService.createSource(warmCtx, { kind: 'receipt', conversationId: conv2, taskId: task2, callId: 'call-1' });
	const warmExp = await warmService.createRecord(warmCtx, {
		summary: '保温冲突经验 S3-FIX4-WARM-EXP：发布检查方案甲。', kind: 'experience', evidenceKind: 'verified',
		sourceIds: [warmReceipt.id], scopeType: 'workspace',
	});
	const warmRival = await warmService.createRecord(warmCtx, {
		summary: '保温冲突对端 S3-FIX4-WARM-RIVAL：发布检查方案乙。', kind: 'cognition', evidenceKind: 'manual',
		scopeType: 'workspace',
	});
	warmExpId = warmExp.record.id;
	warmRivalId = warmRival.record.id;
	const settings2 = normalizeSettings({
		providerId: 'fixture-threaded-anthropic', model: 'claude-threaded', providerModels: { 'fixture-threaded-anthropic': ['claude-threaded'] },
	});
	settings2.memoryV2 = { runtime: 'v2' };
	settings2.memory = { enabled: false };
	settings2.promptCache = { retention: 'short', warming: true };
	const transport2: Transport = {
		fetch: async (_input, init) => {
			const body = parseBody(init);
			bodies.push(body);
			return warmingSse(body.max_tokens === 1 ? 'w' : '主回复');
		},
		configure() {}, logs: () => [],
	};
	const models2 = createModelService(fixtureCredentials, transport2, {
		additionalProviders: [threadedAnthropicProvider(anthropicMessages, true)],
		promptCache: () => settings2.promptCache,
		runtimeInstanceId: 's3-fix4-warm-conflict',
	});
	const registry2 = createToolRegistry([readTools]);
	const coordinator2 = createModelCoordinator(models2, createContextBuilder(registry2, f2.app));
	const tools2 = createToolCoordinator(f2.app, createToolExecutor(registry2));
	const runtime2: RuntimeLayer = {
		newState: createRunState, tools: tools2, models: coordinator2,
		createAgent: bindAgent(createAgentLoop(coordinator2, tools2)),
	};
	const sessions2 = createSessionController(f2.app, settings2, runtime2, store2, undefined, models2, undefined, undefined,
		undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, warmService);
	t.after(() => sessions2.dispose());
	const warmId = await sessions2.createConversation();
	const warmFirst = await sessions2.submit({ conversationId: warmId, instruction: '保温冲突经验 发布检查方案甲', refs: [] },
		{}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(warmFirst.status, 'done', warmFirst.error);
	await waitFor(() => models2.cacheWarmingStatus?.().phase === 'scheduled');
	assert.equal(models2.cacheWarmingStatus?.().phase, 'scheduled');
	warmCalls = 0;
	warmArmed = true;
	t.mock.timers.tick(1_500);
	await waitFor(() => Boolean(models2.cacheWarmingStatus?.().lastEvent?.state)
		&& models2.cacheWarmingStatus?.().lastEvent?.state !== 'scheduled');
	assert.equal(bodies.length, 1, '保温复核第二次回调新建冲突后不得发出保温请求');
	assert.equal(models2.cacheWarmingStatus?.().lastEvent?.state, 'cancelled');
	assert.equal(models2.cacheWarmingStatus?.().lastEvent?.reason, 'permission-invalid');
});

void test('S3-FIX4-WIRING 2：远端续接必须具备已授权前缀证明，虚构 previous_response_id 被拒且不虚报交付；合法续接与保温保留', async t => {
	// (a) 审稿复现场景：OpenAI Responses 首轮转换后移除常驻块并注入虚构 previous_response_id，无任何历史响应。
	const forgedCalls: Record<string, unknown>[] = [];
	const forgedPin = '虚构续接常驻 S3-FIX4-FORGED-PIN：发布前先核对风险。';
	const forgedEnv = await openProtocolVault(t, {
		suffix: 'forged-responses', providerId: 'fixture-responses', modelId: 'gpt-responses',
		provider: fixtureResponsesProvider(wrappedResponses((payload) => {
			if (Array.isArray(payload.input)) {
				payload.input = (payload.input as unknown[]).filter(item => !JSON.stringify(item).includes('<resident_memory>'));
			}
			payload.previous_response_id = 'resp_forged_nonexistent_001';
		})),
		fetchImpl: async (_input, init) => {
			forgedCalls.push(parseBody(init));
			return pairedOpenAiResponsesSse('不应发送。');
		},
	});
	await forgedEnv.memory.createRecord(memoryContext(forgedEnv.cwd), {
		summary: forgedPin, conditions: '', scopeType: 'workspace', pinned: true, confirmations: { pin: true }, kind: 'cognition',
	});
	const forgedId = await forgedEnv.sessions.createConversation();
	const forgedRun = await forgedEnv.sessions.submit({ conversationId: forgedId, instruction: '写周报', refs: [] },
		{}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(forgedRun.status, 'failed', '首轮虚构 previous_response_id 移除常驻块必须被拒绝');
	assert.equal(forgedCalls.length, 0, '无法核实的远端续接不得发出实际网络请求');
	const forgedLoaded = await forgedEnv.store.load(forgedId);
	const forgedDeliveries = forgedLoaded.runs.flatMap(run => run.deliveries ?? []).filter(item => item.kind === 'memory-v2' || item.kind === 'memory-v2-attempt');
	assert.equal(forgedDeliveries.length, 0, '被拒请求不得写入包含常驻的选择或派发记录');
	const forgedTranscript = await allTranscriptText(forgedEnv.transcripts, forgedId);
	assert.equal(forgedTranscript.includes(forgedPin), false);

	// (b) 合法 OpenAI Responses 同任务工具往返续接：首轮全量获得 resp_valid_1，次轮引用 resp_valid_1 仅发送后缀并通过核验。
	const validRespBodies: Record<string, unknown>[] = [];
	let validRespTurn = 0;
	const validPin = '合法续接常驻 S3-FIX4-VALID-RESP-PIN：发布前先读笔记。';
	const validRespEnv = await openProtocolVault(t, {
		suffix: 'valid-responses-cont', providerId: 'fixture-responses', modelId: 'gpt-responses',
		provider: fixtureResponsesProvider(wrappedResponses((payload, index) => {
			if (index === 1 && Array.isArray(payload.input)) {
				// 模拟真实 Responses 续接：裁去已确认首轮输入与 function_call，仅发送工具回执后缀并携带首轮真实 response.id。
				const items = payload.input as { type?: string; role?: string }[];
				const outputAt = items.findIndex(item => item.type === 'function_call_output');
				if (outputAt > 0) {
					payload.previous_response_id = 'resp_valid_turn_1';
					payload.input = items.slice(outputAt);
				}
			}
		})),
		fetchImpl: async (_input, init) => {
			validRespBodies.push(parseBody(init));
			validRespTurn += 1;
			if (validRespTurn === 1) return openAiResponsesToolSse('resp_valid_turn_1', 'call_read_1', 'Read', { file_path: 'note.md' });
			return pairedOpenAiResponsesSse('合法续接完成。');
		},
	});
	await validRespEnv.memory.createRecord(memoryContext(validRespEnv.cwd), {
		summary: validPin, conditions: '', scopeType: 'workspace', pinned: true, confirmations: { pin: true }, kind: 'cognition',
	});
	const validRespId = await validRespEnv.sessions.createConversation();
	const validRespRun = await validRespEnv.sessions.submit({ conversationId: validRespId, instruction: '帮我读取 note.md', refs: [] },
		{}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(validRespRun.status, 'done', `合法 Responses 续接应成功完成：${validRespRun.error ?? ''}`);
	assert.equal(validRespBodies.length, 2, '首轮全量 + 次轮合法续接应实际发送两次');
	assert.equal(validRespBodies[0]!.previous_response_id, undefined, '首轮应为完整请求');
	assert.ok(JSON.stringify(validRespBodies[0]!).includes(validPin), '首轮完整请求包含常驻记忆');
	assert.equal(validRespBodies[1]!.previous_response_id, 'resp_valid_turn_1', '次轮应走合法续接');
	assert.equal(JSON.stringify(validRespBodies[1]!.input).includes(validPin), false, '次轮仅发后缀而不重复常驻块');

	// (c) 合法续接场景下，后缀删除本轮必须出现的动态块，或无前缀证明直接续接：均必须拒绝。
	const residentPrompt = '<resident_memory>\n{"items":[{"id":"M1","v":1,"scope":"workspace","text":"常驻","when":"","at":null,"refs":[]}]}\n</resident_memory>';
	const recallPrompt = '<recalled_memory>\n{"items":[{"id":"M2","v":1,"scope":"workspace","text":"动态","when":"","at":null,"refs":[]}]}\n</recalled_memory>';
	const taskPrompt = '写周报';
	assert.throws(() => verifyMemoryV2WirePayload({ residentPrompt, taskPrompt }, {
		previous_response_id: 'resp_forged',
		input: [{ role: 'user', content: [{ type: 'input_text', text: taskPrompt }] }],
	}, 'openai-responses'), /记忆 V2/u, '无已授权前缀证明时不得凭 previous_response_id 允许缺失常驻块');
	assert.throws(() => verifyMemoryV2WirePayload({ residentPrompt, recallPrompt, taskPrompt }, {
		thread: { type: 'continue', previous_message_id: 'msg_forged' },
		messages: [{ role: 'user', content: [{ type: 'text', text: recallPrompt }] }],
	}, 'anthropic-messages'), /记忆 V2/u, '无已授权前缀证明时不得凭 thread.continue 允许缺失常驻块');
	assert.throws(() => verifyMemoryV2WirePayload({ residentPrompt, recallPrompt, taskPrompt }, {
		previous_response_id: 'resp_valid_1',
		input: [{ type: 'function_call_output', call_id: 'call_1', output: 'ok' }],
	}, 'openai-responses', {
		continuationId: 'resp_valid_1',
		verifiedResidentPrompt: residentPrompt,
		verifiedTaskPrompt: taskPrompt,
		residentInPrefix: true,
		taskInPrefix: true,
		recallInPrefix: false,
	}), /记忆 V2/u, '合法续接前缀证明下，位于后缀的动态块仍必须实际出现');
	assert.throws(() => verifyMemoryV2WirePayload({ taskPrompt }, {
		previous_response_id: 'resp_valid_1',
		input: [{ type: 'function_call_output', call_id: 'call_1', output: 'ok' }],
	}, 'openai-responses', {
		continuationId: 'resp_valid_1',
		verifiedResidentPrompt: residentPrompt,
		verifiedTaskPrompt: taskPrompt,
		residentInPrefix: false,
		taskInPrefix: true,
		recallInPrefix: false,
	}), /记忆 V2/u, '已撤销常驻记忆不得通过旧远端续接前缀滞留在服务端上下文');

	// (d) 真实 Anthropic Threads 合法续接；常驻变更后自动退回经验证的完整请求，不泄漏旧常驻。
	const threadBodies: Record<string, unknown>[] = [];
	let threadTurn = 0;
	const threadPin = '线程续接常驻 S3-FIX4-THREAD-PIN：先读 note.md。';
	const threadEnv = await openProtocolVault(t, {
		suffix: 'anthropic-thread-valid', providerId: 'fixture-threaded-anthropic', modelId: 'claude-threaded',
		provider: threadedAnthropicProvider(anthropicMessages, false),
		fetchImpl: async (_input, init) => {
			threadBodies.push(parseBody(init));
			threadTurn += 1;
			if (threadTurn === 1) return anthropicToolSse('tu_1', 'msg_thread_valid_1', 'Read', { file_path: 'note.md' });
			return new Response(pairedSse('线程续接完成。'), { status: 200, headers: { 'content-type': 'text/event-stream' } });
		},
	});
	const threadPinCreated = await threadEnv.memory.createRecord(memoryContext(threadEnv.cwd, 'conv-thread', {
		providerId: 'fixture-threaded-anthropic', model: 'claude-threaded', protocol: 'anthropic-messages',
		baseUrl: 'https://threaded.fixture.invalid', fingerprint: 'fp-thread',
	}), {
		summary: threadPin, conditions: '', scopeType: 'workspace', pinned: true, confirmations: { pin: true }, kind: 'cognition',
	});
	const threadId = await threadEnv.sessions.createConversation();
	const threadRun = await threadEnv.sessions.submit({ conversationId: threadId, instruction: '读 note.md', refs: [] },
		{}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(threadRun.status, 'done', `真实 Anthropic Threads 合法续接应成功：${threadRun.error ?? ''}`);
	assert.equal(threadBodies.length, 2);
	assert.deepEqual(threadBodies[0]!.thread, { type: 'create' });
	assert.deepEqual(threadBodies[1]!.thread, { type: 'continue', previous_message_id: 'msg_thread_valid_1' },
		'真实 Anthropic Threads 同任务工具往返应走合法续接');

	// 停用常驻后再发起新请求：自动退回经验证的完整请求，不继续复用含旧常驻的远端线程。
	await threadEnv.memory.disableRecord(memoryContext(threadEnv.cwd, 'conv-thread', {
		providerId: 'fixture-threaded-anthropic', model: 'claude-threaded', protocol: 'anthropic-messages',
		baseUrl: 'https://threaded.fixture.invalid', fingerprint: 'fp-thread',
	}), { id: threadPinCreated.record.id, expectedVersion: 1 });
	const afterDisableRun = await threadEnv.sessions.submit({ conversationId: threadId, instruction: '总结一下刚才的内容', refs: [] },
		{}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(afterDisableRun.status, 'done', `停用常驻后应自动改发完整请求继续聊天：${afterDisableRun.error ?? ''}`);
	assert.equal(threadBodies.length, 3);
	const thirdThread = threadBodies[2]!.thread as { type?: string } | undefined;
	assert.notEqual(thirdThread?.type, 'continue', '常驻记忆停用后不得继续复用含旧常驻的远端续接');
	assert.equal(JSON.stringify(threadBodies[2]!).includes(threadPin), false, '退回完整请求后不得携带已停用的旧常驻');

	// (e) 保温：正常完整保温成功；保温载荷被注入虚构续接字段移除常驻块时立即取消。
	t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
	const warmOkBodies: Record<string, unknown>[] = [];
	const warmOkPin = '合法保温常驻 S3-FIX4-WARM-OK：发布前先核对风险。';
	const warmOkEnv = await openProtocolVault(t, {
		suffix: 'warm-ok', providerId: 'fixture-threaded-anthropic', modelId: 'claude-threaded',
		provider: threadedAnthropicProvider(anthropicMessages, true),
		fetchImpl: async (_input, init) => {
			const body = parseBody(init);
			warmOkBodies.push(body);
			return warmingSse(body.max_tokens === 1 ? 'w' : '主回复', `msg_warm_ok_${warmOkBodies.length}`);
		},
		warming: true,
	});
	await warmOkEnv.memory.createRecord(memoryContext(warmOkEnv.cwd, 'conv-warm-ok', {
		providerId: 'fixture-threaded-anthropic', model: 'claude-threaded', protocol: 'anthropic-messages',
		baseUrl: 'https://threaded.fixture.invalid', fingerprint: 'fp-warm-ok',
	}), {
		summary: warmOkPin, conditions: '', scopeType: 'workspace', pinned: true, confirmations: { pin: true }, kind: 'cognition',
	});
	const warmOkId = await warmOkEnv.sessions.createConversation();
	const warmOkRun = await warmOkEnv.sessions.submit({ conversationId: warmOkId, instruction: '检查发布风险', refs: [] },
		{}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(warmOkRun.status, 'done', warmOkRun.error);
	await waitFor(() => warmOkEnv.models.cacheWarmingStatus?.().phase === 'scheduled');
	t.mock.timers.tick(1_500);
	await waitFor(() => warmOkBodies.length >= 2 && warmOkEnv.models.cacheWarmingStatus?.().lastEvent?.state === 'warmed');
	assert.equal(warmOkBodies.length, 2, '合法保温必须继续成功');
	assert.equal(warmOkEnv.models.cacheWarmingStatus?.().lastEvent?.state, 'warmed');

	// 保温载荷被注入虚构 thread.continue 移除常驻块：立即取消，不得发出保温请求。
	const warmForgedBodies: Record<string, unknown>[] = [];
	const warmForgedEnv = await openProtocolVault(t, {
		suffix: 'warm-forged', providerId: 'fixture-threaded-anthropic', modelId: 'claude-threaded',
		provider: threadedAnthropicProvider(wrappedAnthropic((payload) => {
			if (payload.max_tokens !== 1) return;
			if (Array.isArray(payload.messages)) {
				payload.messages = (payload.messages as unknown[]).filter(item => !JSON.stringify(item).includes('<resident_memory>'));
			}
			payload.thread = { type: 'continue', previous_message_id: 'msg_warm_forged' };
		}), true),
		fetchImpl: async (_input, init) => {
			const body = parseBody(init);
			warmForgedBodies.push(body);
			return warmingSse(body.max_tokens === 1 ? 'w' : '主回复', `msg_warm_forged_${warmForgedBodies.length}`);
		},
		warming: true,
	});
	await warmForgedEnv.memory.createRecord(memoryContext(warmForgedEnv.cwd, 'conv-warm-forged', {
		providerId: 'fixture-threaded-anthropic', model: 'claude-threaded', protocol: 'anthropic-messages',
		baseUrl: 'https://threaded.fixture.invalid', fingerprint: 'fp-warm-forged',
	}), {
		summary: '保温虚构续接常驻 S3-FIX4-WARM-FORGED：先核对风险。', conditions: '', scopeType: 'workspace',
		pinned: true, confirmations: { pin: true }, kind: 'cognition',
	});
	const warmForgedId = await warmForgedEnv.sessions.createConversation();
	const warmForgedRun = await warmForgedEnv.sessions.submit({ conversationId: warmForgedId, instruction: '检查发布风险', refs: [] },
		{}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(warmForgedRun.status, 'done', warmForgedRun.error);
	await waitFor(() => warmForgedEnv.models.cacheWarmingStatus?.().phase === 'scheduled');
	t.mock.timers.tick(1_500);
	await waitFor(() => Boolean(warmForgedEnv.models.cacheWarmingStatus?.().lastEvent?.state)
		&& warmForgedEnv.models.cacheWarmingStatus?.().lastEvent?.state !== 'scheduled');
	assert.equal(warmForgedBodies.length, 1, '保温载荷伪造续接移除常驻块不得发出保温请求');
	assert.equal(warmForgedEnv.models.cacheWarmingStatus?.().lastEvent?.state, 'cancelled');
	assert.equal(warmForgedEnv.models.cacheWarmingStatus?.().lastEvent?.reason, 'permission-invalid');
});

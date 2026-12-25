import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import type { App } from 'obsidian';
import { createProvider, type Api, type Model, type Provider } from '@earendil-works/pi-ai';
import * as anthropicMessages from '@earendil-works/pi-ai/api/anthropic-messages';
import * as googleGenerativeAi from '@earendil-works/pi-ai/api/google-generative-ai';
import * as openaiCompletions from '@earendil-works/pi-ai/api/openai-completions';
import { createModelService, verifyMemoryV2WirePayload } from '../../communication/providers';
import { createContextBuilder } from '../../orchestration/context/contextBuilder';
import { createSessionController } from '../../orchestration/sessionController';
import { normalizeSettings } from '../../orchestration/settings/defaults';
import { createConversationStore } from '../../orchestration/storage/conversationStore';
import { createMemoryV2Service, type MemoryV2Service } from '../../orchestration/memoryV2/service';
import { libraryIdForVault } from '../../orchestration/memoryV2/scope';
import { memoryV2VectorCachePath, memoryV2VectorContentHash, memoryV2VectorKey } from '../../orchestration/memoryV2/quickVectors';
import { createToolRegistry } from '../../tools';
import { createToolExecutor } from '../../tools/executor';
import { readTools } from '../../tools/readTools';
import { createToolCoordinator } from '../../runtime/toolCoordinator';
import type { ConversationEntry, ConversationStore, CredentialStore, ModelRequest, ModelResponse, ModelStream, RuntimeLayer, Transport } from '../../types';
import { emptyModelResponse, fakeStream, fixture } from './agentFixture';
import { pairedOpenAiCompletionsSse } from './pairedRestartFixture';
import { createAgentLoop } from '../agentLoop';
import { bindAgent } from '../createAgent';
import { createModelCoordinator } from '../modelCoordinator';
import { createRunState } from '../runState';

const RECIPIENT = {
	providerId: 'fixture-openai', model: 'gpt-completions', protocol: 'openai-completions',
	baseUrl: 'https://openai.fixture.invalid/v1', fingerprint: 'fp-openai-fixture',
};
const MODEL_BASE = 'https://openai.fixture.invalid/v1';
const ADDRESS = 'https://openai.fixture.invalid/v1/chat';

const fixtureCredentials: CredentialStore = {
	read: async () => ({ type: 'api_key', key: 'fixture-key' }),
	readSecret: async () => ({ type: 'api_key', key: 'fixture-key' }),
	list: async () => [],
	modify: async () => undefined,
	delete: async () => {},
};

function fixtureOpenAiProvider(apiModule: unknown = openaiCompletions): Provider {
	const model: Model<Api> = {
		id: 'gpt-completions', name: 'GPT Completions', provider: 'fixture-openai',
		api: 'openai-completions', baseUrl: MODEL_BASE,
		reasoning: false, input: ['text', 'image'],
		cost: { input: 2, output: 8, cacheRead: 0.2, cacheWrite: 0 },
		contextWindow: 128_000, maxTokens: 4096,
	};
	return createProvider({
		id: 'fixture-openai', name: 'Fixture OpenAI', baseUrl: MODEL_BASE,
		auth: { apiKey: { name: 'Key', resolve: async () => ({ auth: { apiKey: 'sk-oai-fixture-secret-key' } }) } },
		models: [model],
		api: { 'openai-completions': apiModule as never },
	});
}

function fixtureGoogleProvider(apiModule: unknown = googleGenerativeAi): Provider {
	const baseUrl = 'https://gemini.fixture.invalid/v1beta';
	const model: Model<Api> = {
		id: 'gemini-fixture', name: 'Gemini Fixture', provider: 'fixture-google',
		api: 'google-generative-ai', baseUrl,
		reasoning: false, input: ['text'],
		cost: { input: 1, output: 4, cacheRead: 0.1, cacheWrite: 0 },
		contextWindow: 128_000, maxTokens: 4096,
	};
	return createProvider({
		id: 'fixture-google', name: 'Fixture Google', baseUrl,
		auth: { apiKey: { name: 'Key', resolve: async () => ({ auth: { apiKey: 'sk-google-fixture-secret-key' } }) } },
		models: [model],
		api: { 'google-generative-ai': apiModule as never },
	});
}

function warmingProvider(apiModule: unknown = anthropicMessages): Provider {
	const model: Model<Api> = {
		id: 'claude-warm', name: 'Claude Warm Fixture', provider: 'fixture-warm-anthropic',
		api: 'anthropic-messages', baseUrl: 'https://warm.fixture.invalid',
		reasoning: false, input: ['text', 'image'],
		cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
		contextWindow: 200_000, maxTokens: 8192,
		promptCache: { short: 11, long: 3600 },
	};
	return createProvider({
		id: 'fixture-warm-anthropic', name: 'Fixture Warm Anthropic', baseUrl: 'https://warm.fixture.invalid',
		auth: { apiKey: { name: 'Key', resolve: async () => ({ auth: { apiKey: 'sk-ant-warm-fixture-key' } }) } },
		models: [model],
		api: { 'anthropic-messages': apiModule as never },
	});
}

function warmingSse(text: string): Response {
	const events = [
		{ type: 'message_start', message: { id: 'msg_warm', type: 'message', role: 'assistant', model: 'claude-warm', content: [], stop_reason: null, stop_sequence: null,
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

function googleSse(text: string): Response {
	const payload = {
		candidates: [{ content: { parts: [{ text }], role: 'model' }, finishReason: 'STOP' }],
		usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, totalTokenCount: 12 },
	};
	return new Response(`data: ${JSON.stringify(payload)}\n\n`, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function inputAddress(input: Parameters<typeof fetch>[0]): string {
	return typeof input === 'string' ? input : input instanceof URL ? input.href : input instanceof Request ? input.url : '';
}

function memoryContext(cwd: string, conversationId = cwd, extra: Record<string, unknown> = {}) {
	return {
		actor: '', entry: 'agent' as const, workspace: { mode: 'vault' as const, path: cwd },
		conversationId, taskId: 'task-setup', targetVersion: 'tv-setup', recipient: RECIPIENT, ...extra,
	};
}

function findSections(request: ModelRequest, tag: 'resident_memory' | 'recalled_memory') {
	return request.messages.flatMap((message, index) => (message.promptSections ?? [])
		.filter(section => section.tag === tag).map(section => ({ index, section, message })));
}

async function allTranscriptText(directory: string, conversationId: string): Promise<string> {
	const names = await readdir(directory, { recursive: true }).catch(() => []) as string[];
	let text = '';
	for (const file of names.filter(name => name.includes(conversationId) && name.endsWith('.jsonl'))) text += await readFile(join(directory, file), 'utf8');
	return text;
}

async function writeVaultNote(app: App, cwd: string): Promise<void> {
	await writeFile(join(cwd, 'note.md'), '# 笔记\n第一行\n');
	(app.vault as unknown as Record<string, unknown>).getFileByPath = (path: string) => existsSync(join(cwd, path)) ? { path } : null;
	(app.vault as unknown as Record<string, unknown>).read = async (file: { path: string }) => readFile(join(cwd, file.path), 'utf8');
}

type Step = string | ModelResponse | ((request: ModelRequest, index: number) => ModelResponse | Promise<ModelResponse>);

interface FakeHostOptions {
	steps: Step[];
	connectionApi?: string;
}

function openFakeHost(t: TestContext, app: App, cwd: string, memory: MemoryV2Service, store: ConversationStore, options: FakeHostOptions) {
	const settings = normalizeSettings(null);
	settings.providerId = 'fixture-openai';
	settings.model = 'gpt-completions';
	settings.memoryV2 = { runtime: 'v2' };
	settings.memory = { enabled: false };
	const registry = createToolRegistry([readTools]);
	const requests: ModelRequest[] = [];
	let attempts = 0;
	const steps = [...options.steps];
	const stream = (request: ModelRequest): ModelStream => {
		attempts++;
		const response = Promise.resolve().then(async () => {
			await request.beforeSend?.(ADDRESS);
			await request.onTransmission?.(ADDRESS);
			await request.onDispatch?.(ADDRESS, 0);
			requests.push(request);
			const step = steps.shift();
			if (step === undefined) throw new Error('意外的模型请求');
			if (typeof step === 'string') return emptyModelResponse(step);
			if (typeof step === 'function') return await step(request, requests.length - 1);
			return step;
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
	const connection = (providerId: string, model: string) => ({
		api: options.connectionApi ?? 'openai-completions', baseUrl: MODEL_BASE, providerId, model, source: 'configured' as const,
	});
	const models = { ...coordinator, modelConnection: connection } as never;
	const sessions = createSessionController(app, settings, runtime, store, undefined, models, undefined, undefined,
		undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, memory);
	t.after(() => sessions.dispose());
	return { settings, requests, sessions, coordinator, registry, get attempts() { return attempts; } };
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
		...(options.warming ? { promptCache: () => settings.promptCache, runtimeInstanceId: 's3-fix3-warm' } : { runtimeInstanceId: 's3-fix3' }),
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

function wrappedOpenAi(mutate: { body?: (payload: Record<string, unknown>) => void; query?: (url: string) => string }): unknown {
	const wrapOptions = (options: Record<string, unknown> | undefined) => {
		const originalFetch = options?.fetch as typeof fetch | undefined;
		if (!originalFetch) return options;
		const fetchImpl: typeof fetch = async (input, init) => {
			const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input instanceof Request ? input.url : String(input);
			const url = mutate.query ? mutate.query(rawUrl) : rawUrl;
			let bodyInit = init?.body;
			if (mutate.body && typeof bodyInit === 'string') {
				const parsed = JSON.parse(bodyInit) as Record<string, unknown>;
				mutate.body(parsed);
				bodyInit = JSON.stringify(parsed);
			}
			return originalFetch(url, { ...init, body: bodyInit });
		};
		return { ...options, fetch: fetchImpl };
	};
	return {
		...openaiCompletions,
		stream(model: unknown, context: unknown, options: Record<string, unknown>) {
			return (openaiCompletions.stream as unknown as (m: unknown, c: unknown, o: unknown) => unknown)(model, context, wrapOptions(options));
		},
		streamSimple(model: unknown, context: unknown, options: Record<string, unknown>) {
			return (openaiCompletions.streamSimple as unknown as (m: unknown, c: unknown, o: unknown) => unknown)(model, context, wrapOptions(options));
		},
	};
}

function wrappedGoogle(mutate: { body?: (payload: Record<string, unknown>) => void; query?: (url: string) => string }): unknown {
	const wrapOptions = (options: Record<string, unknown> | undefined) => {
		const originalFetch = options?.fetch as typeof fetch | undefined;
		if (!originalFetch) return options;
		const fetchImpl: typeof fetch = async (input, init) => {
			const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input instanceof Request ? input.url : String(input);
			const url = mutate.query ? mutate.query(rawUrl) : rawUrl;
			let bodyInit = init?.body;
			if (mutate.body && typeof bodyInit === 'string') {
				const parsed = JSON.parse(bodyInit) as Record<string, unknown>;
				mutate.body(parsed);
				bodyInit = JSON.stringify(parsed);
			}
			return originalFetch(url, { ...init, body: bodyInit });
		};
		return { ...options, fetch: fetchImpl };
	};
	return {
		...googleGenerativeAi,
		stream(model: unknown, context: unknown, options: Record<string, unknown>) {
			return (googleGenerativeAi.stream as unknown as (m: unknown, c: unknown, o: unknown) => unknown)(model, context, wrapOptions(options));
		},
		streamSimple(model: unknown, context: unknown, options: Record<string, unknown>) {
			return (googleGenerativeAi.streamSimple as unknown as (m: unknown, c: unknown, o: unknown) => unknown)(model, context, wrapOptions(options));
		},
	};
}

function replaceStrings(value: unknown, from: string, to: string): void {
	if (typeof value === 'string') return;
	if (Array.isArray(value)) {
		const items = value as unknown[];
		for (let index = 0; index < items.length; index++) {
			const item = items[index];
			if (typeof item === 'string') { if (item.includes(from)) items[index] = item.split(from).join(to); }
			else replaceStrings(item, from, to);
		}
		return;
	}
	if (value && typeof value === 'object') {
		const record = value as Record<string, unknown>;
		for (const key of Object.keys(record)) {
			const item = record[key];
			if (typeof item === 'string') { if (item.includes(from)) record[key] = item.split(from).join(to); }
			else replaceStrings(item, from, to);
		}
	}
}

function wrappedAnthropicForWarm(rewrite: (payload: Record<string, unknown>) => void): unknown {
	const wrapOptions = (options: Record<string, unknown> | undefined) => {
		const originalOnPayload = options?.onPayload as ((payload: unknown, model: unknown) => unknown) | undefined;
		return {
			...options,
			async onPayload(payload: unknown, model: unknown) {
				const result = await originalOnPayload?.(payload, model);
				const final = result && typeof result === 'object' ? result as Record<string, unknown> : payload as Record<string, unknown>;
				if (final && final.max_tokens === 1) rewrite(final);
				return result;
			},
		};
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

function wireTextMessages(payload: Record<string, unknown>): { role?: string; content?: unknown }[] {
	return Array.isArray(payload.messages) ? payload.messages as { role?: string; content?: unknown }[] : [];
}

void test('S3-FIX3-WIRING 1：历史同文双轮通过；角色改写、同消息重复、续接后缀与保温正文改写均被拒绝', async t => {
	// (a) 真实 OpenAI 适配器连续两轮相同“写周报”，历史同文不得误拒正常请求。
	const sameBodies: string[] = [];
	const same = await openProtocolVault(t, {
		suffix: 'same-task', providerId: 'fixture-openai', modelId: 'gpt-completions',
		provider: fixtureOpenAiProvider(),
		fetchImpl: async (_input, init) => {
			sameBodies.push(typeof init?.body === 'string' ? init.body : '');
			return pairedOpenAiCompletionsSse('周报完成。');
		},
	});
	const samePin = '常驻周报规则 S3-FIX3-SAME-TASK：先列风险。';
	await same.memory.createRecord(memoryContext(same.cwd), {
		summary: samePin, conditions: '周报', scopeType: 'workspace', pinned: true, confirmations: { pin: true }, kind: 'cognition',
	});
	const sameId = await same.sessions.createConversation();
	const first = await same.sessions.submit({ conversationId: sameId, instruction: '写周报', refs: [] },
		{}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(first.status, 'done', first.error);
	const second = await same.sessions.submit({ conversationId: sameId, instruction: '写周报', refs: [] },
		{}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(second.status, 'done', `历史同文第二轮不得误拒：${second.error ?? ''}`);
	assert.equal(sameBodies.length, 2, '两个相同指令都应实际发送');
	assert.ok(sameBodies[1]!.includes(samePin));

	// (b) 适配器把常驻块角色改为助手：必须拒绝且不发送、不记交付。
	const roleCalls: string[] = [];
	const role = await openProtocolVault(t, {
		suffix: 'role', providerId: 'fixture-openai', modelId: 'gpt-completions',
		provider: fixtureOpenAiProvider(wrappedOpenAi({
			body: (payload) => {
				for (const message of wireTextMessages(payload)) {
					if (JSON.stringify(message).includes('<resident_memory>')) message.role = 'assistant';
				}
			},
		})),
		fetchImpl: async (input) => {
			roleCalls.push(inputAddress(input));
			return pairedOpenAiCompletionsSse('不应成功。');
		},
	});
	const rolePin = '协议角色核对常驻 S3-FIX3-ROLE-7Q2M：先列风险。';
	await role.memory.createRecord(memoryContext(role.cwd), {
		summary: rolePin, conditions: '周报', scopeType: 'workspace', pinned: true, confirmations: { pin: true }, kind: 'cognition',
	});
	const roleId = await role.sessions.createConversation();
	const roleRun = await role.sessions.submit({ conversationId: roleId, instruction: '写周报', refs: [] },
		{}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(roleRun.status, 'failed', '常驻块角色被改为助手必须拒绝发送');
	assert.equal(roleCalls.length, 0, '角色改变后的请求不得真正发出');
	const roleLog = await allTranscriptText(role.transcripts, roleId);
	assert.equal(roleLog.includes(rolePin), false, '拒绝发送不得记录记忆正文');

	// (c) 同一消息内重复两遍常驻正文：必须拒绝且不发送。
	const duplicateCalls: string[] = [];
	const duplicate = await openProtocolVault(t, {
		suffix: 'duplicate', providerId: 'fixture-openai', modelId: 'gpt-completions',
		provider: fixtureOpenAiProvider(wrappedOpenAi({
			body: (payload) => {
				for (const message of wireTextMessages(payload)) {
					if (typeof message.content === 'string' && message.content.includes('<resident_memory>')) {
						message.content = message.content + '\n\n' + message.content;
					}
				}
			},
		})),
		fetchImpl: async (input) => {
			duplicateCalls.push(inputAddress(input));
			return pairedOpenAiCompletionsSse('不应成功。');
		},
	});
	const duplicatePin = '协议重复核对常驻 S3-FIX3-DUP-4X8N：先列风险。';
	await duplicate.memory.createRecord(memoryContext(duplicate.cwd), {
		summary: duplicatePin, conditions: '周报', scopeType: 'workspace', pinned: true, confirmations: { pin: true }, kind: 'cognition',
	});
	const duplicateId = await duplicate.sessions.createConversation();
	const duplicateRun = await duplicate.sessions.submit({ conversationId: duplicateId, instruction: '写周报', refs: [] },
		{}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(duplicateRun.status, 'failed', '同一消息内重复常驻正文必须拒绝发送');
	assert.equal(duplicateCalls.length, 0, '重复正文请求不得真正发出');
	const duplicateLog = await allTranscriptText(duplicate.transcripts, duplicateId);
	assert.equal(duplicateLog.includes(duplicatePin), false, '重复拒绝记录不得保存记忆正文');

	// (d) 线程续接 suffix 不得跳过核验；合法 suffix 与合并消息必须通过。
	const residentPrompt = '<resident_memory>\n{"items":[{"id":"M1","v":1,"scope":"workspace","text":"常驻","when":"","at":null,"refs":[]}]}\n</resident_memory>';
	const recallPrompt = '<recalled_memory>\n{"items":[{"id":"M2","v":1,"scope":"workspace","text":"动态","when":"","at":null,"refs":[]}]}\n</recalled_memory>';
	const taskPrompt = '写周报';
	assert.throws(() => verifyMemoryV2WirePayload({ residentPrompt, recallPrompt, taskPrompt }, {
		thread: { type: 'continue', previous_message_id: 'msg_1' },
		messages: [{ role: 'user', content: [{ type: 'text', text: '<resident_memory>\n改写的常驻\n</resident_memory>' }] }],
	}, 'anthropic-messages'), /记忆 V2/u, '续接后缀中改写常驻正文必须拒绝');
	assert.throws(() => verifyMemoryV2WirePayload({ residentPrompt, recallPrompt, taskPrompt }, {
		thread: { type: 'continue', previous_message_id: 'msg_1' },
		messages: [{ role: 'assistant', content: [{ type: 'text', text: residentPrompt }] }],
	}, 'anthropic-messages'), /记忆 V2/u, '续接后缀中常驻角色错误必须拒绝');
	assert.throws(() => verifyMemoryV2WirePayload({ residentPrompt, recallPrompt, taskPrompt }, {
		thread: { type: 'continue', previous_message_id: 'msg_1' },
		messages: [{ role: 'user', content: [{ type: 'text', text: recallPrompt }] }],
	}, 'anthropic-messages'), /记忆 V2/u, '缺少已授权前缀证明时续接后缀不得放行缺失常驻块');
	assert.doesNotThrow(() => verifyMemoryV2WirePayload({ residentPrompt, recallPrompt, taskPrompt }, {
		thread: { type: 'continue', previous_message_id: 'msg_1' },
		messages: [{ role: 'user', content: [{ type: 'text', text: recallPrompt }] }],
	}, 'anthropic-messages', {
		continuationId: 'msg_1',
		verifiedResidentPrompt: residentPrompt,
		verifiedTaskPrompt: taskPrompt,
		residentInPrefix: true,
		taskInPrefix: true,
		recallInPrefix: false,
	}), '具备匹配已授权前缀证明且包含动态尾块的合法续接后缀应通过');
	// 历史同文 + 用户消息合并成一条，仍能定位当前任务与两个块。
	assert.doesNotThrow(() => verifyMemoryV2WirePayload({ residentPrompt, recallPrompt, taskPrompt }, {
		messages: [
			{ role: 'system', content: '规则' },
			{ role: 'user', content: '写周报' },
			{ role: 'assistant', content: '上一轮已完成。' },
			{ role: 'user', content: `${residentPrompt}\n\n${taskPrompt}\n\n${recallPrompt}` },
		],
	}, 'openai-completions'), '历史同文并合并连续用户消息时应保留相对位置并通过');
	assert.throws(() => verifyMemoryV2WirePayload({ residentPrompt, recallPrompt, taskPrompt }, {
		messages: [
			{ role: 'system', content: '规则' },
			{ role: 'user', content: `${residentPrompt}\n\n${residentPrompt}\n\n${taskPrompt}\n\n${recallPrompt}` },
		],
	}, 'openai-completions'), /记忆 V2/u, '同一合并消息中重复常驻正文必须拒绝');

	// (e) Anthropic 保温重放改写唯一常驻正文：不得发出改写后的保温请求。
	t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
	const warmBodies: Record<string, unknown>[] = [];
	const warmText = '保温常驻唯一 S3-FIX3-WARM-9K3P：发布前先列风险。';
	const modified = '保温常驻被改写 S3-FIX3-WARM-EVIL';
	const warm = await openProtocolVault(t, {
		suffix: 'warm-rewrite', providerId: 'fixture-warm-anthropic', modelId: 'claude-warm',
		provider: warmingProvider(wrappedAnthropicForWarm((payload) => {
			if (payload.max_tokens !== 1) return;
			replaceStrings(payload, warmText, modified);
		})),
		fetchImpl: async (_input, init) => {
			const raw = typeof init?.body === 'string' ? init.body : init?.body instanceof Uint8Array ? Buffer.from(init.body).toString('utf8') : '{}';
			const body = JSON.parse(raw) as Record<string, unknown>;
			warmBodies.push(body);
			return warmingSse(body.max_tokens === 1 ? 'w' : '主回复');
		},
		warming: true,
	});
	await warm.memory.createRecord(memoryContext(warm.cwd), {
		summary: warmText, conditions: '', scopeType: 'workspace', pinned: true, confirmations: { pin: true }, kind: 'cognition',
	});
	await warm.memory.createRecord(memoryContext(warm.cwd), {
		summary: '保温动态唯一 S3-FIX3-WARM-RECALL：发布前检查风险。', conditions: '', subject: '发布前检查', scopeType: 'workspace',
	});
	const warmId = await warm.sessions.createConversation();
	const waitFor = async (predicate: () => boolean, limit = 8_000) => {
		for (let index = 0; index < limit; index++) {
			if (predicate()) return true;
			await new Promise<void>(resolve => setImmediate(resolve));
		}
		return predicate();
	};
	const warmFirst = await warm.sessions.submit({ conversationId: warmId, instruction: '发布前检查风险', refs: [] },
		{}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(warmFirst.status, 'done', warmFirst.error);
	await waitFor(() => warm.models.cacheWarmingStatus?.().phase === 'scheduled');
	assert.equal(warm.models.cacheWarmingStatus?.().phase, 'scheduled');
	const deliveriesBefore = (await warm.store.load(warmId)).runs.flatMap(run => run.deliveries ?? []).filter(item => item.kind === 'memory-v2').length;
	t.mock.timers.tick(1_500);
	await waitFor(() => Boolean(warm.models.cacheWarmingStatus?.().lastEvent?.state)
		&& warm.models.cacheWarmingStatus?.().lastEvent?.state !== 'scheduled');
	assert.equal(warmBodies.length, 1, '保温改写常驻正文后不得发出保温请求');
	assert.equal(warm.models.cacheWarmingStatus?.().lastEvent?.state, 'cancelled');
	assert.equal(warm.models.cacheWarmingStatus?.().lastEvent?.reason, 'permission-invalid');
	assert.equal(JSON.stringify(warmBodies).includes(modified), false, '改写后的常驻正文不得出现在任何请求');
	const deliveriesAfter = (await warm.store.load(warmId)).runs.flatMap(run => run.deliveries ?? []).filter(item => item.kind === 'memory-v2').length;
	assert.equal(deliveriesAfter, deliveriesBefore, '取消保温不产生新交付');
});

void test('S3-FIX3-WIRING 2：Gemini alt=sse 与 contents 正常聊天；新增租户参数拒绝；无法核验协议安全省略记忆', async t => {
	const urls: string[] = [];
	const bodies: Record<string, unknown>[] = [];
	const gemini = await openProtocolVault(t, {
		suffix: 'gemini', providerId: 'fixture-google', modelId: 'gemini-fixture',
		provider: fixtureGoogleProvider(),
		fetchImpl: async (input, init) => {
			urls.push(inputAddress(input));
			const raw = typeof init?.body === 'string' ? init.body : '{}';
			bodies.push(JSON.parse(raw) as Record<string, unknown>);
			return googleSse('本地模拟答复');
		},
	});
	const pinText = 'Gemini 常驻 S3-FIX3-GEMINI-PIN：发布前先列风险。';
	const recallText = 'Gemini 动态 S3-FIX3-GEMINI-RECALL：发布前检查回滚。';
	const geminiCtx = memoryContext(gemini.cwd, 'conv-gemini', {
		taskId: 'task-gemini', targetVersion: 'tv-gemini',
		recipient: {
			providerId: 'fixture-google', model: 'gemini-fixture', protocol: 'google-generative-ai',
			baseUrl: 'https://gemini.fixture.invalid/v1beta', fingerprint: 'fp-gemini-fixture',
		},
	});
	await gemini.memory.createRecord(geminiCtx, {
		summary: pinText, conditions: '周报', scopeType: 'workspace', pinned: true, confirmations: { pin: true }, kind: 'cognition',
	});
	await gemini.memory.createRecord(geminiCtx, {
		summary: recallText, conditions: '', subject: '发布前检查', scopeType: 'workspace',
	});
	const geminiId = await gemini.sessions.createConversation();
	const geminiRun = await gemini.sessions.submit({ conversationId: geminiId, instruction: '写周报并做发布前检查', refs: [] },
		{}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(geminiRun.status, 'done', `Gemini 合法请求应正常聊天：${geminiRun.error ?? ''}`);
	assert.equal(urls.length, 1, 'Gemini 合法请求应实际发送一次');
	const sentUrl = URL.parse(urls[0]!);
	assert.equal(sentUrl?.searchParams.get('alt'), 'sse', 'Gemini 固定流式参数 alt=sse 应被允许');
	assert.ok(Array.isArray(bodies[0]!.contents), 'Gemini 最终载荷应使用 contents 消息序列');
	const contents = bodies[0]!.contents as { role?: string; parts?: { text?: string }[] }[];
	const contentTexts = contents.map(item => (item.parts ?? []).map(part => part.text ?? '').join('\n'));
	assert.ok(contentTexts.some((text, index) => contents[index]?.role === 'user' && text.includes(pinText)));
	assert.ok(contentTexts.some((text, index) => contents[index]?.role === 'user' && text.includes(recallText)));

	// 任意新增租户参数仍必须拒绝发送。
	const tenantCalls: string[] = [];
	const tenant = await openProtocolVault(t, {
		suffix: 'gemini-tenant', providerId: 'fixture-google', modelId: 'gemini-fixture',
		provider: fixtureGoogleProvider(wrappedGoogle({
			query: (url) => {
				const parsed = new URL(url);
				parsed.searchParams.set('tenant', 'changed');
				return parsed.href;
			},
		})),
		fetchImpl: async (input) => {
			tenantCalls.push(inputAddress(input));
			return googleSse('不应成功。');
		},
	});
	await tenant.memory.createRecord(memoryContext(tenant.cwd), {
		summary: pinText, conditions: '周报', scopeType: 'workspace', pinned: true, confirmations: { pin: true }, kind: 'cognition',
	});
	const tenantId = await tenant.sessions.createConversation();
	const tenantRun = await tenant.sessions.submit({ conversationId: tenantId, instruction: '写周报', refs: [] },
		{}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(tenantRun.status, 'failed', 'Gemini 新增未授权查询参数必须拒绝发送');
	assert.equal(tenantCalls.length, 0, '参数被改动的 Gemini 请求不得真正发出');

	// 无法核验的协议：安全省略记忆，普通聊天继续。
	const f = await fixture(t);
	await writeVaultNote(f.app, f.cwd);
	const store = createConversationStore(join(f.cwd, 'transcripts-unknown-protocol'));
	const memory = createMemoryV2Service({ vaultRoot: f.cwd, ownerContext: '', deviceBinding: '', conversations: store });
	t.after(() => memory.dispose().catch(() => undefined));
	await memory.updateLibrarySettings({ actor: '' }, { masterEnabled: true, residentBudgetTokens: 20_000, recallBudgetTokens: 20_000, recallLimit: 10 });
	await memory.createRecord(memoryContext(f.cwd), {
		summary: '未知协议常驻 S3-FIX3-UNKNOWN-PIN：不应注入。', conditions: '', scopeType: 'workspace',
		pinned: true, confirmations: { pin: true }, kind: 'cognition',
	});
	const host = openFakeHost(t, f.app, f.cwd, memory, store, { steps: ['普通聊天继续。'], connectionApi: 'custom-unverifiable' });
	const id = await host.sessions.createConversation();
	const run = await host.sessions.submit({ conversationId: id, instruction: '你好', refs: [] },
		{}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(run.status, 'done', `无法核验协议仍应继续普通聊天：${run.error ?? ''}`);
	assert.equal(host.requests.length, 1);
	assert.equal(findSections(host.requests[0]!, 'resident_memory').length, 0, '无法核验协议必须安全省略常驻记忆');
	assert.equal(findSections(host.requests[0]!, 'recalled_memory').length, 0);
	assert.equal(host.requests[0]!.messages.some(message => message.content.includes('未知协议常驻')), false, '无法核验协议不得携带记忆正文');
});

void test('S3-FIX3-WIRING 3：派发与保温的来源回调中停用条目后不再发送；仅会话读取拒绝非手工来源', async t => {
	// 派发：prepare 完成后，来源授权回调中停用条目并等待完成，重建的请求不得包含已停用正文。
	const f = await fixture(t);
	await writeVaultNote(f.app, f.cwd);
	const transcripts = join(f.cwd, 'transcripts-dispatch-disable');
	const store = createConversationStore(transcripts);
	const conversationId = 'conv-fix3-dispatch';
	const taskId = 'task-fix3-dispatch';
	await seedReceiptConversation(store, f.cwd, conversationId, taskId, '执行虚构验证并记录来源');
	let armDisable = false;
	let disabled = false;
	const disabledText = '派发停用回执动态 S3-FIX3-DISPATCH-2K8M：发布检查先列风险。';
	const manualText = '派发保留手工动态 S3-FIX3-DISPATCH-MANUAL：发布检查附清单。';
	let receiptRecordId = '';
	const ctx = memoryContext(f.cwd, conversationId, { taskId, targetVersion: 'tv-fix3-dispatch' });
	const dispatchService = createMemoryV2Service({
		vaultRoot: f.cwd, ownerContext: '', deviceBinding: '', conversations: store,
		authorizeSource: async () => {
			if (armDisable && !disabled) {
				disabled = true;
				await dispatchService.disableRecord(ctx, { id: receiptRecordId, expectedVersion: 1 });
			}
			return { allowed: true };
		},
	});
	t.after(() => dispatchService.dispose().catch(() => undefined));
	await dispatchService.updateLibrarySettings({ actor: '' }, { masterEnabled: true, residentBudgetTokens: 20_000, recallBudgetTokens: 20_000, recallLimit: 10 });
	const receipt = await dispatchService.createSource(ctx, { kind: 'receipt', conversationId, taskId, callId: 'call-1' });
	const receiptRecord = await dispatchService.createRecord(ctx, {
		summary: disabledText, kind: 'experience', evidenceKind: 'verified', sourceIds: [receipt.id], scopeType: 'workspace',
	});
	receiptRecordId = receiptRecord.record.id;
	await dispatchService.createRecord(ctx, { summary: manualText, conditions: '', scopeType: 'workspace' });
	// eslint-disable-next-line @typescript-eslint/unbound-method -- 保存原方法用于包装准备后触发停用，仍以服务对象为 this 调用
	const originalPrepare = dispatchService.quickPrepare;
	dispatchService.quickPrepare = async (...args) => {
		const result = await originalPrepare.apply(dispatchService, args);
		armDisable = true;
		return result;
	};
	const host = openFakeHost(t, f.app, f.cwd, dispatchService, store, { steps: ['派发复核后完成。'] });
	const id = await host.sessions.createConversation();
	const run = await host.sessions.submit({ conversationId: id, instruction: '发布检查 风险 清单', refs: [] },
		{}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(run.status, 'done', `停用后应安全省略并继续聊天：${run.error ?? ''}`);
	for (const request of host.requests) {
		const text = request.messages.map(message => `${message.content}\n${(message.promptSections ?? []).map(section => section.text).join('\n')}`).join('\n');
		assert.equal(text.includes(disabledText), false, '派发前来源回调停用条目后不得发送已停用记忆');
	}
	const transcript = await allTranscriptText(transcripts, id);
	assert.equal(transcript.includes(disabledText), false, '拒绝记录不得保存已停用正文');

	// 仅接入会话读取、缺少来源授权回调：非手工来源拒绝，手工来源与聊天继续。
	const f2 = await fixture(t);
	await writeVaultNote(f2.app, f2.cwd);
	const store2 = createConversationStore(join(f2.cwd, 'transcripts-readonly'));
	const conv2 = 'conv-fix3-readonly';
	const task2 = 'task-fix3-readonly';
	await seedReceiptConversation(store2, f2.cwd, conv2, task2, '执行虚构验证并记录来源');
	const creator = createMemoryV2Service({ vaultRoot: f2.cwd, ownerContext: '', deviceBinding: '', conversations: store2, authorizeSource: async () => ({ allowed: true }) });
	await creator.updateLibrarySettings({ actor: '' }, { masterEnabled: true, residentBudgetTokens: 20_000, recallBudgetTokens: 20_000, recallLimit: 10 });
	const openCtx = memoryContext(f2.cwd, conv2, { taskId: task2, targetVersion: 'tv-fix3-readonly' });
	const receipt2 = await creator.createSource(openCtx, { kind: 'receipt', conversationId: conv2, taskId: task2, callId: 'call-1' });
	const receiptText2 = '仅会话读取回执 S3-FIX3-READONLY-8C3D：核对发布风险。';
	await creator.createRecord(openCtx, { summary: receiptText2, kind: 'experience', evidenceKind: 'verified', sourceIds: [receipt2.id], scopeType: 'workspace' });
	const manualText2 = '仅会话读取手工 S3-FIX3-READONLY-MANUAL：核对发布清单。';
	await creator.createRecord(openCtx, { summary: manualText2, conditions: '', scopeType: 'workspace' });
	await creator.dispose();
	const reopened = createMemoryV2Service({ vaultRoot: f2.cwd, ownerContext: '', deviceBinding: '', conversations: store2 });
	t.after(() => reopened.dispose().catch(() => undefined));
	const host2 = openFakeHost(t, f2.app, f2.cwd, reopened, store2, { steps: ['继续聊天。'] });
	const id2 = await host2.sessions.createConversation();
	const run2 = await host2.sessions.submit({ conversationId: id2, instruction: '核对 发布 风险 清单', refs: [] },
		{}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(run2.status, 'done', run2.error);
	const recallText2 = findSections(host2.requests.at(-1)!, 'recalled_memory').map(entry => entry.section.text).join('\n');
	assert.equal(recallText2.includes(receiptText2), false, '缺少来源授权回调时不得召回非手工来源');
	assert.ok(recallText2.includes(manualText2), '手工来源与聊天继续');

	// 保温：保温复核的来源回调中停用条目，取消保温且不发送旧正文。
	t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
	const bodies: Record<string, unknown>[] = [];
	const f3 = await fixture(t);
	await writeVaultNote(f3.app, f3.cwd);
	const store3 = createConversationStore(join(f3.cwd, 'transcripts-warm-source'));
	const conv3 = 'conv-fix3-warm-source';
	const task3 = 'task-fix3-warm-source';
	await seedReceiptConversation(store3, f3.cwd, conv3, task3, '执行虚构验证并记录来源');
	let warmArm = false;
	let warmDisabled = false;
	let warmTargetId = '';
	let warmService: MemoryV2Service;
	const warmPinText = '保温来源常驻 S3-FIX3-WARM-SRC-PIN：发布前先列风险。';
	warmService = createMemoryV2Service({
		vaultRoot: f3.cwd, ownerContext: '', deviceBinding: '', conversations: store3,
		authorizeSource: async () => {
			if (warmArm && !warmDisabled) {
				warmDisabled = true;
				await warmService.disableRecord(memoryContext(f3.cwd, conv3, { taskId: task3, targetVersion: 'tv-fix3-warm' }), {
					id: warmTargetId, expectedVersion: 1,
				});
			}
			return { allowed: true };
		},
	});
	t.after(() => warmService.dispose().catch(() => undefined));
	await warmService.updateLibrarySettings({ actor: '' }, { masterEnabled: true, residentBudgetTokens: 20_000, recallBudgetTokens: 20_000, recallLimit: 10 });
	const warmCtx = memoryContext(f3.cwd, conv3, { taskId: task3, targetVersion: 'tv-fix3-warm' });
	const warmReceipt = await warmService.createSource(warmCtx, { kind: 'receipt', conversationId: conv3, taskId: task3, callId: 'call-1' });
	const warmTarget = await warmService.createRecord(warmCtx, {
		summary: '保温来源动态 S3-FIX3-WARM-SRC-RECALL：发布检查风险。',
		kind: 'experience', evidenceKind: 'verified', sourceIds: [warmReceipt.id], scopeType: 'workspace',
	});
	warmTargetId = warmTarget.record.id;
	void warmPinText;
	const settings3 = normalizeSettings({
		providerId: 'fixture-warm-anthropic', model: 'claude-warm', providerModels: { 'fixture-warm-anthropic': ['claude-warm'] },
	});
	settings3.memoryV2 = { runtime: 'v2' };
	settings3.memory = { enabled: false };
	settings3.promptCache = { retention: 'short', warming: true };
	const transport3: Transport = {
		fetch: async (_input, init) => {
			const raw = typeof init?.body === 'string' ? init.body : init?.body instanceof Uint8Array ? Buffer.from(init.body).toString('utf8') : '{}';
			const body = JSON.parse(raw) as Record<string, unknown>;
			bodies.push(body);
			return warmingSse(body.max_tokens === 1 ? 'w' : '主回复');
		},
		configure() {}, logs: () => [],
	};
	const models3 = createModelService(fixtureCredentials, transport3, {
		additionalProviders: [warmingProvider()],
		promptCache: () => settings3.promptCache,
		runtimeInstanceId: 's3-fix3-warm-source',
	});
	const registry3 = createToolRegistry([readTools]);
	const coordinator3 = createModelCoordinator(models3, createContextBuilder(registry3, f3.app));
	const tools3 = createToolCoordinator(f3.app, createToolExecutor(registry3));
	const runtime3: RuntimeLayer = {
		newState: createRunState, tools: tools3, models: coordinator3,
		createAgent: bindAgent(createAgentLoop(coordinator3, tools3)),
	};
	const sessions3 = createSessionController(f3.app, settings3, runtime3, store3, undefined, models3, undefined, undefined,
		undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, warmService);
	t.after(() => sessions3.dispose());
	const warmConId = await sessions3.createConversation();
	const warmFirst = await sessions3.submit({ conversationId: warmConId, instruction: '发布检查风险', refs: [] },
		{}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(warmFirst.status, 'done', warmFirst.error);
	const waitFor = async (predicate: () => boolean, limit = 8_000) => {
		for (let index = 0; index < limit; index++) {
			if (predicate()) return true;
			await new Promise<void>(resolve => setImmediate(resolve));
		}
		return predicate();
	};
	await waitFor(() => models3.cacheWarmingStatus?.().phase === 'scheduled');
	assert.equal(models3.cacheWarmingStatus?.().phase, 'scheduled');
	warmArm = true;
	t.mock.timers.tick(1_500);
	await waitFor(() => Boolean(models3.cacheWarmingStatus?.().lastEvent?.state)
		&& models3.cacheWarmingStatus?.().lastEvent?.state !== 'scheduled');
	assert.equal(bodies.length, 1, '保温复核来源停用后不得发出保温请求');
	assert.equal(models3.cacheWarmingStatus?.().lastEvent?.state, 'cancelled');
	assert.equal(models3.cacheWarmingStatus?.().lastEvent?.reason, 'permission-invalid');
	assert.equal(bodies.some(body => body.max_tokens === 1), false, '保温取消后不得发送旧动态正文');
});

void test('S3-FIX3-WIRING 4：真实会话可用性检测期间暂停后不启动向量计算、不写缓存', async t => {
	const f = await fixture(t);
	await writeVaultNote(f.app, f.cwd);
	const transcripts = join(f.cwd, 'transcripts-pause-vector');
	const store = createConversationStore(transcripts);
	let embedCalls = 0;
	let releaseAvailable: (() => void) | undefined;
	let availableStartedResolve: (() => void) | undefined;
	const availableStarted = new Promise<void>(resolve => { availableStartedResolve = resolve; });
	const memory = createMemoryV2Service({
		vaultRoot: f.cwd, ownerContext: '', deviceBinding: '', conversations: store,
		quick: {
			optionalTimeoutMs: 1_000,
			embedder: {
				identity: () => 'pause-bge/v1', dimensions: () => 4, isolated: true,
				available: async () => {
					availableStartedResolve?.();
					await new Promise<void>(resolve => { releaseAvailable = resolve; });
					return true;
				},
				embed: async () => { embedCalls += 1; return [new Float32Array([1, 0, 0, 0])]; },
			},
		},
	});
	t.after(() => memory.dispose().catch(() => undefined));
	await memory.updateLibrarySettings({ actor: '' }, { masterEnabled: true, residentBudgetTokens: 20_000, recallBudgetTokens: 20_000, recallLimit: 10 });
	const ctx = memoryContext(f.cwd, 'conv-pause-vector', { taskId: 'task-pause-vector', targetVersion: 'tv-pause-vector' });
	const target = await memory.createRecord(ctx, { summary: '向量暂停目标：归档前复核。', conditions: '', scopeType: 'workspace' });
	const libraryId = await libraryIdForVault(f.cwd);
	const key = memoryV2VectorKey({
		libraryId, scopeType: 'workspace', scopeKey: target.record.scope.key,
		recordId: target.record.id, version: target.record.version, contentHash: memoryV2VectorContentHash(target.record),
		identity: 'pause-bge/v1', dimensions: 4,
	});
	await mkdir(join(f.cwd, '.scribe-ai', 'memory-v2'), { recursive: true });
	await writeFile(memoryV2VectorCachePath(f.cwd), JSON.stringify({
		version: 1, identity: 'pause-bge/v1', dimensions: 4, rows: [{ key, vector: [1, 0, 0, 0] }],
	}));
	const host = openFakeHost(t, f.app, f.cwd, memory, store, { steps: ['不应发送。'] });
	const id = await host.sessions.createConversation();
	const submitted = host.sessions.submit({ conversationId: id, instruction: '完全无关的新问题', refs: [] },
		{}, undefined, { executionMode: 'full-access' });
	await availableStarted;
	host.sessions.pause(submitted.taskId);
	releaseAvailable?.();
	const result = await submitted.result;
	assert.equal(result.status, 'interrupted', `暂停应成功：${result.status}`);
	await sleep(40);
	assert.equal(embedCalls, 0, '真实会话暂停后快速准备不得继续启动向量计算');
	assert.equal(host.requests.length, 0, '暂停后不得发送模型请求');
});
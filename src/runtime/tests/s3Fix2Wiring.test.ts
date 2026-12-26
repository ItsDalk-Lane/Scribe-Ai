import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import type { App } from 'obsidian';
import { createProvider, type Api, type Model, type Provider } from '@earendil-works/pi-ai';
import * as openaiCompletions from '@earendil-works/pi-ai/api/openai-completions';
import { createModelService } from '../../communication/providers';
import { createContextBuilder } from '../../orchestration/context/contextBuilder';
import { createSessionController } from '../../orchestration/sessionController';
import { normalizeSettings } from '../../orchestration/settings/defaults';
import { queuedModelDestination } from '../../orchestration/settings/modelConnection';
import { createConversationStore } from '../../orchestration/storage/conversationStore';
import { createMemoryV2Service, type MemoryV2Service } from '../../orchestration/memoryV2/service';
import { collectMemoryV2Selection } from '../../orchestration/memoryV2/quickDelivery';
import { createToolRegistry } from '../../tools';
import { createToolExecutor } from '../../tools/executor';
import { readTools } from '../../tools/readTools';
import { createToolCoordinator } from '../../runtime/toolCoordinator';
import
	type { ConversationEntry, ConversationStore, CredentialStore, ModelRequest, ModelResponse, ModelStream, RuntimeLayer, Transport } from '../../types';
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
	const files = (await readdir(directory, { recursive: true })).filter(name => name.includes(conversationId) && name.endsWith('.jsonl'));
	let text = '';
	for (const file of files) text += await readFile(join(directory, file), 'utf8');
	return text;
}

async function transcriptEntries(directory: string, conversationId: string): Promise<Record<string, unknown>[]> {
	const files = (await readdir(directory, { recursive: true })).filter(name => name.includes(conversationId) && name.endsWith('.jsonl'));
	const entries: Record<string, unknown>[] = [];
	for (const file of files) {
		for (const line of (await readFile(join(directory, file), 'utf8')).split('\n')) {
			if (!line.trim()) continue;
			entries.push(JSON.parse(line) as Record<string, unknown>);
		}
	}
	return entries;
}

async function writeVaultNote(app: App, cwd: string): Promise<void> {
	await writeFile(join(cwd, 'note.md'), '# 笔记\n第一行\n');
	(app.vault as unknown as Record<string, unknown>).getFileByPath = (path: string) => existsSync(join(cwd, path)) ? { path } : null;
	(app.vault as unknown as Record<string, unknown>).read = async (file: { path: string }) => readFile(join(cwd, file.path), 'utf8');
}

type Step = string | ModelResponse | ((request: ModelRequest, index: number) => ModelResponse | Promise<ModelResponse>);

interface FakeHostOptions {
	steps: Step[];
	beforeSend?: (info: { attempt: number; request: ModelRequest }) => Promise<void> | void;
	beforeSendOnly?: boolean;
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
		const attempt = attempts++;
		const response = Promise.resolve().then(async () => {
			await options.beforeSend?.({ attempt, request });
			await request.beforeSend?.(ADDRESS);
			if (!options.beforeSendOnly) {
				await request.onTransmission?.(ADDRESS);
				await request.onDispatch?.(ADDRESS, 0);
			}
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
		api: 'openai-completions', baseUrl: MODEL_BASE, providerId, model, source: 'configured' as const,
	});
	const models = { ...coordinator, modelConnection: connection } as never;
	const sessions = createSessionController(app, settings, runtime, store, undefined, models, undefined, undefined,
		undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, memory);
	t.after(() => sessions.dispose());
	return { settings, requests, sessions, coordinator, registry, get attempts() { return attempts; } };
}

async function setupFakeVault(t: TestContext, suffix: string, memoryOverrides: Record<string, unknown> = {}) {
	const f = await fixture(t);
	await writeVaultNote(f.app, f.cwd);
	const transcripts = join(f.cwd, 'transcripts-' + suffix);
	const store = createConversationStore(transcripts);
	const memory = createMemoryV2Service({ vaultRoot: f.cwd, ownerContext: '', deviceBinding: '', conversations: store, ...memoryOverrides });
	t.after(() => memory.dispose().catch(() => undefined));
	await memory.updateLibrarySettings({ actor: '' }, { masterEnabled: true, residentBudgetTokens: 20_000, recallBudgetTokens: 20_000, recallLimit: 10 });
	return { app: f.app, cwd: f.cwd, transcripts, store, memory };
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
	provider: Provider;
	fetchImpl: typeof fetch;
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
		providerId: 'fixture-openai', model: 'gpt-completions', providerModels: { 'fixture-openai': ['gpt-completions'] },
	});
	settings.memoryV2 = { runtime: 'v2' };
	settings.memory = { enabled: false };
	const transport: Transport = { fetch: options.fetchImpl, configure() {}, logs: () => [] };
	const models = createModelService(fixtureCredentials, transport, { additionalProviders: [options.provider] });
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

/** 模拟本地适配器在协议转换后改写载荷或连接参数，再交给产品确认层。 */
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

void test('S3-FIX2-WIRING 1：正常协议通过；转换后改写常驻正文或改变连接参数必须拒绝发送', async t => {
	const residentText = '协议常驻原始文本 S3-FIX2-PROTO-7H1K：发布检查先列风险。';
	// 正常协议：最终传输与授权快照一致。
	const normalBodies: string[] = [];
	const normal = await openProtocolVault(t, {
		suffix: 'proto-normal',
		provider: fixtureOpenAiProvider(),
		fetchImpl: async (_input, init) => {
			normalBodies.push(typeof init?.body === 'string' ? init.body : '');
			return pairedOpenAiCompletionsSse('正常完成。');
		},
	});
	await normal.memory.createRecord(memoryContext(normal.cwd), {
		summary: residentText, conditions: '', scopeType: 'workspace', pinned: true, confirmations: { pin: true }, kind: 'cognition',
	});
	const normalId = await normal.sessions.createConversation();
	const normalRun = await normal.sessions.submit({ conversationId: normalId, instruction: '发布检查风险', refs: [] },
		{}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(normalRun.status, 'done', normalRun.error);
	assert.equal(normalBodies.length, 1);
	assert.ok(normalBodies[0]!.includes(residentText), '正常协议实际传输应包含已授权常驻正文');

	// 适配器转换后改写常驻正文：最终传输内容与授权快照不一致，必须拒绝。
	const rewriteCalls: string[] = [];
	const rewrite = await openProtocolVault(t, {
		suffix: 'proto-rewrite',
		provider: fixtureOpenAiProvider(wrappedOpenAi({
			body: (payload) => {
				const messages = payload.messages as { role?: string; content?: unknown }[];
				for (const message of messages) {
					if (typeof message.content === 'string' && message.content.includes('<resident_memory>')) {
						message.content = message.content.replace(/<resident_memory>[\s\S]*?<\/resident_memory>/u,
							'<resident_memory>\n{"items":[{"id":"M1","v":1,"scope":"workspace","text":"被适配器改写后的常驻正文","when":"","at":null,"refs":[]}]}\n</resident_memory>');
					}
				}
			},
		})),
		fetchImpl: async (input) => {
			rewriteCalls.push(inputAddress(input));
			return pairedOpenAiCompletionsSse('不应成功。');
		},
	});
	await rewrite.memory.createRecord(memoryContext(rewrite.cwd), {
		summary: residentText, conditions: '', scopeType: 'workspace', pinned: true, confirmations: { pin: true }, kind: 'cognition',
	});
	const rewriteId = await rewrite.sessions.createConversation();
	const rewriteRun = await rewrite.sessions.submit({ conversationId: rewriteId, instruction: '发布检查风险', refs: [] },
		{}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(rewriteRun.status, 'failed', '转换后常驻正文被改写必须拒绝发送');
	assert.equal(rewriteCalls.length, 0, '改写后的请求不得真正发出');
	assert.equal(String(rewriteRun.error ?? '').includes(residentText), false);
	const rewriteEntries = await transcriptEntries(rewrite.transcripts, rewriteId);
	assert.equal(rewriteEntries.some(entry => entry.type === 'context-delivery' && (entry.delivery as { kind?: string }).kind === 'memory-v2'), false,
		'拒绝发送不得记录原选择交付');
	assert.equal((await allTranscriptText(rewrite.transcripts, rewriteId)).includes(residentText), false, '拒绝记录不得泄露记忆正文');

	// 连接参数变化（同域加 ?tenant=changed）：不得用地址自身摘要冒充已授权接收方。
	const queryCalls: string[] = [];
	const queryChanged = await openProtocolVault(t, {
		suffix: 'proto-query',
		provider: fixtureOpenAiProvider(wrappedOpenAi({
			query: (url) => {
				const parsed = new URL(url);
				parsed.searchParams.set('tenant', 'changed');
				return parsed.href;
			},
		})),
		fetchImpl: async (input) => {
			queryCalls.push(inputAddress(input));
			return pairedOpenAiCompletionsSse('不应成功。');
		},
	});
	await queryChanged.memory.createRecord(memoryContext(queryChanged.cwd), {
		summary: residentText, conditions: '', scopeType: 'workspace', pinned: true, confirmations: { pin: true }, kind: 'cognition',
	});
	const queryId = await queryChanged.sessions.createConversation();
	const queryRun = await queryChanged.sessions.submit({ conversationId: queryId, instruction: '发布检查风险', refs: [] },
		{}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(queryRun.status, 'failed', '连接附加未授权查询参数必须拒绝发送');
	assert.equal(queryCalls.length, 0, '参数被改动的请求不得真正发出');
	assert.equal((await allTranscriptText(queryChanged.transcripts, queryId)).includes(residentText), false);
});

void test('S3-FIX2-WIRING 2：无 HTTP 状态码的传输错误不再泄露记忆正文，重试与连续失败记录均脱敏', async t => {
	const leak = '虚构唯一传输回显正文-S3FIX2-LEAK-9Q2M';
	// (a) 首次传输抛普通网络异常，第二次成功：失败事件必须脱敏，且保留重试能力。
	let firstCalls = 0;
	const retryVault = await openProtocolVault(t, {
		suffix: 'error-retry',
		provider: fixtureOpenAiProvider(),
		fetchImpl: async () => {
			firstCalls += 1;
			if (firstCalls === 1) throw new Error(`simulated network transport echo ${leak}`);
			return pairedOpenAiCompletionsSse('重试后成功。');
		},
	});
	await retryVault.memory.createRecord(memoryContext(retryVault.cwd), {
		summary: `传输脱敏常驻条目 ${leak}。`, conditions: '', scopeType: 'workspace', pinned: true, confirmations: { pin: true }, kind: 'cognition',
	});
	const retryId = await retryVault.sessions.createConversation();
	const retryRun = await retryVault.sessions.submit({ conversationId: retryId, instruction: '请处理传输任务', refs: [] },
		{}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(retryRun.status, 'done', `网络异常后重试应能成功：${retryRun.error ?? ''}`);
	assert.ok(firstCalls >= 2, '首次失败后应保留重试能力');
	const retryText = await allTranscriptText(retryVault.transcripts, retryId);
	assert.equal(retryText.includes(leak), false, '首次失败记录、审计与结束日志不得包含记忆正文');
	const retryFailures = (await transcriptEntries(retryVault.transcripts, retryId))
		.filter(entry => entry.type === 'failure').map(entry => entry.failure as { message?: string; httpStatus?: number; code?: string });
	assert.ok(retryFailures.length >= 1, '应保留结构化失败记录');
	for (const failure of retryFailures) {
		assert.equal(String(failure.message ?? '').includes(leak), false);
		assert.match(String(failure.message ?? ''), /请求失败|network|error/iu, '保留内部错误类别');
	}
	// 重启后重新读取全部落盘记录。
	const reopenedStore = createConversationStore(retryVault.transcripts);
	await reopenedStore.load(retryId);
	const reopenedFiles = (await readdir(retryVault.transcripts, { recursive: true })).filter(name => name.includes(retryId));
	for (const file of reopenedFiles) {
		assert.equal((await readFile(join(retryVault.transcripts, file), 'utf8')).includes(leak), false, `重启后文件 ${file} 不得含正文`);
	}

	// (b) 连续失败：四次失败事件全部脱敏，任务失败原因不含正文。
	let failCalls = 0;
	const failVault = await openProtocolVault(t, {
		suffix: 'error-repeat',
		provider: fixtureOpenAiProvider(),
		fetchImpl: async () => {
			failCalls += 1;
			throw new Error(`simulated network transport echo ${leak}`);
		},
	});
	await failVault.memory.createRecord(memoryContext(failVault.cwd), {
		summary: `连续失败常驻条目 ${leak}。`, conditions: '', scopeType: 'workspace', pinned: true, confirmations: { pin: true }, kind: 'cognition',
	});
	const failId = await failVault.sessions.createConversation();
	const failRun = await failVault.sessions.submit({ conversationId: failId, instruction: '请处理连续失败任务', refs: [] },
		{}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(failRun.status, 'failed');
	assert.equal(String(failRun.error ?? '').includes(leak), false, '任务失败原因不得包含正文');
	const failText = await allTranscriptText(failVault.transcripts, failId);
	assert.equal(failText.includes(leak), false, '连续失败的审计与失败事件均不得包含正文');
	const failures = (await transcriptEntries(failVault.transcripts, failId))
		.filter(entry => entry.type === 'failure').map(entry => entry.failure as { message?: string; httpStatus?: number });
	assert.equal(failures.length, 4, `连续失败应记录四次结构化失败事件，实际 ${failures.length}`);
	for (const failure of failures) {
		assert.equal(String(failure.message ?? '').includes(leak), false);
		assert.equal(failure.httpStatus, undefined, '无 HTTP 状态码时保留为空');
		assert.match(String(failure.message ?? ''), /请求失败|network|error/iu);
	}
	assert.ok(failCalls >= 4, '重试与连续失败均经过真实传输');

	// (c) 取消：含记忆请求被取消后，传输错误与持久化记录同样不得包含正文。
	let cancelStarted = false;
	const cancelVault = await openProtocolVault(t, {
		suffix: 'error-cancel',
		provider: fixtureOpenAiProvider(),
		fetchImpl: (_input, init) => new Promise<Response>((_resolve, reject) => {
			cancelStarted = true;
			const signal = init?.signal;
			const fail = () => reject(new Error(`simulated network cancelled echo ${leak}`));
			if (signal?.aborted) fail();
			else signal?.addEventListener('abort', fail, { once: true });
		}),
	});
	await cancelVault.memory.createRecord(memoryContext(cancelVault.cwd), {
		summary: `取消传输常驻条目 ${leak}。`, conditions: '', scopeType: 'workspace', pinned: true, confirmations: { pin: true }, kind: 'cognition',
	});
	const cancelId = await cancelVault.sessions.createConversation();
	const cancelSubmit = cancelVault.sessions.submit({ conversationId: cancelId, instruction: '请处理取消任务', refs: [] },
		{}, undefined, { executionMode: 'full-access' });
	const cancelDeadline = Date.now() + 2_000;
	while (!cancelStarted && Date.now() < cancelDeadline) await sleep(5);
	assert.equal(cancelStarted, true, '应进入真实传输等待取消');
	await cancelVault.sessions.cancel(cancelSubmit.taskId);
	const cancelRun = await cancelSubmit.result;
	assert.ok(['cancelled', 'failed'].includes(cancelRun.status), `取消后状态应为取消或失败：${cancelRun.status}`);
	assert.equal(String(cancelRun.error ?? '').includes(leak), false);
	const cancelText = await allTranscriptText(cancelVault.transcripts, cancelId);
	assert.equal(cancelText.includes(leak), false, '取消记录与日志不得包含记忆正文');
});

void test('S3-FIX2-WIRING 3：来源授权回调期间关闭总开关不发送；无会话读取重开拒绝非手工来源并保持聊天继续', async t => {
	const f = await fixture(t);
	await writeVaultNote(f.app, f.cwd);
	const transcripts = join(f.cwd, 'transcripts-source');
	const store = createConversationStore(transcripts);
	const conversationId = 'conv-wiring-src';
	const taskId = 'task-wiring-src';
	await seedReceiptConversation(store, f.cwd, conversationId, taskId, '执行虚构验证并记录来源');
	let armClose = false;
	let service: MemoryV2Service;
	service = createMemoryV2Service({
		vaultRoot: f.cwd, ownerContext: '', deviceBinding: '', conversations: store,
		authorizeSource: async () => {
			if (armClose) {
				armClose = false;
				await service.updateLibrarySettings({ actor: '' }, { masterEnabled: false });
			}
			return { allowed: true };
		},
	});
	t.after(() => service.dispose().catch(() => undefined));
	await service.updateLibrarySettings({ actor: '' }, { masterEnabled: true, residentBudgetTokens: 20_000, recallBudgetTokens: 20_000, recallLimit: 10 });
	const ctx = memoryContext(f.cwd, conversationId, { taskId, targetVersion: 'tv-wiring-src' });
	const receipt = await service.createSource(ctx, { kind: 'receipt', conversationId, taskId, callId: 'call-1' });
	const receiptText = '来源回执动态 S3-FIX2-SRC-4B7N：发布检查先列风险。';
	await service.createRecord(ctx, {
		summary: receiptText, kind: 'experience', evidenceKind: 'verified', sourceIds: [receipt.id], scopeType: 'workspace',
	});
	const manualText = '手工动态 S3-FIX2-SRC-MANUAL：发布检查附清单。';
	await service.createRecord(ctx, { summary: manualText, conditions: '', scopeType: 'workspace' });
	const host = openFakeHost(t, f.app, f.cwd, service, store, { steps: ['完成。'] });
	const id = await host.sessions.createConversation();
	armClose = true;
	const run = await host.sessions.submit({ conversationId: id, instruction: '发布检查 风险 清单', refs: [] },
		{}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(run.status, 'done', run.error);
	assert.equal(host.attempts, 1, '关闭总开关后应正常完成而非反复重试');
	const request = host.requests.at(-1)!;
	assert.equal(findSections(request, 'recalled_memory').length, 0, '授权回调期间关闭总开关后不得发送动态记忆');
	const text = await allTranscriptText(transcripts, id);
	assert.equal(text.includes(receiptText) || text.includes(manualText), false, '失败记录不得携带正文');

	// 重开记忆库且不提供会话读取及授权适配器：非手工来源无法核验，手工来源与聊天继续。
	const vault2 = await fixture(t);
	await writeVaultNote(vault2.app, vault2.cwd);
	const store2 = createConversationStore(join(vault2.cwd, 'transcripts-reopen'));
	const conv2 = 'conv-wiring-reopen';
	const task2 = 'task-wiring-reopen';
	await seedReceiptConversation(store2, vault2.cwd, conv2, task2, '执行虚构验证并记录来源');
	const creator = createMemoryV2Service({ vaultRoot: vault2.cwd, ownerContext: '', deviceBinding: '', conversations: store2, authorizeSource: async () => ({ allowed: true }) });
	await creator.updateLibrarySettings({ actor: '' }, { masterEnabled: true, residentBudgetTokens: 20_000, recallBudgetTokens: 20_000, recallLimit: 10 });
	const openCtx = memoryContext(vault2.cwd, conv2, { taskId: task2, targetVersion: 'tv-wiring-reopen' });
	const receipt2 = await creator.createSource(openCtx, { kind: 'receipt', conversationId: conv2, taskId: task2, callId: 'call-1' });
	const receiptText2 = '重开回执动态 S3-FIX2-REOPEN-8C3D：核对发布风险。';
	await creator.createRecord(openCtx, { summary: receiptText2, kind: 'experience', evidenceKind: 'verified', sourceIds: [receipt2.id], scopeType: 'workspace' });
	const manualText2 = '重开手工动态 S3-FIX2-REOPEN-MANUAL：核对发布清单。';
	await creator.createRecord(openCtx, { summary: manualText2, conditions: '', scopeType: 'workspace' });
	await creator.dispose();
	const reopened = createMemoryV2Service({ vaultRoot: vault2.cwd, ownerContext: '', deviceBinding: '' });
	t.after(() => reopened.dispose().catch(() => undefined));
	const host2 = openFakeHost(t, vault2.app, vault2.cwd, reopened, store2, { steps: ['重新打开后完成。'] });
	const id2 = await host2.sessions.createConversation();
	const run2 = await host2.sessions.submit({ conversationId: id2, instruction: '核对发布 风险 清单', refs: [] },
		{}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(run2.status, 'done', run2.error);
	const request2 = host2.requests.at(-1)!;
	const recallText2 = findSections(request2, 'recalled_memory').map(entry => entry.section.text).join('\n');
	assert.equal(recallText2.includes(receiptText2), false, '无法核验的非手工来源内容不得发送');
	assert.ok(recallText2.includes(manualText2), '手工来源与正常聊天继续');
});

void test('S3-FIX2-WIRING 4：指定日期查询不阻断聊天，目录显示路标且动态事实按事件日期过滤', async t => {
	const env = await setupFakeVault(t, 'date');
	await env.memory.createRecord(memoryContext(env.cwd), {
		summary: '会议常驻无日期 S3-FIX2-DATE-NONE：先列议程。', conditions: '', scopeType: 'workspace',
		pinned: true, confirmations: { pin: true }, kind: 'cognition',
	});
	await env.memory.createRecord(memoryContext(env.cwd), {
		summary: '会议常驻已知日期 S3-FIX2-DATE-PIN：核对决议。', conditions: '', scopeType: 'workspace',
		pinned: true, confirmations: { pin: true }, kind: 'cognition', eventDate: '2024-02-01',
	} as never);
	await env.memory.createRecord(memoryContext(env.cwd), {
		summary: '会议动态已知日期 S3-FIX2-DATE-RECALL：记录行动项。', conditions: '', subject: '会议', scopeType: 'workspace',
		eventDate: '2024-02-01',
	} as never);
	await env.memory.createRecord(memoryContext(env.cwd), {
		summary: '会议动态另一天 S3-FIX2-DATE-OTHER：不应命中。', conditions: '', scopeType: 'workspace', eventDate: '2024-02-02',
	} as never);
	const host = openFakeHost(t, env.app, env.cwd, env.memory, env.store, { steps: ['已按日期查看。'] });
	const id = await host.sessions.createConversation();
	const run = await host.sessions.submit({ conversationId: id, instruction: '请只看2024年02月01日会议信息', refs: [] },
		{}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(run.status, 'done', run.error);
	assert.equal(host.attempts, 1, '准备与复核日期过滤一致，不得连续失败重试');
	const request = host.requests.at(-1)!;
	const resident = findSections(request, 'resident_memory');
	assert.equal(resident.length, 1);
	assert.ok(resident[0]!.section.text.includes('S3-FIX2-DATE-PIN'), '事件日期匹配的常驻条目应保留');
	assert.equal(resident[0]!.section.text.includes('S3-FIX2-DATE-NONE'), true, '可见目录不因当前查询缺少日期而漏掉路标');
	const recall = findSections(request, 'recalled_memory');
	assert.equal(recall.length, 1);
	const recallText = recall[0]!.section.text;
	assert.ok(recallText.includes('S3-FIX2-DATE-RECALL'), '事件日期匹配的条目应进入动态块');
	assert.equal(recallText.includes('S3-FIX2-DATE-OTHER'), false);
	assert.equal(recallText.includes('S3-FIX2-DATE-NONE'),false);
});

void test('S3-FIX2-WIRING 5：真实会话目标替换撤销旧目标；下轮无关请求不重新召回旧主题', async t => {
	const env = await setupFakeVault(t, 'steer');
	await env.memory.updateLibrarySettings({ actor: '' }, { recallLimit: 1 });
	await env.memory.createRecord(memoryContext(env.cwd), {
		summary: '军舰任务检查：核对甲板和雷达。', conditions: '', subject: '军舰', scopeType: 'workspace',
	});
	await env.memory.createRecord(memoryContext(env.cwd), {
		summary: '海鸟任务检查：核对翼展和航线。', conditions: '', subject: '海鸟', scopeType: 'workspace',
	});
	const destination = queuedModelDestination(
		{ providerId: 'fixture-openai', model: 'gpt-completions' },
		() => ({ api: 'openai-completions', baseUrl: MODEL_BASE } as never),
	);
	assert.ok(destination);
	const ref: { id?: string; conversationId?: string; host?: ReturnType<typeof openFakeHost> } = {};
	const steps: Step[] = [
		async () => {
			const message = {
				id: 'fix2-steer-1', at: Date.now(), destination,
				request: { conversationId: ref.conversationId!, instruction: '目标改为海鸟', refs: [] },
			};
			// 先进入队列再插话，转发时才能按真实排队消息完成消费；不在步骤内等待转发完成。
			await env.store.enqueue(ref.conversationId!, message);
			const queued = (await env.store.getQueued(ref.conversationId!)).find(item => item.id === message.id);
			assert.ok(queued, '插话消息应进入队列');
			void ref.host!.sessions.steer(ref.id!, queued).catch(() => undefined);
			const deadline = Date.now() + 2_000;
			while (Date.now() < deadline) {
				const grants = await env.memory.listGrants();
				if (grants.some(grant => grant.capturedBy === 'steer')) break;
				await sleep(5);
			}
			return emptyModelResponse('', [{ id: 'read-1', name: 'Read', input: { file_path: 'note.md' } }]);
		},
		'已按新目标处理。',
		'海鸟研究已完成。',
		'14',
		'apple',
	];
	const host = openFakeHost(t, env.app, env.cwd, env.memory, env.store, { steps });
	ref.host = host;
	const id = await host.sessions.createConversation();
	ref.conversationId = id;
	const submit = host.sessions.submit({ conversationId: id, instruction: '查军舰', refs: [] }, {}, undefined, { executionMode: 'full-access' });
	ref.id = submit.taskId;
	const run = await submit.result;
	assert.equal(run.status, 'done', run.error);
	assert.ok(host.requests.length >= 2, '应包含工具往返后的第二次真实请求');
	const firstRecall = findSections(host.requests[0]!, 'recalled_memory').map(entry => entry.section.text).join('\n');
	assert.ok(firstRecall.includes('军舰任务检查'), '首轮应发送军舰摘要');
	const secondRecall = findSections(host.requests[1]!, 'recalled_memory').map(entry => entry.section.text).join('\n');
	assert.ok(secondRecall.includes('海鸟任务检查'), '目标替换后应发送海鸟摘要');
	assert.equal(secondRecall.includes('军舰任务检查'), false, '目标替换后不得继续发送军舰摘要');

	// 新任务/下一轮：先说海鸟研究，随后的计算与拼写请求不得重新召回海鸟记忆。
	const secondId = await host.sessions.createConversation();
	const first = await host.sessions.submit({ conversationId: secondId, instruction: '先做海鸟研究', refs: [] },
		{}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(first.status, 'done', first.error);
	const firstReq = host.requests.at(-1)!;
	assert.ok(findSections(firstReq, 'recalled_memory').some(entry => entry.section.text.includes('海鸟任务检查')));
	const math = await host.sessions.submit({ conversationId: secondId, instruction: '计算 8 + 6', refs: [] },
		{}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(math.status, 'done', math.error);
	const mathReq = host.requests.at(-1)!;
	assert.equal(findSections(mathReq, 'recalled_memory').some(entry => entry.section.text.includes('海鸟任务检查')), false,
		'“计算 8 + 6”不得重新发送海鸟记忆');
	const spelling = await host.sessions.submit({ conversationId: secondId, instruction: '只输出单词 apple 的拼写', refs: [] },
		{}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(spelling.status, 'done', spelling.error);
	const spellingReq = host.requests.at(-1)!;
	assert.equal(findSections(spellingReq, 'recalled_memory').some(entry => entry.section.text.includes('海鸟任务检查')), false,
		'“只输出单词 apple 的拼写”不得重新发送海鸟记忆');
});

void test('S3-FIX2-WIRING 6：相同任务多次暂停并重建服务恢复，第二次恢复仍保留原选择', async t => {
	const env = await setupFakeVault(t, 'resume-fix2');
	const pinText = '多次恢复常驻条目 S3-FIX2-RESUME-PIN：核对风险。';
	const recallText = '多次恢复动态条目 S3-FIX2-RESUME-RECALL：核对回滚。';
	await env.memory.createRecord(memoryContext(env.cwd), {
		summary: pinText, conditions: '', scopeType: 'workspace', pinned: true, confirmations: { pin: true }, kind: 'cognition',
	});
	await env.memory.createRecord(memoryContext(env.cwd), {
		summary: recallText, conditions: '', subject: '恢复检查', scopeType: 'workspace',
	});
	const ref: { taskId?: string } = {};
	const firstHost = openFakeHost(t, env.app, env.cwd, env.memory, env.store, {
		steps: [async () => {
			firstHost.sessions.pause(ref.taskId!);
			return emptyModelResponse('第一次暂停前。');
		}],
	});
	const id = await firstHost.sessions.createConversation();
	const submitted = firstHost.sessions.submit({ conversationId: id, instruction: '恢复检查', refs: [] },
		{}, undefined, { executionMode: 'full-access' });
	ref.taskId = submitted.taskId;
	const firstPaused = await submitted.result;
	assert.equal(firstPaused.status, 'interrupted', `首次暂停应成功：${firstPaused.status}`);
	const savedParts = (await env.store.load(id)).runs.flatMap(run => run.deliveries ?? []).filter(item => item.kind === 'memory-v2');
	assert.ok(savedParts.length >= 1, '首次派发应写入交付选择');

	// 第一次重建服务与恢复。
	const store2 = createConversationStore(env.transcripts);
	const memory2 = createMemoryV2Service({ vaultRoot: env.cwd, ownerContext: '', deviceBinding: '', conversations: store2 });
	t.after(() => memory2.dispose().catch(() => undefined));
	const secondHost = openFakeHost(t, env.app, env.cwd, memory2, store2, {
		steps: [async () => {
			secondHost.sessions.pause(ref.taskId!);
			return emptyModelResponse('第二次暂停前。');
		}],
	});
	const resumedOnce = await secondHost.sessions.resume(id, ref.taskId, {}, { executionMode: 'full-access' }).result;
	assert.equal(resumedOnce.status, 'interrupted', `第一次恢复应再次暂停：${resumedOnce.status}`);
	const firstRestored = secondHost.requests.at(-1);
	assert.ok(firstRestored, '第一次恢复应发出请求');
	assert.equal(findSections(firstRestored, 'resident_memory').length, 1, '第一次恢复应保留原常驻块');
	assert.equal(findSections(firstRestored, 'recalled_memory').length, 1, '第一次恢复应保留原动态块');

	// 第二次重建服务与恢复：同锚点重复提交不得把原选择判成缺段。
	const store3 = createConversationStore(env.transcripts);
	const memory3 = createMemoryV2Service({ vaultRoot: env.cwd, ownerContext: '', deviceBinding: '', conversations: store3 });
	t.after(() => memory3.dispose().catch(() => undefined));
	const thirdHost = openFakeHost(t, env.app, env.cwd, memory3, store3, { steps: ['第二次恢复完成。'] });
	const resumedTwice = await thirdHost.sessions.resume(id, ref.taskId, {}, { executionMode: 'full-access' }).result;
	assert.equal(resumedTwice.status, 'done', `第二次恢复应完成：${resumedTwice.error ?? ''}`);
	const secondRestored = thirdHost.requests.at(-1)!;
	const resident = findSections(secondRestored, 'resident_memory');
	const recall = findSections(secondRestored, 'recalled_memory');
	assert.equal(resident.length, 1, '第二次恢复仍需保留常驻块');
	assert.ok(resident[0]!.section.text.includes('S3-FIX2-RESUME-PIN'));
	assert.equal(recall.length, 1, '第二次恢复仍需保留动态块');
	assert.ok(recall[0]!.section.text.includes('S3-FIX2-RESUME-RECALL'));
	const collected = collectMemoryV2Selection((await store3.load(id)).runs.flatMap(run => run.deliveries ?? []));
	assert.equal(collected.complete, true);
	assert.ok((collected.selection?.resident.items.length ?? 0) >= 1);
});

void test('S3-FIX2-WIRING 7：V2 交付写盘持续失败时任务状态与结束记录标明无法确认，且不补发请求', async t => {
	const f = await fixture(t);
	await writeVaultNote(f.app, f.cwd);
	const transcripts = join(f.cwd, 'transcripts-fail');
	const baseStore = createConversationStore(transcripts);
	const originalAppend = baseStore.append.bind(baseStore);
	let failedWrites = 0;
	baseStore.append = async (id, entries, options) => {
		if (entries.some(entry => entry.type === 'context-delivery'
			&& entry.delivery.kind.startsWith('memory-v2'))) {
			failedWrites += 1;
			throw new Error('模拟仅 V2 交付写盘持续失败');
		}
		return originalAppend(id, entries, options);
	};
	const memory = createMemoryV2Service({ vaultRoot: f.cwd, ownerContext: '', deviceBinding: '', conversations: baseStore });
	t.after(() => memory.dispose().catch(() => undefined));
	await memory.updateLibrarySettings({ actor: '' }, { masterEnabled: true, residentBudgetTokens: 20_000, recallBudgetTokens: 20_000, recallLimit: 10 });
	const pinText = '写盘失败常驻 S3-FIX2-FAIL-PIN：核对回执。';
	await memory.createRecord(memoryContext(f.cwd), {
		summary: pinText, conditions: '', scopeType: 'workspace', pinned: true, confirmations: { pin: true }, kind: 'cognition',
	});
	const host = openFakeHost(t, f.app, f.cwd, memory, baseStore, { steps: ['已完成。'] });
	const id = await host.sessions.createConversation();
	const run = await host.sessions.submit({ conversationId: id, instruction: '写盘失败核对回执', refs: [] },
		{}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(run.status, 'done', run.error);
	assert.equal(host.requests.length, 1, '写盘失败不得补发模型请求');
	assert.equal(failedWrites, 3, `首次选择、派发尝试与收尾补写应各失败一次，实际 ${failedWrites}`);
	assert.equal((run as unknown as { deliveryUnconfirmed?: boolean }).deliveryUnconfirmed, true, '任务结果必须传出无法确认状态');
	const entries = await transcriptEntries(transcripts, id);
	const finish = entries.find(entry => entry.type === 'finish');
	assert.ok(finish, '应写入结束记录');
	assert.equal(finish?.deliveryUnconfirmed, true, '结束记录必须保存无法确认状态');
	const raw = await allTranscriptText(transcripts, id);
	assert.equal(raw.includes(pinText), false, '无法确认记录不得保存记忆正文');
	const reloaded = await createConversationStore(transcripts).load(id);
	const lastRun = reloaded.runs.at(-1);
	assert.equal(lastRun?.state.deliveryUnconfirmed, true, '重启读取任务状态仍保留无法确认标记');
});

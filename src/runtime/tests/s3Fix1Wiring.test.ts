import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { App } from 'obsidian';
import { createProvider, type Api, type Model, type Provider } from '@earendil-works/pi-ai';
import * as openaiCompletions from '@earendil-works/pi-ai/api/openai-completions';
import { createModelService } from '../../communication/providers';
import { createContextBuilder } from '../../orchestration/context/contextBuilder';
import { createSessionController } from '../../orchestration/sessionController';
import { normalizeSettings } from '../../orchestration/settings/defaults';
import { createConversationStore } from '../../orchestration/storage/conversationStore';
import { createMemoryV2Service, type MemoryV2Service } from '../../orchestration/memoryV2/service';
import { createToolLayer } from '../../tools';
import { createToolExecutor } from '../../tools/executor';
import { createToolRegistry } from '../../tools';
import { readTools } from '../../tools/readTools';
import type { CredentialStore, ModelRequest, ModelResponse, ModelStream, RuntimeLayer, Transport } from '../../types';
import { emptyModelResponse, fakeStream, fixture } from './agentFixture';
import { pairedOpenAiCompletionsSse } from './pairedRestartFixture';
import { createAgentLoop } from '../agentLoop';
import { bindAgent } from '../createAgent';
import { createModelCoordinator } from '../modelCoordinator';
import { createRunState } from '../runState';
import { createToolCoordinator } from '../toolCoordinator';

const RECIPIENT = {
	providerId: 'fixture-openai', model: 'gpt-completions', protocol: 'openai-completions',
	baseUrl: 'https://openai.fixture.invalid/v1', fingerprint: 'fp-openai-fixture',
};

const fixtureCredentials: CredentialStore = {
	read: async () => ({ type: 'api_key', key: 'fixture-key' }),
	readSecret: async () => ({ type: 'api_key', key: 'fixture-key' }),
	list: async () => [],
	modify: async () => undefined,
	delete: async () => {},
};

function openAiProvider(): Provider {
	const model: Model<Api> = {
		id: 'gpt-completions', name: 'GPT Completions', provider: 'fixture-openai',
		api: 'openai-completions', baseUrl: 'https://openai.fixture.invalid/v1',
		reasoning: false, input: ['text', 'image'],
		cost: { input: 2, output: 8, cacheRead: 0.2, cacheWrite: 0 },
		contextWindow: 128_000, maxTokens: 4096,
	};
	return createProvider({
		id: 'fixture-openai', name: 'Fixture OpenAI', baseUrl: 'https://openai.fixture.invalid/v1',
		auth: { apiKey: { name: 'Key', resolve: async () => ({ auth: { apiKey: 'sk-oai-fixture-secret-key' } }) } },
		models: [model],
		api: { 'openai-completions': openaiCompletions },
	});
}

type Step = string | ModelResponse;

interface FakeHostOptions {
	steps: Step[];
	beforeSend?: (info: { attempt: number; request: ModelRequest }) => Promise<void> | void;
	beforeSendOnly?: boolean;
}

function openFakeHost(t: TestContext, app: App, cwd: string, memory: MemoryV2Service, store: ReturnType<typeof createConversationStore>, options: FakeHostOptions) {
	const settings = normalizeSettings(null);
	settings.providerId = 'fixture-openai';
	settings.model = 'gpt-completions';
	settings.memoryV2 = { runtime: 'v2' };
	settings.memory = { enabled: false };
	const registry = createToolRegistry([readTools]);
	const requests: ModelRequest[] = [];
	let attempts = 0;
	const steps = [...options.steps];
	const address = 'https://openai.fixture.invalid/v1/chat';
	const stream = (request: ModelRequest): ModelStream => {
		const attempt = attempts++;
		const response = Promise.resolve().then(async () => {
			await options.beforeSend?.({ attempt, request });
			await request.beforeSend?.(address);
			if (!options.beforeSendOnly) {
				await request.onTransmission?.(address);
				await request.onDispatch?.(address, 0);
			}
			requests.push(request);
			const step = steps.shift();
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
	const connection = (providerId: string, model: string) => ({
		api: 'openai-completions', baseUrl: 'https://openai.fixture.invalid/v1', providerId, model, source: 'configured' as const,
	});
	const models = { ...coordinator, modelConnection: connection } as never;
	const sessions = createSessionController(app, settings, runtime, store, undefined, models, undefined, undefined,
		undefined, undefined, undefined, undefined, undefined, undefined, undefined, memory);
	t.after(() => sessions.dispose());
	return { settings, requests, sessions, coordinator, registry, get attempts() { return attempts; } };
}

async function setupFakeVault(t: TestContext, suffix: string) {
	const f = await fixture(t);
	await writeFile(join(f.cwd, 'note.md'), '# 笔记\n第一行\n');
	(f.app.vault as unknown as Record<string, unknown>).getFileByPath = (path: string) => existsSync(join(f.cwd, path)) ? { path } : null;
	(f.app.vault as unknown as Record<string, unknown>).read = async (file: { path: string }) => readFile(join(f.cwd, file.path), 'utf8');
	const transcripts = join(f.cwd, 'transcripts-' + suffix);
	const store = createConversationStore(transcripts);
	const service = createMemoryV2Service({ vaultRoot: f.cwd, ownerContext: '', deviceBinding: '', conversations: store });
	t.after(() => service.dispose().catch(() => undefined));
	await service.updateLibrarySettings({ actor: '' }, { masterEnabled: true, residentBudgetTokens: 20_000, recallBudgetTokens: 20_000, recallLimit: 10 });
	return { app: f.app, cwd: f.cwd, transcripts, store, service };
}

function memoryContext(cwd: string, conversationId = 'conv-setup', extra: Record<string, unknown> = {}) {
	return {
		actor: '', entry: 'agent' as const, workspace: { mode: 'vault' as const, path: cwd },
		conversationId, taskId: 'task-setup', targetVersion: 'tv-setup', recipient: RECIPIENT, ...extra,
	};
}

function findSections(request: ModelRequest, tag: 'resident_memory' | 'recalled_memory') {
	return request.messages.flatMap((message, index) => (message.promptSections ?? [])
		.filter(section => section.tag === tag).map(section => ({ index, section, message })));
}

async function createProtocolVault(t: TestContext, suffix: string, fetchImpl: typeof fetch) {
	const f = await fixture(t);
	await writeFile(join(f.cwd, 'note.md'), '# 笔记\n内容\n');
	const transcripts = join(f.cwd, 'transcripts-' + suffix);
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
	const transport: Transport = { fetch: fetchImpl, configure() {}, logs: () => [] };
	const models = createModelService(fixtureCredentials, transport, { additionalProviders: [openAiProvider()] });
	const { registry } = createToolLayer(undefined, undefined, undefined, undefined, f.app);
	const coordinator = createModelCoordinator(models, createContextBuilder(registry, f.app));
	const tools = createToolCoordinator(f.app, createToolExecutor(registry));
	const runtime: RuntimeLayer = {
		newState: createRunState, tools, models: coordinator,
		createAgent: bindAgent(createAgentLoop(coordinator, tools)),
	};
	const sessions = createSessionController(f.app, settings, runtime, store, undefined, models, undefined, undefined,
		undefined, undefined, undefined, undefined, undefined, undefined, undefined, memory);
	t.after(() => sessions.dispose());
	return { app: f.app, cwd: f.cwd, transcripts, store, memory, settings, sessions, models };
}

async function allTranscriptText(directory: string, conversationId: string): Promise<string> {
	const files = (await readdir(directory, { recursive: true })).filter(name => name.includes(conversationId) && name.endsWith('.jsonl'));
	let text = '';
	for (const file of files) text += await readFile(join(directory, file), 'utf8');
	return text;
}

void test('S3-FIX1-WIRING 1：实际派发复核接收地址路径、连接指纹与组装后卡片内容位置', async t => {
	const env = await setupFakeVault(t, 'address-content');
	await env.service.createRecord(memoryContext(env.cwd, env.cwd), {
		summary: '派发复核常驻文本 S3-FIX1-ADDR-PIN：发布检查先列风险。', conditions: '', scopeType: 'workspace',
		pinned: true, confirmations: { pin: true }, kind: 'cognition',
	});
	await env.service.createRecord(memoryContext(env.cwd, env.cwd), {
		summary: '派发复核动态文本 S3-FIX1-ADDR-RECALL：发布检查附回滚计划。', conditions: '', subject: '发布检查', scopeType: 'workspace',
	});
	const checks: { wrongPath?: boolean; wrongFingerprint?: boolean; warming?: boolean; tampered?: boolean } = {};
	const host = openFakeHost(t, env.app, env.cwd, env.service, env.store, {
		steps: ['完成。'],
		beforeSend: async ({ attempt, request }) => {
			if (attempt !== 0) return;
			const wrongPath = 'https://openai.fixture.invalid/another/api';
			checks.wrongPath = await request.beforeSend?.(wrongPath).then(() => false, () => true);
			checks.wrongFingerprint = await request.beforeSend?.('https://openai.fixture.invalid/v1/chat', 'wrong-connection-fingerprint')
				.then(() => false, () => true);
			checks.warming = await request.revalidateForWarming?.('https://openai.fixture.invalid/v2/alt')
				.then(value => value === false, () => true);
			const resident = findSections(request, 'resident_memory')[0]!;
			const original = resident.section.text;
			resident.section.text = JSON.stringify({ items: [{ id: 'M1', v: 1, scope: 'workspace', text: '被替换的另一段文字', when: '', at: null, refs: [] }] });
			checks.tampered = await request.beforeSend?.('https://openai.fixture.invalid/v1/chat')
				.then(() => false, () => true);
			resident.section.text = original;
		},
	});
	const id = await host.sessions.createConversation();
	const run = await host.sessions.submit({ conversationId: id, instruction: '发布检查风险 回滚计划', refs: [] },
		{}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(run.status, 'done', run.error);
	assert.equal(checks.wrongPath, true, '同域不同路径必须拒绝');
	assert.equal(checks.wrongFingerprint, true, '传入连接指纹不一致必须拒绝');
	assert.equal(checks.warming, true, '保温改同域另一路径必须拒绝');
	assert.equal(checks.tampered, true, '组装后卡片正文被替换必须复核失败');
	assert.ok(host.requests.length >= 1);
});

void test('S3-FIX1-WIRING 2：HTTP 错误回显记忆正文时在失败、审计、结束和重启日志前脱敏', async t => {
	const leak = '虚构唯一错误回显正文-S3FIX1-LEAK-8Z3K';
	const seenBodies: string[] = [];
	const fetchImpl: typeof fetch = async (_input, init) => {
		seenBodies.push(typeof init?.body === 'string' ? init.body : '');
		return new Response(JSON.stringify({ error: { message: `HTTP 400 invalid request echoed ${leak}`, type: 'invalid_request_error' } }), {
			status: 400, headers: { 'content-type': 'application/json' },
		});
	};
	const env = await createProtocolVault(t, 'error-redaction', fetchImpl);
	await env.memory.changeRule(memoryContext(env.cwd), {
		text: `错误回显常驻记忆 ${leak}。`,
	});
	const id = await env.sessions.createConversation();
	const run = await env.sessions.submit({ conversationId: id, instruction: '请处理这项任务', refs: [] },
		{}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(run.status, 'failed');
	assert.ok(seenBodies.some(body => body.includes(leak)), '请求体本身应携带已授权记忆，证明这是服务器错误回显');
	assert.equal(String(run.error ?? '').includes(leak), false, '任务错误不得包含记忆正文');
	assert.match(String(run.error ?? ''), /400/u, '保留 HTTP 状态码');
	const transcript = await allTranscriptText(env.transcripts, id);
	assert.equal(transcript.includes(leak), false, '持久化失败、审计、结束与请求记录不得包含正文');
	const loaded = await env.store.load(id);
	assert.equal(JSON.stringify(loaded).includes(leak), false, '重启读取会话仍不得出现正文');
	const entries = transcript.trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as { type?: string; failure?: { message?: string; httpStatus?: number }; audit?: { kind?: string; message?: string }; error?: string });
	const failure = entries.find(entry => entry.type === 'failure')?.failure;
	assert.ok(failure, '应记录结构化失败');
	assert.equal(failure?.httpStatus, 400, '失败记录保留 HTTP 状态码');
	assert.match(String(failure?.message ?? ''), /400/u);
	assert.equal(transcript.includes(leak), false);
	// 重新打开服务与存储（模拟重启）后再次检查所有落盘日志。
	const reopenedStore = createConversationStore(env.transcripts);
	const reopenedMemory = createMemoryV2Service({ vaultRoot: env.cwd, ownerContext: '', deviceBinding: '', conversations: reopenedStore });
	t.after(() => reopenedMemory.dispose().catch(() => undefined));
	await reopenedStore.load(id);
	const rawFiles = (await readdir(env.transcripts, { recursive: true })).filter(name => name.includes(id));
	for (const file of rawFiles) {
		const content = await readFile(join(env.transcripts, file), 'utf8');
		assert.equal(content.includes(leak), false, `重启后文件 ${file} 不得含正文`);
	}
});

void test('S3-FIX1-WIRING 3：暂停恢复无交付记录时不重新检索换新证据，最近对话活动对象可关联命中', async t => {
	const env = await setupFakeVault(t, 'resume-recent');
	const record = await env.service.createRecord(memoryContext(env.cwd), {
		summary: '海鸟主题旧规则 S3-FIX1-ACTIVE-OLD：风暴航线需要避开。', conditions: '', subject: '海鸟', scopeType: 'workspace',
	});
	const pausedRef: { taskId?: string; host?: ReturnType<typeof openFakeHost> } = {};
	const host = openFakeHost(t, env.app, env.cwd, env.service, env.store, {
		steps: ['第一轮完成。', '第二轮完成。', '第三轮完成。'],
		beforeSend: async ({ attempt }) => {
			if (attempt === 0) {
				pausedRef.host?.sessions.pause(pausedRef.taskId!);
			}
		},
	});
	pausedRef.host = host;
	const id = await host.sessions.createConversation();
	const submitted = host.sessions.submit({ conversationId: id, instruction: '我们先讨论海鸟这个对象', refs: [] },
		{}, undefined, { executionMode: 'full-access' });
	pausedRef.taskId = submitted.taskId;
	const paused = await submitted.result;
	assert.equal(paused.status, 'interrupted', `首次暂停应成功：${paused.status}`);
	const saved = (await env.store.load(id)).runs.flatMap(entry => entry.deliveries ?? []).filter(item => item.kind === 'memory-v2');
	assert.equal(saved.length, 0, '派发前暂停不应写入交付记录');
	await env.service.correctRecord(memoryContext(env.cwd), { id: record.record.id, expectedVersion: 1, summary: '海鸟主题新规则 S3-FIX1-ACTIVE-NEW：风暴航线必须强制改道。' });
	const resumed = await host.sessions.resume(id, paused.taskId, {}, { executionMode: 'full-access' }).result;
	assert.equal(resumed.status, 'done', `resume: ${resumed.error}`);
	const restoredRequest = host.requests.at(-1)!;
	const restoredText = restoredRequest.messages.map(message => (message.promptSections ?? []).map(section => section.text).join('\n')).join('\n');
	assert.equal(restoredText.includes('S3-FIX1-ACTIVE-NEW'), false, '恢复时缺少原交付记录不得重新检索换新版本');
	assert.equal(findSections(restoredRequest, 'resident_memory').length, 0);

	// 最近对话/活动对象：第二轮只问“它有什么风险”，结合上一轮海鸟主题命中关联记录。
	const secondId = await host.sessions.createConversation();
	const second = await host.sessions.submit({ conversationId: secondId, instruction: '我们在讨论海鸟', refs: [] },
		{}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(second.status, 'done', `second: ${second.error}`);
	const third = await host.sessions.submit({ conversationId: secondId, instruction: '接下来它有什么风险', refs: [] },
		{}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(third.status, 'done', `third: ${third.error}`);
	const thirdRequest = host.requests.at(-1)!;
	const recall = findSections(thirdRequest, 'recalled_memory');
	assert.ok(recall.length === 1, '最近对话已提供活动对象时应能关联召回');
	assert.ok(recall.some(item => item.section.text.includes('S3-FIX1-ACTIVE-OLD') || item.section.text.includes('S3-FIX1-ACTIVE-NEW')), '应命中海鸟主题记忆');
});

void test('S3-FIX1-WIRING 4：真实发送失败重试分别记录派发尝试且保温不累计业务交付', async t => {
	let wires = 0;
	const fetchImpl: typeof fetch = async () => {
		wires += 1;
		if (wires === 1) throw new TypeError('fetch failed (simulated network error)');
		return pairedOpenAiCompletionsSse('重试后完成。');
	};
	const env = await createProtocolVault(t, 'attempts', fetchImpl);
	await env.memory.createRecord(memoryContext(env.cwd), {
		summary: '派发尝试常驻文本 S3-FIX1-ATTEMPT：发布检查先列风险。', conditions: '', scopeType: 'workspace',
		pinned: true, confirmations: { pin: true }, kind: 'cognition',
	});
	const id = await env.sessions.createConversation();
	const run = await env.sessions.submit({ conversationId: id, instruction: '发布检查风险', refs: [] },
		{}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(run.status, 'done', run.error);
	assert.ok(wires >= 2, `应捕获失败与成功两次网络调用，实际 ${wires}`);
	const loaded = await env.store.load(id);
	const entries = loaded.runs.flatMap(entry => entry.deliveries ?? []);
	const selections = entries.filter(item => item.kind === 'memory-v2');
	assert.ok(selections.length >= 1, '应写入可复用选择');
	const selectionGroups = new Set(selections.map(item => item.kind === 'memory-v2' ? item.group : ''));
	assert.equal(selectionGroups.size, 1, '相同选择只保留一份可复用记录');
	const attempts = entries.filter(item => item.kind === 'memory-v2-attempt') as unknown as {
		requestId?: string; attempt?: number; send?: number; group?: string;
	}[];
	assert.equal(attempts.length, 2, '每次真实派发尝试分别记录，包括发送后失败那次');
	assert.ok(attempts.every(item => typeof item.requestId === 'string' && item.requestId.length > 0, '尝试记录必须带请求号'));
	assert.ok(attempts.every(item => typeof item.send === 'number' && Number.isSafeInteger(item.send)), '尝试记录必须带发送序号');
	assert.ok(attempts.every(item => item.group && selectionGroups.has(item.group)), '尝试必须与可复用选择关联');
	const rawLog = await allTranscriptText(env.transcripts, id);
	assert.equal(rawLog.includes('S3-FIX1-ATTEMPT'), false, '派发尝试记录不保存正文');
});

void test('协议已实际派发后写入传输审计失败，仍然保存材料与派发凭据，不重发请求', async t => {
	let sends = 0;
	const env = await createProtocolVault(t, 'dispatch-audit', async () => {
		sends++;
		return pairedOpenAiCompletionsSse('完成。');
	});
	await env.memory.createRecord(memoryContext(env.cwd), {
		summary: '发布前检查 E2-AUDIT-PRIVATE，无需回显。', conditions: '', scopeType: 'workspace',
		pinned: true, confirmations: { pin: true }, kind: 'cognition',
	});
	const append = env.store.append.bind(env.store);
	let failures = 0;
	env.store.append = async (id, entries, options) => {
		if (entries.some(item => item.type === 'audit' && item.audit.kind === 'transmission' && item.audit.phase === 'dispatched')) {
			failures++;
			throw new Error('模拟实际派发后审计写入失败');
		}
		return append(id, entries, options);
	};
	const id = await env.sessions.createConversation();
	const run = await env.sessions.submit({ conversationId: id, instruction: '核对发布清单。', refs: [{ path: 'note.md' }] },
		{}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(run.status, 'failed');
	assert.equal(failures, 1, '实际拒绝一次传输审计写入');
	assert.equal(sends, 1, '只允许派发一次');
	const entries = (await createConversationStore(env.transcripts).load(id)).runs.flatMap(entry => entry.deliveries ?? []);
	assert.equal(entries.filter(item => item.kind === 'memory-v2-attempt').length, 1, '已发出的这次请求仍应有派发记录');
	assert.ok(entries.some(item => item.kind === 'memory-v2' && item.header.residentCount === 1));
	assert.equal(entries.filter(item => item.kind === 'materials').length, 1);
	assert.ok(!(await allTranscriptText(env.transcripts, id)).includes('E2-AUDIT-PRIVATE'));
});

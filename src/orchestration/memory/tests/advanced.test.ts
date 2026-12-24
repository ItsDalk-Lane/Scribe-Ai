import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { App } from 'obsidian';
import type { Message, ModelRequest, ModelResponse, ModelService, RunContext, RuntimeLayer, ScribeSettings, TaskRequest, ToolModule } from '../../../types';
import { captureRequest } from '../../../communication/requestSnapshot';
import { createContextBuilder, inputBytes, taskMessage } from '../../context/contextBuilder';
import { promptText } from '../../context/promptXml';
import { scanKnowledgeScope } from '../../knowledge';
import { includedNote } from '../../semantic/sourceIndex';
import { createReadDelivery } from '../../../runtime/readDelivery';
import { SkillAccessChangedError } from '../../../skills/mentions';
import { createModelCoordinator } from '../../../runtime/modelCoordinator';
import { createToolCoordinator } from '../../../runtime/toolCoordinator';
import { createToolExecutor } from '../../../tools/executor';
import { createAgentLoop } from '../../../runtime/agentLoop';
import { bindAgent } from '../../../runtime/createAgent';
import { createRunState } from '../../../runtime/runState';
import { emptyModelResponse, fakeStream, fixture } from '../../../runtime/tests/agentFixture';
import { createToolRegistry } from '../../../tools';
import { memoryTools } from '../../../tools/memoryTools';
import type { LocalState } from '../../storage/localState';
import { EmbeddingService } from '../../semantic/backend';
import { createIndex } from '../../semantic/engine';
import { restorePreferences, sourceConsent, type Preferences } from '../../semantic/preferences';
import { Retrieval } from '../../semantic/service';
import { normalizeSettings } from '../../settings/defaults';
import { queuedModelDestination } from '../../settings/modelConnection';
import { createSessionController } from '../../sessionController';
import { createConversationStore } from '../../storage/conversationStore';
import { createConversationSourceRef } from '../sources';
import { memoryDrive, source as genericSource } from './helpers';
import { createLongTermMemoryService, type LongTermMemoryService, type MemoryRun } from '../runtime';
import { memoryRef, memoryReminderMessage } from '../render';
import { memoryRecipientBinding } from '../grant';
import { memoryVectorKey, type MemoryEmbedder } from '../vector';
import type { ConversationStore } from '../../../types';
import type { MemoryEntry } from '../types';

async function appendConversation(store: ConversationStore, id: string, instruction: string) {
	const taskId = 'task-' + id + '-' + Buffer.from(instruction).toString('base64url').slice(0, 10);
	await store.append(id, [
		{ type: 'start', task: { id: taskId, request: { conversationId: id, instruction, refs: [] }, status: 'pending', createdAt: 1, updatedAt: 1 },
			model: { providerId: 'p', model: 'm' } },
		{ type: 'messages', taskId, messages: [{ role: 'user', content: instruction }, { role: 'assistant', content: '旧回复' }] },
		{ type: 'finish', taskId, status: 'done', turn: 1 },
	]);
	return { taskId, ref: await createConversationSourceRef(store, { conversationId: id, kind: 'conversation' }) };
}

function sourceEvidence(id: string, conversationId: string) {
	return { ...genericSource(id), conversationId, branch: 'branch-' + id };
}

function modelStream(requests: ModelRequest[], respond: (request: ModelRequest) => ModelResponse | Promise<ModelResponse>, address = 'https://model.test/chat'): ModelService['stream'] {
	return (request) => {
		requests.push(request);
		const response = Promise.resolve().then(async () => {
			await request.beforeSend?.(address);
			return respond(request);
		});
		return {
			async *[Symbol.asyncIterator]() { yield* fakeStream(await response, request.signal); },
			result: () => response,
			cancel() {},
		};
	};
}

function vectorSimilarities(service: LongTermMemoryService) {
	return (service as unknown as {
		similarities(entries: readonly MemoryEntry[], query: string, signal: AbortSignal): Promise<Map<string, number>>;
	}).similarities.bind(service);
}

async function sessionHarness(t: TestContext, options: {
	stream: ModelService['stream'];
	settings?: ScribeSettings;
	memory?: LongTermMemoryService;
	modules?: ToolModule[];
	modelConnection?: ModelService['modelConnection'];
	root?: { app: App; cwd: string; store: ConversationStore };
}) {
	const { app, cwd } = options.root ?? await fixture(t);
	const store = options.root?.store ?? createConversationStore(join(cwd, 'transcripts'));
	const settings = options.settings ?? normalizeSettings({ providerId: 'p', model: 'm' });
	if (!options.settings) settings.memory = { enabled: true };
	const registry = createToolRegistry(options.modules ?? []);
	const coordinator = createModelCoordinator({
		stream: options.stream,
		contextLimits: () => ({ contextWindow: 128_000, maxTokens: 8_192 }),
	}, createContextBuilder(registry));
	const executor = createToolCoordinator(app, createToolExecutor(registry));
	const runtime: RuntimeLayer = {
		newState: createRunState,
		createAgent: bindAgent(createAgentLoop(coordinator, executor)),
		models: coordinator,
		tools: executor,
	};
	const sessionModels = {
		modelCapabilities: () => ({ tools: true }),
		modelType: () => 'text' as const,
		...(options.modelConnection ? { modelConnection: options.modelConnection } : {}),
		send: async (request: ModelRequest) => options.stream(request).result(),
	};
	const sessions = createSessionController(app, settings, runtime, store, undefined, sessionModels as unknown as NonNullable<Parameters<typeof createSessionController>[5]>,
		undefined, undefined, undefined, undefined, undefined, undefined, undefined, options.memory);
	t.after(() => sessions.dispose());
	return { app, cwd, store, settings, sessions };
}

function contextHarness(run: MemoryRun | undefined, options: { instruction?: string; conversationId?: string; workspace?: string; model?: RunContext['model']; modelConnection?: RunContext['modelDestination'] } = {}) {
	const workspace = options.workspace ?? '/vault';
	const task = { id: 'task-ctx', status: 'running' as const, createdAt: 0, updatedAt: 0,
		request: { conversationId: options.conversationId ?? 'conv-current', instruction: options.instruction ?? '如何处理数据库迁移失败', refs: [],
			workspace: { mode: 'vault' as const, path: workspace } } };
	const ctx = {
		cwd: workspace,
		vaultRoot: workspace,
		model: options.model ?? { providerId: 'test', model: 'model-a' },
		modelDestination: options.modelConnection,
		task,
		observer: {},
		permissions: { canRead: () => false, canWrite: () => false, canCallTool: () => false, canSendOutbound: () => true },
		signal: new AbortController().signal,
		readFiles: new Map(),
		readDelivery: createReadDelivery(),
		memory: run,
	} as unknown as RunContext;
	const builder = createContextBuilder({ all: () => [], find: () => undefined });
	return { ctx, builder, task, workspace };
}

function syntheticMessages(request: ModelRequest): Message[] {
	return request.messages.filter(message => message.role === 'user'
		&& message.promptSections?.some(section => section.nested?.some(child => child.tag === 'memories')));
}

void test('两个独立任务真实上下文：旧锚点按预算重建，同一经验不挂到新输入', async (t) => {
	const { app, cwd } = await fixture(t);
	const store = createConversationStore(join(cwd, 'transcripts'));
	const source = await appendConversation(store, 'conv-source', '旧会话指令');
	const service = createLongTermMemoryService({ vaultRoot: cwd, enabled: () => true, conversationStore: store });
	const memoryStore = await service.storeFor(cwd);
	const experience = await memoryStore.save({
		category: 'experience', title: '数据库迁移失败处理', summary: '先备份再回滚',
		experience: { success: '先备份数据库', steps: ['备份', '迁移'] }, result: '迁移成功', verification: '已核对',
		sources: [source.ref],
	});
	const requests: ModelRequest[] = [];
	let turn = 0;
	const stream = modelStream(requests, () => emptyModelResponse(`任务完成 ${++turn}。`));
	const harness = await sessionHarness(t, { stream, memory: service, root: { app, cwd, store } });
	const conversationId = await harness.sessions.createConversation();
	const first = await harness.sessions.submit({ conversationId, instruction: '数据库迁移失败怎么办', refs: [] }).result;
	assert.equal(first.status, 'done', first.error);
	assert.equal(requests.length, 1);
	assert.equal(syntheticMessages(requests[0]!).length, 1);
	assert.match(requests[0]!.messages.map(promptText).join('\n'), /先备份再回滚/u);

	const second = await harness.sessions.submit({ conversationId, instruction: '数据库迁移失败怎么办', refs: [] }).result;
	assert.equal(second.status, 'done', second.error);
	assert.equal(requests.length, 2);
	const secondRequest = requests[1]!;
	const synthetics = syntheticMessages(secondRequest);
	assert.equal(synthetics.length, 1, '旧锚点与新输入的经验提醒合并为一个临时尾块，不重复挂到多条消息');
	const firstTaskMessageIndex = secondRequest.messages.findIndex(message => message.role === 'user' && message.content.includes('数据库迁移失败怎么办'));
	assert.ok(firstTaskMessageIndex >= 0);
	// 动态召回/经验提醒统一位于整个消息序列的最末，排在全部历史与当前工具回执之后。
	assert.equal(secondRequest.messages.at(-1), synthetics[0]);
	const lastUserIndex = secondRequest.messages.length - 1 - [...secondRequest.messages].reverse()
		.findIndex(message => message.role === 'user' && Boolean(message.content) && !message.promptSections?.length);
	assert.ok(lastUserIndex > firstTaskMessageIndex);
	assert.ok(secondRequest.messages.indexOf(synthetics[0]!) > lastUserIndex);
	assert.equal(secondRequest.memoryTrace?.filter(item => item.origin === 'experience' && item.selected).length, 1);
	assert.doesNotMatch(JSON.stringify((await store.load(conversationId)).runs.flatMap(run => run.state.messages)), /先备份再回滚|<memories>/u);
	assert.equal(experience.status, 'active');
});

void test('记忆索引变化只在尾部追加新版本，头部前缀字节冻结（前缀缓存合同）', async (t) => {
	const { app, cwd } = await fixture(t);
	const store = createConversationStore(join(cwd, 'transcripts'));
	const service = createLongTermMemoryService({ vaultRoot: cwd, enabled: () => true, conversationStore: store });
	const memoryStore = await service.storeFor(cwd);
	await memoryStore.save({ category: 'preference', title: '初始偏好', summary: '初始索引标记甲' });
	const requests: ModelRequest[] = [];
	const stream = modelStream(requests, () => emptyModelResponse('完成。'));
	const harness = await sessionHarness(t, { stream, memory: service, root: { app, cwd, store } });
	const conversationId = await harness.sessions.createConversation();
	const first = await harness.sessions.submit({ conversationId, instruction: '第一次提问', refs: [] }).result;
	assert.equal(first.status, 'done', first.error);
	assert.equal(requests.length, 1);
	// 常驻记忆不再进开场或历史检查点：作为独立一块放在保留历史（含摘要）之后、本轮任务消息之前。
	const residentIndex = (request: ModelRequest) => request.messages.findIndex(message =>
		message.promptSections?.some(section => section.tag === 'memory-index'));
	const residentText = (request: ModelRequest) => {
		const index = residentIndex(request);
		return index < 0 ? '' : (request.messages[index]!.promptSections ?? [])
			.filter(section => section.tag === 'memory-index').map(section => section.text).join('\n');
	};
	const firstIndex = residentIndex(requests[0]!);
	const firstTaskIndex = requests[0]!.messages.findIndex(message => message.role === 'user' && message.content === '第一次提问');
	assert.ok(firstIndex > 0, '开场快照仍在最前，常驻记忆不在开场里');
	assert.equal(firstIndex, firstTaskIndex - 1, '常驻记忆紧跟开场之后、本轮任务消息之前');
	assert.equal(requests[0]!.messages.filter(message => message.promptSections?.some(section => section.tag === 'memory-index')).length, 1);
	const openingBefore = promptText(requests[0]!.messages[0]!);
	assert.match(residentText(requests[0]!), /初始索引标记甲/u);

	// 记忆内容变化：新增一条偏好，使常驻索引文本改变；重新组装只输出当前有效的一份，不残留旧索引或增量。
	await memoryStore.save({ category: 'preference', title: '新增偏好', summary: '追加索引标记乙' });
	const second = await harness.sessions.submit({ conversationId, instruction: '第二次提问', refs: [] }).result;
	assert.equal(second.status, 'done', second.error);
	assert.equal(requests.length, 2);
	const secondRequest = requests[1]!;
	assert.equal(promptText(secondRequest.messages[0]!), openingBefore, '开场快照保持不变，不承载旧记忆索引');
	const secondIndex = residentIndex(secondRequest);
	const secondTaskIndex = secondRequest.messages.findIndex(message => message.role === 'user' && message.content === '第二次提问');
	assert.equal(secondRequest.messages.filter(message => message.promptSections?.some(section => section.tag === 'memory-index')).length, 1, '旧索引与增量不再回放');
	assert.equal(secondIndex, secondTaskIndex - 1, '常驻记忆位于全部保留历史之后、本轮任务消息之前');
	assert.match(residentText(secondRequest), /初始索引标记甲/u);
	assert.match(residentText(secondRequest), /追加索引标记乙/u);
	assert.doesNotMatch(JSON.stringify(secondRequest.messages.slice(0, secondIndex)), /初始索引标记甲|追加索引标记乙/u, '历史与开场不再携带记忆索引');
});

void test('压缩移除原锚点后解除去重，新输入重新召回同一经验', async () => {
	const host = memoryDrive();
	let enabled = true;
	const service = createLongTermMemoryService({
		vaultRoot: '/vault', drive: host.drive, journal: host.journal,
		enabled: () => enabled,
		conversationStore: { load: async (id) => {
			if (id !== 'conv-old') throw new Error('missing');
			return { id, runs: [{ request: { instruction: '旧会话' }, state: { taskId: 'old-task', status: 'done',
				messages: [{ id: 'm1', role: 'user', content: '旧会话' }] } }] };
		} },
	});
	const store = await service.storeFor('/vault');
	await store.save({
		category: 'experience', title: '数据库迁移失败处理', summary: '先备份再回滚',
		experience: { success: '先备份', steps: ['备份'] }, result: '迁移成功', verification: '已核对',
		sources: [{ ...sourceEvidence('old', 'conv-old'), kind: 'conversation', taskId: undefined, messageId: undefined, branch: 'conv-old' }],
	});
	const run1 = service.createRun({ workspacePath: '/vault', conversationId: 'conv-current', taskId: 'task-1' });
	run1.resident = async () => ({ refs: [], trace: [] });
	const first = contextHarness(run1, { instruction: '数据库迁移失败怎么办' });
	first.ctx.task.id = 'task-1';
	const req1 = await first.builder.build(first.ctx, [taskMessage(first.ctx.task.request)], 100_000);
	assert.equal(syntheticMessages(req1).length, 1);
	run1.dispose();

	const historyTask = taskMessage({ conversationId: 'conv-current', instruction: '数据库迁移失败怎么办', refs: [] });
	const historyAssistant: Message = { role: 'assistant', content: '已处理。' };
	const run2 = service.createRun({ workspacePath: '/vault', conversationId: 'conv-current', taskId: 'task-2' });
	run2.resident = async () => ({ refs: [], trace: [] });
	const second = contextHarness(run2, { instruction: '数据库迁移失败怎么办' });
	second.ctx.task.id = 'task-2';
	second.ctx.history = [historyTask, historyAssistant];
	second.ctx.historySources = new Map([
		[historyTask, { source: { taskId: 'task-1', messageIndex: 0 }, original: historyTask }],
		[historyAssistant, { source: { taskId: 'task-1', messageIndex: 1 }, original: historyAssistant }],
	]);
	const req2 = await second.builder.build(second.ctx, [taskMessage(second.ctx.task.request)], 100_000);
	const synthetics2 = syntheticMessages(req2);
	assert.equal(synthetics2.length, 1, '旧锚点仍可见时只重建旧提醒，不挂到新输入');
	const historyInput = req2.messages.find(message => message.role === 'user' && !message.promptSections?.length && message.content.includes('数据库迁移失败怎么办'));
	assert.ok(historyInput);
	assert.equal(req2.messages.at(-1), synthetics2[0], '动态提醒统一放在消息序列最末');
	run2.dispose();

	// 模拟压缩后旧任务消息不再在上下文里：锚点退出，去重解除，新输入重新召回。
	const run3 = service.createRun({ workspacePath: '/vault', conversationId: 'conv-current', taskId: 'task-3' });
	run3.resident = async () => ({ refs: [], trace: [] });
	const third = contextHarness(run3, { instruction: '数据库迁移失败怎么办' });
	third.ctx.task.id = 'task-3';
	third.task.request.conversationId = 'conv-current';
	third.ctx.history = [];
	third.ctx.historySources = new Map();
	const req3 = await third.builder.build(third.ctx, [taskMessage(third.ctx.task.request)], 100_000);
	const synthetics3 = syntheticMessages(req3);
	assert.equal(synthetics3.length, 1, '锚点退出后重新匹配可再次召回');
	let latestInput: Message | undefined;
	for (let index = req3.messages.length - 1; index >= 0; index--) {
		const message = req3.messages[index]!;
		if (message.role === 'user' && !message.promptSections?.length) { latestInput = message; break; }
	}
	assert.ok(latestInput);
	assert.equal(req3.messages.at(-1), synthetics3[0], '动态提醒合并放在最末临时尾块');
	run3.dispose();
	void enabled;
});

void test('临时引用表绑定会话、工作区、接收方且禁用后不沿用，并释放每任务订阅', async () => {
	const host = memoryDrive();
	let enabled = true;
	let subscribed = 0;
	const service = createLongTermMemoryService({
		vaultRoot: '/vault', drive: host.drive, journal: host.journal, enabled: () => enabled,
	});
	const store = await service.storeFor('/vault');
	const originalSubscribe = store.subscribe.bind(store);
	store.subscribe = (listener) => {
		subscribed++;
		const off = originalSubscribe(listener);
		return () => { subscribed--; off(); };
	};
	const entry = await store.save({
		category: 'experience', title: '数据库迁移失败处理', summary: '先备份再回滚',
		experience: { success: '先备份', steps: ['备份'] }, result: '成功', verification: '核对',
		sources: [sourceEvidence('anchor', 'conv-old')],
	});
	const ref = memoryRef(entry);
	const selected = [{ entry, score: 0.9, lexical: 0.9 }];
	const run = service.createRun({ workspacePath: '/vault', conversationId: 'conv-a', taskId: 'task-a' });
	run.resident = async () => ({ refs: [], trace: [] });
	const { builder, ctx } = contextHarness(run, { instruction: '数据库迁移失败怎么办' });
	await builder.build(ctx, [taskMessage(ctx.task.request)], 100_000);
	assert.equal(subscribed, 1);
	const key = `task:${ctx.task.id}:initial`;
	const recipient = JSON.stringify(['{"providerId":"test","model":"model-a","reasoning":null}', '', '', '', '', '', '']);
	// 直接验证绑定键：会话、工作区、接收方不同都不沿用，禁用会清空。
	run.saveAnchor(recipient, key, selected, false);
	assert.equal((await run.anchors(recipient, [key])).length, 1);
	assert.equal((await run.anchors('other-recipient', [key])).length, 0);
	const otherWorkspace = service.createRun({ workspacePath: '/other', conversationId: 'conv-a', taskId: 'task-b' });
	assert.equal((await otherWorkspace.anchors(recipient, [key])).length, 0);
	const otherConversation = service.createRun({ workspacePath: '/vault', conversationId: 'conv-b', taskId: 'task-c' });
	assert.equal((await otherConversation.anchors(recipient, [key])).length, 0);
	enabled = false;
	const disabledRun = service.createRun({ workspacePath: '/vault', conversationId: 'conv-a', taskId: 'task-d' });
	assert.deepEqual(await disabledRun.anchors(recipient, [key]), []);
	enabled = true;
	const reenabledRun = service.createRun({ workspacePath: '/vault', conversationId: 'conv-a', taskId: 'task-e' });
	assert.deepEqual(await reenabledRun.anchors(recipient, [key]), []);
	run.dispose();
	assert.equal(subscribed, 0, '任务结束必须释放存储订阅');
	otherWorkspace.dispose();
	otherConversation.dispose();
	disabledRun.dispose();
	reenabledRun.dispose();
	void ref;
});

void test('空库不注入 0 条概览、不标记含证据，也不损害请求快照', async () => {
	const service = createLongTermMemoryService({ vaultRoot: '/empty', drive: memoryDrive().drive, journal: memoryDrive().journal, enabled: () => true });
	const run = service.createRun({ workspacePath: '/empty', conversationId: 'conv-empty', taskId: 'task-empty' });
	const { ctx, builder } = contextHarness(run, { instruction: '普通问题', workspace: '/empty' });
	const request = await builder.build(ctx, [taskMessage(ctx.task.request)], 100_000);
	assert.doesNotMatch(request.messages.map(promptText).join('\n'), /memory-index|Overview|<memories>/u);
	assert.equal(request.containsLocalEvidence, undefined);
	assert.equal(request.memoryTrace, undefined);
	const saved: import('../../../types').ModelRequestSnapshot[] = [];
	await captureRequest({
		...(request.containsLocalEvidence ? { containsLocalEvidence: true } : {}),
		taskId: 'run', requestId: 'm', attempt: 0,
		record: async row => { saved.push(row); },
	}, {
		method: 'POST', address: 'https://example.org/chat', baseUrl: 'https://example.org', api: 'test',
		providerId: 'test', model: 'local', headers: {}, body: JSON.stringify({ value: '原请求正文' }), source: 'wire',
	});
	assert.equal(saved[0]?.bodyText, undefined);
	assert.ok(JSON.stringify(saved).includes('原请求正文'));
	await request.beforeSend?.('https://example.org/chat');
	run.dispose();
});

void test('缺少结果或验证说明的经验即使 active 且有来源也不能自动召回', async () => {
	const host = memoryDrive();
	const service = createLongTermMemoryService({
		vaultRoot: '/vault', drive: host.drive, journal: host.journal, enabled: () => true,
		conversationStore: { load: async id => ({ id, runs: [{ request: { instruction: '旧会话' }, state: { taskId: 'old', status: 'done',
			messages: [{ id: 'm', role: 'user', content: '旧会话' }] } }] }) },
	});
	const store = await service.storeFor('/vault');
	const base = {
		category: 'experience' as const, title: '数据库迁移失败处理', summary: '先备份再回滚',
		experience: { success: '先备份', steps: ['备份'] }, sources: [sourceEvidence('j', 'conv-old')],
	};
	const noResult = await store.save({ ...base, title: '数据库迁移失败无结果处理', result: '', verification: '已验证' });
	const noVerification = await store.save({ ...base, title: '数据库迁移失败无验证处理', result: '成功', verification: '' });
	const neither = await store.save({ ...base, title: '数据库迁移失败空说明处理', result: '', verification: '' });
	const good = await store.save({ ...base, title: '数据库迁移失败完整经验处理', result: '成功', verification: '已验证' });
	const run = service.createRun({ workspacePath: '/vault', conversationId: 'conv-current', taskId: 'task-j' });
	const recalled = await run.recall({ key: 'task:task-j:initial', query: '数据库迁移失败', conversationId: 'conv-current' });
	assert.deepEqual(recalled.map(item => item.entry.id), [good.id]);
	for (const entry of [noResult, noVerification, neither]) {
		assert.ok(!recalled.some(item => item.entry.id === entry.id));
	}
	run.dispose();
});

void test('真实来源校验：不存在、改变、删除时阻止发送并使记忆失效，重新核算独立来源', async (t) => {
	const { cwd } = await fixture(t);
	const store = createConversationStore(join(cwd, 'transcripts'));
	const sourceA = await appendConversation(store, 'conv-source-a', '旧会话 A');
	const service = createLongTermMemoryService({ vaultRoot: cwd, enabled: () => true, conversationStore: store });
	const memory = await service.storeFor(cwd);
	const missing = await memory.save({
		category: 'preference', title: '来源不存在的偏好', summary: '不应发送',
		sources: [{ kind: 'conversation', conversationId: 'conv-never-existed', sourceVersion: 'never', branch: 'conv-never-existed' }],
	});
	const runMissing = service.createRun({ workspacePath: cwd, conversationId: 'conv-current', taskId: 'task-missing' });
	const missingCtx = contextHarness(runMissing, { instruction: '普通问题', workspace: cwd });
	const missingRequest = await missingCtx.builder.build(missingCtx.ctx, [taskMessage(missingCtx.ctx.task.request)], 100_000);
	assert.match(missingRequest.messages.map(promptText).join('\n'), /来源不存在的偏好/u);
	await assert.rejects(missingRequest.beforeSend!('https://model.test/chat'), error => error instanceof SkillAccessChangedError);
	assert.equal((await memory.get(missing.id))?.status, 'invalid');
	const missingRetry = await missingCtx.builder.build(missingCtx.ctx, [taskMessage(missingCtx.ctx.task.request)], 100_000);
	assert.doesNotMatch(missingRetry.messages.map(promptText).join('\n'), /来源不存在的偏好/u);
	runMissing.dispose();

	// 改变已提交来源：旧请求作废，记忆来源被撤回且不会复活。
	const changed = await memory.save({
		category: 'experience', title: '会变化的来源经验', summary: '先备份再回滚',
		experience: { success: '先备份', steps: ['备份'] }, result: '成功', verification: '已核对',
		sources: [sourceA.ref],
	});
	const runChanged = service.createRun({ workspacePath: cwd, conversationId: 'conv-current', taskId: 'task-changed' });
	const changedCtx = contextHarness(runChanged, { instruction: '会变化的来源经验', workspace: cwd });
	const changedRequest = await changedCtx.builder.build(changedCtx.ctx, [taskMessage(changedCtx.ctx.task.request)], 100_000);
	await changedRequest.beforeSend!('https://model.test/chat');
	await appendConversation(store, 'conv-source-a', '来源被改写');
	await assert.rejects(changedRequest.beforeSend!('https://model.test/chat'), error => error instanceof SkillAccessChangedError);
	const changedEntry = await memory.get(changed.id);
	assert.equal(changedEntry?.status, 'invalid');
	assert.equal(changedEntry?.evidence.every(item => !item.active), true);
	const changedRetry = await changedCtx.builder.build(changedCtx.ctx, [taskMessage(changedCtx.ctx.task.request)], 100_000);
	assert.equal(syntheticMessages(changedRetry).length, 0);
	await assert.rejects(memory.save({
		category: 'experience', title: '同源复活', summary: '不应复活',
		experience: { success: 'x', steps: [] }, result: 'x', verification: 'x', sources: [sourceA.ref],
	}), /来源|复活|排除/u);
	runChanged.dispose();

	// 删除来源会话：同样阻止并撤回。
	const sourceC = await appendConversation(store, 'conv-source-c', '旧会话 C');
	const deletedEntry = await memory.save({
		category: 'experience', title: '会被删除来源的经验', summary: '核对来源',
		experience: { success: '核对', steps: ['核对'] }, result: '成功', verification: '已核对',
		sources: [sourceC.ref],
	});
	const runDeleted = service.createRun({ workspacePath: cwd, conversationId: 'conv-current', taskId: 'task-deleted' });
	const deletedCtx = contextHarness(runDeleted, { instruction: '会被删除来源的经验', workspace: cwd });
	const deletedRequest = await deletedCtx.builder.build(deletedCtx.ctx, [taskMessage(deletedCtx.ctx.task.request)], 100_000);
	await deletedRequest.beforeSend!('https://model.test/chat');
	const summary = await store.getSummary('conv-source-c');
	await store.delete('conv-source-c', summary);
	await assert.rejects(deletedRequest.beforeSend!('https://model.test/chat'), error => error instanceof SkillAccessChangedError);
	assert.equal((await memory.get(deletedEntry.id))?.status, 'invalid');
	runDeleted.dispose();

	// 独立来源重新核算：撤回一个坏来源后，仍有有效独立来源的记忆保持可用。
	const sourceD = await appendConversation(store, 'conv-source-d', '旧会话 D');
	const sourceE = await appendConversation(store, 'conv-source-e', '旧会话 E');
	const independent = await memory.save({
		category: 'preference', title: '双来源偏好', summary: '两个独立来源',
		sources: [sourceD.ref, sourceE.ref],
	});
	assert.equal(independent.evidence.filter(item => item.active).length, 2);
	const runIndependent = service.createRun({ workspacePath: cwd, conversationId: 'conv-current', taskId: 'task-independent' });
	const independentCtx = contextHarness(runIndependent, { instruction: '普通问题', workspace: cwd });
	const independentRequest = await independentCtx.builder.build(independentCtx.ctx, [taskMessage(independentCtx.ctx.task.request)], 100_000);
	await independentRequest.beforeSend!('https://model.test/chat');
	// sourceB 改变后只撤回 B，保留 A 的独立来源。
	await appendConversation(store, 'conv-source-e', 'E 改写');
	await assert.rejects(independentRequest.beforeSend!('https://model.test/chat'), error => error instanceof SkillAccessChangedError);
	const after = await memory.get(independent.id);
	assert.equal(after?.status, 'active');
	assert.equal(after?.evidence.filter(item => item.active).length, 1);
	assert.equal(after?.evidence.find(item => item.active)?.source.conversationId, 'conv-source-d');
	runIndependent.dispose();
});

void test('来源临时不可用不持久撤销，恢复后可继续校验且不每步加载全部来源', async (t) => {
	const { cwd } = await fixture(t);
	const store = createConversationStore(join(cwd, 'transcripts'));
	const source = await appendConversation(store, 'conv-source-temp', '临时来源会话');
	let failing = false;
	let loads = 0;
	const flaky = {
		load: async (id: string) => {
			loads++;
			if (failing) throw new Error('temporary storage unavailable');
			return store.load(id);
		},
	};
	const service = createLongTermMemoryService({ vaultRoot: cwd, enabled: () => true, conversationStore: flaky });
	const memory = await service.storeFor(cwd);
	const pref = await memory.save({ category: 'preference', title: '临时来源偏好', summary: '仍然有效', sources: [source.ref] });
	const experience = await memory.save({
		category: 'experience', title: '临时来源经验', summary: '先备份再回滚',
		experience: { success: '先备份', steps: ['备份'] }, result: '成功', verification: '已核对',
		sources: [source.ref],
	});
	const run = service.createRun({ workspacePath: cwd, conversationId: 'conv-current', taskId: 'task-temp' });
	const ctx = contextHarness(run, { instruction: '临时来源经验', workspace: cwd });
	const request = await ctx.builder.build(ctx.ctx, [taskMessage(ctx.ctx.task.request)], 100_000);
	assert.equal(loads, 0, '组装阶段不逐条加载会话来源');
	assert.match(request.messages.map(promptText).join('\n'), /临时来源偏好/u);
	failing = true;
	await assert.rejects(request.beforeSend!('https://model.test/chat'), error => error instanceof SkillAccessChangedError);
	assert.equal(loads, 1, '同一次发送复核只加载一次相同来源会话');
	const storedPref = await memory.get(pref.id);
	const storedExperience = await memory.get(experience.id);
	assert.equal(storedPref?.status, 'active');
	assert.equal(storedPref?.evidence.filter(item => item.active).length, 1);
	assert.equal(storedExperience?.status, 'active');
	assert.equal(storedExperience?.evidence.filter(item => item.active).length, 1);
	// 临时不可用期间重建会跳过相关记忆发送，而不是永久撤回。
	const duringOutage = await ctx.builder.build(ctx.ctx, [taskMessage(ctx.ctx.task.request)], 100_000);
	assert.doesNotMatch(duringOutage.messages.map(promptText).join('\n'), /临时来源偏好|先备份再回滚/u);
	failing = false;
	await request.beforeSend!('https://model.test/chat');
	run.dispose();
});

void test('真实前台 dialog 与普通主聊可用记忆，自动化任务不可用，且任务结束释放订阅', async (t) => {
	const { app, cwd } = await fixture(t);
	const store = createConversationStore(join(cwd, 'transcripts'));
	const source = await appendConversation(store, 'conv-source-dialog', '旧会话');
	const service = createLongTermMemoryService({ vaultRoot: cwd, enabled: () => true, conversationStore: store });
	const memory = await service.storeFor(cwd);
	let activeSubscriptions = 0;
	const originalSubscribe = memory.subscribe.bind(memory);
	memory.subscribe = (listener) => {
		activeSubscriptions++;
		const off = originalSubscribe(listener);
		return () => { activeSubscriptions--; off(); };
	};
	await memory.save({ category: 'preference', title: '前台偏好', summary: '先写测试' });
	await memory.save({
		category: 'experience', title: '数据库迁移失败处理', summary: '先备份再回滚',
		experience: { success: '先备份', steps: ['备份'] }, result: '成功', verification: '已核对',
		sources: [source.ref],
	});
	const requests: ModelRequest[] = [];
	const stream = modelStream(requests, () => emptyModelResponse('完成。'));
	const harness = await sessionHarness(t, { stream, memory: service, root: { app, cwd, store } });
	const dialogId = await harness.sessions.createConversation();
	const dialog = await harness.sessions.submit({
		conversationId: dialogId, conversationKind: 'dialog', instruction: '数据库迁移失败怎么办', refs: [],
	}, {}, undefined, { rememberConversation: false }).result;
	assert.equal(dialog.status, 'done', dialog.error);
	assert.equal(requests.length, 1);
	const dialogText = requests[0]!.messages.map(promptText).join('\n');
	assert.match(dialogText, /前台偏好/u);
	assert.match(dialogText, /<system-reminder>[\s\S]*<memories>[\s\S]*先备份再回滚/u);
	assert.equal(requests[0]!.containsLocalEvidence, true);
	assert.equal(activeSubscriptions, 0, '真实任务结束应释放订阅');

	const automationId = await harness.sessions.createConversation();
	const automation = await harness.sessions.submit({
		conversationId: automationId, instruction: '数据库迁移失败怎么办', refs: [], automation: true,
	}, {}, undefined, { rememberConversation: false }).result;
	assert.equal(automation.status, 'done', automation.error);
	assert.equal(requests.length, 2);
	const automationText = requests[1]!.messages.map(promptText).join('\n');
	assert.doesNotMatch(automationText, /前台偏好|先备份再回滚|memory-index|<memories>/u);
	assert.equal(requests[1]!.containsLocalEvidence, undefined);
	assert.equal(activeSubscriptions, 0);
});

void test('记忆绑定已授权模型接收方：错误实际地址被拒绝，正确地址、重试复核和插话都被覆盖', async (t) => {
	const { app, cwd } = await fixture(t);
	const store = createConversationStore(join(cwd, 'transcripts'));
	const source = await appendConversation(store, 'conv-source-h', '旧会话');
	const service = createLongTermMemoryService({ vaultRoot: cwd, enabled: () => true, conversationStore: store });
	const memory = await service.storeFor(cwd);
	await memory.save({ category: 'preference', title: '接收方偏好', summary: '必须核对地址' });
	const experience = await memory.save({
		category: 'experience', title: '数据库迁移失败处理', summary: '先备份再回滚',
		experience: { success: '先备份', steps: ['备份'] }, result: '成功', verification: '已核对',
		sources: [source.ref],
	});
	const connection = () => ({ api: 'openai-completions' as const, source: 'configured' as const, baseUrl: 'https://expected-model.test/v1' });
	const settings = normalizeSettings({ providerId: 'p', model: 'm' });
	settings.memory = { enabled: true };

	const wrongRequests: ModelRequest[] = [];
	let wrongSent = 0;
	const wrongStream: ModelService['stream'] = (request) => {
		wrongRequests.push(request);
		const response = Promise.resolve().then(async () => {
			await request.beforeSend?.('https://other-model.test/chat');
			wrongSent++;
			return emptyModelResponse('完成。');
		});
		return { async *[Symbol.asyncIterator]() { yield* fakeStream(await response, request.signal); }, result: () => response, cancel() {} };
	};
	const wrongHarness = await sessionHarness(t, {
		stream: wrongStream, settings, memory: service, root: { app, cwd, store }, modelConnection: connection,
	});
	const wrongId = await wrongHarness.sessions.createConversation();
	const wrong = await wrongHarness.sessions.submit({ conversationId: wrongId, instruction: '数据库迁移失败怎么办', refs: [] }).result;
	assert.equal(wrong.status, 'failed');
	assert.match(wrong.error ?? '', /接收地址|已授权接收方/u);
	assert.equal(wrongSent, 0, '错误地址绝不派发');
	assert.ok(wrongRequests[0]?.messages.some(message => message.promptSections?.some(section => section.tag === 'memory-index')));

	const goodRequests: ModelRequest[] = [];
	let goodSent = 0;
	const goodStream: ModelService['stream'] = (request) => {
		goodRequests.push(request);
		const response = Promise.resolve().then(async () => {
			await request.beforeSend?.('https://expected-model.test/v1/chat/completions');
			goodSent++;
			return emptyModelResponse('完成。');
		});
		return { async *[Symbol.asyncIterator]() { yield* fakeStream(await response, request.signal); }, result: () => response, cancel() {} };
	};
	const goodHarness = await sessionHarness(t, {
		stream: goodStream, settings, memory: service, root: { app, cwd, store }, modelConnection: connection,
	});
	const goodId = await goodHarness.sessions.createConversation();
	const good = await goodHarness.sessions.submit({ conversationId: goodId, instruction: '数据库迁移失败怎么办', refs: [] }).result;
	assert.equal(good.status, 'done', good.error);
	assert.equal(goodSent, 1);
	assert.match(goodRequests[0]!.messages.map(promptText).join('\n'), /先备份再回滚/u);

	// 同一请求重试/插话语境下每次发送前都核对实际地址。
	const run = service.createRun({ workspacePath: cwd, conversationId: 'conv-h-direct', taskId: 'task-h-direct' });
	const steerText = '数据库迁移失败还要检查什么';
	const steer: Message = { role: 'user', id: 'steer:h', content: steerText, taskPrompt: { instruction: steerText.length, references: 0, quotes: 0 } };
	const { ctx, builder } = contextHarness(run, {
		instruction: '数据库迁移失败怎么办', conversationId: 'conv-h-direct', workspace: cwd,
		modelConnection: { providerId: 'p', model: 'm', baseUrl: 'https://expected-model.test/v1', api: 'openai-completions', fingerprint: 'fp' },
	});
	ctx.task.id = 'task-h-direct';
	const request = await builder.build(ctx, [taskMessage(ctx.task.request), steer], 100_000);
	await request.beforeSend!('https://expected-model.test/v1/chat/completions');
	await assert.rejects(request.beforeSend!('https://other-model.test/chat'), /接收地址/u);
	run.dispose();

	// 排队消息同样按已确认接收方绑定实际发送地址。
	const queueRequests: ModelRequest[] = [];
	let queueSent = 0;
	const wrongQueueStream: ModelService['stream'] = (queuedRequest) => {
		queueRequests.push(queuedRequest);
		const response = Promise.resolve().then(async () => {
			await queuedRequest.beforeSend?.('https://other-model.test/chat');
			queueSent++;
			return emptyModelResponse('完成。');
		});
		return { async *[Symbol.asyncIterator]() { yield* fakeStream(await response, queuedRequest.signal); }, result: () => response, cancel() {} };
	};
	const queueHarness = await sessionHarness(t, {
		stream: wrongQueueStream, settings, memory: service, root: { app, cwd, store }, modelConnection: connection,
	});
	const queuedConversation = await queueHarness.sessions.createConversation();
	const queuedRoute = queuedModelDestination({ providerId: 'p', model: 'm' }, connection)!;
	const queuedMessage = {
		id: 'queued-h', destination: queuedRoute,
		request: { conversationId: queuedConversation, instruction: '数据库迁移失败怎么办', refs: [] },
	};
	await store.enqueue(queuedConversation, queuedMessage);
	const queuedResult = await queueHarness.sessions.submitQueued(queuedMessage, {}, () => {}).result;
	assert.equal(queuedResult.status, 'failed');
	assert.equal(queueSent, 0, '排队消息发往错误地址也必须阻止');
	assert.ok(queueRequests[0]?.messages.some(message => message.promptSections?.some(section => section.tag === 'memory-index')));
	void experience;
});

void test('真实工具链 SearchMemory 能获得运行时记忆上下文并展开结果', async (t) => {
	const { app, cwd } = await fixture(t);
	const store = createConversationStore(join(cwd, 'transcripts'));
	const source = await appendConversation(store, 'conv-source-tool', '旧会话');
	const service = createLongTermMemoryService({ vaultRoot: cwd, enabled: () => true, conversationStore: store });
	await (await service.storeFor(cwd)).save({
		category: 'experience', title: '数据库迁移失败处理', summary: '先备份再回滚',
		experience: { success: '先备份', steps: ['备份'] }, result: '成功', verification: '已核对',
		sources: [source.ref],
	});
	const requests: ModelRequest[] = [];
	const stream = modelStream(requests, (request) => {
		if (request.messages.some(message => message.role === 'tool' && message.toolCallId === 'mem-call')) return emptyModelResponse('完成。');
		return emptyModelResponse('', [{ id: 'mem-call', name: 'SearchMemory', input: { query: '数据库迁移失败', intent: '搜索长期记忆' } }]);
	});
	const harness = await sessionHarness(t, { stream, memory: service, modules: [memoryTools], root: { app, cwd, store } });
	const conversationId = await harness.sessions.createConversation();
	const state = await harness.sessions.submit({
		conversationId, instruction: '使用 SearchMemory 搜索长期记忆里的数据库迁移经验', refs: [],
	}).result;
	assert.equal(state.status, 'done', state.error);
	assert.equal(requests.length, 2);
	assert.ok(requests[0]!.tools.some(tool => tool.name === 'SearchMemory'), '工具列表应展示 SearchMemory');
	const toolResult = requests[1]!.messages.find(message => message.role === 'tool' && message.toolCallId === 'mem-call');
	assert.ok(toolResult && toolResult.role === 'tool');
	assert.equal(toolResult.isError, false);
	assert.match(toolResult.content, /先备份再回滚/u);
	assert.doesNotMatch(toolResult.content, /not authorized/u);
	assert.equal(requests[1]!.containsLocalEvidence, true);
	assert.doesNotMatch(JSON.stringify(state.messages), /先备份再回滚/u);
});

void test('提交、排队、插话与续作冻结记忆授权及接收方，实时开关只做交集且旧记录保守不注入', { timeout: 15_000 }, async (t) => {
	const { app, cwd } = await fixture(t);
	const store = createConversationStore(join(cwd, 'transcripts'));
	const settings = normalizeSettings({ providerId: 'p', model: 'm' });
	const service = createLongTermMemoryService({
		vaultRoot: cwd, enabled: () => settings.memory?.enabled === true, conversationStore: store,
	});
	settings.memory = { enabled: true };
	const memory = await service.storeFor(cwd);
	await memory.save({ category: 'preference', title: '冻结授权偏好', summary: '不能追授的偏好' });
	const requests: ModelRequest[] = [];
	const stream = modelStream(requests, () => emptyModelResponse('完成。'));
	const harness = await sessionHarness(t, { stream, settings, memory: service, root: { app, cwd, store } });
	const hasPreference = (request: ModelRequest | undefined) => /冻结授权偏好|不能追授的偏好/u.test(request?.messages.map(promptText).join('\n') ?? '');

	// 直接提交：关闭时提交，返回句柄后、启动前打开开关不能追授旧任务；dialog 与普通主聊一致。
	const mainId = await harness.sessions.createConversation();
	settings.memory = { enabled: false };
	const pendingMain = harness.sessions.submit({ conversationId: mainId, instruction: '普通主聊问题', refs: [] });
	settings.memory = { enabled: true };
	const main = await pendingMain.result;
	assert.equal(main.status, 'done', main.error);
	assert.equal(hasPreference(requests.at(-1)), false, '主聊旧任务不能因新开关附带偏好');
	const dialogId = await harness.sessions.createConversation();
	settings.memory = { enabled: false };
	const pendingDialog = harness.sessions.submit({ conversationId: dialogId, instruction: '普通对话框问题', refs: [], conversationKind: 'dialog' });
	settings.memory = { enabled: true };
	const dialog = await pendingDialog.result;
	assert.equal(dialog.status, 'done', dialog.error);
	assert.equal(hasPreference(requests.at(-1)), false, '对话框旧任务不能因新开关附带偏好');

	// 授权提交后关闭实时开关：交集为空，旧请求绝不发送记忆。
	const liveOffId = await harness.sessions.createConversation();
	settings.memory = { enabled: true };
	const pendingOff = harness.sessions.submit({ conversationId: liveOffId, instruction: '普通主聊问题', refs: [] });
	settings.memory = { enabled: false };
	const liveOff = await pendingOff.result;
	assert.equal(liveOff.status, 'done', liveOff.error);
	assert.equal(hasPreference(requests.at(-1)), false);

	// 普通授权仍可用。
	const normalId = await harness.sessions.createConversation();
	settings.memory = { enabled: true };
	const normal = await harness.sessions.submit({ conversationId: normalId, instruction: '普通主聊问题', refs: [] }).result;
	assert.equal(normal.status, 'done', normal.error);
	assert.equal(hasPreference(requests.at(-1)), true);

	// 排队：入队时冻结；入队后打开开关、关闭开关或旧队列缺少授权都不能获得记忆。
	const queueOffId = await harness.sessions.createConversation();
	settings.memory = { enabled: false };
	const queuedOff = { id: 'q-off-on', request: { conversationId: queueOffId, instruction: '排队关闭时', refs: [] } };
	await store.enqueue(queueOffId, queuedOff);
	settings.memory = { enabled: true };
	const queuedOffResult = await harness.sessions.submitQueued(queuedOff, {}, () => {}).result;
	assert.equal(queuedOffResult.status, 'done', queuedOffResult.error);
	assert.equal(hasPreference(requests.at(-1)), false, '入队时关闭不能被之后打开开关追授');
	const queueOnId = await harness.sessions.createConversation();
	settings.memory = { enabled: true };
	const queuedOn = { id: 'q-on-off', request: { conversationId: queueOnId, instruction: '排队开启时', refs: [] } };
	await store.enqueue(queueOnId, queuedOn);
	settings.memory = { enabled: false };
	const queuedOnResult = await harness.sessions.submitQueued(queuedOn, {}, () => {}).result;
	assert.equal(queuedOnResult.status, 'done', queuedOnResult.error);
	assert.equal(hasPreference(requests.at(-1)), false, '实时开关关闭时排队任务不能用记忆');
	const queueNormalId = await harness.sessions.createConversation();
	settings.memory = { enabled: true };
	const queuedNormal = { id: 'q-normal', request: { conversationId: queueNormalId, instruction: '排队普通', refs: [] } };
	await store.enqueue(queueNormalId, queuedNormal);
	const queuedNormalResult = await harness.sessions.submitQueued(queuedNormal, {}, () => {}).result;
	assert.equal(queuedNormalResult.status, 'done', queuedNormalResult.error);
	assert.equal(hasPreference(requests.at(-1)), true);

	// 旧队列（没有授权记录）在开关打开时也保守不注入。
	const oldStore = createConversationStore(join(cwd, 'transcripts'));
	await oldStore.createEmpty('old-queue-conv');
	const oldQueued = { id: 'old-queue-row', request: { conversationId: 'old-queue-conv', instruction: '旧队列问题', refs: [] } };
	await oldStore.enqueue('old-queue-conv', oldQueued);
	settings.memory = { enabled: true };
	const oldQueuedResult = await harness.sessions.submitQueued(oldQueued, {}, () => {}).result;
	assert.equal(oldQueuedResult.status, 'done', oldQueuedResult.error);
	assert.equal(hasPreference(requests.at(-1)), false);

	// 旧续作（没有授权记录）同样保守不注入；新的普通授权队列/续作路径保持可用。
	await oldStore.createEmpty('old-resume-conv');
	const oldTaskId = 'old-resume-task';
	await oldStore.append('old-resume-conv', [
		{ type: 'start', task: { id: oldTaskId, request: { conversationId: 'old-resume-conv', instruction: '旧续作问题', refs: [] }, status: 'pending', createdAt: 1, updatedAt: 1 },
			model: { providerId: 'p', model: 'm' } },
		{ type: 'messages', taskId: oldTaskId, messages: [{ role: 'user', content: '旧续作问题' }] },
	]);
	const oldResumed = await harness.sessions.resume('old-resume-conv', oldTaskId).result;
	assert.equal(oldResumed.status, 'done', oldResumed.error);
	assert.equal(hasPreference(requests.at(-1)), false);

	// 插话：插话时关闭开关，随后打开开关不能追授该插话；普通授权插话仍可召回经验。
	const source = await appendConversation(store, 'conv-steer-source', '旧会话');
	await memory.save({
		category: 'experience', title: '数据库迁移失败处理', summary: '先备份再回滚',
		experience: { success: '先备份', steps: ['备份'] }, result: '成功', verification: '已核对',
		sources: [source.ref],
	});
	const runSteer = async (freezeOff: boolean) => {
		const seen: ModelRequest[] = [];
		let activeRun: { taskId: string; result: Promise<{ status: string; error?: string }> } | undefined;
		let activeSessions: { steer(taskId: string, message: { id: string; request: TaskRequest }): Promise<void> } | undefined;
		let activeConversationId = '';
		let steeringDelivery: Promise<void> | undefined;
		let steerMessage = { id: `steer-${freezeOff ? 'off' : 'on'}`, request: {} as TaskRequest };
		const steerStream: ModelService['stream'] = (request) => {
			seen.push(request);
			const response = Promise.resolve().then(async () => {
				await request.beforeSend?.('https://model.test/chat');
				if (seen.length === 1) {
					if (freezeOff) settings.memory = { enabled: false };
					await store.enqueue(activeConversationId, steerMessage);
					if (freezeOff) settings.memory = { enabled: true };
					// 第一段回复生成时登记插话；不能等待投递完成，否则会与当前模型回复互相等待。
					steeringDelivery = activeSessions!.steer(activeRun!.taskId, steerMessage);
				}
				return emptyModelResponse('回答 ' + seen.length);
			});
			return { async *[Symbol.asyncIterator]() { yield* fakeStream(await response, request.signal); }, result: () => response, cancel() {} };
		};
		settings.memory = { enabled: true };
		const steerHarness = await sessionHarness(t, { stream: steerStream, settings, memory: service, root: { app, cwd, store } });
		activeSessions = steerHarness.sessions;
		activeConversationId = await steerHarness.sessions.createConversation();
		steerMessage = { id: `steer-${freezeOff ? 'off' : 'on'}`, request: { conversationId: activeConversationId, instruction: '数据库迁移失败怎么办', refs: [] } };
		activeRun = steerHarness.sessions.submit({ conversationId: activeConversationId, instruction: '普通问题', refs: [] });
		const result = await activeRun.result;
		assert.equal(result.status, 'done', result.error);
		await steeringDelivery;
		return seen;
	};
	const frozenSteerRequests = await runSteer(true);
	assert.ok(frozenSteerRequests.length >= 2);
	const frozenPrompt = frozenSteerRequests[1]!.messages.map(promptText).join('\n');
	assert.equal(/数据库迁移失败处理|先备份再回滚/u.test(frozenPrompt), false, '插话时关闭开关不能因随后打开而追授经验');
	assert.equal(syntheticMessages(frozenSteerRequests[1]!).some(message => /数据库迁移失败处理/u.test(promptText(message))), false);
	const normalSteerRequests = await runSteer(false);
	assert.ok(normalSteerRequests.length >= 2);
	assert.match(normalSteerRequests[1]!.messages.map(promptText).join('\n'), /先备份再回滚/u, '普通授权插话仍可召回经验');
});

void test('真实 SearchMemory 结果与先前合成记忆命中同一条经验时下一轮不重复正文并优先保留工具结果', async (t) => {
	const { app, cwd } = await fixture(t);
	const store = createConversationStore(join(cwd, 'transcripts'));
	const source = await appendConversation(store, 'conv-source-tool-overlap', '旧会话');
	const service = createLongTermMemoryService({ vaultRoot: cwd, enabled: () => true, conversationStore: store });
	const entry = await (await service.storeFor(cwd)).save({
		category: 'experience', title: '数据库迁移失败处理', summary: '先备份再回滚',
		experience: { success: '先备份', steps: ['备份'] }, result: '成功', verification: '已核对',
		sources: [source.ref],
	});
	const requests: ModelRequest[] = [];
	const stream = modelStream(requests, (request) => {
		if (request.messages.some(message => message.role === 'tool' && message.toolCallId === 'mem-overlap')) return emptyModelResponse('完成。');
		return emptyModelResponse('', [{ id: 'mem-overlap', name: 'SearchMemory', input: { query: '数据库迁移失败处理', intent: '搜索长期记忆' } }]);
	});
	const harness = await sessionHarness(t, { stream, memory: service, modules: [memoryTools], root: { app, cwd, store } });
	const conversationId = await harness.sessions.createConversation();
	const state = await harness.sessions.submit({
		conversationId, instruction: '数据库迁移失败怎么办', refs: [],
	}).result;
	assert.equal(state.status, 'done', state.error);
	assert.equal(requests.length, 2);
	const firstSynthetic = syntheticMessages(requests[0]!);
	assert.equal(firstSynthetic.length, 1, '首轮先由伪用户记忆消息命中经验');
	assert.match(promptText(firstSynthetic[0]!), new RegExp(entry.id));
	const toolResult = requests[1]!.messages.find(message => message.role === 'tool' && message.toolCallId === 'mem-overlap');
	assert.ok(toolResult && toolResult.role === 'tool' && toolResult.isError === false);
	assert.match(toolResult.content, new RegExp(entry.id), '下一轮保留主动工具结果');
	assert.equal(syntheticMessages(requests[1]!).length, 0, '重放锚点排除工具已给出的同一条经验');
	const prompt = requests[1]!.messages.map(promptText).join('\n');
	assert.equal(prompt.split(entry.id).length - 1, 1, '下一轮同一经验 ID 只出现一次');
	assert.equal(prompt.split('先备份再回滚').length - 1, 1, '下一轮同一经验正文只出现一次');
	assert.equal(requests[1]!.containsLocalEvidence, true);
});

void test('向量索引随删除和彻底清除联动清理，保留其他工作区条目并处理在途与重启', async (t) => {
	const root = await realpath(await mkdtemp(join(tmpdir(), 'scribe-memory-vectors-')));
	t.after(() => rm(root, { recursive: true, force: true }));
	const host = memoryDrive();
	let release: (() => void) | undefined;
	let waitStarted: (() => void) | undefined;
	let blockNext = false;
	const embedder: MemoryEmbedder = {
		identity: () => 'space-1',
		embed: async (texts) => {
			if (blockNext) {
				blockNext = false;
				waitStarted?.();
				await new Promise<void>(resolve => { release = resolve; });
			}
			return texts.map(text => new Float32Array(text.includes('待删除在途') ? [1, 0] : [0, 1]));
		},
	};
	const service = createLongTermMemoryService({ vaultRoot: root, drive: host.drive, journal: host.journal, enabled: () => true, embedder });
	const storeA = await service.storeFor('/工作区/甲');
	const storeB = await service.storeFor('/工作区/乙');
	const make = (title: string, conversationId: string) => ({
		category: 'experience' as const, title, summary: title,
		experience: { success: title, steps: [] }, result: '成功', verification: '已核对',
		sources: [sourceEvidence(title, conversationId)],
	});
	const a1 = await storeA.save(make('共享内容经验', 'conv-a1'));
	const a2 = await storeA.save(make('稍后彻底清除', 'conv-a2'));
	const b1 = await storeB.save(make('共享内容经验', 'conv-b1'));
	const signal = new AbortController().signal;
	const similarities = vectorSimilarities(service);
	await similarities([a1, a2, b1], '查询', signal);
	const vectorFile = join(root, '.scribe-ai', 'long-term-memory', 'vectors.json');
	const readVectors = async () => JSON.parse(await readFile(vectorFile, 'utf8')) as { rows: [string, string][] };
	const rowKeys = async () => new Set((await readVectors()).rows.map(row => row[0]));
	let keys = await rowKeys();
	assert.ok(keys.has(memoryVectorKey(a1)) && keys.has(memoryVectorKey(a2)) && keys.has(memoryVectorKey(b1)));
	await storeA.delete(a1.id);
	for (let i = 0; i < 100 && (await rowKeys()).has(memoryVectorKey(a1)); i++) await delay(10);
	keys = await rowKeys();
	assert.equal(keys.has(memoryVectorKey(a1)), false, '软删除后清理向量');
	assert.equal(keys.has(memoryVectorKey(b1)), true, '不能误删其他工作区的同文条目');
	assert.equal(keys.has(memoryVectorKey(a2)), true);
	await storeA.purge(a2.id);
	for (let i = 0; i < 100 && (await rowKeys()).has(memoryVectorKey(a2)); i++) await delay(10);
	keys = await rowKeys();
	assert.equal(keys.has(memoryVectorKey(a2)), false, '彻底清除后清理向量');
	assert.equal(keys.has(memoryVectorKey(b1)), true);

	// 在途嵌入遇到删除与清理，结果不能把已删条目的向量写回。
	const inFlight = await storeA.save(make('待删除在途经验', 'conv-inflight'));
	const started = new Promise<void>(resolve => { waitStarted = resolve; });
	blockNext = true;
	const pending = similarities([inFlight], '查询', signal);
	await started;
	await storeA.delete(inFlight.id);
	await service.pruneVectors();
	release?.();
	await pending;
	keys = await rowKeys();
	assert.equal(keys.has(memoryVectorKey(inFlight)), false, '在途结果不能写回已删除条目');
	assert.equal(keys.has(memoryVectorKey(b1)), true);
	service.dispose();

	// 重启后首次使用清理其他途径删除留下的陈旧向量，同时保留有效条目。
	const d = await storeA.save(make('重启保留经验', 'conv-d'));
	const e = await storeA.save(make('重启删除经验', 'conv-e'));
	const service2 = createLongTermMemoryService({ vaultRoot: root, drive: host.drive, journal: host.journal, enabled: () => true, embedder });
	await vectorSimilarities(service2)([d, e], '查询', signal);
	keys = await rowKeys();
	assert.ok(keys.has(memoryVectorKey(d)) && keys.has(memoryVectorKey(e)));
	host.files.delete(e.path);
	const service3 = createLongTermMemoryService({ vaultRoot: root, drive: host.drive, journal: host.journal, enabled: () => true, embedder });
	await vectorSimilarities(service3)([d], '查询', signal);
	keys = await rowKeys();
	assert.equal(keys.has(memoryVectorKey(e)), false, '重启后清理陈旧向量');
	assert.equal(keys.has(memoryVectorKey(d)), true);
	service2.dispose();
	service3.dispose();
});

void test('显式跨工作区只读查记忆需明确选择范围与授权，默认模型检索仍限当前工作区', async () => {
	const host = memoryDrive();
	let enabled = true;
	const service = createLongTermMemoryService({ vaultRoot: '/vault', drive: host.drive, journal: host.journal, enabled: () => enabled });
	const storeA = await service.storeFor('/工作区/甲');
	const storeB = await service.storeFor('/工作区/乙');
	const pref = await storeA.save({ category: 'preference', title: '共享偏好', summary: '共享' });
	const decisionA = await storeA.save({ category: 'decision', title: '甲项目决定', summary: '甲决定' });
	const decisionB = await storeB.save({ category: 'decision', title: '乙项目决定', summary: '乙决定' });
	const expB = await storeB.save({
		category: 'experience', title: '乙项目经验', summary: '乙经验',
		experience: { success: '乙做法', steps: ['一步'] }, result: '乙结果', verification: '乙验证',
		sources: [sourceEvidence('explicit-b', 'conv-b')],
	});
	const seen: string[] = [];
	const result = await service.readExplicit({
		workspacePaths: ['/工作区/乙'],
		authorize: path => { seen.push(path); return path === '/工作区/乙'; },
	});
	assert.deepEqual(seen, ['/工作区/乙']);
	assert.deepEqual(new Set(result.entries.map(entry => entry.id)), new Set([pref.id, decisionB.id, expB.id]));
	assert.ok(!result.entries.some(entry => entry.id === decisionA.id));
	const queried = await service.readExplicit({
		workspacePaths: ['/工作区/乙'], query: '乙决定', authorize: () => true,
	});
	assert.deepEqual(queried.entries.map(entry => entry.id), [decisionB.id]);
	await assert.rejects(service.readExplicit({ workspacePaths: [], authorize: () => true }), /工作区范围/u);
	await assert.rejects(service.readExplicit({ workspacePaths: ['/工作区/乙'], authorize: () => false }), /未授权/u);
	enabled = false;
	await assert.rejects(service.readExplicit({ workspacePaths: ['/工作区/乙'], authorize: () => true }), /未启用/u);
	enabled = true;
	// 模型工具仍只绑定当前工作区，不能看到乙项目决定。
	const runA = service.createRun({ workspacePath: '/工作区/甲', conversationId: 'conv-a', taskId: 'task-a' });
	const recalled = await runA.recall({ key: 'k', query: '乙项目决定', conversationId: 'conv-a' });
	assert.ok(!recalled.some(item => item.entry.id === decisionB.id));
	const token = await runA.lookup('乙项目决定');
	const projection = await runA.project([{ role: 'tool', toolName: 'SearchMemory', content: token, toolCallId: 's', id: 's' }], 20_000);
	assert.doesNotMatch(projection.messages[0]!.content, /乙项目决定/u);
	runA.dispose();
});

void test('真实路径回归：实际写入的记忆文件被知识库范围与旧笔记索引排除', async (t) => {
	const root = await realpath(await mkdtemp(join(tmpdir(), 'scribe-memory-realpath-')));
	t.after(() => rm(root, { recursive: true, force: true }));
	await mkdir(join(root, '笔记'), { recursive: true });
	await writeFile(join(root, '笔记', '普通.md'), '# 普通');
	const service = createLongTermMemoryService({ vaultRoot: root, enabled: () => true });
	const entry = await (await service.storeFor(root)).save({ category: 'preference', title: '真实路径偏好', summary: '不应进入知识库' });
	assert.ok(entry.path.startsWith('Scribe 记忆/'));
	const scan = await scanKnowledgeScope(root, { kind: 'vault' });
	assert.equal(scan.ok, true);
	if (!scan.ok) return;
	assert.deepEqual(scan.files.map(file => file.path), ['笔记/普通.md']);
	assert.equal(scan.skipped.find(item => item.path === 'Scribe 记忆')?.reason, 'excluded');
	assert.equal(includedNote(entry.path, [], undefined), false);
	service.dispose();
});

void test('锚点被淘汰和蒸馏后记录收紧，预算变宽也不会无故膨胀，引用表有界', async () => {
	const host = memoryDrive();
	const service = createLongTermMemoryService({ vaultRoot: '/vault', drive: host.drive, journal: host.journal, enabled: () => true });
	const store = await service.storeFor('/vault');
	const longSteps = Array.from({ length: 30 }, (_, index) => `步骤 ${index}：${'检查并验证迁移状态'.repeat(16)}`);
	const role = {
		category: 'experience' as const,
		experience: { success: '先备份数据库', steps: longSteps },
		result: '迁移成功', verification: '已核对',
		sources: [sourceEvidence('anchor-long', 'conv-old')],
	};
	const firstEntry = await store.save({ ...role, title: '数据库迁移失败处理甲', summary: '先备份再回滚甲' });
	const secondEntry = await store.save({ ...role, title: '数据库迁移失败处理乙', summary: '先核对再处理乙' });
	const measure = (message: Message) => 32 + Buffer.byteLength(JSON.stringify({ role: 'user', content: promptText(message) }));
	const fullTop = Math.min(measure(memoryReminderMessage([firstEntry], 'full')), measure(memoryReminderMessage([secondEntry], 'full')));
	const briefTop = Math.max(measure(memoryReminderMessage([firstEntry], 'brief')), measure(memoryReminderMessage([secondEntry], 'brief')));
	assert.ok(fullTop > briefTop + 200);
	const run1 = service.createRun({ workspacePath: '/vault', conversationId: 'conv-anchor', taskId: 'task-a1' });
	run1.resident = async () => ({ refs: [], trace: [] });
	const first = contextHarness(run1, { instruction: '数据库迁移失败怎么办', conversationId: 'conv-anchor' });
	first.ctx.task.id = 'task-a1';
	const req1 = await first.builder.build(first.ctx, [taskMessage(first.ctx.task.request)], 100_000);
	const payload1 = JSON.parse(syntheticMessages(req1)[0]!.promptSections![0]!.nested![0]!.text) as { id: string }[];
	assert.equal(payload1.length, 2);
	run1.dispose();

	const historyTask = taskMessage({ conversationId: 'conv-anchor', instruction: '数据库迁移失败怎么办', refs: [] });
	const historyAssistant: Message = { role: 'assistant', content: '已处理。' };
	const makeSecond = () => {
		const run = service.createRun({ workspacePath: '/vault', conversationId: 'conv-anchor', taskId: 'task-a2' });
		run.resident = async () => ({ refs: [], trace: [] });
		const built = contextHarness(run, { instruction: '数据库迁移失败怎么办', conversationId: 'conv-anchor' });
		built.ctx.task.id = 'task-a2';
		built.ctx.history = [historyTask, historyAssistant];
		built.ctx.historySources = new Map([
			[historyTask, { source: { taskId: 'task-a1', messageIndex: 0 }, original: historyTask }],
			[historyAssistant, { source: { taskId: 'task-a1', messageIndex: 1 }, original: historyAssistant }],
		]);
		return { run, built };
	};
	const baselineRun = makeSecond();
	baselineRun.run.dispose();
	const baselineCtx = contextHarness(undefined, { instruction: '数据库迁移失败怎么办', conversationId: 'conv-anchor' });
	baselineCtx.ctx.task.id = 'task-a2';
	baselineCtx.ctx.history = [historyTask, historyAssistant];
	baselineCtx.ctx.historySources = new Map([
		[historyTask, { source: { taskId: 'task-a1', messageIndex: 0 }, original: historyTask }],
		[historyAssistant, { source: { taskId: 'task-a1', messageIndex: 1 }, original: historyAssistant }],
	]);
	const baseline = await baselineCtx.builder.build(baselineCtx.ctx, [taskMessage(baselineCtx.ctx.task.request)], 100_000);
	const budget = inputBytes(baseline) + briefTop + 40;
	const tight = makeSecond();
	const req2 = await tight.built.builder.build(tight.built.ctx, [taskMessage(tight.built.ctx.task.request)], budget);
	const payload2 = JSON.parse(syntheticMessages(req2)[0]!.promptSections![0]!.nested![0]!.text) as { id: string; steps?: unknown }[];
	assert.equal(payload2.length, 1, '预算紧张时先淘汰低价值条目');
	assert.equal(payload2[0]!.steps, undefined, '长条被蒸馏为短结论');
	assert.ok(req2.memoryTrace?.some(item => item.origin === 'experience' && !item.selected && item.reason === 'budget'));
	tight.run.dispose();

	const wide = makeSecond();
	const req3 = await wide.built.builder.build(wide.built.ctx, [taskMessage(wide.built.ctx.task.request)], 100_000);
	const payload3 = JSON.parse(syntheticMessages(req3)[0]!.promptSections![0]!.nested![0]!.text) as { id: string; steps?: unknown }[];
	const distilledEntry = payload3.find((entry) => entry.id === payload2[0]!.id);
	assert.ok(distilledEntry, '蒸馏后的旧锚点仍按记录恢复');
	assert.equal(distilledEntry.steps, undefined, '蒸馏后的锚点不因预算变宽重新膨胀');
	assert.equal(payload3.filter((entry) => entry.id === payload2[0]!.id).length, 1, '同一经验不重复出现');
	// 有界临时引用表最多保留 16 个锚点。
	const recipient = memoryRecipientBinding({ providerId: 'test', model: 'model-a' });
	for (let index = 0; index < 20; index++) {
		wide.run.saveAnchor(recipient, `bounded-${index}`, [{ entry: firstEntry, score: 1, lexical: 0 }], false);
	}
	const visible = Array.from({ length: 20 }, (_, index) => `bounded-${index}`);
	const bounded = await wide.run.anchors(recipient, visible);
	assert.ok(bounded.length <= 16);
	wide.run.dispose();
});

void test('撤回唯一来源导致条目失效后向量清理只保留有效可用行', async (t) => {
	const root = await realpath(await mkdtemp(join(tmpdir(), 'scribe-memory-vector-invalid-')));
	t.after(() => rm(root, { recursive: true, force: true }));
	await mkdir(join(root, '.scribe-ai'), { mode: 0o700 });
	const host = memoryDrive();
	const embedder: MemoryEmbedder = {
		identity: () => 'space-invalid',
		embed: async texts => texts.map(() => new Float32Array([1, 0])),
	};
	const service = createLongTermMemoryService({ vaultRoot: root, drive: host.drive, journal: host.journal, enabled: () => true, embedder });
	const store = await service.storeFor('/vault');
	const make = (title: string, conversationId: string) => ({
		category: 'experience' as const, title, summary: title,
		experience: { success: title, steps: [] }, result: '成功', verification: '已核对',
		sources: [sourceEvidence(title, conversationId)],
	});
	const entry = await store.save(make('唯一来源失效经验', 'conv-unique'));
	const signal = new AbortController().signal;
	await vectorSimilarities(service)([entry], '查询', signal);
	const vectorFile = join(root, '.scribe-ai', 'long-term-memory', 'vectors.json');
	const rowKeys = async () => new Set((JSON.parse(await readFile(vectorFile, 'utf8')) as { rows: [string, string][] }).rows.map(row => row[0]));
	let keys = await rowKeys();
	assert.ok(keys.has(memoryVectorKey(entry)));
	const current = (await store.get(entry.id))!;
	await store.withdrawSource(current.evidence[0]!.source, '唯一来源已删除');
	assert.equal((await store.get(entry.id))?.status, 'invalid');
	await service.pruneVectors();
	keys = await rowKeys();
	assert.equal(keys.has(memoryVectorKey(entry)), false, '失效条目的向量必须清理');
	assert.equal(keys.size, 0);

	// 来源排除或授权撤回导致的失效同样按 active 过滤；停用条目也不留向量。
	const second = await store.save(make('排除后失效经验', 'conv-excluded'));
	await vectorSimilarities(service)([second], '查询', signal);
	keys = await rowKeys();
	assert.ok(keys.has(memoryVectorKey(second)));
	await store.disable(second.id);
	await service.pruneVectors();
	keys = await rowKeys();
	assert.equal(keys.has(memoryVectorKey(second)), false);
	service.dispose();
});

void test('整段来源会话排除后重建请求过滤常驻偏好且不撤回条目，恢复排除后新任务可立即使用', { timeout: 20_000 }, async (t) => {
	const { app, cwd } = await fixture(t);
	const retrievalRoot = await realpath(cwd);
	await mkdir(join(retrievalRoot, '.scribe-ai'), { mode: 0o700 });
	const store = createConversationStore(join(cwd, 'transcripts'));
	const sourceTaskId = 'task-excluded-source';
	await store.append('conv-excluded-source', [
		{ type: 'start', task: { id: sourceTaskId,
			request: { conversationId: 'conv-excluded-source', instruction: '历史上记下的偏好', refs: [] },
			status: 'pending', createdAt: 1, updatedAt: 1 }, model: { providerId: 'p', model: 'm' } },
		{ type: 'messages', taskId: sourceTaskId, messages: [
			{ role: 'user', content: '历史上记下的偏好' },
			{ role: 'assistant', content: '已记下。' },
		] },
		{ type: 'finish', taskId: sourceTaskId, status: 'done', turn: 1 },
	]);
	const sourceRef = await createConversationSourceRef(store, { conversationId: 'conv-excluded-source', kind: 'conversation' });
	const settings = normalizeSettings({ providerId: 'p', model: 'm' });
	settings.memory = { enabled: true };
	settings.providerModels['custom-one'] = ['test-embed-a'];
	settings.modelOverrides['custom-one'] = { 'test-embed-a': { type: 'embedding' } };
	const embedModels = {
		providers: () => [], modelType: () => 'embedding',
		modelConnection: () => ({ api: 'openai-completions', source: 'configured', baseUrl: 'https://one.example/v1' }),
		embed: async (request: { input: string[]; authorize?: (address: string) => void }) => {
			request.authorize?.('https://one.example/v1/embeddings');
			return request.input.map(() => new Float32Array([1, 0, 0]));
		},
	} as unknown as ModelService;
	let prefsState: Preferences = restorePreferences(undefined);
	const local = {
		memoryScope: 'device',
		retrievalPreferences: () => prefsState,
		saveRetrievalPreferences: async (prefs: Preferences) => { prefsState = structuredClone(prefs); },
	} as unknown as LocalState;
	const retrieval = new Retrieval(app, store, retrievalRoot, local,
		new EmbeddingService(retrievalRoot, () => ({ settings, models: embedModels }), 'device'), settings, async () => {}, () => {
			const run = createIndex();
			return { run: async (op: Parameters<typeof run>[0]) => run(op), close() {} };
		});
	t.after(() => retrieval.dispose());
	await retrieval.initialize();
	const prefs = { ...retrieval.chats.config, enabled: true, model: { providerId: 'custom-one', model: 'test-embed-a' }, exclude: [] };
	await retrieval.configure('chats', { ...prefs, consent: sourceConsent('chats', prefs, retrieval.embeddings) });
	for (let i = 0; i < 500 && retrieval.chats.status.busy; i++) await delay(10);
	const service = createLongTermMemoryService({
		vaultRoot: cwd, enabled: () => settings.memory?.enabled === true, conversationStore: store,
		authorizeSource: (ref, snapshot) => retrieval.authorizeMemorySource(ref, snapshot),
	});
	const memStore = await service.storeFor(cwd);
	const preference = await memStore.save({
		category: 'preference', title: '临时库来源偏好', summary: '来自被排除的历史会话', sources: [sourceRef],
	});
	// 真实历史管理接口排除整段来源会话；重建请求应直接过滤常驻偏好，而不是连续拦截发包。
	await retrieval.manage({ id: 'excluded-source-row', conversationId: 'conv-excluded-source' }, 'exclude-chat');
	const requests: ModelRequest[] = [];
	const stream = modelStream(requests, () => emptyModelResponse('完成。'));
	const harness = await sessionHarness(t, { stream, settings, memory: service, root: { app, cwd, store } });
	const conversationId = await harness.sessions.createConversation();
	const first = await harness.sessions.submit({ conversationId, instruction: '普通聊天问题', refs: [] }).result;
	assert.equal(first.status, 'done', first.error);
	assert.equal(requests.length, 1, '过滤后首次发送即通过，不再连续被拦 4 次');
	const firstPrompt = requests[0]!.messages.map(promptText).join('\n');
	assert.equal(/临时库来源偏好|来自被排除的历史会话/u.test(firstPrompt), false);
	const afterExclude = await memStore.get(preference.id);
	assert.equal(afterExclude?.status, 'active', '可撤销排除不能持久撤回条目');
	assert.ok(afterExclude?.evidence.some(item => item.active));

	await retrieval.manage({ id: 'excluded-source-row', conversationId: 'conv-excluded-source' }, 'restore-chat');
	const nextId = await harness.sessions.createConversation();
	const second = await harness.sessions.submit({ conversationId: nextId, instruction: '恢复排除后的新任务', refs: [] }).result;
	assert.equal(second.status, 'done', second.error);
	assert.match(requests.at(-1)!.messages.map(promptText).join('\n'), /临时库来源偏好|来自被排除的历史会话/u);
	assert.equal((await memStore.get(preference.id))?.status, 'active');
});

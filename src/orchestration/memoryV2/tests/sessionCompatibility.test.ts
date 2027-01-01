import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { App } from 'obsidian';
import type { Message, ModelRequest, ModelResponse, ModelService, RunContext, RuntimeLayer, ScribeSettings, TaskRequest, ToolModule } from '../../../types';
import { createContextBuilder, taskMessage } from '../../context/contextBuilder';
import { promptText } from '../../context/promptXml';
import { createReadDelivery } from '../../../runtime/readDelivery';
import { captureRequest } from '../../../communication/requestSnapshot';
import { SkillAccessChangedError } from '../../../skills/mentions';
import { makeService } from './fixtures';
import { targetVersionOf } from '../scope';
import { captureTaskGrant, recipientFromDestination } from '../capture';
import { createModelCoordinator } from '../../../runtime/modelCoordinator';
import { createToolCoordinator } from '../../../runtime/toolCoordinator';
import { createToolExecutor } from '../../../tools/executor';
import { createAgentLoop } from '../../../runtime/agentLoop';
import { bindAgent } from '../../../runtime/createAgent';
import { createRunState } from '../../../runtime/runState';
import { emptyModelResponse, fakeStream, fixture } from '../../../runtime/tests/agentFixture';
import { createToolRegistry } from '../../../tools';
import { memoryTools } from '../../../tools/memoryTools';
import { normalizeSettings } from '../../settings/defaults';
import { queuedModelDestination } from '../../settings/modelConnection';
import { createSessionController } from '../../sessionController';
import { createConversationStore } from '../../storage/conversationStore';
import type { ConversationStore } from '../../../types';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';

// 旧数据按磁盘格式直接放入隔离目录。读写测试不依赖任何旧服务。
async function seedLegacyFile(cwd: string) {
	const directory = join(cwd, 'Scribe 记忆', '偏好');
	await mkdir(directory, { recursive: true });
	const file = join(directory, 'old-preference.md');
	const content = [
		'---', 'scribe-memory: 1', 'id: old-preference', 'category: preference', 'scope: { kind: global }',
		'status: active', 'version: 1', 'title: 冻结授权偏好', 'tags: []', 'evidence: []', 'supersedes: []',
		'createdAt: 1', 'updatedAt: 1', '---', '## 摘要', '不能追授的偏好，前台偏好，数据库迁移失败处理，先备份再回滚',
	].join('\n');
	await writeFile(file, content);
	return async () => {
		assert.equal(await readFile(file, 'utf8'), content);
		assert.deepEqual(await readdir(join(cwd, 'Scribe 记忆'), { recursive: true }), ['偏好', join('偏好', 'old-preference.md')]);
	};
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

async function sessionHarness(t: TestContext, options: {
	stream: ModelService['stream'];
	settings?: ScribeSettings;
	memoryV2?: ReturnType<typeof makeService>;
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
		undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, options.memoryV2);
	t.after(() => sessions.dispose());
	return { app, cwd, store, settings, sessions };
}

function contextHarness(options: { instruction?: string; conversationId?: string; workspace?: string; model?: RunContext['model']; modelConnection?: RunContext['modelDestination'] } = {}) {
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
	} as unknown as RunContext;
	const builder = createContextBuilder({ all: () => [], find: () => undefined });
	return { ctx, builder, task, workspace };
}

function syntheticMessages(request: ModelRequest): Message[] {
	return request.messages.filter(message => message.role === 'user'
		&& message.promptSections?.some(section => section.nested?.some(child => child.tag === 'memories')));
}

void test('普通请求不携带旧索引和证据标记，快照保留正文，重试仍需实时发送权限', async () => {
	const { ctx, builder } = contextHarness({ instruction: '普通问题' });
	const build = () => builder.build(ctx, [taskMessage(ctx.task.request)], 100_000);
	const request = await build();
	assert.doesNotMatch(request.messages.map(promptText).join('\n'), /memory-index|Overview|<memories>/u);
	assert.equal(request.containsLocalEvidence, undefined);
	assert.equal(request.memoryTrace, undefined);
	const snapshots: import('../../../types').ModelRequestSnapshot[] = [];
	const address = 'https://example.org/chat';
	await request.beforeSend!(address);
	await captureRequest({
		...(request.containsLocalEvidence ? { containsLocalEvidence: true } : {}),
		taskId: ctx.task.id, requestId: 'm', attempt: 0,
		record: async row => { snapshots.push(row); },
	}, {
		method: 'POST', address, baseUrl: 'https://example.org', api: 'test',
		providerId: 'test', model: 'local', headers: {}, body: JSON.stringify({ value: '原请求正文' }), source: 'wire',
	});
	assert.equal(snapshots.length, 1);
	assert.equal(snapshots[0]?.bodyText, undefined);
	assert.match(JSON.stringify(snapshots[0]?.body), /原请求正文/u);
	ctx.model = { providerId: 'test', model: 'model-b' };
	const retry = await build();
	await retry.beforeSend!(address);
	ctx.permissions = { ...ctx.permissions, canSendOutbound: () => false };
	await assert.rejects(retry.beforeSend!(address), SkillAccessChangedError);
});

void test('当前库开启时，直接提交和排队均不把旧版允许或拒绝记录换成新授权', async t => {
	const { app, cwd } = await fixture(t);
	const store = createConversationStore(join(cwd, 'transcripts'));
	const memoryV2 = makeService(t, cwd, { ownerContext: '', deviceBinding: '', conversations: store });
	await memoryV2.updateLibrarySettings({ actor: '' }, { masterEnabled: true });
	const connection = () => ({ api: 'openai-completions' as const, source: 'configured' as const, baseUrl: 'https://model.test/v1' });
	const destination = queuedModelDestination({ providerId: 'p', model: 'm' }, connection);
	const sentinel = '虚构偏好，周报总是先列风险';
	await memoryV2.changeRule({ actor: '', workspace: { mode: 'vault', path: cwd } }, { text: sentinel });
	const requests: ModelRequest[] = [];
	const { sessions } = await sessionHarness(t, {
		stream: modelStream(requests, () => emptyModelResponse('已完成。'), 'https://model.test/v1/chat/completions'),
		modelConnection: connection,
		memoryV2, root: { app, cwd, store },
	});
	for (const queued of [false, true]) {
		for (const allowed of [true, false, undefined]) {
			const conversationId = await sessions.createConversation();
			const request: TaskRequest = {
				conversationId, instruction: '准备一份周报', refs: [],
				...(allowed === undefined ? {} : { memoryGrant: { allowed, recipient: 'old-recipient' } }),
			};
			const before = requests.length;
			if (queued) await store.enqueue(conversationId, { id: 'queued', request, destination });
			const run = queued
				? sessions.submitQueued((await store.getQueued(conversationId))[0]!, {}, () => {})
				: sessions.submit(request);
			const result = await run.result;
			assert.equal(result.status, 'done', result.error);
			assert.equal(requests.length, before + 1);
			const saved = (await store.load(conversationId)).runs.at(-1)!.request;
			assert.equal(saved.memoryGrant, undefined);
			const prompt = requests[before]!.messages.map(promptText).join('\n');
			assert.equal(prompt.includes(sentinel), allowed === undefined);
			if (allowed === undefined) {
				assert.equal(saved.memoryV2Grant?.purposes.read.decision, 'allowed');
			} else {
				assert.equal(saved.memoryV2Grant, undefined);
				assert.equal(saved.memoryV2Disabled, true);
			}
		}
	}
});

void test('前台对话和自动化均不再触发旧系统或改变旧文件', async (t) => {
	const { app, cwd } = await fixture(t);
	const store = createConversationStore(join(cwd, 'transcripts'));
	const unchanged = await seedLegacyFile(cwd);
	const requests: ModelRequest[] = [];
	const stream = modelStream(requests, () => emptyModelResponse('完成。'));
	const harness = await sessionHarness(t, { stream, root: { app, cwd, store } });
	const dialogId = await harness.sessions.createConversation();
	const dialog = await harness.sessions.submit({
		conversationId: dialogId, conversationKind: 'dialog', instruction: '数据库迁移失败怎么办', refs: [],
	}, {}, undefined, { rememberConversation: false }).result;
	assert.equal(dialog.status, 'done', dialog.error);
	assert.equal(requests.length, 1);
	const dialogText = requests[0]!.messages.map(promptText).join('\n');
	assert.doesNotMatch(dialogText, /前台偏好|<memories>|先备份再回滚/u);
	assert.notEqual(requests[0]!.containsLocalEvidence, true);

	const automationId = await harness.sessions.createConversation();
	const automation = await harness.sessions.submit({
		conversationId: automationId, instruction: '数据库迁移失败怎么办', refs: [], automation: true,
	}, {}, undefined, { rememberConversation: false }).result;
	assert.equal(automation.status, 'done', automation.error);
	assert.equal(requests.length, 2);
	const automationText = requests[1]!.messages.map(promptText).join('\n');
	assert.doesNotMatch(automationText, /前台偏好|先备份再回滚|memory-index|<memories>/u);
	assert.equal(requests[1]!.containsLocalEvidence, undefined);
	await unchanged();
});

void test('记忆绑定已授权模型接收方：错误实际地址被拒绝，正确地址、重试复核和插话都被覆盖', async (t) => {
	const { app, cwd } = await fixture(t);
	const store = createConversationStore(join(cwd, 'transcripts'));
	const memoryV2 = makeService(t, cwd, { ownerContext: '', deviceBinding: '', conversations: store });
	await memoryV2.updateLibrarySettings({ actor: '' }, { masterEnabled: true });
	await memoryV2.changeRule({actor:'',workspace:{mode:'vault',path:cwd}},{text:'接收方偏好，先备份再回滚'});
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
		stream: wrongStream, settings, memoryV2, root: { app, cwd, store }, modelConnection: connection,
	});
	const wrongId = await wrongHarness.sessions.createConversation();
	const wrong = await wrongHarness.sessions.submit({ conversationId: wrongId, instruction: '数据库迁移失败怎么办', refs: [] }).result;
	assert.equal(wrong.status, 'failed');
	assert.match(wrong.error ?? '', /接收地址|接收方|实际发送地址/u);
	assert.equal(wrongSent, 0, '错误地址绝不派发');
	assert.ok(wrongRequests[0]?.messages.some(message => message.promptSections?.some(section => section.tag === 'resident_memory')));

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
		stream: goodStream, settings, memoryV2, root: { app, cwd, store }, modelConnection: connection,
	});
	const goodId = await goodHarness.sessions.createConversation();
	const good = await goodHarness.sessions.submit({ conversationId: goodId, instruction: '数据库迁移失败怎么办', refs: [] }).result;
	assert.equal(good.status, 'done', good.error);
	assert.equal(goodSent, 1);
	assert.match(goodRequests[0]!.messages.map(promptText).join('\n'), /先备份再回滚/u);

	// 同一请求重试/插话语境下每次发送前都核对实际地址。
	const steerText = '数据库迁移失败还要检查什么';
	const steer: Message = { role: 'user', id: 'steer:h', content: steerText, taskPrompt: { instruction: steerText.length, references: 0, quotes: 0 } };
	const { ctx, builder } = contextHarness({ model: { providerId: 'p', model: 'm' },
		instruction: '数据库迁移失败怎么办', conversationId: 'conv-h-direct', workspace: cwd,
		modelConnection: { providerId: 'p', model: 'm', baseUrl: 'https://expected-model.test/v1', api: 'openai-completions', fingerprint: 'fp' },
	});
	ctx.task.id = 'task-h-direct';
	const recipient = recipientFromDestination(ctx.model, ctx.modelDestination);
	ctx.memoryV2 = { service: memoryV2, context: { actor: '', entry: 'agent', recipient, taskId: ctx.task.id,
		workspace: ctx.task.request.workspace, conversationId: ctx.task.request.conversationId, targetVersion: targetVersionOf(ctx.task.request) } };
	ctx.task.request.memoryV2Grant = await captureTaskGrant(memoryV2, { ownerContext: '', recipient, request: ctx.task.request,
		taskId: ctx.task.id, workspace: ctx.task.request.workspace, capturedBy: 'submit' });
	const request = await builder.build(ctx, [taskMessage(ctx.task.request), steer], 100_000);
	assert.equal(request.containsMemoryEvidence, true);
	await request.beforeSend!('https://expected-model.test/v1/chat/completions');
	await assert.rejects(request.beforeSend!('https://other-model.test/chat'), /接收地址|接收方|实际发送地址/u);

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
		stream: wrongQueueStream, settings, memoryV2, root: { app, cwd, store }, modelConnection: connection,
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
	assert.ok(queueRequests[0]?.messages.some(message => message.promptSections?.some(section => section.tag === 'resident_memory')));
});

void test('真实工具链 SearchMemory 能获得运行时记忆上下文并展开结果', async (t) => {
	const { app, cwd } = await fixture(t);
	const store = createConversationStore(join(cwd, 'transcripts'));
	const memoryV2 = makeService(t, cwd, { ownerContext: '', deviceBinding: '', conversations: store });
	await memoryV2.updateLibrarySettings({ actor: '' }, { masterEnabled: true });
	await memoryV2.createRecord({ actor: '', workspace: { mode: 'vault', path: cwd } }, {
		scopeType: 'workspace', summary: '数据库迁移失败处理，先备份再回滚', subject: '数据库迁移失败',
	});
	const requests: ModelRequest[] = [];
	const stream = modelStream(requests, (request) => {
		if (request.messages.some(message => message.role === 'tool' && message.toolCallId === 'mem-call')) return emptyModelResponse('完成。');
		return emptyModelResponse('', [{ id: 'mem-call', name: 'SearchMemory', input: { query: '数据库迁移失败', intent: '搜索记忆' } }]);
	});
	const harness = await sessionHarness(t, { stream, memoryV2, modules: [memoryTools], root: { app, cwd, store },
		modelConnection: () => ({ api: 'openai-completions', source: 'configured', baseUrl: 'https://model.test' }) });
	const conversationId = await harness.sessions.createConversation();
	const state = await harness.sessions.submit({
		conversationId, instruction: '使用 SearchMemory 搜索记忆里的数据库迁移经验', refs: [],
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

void test('提交、排队、插话与续作无法借旧开关和旧快照自动授权', { timeout: 15_000 }, async (t) => {
	const { app, cwd } = await fixture(t);
	const store = createConversationStore(join(cwd, 'transcripts'));
	const settings = normalizeSettings({ providerId: 'p', model: 'm' });
	settings.memory = { enabled: true };
	const unchanged = await seedLegacyFile(cwd);
	const requests: ModelRequest[] = [];
	const stream = modelStream(requests, () => emptyModelResponse('完成。'));
	const harness = await sessionHarness(t, { stream, settings, root: { app, cwd, store } });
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
	assert.equal(hasPreference(requests.at(-1)), false);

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
	assert.equal(hasPreference(requests.at(-1)), false);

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

	// 插话时关闭旧开关，随后重新打开也不能追授。
	const runSteer = async (freezeOff: boolean) => {
		const seen: ModelRequest[] = [];
		let activeRun: { taskId: string; result: Promise<{ status: string; error?: string }> } | undefined;
		let activeSessions: {
			steer(taskId: string, message: { id: string; request: TaskRequest }): Promise<void>;
		} | undefined;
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
		const steerHarness = await sessionHarness(t, { stream: steerStream, settings, root: { app, cwd, store } });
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
	assert.doesNotMatch(normalSteerRequests[1]!.messages.map(promptText).join('\n'), /先备份再回滚/u, '即使允许旧授权也不可恢复旧注入');
	await unchanged();
});

void test('旧服务不得与同名 V2 查询工具同时注入，未获新许可时配对仍完整', async (t) => {
	const { app, cwd } = await fixture(t);
	const store = createConversationStore(join(cwd, 'transcripts'));
	await seedLegacyFile(cwd);
	const requests: ModelRequest[] = [];
	const stream = modelStream(requests, (request) => {
		if (request.messages.some(message => message.role === 'tool' && message.toolCallId === 'mem-overlap')) return emptyModelResponse('完成。');
		return emptyModelResponse('', [{ id: 'mem-overlap', name: 'SearchMemory', input: { query: '数据库迁移失败处理', intent: '搜索记忆' } }]);
	});
	const harness = await sessionHarness(t, { stream, modules: [memoryTools], root: { app, cwd, store } });
	const conversationId = await harness.sessions.createConversation();
	const state = await harness.sessions.submit({
		conversationId, instruction: '数据库迁移失败怎么办', refs: [],
	}).result;
	assert.equal(state.status, 'done', state.error);
	assert.equal(requests.length, 2);
	const firstSynthetic = syntheticMessages(requests[0]!);
	assert.equal(firstSynthetic.length, 0);
	const toolResult = requests[1]!.messages.find(message => message.role === 'tool' && message.toolCallId === 'mem-overlap');
	assert.ok(toolResult && toolResult.role === 'tool' && toolResult.isError);
	assert.match(toolResult.content, /stale/u);
	assert.equal(syntheticMessages(requests[1]!).length, 0);
	const prompt = requests[1]!.messages.map(promptText).join('\n');
	assert.ok(!prompt.includes('old-preference'));
	assert.doesNotMatch(prompt, /先备份再回滚/u);
	assert.equal(requests[1]!.containsLocalEvidence, true);
});

void test('旧文件存在时，主聊天与普通对话均不再向旧库写入，更不会借旧授权公开工具', async (t) => {
	const { app, cwd } = await fixture(t);
	const store = createConversationStore(join(cwd, 'transcripts'));
	const unchanged = await seedLegacyFile(cwd);
	const requests: ModelRequest[] = [];
	const stream = modelStream(requests, (request) => {
		const tool = request.messages.find(message => message.role === 'tool' && message.toolName === 'WriteMemory');
		if (tool) return emptyModelResponse('已处理并记录。');
		return emptyModelResponse('', [{
			id: 'mem-write', name: 'WriteMemory',
			input: { action: 'remember', category: 'decision', title: '项目决定：pnpm', summary: '项目统一使用 pnpm', quote: '以后项目都用 pnpm' },
		}]);
	});
	const harness = await sessionHarness(t, { stream, modules: [memoryTools], root: { app, cwd, store } });
	const conversationId = await harness.sessions.createConversation();
	const state = await harness.sessions.submit({
		conversationId, instruction: '记住：以后项目都用 pnpm', refs: [],
	}, {}, undefined, { executionMode: 'ask' }).result;
	assert.equal(state.status, 'done', state.error);
	assert.equal(requests.length, 2);
	assert.ok(!requests[0]!.tools.some(tool => tool.name === 'WriteMemory'));
	const toolMessage = requests[1]!.messages.find(message => message.role === 'tool' && message.toolCallId === 'mem-write');
	assert.ok(toolMessage && toolMessage.role === 'tool');
	assert.equal(toolMessage.isError, true);
	assert.match(toolMessage.content, /stale/u);
	assert.doesNotMatch(toolMessage.content, /operationId|versions/u);
	assert.doesNotMatch(toolMessage.content, /项目决定：pnpm|项目统一使用 pnpm/u, '工具回执不重复携带标题与摘要副本');
	// 普通对话同样保持旧库只读。
	const dialogRequests: ModelRequest[] = [];
	const dialogStream = modelStream(dialogRequests, (request) => {
		const tool = request.messages.find(message => message.role === 'tool' && message.toolName === 'WriteMemory');
		if (tool) return emptyModelResponse('已记下。');
		return emptyModelResponse('', [{
			id: 'dialog-mem', name: 'WriteMemory',
			input: { action: 'remember', category: 'preference', title: '偏好：简洁', summary: '回答保持简洁', quote: '记住我的偏好是简洁回答' },
		}]);
	});
	const dialogHarness = await sessionHarness(t, { stream: dialogStream, modules: [memoryTools], root: { app, cwd, store } });
	const dialogId = await dialogHarness.sessions.createConversation();
	const dialogState = await dialogHarness.sessions.submit({
		conversationId: dialogId, conversationKind: 'dialog', instruction: '记住我的偏好是简洁回答', refs: [],
	}, {}, undefined, { executionMode: 'ask' }).result;
	assert.equal(dialogState.status, 'done', dialogState.error);

	// 关闭记忆后工具不可见、不可执行。
	const offSettings = normalizeSettings({ providerId: 'p', model: 'm' });
	offSettings.memory = { enabled: false };
	const offRequests: ModelRequest[] = [];
	const offStream = modelStream(offRequests, (request) => {
		if (request.messages.some(message => message.role === 'tool' && message.toolCallId === 'off-write')) return emptyModelResponse('未执行。');
		return emptyModelResponse('', [{ id: 'off-write', name: 'WriteMemory', input: { action: 'remember', category: 'preference', title: '偏好', summary: '不应写入' } }]);
	});
	const offHarness = await sessionHarness(t, { stream: offStream, modules: [memoryTools], settings: offSettings, root: { app, cwd, store } });
	const offId = await offHarness.sessions.createConversation();
	const offState = await offHarness.sessions.submit({ conversationId: offId, instruction: '记住：我的偏好是红色', refs: [] }, {}, undefined, { executionMode: 'ask' }).result;
	assert.equal(offState.status, 'done', offState.error);
	assert.ok(!offRequests[0]!.tools.some(tool => tool.name === 'WriteMemory'));
	await unchanged();
});

void test('未授权 memoryGrant.allowed=false 的插话不注入记忆且隐藏记忆工具', async () => {
	const model = { providerId: 'test', model: 'model-a' };
	const recipient = 'old-recipient';
	const request = { conversationId: 'conv-grant', instruction: '普通主聊问题', refs: [], workspace: { mode: 'vault' as const, path: '/vault' },
		memoryGrant: { allowed: true, recipient } };
	const task = { id: 'task-grant', status: 'running' as const, createdAt: 0, updatedAt: 0, request };
	const steering = { ...taskMessage({ ...request, instruction: '补充问题', memoryGrant: { allowed: false, recipient: 'other' } }), id: 'steer:1', steerAt: Date.now() };
	const registry = createToolRegistry([memoryTools]);
	const builder = createContextBuilder(registry);
	const ctx = {
		cwd: '/vault', vaultRoot: '/vault', model, task,
		observer: {},
		permissions: { canRead: () => false, canWrite: () => false, canCallTool: () => true, canSendOutbound: () => true },
		signal: new AbortController().signal,
		readFiles: new Map(), readDelivery: createReadDelivery(),
	} as unknown as Parameters<ReturnType<typeof createContextBuilder>['build']>[0];
	const built = await builder.build(ctx, [taskMessage(request), steering], 100_000);
	const rendered = built.messages.map(message => message.content + JSON.stringify(message.promptSections ?? [])).join('\n');
	assert.doesNotMatch(rendered, /湖蓝色/u);
	assert.equal(ctx.memoryAuthorized, false);
	assert.equal(built.tools.some(tool => tool.name === 'WriteMemory' || tool.name === 'SearchMemory'), false);
	const task2 = { ...task, id: 'task-grant-2' };
	const steeringOk = { ...taskMessage({ ...request, instruction: '补充问题', memoryGrant: { allowed: true, recipient } }), id: 'steer:2', steerAt: Date.now() };
	const ctx2 = { ...ctx, task: task2 } as typeof ctx;
	const built2 = await builder.build(ctx2, [taskMessage(request), steeringOk], 100_000);
	assert.doesNotMatch(built2.messages.map(message => message.content + JSON.stringify(message.promptSections ?? [])).join('\n'), /湖蓝色/u);
	assert.equal(ctx2.memoryAuthorized, false);
	assert.equal(built2.tools.some(tool => tool.name === 'WriteMemory' || tool.name === 'SearchMemory'), false);
});

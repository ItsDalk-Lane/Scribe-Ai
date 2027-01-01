import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, realpath, rename } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fixture, emptyModelResponse, fakeStream } from '../../../runtime/tests/agentFixture';
import { createContextBuilder } from '../../context/contextBuilder';
import { createSessionController } from '../../sessionController';
import { normalizeSettings } from '../../settings/defaults';
import { queuedModelDestination } from '../../settings/modelConnection';
import { createConversationStore } from '../../storage/conversationStore';
import type { LocalState } from '../../storage/localState';
import { checkWorkspace, hasWorkspaceSignature, prepareWorkspace } from '../../workspace';
import { createAgentLoop } from '../../../runtime/agentLoop';
import { bindAgent } from '../../../runtime/createAgent';
import { createModelCoordinator } from '../../../runtime/modelCoordinator';
import { createRunState } from '../../../runtime/runState';
import { createToolCoordinator } from '../../../runtime/toolCoordinator';
import { createToolRegistry } from '../../../tools';
import { createToolExecutor } from '../../../tools/executor';
import { revalidateRunGrant } from '../capture';
import { makeService } from './fixtures';
import type { ModelRequest, ModelService, QueuedMessage, TaskRequest } from '../../../types';

interface HarnessOptions {
	delayMs?: number;
	modelConnection?: NonNullable<ModelService['modelConnection']>;
	modelsList?: string[];
	withWorkspaceLocalState?: boolean;
}

async function harness(t: TestContext, options: HarnessOptions = {}) {
	const f = await fixture(t);
	const cwd = await realpath(f.cwd);
	Object.assign(f.app.vault.adapter, { getBasePath: () => cwd });
	const storeDir = join(cwd, 'transcripts');
	const store = createConversationStore(storeDir, undefined, undefined, undefined, true);
	const device = options.withWorkspaceLocalState ? createHash('sha256').update('session-entries-device').digest('hex') : '';
	const signWorkspace = (payload: string) => createHash('sha256').update('session-entries-sign:' + payload).digest('hex');
	const localState = options.withWorkspaceLocalState ? {
		memoryScope: device,
		signWorkspace,
		workspaceReceipt: () => undefined,
		saveWorkspaceReceipt: () => {},
		workspaceRecord: undefined,
		retrievalPreferences: () => undefined,
		signAutomation: () => '',
		isCommandApproved: () => false,
		directoryRulesTrusted: () => false,
		workspaceGroups: () => [],
	} as unknown as LocalState : undefined;
	const service = makeService(t, cwd, {
		ownerContext: device,
		deviceBinding: device,
		conversations: store,
		...(options.withWorkspaceLocalState ? {
			verifyWorkspace: async (workspace) => {
				if (workspace.mode !== 'directory') return true;
				try { await checkWorkspace(workspace, device); } catch { return false; }
				return Boolean(workspace.version) && hasWorkspaceSignature(workspace, signWorkspace);
			},
		} : {}),
	});
	const settings = normalizeSettings(null);
	settings.providerId = 'test-provider';
	settings.model = 'test-model';
	settings.providerModels['test-provider'] = options.modelsList ?? ['test-model', 'alt-model'];
	settings.memoryV2 = { runtime: 'v2' };
	settings.memory = { enabled: false };
	const requests: ModelRequest[] = [];
	const delayMs = options.delayMs ?? 80;
	const connection: NonNullable<ModelService['modelConnection']> = options.modelConnection
		?? ((providerId: string, model: string) => ({ api: 'openai-completions', baseUrl: 'https://model.test/v1', providerId, model, source: 'configured' as const }));
	const stream = (request: ModelRequest) => {
		const response = Promise.resolve().then(async () => {
			const address = `${connection(request.providerId, request.model)?.baseUrl ?? 'https://model.test/v1'}/chat`;
			await request.beforeSend?.(address);
			await request.onDispatch?.(address, 0);
			requests.push(request);
			if (delayMs > 0) await delay(delayMs);
			return emptyModelResponse('完成');
		});
		return {
			async *[Symbol.asyncIterator]() { yield* fakeStream(await response, request.signal); },
			result: () => response,
			cancel() {},
		};
	};
	const registry = createToolRegistry([]);
	const coordinator = createModelCoordinator({ stream, contextLimits: () => ({ contextWindow: 128_000, maxTokens: 8_192 }), tracksDispatch: true }, createContextBuilder(registry, f.app));
	const tools = createToolCoordinator(f.app, createToolExecutor(registry));
	const runtime = {
		newState: createRunState, tools, models: coordinator,
		createAgent: bindAgent(createAgentLoop(coordinator, tools)),
	};
	const models = { ...coordinator, modelConnection: connection } as never;
	const destination = queuedModelDestination({ providerId: settings.providerId, model: settings.model }, connection);
	const rawEnqueue = storeEnqueueIdentity(store);
	const createController = () => createSessionController(f.app, settings, runtime, store, undefined, models, undefined, undefined, undefined,
		localState, undefined, undefined, undefined, undefined, undefined, service);
	const sessions = createController();
	t.after(() => sessions.dispose());
	return { f: { ...f, cwd }, store, storeDir, service, settings, sessions, createController, requests, destination, connection, rawEnqueue, device, signWorkspace };
}

function storeEnqueueIdentity(target: object): unknown {
	return Object.getOwnPropertyDescriptor(target, 'enqueue')?.value;
}

function requestHasText(request: ModelRequest | undefined, text: string): boolean {
	return Boolean(request && JSON.stringify(request.messages).includes(text));
}

void test('真实会话入口：直接提交、公开入队入口与存储直接写入旧记录的授权捕获和持久化', async t => {
	const { store, service, sessions, destination, rawEnqueue, requests } = await harness(t);
	assert.equal(storeEnqueueIdentity(store), rawEnqueue, '会话控制器不得动态改写存储的 enqueue 方法');
	await service.updateLibrarySettings({ actor: '' }, { masterEnabled: true });
	const sentinel = '虚构常驻约束：回答前先列出验证要点。';
	await service.createRecord({ actor: '' }, {
		scopeType: 'personal', summary: sentinel, pinned: true, confirmations: { scopeExpansion: true, pin: true },
	});

	const submitted = sessions.submit({ conversationId: 'conv-run', instruction: '记住：先列风险', refs: [] }, {}, undefined, { executionMode: 'full-access' });
	const state = await submitted.result;
	assert.equal(state.status, 'done');
	const snapshot = await store.load('conv-run');
	const run = snapshot.runs.at(-1)!;
	assert.ok(run.request.memoryV2Grant, '直接提交应捕获授权');
	assert.equal(run.request.memoryV2Grant.purposes.read.decision, 'allowed');
	assert.equal(run.request.memoryV2Grant.taskId, submitted.taskId);
	assert.equal((await service.getGrant(run.request.memoryV2Grant.id))?.taskId, submitted.taskId);
	assert.equal(requestHasText(requests.at(-1), sentinel), true, '已授权提交应发送常驻记忆');

	// 关闭总开关后的直接提交写入明确拒绝。
	await service.updateLibrarySettings({ actor: '' }, { masterEnabled: false });
	const denied = sessions.submit({ conversationId: 'conv-run', instruction: '关闭时提交', refs: [] }, {}, undefined, { executionMode: 'full-access' });
	await denied.result;
	const deniedSnapshot = await store.load('conv-run');
	const deniedRun = deniedSnapshot.runs.at(-1)!;
	assert.equal(deniedRun.request.memoryV2Grant?.purposes.read.decision, 'denied');
	assert.equal(requestHasText(requests.at(-1), sentinel), false);

	// 公开入队入口（关闭时入队）：显式 sessions.enqueue 捕获接收方并持久化明确拒绝，之后开启总开关也不得补发记忆。
	const savedDeniedQueue = await sessions.enqueue('conv-queue', {
		id: 'queue-1',
		request: { conversationId: 'conv-queue', instruction: '关闭时入队', refs: [] },
	});
	const queued = (await store.getQueued('conv-queue')).find(item => item.id === 'queue-1');
	assert.ok(queued);
	assert.equal(savedDeniedQueue.id, queued.id);
	assert.equal(queued.destination?.baseUrl, destination?.baseUrl, '公开入队入口应捕获原接收方');
	assert.equal(queued.request.memoryV2Grant?.purposes.read.decision, 'denied', '排队入口必须持久化明确拒绝');
	assert.equal(queued.request.memoryV2Grant?.capturedBy, 'queue');
	await service.updateLibrarySettings({ actor: '' }, { masterEnabled: true });
	const queuedAfterEnable = sessions.submitQueued(queued, {}, () => {}, { executionMode: 'full-access' });
	assert.equal((await queuedAfterEnable.result).status, 'done');
	assert.equal(requestHasText(requests.at(-1), sentinel), false, '入队时关闭记忆、执行前重新开启仍不得发送记忆');

	// 存储直接写入旧记录（store.enqueue 与 store.append 两种路径）：不经会话捕获，启动后不得补授权。
	await store.enqueue('conv-raw-store', {
		id: 'raw-1', destination,
		request: { conversationId: 'conv-raw-store', instruction: '直接写入存储的旧排队消息', refs: [] },
	});
	const rawQueued = (await store.getQueued('conv-raw-store')).find(item => item.id === 'raw-1')!;
	assert.equal(rawQueued.request.memoryV2Grant, undefined, '直接调用存储 enqueue 不得隐式捕获授权');
	const rawRun = sessions.submitQueued(rawQueued, {}, () => {}, { executionMode: 'full-access' });
	assert.equal((await rawRun.result).status, 'done');
	const rawSaved = (await store.load('conv-raw-store')).runs.at(-1)!;
	assert.equal(rawSaved.request.memoryV2Grant, undefined, '直接写入存储的旧记录不得补授权');
	assert.equal(rawSaved.request.memoryV2Disabled, true);
	assert.equal(requestHasText(requests.at(-1), sentinel), false);

	await store.append('conv-oldq', [{
		type: 'queue-add',
		message: { id: 'old-1', destination, request: { conversationId: 'conv-oldq', instruction: '旧排队消息', refs: [] } },
	}]);
	const oldQueued = (await store.getQueued('conv-oldq')).find(item => item.id === 'old-1')!;
	assert.equal(oldQueued.request.memoryV2Grant, undefined);
	const oldRun = sessions.submitQueued(oldQueued, {}, () => {}, { executionMode: 'full-access' });
	await oldRun.result;
	const oldSnapshot = await store.load('conv-oldq');
	const oldSaved = oldSnapshot.runs.at(-1)!;
	assert.equal(oldSaved.request.memoryV2Grant, undefined, '老任务不补授权');
	assert.equal(oldSaved.request.memoryV2Disabled, true);
	assert.equal(requestHasText(requests.at(-1), sentinel), false);
});

void test('真实插话入口只收窄授权，目标切换复核会使旧授权失效', async t => {
	const { f, service, store, sessions, destination, requests, settings } = await harness(t);
	await service.updateLibrarySettings({ actor: '' }, { masterEnabled: true });
	const submitted = sessions.submit({ conversationId: 'conv-steer', instruction: '先整理发布步骤', refs: [] }, {}, undefined, { executionMode: 'full-access' });
	await store.append('conv-steer', [{
		type: 'queue-add',
		message: { id: 'steer-1', destination, request: { conversationId: 'conv-steer', instruction: '继续整理补充步骤', refs: [] } },
	}]);
	const steerMessage = (await store.getQueued('conv-steer')).find(item => item.id === 'steer-1')!;
	const started = Date.now();
	while (!requests.length && Date.now() - started < 2000) await delay(5);
	assert.equal(sessions.canSteer('conv-steer', submitted.taskId), true);
	const steerResult = sessions.steer(submitted.taskId, steerMessage).then(() => 'ok', () => 'rejected');
	const deadline = Date.now() + 2000;
	let steeredGrant;
	for (;;) {
		const found = (await service.listGrants()).find(grant => grant.capturedBy === 'steer');
		if (found) { steeredGrant = found; break; }
		if (Date.now() >= deadline) break;
		await delay(10);
	}
	assert.ok(steeredGrant, '插话入口捕获并持久化授权');
	await sessions.cancel(submitted.taskId).catch(() => undefined);
	await submitted.result.catch(() => undefined);
	await steerResult;
	const grants = await service.listGrants();
	const parent = grants.find(grant => grant.capturedBy === 'submit' && grant.conversationId === 'conv-steer');
	const steered = steeredGrant;
	assert.ok(parent, '主任务授权存在');
	assert.equal(steered?.parentGrantId, parent?.id, '插话授权绑定父授权');
	// 缺少排队授权的插话会持久收窄父任务，主任务判定不能恢复旧许可。
	const parentCurrent = await service.getGrant(parent.id);
	assert.equal(parentCurrent?.purposes.read.decision, 'denied');
	assert.equal(steered.purposes.read.decision, 'denied', '插话只允许收窄，不允许扩大');
	assert.equal(steered.purposes['tool-write'].decision, 'denied');

	// 恢复或换目标：复核发现目标版本变化即撤销旧授权。
	const workspace = { mode: 'vault' as const, path: f.cwd };
	const recipient = { providerId: settings.providerId, model: settings.model, api: destination?.api, baseUrl: destination?.baseUrl, fingerprint: destination?.fingerprint };
	const fresh = await service.captureGrant({ actor: '', conversationId: 'conv-steer', workspace }, {
		request: { conversationId: 'conv-steer', instruction: '先整理发布步骤', refs: [] }, entry: 'agent', capturedBy: 'submit',
		recipient, taskId: 'task-reval',
	});
	const request: TaskRequest = { conversationId: 'conv-steer', instruction: '先整理发布步骤', refs: [], memoryV2Grant: fresh };
	const firstCheck = await revalidateRunGrant(service, { ownerContext: '', request, taskId: 'task-reval', entry: 'agent', recipient, workspace });
	assert.notEqual(firstCheck?.state, 'stale');
	const changed: TaskRequest = { ...request, instruction: '换成另一个任务目标' };
	const secondCheck = await revalidateRunGrant(service, { ownerContext: '', request: changed, taskId: 'task-reval', entry: 'agent', recipient, workspace });
	assert.equal(secondCheck?.state, 'stale');
	assert.equal((await service.getGrant(fresh.id))?.revokedAt !== undefined, true, '失效授权被持久撤销');
	const noGrant: TaskRequest = { conversationId: 'conv-old', instruction: '旧任务', refs: [] };
	assert.equal(await revalidateRunGrant(service, { ownerContext: '', request: noGrant, taskId: 'old-task', entry: 'agent' }), undefined, '旧任务复核不补授权');
});

void test('D2 队列：入队和出队授权取交集，撤权再开启或出队时关闭均不得发送记忆', async t => {
	const { service, sessions, store, requests } = await harness(t, { delayMs: 0 });
	await service.updateLibrarySettings({ actor: '' }, { masterEnabled: true });
	const sentinel = 'D2虚构记忆：导出清单必须按字母排序。';
	await service.createRecord({ actor: '' }, {
		scopeType: 'personal', summary: sentinel, pinned: true, confirmations: { scopeExpansion: true, pin: true },
	});

	// 场景 1：入队时开启 → 撤权（关闭总开关）→ 再开启 → 出队，授权取交集且已撤销授权不得复活。
	const toggled = await sessions.enqueue('conv-d2-toggle', {
		id: 'd2-toggle', request: { conversationId: 'conv-d2-toggle', instruction: '按规范整理清单', refs: [] },
	});
	assert.equal(toggled.request.memoryV2Grant?.purposes.read.decision, 'allowed');
	await service.updateLibrarySettings({ actor: '' }, { masterEnabled: false });
	await service.updateLibrarySettings({ actor: '' }, { masterEnabled: true });
	const toggledRun = await sessions.submitQueued(toggled, {}, () => {}, { executionMode: 'full-access' }).result;
	assert.equal(toggledRun.status, 'done');
	assert.equal(requestHasText(requests.at(-1), sentinel), false, '撤权再开启后旧排队消息不得发送记忆');
	const toggledSaved = (await store.load('conv-d2-toggle')).runs.at(-1)!;
	assert.ok(toggledSaved.request.memoryV2Grant?.revokedAt, '撤权记录应随任务持久保留');

	// 场景 2：入队时开启 → 出队时关闭总开关，授权取交集不得发送记忆。
	const narrowed = await sessions.enqueue('conv-d2-narrow', {
		id: 'd2-narrow', request: { conversationId: 'conv-d2-narrow', instruction: '按规范核对版本', refs: [] },
	});
	assert.equal(narrowed.request.memoryV2Grant?.purposes.read.decision, 'allowed');
	await service.updateLibrarySettings({ actor: '' }, { masterEnabled: false });
	const narrowedRun = await sessions.submitQueued(narrowed, {}, () => {}, { executionMode: 'full-access' }).result;
	assert.equal(narrowedRun.status, 'done');
	assert.equal(requestHasText(requests.at(-1), sentinel), false, '出队时关闭总开关不得发送记忆');
	assert.equal((await service.getGrant(narrowed.request.memoryV2Grant.id))?.revokedAt !== undefined, true);

	// 场景 3：入队时开启 → 局部撤销 read → 出队仍不得发送记忆。
	await service.updateLibrarySettings({ actor: '' }, { masterEnabled: true });
	const partialRevoked = await sessions.enqueue('conv-d2-revoke', {
		id: 'd2-revoke', request: { conversationId: 'conv-d2-revoke', instruction: '检查当前约束', refs: [] },
	});
	await service.revokeGrant({ actor: '' }, { grantId: partialRevoked.request.memoryV2Grant!.id, purposes: ['read'], reason: 'manual-revoke' });
	const revokedRun = await sessions.submitQueued(partialRevoked, {}, () => {}, { executionMode: 'full-access' }).result;
	assert.equal(revokedRun.status, 'done');
	assert.equal(requestHasText(requests.at(-1), sentinel), false, '局部撤销 read 后不得发送记忆');
});

void test('D2 队列：接收方变更需确认，确认后再变更阻止发送，确认换模型不授予记忆权限', async t => {
	let altBaseUrl = 'https://model-alt-1.test/v1';
	const { service, sessions, store, requests } = await harness(t, {
		delayMs: 0,
		modelConnection: (providerId, model) => ({
			api: 'openai-completions',
			baseUrl: model === 'alt-model' ? altBaseUrl : 'https://model-primary.test/v1',
			providerId, model, source: 'configured' as const,
		}),
	});
	await service.updateLibrarySettings({ actor: '' }, { masterEnabled: true });
	const sentinel = 'D2接收方约束：不要向未授权模型发送本条记忆。';
	await service.createRecord({ actor: '' }, {
		scopeType: 'personal', summary: sentinel, pinned: true, confirmations: { scopeExpansion: true, pin: true },
	});

	const queued = await sessions.enqueue('conv-d2-recipient', {
		id: 'd2-rec-1', request: { conversationId: 'conv-d2-recipient', instruction: '整理摘要', refs: [] },
	});
	assert.equal(queued.destination?.baseUrl, 'https://model-primary.test/v1');
	assert.equal(queued.request.memoryV2Grant?.purposes.read.decision, 'allowed');

	const altChoice = { providerId: 'test-provider', model: 'alt-model' };
	const noStart = () => assert.fail('未通过接收方复核不得消费队列');
	await assert.rejects(sessions.submitQueued(queued, {}, noStart, { model: altChoice, executionMode: 'full-access' }).result, /接收方已变更/u);
	assert.equal(requests.length, 0);
	assert.equal((await store.getQueued('conv-d2-recipient')).length, 1);

	// 确认期间地址再次变更：必须阻止发送并保留队列项，且不提前绑定任务编号。
	await assert.rejects(sessions.submitQueued(queued, {}, noStart, {
		model: altChoice,
		executionMode: 'full-access',
		confirmQueuedDestination: async (previous, current) => {
			assert.equal(previous?.baseUrl, 'https://model-primary.test/v1');
			assert.equal(current.baseUrl, 'https://model-alt-1.test/v1');
			altBaseUrl = 'https://model-alt-2.test/v1';
			return true;
		},
	}).result, /再次变更/u);
	assert.equal(requests.length, 0);
	assert.equal((await store.getQueued('conv-d2-recipient')).length, 1);

	// 确认后地址稳定：允许发送原消息给新模型，但不得将换模型确认视作记忆授权。
	let started = 0;
	const accepted = await sessions.submitQueued(queued, {}, () => { started++; }, {
		model: altChoice,
		executionMode: 'full-access',
		confirmQueuedDestination: async (_previous, current) => current.baseUrl === altBaseUrl,
	}).result;
	assert.equal(accepted.status, 'done', accepted.error);
	assert.equal(started, 1);
	assert.equal(requests.length, 1);
	assert.equal(requests[0]?.model, 'alt-model');
	assert.equal(requestHasText(requests[0], sentinel), false, '确认更换模型绝不能授予记忆发送权限');
	assert.equal((await store.getQueued('conv-d2-recipient')).length, 0);
	assert.ok((await service.getGrant(queued.request.memoryV2Grant.id))?.revokedAt, '接收方变更后原记忆授权必须撤销');
});

void test('D2 队列：入队后工作区不符或原目录失效阻止发送且不消费队列', async t => {
	const { f, service, sessions, store, requests, device, signWorkspace } = await harness(t, {
		delayMs: 0,
		withWorkspaceLocalState: true,
	});
	await service.updateLibrarySettings({ actor: device }, { masterEnabled: true });
	const dirA = join(f.cwd, '..', 'd2-workspace-a');
	const dirB = join(f.cwd, '..', 'd2-workspace-b');
	await mkdir(dirA, { recursive: true });
	await mkdir(dirB, { recursive: true });
	const wsA = (await prepareWorkspace(dirA, f.cwd, f.app.vault.configDir, device, signWorkspace)).workspace;
	const wsB = (await prepareWorkspace(dirB, f.cwd, f.app.vault.configDir, device, signWorkspace)).workspace;

	const id = await sessions.createConversation();
	await sessions.changeWorkspace!(id, wsA);
	const queued = await sessions.enqueue(id, {
		id: 'd2-ws-1', request: { conversationId: id, instruction: '检查工作区文件', refs: [] },
	});
	assert.equal(queued.request.workspace?.version, wsA.version);
	assert.ok(queued.request.memoryV2Grant?.workspaceKey);

	// 场景 1：排队消息工作区版本与当前对话工作区不符，阻止发送。
	const mismatchedMessage: QueuedMessage = {
		...queued,
		request: { ...queued.request, workspace: wsB },
	};
	await assert.rejects(
		sessions.submitQueued(mismatchedMessage, {}, () => assert.fail('工作区不符不得消费队列'), { executionMode: 'full-access' }).result,
		/另一个工作区/u,
	);
	assert.equal(requests.length, 0);
	assert.deepEqual((await store.getQueued(id)).map(item => item.id), ['d2-ws-1']);

	// 场景 2：对话切到目录工作区，但收到缺少版本（如库根模式）的排队消息，同样阻止发送。
	const vaultQueued: QueuedMessage = {
		...queued,
		request: { ...queued.request, workspace: undefined },
	};
	await assert.rejects(
		sessions.submitQueued(vaultQueued, {}, () => assert.fail('缺少匹配工作区版本不得消费队列'), { executionMode: 'full-access' }).result,
		/另一个工作区/u,
	);
	assert.equal(requests.length, 0);

	// 场景 3：原工作区目录移动/不可访问，阻止发送并保留原队列项。
	await rename(dirA, dirA + '-moved');
	await assert.rejects(
		sessions.submitQueued(queued, {}, () => assert.fail('不可访问工作区不得消费队列'), { executionMode: 'full-access' }).result,
		/无法访问/u,
	);
	assert.equal(requests.length, 0);
	assert.deepEqual((await store.getQueued(id)).map(item => item.id), ['d2-ws-1']);
});

void test('D2 队列：插件卸载再加载保持授权边界，卸载后拒绝入队，不重复入队也不重复发送', async t => {
	const { service, sessions, createController, store, requests, rawEnqueue } = await harness(t, { delayMs: 0 });
	await service.updateLibrarySettings({ actor: '' }, { masterEnabled: true });
	const sentinel = 'D2重载记忆：卸载重载后保持一致授权。';
	await service.createRecord({ actor: '' }, {
		scopeType: 'personal', summary: sentinel, pinned: true, confirmations: { scopeExpansion: true, pin: true },
	});

	// 重复入队同一已持久化消息走既有存储幂等校验；复用同编号重新入队必须拒绝，不产生重复队列项。
	const item: QueuedMessage = {
		id: 'd2-idempotent',
		request: { conversationId: 'conv-d2-reload', instruction: '保持不重复入队', refs: [] },
	};
	const firstSaved = await sessions.enqueue('conv-d2-reload', item);
	const sameAgain = await sessions.enqueue('conv-d2-reload', firstSaved);
	assert.equal(sameAgain.request.memoryV2Grant?.id, firstSaved.request.memoryV2Grant?.id);
	await assert.rejects(
		sessions.enqueue('conv-d2-reload', {
			id: 'd2-idempotent',
			request: { conversationId: 'conv-d2-reload', instruction: '同编号覆盖入队', refs: [] },
		}),
		/编号重复/u,
	);
	assert.equal((await store.getQueued('conv-d2-reload')).length, 1, '重复入队不得产生重复队列项');

	// 关闭总开关时再入一条拒绝消息，随后重新开启。
	await service.updateLibrarySettings({ actor: '' }, { masterEnabled: false });
	const deniedItem = await sessions.enqueue('conv-d2-reload-denied', {
		id: 'd2-reload-denied',
		request: { conversationId: 'conv-d2-reload-denied', instruction: '关闭时入队待重载执行', refs: [] },
	});
	assert.equal(deniedItem.request.memoryV2Grant?.purposes.read.decision, 'denied');
	await service.updateLibrarySettings({ actor: '' }, { masterEnabled: true });

	// 卸载控制器：卸载后调用 sessions.enqueue 必须拒绝且不得写入存储；存储原方法始终未被改写。
	sessions.dispose();
	assert.equal(storeEnqueueIdentity(store), rawEnqueue, '卸载前后存储 enqueue 方法引用保持不变');
	await assert.rejects(
		sessions.enqueue('conv-d2-after-dispose', {
			id: 'after-dispose',
			request: { conversationId: 'conv-d2-after-dispose', instruction: '卸载后入队', refs: [] },
		}),
		/已关闭/u,
	);
	assert.deepEqual(await store.getQueued('conv-d2-after-dispose'), []);

	// 重新加载新的会话控制器：旧拒绝与撤权在重载后依然生效，且同一消息消费后不得重复发送。
	const reloaded = createController();
	t.after(() => reloaded.dispose());

	const [persistedDenied] = await store.getQueued('conv-d2-reload-denied');
	assert.ok(persistedDenied);
	const deniedResult = await reloaded.submitQueued(persistedDenied, {}, () => {}, { executionMode: 'full-access' }).result;
	assert.equal(deniedResult.status, 'done');
	assert.equal(requestHasText(requests.at(-1), sentinel), false, '重载后原关闭时入队消息仍不得发送记忆');
	const countAfterDenied = requests.length;
	await assert.rejects(
		reloaded.submitQueued(persistedDenied, {}, () => assert.fail('已消费消息不得重复启动'), { executionMode: 'full-access' }).result,
	);
	assert.equal(requests.length, countAfterDenied, '已消费队列消息不得重复发送');

	const [persistedRevoked] = await store.getQueued('conv-d2-reload');
	assert.ok(persistedRevoked);
	const revokedResult = await reloaded.submitQueued(persistedRevoked, {}, () => {}, { executionMode: 'full-access' }).result;
	assert.equal(revokedResult.status, 'done');
	assert.equal(requestHasText(requests.at(-1), sentinel), false, '重载前因关闭总开关被撤销的队列授权不得在重载后复活');

	// 重载后新入队且总开关开启：正常捕获授权并送达常驻记忆。
	const freshAfterReload = await reloaded.enqueue('conv-d2-fresh', {
		id: 'd2-fresh',
		request: { conversationId: 'conv-d2-fresh', instruction: '重载后新排队消息', refs: [] },
	});
	assert.equal(freshAfterReload.request.memoryV2Grant?.purposes.read.decision, 'allowed');
	const freshResult = await reloaded.submitQueued(freshAfterReload, {}, () => {}, { executionMode: 'full-access' }).result;
	assert.equal(freshResult.status, 'done');
	assert.equal(requestHasText(requests.at(-1), sentinel), true, '重载后新授权排队消息应正常发送记忆');
});

import '../../../ui/tests/domWindow';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { makeService } from './fixtures';
import type { MemoryV2TaskGrant } from '../types';

const recipient = {
	providerId: 'test-provider', model: 'test-model', protocol: 'openai-completions',
	baseUrl: 'https://model.test/v1', fingerprint: 'fp-model-test',
};

async function createHarness(t: TestContext, suffix: string) {
	const { fixture, emptyModelResponse, fakeStream } = await import('../../../runtime/tests/agentFixture');
	const { createContextBuilder } = await import('../../context/contextBuilder');
	const { createSessionController } = await import('../../sessionController');
	const { normalizeSettings } = await import('../../settings/defaults');
	const { queuedModelDestination } = await import('../../settings/modelConnection');
	const { createConversationStore } = await import('../../storage/conversationStore');
	const { createAgentLoop } = await import('../../../runtime/agentLoop');
	const { bindAgent } = await import('../../../runtime/createAgent');
	const { createModelCoordinator } = await import('../../../runtime/modelCoordinator');
	const { createRunState } = await import('../../../runtime/runState');
	const { createToolCoordinator } = await import('../../../runtime/toolCoordinator');
	const { createToolRegistry } = await import('../../../tools');
	const { createToolExecutor } = await import('../../../tools/executor');
	const f = await fixture(t);
	const directory = join(f.cwd, 'transcripts-' + suffix);
	const store = createConversationStore(directory);
	const rawStore = createConversationStore(directory);
	const service = makeService(t, f.cwd, { ownerContext: '', deviceBinding: '', conversations: store });
	const settings = normalizeSettings(null);
	settings.providerId = 'test-provider';
	settings.model = 'test-model';
	settings.memoryV2 = { runtime: 'v2' };
	settings.memory = { enabled: false };
	const requests: import('../../../types').ModelRequest[] = [];
	const stream = (request: import('../../../types').ModelRequest) => {
		const response = Promise.resolve().then(async () => {
			await request.beforeSend?.('https://model.test/v1/chat');
			await request.onDispatch?.('https://model.test/v1/chat', 0);
			requests.push(request);
			await new Promise<void>(resolve => window.setTimeout(resolve, 450));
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
	const connection = (providerId: string, model: string) => ({ api: 'openai-completions', baseUrl: 'https://model.test/v1', providerId, model, source: 'configured' as const });
	const models = { ...coordinator, modelConnection: connection } as never;
	const destination = queuedModelDestination({ providerId: settings.providerId, model: settings.model }, connection)!;
	void destination;
	const sessions = createSessionController(f.app, settings, runtime, store, undefined, models, undefined, undefined, undefined,
		undefined, undefined, undefined, undefined, undefined, undefined, undefined, service);
	await service.updateLibrarySettings({ actor: '' }, { masterEnabled: true });
	const waitFor = async (check: () => boolean, timeout = 3000) => {
		const deadline = Date.now() + timeout;
		while (!check()) {
			if (Date.now() > deadline) throw new Error('等待条件超时');
			await new Promise<void>(resolve => window.setTimeout(resolve, 5));
		}
	};
	const waitForRequests = () => waitFor(() => requests.length > 0);
	const waitForSteerGrant = async (parentTaskId: string, excludeId?: string): Promise<MemoryV2TaskGrant> => {
		let found: MemoryV2TaskGrant | undefined;
		const deadline = Date.now() + 2500;
		while (!found && Date.now() < deadline) {
			const grants = (await service.listGrants()).filter(grant => grant.capturedBy === 'steer'
				&& grant.parentGrantId !== undefined && grant.id !== excludeId);
			found = grants.sort((a, b) => b.capturedAt - a.capturedAt)[0];
			if (!found) await new Promise<void>(resolve => window.setTimeout(resolve, 5));
		}
		assert.ok(found, '应捕获插话授权');
		void parentTaskId;
		return found;
	};
	return { f, store, rawStore, service, settings, sessions, destination, requests, waitFor, waitForRequests, waitForSteerGrant };
}

void test('S2-FIX2 修复6a：排队授权撤销或缺失时转为插话不得重新授予读取；控制器传递队列约束', async t => {
	// 正常入队后撤销队列授权，再转为插话。
	const h1 = await createHarness(t, 'steer-revoked');
	const submitted1 = h1.sessions.submit({ conversationId: 'conv-6a', instruction: '先整理发布步骤', refs: [] }, {}, undefined, { executionMode: 'full-access' });
	await h1.waitForRequests();
	const parentGrant1 = (await h1.store.load('conv-6a')).runs.at(-1)!.request.memoryV2Grant!;
	assert.ok(parentGrant1?.purposes.read.decision === 'allowed');
	const queuedMessage1 = {
		id: 'q-6a-1', at: Date.now(),
		request: { conversationId: 'conv-6a', instruction: '补充一条中途指令', refs: [] },
		destination: h1.destination,
	};
	await h1.store.enqueue('conv-6a', queuedMessage1);
	const queued1 = (await h1.store.getQueued('conv-6a')).find(item => item.id === 'q-6a-1')!;
	assert.ok(queued1.request.memoryV2Grant, '入队时应有授权快照');
	await h1.service.revokeGrant({ actor: '' }, { grantId: queued1.request.memoryV2Grant.id, purposes: ['read'], reason: '撤销队列读取' });
	void h1.sessions.steer(submitted1.taskId, queued1).catch(() => undefined);
	const child1 = await h1.waitForSteerGrant(submitted1.taskId);
	assert.notEqual(child1.purposes.read.decision, 'allowed', '撤销队列授权后插话不能重新获得读取许可');
	const child1Eval = await h1.service.evaluateTaskGrant({ actor: '', conversationId: 'conv-6a', workspace: { mode: 'vault', path: h1.f.cwd } }, {
		grant: child1,
		current: { recipient, taskId: submitted1.taskId, workspaceKey: parentGrant1.workspaceKey },
	});
	assert.equal(child1Eval.purposes.read.allowed, false);
	await submitted1.result;

	// 旧队列记录完全没有授权，转为插话也必须按无权限处理。
	const h2 = await createHarness(t, 'steer-legacy');
	const submitted2 = h2.sessions.submit({ conversationId: 'conv-6a-legacy', instruction: '先整理发布步骤', refs: [] }, {}, undefined, { executionMode: 'full-access' });
	await h2.waitForRequests();
	const legacyMessage = {
		id: 'q-6a-legacy', at: Date.now(),
		request: { conversationId: 'conv-6a-legacy', instruction: '补充旧队列中途指令', refs: [] },
		destination: h2.destination,
	};
	// 使用未包装的存储写入旧队列记录（没有任何授权快照）。
	await h2.rawStore.enqueue('conv-6a-legacy', legacyMessage);
	const legacyQueued = (await h2.store.getQueued('conv-6a-legacy')).find(item => item.id === 'q-6a-legacy')!;
	assert.equal(legacyQueued.request.memoryV2Grant, undefined);
	void h2.sessions.steer(submitted2.taskId, legacyQueued).catch(() => undefined);
	const child2 = await h2.waitForSteerGrant(submitted2.taskId);
	assert.notEqual(child2.purposes.read.decision, 'allowed', '旧队列记录无授权时插话不得重新授予读取');
	await submitted2.result;
});

void test('S2-FIX2 修复6c：已捕获并撤销的提交授权不被控制器重新捕获替换；普通对话恢复不附加库根', async t => {
	const { fixture } = await import('../../../runtime/tests/agentFixture');
	const { createContextBuilder } = await import('../../context/contextBuilder');
	const { createSessionController } = await import('../../sessionController');
	const { normalizeSettings } = await import('../../settings/defaults');
	const { queuedModelDestination } = await import('../../settings/modelConnection');
	const { createConversationStore } = await import('../../storage/conversationStore');
	const { createAgentLoop } = await import('../../../runtime/agentLoop');
	const { bindAgent } = await import('../../../runtime/createAgent');
	const { createModelCoordinator } = await import('../../../runtime/modelCoordinator');
	const { createRunState } = await import('../../../runtime/runState');
	const { createToolCoordinator } = await import('../../../runtime/toolCoordinator');
	const { createToolRegistry } = await import('../../../tools');
	const { createToolExecutor } = await import('../../../tools/executor');
	const { emptyModelResponse, fakeStream } = await import('../../../runtime/tests/agentFixture');
	const { revalidateRunGrant } = await import('../capture');
	const f = await fixture(t);
	const store = createConversationStore(join(f.cwd, 'transcripts-6c'));
	const service = makeService(t, f.cwd, { ownerContext: '', deviceBinding: '', conversations: store });
	const settings = normalizeSettings(null);
	settings.providerId = 'test-provider'; settings.model = 'test-model';
	settings.memoryV2 = { runtime: 'v2' }; settings.memory = { enabled: false };
	const stream = (request: import('../../../types').ModelRequest) => {
		const response = Promise.resolve().then(async () => {
			await request.beforeSend?.('https://model.test/v1/chat');
			await request.onDispatch?.('https://model.test/v1/chat', 0);
			await new Promise<void>(resolve => window.setTimeout(resolve, 20));
			return emptyModelResponse('完成');
		});
		return { async *[Symbol.asyncIterator]() { yield* fakeStream(await response, request.signal); }, result: () => response, cancel() {} };
	};
	const registry = createToolRegistry([]);
	const coordinator = createModelCoordinator({ stream, contextLimits: () => ({ contextWindow: 128_000, maxTokens: 8_192 }), tracksDispatch: true }, createContextBuilder(registry, f.app));
	const tools = createToolCoordinator(f.app, createToolExecutor(registry));
	const runtime = { newState: createRunState, tools, models: coordinator, createAgent: bindAgent(createAgentLoop(coordinator, tools)) };
	const connection = (providerId: string, model: string) => ({ api: 'openai-completions', baseUrl: 'https://model.test/v1', providerId, model, source: 'configured' as const });
	const models = { ...coordinator, modelConnection: connection } as never;
	const destination = queuedModelDestination({ providerId: settings.providerId, model: settings.model }, connection)!;
	void destination;
	const sessions = createSessionController(f.app, settings, runtime, store, undefined, models, undefined, undefined, undefined,
		undefined, undefined, undefined, undefined, undefined, undefined, undefined, service);
	await service.updateLibrarySettings({ actor: '' }, { masterEnabled: true });

	// 真实输入入口先捕获，随后撤权；控制器提交时不得替换成新的允许授权。
	const request = {
		conversationId: 'conv-6c', instruction: '记住：已经捕获并撤销的提交', refs: [],
		memoryV2Grant: undefined as MemoryV2TaskGrant | undefined,
	};
	const captured = await service.captureGrant({ actor: '', conversationId: 'conv-6c' }, {
		request: { conversationId: 'conv-6c', instruction: request.instruction, refs: [] },
		entry: 'agent', capturedBy: 'submit', recipient,
	});
	await service.revokeGrant({ actor: '' }, { grantId: captured.id, purposes: ['read', 'tool-write'], reason: '提交前撤销' });
	request.memoryV2Grant = captured;
	const grantsBefore = (await service.listGrants()).length;
	const submitted = sessions.submit(request, {}, undefined, { executionMode: 'full-access' });
	await submitted.result;
	const saved = (await store.load('conv-6c')).runs.at(-1)!;
	const savedGrant = saved.request.memoryV2Grant;
	assert.ok(savedGrant);
	assert.equal(savedGrant.id, captured.id, '控制器不得重新捕获替换已撤销授权');
	assert.notEqual(savedGrant.purposes.read.decision, 'allowed');
	assert.notEqual(savedGrant.purposes['tool-write'].decision, 'allowed');
	const grantsAfter = (await service.listGrants()).length;
	assert.ok(grantsAfter <= grantsBefore + 0 || grantsAfter === grantsBefore, '不得为该提交额外签发新授权');

	// 普通对话全链路无工作区：捕获、保存、重新复核都不附加库根目录。
	const dialogRequest: import('../../../types').TaskRequest = {
		conversationId: 'conv-6c-dialog', instruction: '普通对话问题', refs: [], conversationKind: 'dialog' as const,
	};
	const dialogGrant = await service.captureGrant({ actor: '', conversationId: 'conv-6c-dialog', conversationKind: 'dialog' }, {
		request: { ...dialogRequest, conversationId: 'conv-6c-dialog' }, entry: 'dialog', capturedBy: 'submit', recipient, taskId: 'task-dialog',
	});
	assert.equal(dialogGrant.workspaceKey, null, '普通对话授权不得绑定目录');
	dialogRequest.memoryV2Grant = dialogGrant;
	const evalBefore = await service.evaluateTaskGrant({ actor: '', conversationId: 'conv-6c-dialog', conversationKind: 'dialog' }, {
		grant: dialogGrant, current: { recipient, taskId: 'task-dialog', entry: 'dialog', workspaceKey: null },
	});
	assert.equal(evalBefore.purposes.read.allowed, true, JSON.stringify(evalBefore));
	const revalidated = await revalidateRunGrant(service, {
		ownerContext: '', request: dialogRequest, taskId: 'task-dialog', workspace: { mode: 'vault', path: f.cwd }, recipient, entry: 'dialog',
	});
	assert.equal(revalidated?.state, 'allowed', JSON.stringify(revalidated));
	assert.equal(revalidated?.purposes.read.allowed, true);
	const afterDialog = await service.getGrant(dialogGrant.id);
	assert.equal(afterDialog?.revokedAt, undefined, '普通对话重启复核不得因工作区变化撤销授权');
	await service.dispose();
});

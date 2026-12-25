import assert from 'node:assert/strict';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fixture, emptyModelResponse, fakeStream } from '../../../runtime/tests/agentFixture';
import { createContextBuilder } from '../../context/contextBuilder';
import { createSessionController } from '../../sessionController';
import { normalizeSettings } from '../../settings/defaults';
import { queuedModelDestination } from '../../settings/modelConnection';
import { createConversationStore } from '../../storage/conversationStore';
import { createAgentLoop } from '../../../runtime/agentLoop';
import { bindAgent } from '../../../runtime/createAgent';
import { createModelCoordinator } from '../../../runtime/modelCoordinator';
import { createRunState } from '../../../runtime/runState';
import { createToolCoordinator } from '../../../runtime/toolCoordinator';
import { createToolRegistry } from '../../../tools';
import { createToolExecutor } from '../../../tools/executor';
import { revalidateRunGrant } from '../capture';
import { makeService } from './fixtures';
import type { ModelRequest, TaskRequest } from '../../../types';

async function harness(t: TestContext) {
	const f = await fixture(t);
	const store = createConversationStore(join(f.cwd, 'transcripts'));
	const service = makeService(t, f.cwd, { ownerContext: '', deviceBinding: '', conversations: store });
	const settings = normalizeSettings(null);
	settings.providerId = 'test-provider';
	settings.model = 'test-model';
	settings.memoryV2 = { runtime: 'v2' };
	settings.memory = { enabled: false };
	const requests: ModelRequest[] = [];
	const stream = (request: ModelRequest) => {
		const response = Promise.resolve().then(async () => {
			await request.beforeSend?.('https://model.test/v1/chat');
			await request.onDispatch?.('https://model.test/v1/chat', 0);
			requests.push(request);
			await delay(80);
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
	const destination = queuedModelDestination({ providerId: settings.providerId, model: settings.model }, connection);
	const sessions = createSessionController(f.app, settings, runtime, store, undefined, models, undefined, undefined, undefined,
		undefined, undefined, undefined, undefined, undefined, undefined, undefined, service);
	return { f, store, service, settings, sessions, requests, destination };
}

void test('真实会话入口：直接提交、排队与旧排队消息的授权捕获和持久化', async t => {
	const { store, service, sessions, destination } = await harness(t);
	await service.updateLibrarySettings({ actor: '' }, { masterEnabled: true });
	const submitted = sessions.submit({ conversationId: 'conv-run', instruction: '记住：先列风险', refs: [] }, {}, undefined, { executionMode: 'full-access' });
	const state = await submitted.result;
	assert.equal(state.status, 'done');
	const snapshot = await store.load('conv-run');
	const run = snapshot.runs.at(-1)!;
	assert.ok(run.request.memoryV2Grant, '直接提交应捕获授权');
	assert.equal(run.request.memoryV2Grant.purposes.read.decision, 'allowed');
	assert.equal(run.request.memoryV2Grant.taskId, submitted.taskId);
	assert.equal((await service.getGrant(run.request.memoryV2Grant.id))?.taskId, submitted.taskId);

	// 关闭总开关后的直接提交写入明确拒绝。
	await service.updateLibrarySettings({ actor: '' }, { masterEnabled: false });
	const denied = sessions.submit({ conversationId: 'conv-run', instruction: '关闭时提交', refs: [] }, {}, undefined, { executionMode: 'full-access' });
	await denied.result;
	const deniedSnapshot = await store.load('conv-run');
	const deniedRun = deniedSnapshot.runs.at(-1)!;
	assert.equal(deniedRun.request.memoryV2Grant?.purposes.read.decision, 'denied');

	// 关闭时排队：经由会话控制器注入的入队包装持久化明确拒绝。
	await store.enqueue('conv-queue', {
		id: 'queue-1', at: Date.now(),
		request: { conversationId: 'conv-queue', instruction: '关闭时入队', refs: [] },
	} as never);
	const queued = (await store.getQueued('conv-queue')).find(item => item.id === 'queue-1');
	assert.equal(queued?.request.memoryV2Grant?.purposes.read.decision, 'denied', '排队入口必须持久化明确拒绝');
	assert.equal(queued?.request.memoryV2Grant?.capturedBy, 'queue');

	// 旧排队消息没有 V2 授权：启动后不补授权。
	await store.append('conv-oldq', [{
		type: 'queue-add',
		message: { id: 'old-1', at: Date.now(), destination, request: { conversationId: 'conv-oldq', instruction: '旧排队消息', refs: [] } },
	} as never]);
	const oldQueued = (await store.getQueued('conv-oldq')).find(item => item.id === 'old-1')!;
	assert.equal(oldQueued.request.memoryV2Grant, undefined);
	const oldRun = sessions.submitQueued(oldQueued, {}, () => {}, { executionMode: 'full-access' });
	await oldRun.result;
	const oldSnapshot = await store.load('conv-oldq');
	const oldSaved = oldSnapshot.runs.at(-1)!;
	assert.equal(oldSaved.request.memoryV2Grant, undefined, '老任务不补授权');
});

void test('真实插话入口只收窄授权，目标切换复核会使旧授权失效', async t => {
	const { f, service, store, sessions, destination, requests, settings } = await harness(t);
	await service.updateLibrarySettings({ actor: '' }, { masterEnabled: true });
	const submitted = sessions.submit({ conversationId: 'conv-steer', instruction: '先整理发布步骤', refs: [] }, {}, undefined, { executionMode: 'full-access' });
	await store.append('conv-steer', [{
		type: 'queue-add',
		message: { id: 'steer-1', at: Date.now(), destination, request: { conversationId: 'conv-steer', instruction: '这次不要使用长期记忆，继续整理', refs: [] } },
	} as never]);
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
	// 插话中的本轮禁用会持久收窄父任务，重启后的主任务判定也不能恢复旧许可。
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
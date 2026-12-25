import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeSettings } from '../../settings/defaults';
import { resolveMemoryRuntime, routeMemoryRuntime } from '../runtime';
import { DEFAULT_MEMORY_V2_SETTINGS, normalizeMemoryV2Settings } from '../settings';
import { conversationStore, finishEntry, makeService, messagesEntry, ownerContext, startEntry, tempVault } from './fixtures';
import type { TaskRequest } from '../../../types';

const recipient = {
	providerId: 'provider-fixture', model: 'model-fixture', protocol: 'openai-completions',
	baseUrl: 'https://model.example/v1', fingerprint: 'fp-fixture',
};

void test('运行时默认 V2，旧版和未知选择保持停用，构造不提前创建数据库', async t => {
	const base = normalizeSettings(null);
	assert.deepEqual(base.memoryV2, DEFAULT_MEMORY_V2_SETTINGS);
	assert.deepEqual(base.memoryV2, { runtime: 'v2' });
	assert.equal(resolveMemoryRuntime(base), 'v2');
	const normalized = normalizeSettings({ memoryV2: { runtime: 'v2' } });
	assert.equal(normalized.memoryV2?.runtime, 'v2');
	assert.equal(resolveMemoryRuntime(normalized), 'v2');
	assert.equal(normalizeMemoryV2Settings({ runtime: 'unknown' }).runtime, 'legacy');
	let legacyCalls = 0;
	let v2Calls = 0;
	const legacy = routeMemoryRuntime({memoryV2: { runtime: 'legacy' }}, {
		legacy: () => { legacyCalls += 1; return 'legacy-runtime'; },
		v2: () => { v2Calls += 1; return 'v2-runtime'; },
	});
	assert.equal(legacyCalls, 0);
	assert.equal(v2Calls, 0);
	assert.deepEqual(legacy, { mode: 'disabled', value: undefined });
	const vault = await tempVault(t);
	const service = makeService(t, vault);
	const routed = routeMemoryRuntime(normalized, {
		legacy: () => { legacyCalls += 1; return 'legacy-runtime'; },
		v2: () => { v2Calls += 1; return service; },
	});
	assert.equal(v2Calls, 1);
	assert.equal(legacyCalls, 0);
	assert.equal(routed.mode, 'v2');
	assert.equal((await service.status()).exists, false, '仅构造 V2 服务不得创建主库文件');
});

void test('提交入口捕获授权并随真实会话请求落盘；重启后明确拒绝仍有效，老任务不补授权', async t => {
	const vault = await tempVault(t);
	const store = conversationStore(vault);
	const service = makeService(t, vault, { conversations: store });
	const ctx = ownerContext({ conversationId: 'conv-persist' });
	await service.updateLibrarySettings(ctx, { masterEnabled: true });
	const request: TaskRequest = { conversationId: 'conv-persist', instruction: '记住：先列风险', refs: [] };
	const grant = await service.captureGrant(ctx, {
		request, entry: 'agent', capturedBy: 'submit', recipient, taskId: 'task-persist',
	});
	request.memoryV2Grant = grant;
	await store.append('conv-persist', [
		startEntry('conv-persist', 'task-persist', request.instruction, { memoryV2Grant: grant }),
		messagesEntry('task-persist', [{ role: 'user', content: request.instruction }]),
		finishEntry('task-persist'),
	]);
	await service.dispose();
	const reopenedStore = conversationStore(vault);
	const snapshot = await reopenedStore.load('conv-persist');
	const savedAllowed = snapshot.runs.find(run => run.state.taskId === 'task-persist')!.request.memoryV2Grant;
	assert.equal(savedAllowed?.purposes.read.decision, 'allowed');
	const reopened = makeService(t, vault, { conversations: reopenedStore });
	const allowedEval = await reopened.evaluateTaskGrant(ctx, { grant: savedAllowed, current: { recipient, taskId: 'task-persist' } });
	assert.equal(allowedEval.purposes.read.allowed, true);
	// 关闭开关后排队：明确拒绝写进请求并持久化，重启并打开开关也不补授权。
	await reopened.updateLibrarySettings(ctx, { masterEnabled: false });
	const deniedRequest: TaskRequest = { conversationId: 'conv-persist', instruction: '关闭时排队消息', refs: [] };
	const denied = await reopened.captureGrant(ctx, {
		request: deniedRequest, entry: 'agent', capturedBy: 'queue', recipient, taskId: 'task-denied',
	});
	deniedRequest.memoryV2Grant = denied;
	await reopenedStore.append('conv-persist', [
		startEntry('conv-persist', 'task-denied', deniedRequest.instruction, { memoryV2Grant: denied }),
		messagesEntry('task-denied', [{ role: 'user', content: deniedRequest.instruction }]),
		finishEntry('task-denied'),
	]);
	await reopened.updateLibrarySettings(ctx, { masterEnabled: true });
	await reopened.dispose();
	const reopenedAgainStore = conversationStore(vault);
	const reopenedAgain = makeService(t, vault, { conversations: reopenedAgainStore });
	const snapshot2 = await reopenedAgainStore.load('conv-persist');
	const savedDenied = snapshot2.runs.find(run => run.state.taskId === 'task-denied')!.request.memoryV2Grant;
	assert.equal(savedDenied?.purposes.read.decision, 'denied');
	const deniedEval = await reopenedAgain.evaluateTaskGrant(ctx, { grant: savedDenied, current: { recipient, taskId: 'task-denied' } });
	assert.equal(deniedEval.purposes.read.allowed, false);
	// 旧任务没有 V2 授权：不补授权。
	const legacyRequest: TaskRequest = { conversationId: 'conv-persist', instruction: '旧会话任务', refs: [] };
	await reopenedAgainStore.append('conv-persist', [
		startEntry('conv-persist', 'task-legacy', legacyRequest.instruction, {}),
		messagesEntry('task-legacy', [{ role: 'user', content: legacyRequest.instruction }]),
		finishEntry('task-legacy'),
	]);
	const legacySnapshot = await reopenedAgainStore.load('conv-persist');
	const legacyRun = legacySnapshot.runs.find(run => run.state.taskId === 'task-legacy')!;
	const legacyEval = await reopenedAgain.evaluateTaskGrant(ctx, { grant: legacyRun.request.memoryV2Grant, current: { recipient, taskId: 'task-legacy' } });
	assert.equal(legacyEval.state, 'missing');
	assert.equal(legacyEval.purposes.read.allowed, false);
	const revokedAllowed = await reopenedAgain.evaluateTaskGrant(ctx, { grant: savedAllowed, current: { recipient, taskId: 'task-persist' } });
	assert.equal(revokedAllowed.purposes.read.allowed, false, '关闭总开关作废旧任务授权，重新打开不恢复');
});
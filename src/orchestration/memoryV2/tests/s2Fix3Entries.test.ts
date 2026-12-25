import '../../../ui/tests/domWindow';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { makeService, startEntry, messagesEntry, finishEntry, TEST_DEVICE } from './fixtures';
import type { MemoryV2TaskGrant } from '../types';

const recipient = {
	providerId: 'test-provider', model: 'test-model', protocol: 'openai-completions',
	baseUrl: 'https://model.test/v1', fingerprint: 'fp-model-fix3',
};

async function createHarness(t: TestContext, suffix: string, options: { delay?: number } = {}) {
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
	const service = makeService(t, f.cwd, { ownerContext: '', deviceBinding: '', conversations: store });
	const settings = normalizeSettings(null);
	settings.providerId = 'test-provider';
	settings.model = 'test-model';
	settings.providerModels['test-provider'] = ['test-model', 'alt-model'];
	settings.memoryV2 = { runtime: 'v2' };
	settings.memory = { enabled: false };
	const requests: import('../../../types').ModelRequest[] = [];
	const delay = options.delay ?? 450;
	const stream = (request: import('../../../types').ModelRequest) => {
		const response = Promise.resolve().then(async () => {
			await request.beforeSend?.('https://model.test/v1/chat');
			await request.onDispatch?.('https://model.test/v1/chat', 0);
			requests.push(request);
			await new Promise<void>(resolve => window.setTimeout(resolve, delay));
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
	const sessions = createSessionController(f.app, settings, runtime, store, undefined, models, undefined, undefined, undefined,
		undefined, undefined, undefined, undefined, undefined, undefined, undefined, service);
	await service.updateLibrarySettings({ actor: '' }, { masterEnabled: true });
	const waitFor = async (check: () => boolean | Promise<boolean>, timeout = 4000) => {
		const deadline = Date.now() + timeout;
		while (!await check()) {
			if (Date.now() > deadline) throw new Error('等待条件超时');
			await new Promise<void>(resolve => window.setTimeout(resolve, 5));
		}
	};
	const waitForRequests = () => waitFor(() => requests.length > 0);
	const waitForGrant = (predicate: (grant: MemoryV2TaskGrant) => boolean, label: string): Promise<MemoryV2TaskGrant> => {
		let found: MemoryV2TaskGrant | undefined;
		return waitFor(async () => {
			found = (await service.listGrants()).find(predicate);
			return Boolean(found);
		}).then(() => found!);
	};
	return { f, store, storeDirectory: directory, service, settings, sessions, destination, requests, models, waitFor, waitForRequests, waitForGrant };
}

void test('S2-FIX3 修复1c：总开关关闭期间的插话收窄整个任务链并跨重启保持，重新开启后学习与后续插话不能恢复', async t => {
	const h = await createHarness(t, 'fix3-chain', { delay: 1400 });
	await h.service.updateLibrarySettings({ actor: '' }, { extractEnabled: true, extractAuthorized: true });
	const submitted = h.sessions.submit({ conversationId: 'conv-fix3-chain', instruction: '先整理发布步骤', refs: [] }, {}, undefined, { executionMode: 'full-access' });
	await h.waitForRequests();
	const mainGrant = await h.waitForGrant(grant => grant.capturedBy === 'submit' && grant.conversationId === 'conv-fix3-chain', '主任务授权');
	assert.equal(mainGrant.purposes.read.decision, 'allowed');
	assert.equal(mainGrant.purposes['auto-extract'].decision, 'allowed');

	// 第一条普通插话：成功接受并保持允许。
	const steerMessage1 = {
		id: 'q-fix3-1', at: Date.now(),
		request: { conversationId: 'conv-fix3-chain', instruction: '补充第一条普通插话', refs: [] },
		destination: h.destination,
	};
	await h.store.enqueue('conv-fix3-chain', steerMessage1);
	const queued1 = (await h.store.getQueued('conv-fix3-chain')).find(item => item.id === 'q-fix3-1')!;
	const steer1 = h.sessions.steer(submitted.taskId, queued1);
	void steer1.catch(() => undefined);
	const steerGrant1 = await h.waitForGrant(grant => grant.capturedBy === 'steer' && grant.parentGrantId === mainGrant.id, '第一条插话授权');
	assert.equal(steerGrant1.purposes.read.decision, 'allowed', '普通插话应允许记忆');
	await new Promise<void>(resolve => window.setTimeout(resolve, 40));

	// 第二条插话在总开关关闭期间入队：必须收窄自身以及整条任务授权链，重新开启后也不恢复。
	await h.service.updateLibrarySettings({ actor: '' }, { masterEnabled: false });
	const steerMessage2 = {
		id: 'q-fix3-2', at: Date.now(),
		request: { conversationId: 'conv-fix3-chain', instruction: '继续整理', refs: [] },
		destination: h.destination,
	};
	await h.store.enqueue('conv-fix3-chain', steerMessage2);
	const queued2 = (await h.store.getQueued('conv-fix3-chain')).find(item => item.id === 'q-fix3-2')!;
	const steer2 = h.sessions.steer(submitted.taskId, queued2);
	void steer2.catch(() => undefined);
	const steerGrant2 = await h.waitForGrant(grant => grant.capturedBy === 'steer' && grant.parentGrantId === steerGrant1.id, '第二条插话授权');
	assert.equal(steerGrant2.purposes.read.decision, 'denied');
	await submitted.result;
	await h.service.updateLibrarySettings({ actor: '' }, { masterEnabled: true });
	await h.service.dispose();

	// 重开数据库与会话。
	const reopenedStore = (await import('../../storage/conversationStore')).createConversationStore(h.storeDirectory);
	const reopened = makeService(t, h.f.cwd, { ownerContext: '', deviceBinding: '', conversations: reopenedStore });
	const snapshot = await reopenedStore.load('conv-fix3-chain');
	const savedMain = snapshot.runs.find(run => run.state.taskId === submitted.taskId)!.request.memoryV2Grant!;
	assert.ok(savedMain);
	const storedMain = await reopened.getGrant(mainGrant.id);
	const storedFirst = await reopened.getGrant(steerGrant1.id);
	const storedSecond = await reopened.getGrant(steerGrant2.id);
	assert.notEqual(storedSecond?.purposes.read.decision, 'allowed');
	assert.notEqual(storedFirst?.purposes.read.decision, 'allowed', '第一条插话授权必须随任务链收窄');
	assert.notEqual(storedMain?.purposes.read.decision, 'allowed', '主任务授权必须随任务链收窄');
	assert.notEqual(storedMain?.purposes['tool-write'].decision, 'allowed');
	assert.notEqual(storedMain?.purposes['auto-extract'].decision, 'allowed', '学习用途也必须随任务链撤销');
	const evalCtx = { actor: '', workspace: { mode: 'vault' as const, path: h.f.cwd }, conversationId: 'conv-fix3-chain' };
	const mainEval = await reopened.evaluateTaskGrant(evalCtx, {
		grant: storedMain, current: { recipient, taskId: submitted.taskId, conversationId: 'conv-fix3-chain', entry: 'agent' },
	});
	assert.equal(mainEval.purposes.read.allowed, false, '重启后主任务重新判定不得恢复已撤读取');
	assert.equal(mainEval.purposes['tool-write'].allowed, false, '重启后主任务写入也不得恢复');

	// 历史提炼学习不能借旧快照重新取得已被撤销的权限。
	const preview = await reopened.previewHistoryExtraction(evalCtx, { conversationIds: ['conv-fix3-chain'], recipient });
	assert.equal(preview.available.some(item => item.taskId === submitted.taskId), false, '已撤权任务的旧快照不能进入历史提炼');
	assert.ok(preview.skipped.some(item => item.taskId === submitted.taskId && Boolean(item.reason)));

	// 后续插话不能靠旧父授权重新扩权。
	const later = await reopened.captureGrant(evalCtx, {
		request: { conversationId: 'conv-fix3-chain', instruction: '重启后的后续普通插话', refs: [] },
		entry: 'agent', capturedBy: 'steer', recipient, taskId: submitted.taskId,
		parentGrant: savedMain, parentGrantId: savedMain.id,
	});
	assert.notEqual(later.purposes.read.decision, 'allowed', '重启后的后续插话不能恢复已撤权限');
	await reopened.dispose();
});

void test('S2-FIX3 修复1d：预捕获直接提交补齐绑定后核对实际输入与模型，已禁用或换模型不得保存旧允许快照', async t => {
	const h = await createHarness(t, 'fix3-pre');
	const boundRecipient = {
		providerId: h.destination.providerId, model: h.destination.model, protocol: h.destination.api,
		baseUrl: h.destination.baseUrl, fingerprint: h.destination.fingerprint,
	};
	// 预捕获后请求被标记为不可用：直接提交必须撤销旧允许授权。
	const legacyRequest = { conversationId: 'conv-fix3-pre', instruction: '先整理发布步骤', refs: [] };
	const capturedDisabled = await h.service.captureGrant(
		{ actor: '', conversationId: 'conv-fix3-pre', workspace: { mode: 'vault', path: h.f.cwd } },
		{ request: legacyRequest, entry: 'agent', capturedBy: 'submit', recipient: boundRecipient },
	);
	assert.equal(capturedDisabled.purposes.read.decision, 'allowed');
	const disabledRequest = { ...legacyRequest, memoryV2Disabled: true as const, memoryV2Grant: capturedDisabled };
	const runDisabled = h.sessions.submit(disabledRequest, {}, undefined, { executionMode: 'full-access' });
	await runDisabled.result;
	const savedDisabled = (await h.store.load('conv-fix3-pre')).runs.at(-1)!.request.memoryV2Grant!;
	assert.equal(savedDisabled.id, capturedDisabled.id, '不得替换预捕获授权编号');
	assert.notEqual(savedDisabled.purposes.read.decision, 'allowed', '标记为不可用后不得保存旧允许快照');
	assert.ok(savedDisabled.revokedAt, '实际复核发现输入目标变化后必须持久撤销旧授权');
	const dbDisabled = await h.service.getGrant(capturedDisabled.id);
	assert.ok(dbDisabled?.revokedAt, '数据库授权必须记录撤销');

	// 预捕获后实际选择模型切换：接收方变化也必须撤销旧允许授权。
	const modelConversation = 'conv-fix3-pre-model';
	const modelRequest = { conversationId: modelConversation, instruction: '先整理发布步骤', refs: [] };
	const capturedModel = await h.service.captureGrant(
		{ actor: '', conversationId: modelConversation, workspace: { mode: 'vault', path: h.f.cwd } },
		{ request: modelRequest, entry: 'agent', capturedBy: 'submit', recipient: boundRecipient },
	);
	const runModel = h.sessions.submit({ ...modelRequest, memoryV2Grant: capturedModel }, {}, undefined, {
		executionMode: 'full-access', model: { providerId: 'test-provider', model: 'alt-model' },
	});
	await runModel.result;
	const savedModel = (await h.store.load(modelConversation)).runs.at(-1)!.request.memoryV2Grant!;
	assert.equal(savedModel.id, capturedModel.id);
	assert.notEqual(savedModel.purposes.read.decision, 'allowed', '实际模型切换后不得保存旧接收方的允许快照');
	assert.ok(savedModel.revokedAt, '模型变化导致接收方不一致必须持久撤销');
});

void test('S2-FIX3 修复3d：真实会话编辑改写原话、分叉与会话删除触发来源和依赖复核', async t => {
	const h = await createHarness(t, 'fix3-wire');
	const ctx = { actor: '', workspace: { mode: 'vault' as const, path: h.f.cwd }, conversationId: 'conv-fix3-edit' };
	const submitted = h.sessions.submit({ conversationId: 'conv-fix3-edit', instruction: '记住：待编辑的虚构原话', refs: [] }, {}, undefined, { executionMode: 'full-access' });
	await submitted.result;
	const source = await h.service.createSource(ctx, { kind: 'message', conversationId: 'conv-fix3-edit', taskId: submitted.taskId });
	const record = await h.service.createRecord(ctx, {
		summary: '依赖可编辑会话原话的记录', sourceIds: [source.id], evidenceKind: 'unverified',
	});
	assert.equal(record.record.verification, 'ok');
	// 编辑历史并改写事件原话：无需手工复核，相关记录必须立即失效。
	const edited = h.sessions.submit({ conversationId: 'conv-fix3-edit', instruction: '改写后的新虚构原话', refs: [] }, {}, submitted.taskId, { executionMode: 'full-access' });
	await edited.result;
	await h.waitFor(async () => (await h.service.getSource(ctx, source.id))?.status !== 'active');
	assert.notEqual((await h.service.getSource(ctx, source.id))?.status, 'active', '改写事件原话后来源必须复核失效');
	assert.notEqual((await h.service.getRecord(ctx, record.record.id))?.verification, 'ok', '改写事件原话后相关记录必须立即失效');

	// 分叉触发原会话来源复核：原任务版本已在会话存储中变化时，分叉必须让旧来源失效。
	const forkConversation = 'conv-fix3-fork';
	const forkCtx = { actor: '', workspace: { mode: 'vault' as const, path: h.f.cwd }, conversationId: forkConversation };
	const forkRun = h.sessions.submit({ conversationId: forkConversation, instruction: '记住：分叉前虚构原话', refs: [] }, {}, undefined, { executionMode: 'full-access' });
	await forkRun.result;
	const forkSource = await h.service.createSource(forkCtx, { kind: 'conversation', conversationId: forkConversation });
	const forkRecord = await h.service.createRecord(forkCtx, {
		summary: '依赖分叉前原话的记录', sourceIds: [forkSource.id], evidenceKind: 'unverified',
	});
	await h.store.append(forkConversation, [
		startEntry(forkConversation, 'task-fork-extra', '追加的独立任务', { workspace: { mode: 'vault', path: h.f.cwd } }),
		messagesEntry('task-fork-extra', [{ role: 'user', content: '追加的独立任务' }, { role: 'assistant', content: '完成' }]),
		finishEntry('task-fork-extra'),
	]);
	await h.sessions.forkConversation(forkConversation, forkRun.taskId);
	await h.waitFor(async () => (await h.service.getSource(forkCtx, forkSource.id))?.status !== 'active');
	assert.notEqual((await h.service.getSource(forkCtx, forkSource.id))?.status, 'active', '分叉必须触发原来源复核');
	assert.notEqual((await h.service.getRecord(forkCtx, forkRecord.record.id))?.verification, 'ok');

	// 删除会话：来源与记录立即失效。
	const deleteConversation = 'conv-fix3-delete';
	const deleteCtx = { actor: '', workspace: { mode: 'vault' as const, path: h.f.cwd }, conversationId: deleteConversation };
	const deleteRun = h.sessions.submit({ conversationId: deleteConversation, instruction: '记住：待删除会话原话', refs: [] }, {}, undefined, { executionMode: 'full-access' });
	await deleteRun.result;
	const deleteSource = await h.service.createSource(deleteCtx, { kind: 'message', conversationId: deleteConversation, taskId: deleteRun.taskId });
	const deleteRecord = await h.service.createRecord(deleteCtx, {
		summary: '依赖待删除会话的记录', sourceIds: [deleteSource.id], evidenceKind: 'unverified',
	});
	const summaryRow = (await h.store.list(deleteConversation))[0]!;
	await h.sessions.deleteConversation(deleteConversation, summaryRow);
	assert.notEqual((await h.service.getSource(deleteCtx, deleteSource.id))?.status, 'active');
	assert.notEqual((await h.service.getRecord(deleteCtx, deleteRecord.record.id))?.verification, 'ok');
});

void test('S2-FIX3 修复3e：真实来源排除事件触发记忆来源与记录失效', async t => {
	const { mockModalHost } = await import('../../../interaction/tests/modalHost');
	mockModalHost(t);
	const { fixture } = await import('../../../runtime/tests/agentFixture');
	const { realpath } = await import('node:fs/promises');
	const { createServices } = await import('../../../services');
	const { normalizeSettings } = await import('../../settings/defaults');
	const { createConversationStore } = await import('../../storage/conversationStore');
	const f = await fixture(t);
	// 检索缓存目录要求真实路径，避免临时目录符号链接导致私有目录校验失败。
	const realRoot = await realpath(f.cwd);
	const adapter = f.app.vault.adapter as unknown as { getBasePath: () => string };
	adapter.getBasePath = () => realRoot;
	const manifest = { id: 'scribe-ai', name: 'Scribe', version: '1.2.5', minAppVersion: '1.0.0' } as never;
	const settings = normalizeSettings(null);
	settings.memoryV2 = { runtime: 'v2' };
	settings.memory = { enabled: false };
	let savedPreferences: unknown;
	const localState = {
		memoryScope: TEST_DEVICE,
		signWorkspace: () => '', workspaceReceipt: () => undefined, workspaceRecord: undefined,
		retrievalPreferences: () => savedPreferences,
		saveRetrievalPreferences: async (value: unknown) => { savedPreferences = structuredClone(value); },
		signAutomation: () => '', isCommandApproved: () => false, directoryRulesTrusted: () => false, workspaceGroups: () => [],
	} as never;
	const rawStore = createConversationStore(join(realRoot, 'transcripts-fix3-exclude'));
	const services = createServices(f.app, settings, manifest, rawStore, localState,
		join(realRoot, 'cache-fix3-exclude'), async () => {}, {} as never, async () => {}, async () => {});
	try {
		const memory = services.memoryV2;
		assert.ok(memory, '应装配记忆服务');
		const workspace = { mode: 'vault' as const, path: realRoot };
		const ctx = { actor: TEST_DEVICE, workspace, conversationId: 'conv-fix3-exclude' };
		await memory.updateLibrarySettings({ actor: TEST_DEVICE }, { masterEnabled: true });
		await rawStore.append('conv-fix3-exclude', [
			startEntry('conv-fix3-exclude', 'task-fix3-exclude', '记住：待排除来源原话', { workspace }),
			messagesEntry('task-fix3-exclude', [{ role: 'user', content: '记住：待排除来源原话' }, { role: 'assistant', content: '完成' }]),
			finishEntry('task-fix3-exclude'),
		]);
		await services.retrieval.initialize();
		const source = await memory.createSource(ctx, { kind: 'message', conversationId: 'conv-fix3-exclude', taskId: 'task-fix3-exclude' });
		const record = await memory.createRecord(ctx, {
			summary: '依赖原话排除状态的记录', sourceIds: [source.id], evidenceKind: 'unverified',
		});
		await services.retrieval.manage({ id: 'placeholder', conversationId: 'conv-fix3-exclude' }, 'exclude-chat');
		const deadline = Date.now() + 3000;
		while (Date.now() < deadline) {
			const sourceNow = await memory.getSource(ctx, source.id);
			const recordNow = await memory.getRecord(ctx, record.record.id);
			if (sourceNow?.status !== 'active' && recordNow?.verification !== 'ok') break;
			await new Promise<void>(resolve => window.setTimeout(resolve, 10));
		}
		assert.notEqual((await memory.getSource(ctx, source.id))?.status, 'active', '排除会话事件必须使记忆来源失效');
		assert.notEqual((await memory.getRecord(ctx, record.record.id))?.verification, 'ok', '排除事件必须立即传播到依赖记录');
	} finally {
		await services.memoryV2?.dispose();
		services.retrieval.dispose();
	}
});
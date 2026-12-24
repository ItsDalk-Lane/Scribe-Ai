import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, realpath, rm, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import type { App } from 'obsidian';
import type { ConversationStore, Message, ModelRequest, ModelResponse, ModelService } from '../../../types';
import { emptyModelResponse } from '../../../runtime/tests/agentFixture';
import { normalizeSettings } from '../../settings/defaults';
import { EmbeddingService } from '../../semantic/backend';
import { createIndex } from '../../semantic/engine';
import { restorePreferences, sourceConsent, type Preferences } from '../../semantic/preferences';
import { Retrieval } from '../../semantic/service';
import { createConversationStore } from '../../storage/conversationStore';
import { scribeDataPaths } from '../../storage/paths';
import { digest } from '../../semantic/sources';
import type { LocalState } from '../../storage/localState';
import { createConversationSourceRef } from '../sources';
import { createLongTermMemoryService } from '../runtime';
import { createMemoryRetrospectiveService, type RetrospectiveModels } from '../retrospective';
import { createMemoryRetrospectiveStateStore } from '../retrospectiveState';
import { normalizeMemoryRetrospectiveSettings } from '../settings';
import { memoryDrive } from './helpers';

const CANDIDATE = {
	kind: 'experience',
	title: '修复测试失败前先定位失败用例',
	summary: '先运行失败测试定位原因，再修改实现并重新运行。',
	conditions: ['出现测试失败时'],
	success: '先运行失败用例定位，再修复并重跑测试',
	steps: ['运行失败用例', '修复实现', '重新运行测试'],
	failures: ['跳过测试直接改实现'],
	result: '全部测试通过',
	verification: '命令输出显示 9 tests passed',
	verificationRefs: ['V1'],
};

function verifiedMessages(instruction: string): Message[] {
	return [
		{ role: 'user', content: instruction },
		{ role: 'assistant', content: '', toolCalls: [{ id: 'call-test', name: 'Bash', input: { command: 'npm test' } }] },
		{ role: 'tool', toolCallId: 'call-test', toolName: 'Bash', content: '9 tests passed', isError: false, shellStatus: 'success' },
		{ role: 'assistant', content: '已完成修复，测试通过。' },
	];
}

async function appendTask(store: ConversationStore, conversationId: string, taskId: string, instruction: string, createdAt = 100): Promise<void> {
	await store.append(conversationId, [
		{
			type: 'start',
			task: {
				id: taskId, request: { conversationId, instruction, refs: [] }, status: 'pending', createdAt, updatedAt: createdAt,
			},
			model: { providerId: 'p', model: 'm' },
		},
		{ type: 'messages', taskId, messages: verifiedMessages(instruction) },
		{ type: 'finish', taskId, status: 'done', turn: 1, finishedAt: createdAt + 10 },
	]);
}

async function setupSource(t: TestContext) {
	const root = await realpath(await mkdtemp(join(tmpdir(), 'scribe-retro-fork-')));
	await mkdir(join(root, '.scribe-ai'), { mode: 0o700 });
	const store = createConversationStore(join(root, 'transcripts'));
	await appendTask(store, 'conv-original', 'task-original', '修复测试并验证');
	await appendTask(store, 'conv-excluded', 'task-excluded', '修复测试并排除');
	const originalFork = await store.fork('conv-original', 'task-original');
	const excludedFork = await store.fork('conv-excluded', 'task-excluded');
	const app = {
		vault: {
			adapter: { getBasePath: () => root }, configDir: 'fixture-vault-config',
			getMarkdownFiles: () => [], getFileByPath: () => null,
		},
		metadataCache: { getFileCache: () => undefined },
	} as unknown as App;
	const settings = normalizeSettings(null);
	settings.providerModels['custom-one'] = ['test-embed-a'];
	settings.modelOverrides['custom-one'] = { 'test-embed-a': { type: 'embedding' } };
	const models = {
		providers: () => [],
		modelType: () => 'embedding',
		modelConnection: () => ({ api: 'openai-completions', source: 'configured', baseUrl: 'https://one.example/v1' }),
		embed: async (request: { input: string[]; authorize?: (address: string) => void }) => {
			request.authorize?.('https://one.example/v1/embeddings');
			return request.input.map(() => new Float32Array([1, 0, 0]));
		},
	} as unknown as ModelService;
	let prefsState: Preferences = restorePreferences(undefined);
	const local = {
		memoryScope: 'device', retrievalPreferences: () => prefsState,
		saveRetrievalPreferences: async (prefs: Preferences) => { prefsState = structuredClone(prefs); },
	} as unknown as LocalState;
	const retrieval = new Retrieval(app, store, root, local,
		new EmbeddingService(root, () => ({ settings, models }), 'device'), settings, async () => {}, () => {
			const run = createIndex();
			return { run: async (op: Parameters<typeof run>[0]) => run(op), close() {} };
		});
	t.after(async () => {
		retrieval.dispose();
		await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
	});
	await retrieval.initialize();
	const prefs = { ...retrieval.chats.config, enabled: true, model: { providerId: 'custom-one', model: 'test-embed-a' }, exclude: [] };
	await retrieval.configure('chats', { ...prefs, consent: sourceConsent('chats', prefs, retrieval.embeddings) });
	for (let i = 0; i < 500 && retrieval.chats.status.busy; i++) await delay(10);
	const rows = async (conversationId: string) => {
		const result = [];
		for await (const group of retrieval.chats.memories({ conversationId }, new AbortController().signal)) result.push(...group.rows);
		return result;
	};
	return { root, store, retrieval, rows, originalFork, excludedFork };
}

void test('真实分叉不会绕开原话排除与永久删除，原话索引授权对同源分支一致', async (t) => {
	const { root, store, retrieval, rows, originalFork, excludedFork } = await setupSource(t);
	const originalRows = await rows('conv-original');
	const firstOriginal = originalRows.find(row => row.role === 'user' && row.message === 0);
	assert.ok(firstOriginal);
	await retrieval.manage(firstOriginal, 'delete');
	const excludedRows = await rows('conv-excluded');
	const firstExcluded = excludedRows.find(row => row.role === 'user' && row.message === 0);
	assert.ok(firstExcluded);
	await retrieval.manage(firstExcluded, 'exclude');

	const originalRef = await createConversationSourceRef(store, { conversationId: 'conv-original', taskId: 'task-original', kind: 'message' });
	const forkRef = await createConversationSourceRef(store, { conversationId: originalFork.id, taskId: 'task-original', kind: 'message' });
	const originalSnapshot = await store.load('conv-original');
	const forkSnapshot = await store.load(originalFork.id);
	const originalDecision = await retrieval.authorizeMemorySource(originalRef, originalSnapshot);
	const forkDecision = await retrieval.authorizeMemorySource(forkRef, forkSnapshot);
	assert.equal(originalDecision.allowed, false);
	assert.equal(originalDecision.reason, 'message-deleted');
	assert.equal(forkDecision.allowed, false, '同源分叉必须继承原话的永久删除');
	assert.equal(forkDecision.reason, 'message-deleted');

	const excludedRef = await createConversationSourceRef(store, { conversationId: excludedFork.id, taskId: 'task-excluded', kind: 'message' });
	const excludedDecision = await retrieval.authorizeMemorySource(excludedRef, await store.load(excludedFork.id));
	assert.equal(excludedDecision.allowed, false, '同源分叉必须继承原话排除');
	assert.equal(excludedDecision.reason, 'message-excluded');

	// 正常独立任务不受影响。
	await appendTask(store, 'conv-independent', 'task-independent', '修复测试并验证');
	const independentRef = await createConversationSourceRef(store, { conversationId: 'conv-independent', taskId: 'task-independent', kind: 'message' });
	const independentDecision = await retrieval.authorizeMemorySource(independentRef, await store.load('conv-independent'));
	assert.equal(independentDecision.allowed, true);

	// 从未复盘的分叉只在预览与入队阶段核对同源撤回，不能传到模拟接收方。
	const calls: ModelRequest[] = [];
	const models: RetrospectiveModels = {
		send: async (request) => { calls.push(request); return emptyModelResponse(JSON.stringify({ candidates: [CANDIDATE] })); },
		modelConnection: () => ({ api: 'openai-completions', baseUrl: 'https://p.example/v1', source: 'configured' }),
		modelType: () => 'text',
	};
	const host = memoryDrive();
	const memory = createLongTermMemoryService({ vaultRoot: root, drive: host.drive, journal: host.journal, enabled: () => true, conversationStore: store });
	const settings = normalizeMemoryRetrospectiveSettings({ enabled: true, authorized: true, dailyLimit: 10, monthlyLimit: 100 });
	const service = createMemoryRetrospectiveService({
		vaultRoot: root, memory, conversationStore: store,
		authorizeSource: (ref, snapshot) => retrieval.authorizeMemorySource(ref, snapshot),
		masterEnabled: () => true, settings: () => settings, models,
		state: createMemoryRetrospectiveStateStore(), now: () => Date.now(),
	});
	t.after(() => service.dispose());
	await service.refresh();
	const preview = await service.previewHistory({
		workspacePaths: [root], authorize: () => true, conversationIds: [originalFork.id],
	});
	const forkItem = preview.items.find(item => item.taskId === 'task-original');
	assert.ok(forkItem);
	assert.equal(forkItem.eligible, false);
	assert.equal(forkItem.reason, 'message-deleted');
	assert.equal(forkItem.queueable, false);
	const queued = await service.enqueueHistory({
		workspacePaths: [root], authorize: () => true, taskIds: ['task-original'], previewToken: preview.previewToken,
	});
	assert.equal(queued.enqueued, 0);
	assert.equal(calls.length, 0);
});

void test('分叉在传输前与落地前同样重新核对同源撤回', async (t) => {
	const { root, store, retrieval, rows } = await setupSource(t);
	await appendTask(store, 'conv-live', 'task-live', '修复测试并落地验证');
	const liveFork = await store.fork('conv-live', 'task-live');
	const liveRows = await rows('conv-live');
	const liveFirst = liveRows.find(row => row.role === 'user' && row.message === 0);
	assert.ok(liveFirst);

	let release: ((response: ModelResponse) => void) | undefined;
	let started: (() => void) | undefined;
	const startedPromise = new Promise<void>(resolve => { started = resolve; });
	const calls: ModelRequest[] = [];
	const models: RetrospectiveModels = {
		send: async (request) => {
			calls.push(request);
			await request.beforeSend?.('https://p.example/v1/chat/completions');
			started?.();
			return new Promise<ModelResponse>(resolve => { release = resolve; });
		},
		modelConnection: () => ({ api: 'openai-completions', baseUrl: 'https://p.example/v1', source: 'configured' }),
		modelType: () => 'text',
	};
	const host = memoryDrive();
	const memory = createLongTermMemoryService({ vaultRoot: root, drive: host.drive, journal: host.journal, enabled: () => true, conversationStore: store });
	const settings = normalizeMemoryRetrospectiveSettings({ enabled: true, authorized: true, dailyLimit: 10, monthlyLimit: 100 });
	const service = createMemoryRetrospectiveService({
		vaultRoot: root, memory, conversationStore: store,
		authorizeSource: (ref, snapshot) => retrieval.authorizeMemorySource(ref, snapshot),
		masterEnabled: () => true, settings: () => settings, models,
		state: createMemoryRetrospectiveStateStore(), now: () => Date.now(),
	});
	t.after(() => service.dispose());
	await service.refresh();
	const preview = await service.previewHistory({
		workspacePaths: [root], authorize: () => true, conversationIds: [liveFork.id],
	});
	const item = preview.items.find(entry => entry.taskId === 'task-live');
	assert.equal(item?.queueable, true);
	const queued = await service.enqueueHistory({
		workspacePaths: [root], authorize: () => true, taskIds: ['task-live'], previewToken: preview.previewToken,
	});
	assert.equal(queued.enqueued, 1);
	const flushing = service.flush();
	await startedPromise;
	// 模型返回前删除原会话原话；同源分叉在落地前必须撤权。
	await retrieval.manage(liveFirst, 'delete');
	release?.(emptyModelResponse(JSON.stringify({ candidates: [CANDIDATE] })));
	await flushing;
	await service.flush();
	assert.equal(calls.length, 1);
	const memoryStore = await memory.storeFor(root);
	assert.equal((await memoryStore.list({ crossScope: true })).length, 0, '撤回后的在途分叉结果不得落地');

	// 暂停/恢复使旧预览令牌失效；重新预览并确认后在后台复核前撤回来源，不能再调用模型。
	let secondCalls = 0;
	let releaseCheck: (() => void) | undefined;
	const released = new Promise<void>(resolve => { releaseCheck = resolve; });
	let authChecks = 0;
	const secondModels: RetrospectiveModels = {
		send: async () => { secondCalls += 1; return emptyModelResponse(JSON.stringify({ candidates: [CANDIDATE] })); },
		modelConnection: () => ({ api: 'openai-completions', baseUrl: 'https://p.example/v1', source: 'configured' }),
		modelType: () => 'text',
	};
	const secondService = createMemoryRetrospectiveService({
		vaultRoot: root, memory, conversationStore: store,
		authorizeSource: async (ref, snapshot) => {
			authChecks += 1;
			if (authChecks > 3) await released;
			return retrieval.authorizeMemorySource(ref, snapshot);
		},
		masterEnabled: () => true, settings: () => settings, models: secondModels,
		state: createMemoryRetrospectiveStateStore(), now: () => Date.now(),
	});
	t.after(() => secondService.dispose());
	await secondService.refresh();
	await appendTask(store, 'conv-preflight', 'task-preflight', '修复测试并预检');
	const preflightFork = await store.fork('conv-preflight', 'task-preflight');
	const preflightRows = await rows('conv-preflight');
	const preflightFirst = preflightRows.find(row => row.role === 'user' && row.message === 0);
	assert.ok(preflightFirst);
	const preflightPreview = await secondService.previewHistory({
		workspacePaths: [root], authorize: () => true, conversationIds: [preflightFork.id],
	});
	assert.equal(preflightPreview.items.find(entry => entry.taskId === 'task-preflight')?.queueable, true);
	await secondService.pause();
	await assert.rejects(secondService.enqueueHistory({
		workspacePaths: [root], authorize: () => true, taskIds: ['task-preflight'], previewToken: preflightPreview.previewToken,
	}), /暂停|失效|过期|重新预览/u);
	await secondService.resume();
	await assert.rejects(secondService.enqueueHistory({
		workspacePaths: [root], authorize: () => true, taskIds: ['task-preflight'], previewToken: preflightPreview.previewToken,
	}), /暂停|失效|过期|重新预览/u);
	const freshPreview = await secondService.previewHistory({
		workspacePaths: [root], authorize: () => true, conversationIds: [preflightFork.id],
	});
	const preflightQueued = await secondService.enqueueHistory({
		workspacePaths: [root], authorize: () => true, taskIds: ['task-preflight'], previewToken: freshPreview.previewToken,
	});
	assert.equal(preflightQueued.enqueued, 1);
	await retrieval.manage(preflightFirst, 'delete');
	releaseCheck?.();
	await secondService.flush();
	assert.equal(secondCalls, 0, '传输前发现同源撤回不应发起模型调用');
	assert.equal((await memoryStore.list({ crossScope: true })).length, 0);
});


function legacySourceId(conversationId: string, taskId: string, role: string, key: string | number, time: number): string {
	return createHash('sha256').update(JSON.stringify([conversationId, taskId, role, key, time])).digest('hex');
}

void test('旧版带会话 ID 的原话标识在无旧账本与旧账本保留时继续生效，分叉继承同源删除与整会话排除', async (t) => {
	const { root, store, retrieval, originalFork, excludedFork } = await setupSource(t);
	// 模拟旧版本保存的 legacy digest；此时没有旧账本文件（用户重建索引场景）。
	const legacyDeleted = legacySourceId('conv-original', 'task-original', 'user', 0, 100);
	await retrieval.manage({ id: legacyDeleted, conversationId: 'conv-original' }, 'delete');
	const legacyExcluded = legacySourceId('conv-excluded', 'task-excluded', 'user', 0, 100);
	await retrieval.manage({ id: legacyExcluded, conversationId: 'conv-excluded' }, 'exclude');

	const originalRef = await createConversationSourceRef(store, { conversationId: 'conv-original', taskId: 'task-original', kind: 'message' });
	const forkRef = await createConversationSourceRef(store, { conversationId: originalFork.id, taskId: 'task-original', kind: 'message' });
	const originalDecision = await retrieval.authorizeMemorySource(originalRef, await store.load('conv-original'));
	const forkDecision = await retrieval.authorizeMemorySource(forkRef, await store.load(originalFork.id));
	assert.equal(originalDecision.allowed, false);
	assert.equal(originalDecision.reason, 'message-deleted');
	assert.equal(forkDecision.allowed, false, '无旧账本重建后分叉仍继承旧版永久删除');
	assert.equal(forkDecision.reason, 'message-deleted');

	const excludedRef = await createConversationSourceRef(store, { conversationId: excludedFork.id, taskId: 'task-excluded', kind: 'message' });
	const excludedDecision = await retrieval.authorizeMemorySource(excludedRef, await store.load(excludedFork.id));
	assert.equal(excludedDecision.allowed, false, '无旧账本重建后分叉仍继承旧版原话排除');
	assert.equal(excludedDecision.reason, 'message-excluded');

	// 旧账本保留旧标识：原始会话和从未复盘的分叉都必须拒绝。
	await appendTask(store, 'conv-ledger', 'task-ledger', '修复测试并验证', 100);
	const ledgerFork = await store.fork('conv-ledger', 'task-ledger');
	const legacyLedgerId = legacySourceId('conv-ledger', 'task-ledger', 'user', 0, 100);
	await retrieval.manage({ id: legacyLedgerId, conversationId: 'conv-ledger' }, 'delete');
	const ledgerDir = join(scribeDataPaths(root).retrieval, digest('device'), 'messages');
	await mkdir(ledgerDir, { recursive: true, mode: 0o700 });
	const version = digest('修复测试并验证');
	const group = digest(JSON.stringify(['task-ledger', 'user', null]));
	await writeFile(join(ledgerDir, digest('conv-ledger') + '.json'), JSON.stringify([
		{ id: legacyLedgerId, group, position: 0, version },
	]), 'utf8');
	const ledgerOriginalRef = await createConversationSourceRef(store, { conversationId: 'conv-ledger', taskId: 'task-ledger', kind: 'message' });
	const ledgerForkRef = await createConversationSourceRef(store, { conversationId: ledgerFork.id, taskId: 'task-ledger', kind: 'message' });
	const ledgerOriginalDecision = await retrieval.authorizeMemorySource(ledgerOriginalRef, await store.load('conv-ledger'));
	const ledgerForkDecision = await retrieval.authorizeMemorySource(ledgerForkRef, await store.load(ledgerFork.id));
	assert.equal(ledgerOriginalDecision.allowed, false);
	assert.equal(ledgerOriginalDecision.reason, 'message-deleted');
	assert.equal(ledgerForkDecision.allowed, false, '旧账本保留旧标识时分叉同样继承撤回');
	assert.equal(ledgerForkDecision.reason, 'message-deleted');

	// exclude 整个原会话同样继承到分叉。
	await retrieval.manage({ id: 'any', conversationId: 'conv-ledger' }, 'exclude-chat');
	const excludedChatFork = await retrieval.authorizeMemorySource(ledgerForkRef, await store.load(ledgerFork.id));
	assert.equal(excludedChatFork.allowed, false);
	assert.equal(excludedChatFork.reason, 'conversation-excluded');

	// 正常独立任务不受旧撤回影响。
	await appendTask(store, 'conv-legacy-independent', 'task-legacy-independent', '修复测试并验证', 200);
	const independentRef = await createConversationSourceRef(store, { conversationId: 'conv-legacy-independent', taskId: 'task-legacy-independent', kind: 'message' });
	const independentDecision = await retrieval.authorizeMemorySource(independentRef, await store.load('conv-legacy-independent'));
	assert.equal(independentDecision.allowed, true);
});

void test('原话管理列表共用旧版标识与整会话排除兼容逻辑，覆盖原会话和真实分叉', async (t) => {
	const { root, store, retrieval, rows } = await setupSource(t);

	// 没有旧账本（重建索引）时，旧版删除摘要对原会话和分叉列表同样生效。
	await appendTask(store, 'conv-manage', 'task-manage', '修复测试并管理删除', 100);
	const manageFork = await store.fork('conv-manage', 'task-manage');
	const legacyDeleted = legacySourceId('conv-manage', 'task-manage', 'user', 0, 100);
	await retrieval.manage({ id: legacyDeleted, conversationId: 'conv-manage' }, 'delete');
	const originalAfterDelete = await rows('conv-manage');
	const forkAfterDelete = await rows(manageFork.id);
	assert.equal(originalAfterDelete.some(row => row.role === 'user' && row.message === 0), false, '原会话旧版删除正文不能重新出现');
	assert.equal(forkAfterDelete.some(row => row.role === 'user' && row.message === 0), false, '分叉旧版删除正文不能重新出现');

	// 旧账本保留旧标识时，列表仍隐藏原会话与分叉的已删除正文。
	await appendTask(store, 'conv-manage-ledger', 'task-manage-ledger', '修复测试并管理旧账本', 100);
	const ledgerFork = await store.fork('conv-manage-ledger', 'task-manage-ledger');
	const legacyLedgerId = legacySourceId('conv-manage-ledger', 'task-manage-ledger', 'user', 0, 100);
	await retrieval.manage({ id: legacyLedgerId, conversationId: 'conv-manage-ledger' }, 'delete');
	const ledgerDir = join(scribeDataPaths(root).retrieval, digest('device'), 'messages');
	await mkdir(ledgerDir, { recursive: true, mode: 0o700 });
	const version = digest('修复测试并管理旧账本');
	const group = digest(JSON.stringify(['task-manage-ledger', 'user', null]));
	await writeFile(join(ledgerDir, digest('conv-manage-ledger') + '.json'), JSON.stringify([
		{ id: legacyLedgerId, group, position: 0, version },
	]), 'utf8');
	const ledgerOriginalRows = await rows('conv-manage-ledger');
	const ledgerForkRows = await rows(ledgerFork.id);
	assert.equal(ledgerOriginalRows.some(row => row.role === 'user' && row.message === 0), false);
	assert.equal(ledgerForkRows.some(row => row.role === 'user' && row.message === 0), false);

	// 旧版原话排除在列表中以排除状态显示，分叉同样继承。
	await appendTask(store, 'conv-manage-exclude', 'task-manage-exclude', '修复测试并管理排除', 100);
	const excludeFork = await store.fork('conv-manage-exclude', 'task-manage-exclude');
	const legacyExcluded = legacySourceId('conv-manage-exclude', 'task-manage-exclude', 'user', 0, 100);
	await retrieval.manage({ id: legacyExcluded, conversationId: 'conv-manage-exclude' }, 'exclude');
	const originalExcludedRow = (await rows('conv-manage-exclude')).find(row => row.role === 'user' && row.message === 0);
	const forkExcludedRow = (await rows(excludeFork.id)).find(row => row.role === 'user' && row.message === 0);
	assert.ok(originalExcludedRow);
	assert.ok(forkExcludedRow);
	assert.equal(originalExcludedRow.excluded, true);
	assert.equal(forkExcludedRow.excluded, true);
	assert.equal(originalExcludedRow.status, 'excluded');
	assert.equal(forkExcludedRow.status, 'excluded');

	// 排除整个原会话时，分叉列表也标记为整会话排除。
	await appendTask(store, 'conv-manage-chat', 'task-manage-chat', '修复测试并排除整会话', 100);
	const chatFork = await store.fork('conv-manage-chat', 'task-manage-chat');
	await retrieval.manage({ id: 'placeholder', conversationId: 'conv-manage-chat' }, 'exclude-chat');
	const chatForkRows = await rows(chatFork.id);
	assert.ok(chatForkRows.length > 0);
	assert.ok(chatForkRows.every(row => row.conversationExcluded), '分叉列表应继承整会话排除标记');

	// 正常独立会话的原话列表仍可用。
	await appendTask(store, 'conv-manage-ok', 'task-manage-ok', '修复测试并管理正常', 100);
	const okRows = await rows('conv-manage-ok');
	assert.ok(okRows.some(row => row.role === 'user' && row.message === 0 && !row.excluded && !row.conversationExcluded));
});

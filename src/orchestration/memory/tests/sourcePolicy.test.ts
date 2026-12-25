import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import type { App } from 'obsidian';
import { MissingConversationError } from '../../../types';
import type { ConversationSnapshot, ConversationStore, ModelService, RunContext } from '../../../types';
import type { LocalState } from '../../storage/localState';
import { normalizeSettings } from '../../settings/defaults';
import { EmbeddingService } from '../../semantic/backend';
import { createIndex } from '../../semantic/engine';
import { restorePreferences, sourceConsent, type Preferences } from '../../semantic/preferences';
import { Retrieval } from '../../semantic/service';
import { createConversationSourceRef } from '../sources';
import { createContextBuilder, taskMessage } from '../../context/contextBuilder';
import { promptText } from '../../context/promptXml';
import { createReadDelivery } from '../../../runtime/readDelivery';
import { memoryDrive } from './helpers';
import { createLongTermMemoryService, type LongTermMemoryService } from '../runtime';
import { memoryRef } from '../render';

async function setup(t: TestContext) {
	const root = await realpath(await mkdtemp(join(tmpdir(), 'scribe-source-policy-')));
	t.after(() => rm(root, { recursive: true, force: true }));
	await mkdir(join(root, '.scribe-ai'), { mode: 0o700 });
	const workspace = { mode: 'vault' as const, path: root };
	const state = {
		taskId: 'task-source', status: 'done' as const, createdAt: 100, turn: 2, pendingCalls: [] as [],
		messages: [
			{ role: 'user' as const, content: '第一任务：我喜欢湖蓝色' },
			{ role: 'assistant' as const, content: '记下了' },
			{ role: 'user' as const, id: 'msg-2', content: '补充：记住我的偏好' },
			{ role: 'assistant' as const, id: 'msg-3', content: '好的，已记录偏好' },
		],
	};
	const makeSnapshot = (id: string, instruction: string): ConversationSnapshot => ({
		id,
		runs: [{ request: { conversationId: id, instruction, refs: [], workspace }, state: structuredClone(id === 'conv-source' ? state : {
			taskId: 'task-' + id, status: 'done' as const, createdAt: 200, turn: 1, pendingCalls: [],
			messages: [{ role: 'user' as const, content: instruction }, { role: 'assistant' as const, content: '另一会话确认。' }],
		}), model: { providerId: 'p', model: 'm' } }],
	});
	const history = new Map<string, ConversationSnapshot>([
		['conv-source', makeSnapshot('conv-source', '第一任务：我喜欢湖蓝色')],
		['conv-other', makeSnapshot('conv-other', '另一个有效来源会话')],
	]);
	const summary = (id: string) => history.has(id) ? { id, title: history.get(id)!.runs[0]!.request.instruction, archived: false } : undefined;
	const store = {
		getSummary: async (id: string) => summary(id),
		list: async (only?: string) => [...history.keys()].filter(id => !only || only === id).map(id => summary(id)!),
		load: async (id: string) => {
			const snapshot = history.get(id);
			if (!snapshot) throw new MissingConversationError('对话不存在。');
			return snapshot;
		},
	} as unknown as ConversationStore;
	const app = { vault: {
		adapter: { getBasePath: () => root }, configDir: 'fixture-vault-config',
		getMarkdownFiles: () => [], getFileByPath: () => null,
	}, metadataCache: { getFileCache: () => undefined } } as unknown as App;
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
	t.after(async () => { retrieval.dispose(); });
	await retrieval.initialize();
	const prefs = { ...retrieval.chats.config, enabled: true, model: { providerId: 'custom-one', model: 'test-embed-a' }, exclude: [] };
	await retrieval.configure('chats', { ...prefs, consent: sourceConsent('chats', prefs, retrieval.embeddings) });
	for (let i = 0; i < 500 && retrieval.chats.status.busy; i++) await delay(10);
	const rows = async (conversationId?: string) => {
		const result = [];
		for await (const group of retrieval.chats.memories({ conversationId }, new AbortController().signal)) result.push(...group.rows);
		return result;
	};
	const host = memoryDrive();
	const service = createLongTermMemoryService({
		vaultRoot: '/vault', drive: host.drive, journal: host.journal, enabled: () => true,
		conversationStore: store,
		authorizeSource: (ref, snapshot) => retrieval.authorizeMemorySource(ref, snapshot),
	});
	const memory = await service.storeFor('/vault');
	const buildRequest = async (run: ReturnType<LongTermMemoryService['createRun']>, instruction = '普通问题') => {
		const task = { id: 'task-current', status: 'running' as const, createdAt: 0, updatedAt: 0,
			request: { conversationId: 'conv-current', instruction, refs: [], workspace: { mode: 'vault' as const, path: '/vault' } } };
		const ctx = {
			cwd: '/vault', vaultRoot: '/vault', model: { providerId: 'p', model: 'm' }, task, observer: {},
			permissions: { canRead: () => false, canWrite: () => false, canCallTool: () => false, canSendOutbound: () => true },
			signal: new AbortController().signal, readFiles: new Map(), readDelivery: createReadDelivery(), memory: run,
		} as unknown as RunContext;
		const request = await createContextBuilder({ all: () => [], find: () => undefined }).build(ctx, [taskMessage(ctx.task.request)], 100_000);
		return request;
	};
	return { retrieval, store, memory, service, history, rows, buildRequest, root };
}

void test('长期记忆来源判定消费排除会话、排除消息、删除标记并可按账本稳定标识匹配无 ID 首条、编辑与任务级引用', async (t) => {
	const { retrieval, memory, rows, service, store, buildRequest } = await setup(t);
	const conversationRows = await rows('conv-source');
	const firstRow = conversationRows.find(row => row.role === 'user' && row.message === 0)!;
	const secondRow = conversationRows.find(row => row.role === 'user' && row.message === 2)!;
	assert.ok(firstRow && secondRow);
	const messageRef = await createConversationSourceRef(store, { conversationId: 'conv-source', taskId: 'task-source', kind: 'message' });
	const taskRef = await createConversationSourceRef(store, { conversationId: 'conv-source', taskId: 'task-source', kind: 'task' });
	const pref1 = await memory.save({ category: 'preference', title: '无ID首条来源偏好', summary: '来源一', sources: [messageRef] });
	const pref2 = await memory.save({ category: 'preference', title: '任务级来源偏好', summary: '来源任务', sources: [taskRef] });
	const run = service.createRun({ workspacePath: '/vault', conversationId: 'conv-current', taskId: 'task-policy' });

	// 无 ID 首条消息按历史账本稳定标识匹配。
	const request = await buildRequest(run);
	await request.beforeSend!('https://model.test/chat');
	await retrieval.manage(firstRow, 'exclude');
	assert.equal(await run.validate([memoryRef(pref1)]), false);
	assert.doesNotMatch(request.messages.map(promptText).join('\n'), /无ID首条来源偏好/u);
	assert.equal((await memory.get(pref1.id))?.status, 'active');
	assert.equal((await memory.get(pref1.id))?.evidence.every(item => item.active), true, '可撤销排除不能持久撤回来源');
	await retrieval.manage(firstRow, 'restore');
	assert.equal(await run.validate([memoryRef(pref1)]), true);
	await request.beforeSend!('https://model.test/chat');

	// 任务级引用同样受消息排除影响。
	await retrieval.manage(firstRow, 'exclude');
	assert.equal((await retrieval.authorizeMemorySource(taskRef, await store.load('conv-source'))).allowed, false);
	await retrieval.manage(firstRow, 'restore');
	assert.equal((await retrieval.authorizeMemorySource(taskRef, await store.load('conv-source'))).allowed, true);
	void pref2;

	// 整会话加入排除后必须拒绝，恢复排除后继续可用且不改写条目。
	const chatRequest = await buildRequest(run);
	await chatRequest.beforeSend!('https://model.test/chat');
	await retrieval.manage(firstRow, 'exclude-chat');
	assert.equal(await run.validate([memoryRef(pref1), memoryRef(pref2)]), false);
	const excludedEntry = await memory.get(pref1.id);
	assert.equal(excludedEntry?.status, 'active');
	assert.equal(excludedEntry?.evidence.every(item => item.active), true);
	await retrieval.manage(firstRow, 'restore-chat');
	assert.equal(await run.validate([memoryRef(pref1), memoryRef(pref2)]), true);
	await chatRequest.beforeSend!('https://model.test/chat');

	await memory.disable(pref2.id);
	// 消息内容被编辑后仍用当前历史账本的稳定标识匹配排除标记。
	const snapshot = await store.load('conv-source');
	snapshot.runs[0]!.state.messages[2]!.content = '补充：已经修改的偏好内容';
	const editedRef = await createConversationSourceRef(store, { conversationId: 'conv-source', taskId: 'task-source', kind: 'message', messageId: 'msg-2' });
	const prefEdited = await memory.save({ category: 'preference', title: '编辑后偏好', summary: '编辑来源', sources: [editedRef] });
	const editedRequest = await buildRequest(run);
	await editedRequest.beforeSend!('https://model.test/chat');
	await retrieval.manage(secondRow, 'exclude');
	assert.equal(await run.validate([memoryRef(prefEdited)]), false);
	assert.equal((await memory.get(prefEdited.id))?.status, 'active');
	await retrieval.manage(secondRow, 'restore');
	await editedRequest.beforeSend!('https://model.test/chat');

	// 永久删除消息标记只撤回对应来源，保留其他有效来源证据。
	const otherRef = await createConversationSourceRef(store, { conversationId: 'conv-other', kind: 'conversation' });
	const combined = await memory.save({
		category: 'decision', title: '双来源决定', summary: '保留其他有效证据', sources: [editedRef, otherRef],
	});
	const combinedRequest = await buildRequest(run);
	await combinedRequest.beforeSend!('https://model.test/chat');
	await retrieval.manage(secondRow, 'delete');
	assert.equal(await run.validate([memoryRef(combined)]), false);
	const afterDelete = await memory.get(combined.id);
	assert.equal(afterDelete?.status, 'active');
	const activeEvidence = afterDelete.evidence.filter(item => item.active);
	assert.equal(activeEvidence.length, 1);
	assert.equal(activeEvidence[0]?.source.conversationId, 'conv-other');
	const deletedEvidence = afterDelete.evidence.find(item => !item.active);
	assert.equal(deletedEvidence?.source.conversationId, 'conv-source');
	assert.ok(deletedEvidence?.withdrawnReason);
	const rebuilt = await buildRequest(run);
	await rebuilt.beforeSend!('https://model.test/chat');
	assert.doesNotMatch(rebuilt.messages.map(promptText).join('\n'), /双来源决定/u);
	assert.equal(await run.validate([memoryRef(afterDelete)]), true);
});

void test('显式跨区读取在对话删除或来源排除后过滤过期正文', async (t) => {
	const { retrieval, memory, service, history, store } = await setup(t);
	const sourceRef = await createConversationSourceRef(store, { conversationId: 'conv-source', taskId: 'task-source', kind: 'message' });
	const entry = await memory.save({
		category: 'decision', title: '跨区已删除来源决定', summary: '不应再被读取', sources: [sourceRef],
	});
	const read = () => service.readExplicit({ workspacePaths: ['/vault'], authorize: () => true });
	const initial = await read();
	assert.ok(initial.entries.some(item => item.id === entry.id));
	// 来源消息排除时显式读取立即过滤。
	const rows = [];
	for await (const group of retrieval.chats.memories({ conversationId: 'conv-source' }, new AbortController().signal)) rows.push(...group.rows);
	const firstRow = rows.find(row => row.role === 'user' && row.message === 0)!;
	await retrieval.manage(firstRow, 'exclude');
	assert.equal((await read()).entries.some(item => item.id === entry.id), false);
	await retrieval.manage(firstRow, 'restore');
	assert.ok((await read()).entries.some(item => item.id === entry.id));
	// 整段对话物理删除后不再暴露旧经验正文。
	history.delete('conv-source');
	const afterDelete = await read();
	assert.equal(afterDelete.entries.some(item => item.id === entry.id), false);
});

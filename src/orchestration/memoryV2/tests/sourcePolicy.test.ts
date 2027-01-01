import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import type { App } from 'obsidian';
import { MissingConversationError } from '../../../types';
import type { ConversationSnapshot, ConversationStore, ModelService } from '../../../types';
import type { LocalState } from '../../storage/localState';
import { normalizeSettings } from '../../settings/defaults';
import { EmbeddingService } from '../../semantic/backend';
import { createIndex } from '../../semantic/engine';
import { restorePreferences, sourceConsent, type Preferences } from '../../semantic/preferences';
import { Retrieval } from '../../semantic/service';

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
	return { retrieval, store, rows };
}

void test('记忆来源判定消费排除会话、排除消息、删除标记并可按账本稳定标识匹配无 ID 首条、编辑与任务级引用', async (t) => {
	const { retrieval, rows, store } = await setup(t);
	const conversationRows = await rows('conv-source');
	const firstRow = conversationRows.find(row => row.role === 'user' && row.message === 0)!;
	const secondRow = conversationRows.find(row => row.role === 'user' && row.message === 2)!;
	assert.ok(firstRow && secondRow);
	const snapshot = await store.load('conv-source');
	const authorize = (kind: 'message' | 'task' | 'conversation', messageId?: string) =>
		retrieval.authorizeMemorySource({ kind, conversationId: snapshot.id, taskId: 'task-source', messageId, sourceVersion: 'v' }, snapshot);

	assert.equal((await authorize('message')).allowed, true);
	await retrieval.manage(firstRow, 'exclude');
	assert.deepEqual(await authorize('message'), { allowed: false, permanent: false, reason: 'message-excluded' });
	assert.equal((await authorize('task')).allowed, false);
	assert.equal((await authorize('message', 'msg-2')).allowed, true);
	await retrieval.manage(firstRow, 'restore');
	assert.equal((await authorize('message')).allowed, true);
	assert.equal((await authorize('task')).allowed, true);

	await retrieval.manage(firstRow, 'exclude-chat');
	assert.deepEqual(await authorize('conversation'), { allowed: false, permanent: false, reason: 'conversation-excluded' });
	assert.equal((await authorize('task')).allowed, false);
	await retrieval.manage(firstRow, 'restore-chat');
	assert.equal((await authorize('conversation')).allowed, true);

	// 消息内容被编辑后仍用当前历史账本的稳定标识匹配排除标记。
	snapshot.runs[0]!.state.messages[2]!.content = '补充：已经修改的偏好内容';
	await retrieval.manage(secondRow, 'exclude');
	assert.equal((await authorize('message', 'msg-2')).allowed, false);
	assert.equal((await authorize('message')).allowed, true);
	await retrieval.manage(secondRow, 'restore');
	assert.equal((await authorize('message', 'msg-2')).allowed, true);
	await retrieval.manage(secondRow, 'delete');
	assert.deepEqual(await authorize('message', 'msg-2'), { allowed: false, permanent: true, reason: 'message-deleted' });
	assert.equal((await authorize('task')).permanent, true);
	assert.equal((await authorize('message')).allowed, true);
	const other = await store.load('conv-other');
	assert.equal((await retrieval.authorizeMemorySource({ kind: 'conversation', conversationId: other.id, sourceVersion: 'v' }, other)).allowed, true);
});

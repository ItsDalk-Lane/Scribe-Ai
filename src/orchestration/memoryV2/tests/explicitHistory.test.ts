import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import type { App } from 'obsidian';
import type { ConversationSnapshot, ConversationStore, ModelService } from '../../../types';
import type { LocalState } from '../../storage/localState';
import { normalizeSettings } from '../../settings/defaults';
import { EmbeddingService } from '../../semantic/backend';
import { createIndex } from '../../semantic/engine';
import { restorePreferences, sourceConsent, type Preferences } from '../../semantic/preferences';
import { Retrieval } from '../../semantic/service';
import { digest } from '../../semantic/sources';
import { searchChatHistoryExplicit } from '../../semantic/explicit';

async function explicitSetup(t: TestContext) {
	const root = await realpath(await mkdtemp(join(tmpdir(), 'scribe-explicit-history-')));
	t.after(() => rm(root, { recursive: true, force: true }));
	await mkdir(join(root, 'notes'), { recursive: true });
	await mkdir(join(root, '.scribe-ai'), { mode: 0o700 });
	const directoryWorkspace = '/工作区/乙';
	const unselectedWorkspace = '/工作区/丙';
	const history = new Map<string, ConversationSnapshot>([
		['vault-chat', {
			id: 'vault-chat',
			runs: [{ request: { conversationId: 'vault-chat', instruction: '我最喜欢的颜色是湖蓝色', refs: [], workspace: { mode: 'vault', path: root } },
				state: { taskId: 'vault-task', status: 'done', createdAt: 100, messages: [
					{ role: 'user', content: '我最喜欢的颜色是湖蓝色' },
					{ role: 'assistant', content: '记下了湖蓝色。' },
				], pendingCalls: [], turn: 1 }, model: { providerId: 'p', model: 'm' } }],
		}],
		['dir-chat', {
			id: 'dir-chat',
			runs: [{ request: { conversationId: 'dir-chat', instruction: '乙项目颜色偏好是湖蓝色', refs: [],
				workspace: { mode: 'directory', path: directoryWorkspace, device: 'device' } },
				state: { taskId: 'dir-task', status: 'done', createdAt: 200, messages: [
					{ role: 'user', content: '乙项目颜色偏好是湖蓝色' },
					{ role: 'assistant', content: '乙项目确认湖蓝色，并记录到项目手册。' },
				], pendingCalls: [], turn: 1 }, model: { providerId: 'p', model: 'm' } }],
		}],
		['other-chat', {
			id: 'other-chat',
			runs: [{ request: { conversationId: 'other-chat', instruction: '另一个工作区也提到湖蓝色', refs: [],
				workspace: { mode: 'directory', path: unselectedWorkspace, device: 'device' } },
				state: { taskId: 'other-task', status: 'done', createdAt: 300, messages: [
					{ role: 'user', content: '另一个工作区也提到湖蓝色' },
				], pendingCalls: [], turn: 1 }, model: { providerId: 'p', model: 'm' } }],
		}],
	]);
	const summary = (id: string): { id: string; title: string; archived: boolean } | undefined => history.has(id) ? { id, title: history.get(id)!.runs[0]!.request.instruction, archived: false } : undefined;
	const store = {
		getSummary: async (id: string) => summary(id),
		list: async (only?: string) => [...history.keys()].filter(id => !only || only === id).map(id => summary(id)!),
		load: async (id: string) => history.get(id)!,
	} as unknown as ConversationStore;
	const app = { vault: {
		adapter: { getBasePath: () => root },
		configDir: 'fixture-vault-config',
		getMarkdownFiles: () => [],
		getFileByPath: () => null,
	}, metadataCache: { getFileCache: () => undefined } } as unknown as App;
	const settings = normalizeSettings(null);
	settings.providerModels['custom-one'] = ['test-embed-a'];
	settings.modelOverrides['custom-one'] = { 'test-embed-a': { type: 'embedding' } };
	const models = {
		providers: () => [],
		modelType: () => 'embedding',
		modelConnection: (): { api: 'openai-completions'; source: 'configured'; baseUrl: string } => ({
			api: 'openai-completions', source: 'configured', baseUrl: 'https://one.example/v1',
		}),
		embed: async (request: { input: string[]; authorize?: (address: string) => void }) => {
			request.authorize?.('https://one.example/v1/embeddings');
			return request.input.map(() => new Float32Array([1, 0, 0]));
		},
	} as unknown as ModelService;
	let state: Preferences = restorePreferences(undefined);
	const local = {
		memoryScope: 'device',
		retrievalPreferences: () => state,
		saveRetrievalPreferences: async (prefs: Preferences) => { state = structuredClone(prefs); },
	} as unknown as LocalState;
	const create = () => new Retrieval(app, store, root, local,
		new EmbeddingService(root, () => ({ settings, models }), 'device'), settings, async () => {}, () => {
			const run = createIndex();
			return { run: async (op: Parameters<typeof run>[0]) => run(op), close() {} };
		});
	const retrieval = create();
	t.after(async () => { retrieval.dispose(); });
	await retrieval.initialize();
	const prefs = { ...retrieval.chats.config, enabled: true, model: { providerId: 'custom-one', model: 'test-embed-a' }, exclude: [] };
	await retrieval.configure('chats', { ...prefs, consent: sourceConsent('chats', prefs, retrieval.embeddings) });
	for (let i = 0; i < 500 && retrieval.chats.status.busy; i++) await delay(10);
	assert.equal(retrieval.chats.status.busy, false);
	return { root, directoryWorkspace, unselectedWorkspace, retrieval };
}

void test('显式跨工作区历史只读检索只返回用户明确选择的工作区，并带匹配定位和前后文', async (t) => {
	const { root, directoryWorkspace, unselectedWorkspace, retrieval } = await explicitSetup(t);
	const seen: string[] = [];
	const selected = await searchChatHistoryExplicit(retrieval, {
		workspacePaths: [directoryWorkspace],
		query: '湖蓝色',
		authorize: path => { seen.push(path); return path === directoryWorkspace; },
	});
	assert.deepEqual(seen, [directoryWorkspace]);
	assert.equal(selected.length, 1);
	const group = selected[0]!;
	assert.equal(group.workspacePath, directoryWorkspace);
	assert.equal(group.workspaceKey, digest(directoryWorkspace));
	assert.ok(group.matches.length > 0);
	assert.ok(group.matches.every(item => item.id === 'dir-chat'), '不能返回未选择或其他工作区的历史');
	const match = group.matches.find(item => item.text.includes('湖蓝色'))!;
	assert.equal(match.task, 'dir-task');
	assert.equal(match.role, 'user');
	assert.equal(match.message, 0);
	assert.equal(typeof match.time, 'number');
	assert.ok(match.key && match.hash);
	assert.ok(match.related?.some(part => part.role === 'assistant' && part.text.includes('乙项目确认湖蓝色')), '应附带同一轮前后文');
	// 通过 Retrieval 方法走同一接口。
	const vault = await retrieval.searchChatHistoryExplicit({ workspacePaths: [root], query: '湖蓝色', authorize: () => true });
	assert.equal(vault.length, 1);
	assert.equal(vault[0]!.workspaceKey, '');
	assert.ok(vault[0]!.matches.length > 0);
	assert.ok(vault[0]!.matches.every(item => item.id === 'vault-chat'));
	assert.ok(!vault[0]!.matches.some(item => item.id === 'other-chat'));
	// 未授权、空范围都拒绝，不能隐式扩大。
	await assert.rejects(searchChatHistoryExplicit(retrieval, {
		workspacePaths: [directoryWorkspace], query: '湖蓝色', authorize: () => false,
	}), /未授权/u);
	await assert.rejects(searchChatHistoryExplicit(retrieval, {
		workspacePaths: [], query: '湖蓝色', authorize: () => true,
	}), /工作区范围/u);
	await assert.rejects(searchChatHistoryExplicit(retrieval, {
		workspacePaths: [unselectedWorkspace], query: '湖蓝色', authorize: path => path === directoryWorkspace,
	}), /未授权/u);
});

void test('历史原话查询按工作区在读取正文前限域，默认仅库根且支持显式展开', async (t) => {
	const root = await realpath(await mkdtemp(join(tmpdir(), 'scribe-rework-history-')));
	await mkdir(join(root, '.scribe-ai'), { mode: 0o700 });
	t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }).catch(() => undefined));
	const workspaceA = { mode: 'vault' as const, path: root };
	const workspaceB = { mode: 'directory' as const, path: '/工作区/乙', device: 'device' };
	const snapshot = (id: string, instruction: string, workspace: typeof workspaceA | typeof workspaceB) => ({
		id,
		runs: [{ request: { conversationId: id, instruction, refs: [], workspace }, model: { providerId: 'p', model: 'm' },
			state: { taskId: 'task-' + id, status: 'done' as const, createdAt: 1, turn: 1, pendingCalls: [],
				messages: [{ role: 'user' as const, content: instruction }, { role: 'assistant' as const, content: '完成' }] } }],
	});
	const snapshots = new Map<string, ReturnType<typeof snapshot>>([
		['conv-root', snapshot('conv-root', '库根原话甲', workspaceA)],
		['conv-b', snapshot('conv-b', '乙区秘密原话', workspaceB)],
	]);
	const loaded: string[] = [];
	const summaries = [
		{ id: 'conv-root', title: '库根', archived: false },
		{ id: 'conv-b', title: '乙区', workspacePath: '/工作区/乙', archived: false },
	];
	const store = {
		list: async () => summaries,
		load: async (id: string) => { loaded.push(id); return structuredClone(snapshots.get(id)!); },
		getSummary: async (id: string) => summaries.find(row => row.id === id),
	} as never;
	const app = { vault: { adapter: { getBasePath: () => root }, configDir: '.cfg', getMarkdownFiles: () => [], getFileByPath: () => null },
		metadataCache: { getFileCache: () => undefined } } as unknown as App;
	const settings = normalizeSettings(null);
	const local = { memoryScope: 'device', retrievalPreferences: () => restorePreferences(undefined), saveRetrievalPreferences: async () => {} } as unknown as LocalState;
	const retrieval = new Retrieval(app, store, root, local, new EmbeddingService(root, () => ({ settings, models: {} as ModelService }), 'device'), settings, async () => {}, () => {
		const run = createIndex();
		return { run: async (op: Parameters<typeof run>[0]) => run(op), close() {} };
	});
	t.after(() => retrieval.dispose());
	await retrieval.initialize();
	const rows = async (filter: Parameters<Retrieval['chats']['memories']>[0]) => {
		const result = [];
		for await (const group of retrieval.chats.memories(filter, new AbortController().signal)) result.push(...group.rows);
		return result;
	};
	// 默认仅库根：不加载乙区会话，也看不到乙区正文。
	const defaultRows = await rows({});
	assert.ok(defaultRows.some(row => row.text.includes('库根原话甲')));
	assert.equal(defaultRows.some(row => row.text.includes('乙区秘密原话')), false);
	assert.deepEqual(loaded, ['conv-root'], '默认查询在读取正文前排除其他工作区');
	loaded.length = 0;
	const explicitOther = await rows({ workspacePaths: ['/工作区/乙'] });
	assert.equal(explicitOther.some(row => row.text.includes('乙区秘密原话')), true);
	assert.equal(explicitOther.some(row => row.text.includes('库根原话甲')), false);
	assert.deepEqual(loaded, ['conv-b'], '显式展开其他工作区时不得读取库根以外未选区域');
	assert.equal((await rows({ workspacePaths: [] })).length, 0);
});

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import type { App } from 'obsidian';
import type { ConversationSnapshot, ConversationStore, ModelService, QueuedModelDestination, RunContext } from '../../types';
import type { LocalState } from '../storage/localState';
import { createPermissionPolicy } from '../policies/permissions';
import { normalizeSettings } from '../settings/defaults';
import { EmbeddingService } from '../semantic/backend';
import { createIndex, type Corpus } from '../semantic/engine';
import { compatibleLegacySpace, grantsConsent, migratePreferences, restorePreferences, sourceConsent, type Preferences, type SourcePreferences } from '../semantic/preferences';
import { createRecall } from '../semantic/recall';
import { Retrieval } from '../semantic/service';
import { digest } from '../semantic/sources';
import { openCache, prepareCache, removeCachedSource, table } from '../semantic/storage';
import type { MemoryFilter, MemoryRow } from '../semantic/messageLedger';
import { providerEmbeddings, type EmbeddingInput } from '../../communication/embeddings';

const destination = { providerId: 'chat', model: 'text', baseUrl: 'https://chat.example/v1', fingerprint: 'test' } as QueuedModelDestination;
const a = { providerId: 'custom-one', model: 'test-embed-a' };
const b = { providerId: 'custom-two', model: 'test-embed-b' };

async function setup(t: TestContext, saved?: unknown) {
	const root = await realpath(await mkdtemp(join(tmpdir(), 'scribe-indices-')));
	await mkdir(join(root, '.scribe-ai'), { mode: 0o700 });
	const files = ['星河项目.md', '私密/排除.md', '空白.md'];
	await mkdir(join(root, '私密'));
	await Promise.all(files.map((path, i) => writeFile(join(root, path), ['星河项目的预算是 300 万元。', '拒绝发送的笔记', ''][i]!)));
	const app = { vault: {
		getMarkdownFiles: () => files.map(path => ({ path })),
		getFileByPath: (path: string) => files.includes(path) ? { path } : null,
		read: (file: { path: string }) => readFile(join(root, file.path), 'utf8'),
	}, metadataCache: { getFileCache: () => undefined } } as unknown as App;
	const history = new Map(['old', 'archived'].map((id, i) => [id, {
		id, runs: [{ request: { instruction: i ? '我喜欢海蓝色' : '星河项目的周报用表格' }, state: { taskId: 't-' + id,
			createdAt: 501 + i, messages: [{ role: 'user', content: '附加资料' }, { role: 'assistant', content: i ? '已记录' : '已改为每周汇报' }] } }],
	} as ConversationSnapshot]));
	const summary = (id: string) => history.has(id) ? { id, archived: id === 'archived', title: '资料 ' + id } : undefined;
	const store = {
		getSummary: async (id: string) => summary(id),
		list: async (only?: string) => [...history.keys()].filter(id => !only || only === id).map(summary),
		load: async (id: string) => history.get(id),
	} as unknown as ConversationStore;
	const settings = normalizeSettings(null);
	const calls: EmbeddingInput[] = [];
	const offline = new Set<string>();
	const base: Record<string, string> = { [a.providerId]: 'https://one.example/v1', [b.providerId]: 'https://two.example/v1' };
	for (const { providerId, model } of [a, b]) {
		settings.providerModels[providerId] = [model];
		settings.modelOverrides[providerId] = { [model]: { type: 'embedding' } };
	}
	const models = {
		providers: () => [],
		modelType: () => 'embedding',
		modelConnection: (id: string) => ({ api: 'openai-completions', source: 'configured', baseUrl: base[id] }),
		embed: async (request: EmbeddingInput) => {
			const { providerId, input } = request;
			request.authorize?.(base[providerId] + '/embeddings');
			calls.push(request);
			if (offline.has(providerId)) throw new Error('Offline');
			request.onUsage?.({ count: input.length, tokens: input.length * 2, duration: 1 });
			return input.map(() => new Float32Array(providerId === a.providerId ? [1, 0] : [1, 0, 0]));
		},
	} as unknown as ModelService;
	let state: Preferences = restorePreferences(saved);
	const local = { memoryScope: 'device', retrievalPreferences: () => state,
		saveRetrievalPreferences: async (prefs: Preferences) => { state = structuredClone(prefs); } } as unknown as LocalState;
	const create = () => {
		const modelsService = new EmbeddingService(root, () => ({ settings, models }), 'device');
		return new Retrieval(app, store, root, local, modelsService, settings, async () => {}, () => {
			const run = createIndex();
			return { run: async op => run(op), close() {} };
		});
	};
	const r = create();
	t.after(async () => { r.dispose(); await rm(root, { recursive: true, force: true, maxRetries: 3 }); });
	await r.initialize();
	const settle = async (index = r) => {
		for (let i = 0; i < 500 && (index.notes.status.busy || index.chats.status.busy); i++) await delay(10);
		assert.equal(index.notes.status.busy || index.chats.status.busy, false);
	};
	const enable = async (key: Corpus, model = key === 'notes' ? a : b) => {
		const prefs = { ...r[key].config, enabled: true, model, exclude: key === 'notes' ? ['私密'] : [] };
		await r.configure(key, { ...prefs, consent: sourceConsent(key, prefs, r.embeddings) });
	};
	const rows = async (filter: MemoryFilter = {}, index = r) => {
		const rows: MemoryRow[] = [];
		for await (const group of index.chats.memories(filter, new AbortController().signal)) rows.push(...group.rows);
		return rows;
	};
	const documents = () => calls.filter(c => !c.query).flatMap(c => c.input);
	return { root, r, enable, settle, rows, calls, documents, history, settings, base, offline, create, models };
}

void test('聊天不占用 Go 嵌入额度，笔记用量跨重启保留，超出额度时仍可用关键词', async t => {
	const { r, enable, settle, settings, models, create, base } = await setup(t);
	const go = { providerId: 'opencode-go', model: 'qwen3-embedding-8b' };
	base[go.providerId] = 'https://opencode.ai/inference/go/openai/v1';
	settings.providerModels[go.providerId] = [go.model];
	settings.modelOverrides[go.providerId] = { [go.model]: { type: 'embedding', embedding: { batchSize: 1 } } };
	settings.embeddingLimits = { monthlyTokens: 3000, requestsPerMinute: 600 };
	const sent: string[] = [];
	let gets = 0, paid = false;
	models.embed = async request => providerEmbeddings(request, models.modelConnection(go.providerId, go.model),
		{ read: async () => ({ type: 'api_key', key: 'test' }) }, async (url, init) => {
			if (init?.method === 'GET') {
				gets++;
				const ok = { status: 'ok', percent: 10 };
				const limited = { status: 'rate-limited', percent: 100 };
				return Response.json({ usage: { rolling: ok, weekly: sent.length && !paid ? limited : ok, monthly: ok } });
			}
			const data = await new Request(url, init).json() as { input: string[] };
			assert.equal(data.input.length, 1);
			sent.push(...data.input);
			return Response.json({ data: [{ index: 0, embedding: [1, 2, 3] }], usage: { prompt_tokens: 6 } });
		}, { batchSize: 1 });
	await Promise.all([enable('notes', go), enable('chats', go)]);
	await settle();
	assert.equal(r.notes.status.vectors, 1);
	assert.equal(r.chats.status.vectors, 0);
	assert.equal(sent.length, 1);
	assert.equal((await r.chats.search('星河项目')).hybrid, false);
	assert.equal(gets, 1);
	assert.equal((await r.notes.search('星河项目')).issue, 'quota');
	assert.equal(gets, 2);
	r.dispose();
	const reopened = create();
	t.after(() => reopened.dispose());
	await reopened.initialize();
	await settle(reopened);
	assert.equal(gets, 2);
	assert.equal(reopened.chats.budget, undefined);
	assert.equal(reopened.notes.budget?.tokens, 6);
	paid = true;
	await reopened.retryIndex('notes');
	await settle(reopened);
	assert.equal(reopened.notes.status.vectors, 1);
	assert.equal(reopened.chats.status.vectors, 0);
	assert.equal(sent.length, 1);
	settings.embeddingLimits.monthlyTokens = 6;
	assert.equal((await reopened.notes.search('星河项目')).issue, 'budget');
	assert.equal(sent.length, 1);
	settings.embeddingLimits.monthlyTokens = 1000;
	reopened.limitsChanged();
	assert.ok((await reopened.notes.search('星河项目')).hybrid);
	assert.equal(sent.length, 2);
});

void test('旧配置的聊天嵌入模型离线不影响关键词查询，切换或清空笔记模型不会触发聊天向量化', async t => {
	const { r, enable, settle, calls, documents, offline } = await setup(t);
	offline.add(b.providerId);
	await Promise.all([enable('notes'), enable('chats')]);
	await settle();
	assert.equal(r.notes.status.sources, 2);
	assert.equal(r.notes.status.completedNotes, 2);
	assert.equal(r.notes.status.vectors, 1);
	assert.equal(r.notes.status.dimensions, 2);
	assert.equal(r.chats.status.messages, 4);
	assert.equal(r.chats.status.issue, undefined);
	assert.equal(r.chats.status.vectors, 0);
	assert.doesNotMatch(documents().join(''), /拒绝发送|附加资料/u);
	const lexical = await r.chats.search('星河项目');
	assert.ok(lexical.items.length);
	assert.equal(lexical.hybrid, false);
	assert.equal((await r.notes.search('星河项目')).hybrid, true);
	offline.clear();
	r.chats.retryPending();
	await settle();
	assert.equal(r.chats.status.completed, 4);
	assert.equal(r.chats.status.dimensions, undefined);
	assert.ok(calls.every(request => request.providerId !== b.providerId));
	assert.equal((await r.chats.search('我喜欢海蓝色')).items.some(i => i.id === 'archived'), false);
	await r.configure('chats', { archived: true });
	assert.equal((await r.chats.search('我喜欢海蓝色')).items.some(i => i.id === 'archived'), true);
	calls.length = 0;
	await enable('notes', b);
	await settle();
	assert.equal(r.notes.status.dimensions, 3);
	assert.equal(documents().length, 1);
	await r.configure('notes', {}, 'clear');
	assert.equal(r.notes.config.enabled, false);
	assert.equal(r.notes.status.vectors, 0);
	assert.equal(r.chats.status.vectors, 0);
});

void test('单条排除、恢复和删除仅处理其独有片段，身份跨重启保留，重建不会让已删记忆复活', async t => {
	const { r, root, create, enable, settle, calls, documents, history, rows } = await setup(t);
	await enable('chats');
	await settle();
	calls.length = 0;
	const [row] = await rows({ role: 'user', query: '周报', status: 'ready' });
	assert.ok(row);
	assert.equal(calls.length, 0);
	const db = await openCache(root, 'device');
	const cache = () => readFile(join(db, 'chats', digest('old') + '.json'), 'utf8');
	await assert.rejects(cache(), { code: 'ENOENT' });
	await r.manage(row, 'exclude');
	await settle();
	assert.equal((await rows({ status: 'excluded' })).length, 1);
	assert.equal(r.chats.status.vectors, 0);
	await assert.rejects(cache(), { code: 'ENOENT' });
	assert.equal(documents().length, 0);
	await r.manage(row, 'restore');
	await settle();
	assert.deepEqual(documents(), []);
	await r.manage(row, 'delete');
	await settle();
	assert.deepEqual(documents(), []);
	assert.equal((await rows()).length, 3);
	assert.equal(history.get('old')!.runs[0]!.request.instruction, row.text);
	r.dispose();
	const reopened = create();
	t.after(() => reopened.dispose());
	await reopened.initialize();
	await settle(reopened);
	assert.equal((await rows({}, reopened)).length, 3);
	assert.deepEqual(documents(), []);
	await reopened.configure('chats', {}, 'rebuild');
	await settle(reopened);
	assert.equal(reopened.chats.status.vectors, 0);
	assert.deepEqual(documents(), []);
	assert.equal((await rows({}, reopened)).length, 3);
});

void test('接收方变化后尚未确认时，恢复记忆不能代替“确认授权”，也不会向新地址发送任何文字', async t => {
	const { r, enable, settle, rows, base, calls, documents } = await setup(t);
	await enable('chats');
	await settle();
	const [row] = await rows({ role: 'user', query: '周报', status: 'ready' });
	assert.ok(row);
	await r.manage(row, 'exclude');
	await settle();
	base[b.providerId] = 'https://changed.example/v1';
	r.modelsChanged();
	await settle();
	assert.equal(r.chats.authorized, false);
	calls.length = 0;
	await assert.rejects(r.manage(row, 'restore'), /authorization/u);
	assert.equal(r.chats.authorized, false);
	assert.equal((await rows({ status: 'excluded' })).length, 1);
	assert.equal(calls.length, 0);
	await enable('chats');
	await settle();
	assert.equal(r.chats.authorized, true);
	await r.manage(row, 'restore');
	await settle();
	assert.equal(documents().length, 0);
});

void test('升级后仅清理本设备的历史向量，保留消息身份及排除记录，旧授权无法重新开启检索', async t => {
	const { r, root, create, enable, settle, calls, rows, history } = await setup(t);
	await enable('chats');
	await settle();
	const [first, second] = await rows();
	assert.ok(first && second);
	await r.manage(first, 'exclude');
	await r.manage(second, 'delete');
	const old = r.capture(destination);
	r.dispose();
	const db = await openCache(root, 'device');
	const other = await openCache(root, 'other-device');
	const vector = [{ hash: 'old', vector: new Float32Array([1, 0]) }];
	for (const cache of [table(db, 'chats'), table(db, 'notes'), table(other, 'chats')]) {
		await cache.write('old', 'old', vector, () => true);
	}
	const pending = await prepareCache(db, 'chats', 'new', true, new Set(['old']), () => true);
	await pending.table.write('old', 'new', vector, () => true);
	await writeFile(join(db, 'chats', 'unrelated.txt'), 'keep');
	const current = create();
	t.after(() => current.dispose());
	current.retireNotes();
	current.retireChats();
	await current.initialize();
	assert.ok(current.historyPolicy());
	assert.equal(current.canRead('chats', old), false);
	assert.equal(current.chats.config.consent, '');
	assert.equal(current.chats.status.sources, 0);
	assert.deepEqual(current.references(b.providerId), []);
	await assert.rejects(current.configure('chats', { enabled: true }));
	await assert.rejects(readFile(join(db, 'chats', digest('old') + '.json')), { code: 'ENOENT' });
	assert.deepEqual(await pending.table.read('old', 'new'), []);
	assert.equal(await readFile(join(db, 'chats', 'unrelated.txt'), 'utf8'), 'keep');
	assert.deepEqual(await table(other, 'chats').read('old', 'old'), vector);
	assert.deepEqual(await table(db, 'notes').read('old', 'old'), vector);
	assert.equal((await rows({ status: 'excluded' }, current))[0]?.id, first.id);
	assert.ok(!(await rows({}, current)).some(row => row.id === second.id));
	assert.ok(history.has(first.conversationId));
	const policy = current.historyPolicy();
	await current.manage(first, 'restore');
	await current.manage(first, 'exclude');
	assert.notEqual(current.historyPolicy(), policy, '来回切换不能使排队任务的旧授权复活');
	await current.manage(first, 'restore');
	assert.equal((await rows({ status: 'excluded' }, current)).length, 0);
	assert.equal(calls.length, 0);
});

void test('只有启用、换模型或点击“确认授权”才算同意接收方，扩大范围仅在接收方已确认时顺延', () => {
	const widen: Partial<SourcePreferences> = { exclude: [] };
	assert.equal(grantsConsent({ enabled: true }, false, false, false), true);
	assert.equal(grantsConsent({ model: a }, false, false, false), true);
	assert.equal(grantsConsent({}, false, true, false), true);
	assert.equal(grantsConsent(widen, true, false, true), true);
	assert.equal(grantsConsent(widen, true, false, false), false);
	assert.equal(grantsConsent({ exclude: ['私密'] }, false, false, true), false);
	assert.equal(grantsConsent({ enabled: false }, false, false, true), false);
});

void test('已启用的来源无需逐个授权，旧的手动关闭记录作废，笔记自动检索每轮至多一次，聊天原话只在主动查询时展开', async t => {
	// 升级前留在对话里的手动关闭记录、默认读取开关和聊天授权名单都不能再让服务“开着却不读”。
	// 但聊天原话只按需查询，旧设置也绝不会恢复每轮自动注入。
	const { r, enable, settle, calls } = await setup(t, { version: 2, notes: { readDefault: false, recipients: [] },
		chats: { readDefault: false, recipients: [] }, conversations: { current: { notes: 'off', chats: 'off' } } });
	await enable('notes');
	await enable('chats');
	await settle();
	const id = 'current';
	const request = { instruction: '星河项目', conversationId: id };
	const ctx = { signal: new AbortController().signal, task: { request },
		permissions: { canSendOutbound: () => true, canRead: () => true } } as unknown as RunContext;
	for (const notes of [true, false]) {
		if (!notes) await r.configure('notes', { enabled: false });
		for (const chats of [true, false]) {
			if (chats) await enable('chats');
			else await r.configure('chats', { enabled: false });
			await settle();
			ctx.task.request.reading = r.capture(destination);
			const recall = createRecall(r, ctx, destination);
			calls.length = 0;
			const projection = await recall.project([], 50000, true);
			const retried = await recall.project([], 50000, true);
			assert.equal(projection.context, retried.context);
			assert.equal(Boolean(projection.context?.includes('预算是')), notes);
			assert.equal(Boolean(projection.context?.includes('周报用表格')), false);
			assert.equal(Boolean(projection.memoryWrite), chats);
			assert.equal(projection.trace.length, Number(notes));
			assert.equal(calls.filter(c => c.query).length, Number(notes));
			assert.equal(recall.enabled('chats'), chats);
			if (chats) {
				const token = await recall.lookup('周报', 'chats');
				assert.doesNotMatch(token, /周报用表格/u);
				const expanded = await recall.project([{ role: 'tool', content: token, toolName: 'SearchLocal' }], 50000, false);
				assert.match(expanded.messages[0]!.content, /周报用表格/u);
			} else await assert.rejects(recall.lookup('周报', 'chats'));
			if (!notes) await assert.rejects(recall.lookup('预算', 'notes'));
		}
	}
});

void test('排队上限、撤权、接收方变更、工作区及原文版本都能阻止旧片段被发送', async t => {
	const { r, enable, settle, history, base, calls } = await setup(t);
	await enable('chats');
	await settle();
	const id = 'current';
	const snapshot = r.capture(destination);
	const ctx = { signal: new AbortController().signal, task: { request: {
		instruction: '星河项目', conversationId: id, reading: snapshot } },
		permissions: { canSendOutbound: () => true, canRead: () => true } } as unknown as RunContext;
	const recall = createRecall(r, ctx, destination);
	assert.equal((await recall.project([], 50000, true)).context, undefined);
	const token = await recall.lookup('星河项目', 'chats');
	const projection = await recall.project([{ role: 'tool', content: token, toolName: 'SearchLocal' }], 50000, false);
	assert.equal(await projection.valid(), true);
	assert.match(projection.messages[0]!.content, /周报/u);
	assert.doesNotMatch(projection.messages[0]!.content, /预算是/u);
	assert.equal(createRecall(r, { ...ctx, subagentId: 'worker' }, destination).enabled(), false);
	assert.equal(createRecall(r, ctx, { ...destination, model: 'other' }).enabled(), false);
	assert.equal(createRecall(r, { ...ctx, task: { ...ctx.task, request: { ...ctx.task.request, reading: r.capture(destination, 'another-workspace') } } },
		destination).enabled(), false);
	history.get('old')!.runs[0]!.request.instruction = '更正后的内容';
	assert.equal(await projection.valid(), false);
	await r.configure('chats', { enabled: false });
	assert.equal(recall.enabled(), false);
	await enable('chats');
	await settle();
	assert.equal(recall.enabled(), false);
	// 只拦住已经开始的这一轮；服务重新启用后，新一轮可以继续读取。
	assert.equal(r.canRead('chats', snapshot), true);
	calls.length = 0;
	base[b.providerId] = 'https://changed.example/v1';
	r.modelsChanged();
	await settle();
	assert.equal(r.chats.status.issue, undefined);
	assert.equal(r.canRead('chats', snapshot), false);
	assert.equal((await r.chats.search('更正')).hybrid, false);
	assert.equal(calls.length, 0);
	// 暂停期间聊天仍能读到关键词命中，但不会有文字发给尚未确认的接收方。
	ctx.task.request.reading = r.capture(destination);
	await createRecall(r, ctx, destination).project([], 50000, true);
	assert.equal(calls.length, 0);
});

void test('不可用模型不会默认切换，参数调整只会使相关向量空间失效', async t => {
	const { r, enable, settle, settings, calls, documents } = await setup(t);
	await enable('notes');
	await enable('chats');
	await settle();
	calls.length = 0;
	const before = r.notes.target!.space;
	const override = settings.modelOverrides[a.providerId]![a.model]!;
	override.embedding = { timeoutSeconds: 15, batchSize: 2 };
	r.modelsChanged();
	assert.equal(r.notes.target?.space, before);
	await r.notes.start();
	await settle();
	assert.equal(documents().length, 0);
	settings.disabledProviderIds.push(a.providerId);
	r.modelsChanged();
	await settle();
	assert.equal(r.notes.status.issue, 'missing');
	assert.equal((await r.notes.search('星河项目')).hybrid, false);
	assert.equal(r.chats.status.vectors, 0);
	assert.equal(documents().length, 0);
});

void test('普通对话可独立授权检索，但文件读取、工作区、行范围与特殊目录不放宽', async t => {
	const { root, r, enable, settle } = await setup(t);
	await enable('notes');
	await settle();
	const policy = (partial: boolean) => createPermissionPolicy(root, '自定义配置', partial
		? [{ kind: 'file', path: '星河项目.md', lines: [1, 1] }] : [], () => true, undefined, false, undefined, undefined, true);
	const permissions = await policy(false);
	assert.equal(permissions.canRead(join(root, '星河项目.md')), false);
	assert.equal(permissions.canRetrieveNote?.(join(root, '星河项目.md')), true);
	assert.equal(permissions.canRetrieveNote?.(join(root, '.scribe-ai/private.md')), false);
	assert.equal(permissions.canRetrieveNote?.(join(root, '自定义配置/setting.md')), false);
	assert.equal(permissions.canRetrieveNote?.(join(root, '../外部.md')), false);
	assert.equal(permissions.canWrite(join(root, '星河项目.md')), false);
	const result = await r.notes.search('星河项目', { permissions });
	assert.equal(result.hybrid, true);
	assert.equal(result.items[0]?.id, '星河项目.md');
	assert.deepEqual((await r.notes.search('星河项目', { permissions: await policy(true) })).items, []);
});

void test('轨迹只重新读取仍在范围内的同版原文，消息排除会同步遮住派生标题', async t => {
	const { r, enable, settle, rows } = await setup(t);
	await Promise.all([enable('notes'), enable('chats')]);
	await settle();
	const [note] = (await r.notes.search('星河项目')).items;
	const [chat] = (await r.chats.search('周报', { role: 'user' })).items;
	assert.ok(chat && note);
	const noteLocator = { ...note, id: digest(note.id), selected: true };
	const chatLocator = { ...chat, selected: true };
	assert.ok(await r.notes.materialize(noteLocator, {}));
	assert.equal(await r.notes.materialize(noteLocator, { workspace: digest('/another-workspace') }), undefined);
	assert.equal(await r.notes.materialize(noteLocator, { allowed: () => false }), undefined);
	assert.equal(await r.notes.materialize(noteLocator, { permissions: { canRead: () => false, canWrite: () => false, canCallTool: () => false, canSendOutbound: () => false } }), undefined);
	assert.ok(await r.chats.materialize(chatLocator, { workspace: '' }));
	assert.equal(await r.chats.materialize({ ...chatLocator, version: 'newer' }, {}), undefined);
	const [row] = await rows({ role: 'user', query: '周报' });
	assert.ok(row);
	await r.manage(row, 'exclude');
	await settle();
	assert.equal(await r.chats.materialize(chatLocator, {}), undefined);
	assert.equal((await r.chats.search('汇报')).items[0]?.title, '');
	await r.manage(row, 'delete');
	await settle();
	assert.equal((await rows({ conversationId: 'old' }))[0]?.title, '');
});

void test('旧索引迁移保留同一无密钥本机连接和资料范围，模型配置写入失败后可安全重试', async t => {
	const { settings, r, root, base } = await setup(t);
	const model = 'text-embedding-bge-small-zh-v1.5';
	const url = 'http://127.0.0.1:1234/v1';
	base.local = url;
	settings.customProviders.local = { protocol: 'openai-completions', baseUrl: url, label: '我的服务' };
	settings.providerModels.local = ['qwen'];
	const previous = { notes: true, chats: true, model, port: 1234, automatic: true, exclude: ['私人'], forgotten: ['gone'] };
	let saved: unknown = previous;
	let writes = 0;
	const local = { memoryScope: 'legacy', retrievalPreferences: () => saved,
		saveRetrievalPreferences: async (prefs: Preferences) => { saved = structuredClone(prefs); } } as unknown as LocalState;
	const migrate = () => migratePreferences(root, local, settings, r.embeddings, async () => {
		if (!writes++) throw new Error('disk full');
	});
	await assert.rejects(migrate(), /disk full/u);
	assert.equal(saved, previous);
	const state = await migrate();
	assert.equal(writes, 2);
	assert.deepEqual(settings.providerModels.local, ['qwen', model]);
	assert.deepEqual(state.notes.model, { providerId: 'local', model });
	assert.deepEqual(state.notes.exclude, ['私人']);
	assert.deepEqual(state.chats.exclude, ['gone']);
	assert.equal(state.notes.enabled && state.chats.enabled, true);
	assert.ok(state.notes.consent && state.chats.consent && state.notes.consent !== state.chats.consent);
	assert.equal(compatibleLegacySpace(state.chats.model, r.embeddings), JSON.stringify([1234, model, 'v1']));
	assert.deepEqual(await migrate(), state);
	assert.equal(writes, 2);
	const folder = await openCache(root, 'legacy');
	const checkpoint = JSON.parse(await readFile(join(folder, 'before-v2.json'), 'utf8')) as { preferences: unknown };
	assert.deepEqual(checkpoint.preferences, previous);
});

void test('迁移中断不会把新建的本地连接当成用户已授权连接，也不沿用旧云模型的资料授权', async t => {
	const { root, settings, r, base } = await setup(t);
	let raw: unknown = { backend: 'lmstudio', port: 9988, model: 'local-embed', chats: true };
	let attempts = 0;
	const local = { memoryScope: 'interrupted', retrievalPreferences: () => raw,
		saveRetrievalPreferences: async () => { if (!attempts++) throw new Error('interrupted'); } } as unknown as LocalState;
	const migrate = () => migratePreferences(root, local, settings, r.embeddings, async () => {
		for (const [id, p] of Object.entries(settings.customProviders)) base[id] = p.baseUrl;
	});
	await assert.rejects(migrate(), /interrupted/u);
	const retry = await migrate();
	assert.ok(r.embeddings.target(retry.chats.model)?.local);
	assert.equal(retry.chats.consent, '');
	assert.equal(Object.keys(settings.customProviders).length, 1);
	raw = { backend: 'provider', providerId: a.providerId, providerModel: a.model, chats: true, notes: true };
	const remote = await migrate();
	assert.deepEqual(remote.chats.model, a);
	assert.equal(remote.notes.consent + remote.chats.consent, '');
});

void test('切换模型后恢复未完成的索引，排除跨版本生效，只有完成发布才淘汰旧向量', async t => {
	const { root } = await setup(t);
	const db = await openCache(root, 'switch');
	const scope = new Set(['a', 'b']);
	const prepare = (space: string) => prepareCache(db, 'chats', space, false, scope, () => true);
	const active = await prepare('small');
	const small = [{ hash: 'keep', vector: new Float32Array([1, 0]) }, { hash: 'omit', vector: new Float32Array([0, 1]) }];
	const large = [{ hash: 'keep', vector: new Float32Array([0, 1, 0]) }, { hash: 'omit', vector: new Float32Array([1, 0, 0]) }];
	for (const key of scope) await active.table.write(key, 'small', small, () => true);
	const pending = await prepare('large');
	for (const key of scope) await pending.table.write(key, 'large', large, () => true);
	await removeCachedSource(db, 'chats', 'a', new Set(['keep']));
	await removeCachedSource(db, 'chats', 'b');
	const resumed = await prepare('large');
	for (const [cache, model] of [[table(db, 'chats'), 'small'], [resumed.table, 'large']] as const) {
		assert.deepEqual((await cache.read('a', model)).map(row => row.hash), ['keep']);
		assert.deepEqual(await cache.read('b', model), []);
	}
	await resumed.publish();
	assert.deepEqual(await active.table.read('a', 'small'), []);
	assert.deepEqual(await (await prepare('large')).table.read('a', 'large'), [large[0]]);
});

import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { App } from 'obsidian';
import type { ModelService } from '../../../types';
import type { Message, RunContext } from '../../../types';
import { normalizeSettings } from '../../settings/defaults';
import { createTask } from '../../taskManager';
import { createReadDelivery } from '../../../runtime/readDelivery';
import { createContextBuilder, taskMessage } from '../../context/contextBuilder';
import { promptText } from '../../context/promptXml';
import { createConversationStore } from '../../storage/conversationStore';
import { EmbeddingService } from '../../semantic/backend';
import { createIndex } from '../../semantic/engine';
import { restorePreferences } from '../../semantic/preferences';
import { Retrieval } from '../../semantic/service';
import type { LocalState } from '../../storage/localState';
import { createConversationSourceRef } from '../sources';
import { openMemoryStore } from '../store';
import type { MemoryEntry } from '../types';
import { buildResidentMemory, estimateMemoryTokens } from '../render';
import { createLongTermMemoryService } from '../runtime';
import { normalizeMemoryRecallSettings, normalizeMemoryRetrospectiveSettings, normalizeMemorySettings, planMemoryRootChange } from '../settings';
import { createMemoryRetrospectiveService, type RetrospectiveModels } from '../retrospective';
import { createMemoryRetrospectiveStateStore } from '../retrospectiveState';
import { emptyModelResponse } from '../../../runtime/tests/agentFixture';
import { memoryDrive } from './helpers';
import { setupRegression, appendVerifiedTask, BASE_EXPERIENCE, factTextFor, pendingSuggestions } from './consolidationFixture';
import { createMemoryConsolidationService } from '../consolidation';
import { createMemoryJournalStore } from '../journal';

async function makeConversations(t: TestContext) {
	const directory = await realpath(await mkdtemp(join(tmpdir(), 'scribe-rework-conv-')));
	t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }).catch(() => undefined));
	return { directory, store: createConversationStore(join(directory, 'transcripts')) };
}

async function appendVerified(conversations: ReturnType<typeof createConversationStore>, conversationId: string, taskId: string, instruction: string) {
	await conversations.append(conversationId, [
		{
			type: 'start',
			task: { id: taskId, status: 'pending', createdAt: 1, updatedAt: 1,
				request: { conversationId, instruction, refs: [], memoryGrant: { allowed: true, recipient: 'test' } } },
			model: { providerId: 'p', model: 'm' },
		},
		{ type: 'messages', taskId, messages: [
			{ role: 'user', content: instruction },
			{ role: 'assistant', content: '', toolCalls: [{ id: 'call-test', name: 'Bash', input: { command: 'npm test' } }] },
			{ role: 'tool', toolCallId: 'call-test', toolName: 'Bash', content: '9 tests passed', isError: false, shellStatus: 'success' },
			{ role: 'assistant', content: '已完成。' },
		] },
		{ type: 'finish', taskId, status: 'done', turn: 1, finishedAt: 20 },
	]);
}

void test('常驻记忆置顶优先、严格总预算硬上限、经验不能置顶且撤销恢复原版本', async (t) => {
	const host = memoryDrive();
	const store = await openMemoryStore({ drive: host.drive, journal: host.journal, workspacePath: '/工作区/甲' });
	const entries: MemoryEntry[] = [];
	for (let i = 0; i < 150; i++) {
		const preference = i % 2 === 0;
		entries.push(await store.save({
			id: `entry-${String(i).padStart(13, '0')}-x`, category: preference ? 'preference' : 'decision',
			title: preference ? `偏好${i}` : `决定${i}`, summary: `这是中文摘要内容${i}，包含足够多的中文文字来测试常驻预算硬上限。`,
			pinned: i === 149,
		}));
	}
	const resident = buildResidentMemory(entries, { budgetTokens: 500 });
	assert.ok(resident.text);
	assert.ok(estimateMemoryTokens(resident.text) <= 500, `常驻完整输出（含前缀、标题、分隔符与概览）不得超过 500，实际 ${estimateMemoryTokens(resident.text)}`);
	assert.ok(resident.text.includes('Long-term memory (stable reference'), '总预算必须计入固定前缀');
	assert.equal(resident.refs.some(ref => ref.id === entries[149]!.id), true, '较旧但置顶的决定必须优先进入请求');
	const projectSection = resident.text.split('Project decisions\n')[1]?.split('\n\n')[0] ?? '';
	assert.match(projectSection.split('\n')[0] ?? '', /entry-0000000000149-x/, '同一分区内置顶条目必须排在最前');
	// 不能把经验设为常驻，也不能绕过版本与撤销。
	await assert.rejects(store.save({ category: 'experience', title: '经验', summary: 'x', pinned: true }), /经验不能设为常驻/u);
	const experience = await store.save({ category: 'experience', title: '经验', summary: 'x' });
	await assert.rejects(store.update(experience.id, { pinned: true }, { expectedVersion: experience.version }), /经验不能设为常驻/u);
	assert.equal((await store.get(entries[149]!.id))?.pinned, true);
	assert.ok(host.files.get(entries[149]!.path)?.includes('pinned: true'), '置顶字段写入同一 Markdown 原文');
	const unpinned = await store.update(entries[149]!.id, { pinned: false }, { expectedVersion: entries[149]!.version });
	assert.equal(unpinned.pinned, undefined);
	assert.equal(unpinned.version, 2);
	const preview = await store.lastUndo();
	assert.ok(preview);
	await store.undo({ operationId: preview.operationId, versions: preview.versions });
	assert.equal((await store.get(entries[149]!.id))?.pinned, true, '取消置顶可用单次撤销恢复');
	const parsed = await store.save({ category: 'preference', title: '另一偏好', summary: 'x', pinned: true });
	assert.ok(host.files.get(parsed.path)?.includes('pinned: true'));
});

void test('整轮所有临时 memories 伪消息共用经验总预算并与实际可用上下文取较小值', async (t) => {
	const host = memoryDrive();
	const conversations = await makeConversations(t);
	const settings = normalizeMemorySettings({
		enabled: true, recall: { budgetTokens: 1_600, experienceBudgetTokens: 300, limit: 3 },
	});
	const service = createLongTermMemoryService({
		vaultRoot: '/vault', drive: host.drive, journal: host.journal, enabled: () => true,
		conversationStore: conversations.store,
		recallSettings: () => normalizeMemoryRecallSettings(settings.recall),
	});
	await appendVerified(conversations.store, 'conv-a', 'task-a', '数据库迁移失败时先备份');
	await appendVerified(conversations.store, 'conv-b', 'task-b', '数据库迁移失败时回滚检查');
	const store = await service.storeFor('/vault');
	for (const [title, summary] of [['数据库迁移失败处理', '先备份再回滚'], ['数据库迁移失败复核', '核对迁移结果']] as const) {
		const source = await createConversationSourceRef(conversations.store, {
			conversationId: title.includes('复核') ? 'conv-b' : 'conv-a', taskId: title.includes('复核') ? 'task-b' : 'task-a', kind: 'task',
		});
		await store.save({
			category: 'experience', title, summary,
			experience: { success: '先备份数据库', steps: ['备份', '迁移'] }, result: '迁移成功', verification: '已核对',
			sources: [source],
		});
	}
	const run = service.createRun({ workspacePath: '/vault', conversationId: 'conv-current', taskId: 'task-budget' });
	assert.equal(run.experienceBudgetTokens(), 300);
	run.resident = async () => ({ refs: [], trace: [] });
	const task = createTask({ conversationId: 'conv-current', instruction: '数据库迁移失败怎么办', refs: [] });
	task.request.workspace = { mode: 'vault', path: '/vault' };
	const ctx = {
		cwd: '/vault', vaultRoot: '/vault', model: { providerId: 'p', model: 'm' }, task, observer: {},
		permissions: { canRead: () => false, canWrite: () => false, canCallTool: () => false, canSendOutbound: () => true },
		signal: new AbortController().signal, readFiles: new Map(), readDelivery: createReadDelivery(), memory: run,
	} as unknown as RunContext;
	const user = taskMessage(task.request);
	const steerText = '数据库迁移失败怎么排查';
	const steer: Message = { role: 'user', id: 'steer:1', content: steerText, taskPrompt: { instruction: steerText.length, references: 0, quotes: 0 } };
	const request = await createContextBuilder({ all: () => [], find: () => undefined }).build(ctx, [user, steer], 100_000);
	const synthetic = request.messages.filter(message => message.role === 'user'
		&& message.promptSections?.some(section => section.nested?.some(child => child.tag === 'memories')));
	assert.ok(synthetic.length >= 1);
	const bytes = synthetic.reduce((sum, message) => sum + 32 + Buffer.byteLength(JSON.stringify({ role: 'user', content: promptText(message) })), 0);
	assert.ok(bytes <= 600, `两个提醒合计不得超过 300 Token（600 字节估算），实际 ${bytes}`);
	await request.onDispatch?.('https://example.org/v1', 0);
	const recallFeedback = service.recallFeedback?.('conv-current') ?? [];
	assert.ok(recallFeedback.length > 0 && recallFeedback.every(group => group.entries.every(entry => typeof entry.id === 'string' && Number.isInteger(entry.version))), '请求实际派发后只记录采用的编号与版本');
	await service.pruneVectors();
	run.dispose();
	service.dispose();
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

void test('撤销必须绑定具体操作编号与完成版本，后续手工版本不会被旧操作误撤', async () => {
	const host = memoryDrive();
	const store = await openMemoryStore({ drive: host.drive, journal: host.journal, workspacePath: '/工作区/甲' });
	const saved = await store.save({ category: 'preference', title: '偏好', summary: 'v1' });
	assert.ok(saved.operationId);
	const savedOp = saved.operationId;
	await assert.rejects((store.undo as unknown as () => Promise<void>)(), /操作编号/u);
	await assert.rejects(store.undo(savedOp), /版本/u);
	await assert.rejects(store.undo({ operationId: savedOp, versions: { [saved.id]: 99 } }), /版本/u);
	const updated = await store.update(saved.id, { summary: 'v2' }, { expectedVersion: 1 });
	assert.ok(updated.operationId);
	// 试图用保存操作的旧编号/旧版本撤销：文件哈希与当前版本均已变化，绝不回退手工更新。
	await assert.rejects(store.undo({ operationId: savedOp, versions: { [saved.id]: 1 } }), /修改|版本|冲突/u);
	assert.equal((await store.get(saved.id))?.summary, 'v2');
	await assert.rejects(store.undo({ operationId: updated.operationId, versions: { [saved.id]: 1 } }), /版本/u);
	await store.undo({ operationId: updated.operationId, versions: { [saved.id]: 2 } });
	assert.equal((await store.get(saved.id))?.summary, 'v1');
});

void test('待确认更正批准整组原子取代并可单次撤销；来源失效或暂时不可用不能确认或恢复（关闭整理也核验）', async (t) => {
	const conversations = await makeConversations(t);
	await appendVerified(conversations.store, 'conv-a', 'task-a', '记住旧偏好');
	await appendVerified(conversations.store, 'conv-a', 'task-b', '更正新偏好');
	const sourceA = await createConversationSourceRef(conversations.store, { conversationId: 'conv-a', taskId: 'task-a', kind: 'task' });
	const sourceB = await createConversationSourceRef(conversations.store, { conversationId: 'conv-a', taskId: 'task-b', kind: 'task' });
	const host = memoryDrive();
	let allow = true;
	let temporary = false;
	const service = createLongTermMemoryService({
		vaultRoot: conversations.directory, drive: host.drive, journal: host.journal, enabled: () => true,
		conversationStore: conversations.store,
		authorizeSource: () => temporary ? Promise.reject(new Error('network')) : ({ allowed: allow, permanent: !allow }),
	});
	const store = await service.storeFor(conversations.directory);
	const oldEntry = await store.save({ category: 'preference', title: '旧偏好', summary: '使用 MySQL', sources: [sourceA] });
	assert.equal(oldEntry.status, 'active');
	const candidate = await store.save({
		category: 'preference', status: 'pending', title: '新偏好', summary: '使用 SQLite',
		sources: [sourceB], supersedes: [oldEntry.id],
	});
	// 来源失效或临时不可用时不能批准（即使没有开启整理服务）。
	allow = false;
	await assert.rejects(store.confirm(candidate.id, { expectedVersion: candidate.version, expectedHash: candidate.fileHash }), /来源/u);
	assert.equal((await store.get(candidate.id))?.status, 'pending');
	assert.equal((await store.get(oldEntry.id))?.status, 'active');
	allow = true;
	temporary = true;
	await assert.rejects(store.confirm(candidate.id, { expectedVersion: candidate.version, expectedHash: candidate.fileHash }), /来源/u);
	assert.equal((await store.get(candidate.id))?.status, 'pending');
	temporary = false;
	const confirmed = await store.confirm(candidate.id, { expectedVersion: candidate.version, expectedHash: candidate.fileHash }, {
		supersede: { [oldEntry.id]: { expectedVersion: oldEntry.version, expectedHash: oldEntry.fileHash } },
	});
	assert.equal(confirmed.status, 'active');
	assert.equal((await store.get(oldEntry.id))?.status, 'superseded', '批准后旧条目必须同时变为 superseded');
	const preview = await store.lastUndo();
	assert.ok(preview);
	await store.undo({ operationId: preview.operationId, versions: preview.versions });
	assert.equal((await store.get(oldEntry.id))?.status, 'active', '单次撤销还原旧条目');
	assert.notEqual((await store.get(candidate.id))?.status, 'active', '撤销后更正条目不再有效');
	// 恢复停用条目同样核验来源。
	const disabled = await store.disable(oldEntry.id, { expectedVersion: 1, expectedHash: oldEntry.fileHash });
	assert.equal(disabled.status, 'disabled');
	allow = false;
	await assert.rejects(store.restore(oldEntry.id, { expectedVersion: disabled.version, expectedHash: disabled.fileHash }), /来源/u);
	assert.equal((await store.get(oldEntry.id))?.status, 'disabled');
	allow = true;
	const restored = await store.restore(oldEntry.id, { expectedVersion: disabled.version, expectedHash: disabled.fileHash });
	assert.equal(restored.status, 'active');
	service.dispose();
});

void test('记忆根切换 52 次保留全部历史排除，超上限拒绝；已有目录按合法记忆结构校验', () => {
	let memory = normalizeMemorySettings({ enabled: true });
	let current = 'Scribe 记忆';
	for (let i = 0; i < 52; i++) {
		const next = `记忆目录-${i}`;
		const planned = planMemoryRootChange(memory, next, []);
		assert.equal(planned.ok, true, `第 ${i + 1} 次切换应成功`);
		if (!planned.ok) return;
		memory = planned.memory;
		current = next;
	}
	assert.equal(memory.historicalRoots?.length, 52);
	assert.ok(memory.historicalRoots?.includes('Scribe 记忆'));
	assert.ok(memory.historicalRoots?.includes('记忆目录-0'));
	assert.ok(memory.historicalRoots?.every(root => root !== current && !root.startsWith('记忆目录-') || memory.historicalRoots?.includes(root)));
	let rejected: ReturnType<typeof planMemoryRootChange> | undefined;
	for (let i = 52; i < 120; i++) {
		const planned = planMemoryRootChange(memory, `更多目录-${i}`, []);
		if (!planned.ok && planned.reason === 'too-many-roots') { rejected = planned; break; }
		if (!planned.ok) break;
		memory = planned.memory;
	}
	assert.ok(rejected, '超过上限必须拒绝切换而不是静默丢弃旧排除');
	assert.equal(rejected?.ok, false);
	// 普通文件、异质文件和无记忆标记的同形文件全部拒绝。
	assert.deepEqual(planMemoryRootChange(memory, '资料', ['资料/偏好/普通项目笔记.md', '资料/picture.jpg']), { ok: false, reason: 'not-empty' });
	assert.deepEqual(planMemoryRootChange(memory, '资料', [{ path: '资料/偏好/existing-memory.md', content: '# 普通笔记' }]), { ok: false, reason: 'not-empty' });
	const valid = '---\nscribe-memory: 1\nid: existing-memory\n---\n## 摘要\n旧记忆\n';
	const fresh = normalizeMemorySettings({ enabled: true });
	assert.deepEqual(planMemoryRootChange(fresh, '资料', ['资料/偏好/existing-memory.md']), { ok: false, reason: 'not-empty' }, '只提供路径没有正文不能放行');
	assert.equal(planMemoryRootChange(fresh, '资料', [{ path: '资料/偏好/existing-memory.md', content: valid }]).ok, true, '合法旧记忆结构可被接纳');
});

void test('记忆根目录切换立即失效旧运行、旧存储与跨目录授权读取', async () => {
	const host = memoryDrive();
	let currentRoot = '记忆甲';
	const service = createLongTermMemoryService({
		vaultRoot: '/vault', drive: host.drive, journal: host.journal, enabled: () => true,
		memoryRoot: () => currentRoot,
		configuredRoots: () => [currentRoot, '记忆甲', '记忆乙'],
	});
	const storeA = await service.storeFor('/工作区/甲');
	const entry = await storeA.save({ category: 'preference', title: '甲记忆', summary: '只在甲目录' });
	const ref = { id: entry.id, version: entry.version, fileHash: entry.fileHash, category: entry.category, scope: entry.scope };
	const run = service.createRun({ workspacePath: '/工作区/甲', conversationId: 'conv-a', taskId: 'task-a' });
	assert.equal((await run.resident()).refs.length > 0, true);
	currentRoot = '记忆乙';
	assert.equal(run.enabled(), false);
	assert.deepEqual(await run.resident(), { refs: [], trace: [] });
	assert.deepEqual(await run.recall({ key: 'k', query: '甲记忆', conversationId: 'conv-a' }), []);
	assert.equal(await run.validate([ref], { workspacePath: '/工作区/甲' }), false);
	await assert.rejects(storeA.save({ category: 'preference', title: '旧句柄写入', summary: '不应写入' }), /根目录|失效/u);
	await assert.rejects(storeA.list(), /根目录|失效/u);
	const storeB = await service.storeFor('/工作区/甲');
	assert.equal((await storeB.list()).some(item => item.id === entry.id), false, '切换后新目录不自动带入旧目录记忆');
	const savedB = await storeB.save({ category: 'preference', title: '乙记忆', summary: '只在乙目录' });
	assert.ok(savedB.path.startsWith('记忆乙/'));
	// 授权检查期间切换目录，旧读取立即失效且不回传任何旧条目。
	let switched = false;
	await assert.rejects(service.readExplicit({
		workspacePaths: ['/工作区/甲'],
		authorize: async () => { if (!switched) { switched = true; currentRoot = '记忆甲'; } return true; },
	}), /根目录/u);
	run.dispose();
	service.dispose();
});

void test('历史复盘预览绑定根目录与真实接收方，估算含输出与重试上限，切换目录保留全局用量', async (t) => {
	const conversations = await makeConversations(t);
	await appendVerified(conversations.store, 'conv-retro', 'task-retro', '修复测试并验证');
	const host = memoryDrive();
	let currentRoot = '记忆甲';
	const memory = createLongTermMemoryService({
		vaultRoot: conversations.directory, drive: host.drive, journal: host.journal, enabled: () => true,
		memoryRoot: () => currentRoot, configuredRoots: () => [currentRoot, '记忆甲', '记忆乙'],
	});
	const models: RetrospectiveModels = {
		send: async () => emptyModelResponse(JSON.stringify({ candidates: [] })),
		modelConnection: () => ({ api: 'openai-completions', baseUrl: 'https://user:pass@p.example/v1?token=secret', source: 'configured' }),
		modelType: () => 'text',
		modelPrice: choice => choice.providerId === 'p' ? { input: 1, output: 2 } : undefined,
	};
	const stateStore = createMemoryRetrospectiveStateStore({
		version: 1, memoryRoot: '记忆甲', active: true, boundModel: undefined,
		usage: { day: '2020-01-02', dayCalls: 3, month: '2020-01', monthCalls: 7 },
		queue: [{
			jobKey: 'job-old', conversationId: 'conv-retro', taskId: 'task-old', enqueuedAt: 1, startedAt: 1, finishedAt: 2,
			selection: 'history', attempts: 0, status: 'pending', memoryRoot: '记忆甲',
			source: { kind: 'task', conversationId: 'conv-retro', taskId: 'task-old', sourceVersion: 'v', branch: 'b' },
		}],
		processed: {}, diagnostics: [], feedback: [],
	});
	const settings = normalizeMemorySettings({
		enabled: true, root: '记忆甲',
		retrospective: normalizeMemoryRetrospectiveSettings({ enabled: true, authorized: true, maxInputBytes: 2_000 }),
	});
	const service = createMemoryRetrospectiveService({
		vaultRoot: conversations.directory, memory, conversationStore: conversations.store,
		masterEnabled: () => true, settings: () => settings.retrospective,
		models, isModelAvailable: () => true, receiverIdentity: () => 'receiver', memoryRoot: () => currentRoot,
		state: stateStore, now: () => new Date(2020, 0, 2, 12).getTime(),
	});
	t.after(() => { service.dispose(); memory.dispose(); });
	await service.refresh();
	const statusBefore = service.status();
	assert.equal(statusBefore.usage.dayCalls, 3, '读取已有全局用量');
	const preview = await service.previewHistory({
		workspacePaths: [conversations.directory], authorize: () => true, conversationIds: ['conv-retro'],
	});
	const item = preview.items.find(entry => entry.taskId === 'task-retro');
	assert.ok(item);
	assert.equal(item.receiver?.providerId, 'p');
	assert.equal(item.receiver?.model, 'm');
	assert.equal(item.receiver?.inherited, true);
	assert.equal(item.receiver?.address, 'https://p.example/v1', '地址只保留脱敏 origin 与路径');
	assert.equal(preview.maxAttempts, 3);
	assert.equal(preview.estimate.inputTokensPerCall, 2_000);
	assert.equal(preview.estimate.outputTokensPerCall, 1_500);
	assert.equal(preview.estimate.attempts, 3);
	assert.equal(preview.estimate.calls, 1);
	assert.equal(preview.estimate.totalTokens, (2_000 + 1_500) * 3);
	assert.equal(preview.estimate.costKnown, true);
	assert.ok(Math.abs((preview.estimate.costUsd ?? 0) - ((2_000 * 1 + 1_500 * 2) / 1_000_000) * 3) < 1e-12);
	// 预览后切换根目录：旧令牌不能入队或写入新目录。
	currentRoot = '记忆乙';
	await assert.rejects(service.enqueueHistory({
		workspacePaths: [conversations.directory], authorize: () => true, conversationIds: ['conv-retro'], taskIds: ['task-retro'], previewToken: preview.previewToken,
	}), /根目录/u);
	await service.refresh();
	const statusAfter = service.status();
	assert.equal(statusAfter.queue.pending, 0, '旧目录待办任务立即失效');
	assert.equal(statusAfter.usage.dayCalls, 3, '切换目录不重置每日用量');
	assert.equal(statusAfter.usage.monthCalls, 7, '切换目录不重置每月用量');
	const state = await stateStore.load();
	assert.equal(state?.processed['job-old']?.outcome, 'discarded', '旧根任务已失效');
});

void test('整理/复盘状态按记忆根目录隔离：切到空乙看统计后再回甲不丢提炼与技能草稿', async (t) => {
	const h = await setupRegression(t, { withSkills: true });
	let currentRoot = 'Scribe 记忆';
	const emptyB = await openMemoryStore({
		drive: memoryDrive().drive, journal: createMemoryJournalStore(), memoryRoot: '记忆乙', workspacePath: h.root,
	});
	const service = createMemoryConsolidationService({
		vaultRoot: h.root,
		memory: { storeFor: async () => currentRoot === '记忆乙' ? emptyB : h.store },
		conversationStore: h.conversations, skills: h.port, state: h.stateStore,
		now: () => h.clock.now, enabled: () => true, skillsEnabled: () => true,
		memoryRoot: () => currentRoot,
	});
	t.after(() => service.dispose());
	const { saveMemoryCandidate } = await import('../writes');
	for (let index = 0; index < 3; index++) {
		const suffix = `root-${index}`;
		await appendVerifiedTask(h.conversations, `conv-${suffix}`, `task-${suffix}`, `整理发布记录并验证${index}`,
			undefined, { memoryGrant: true, factText: factTextFor({ ...BASE_EXPERIENCE, title: '发布前核对依赖', summary: BASE_EXPERIENCE.summary }) });
		const source = await h.source(`conv-${suffix}`, `task-${suffix}`);
		await saveMemoryCandidate(h.store, {
			category: 'experience', title: '发布前核对依赖', ...BASE_EXPERIENCE, source,
		});
	}
	const run = await service.run({ workspacePath: h.root });
	const suggestion = pendingSuggestions(run.suggestions, 'skill')[0];
	assert.ok(suggestion?.skillDraft);
	const custom = suggestion.skillDraft + '\n<!-- user draft kept -->\n';
	const edited = await service.editDraft(suggestion.id, { skillContent: custom }, suggestion.revision, h.root);
	assert.equal(edited.ok, true);
	// 切到空记忆乙查看统计：乙只加载自己的状态，不得触碰甲目录的建议与草稿。
	currentRoot = '记忆乙';
	const statusB = await service.status({ workspacePath: h.root });
	assert.equal(statusB.pending, 0);
	const listedB = await service.listSuggestions({ workspacePath: h.root });
	assert.equal(listedB.suggestions.length, 0);
	// 回到甲目录，原建议与用户编辑草稿仍完整保留。
	currentRoot = 'Scribe 记忆';
	const listedA = await service.listSuggestions({ workspacePath: h.root });
	const restored = listedA.suggestions.find(item => item.id === suggestion.id);
	assert.ok(restored, '回到原根目录后建议不丢失');
	assert.equal(restored.skillDraft, custom, '技能草稿不因访问空乙目录丢失');
	const persistedA = await h.stateStore.load('Scribe 记忆');
	assert.equal(persistedA?.suggestions[suggestion.id]?.skillDraft, custom);
	const persistedB = await h.stateStore.load('记忆乙');
	assert.equal(Boolean(persistedB?.suggestions[suggestion.id]), false, '空乙目录状态独立保存');
});

void test('待确认更正批准在存储事务内核对整组旧条目版本、有效状态与内容，任一变化都阻止整组批准', async () => {
	const host = memoryDrive();
	const store = await openMemoryStore({ drive: host.drive, journal: host.journal, workspacePath: '/工作区/甲' });
	const old = await store.save({ category: 'preference', title: '旧方案', summary: 'A1' });
	const candidate = await store.save({ category: 'preference', status: 'pending', title: '批准方案', summary: 'B', supersedes: [old.id] });
	const oldExpect = { expectedVersion: old.version, expectedHash: old.fileHash };
	const candidateExpect = { expectedVersion: candidate.version, expectedHash: candidate.fileHash };
	// 预览后旧条目被改写成用户未见过的新内容：旧版本核对必须拒绝整组批准。
	const edited = await store.update(old.id, { summary: 'A2 手工改写' }, oldExpect);
	await assert.rejects(store.confirm(candidate.id, candidateExpect, { supersede: { [old.id]: oldExpect } }), /变化|差异|冲突|哈希|不一致/u);
	assert.equal((await store.get(old.id))?.summary, 'A2 手工改写');
	assert.equal((await store.get(old.id))?.status, 'active');
	assert.equal((await store.get(candidate.id))?.status, 'pending');
	await assert.rejects(store.confirm(candidate.id, candidateExpect, { supersede: {} }), /预期版本|差异|冲突/u);
	// 另一条更正 C 已取代旧 A 后，再批准 B 不得让 B、C 同时 active。
	const other = await store.save({ category: 'preference', status: 'pending', title: '另一更正', summary: 'C', supersedes: [old.id] });
	const confirmedC = await store.confirm(other.id, { expectedVersion: other.version, expectedHash: other.fileHash }, {
		supersede: { [old.id]: { expectedVersion: edited.version, expectedHash: edited.fileHash } },
	});
	assert.equal(confirmedC.status, 'active');
	assert.equal((await store.get(old.id))?.status, 'superseded');
	const staleExpect = { expectedVersion: edited.version, expectedHash: edited.fileHash };
	await assert.rejects(store.confirm(candidate.id, candidateExpect, { supersede: { [old.id]: staleExpect } }), /已被取代|变化|差异|冲突/u);
	await assert.rejects(store.confirm(candidate.id, candidateExpect), /已被取代|变化|差异|冲突/u);
	assert.equal((await store.get(candidate.id))?.status, 'pending');
	assert.equal((await store.get(other.id))?.status, 'active');
	// 旧目标缺失同样阻止批准。
	const missingOld = await store.save({ category: 'preference', title: '将删除的旧条目', summary: 'D' });
	const missingCandidate = await store.save({ category: 'preference', status: 'pending', title: '缺失目标更正', summary: 'E', supersedes: [missingOld.id] });
	const missingExpect = { expectedVersion: missingOld.version, expectedHash: missingOld.fileHash };
	await store.delete(missingOld.id, missingExpect);
	await assert.rejects(store.confirm(missingCandidate.id, { expectedVersion: missingCandidate.version, expectedHash: missingCandidate.fileHash }, {
		supersede: { [missingOld.id]: missingExpect },
	}), /缺失|无法读取|变化|差异|冲突/u);
	assert.equal((await store.get(missingCandidate.id))?.status, 'pending');
});

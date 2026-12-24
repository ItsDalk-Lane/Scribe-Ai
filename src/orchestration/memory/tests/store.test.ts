import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createConversationStore } from '../../storage/conversationStore';
import { checkConversationSource, createConversationSourceRef, evidenceKey, independentSourceCount, independentSourceKey, openMemoryStore, parseMemoryMarkdown, serializeMemoryMarkdown } from '..';
import { workspaceScopeId } from '../paths';
import { memoryDrive, rejectsMemory, source, tempVault, undoLast } from './helpers';

function setup(options: { workspacePath?: string; initial?: Record<string, string>; journal?: ReturnType<typeof memoryDrive>['journal'] } = {}) {
	const host = memoryDrive(options.initial);
	const store = openMemoryStore({
		drive: host.drive,
		journal: options.journal ?? host.journal,
		...(options.workspacePath ? { workspacePath: options.workspacePath } : {}),
	});
	return { host, store };
}

function baseInput(category: 'preference' | 'decision' | 'experience', title: string) {
	return {
		category,
		title,
		summary: '这是摘要',
		tags: ['测试', '记忆'],
		conditions: ['满足条件一'],
		experience: { success: '这样能成功', steps: ['第一步', '第二步'] },
		failures: ['踩过的坑'],
		result: '得到结果',
		verification: '已核对',
	};
}

function convStart(conversationId: string, taskId: string, instruction: string) {
	return {
		type: 'start' as const,
		task: {
			id: taskId,
			request: { conversationId, instruction, refs: [] },
			status: 'pending' as const,
			createdAt: 1,
			updatedAt: 1,
		},
		model: { providerId: 'test-provider', model: 'test-model' },
	};
}

void test('保存、读取、枚举与重启后状态恢复', async () => {
	const { host, store: opening } = setup({ workspacePath: '/用户/示例/项目A' });
	const store = await opening;
	const saved = await store.save({
		...baseInput('decision', '使用 Markdown 保存记忆'),
		sources: [source('a')],
	});
	assert.equal(saved.status, 'active');
	assert.equal(saved.version, 1);
	assert.equal(saved.scope.kind, 'workspace');
	assert.equal(saved.evidence.length, 1);
	const markdown = host.files.get(saved.path)!;
	assert.ok(markdown.includes('## 摘要'));
	assert.ok(markdown.includes('### 步骤'));
	assert.ok(markdown.includes('scribe-memory: 1'));
	const fetched = await store.get(saved.id);
	assert.equal(fetched?.experience.steps[1], '第二步');
	assert.equal((await store.list()).length, 1);

	const reopened = await openMemoryStore({
		drive: host.drive,
		journal: host.journal,
		workspacePath: '/用户/示例/项目A',
	});
	const afterRestart = await reopened.get(saved.id);
	assert.equal(afterRestart?.title, '使用 Markdown 保存记忆');
	assert.equal(afterRestart?.status, 'active');
	assert.equal((await reopened.list()).length, 1);
});

void test('同一库共享个人偏好，项目决定与经验按工作区隔离并支持显式跨区查询', async () => {
	const host = memoryDrive();
	const journal = host.journal;
	const a = await openMemoryStore({ drive: host.drive, journal, workspacePath: '/工作区/甲' });
	const b = await openMemoryStore({ drive: host.drive, journal, workspacePath: '/工作区/乙' });
	const preference = await a.save({ ...baseInput('preference', '偏好：先写测试') });
	const decisionA = await a.save({ ...baseInput('decision', '甲项目决定') });
	const experienceA = await a.save({ ...baseInput('experience', '甲项目经验') });
	const decisionB = await b.save({ ...baseInput('decision', '乙项目决定') });
	assert.equal(preference.scope.kind, 'global');
	assert.equal(decisionA.scope.kind, 'workspace');
	assert.ok(decisionA.scope.kind === 'workspace' && !decisionA.path.includes('/工作区/甲'));
	assert.notEqual(decisionA.path, decisionB.path);
	assert.ok(!a.memoryRoot.includes('/用户'));

	const listA = await a.list();
	assert.deepEqual(new Set(listA.map(item => item.id)), new Set([preference.id, decisionA.id, experienceA.id]));
	const listB = await b.list();
	assert.deepEqual(new Set(listB.map(item => item.id)), new Set([preference.id, decisionB.id]));
	const cross = await a.list({ crossScope: true });
	assert.equal(cross.length, 4);
	const explicit = await a.list({ scopes: [{ kind: 'global' }, { kind: 'workspace', workspaceId: workspaceScopeId('/工作区/乙') }] });
	assert.deepEqual(new Set(explicit.map(item => item.id)), new Set([preference.id, decisionB.id]));
	await rejectsMemory(a.save({ ...baseInput('decision', '非法全局决定'), scope: { kind: 'global' } }), 'invalid');
	await rejectsMemory(a.save({ ...baseInput('preference', '非法偏好'), scope: { kind: 'workspace', workspaceId: workspaceScopeId('/工作区/甲') } }), 'invalid');
});

void test('外部编辑检测：移动、删除与核心经验改动回到待验证', async () => {
	const { host, store: opening } = setup({ workspacePath: '/工作区/甲' });
	const store = await opening;
	const entry = await store.save(baseInput('experience', '外部编辑测试'));
	const markdown = host.files.get(entry.path)!;
	const events: string[] = [];
	const unsubscribe = store.subscribe(change => events.push(change.cursor));
	// 非核心字段改动
	host.files.set(entry.path, markdown.replace('这是摘要', '外部修改的摘要'));
	const first = await store.refresh();
	assert.equal(first.updated.length, 1);
	assert.equal(first.updated[0]?.summary, '外部修改的摘要');
	assert.equal(first.updated[0]?.status, 'active');
	assert.equal(events.length, 1);
	// 核心经验改动：状态回到待验证并写回文件
	host.files.set(entry.path, markdown.replace('这样能成功', '外部改写了核心经验').replace('这是摘要', '外部修改的摘要'));
	const second = await store.refresh();
	assert.equal(second.updated.length, 1);
	assert.equal(second.updated[0]?.status, 'pending-validation');
	assert.ok(host.files.get(entry.path)!.includes('status: pending-validation'));
	// 文件夹内改名/移动
	const movedPath = entry.path.replace(/[^/]+$/u, '改名后的记忆.md');
	host.files.set(movedPath, host.files.get(entry.path)!);
	host.files.delete(entry.path);
	const third = await store.refresh();
	assert.equal(third.moved.length, 1);
	assert.equal(third.moved[0]?.from, entry.path);
	assert.equal(third.moved[0]?.to, movedPath);
	assert.equal((await store.get(entry.id))?.path, movedPath);
	// 外部删除
	host.files.delete(movedPath);
	const fourth = await store.refresh();
	assert.deepEqual(fourth.deleted, [{ id: entry.id, path: movedPath }]);
	assert.equal(await store.get(entry.id), undefined);
	unsubscribe();
	// 首次刷新实际会触发事件；清空后重新验证
	const host2 = memoryDrive();
	const store2 = await openMemoryStore({ drive: host2.drive, journal: host2.journal, workspacePath: '/工作区/甲' });
	const saved = await store2.save(baseInput('decision', '事件测试'));
	const received: string[] = [];
	store2.subscribe(change => received.push(change.cursor));
	host2.files.set(saved.path, host2.files.get(saved.path)!.replace('这是摘要', '事件摘要'));
	const refreshed = await store2.refresh();
	assert.equal(refreshed.updated[0]?.summary, '事件摘要');
	assert.equal(received.length, 1);
	assert.equal(received[0], refreshed.cursor);
});

void test('写入前校验版本与哈希，冲突不覆盖文件', async () => {
	const { host, store: opening } = setup({ workspacePath: '/工作区/甲' });
	const store = await opening;
	const entry = await store.save(baseInput('decision', '冲突测试'));
	const original = host.files.get(entry.path)!;
	await rejectsMemory(store.update(entry.id, { summary: '错版本' }, { expectedVersion: 99 }), 'conflict');
	await rejectsMemory(store.update(entry.id, { summary: '错哈希' }, { expectedHash: '0'.repeat(64) }), 'conflict');
	host.files.set(entry.path, original.replace('这是摘要', '外部先改'));
	await rejectsMemory(store.update(entry.id, { summary: '未刷新覆盖' }), 'conflict');
	assert.equal(host.files.get(entry.path), original.replace('这是摘要', '外部先改'));
	// 刷新后显式更新成功
	await store.refresh();
	const updated = await store.update(entry.id, { summary: '合法更新' }, { expectedVersion: 1 });
	assert.equal(updated.version, 2);
	assert.equal(updated.summary, '合法更新');
	// 核心经验改动回到待验证
	const changed = await store.update(entry.id, { experience: { success: '新做法' } });
	assert.equal(changed.status, 'pending-validation');
	assert.equal((await store.confirm(entry.id)).status, 'active');
});

void test('候选确认拒绝、停用恢复、失效、取代与合并', async () => {
	const { store: opening } = setup({ workspacePath: '/工作区/甲' });
	const store = await opening;
	const candidate = await store.save({ ...baseInput('decision', '候选决定'), status: 'pending', sources: [source('cand')] });
	assert.equal((await store.confirm(candidate.id)).status, 'active');
	const rejected = await store.save({ ...baseInput('decision', '被拒绝候选'), status: 'pending', sources: [source('reject')] });
	const rejectedEntry = await store.reject(rejected.id);
	assert.equal(rejectedEntry.status, 'deleted');
	await rejectsMemory(store.save({ ...baseInput('decision', '同源复活'), status: 'pending', sources: [source('reject')] }), 'resurrection');
	await rejectsMemory(store.save({ ...baseInput('decision', '同编号复活'), id: rejected.id }), 'resurrection');
	const disabled = await store.disable(candidate.id);
	assert.equal(disabled.status, 'disabled');
	assert.equal((await store.restore(candidate.id)).status, 'active');
	const invalid = await store.invalidate(candidate.id);
	assert.equal(invalid.status, 'invalid');

	const oldEntry = await store.save(baseInput('decision', '旧方案'));
	const newEntry = await store.save(baseInput('decision', '新方案'));
	const { old: superseded, next } = await store.supersede(oldEntry.id, newEntry.id);
	assert.equal(superseded.status, 'superseded');
	assert.equal(superseded.supersededBy, newEntry.id);
	assert.equal(next.supersedes[0], oldEntry.id);
	assert.equal(next.status, 'active');

	const mergeA = await store.save({ ...baseInput('experience', '经验甲'), tags: ['甲'], sources: [source('m1')] });
	const mergeB = await store.save({ ...baseInput('experience', '经验乙'), tags: ['乙'], sources: [source('m2')], experience: { success: '另一种成功', steps: ['第三步'] }, failures: ['另一种失败'], result: '另一种结果' });
	const merged = await store.merge([mergeA.id, mergeB.id], { title: '合并经验' });
	assert.equal(merged.title, '合并经验');
	assert.ok(merged.tags.includes('甲') && merged.tags.includes('乙'));
	assert.equal(merged.evidence.length, 2);
	assert.equal(merged.status, 'pending-validation');
	const mergedOther = await store.get(mergeB.id);
	assert.equal(mergedOther?.status, 'superseded');
	assert.equal(mergedOther?.supersededBy, mergeA.id);
});

void test('撤销、删除与彻底清除：清除历史正文且同源不再复活', async () => {
	const { host, store: opening } = setup({ workspacePath: '/工作区/甲' });
	const store = await opening;
	const entry = await store.save({ ...baseInput('experience', '可撤销记忆'), sources: [source('undo1')] });
	const updated = await store.update(entry.id, { summary: '更新摘要' });
	assert.equal(updated.summary, '更新摘要');
	await undoLast(store);
	assert.equal((await store.get(entry.id))?.summary, '这是摘要');
	await undoLast(store);
	assert.equal(await store.get(entry.id), undefined);
	assert.equal(host.files.size, 0);
	// 重新保存用于删除测试
	const deleted = await store.save({ ...baseInput('decision', '将被删除'), sources: [source('del1')] });
	const markdown = host.files.get(deleted.path)!;
	await store.delete(deleted.id);
	assert.equal((await store.get(deleted.id))?.status, 'deleted');
	assert.equal((await store.list()).length, 0);
	assert.equal((await store.list({ includeDeleted: true })).length, 1);
	await rejectsMemory(store.save({ ...baseInput('decision', '同源再来'), sources: [source('del1')] }), 'resurrection');
	await undoLast(store);
	assert.equal((await store.get(deleted.id))?.status, 'active');
	// 撤销后同源可以再次出现（排除已撤销）
	await store.delete(deleted.id);
	await store.purge(deleted.id);
	assert.equal(await store.get(deleted.id), undefined);
	assert.equal(host.files.has(deleted.path), false);
	const serialized = JSON.stringify(await host.journal.load());
	assert.ok(!serialized.includes('将被删除'));
	assert.ok(!serialized.includes('更新摘要'));
	await rejectsMemory(store.save({ ...baseInput('decision', '彻底清除后复活'), sources: [source('del1')] }), 'resurrection');
	assert.ok(!markdown.includes('scribe-memory: 0'));
});

void test('证据去重、独立来源重算与撤回', async () => {
	const { store: opening } = setup({ workspacePath: '/工作区/甲' });
	const store = await opening;
	const entry = await store.save({
		...baseInput('experience', '证据测试'),
		sources: [source('e1'), source('e2', { conversationId: 'conv-e1', taskId: 'task-e2', messageId: 'msg-e2', branch: 'branch-e1' })],
	});
	assert.equal(entry.evidence.length, 2); // 同一分支同一会话去重为一个来源身份
	const same = await store.addEvidence(entry.id, [source('e1')]);
	assert.equal(same.evidence.length, 2);
	const independent = await store.save({ ...baseInput('experience', '独立证据'), sources: [source('a'), source('b')] });
	let result = await store.withdrawSource(source('a'));
	assert.equal(result.length, 1);
	assert.equal(result[0]?.status, 'active');
	assert.equal(result[0]?.independentSources, 1);
	result = await store.withdrawSource(source('b'));
	assert.equal(result[0]?.status, 'invalid');
	assert.equal(result[0]?.activeEvidence, 0);
	// 再次添加已撤回来源被排除规则拒绝，不会复活
	await rejectsMemory(store.addEvidence(independent.id, [source('a')]), 'resurrection');
	assert.equal((await store.get(independent.id))?.status, 'invalid');
	// 撤销撤回可恢复来源
	await undoLast(store);
	assert.equal((await store.get(independent.id))?.status, 'active');
});

void test('刷新忽略普通笔记、报告损坏与错位文件且不覆盖内容', async () => {
	const { host, store: opening } = setup({ workspacePath: '/工作区/甲' });
	const store = await opening;
	const saved = await store.save(baseInput('decision', '正常记忆'));
	const folder = saved.path.slice(0, saved.path.lastIndexOf('/'));
	const ordinaryPath = `${folder}/普通笔记.md`;
	host.files.set(ordinaryPath, '# 普通笔记\n这里没有记忆属性');
	const malformedPath = `${folder}/损坏.md`;
	const malformed = '---\nscribe-memory: 1\nid: broken\n---\n';
	host.files.set(malformedPath, malformed);
	const misplacedPath = 'Scribe 记忆/错位.md';
	host.files.set(misplacedPath, host.files.get(saved.path)!);
	const result = await store.refresh();
	assert.equal(result.added.length, 0);
	assert.ok(result.invalid.some(item => item.path === malformedPath));
	assert.ok(result.invalid.some(item => item.path === misplacedPath));
	assert.ok(!result.invalid.some(item => item.path === ordinaryPath));
	assert.equal(host.files.get(malformedPath), malformed);
	// 重复标识同时报告，不改变已索引条目
	const duplicatePath = `${folder}/重复.md`;
	host.files.set(duplicatePath, host.files.get(saved.path)!);
	const duplicated = await store.refresh();
	assert.ok(duplicated.invalid.some(item => item.path === duplicatePath && item.reason.includes('重复')));
	assert.equal((await store.get(saved.id))?.title, '正常记忆');
});

void test('通过 ConversationStore 加载来源并核对撤回', async () => {
	const { host, store: opening } = setup({ workspacePath: '/工作区/甲' });
	const store = await opening;
	const snapshots = new Map<string, { id: string; runs: { state: { taskId: string; status: string; messages: { id: string; role: string; content: string }[] } }[] }>();
	const fakeStore = {
		async load(id: string) {
			const snapshot = snapshots.get(id);
			if (!snapshot) throw new Error('missing');
			return snapshot;
		},
	};
	snapshots.set('conv-1', { id: 'conv-1', runs: [{ state: { taskId: 'task-1', status: 'finished', messages: [{ id: 'msg-1', role: 'user', content: '用户原话，不应进入记忆文件' }] } }] });
	const { createConversationSourceRef, checkConversationSource } = await import('../sources');
	const ref = await createConversationSourceRef(fakeStore, { conversationId: 'conv-1', taskId: 'task-1', messageId: 'msg-1', kind: 'message' });
	assert.equal(ref.kind, 'message');
	assert.notEqual(ref.branch, 'conv-1');
	assert.match(ref.branch ?? '', /^task-[a-f0-9]{32}$/u);
	assert.ok(ref.sourceVersion);
	assert.equal(await checkConversationSource(fakeStore, ref).then(result => result.valid), true);
	const second = await createConversationSourceRef(fakeStore, { conversationId: 'conv-1', taskId: 'task-1', messageId: 'msg-1', kind: 'message' });
	assert.equal(second.sourceVersion, ref.sourceVersion);
	const taskRef = await createConversationSourceRef(fakeStore, { conversationId: 'conv-1', taskId: 'task-1', kind: 'task' });
	assert.equal(taskRef.kind, 'task');
	assert.equal(taskRef.taskId, 'task-1');
	assert.equal(taskRef.messageId, undefined);
	assert.equal(taskRef.branch, ref.branch);
	const conversationRef = await createConversationSourceRef(fakeStore, { conversationId: 'conv-1', kind: 'conversation' });
	assert.equal(conversationRef.kind, 'conversation');
	await assert.rejects(createConversationSourceRef(fakeStore, { conversationId: 'conv-1', taskId: 'missing-task' }), /已提交/u);
	const saved = await store.save({ ...baseInput('experience', '会话来源记忆'), sources: [{ ...ref, content: '不应保存的夹带正文' } as typeof ref] });
	assert.equal(saved.evidence[0]!.source.conversationId, 'conv-1');
	assert.equal('content' in saved.evidence[0]!.source, false);
	assert.ok(!host.files.get(saved.path)!.includes('用户原话，不应进入记忆文件'));
	assert.ok(!host.files.get(saved.path)!.includes('不应保存的夹带正文'));
	// 来源内容变化后核对失效并撤回
	snapshots.set('conv-1', { id: 'conv-1', runs: [{ state: { taskId: 'task-1', status: 'finished', messages: [{ id: 'msg-1', role: 'user', content: '原话已经改写' }] } }] });
	const results = await store.reconcileSources(fakeStore);
	assert.equal(results.length, 1);
	assert.equal(results[0]?.status, 'invalid');
	// 消息被截断/会话删除同样撤回
	snapshots.delete('conv-1');
	const secondEntry = await store.save({ ...baseInput('experience', '另一来源'), sources: [source('conv2', { branch: 'conv-2', conversationId: 'conv-2' })] });
	assert.ok(secondEntry.id);
});

void test('并发写入串行化，过期版本只有一个更新成功', async () => {
	const { store: opening } = setup({ workspacePath: '/工作区/甲' });
	const store = await opening;
	const saved = await Promise.all([
		store.save(baseInput('decision', '并发一')),
		store.save(baseInput('decision', '并发二')),
	]);
	assert.equal(saved.length, 2);
	const entry = saved[0];
	assert.ok(entry);
	const results = await Promise.allSettled([
		store.update(entry.id, { summary: '更新一' }, { expectedVersion: 1 }),
		store.update(entry.id, { summary: '更新二' }, { expectedVersion: 1 }),
	]);
	const fulfilled = results.filter(result => result.status === 'fulfilled');
	const rejected = results.filter(result => result.status === 'rejected');
	assert.equal(fulfilled.length, 1);
	assert.equal(rejected.length, 1);
	const failure = rejected[0];
	assert.ok(failure && failure.status === 'rejected');
	assert.ok(failure.reason instanceof Error);
});

void test('写入中途崩溃：文件已落盘但元数据未完成时重启恢复', async () => {
	const host = memoryDrive();
	let failFinalSave = false;
	const baseJournal = host.journal;
	const flakyJournal = {
		async load() { return baseJournal.load(); },
		async save(state: Parameters<typeof baseJournal.save>[0]) {
			if (failFinalSave && !state.pending) {
				failFinalSave = false;
				throw new Error('simulated journal failure');
			}
			await baseJournal.save(state);
		},
	};
	const store = await openMemoryStore({ drive: host.drive, journal: flakyJournal, workspacePath: '/工作区/甲' });
	const existing = await store.save(baseInput('decision', '已有记忆'));
	assert.ok(existing.id);
	failFinalSave = true;
	await assert.rejects(store.save(baseInput('decision', '崩溃后的记忆')), /simulated journal failure/u);
	assert.equal(host.files.size, 2);
	assert.ok((await host.journal.load())?.pending);
	const reopened = await openMemoryStore({ drive: host.drive, journal: host.journal, workspacePath: '/工作区/甲' });
	assert.equal((await reopened.list()).length, 2);
	assert.equal((await host.journal.load())?.pending, undefined);
	assert.equal(await reopened.recover(), 'none');
});

void test('多文件操作失败自动回滚；半写崩溃重开后补齐并保留撤销', async () => {
	const host = memoryDrive();
	const store = await openMemoryStore({ drive: host.drive, journal: host.journal, workspacePath: '/工作区/甲' });
	const oldEntry = await store.save(baseInput('decision', '旧方案'));
	const newEntry = await store.save(baseInput('decision', '新方案'));
	const beforeOld = host.files.get(oldEntry.path)!;
	const beforeNew = host.files.get(newEntry.path)!;
	// 第二个文件写入失败，回滚第一个文件
	let start = host.events.length;
	host.setOnWrite(write => {
		if (write.number === start + 2) throw new Error('simulated second-file failure');
	});
	await assert.rejects(store.supersede(oldEntry.id, newEntry.id), /simulated second-file failure/u);
	assert.equal(host.files.get(oldEntry.path), beforeOld);
	assert.equal(host.files.get(newEntry.path), beforeNew);
	assert.equal((await host.journal.load())?.pending, undefined);
	assert.equal((await store.get(oldEntry.id))?.status, 'active');
	// 第二次文件写入和回滚都失败，留下半写状态模拟崩溃
	start = host.events.length;
	let failWrites = true;
	host.setOnWrite(write => {
		if (failWrites && (write.number === start + 2 || write.number === start + 3)) throw new Error('simulated crash');
	});
	await assert.rejects(store.supersede(oldEntry.id, newEntry.id), /simulated crash/u);
	assert.ok((await host.journal.load())?.pending);
	failWrites = false;
	host.setOnWrite(undefined);
	// 重启恢复：补齐第二个文件并完成元数据
	const reopened = await openMemoryStore({ drive: host.drive, journal: host.journal, workspacePath: '/工作区/甲' });
	assert.equal((await host.journal.load())?.pending, undefined);
	const oldAfter = await reopened.get(oldEntry.id);
	const newAfter = await reopened.get(newEntry.id);
	assert.equal(oldAfter?.status, 'superseded');
	assert.equal(oldAfter?.supersededBy, newEntry.id);
	assert.equal(newAfter?.supersedes[0], oldEntry.id);
	// 恢复后的操作仍可撤销
	await undoLast(reopened);
	assert.equal((await reopened.get(oldEntry.id))?.status, 'active');
	assert.equal((await reopened.get(newEntry.id))?.supersedes.length, 0);
	assert.equal(host.files.get(oldEntry.path), beforeOld);
	assert.equal(host.files.get(newEntry.path), beforeNew);
});

void test('真实 ConversationStore 已提交记录作为来源，来源删除后核对失效', async t => {
	const directory = await tempVault(t);
	const conversations = createConversationStore(directory);
	await conversations.append('conv-real', [
		{
			type: 'start',
			task: {
				id: 'task-real',
				request: { conversationId: 'conv-real', instruction: '记录长期记忆', refs: [] },
				status: 'pending', createdAt: 1, updatedAt: 1,
			},
			model: { providerId: 'test-provider', model: 'test-model' },
		},
		{ type: 'messages', taskId: 'task-real', messages: [{ id: 'msg-real', role: 'assistant', content: '真实会话里的原文，不应进入记忆文件' }] },
	]);
	const ref = await createConversationSourceRef(conversations, { conversationId: 'conv-real', taskId: 'task-real', messageId: 'msg-real', kind: 'message' });
	const host = memoryDrive();
	const store = await openMemoryStore({ drive: host.drive, journal: host.journal, workspacePath: '/工作区/甲' });
	const saved = await store.save({ ...baseInput('experience', '真实会话来源'), sources: [ref] });
	assert.ok(!host.files.get(saved.path)!.includes('真实会话里的原文'));
	assert.equal((await store.reconcileSources(conversations)).length, 0);
	await conversations.delete('conv-real');
	const results = await store.reconcileSources(conversations);
	assert.equal(results.length, 1);
	assert.equal(results[0]?.status, 'invalid');
});

void test('彻底清除校验预期版本与文件身份，普通文件或解析失败时保留文件', async () => {
	const { host, store: opening } = setup({ workspacePath: '/工作区/甲' });
	const store = await opening;
	const entry = await store.save({ ...baseInput('experience', '待彻底清除'), sources: [source('purge1')] });
	const original = host.files.get(entry.path)!;
	await rejectsMemory(store.purge(entry.id, { expectedVersion: 99 }), 'conflict');
	await rejectsMemory(store.purge(entry.id, { expectedHash: '0'.repeat(64) }), 'conflict');
	assert.equal(host.files.get(entry.path), original);
	const ordinary = '# 普通笔记\n这里不是记忆';
	host.files.set(entry.path, ordinary);
	await rejectsMemory(store.purge(entry.id), 'conflict');
	await rejectsMemory(store.delete(entry.id, { purge: true, expectedHash: entry.fileHash }), 'conflict');
	assert.equal(host.files.get(entry.path), ordinary);
	const otherIdentity = original.replace(/^id: .+$/mu, 'id: another-memory');
	host.files.set(entry.path, otherIdentity);
	await rejectsMemory(store.purge(entry.id), 'conflict');
	assert.equal(host.files.get(entry.path), otherIdentity);
	host.files.set(entry.path, original);
	await store.purge(entry.id, { expectedVersion: 1, expectedHash: entry.fileHash });
	assert.equal(host.files.get(entry.path), undefined);
	assert.equal(await store.get(entry.id), undefined);
});

void test('按 ID 默认限域，跨区仅可显式只读，合并与取代要求同类同区', async () => {
	const host = memoryDrive();
	const journal = host.journal;
	const a = await openMemoryStore({ drive: host.drive, journal, workspacePath: '/工作区/甲' });
	const b = await openMemoryStore({ drive: host.drive, journal, workspacePath: '/工作区/乙' });
	const decisionA = await a.save({ ...baseInput('decision', '甲决定'), sources: [source('s-a')] });
	const experienceA = await a.save({ ...baseInput('experience', '甲经验'), sources: [source('s-b')] });
	const decisionB = await b.save({ ...baseInput('decision', '乙决定'), sources: [source('s-c')] });
	assert.equal(await b.get(decisionA.id), undefined);
	assert.equal((await b.get(decisionA.id, { crossScope: true }))?.id, decisionA.id);
	assert.equal((await b.get(decisionA.id, { scopes: [decisionA.scope] }))?.id, decisionA.id);
	assert.equal((await b.get(decisionA.id, { scope: decisionA.scope }))?.id, decisionA.id);
	assert.ok((await b.list({ scope: decisionA.scope })).some(item => item.id === decisionA.id));
	await rejectsMemory(b.update(decisionA.id, { summary: '乙改甲' }), 'invalid');
	await rejectsMemory(b.disable(decisionA.id), 'invalid');
	await rejectsMemory(b.delete(decisionA.id), 'invalid');
	await rejectsMemory(b.merge([decisionA.id, decisionB.id]), 'invalid');
	await rejectsMemory(b.supersede(decisionA.id, decisionB.id), 'invalid');
	await rejectsMemory(a.merge([decisionA.id, experienceA.id]), 'invalid');
	await rejectsMemory(a.supersede(decisionA.id, experienceA.id), 'invalid');
	await rejectsMemory(b.save({ ...baseInput('decision', '跨区保存'), scope: decisionA.scope }), 'invalid');
	const preference = await a.save(baseInput('preference', '共享偏好'));
	assert.equal((await b.get(preference.id))?.id, preference.id);
	// 撤销默认只看当前范围的操作
	await a.update(decisionA.id, { summary: '甲更新' });
	await b.save(baseInput('decision', '乙待撤销'));
	await undoLast(b);
	assert.equal((await a.get(decisionA.id))?.summary, '甲更新');
	const all = await a.list({ crossScope: true });
	assert.equal(all.some(item => item.title === '乙待撤销'), false);
	// 共用同一日志的多工作区实例并发写入不互相覆盖
	const shared = memoryDrive();
	const x = await openMemoryStore({ drive: shared.drive, journal: shared.journal, workspacePath: '/工作区/丙' });
	const y = await openMemoryStore({ drive: shared.drive, journal: shared.journal, workspacePath: '/工作区/丁' });
	const [savedX, savedY] = await Promise.all([
		x.save(baseInput('decision', '丙保存')),
		y.save(baseInput('decision', '丁保存')),
	]);
	const xList = await x.list({ crossScope: true });
	const yList = await y.list({ crossScope: true });
	assert.deepEqual(new Set(xList.map(item => item.id)), new Set([savedX.id, savedY.id]));
	assert.deepEqual(new Set(yList.map(item => item.id)), new Set([savedX.id, savedY.id]));
});

void test('外部删除与撤回来源后同源不能复活，修改 conversationId 也不能绕过排除', async () => {
	const host = memoryDrive();
	const store = await openMemoryStore({ drive: host.drive, journal: host.journal, workspacePath: '/工作区/甲' });
	const external = await store.save({ ...baseInput('experience', '外部删除记忆'), sources: [source('ext')] });
	host.files.delete(external.path);
	const removed = await store.refresh();
	assert.deepEqual(removed.deleted, [{ id: external.id, path: external.path }]);
	await rejectsMemory(store.save({ ...baseInput('experience', '外删同源'), sources: [source('ext')] }), 'resurrection');
	await rejectsMemory(store.save({ ...baseInput('experience', '外删改会话'), sources: [source('ext', { conversationId: 'conv-renamed' })] }), 'resurrection');
	await rejectsMemory(store.save({ ...baseInput('experience', '外删同编号'), id: external.id }), 'resurrection');
	const branchless = await store.save({
		...baseInput('experience', '无分支任务来源'),
		sources: [{ kind: 'task', conversationId: 'conv-root', taskId: 'task-root', sourceVersion: 'v-root' }],
	});
	host.files.delete(branchless.path);
	await store.refresh();
	await rejectsMemory(store.save({
		...baseInput('experience', '无分支改会话'),
		sources: [{ kind: 'task', conversationId: 'conv-renamed', taskId: 'task-root', sourceVersion: 'v-root' }],
	}), 'resurrection');

	const withdrawn = await store.save({ ...baseInput('experience', '撤回来源记忆'), sources: [source('w1')] });
	const result = await store.withdrawSource(source('w1'));
	assert.equal(result[0]?.entryId, withdrawn.id);
	assert.equal(result[0]?.status, 'invalid');
	await rejectsMemory(store.save({ ...baseInput('experience', '撤回后同源'), sources: [source('w1')] }), 'resurrection');
	await rejectsMemory(store.save({ ...baseInput('experience', '撤回后改会话'), sources: [source('w1', { conversationId: 'conv-other' })] }), 'resurrection');
	await rejectsMemory(store.addEvidence(withdrawn.id, [source('w1')]), 'resurrection');
	await rejectsMemory(store.update(withdrawn.id, { sources: [source('w1')] }), 'resurrection');
	await undoLast(store);
	assert.equal((await store.get(withdrawn.id))?.status, 'active');
	const reborn = await store.save({ ...baseInput('experience', '撤销后同源可用'), sources: [source('w1')] });
	assert.ok(reborn.id);
});

void test('软删后旧文件同步回来保持删除，已有位置检查排除来源，停用恢复不绕过证据与撤回', async () => {
	const host = memoryDrive();
	const store = await openMemoryStore({ drive: host.drive, journal: host.journal, workspacePath: '/工作区/甲' });
	const soft = await store.save({ ...baseInput('experience', '软删记忆'), sources: [source('soft')] });
	const oldRaw = host.files.get(soft.path)!;
	await store.delete(soft.id);
	host.files.set(soft.path, oldRaw);
	const refreshed = await store.refresh();
	assert.ok(refreshed.updated.some(item => item.id === soft.id && item.status === 'deleted'));
	const afterSoft = await store.get(soft.id);
	assert.equal(afterSoft?.status, 'deleted');
	assert.equal((await store.list()).some(item => item.id === soft.id), false);

	const stale = await store.save({ ...baseInput('experience', '旧文件带回撤回来源'), sources: [source('stale')] });
	const staleRaw = host.files.get(stale.path)!;
	await store.withdrawSource(source('stale'));
	host.files.set(stale.path, staleRaw);
	const fixed = await store.refresh();
	assert.ok(fixed.updated.some(item => item.id === stale.id));
	const afterStale = await store.get(stale.id);
	assert.equal(afterStale?.status, 'invalid');
	assert.equal(afterStale?.evidence[0]?.active, false);

	const exp = await store.save({ ...baseInput('experience', '停用后撤回'), sources: [source('z1')] });
	await store.disable(exp.id);
	const withdrawn = await store.withdrawSource(source('z1'));
	assert.equal(withdrawn[0]?.entryId, exp.id);
	const restored = await store.restore(exp.id);
	assert.notEqual(restored.status, 'active');
	assert.equal(restored.status, 'invalid');

	const zero = await store.save(baseInput('experience', '零证据经验'));
	assert.equal(zero.evidence.length, 0);
	assert.equal(zero.status, 'active');
	await store.disable(zero.id);
	const restoredZero = await store.restore(zero.id);
	assert.notEqual(restoredZero.status, 'active');
	assert.equal(restoredZero.status, 'pending-validation');
});

void test('备注使用独立区段并与自定义内容无损往返，不并入验证或证据', async () => {
	const { host, store: opening } = setup({ workspacePath: '/工作区/甲' });
	const store = await opening;
	const notes = '普通笔记备注第一行\n第二行\n\n## 自定义区段\n自定义内容保留';
	const entry = await store.save({ ...baseInput('experience', '备注往返测试'), notes, verification: '原始验证' });
	assert.equal(entry.notes, notes);
	let markdown = host.files.get(entry.path)!;
	assert.ok(markdown.includes('## 备注'));
	assert.ok(markdown.includes('## 自定义区段'));
	const loaded = await store.get(entry.id);
	assert.equal(loaded?.notes, notes);
	assert.equal(loaded?.verification, '原始验证');
	assert.ok(!loaded?.verification.includes('普通笔记备注'));
	const updated = await store.update(entry.id, { title: '备注往返测试二' });
	assert.equal(updated.notes, notes);
	assert.equal(updated.verification, '原始验证');
	markdown = host.files.get(entry.path)!;
	const parsed = parseMemoryMarkdown(markdown, 1);
	assert.ok(parsed);
	const roundTrip = parseMemoryMarkdown(serializeMemoryMarkdown({ ...parsed }), 1);
	assert.equal(roundTrip?.notes, notes);
	assert.equal(roundTrip?.verification, '原始验证');
	// 外部在备注区段追加自定义内容，刷新后仍独立保留
	host.files.set(entry.path, markdown.replace('## 备注\n', '## 备注\n外部追加备注\n\n## 外部区段\n保留我\n\n'));
	await store.refresh();
	const external = await store.get(entry.id);
	assert.ok(external?.notes.includes('外部追加备注'));
	assert.ok(external?.notes.includes('## 外部区段\n保留我'));
	assert.equal(external?.verification, '原始验证');
});

void test('来源暂时读取失败只暂停，恢复读取后回到有效，确证删除才撤回', async t => {
	const directory = await tempVault(t);
	const conversations = createConversationStore(directory);
	await conversations.append('conv-transient', [
		convStart('conv-transient', 'task-transient', '暂时故障测试指令'),
		{ type: 'messages', taskId: 'task-transient', messages: [{ role: 'user', content: '暂时故障测试指令' }] },
	]);
	const ref = await createConversationSourceRef(conversations, { conversationId: 'conv-transient', taskId: 'task-transient', kind: 'message' });
	const host = memoryDrive();
	const store = await openMemoryStore({ drive: host.drive, journal: host.journal, workspacePath: '/工作区/甲' });
	const saved = await store.save({ ...baseInput('experience', '暂时故障记忆'), sources: [ref] });
	let fail = true;
	const flaky = {
		async load(id: string) {
			if (fail) throw new Error('temporary read failure');
			return conversations.load(id);
		},
	};
	const paused = await store.reconcileSources(flaky);
	assert.equal(paused.length, 1);
	assert.equal(paused[0]?.paused, true);
	assert.equal(paused[0]?.status, 'pending-validation');
	const pausedEntry = await store.get(saved.id);
	assert.equal(pausedEntry?.status, 'pending-validation');
	assert.equal(pausedEntry?.evidence[0]?.active, true);
	const journalAfterPause = await host.journal.load();
	assert.equal(journalAfterPause?.pending, undefined);
	assert.equal(Object.keys(journalAfterPause?.exclusions ?? {}).length, 0);
	fail = false;
	const resumed = await store.reconcileSources(flaky);
	assert.equal(resumed.length, 1);
	assert.equal(resumed[0]?.status, 'active');
	assert.equal((await store.get(saved.id))?.status, 'active');
	assert.equal((await store.get(saved.id))?.sourcePausedFrom, undefined);
	await conversations.delete('conv-transient');
	const invalidated = await store.reconcileSources(conversations);
	assert.equal(invalidated.length, 1);
	assert.equal(invalidated[0]?.status, 'invalid');
	const gone = await store.get(saved.id);
	assert.equal(gone?.status, 'invalid');
	assert.equal(gone?.evidence[0]?.active, false);
	await rejectsMemory(store.save({ ...baseInput('experience', '确证删除后同源'), sources: [ref] }), 'resurrection');
});

void test('真实 ConversationStore 用 request.instruction 定位无消息编号的首条用户指令并核对失效', async t => {
	const directory = await tempVault(t);
	const conversations = createConversationStore(directory);
	await conversations.append('conv-instruction', [
		convStart('conv-instruction', 'task-instruction', '首条用户指令：保留来源'),
		{ type: 'messages', taskId: 'task-instruction', messages: [{ role: 'user', content: '首条用户指令：保留来源' }] },
	]);
	const messageRef = await createConversationSourceRef(conversations, { conversationId: 'conv-instruction', taskId: 'task-instruction', kind: 'message' });
	assert.equal(messageRef.kind, 'message');
	assert.equal(messageRef.messageId, undefined);
	assert.equal(messageRef.taskId, 'task-instruction');
	assert.ok(messageRef.sourceVersion.length > 0);
	assert.equal((await checkConversationSource(conversations, messageRef)).valid, true);
	const taskRef = await createConversationSourceRef(conversations, { conversationId: 'conv-instruction', taskId: 'task-instruction', kind: 'task' });
	const changedStore = {
		async load(id: string) {
			const snapshot = await conversations.load(id);
			return {
				...snapshot,
				runs: snapshot.runs.map(run => run.state.taskId === 'task-instruction'
					? { ...run, request: { ...run.request, instruction: '首条用户指令已经改变' } }
					: run),
			};
		},
	};
	const changedTaskRef = await createConversationSourceRef(changedStore, { conversationId: 'conv-instruction', taskId: 'task-instruction', kind: 'task' });
	assert.notEqual(changedTaskRef.sourceVersion, taskRef.sourceVersion);
	const changedMessageRef = await createConversationSourceRef(changedStore, { conversationId: 'conv-instruction', taskId: 'task-instruction', kind: 'message' });
	assert.notEqual(changedMessageRef.sourceVersion, messageRef.sourceVersion);
	const checkedChanged = await checkConversationSource(changedStore, messageRef);
	assert.equal(checkedChanged.valid, false);
	if (!checkedChanged.valid) assert.equal(checkedChanged.reason, 'source-changed');
	const contentChangedStore = {
		async load(id: string) {
			const snapshot = await conversations.load(id);
			return {
				...snapshot,
				runs: snapshot.runs.map(run => run.state.taskId === 'task-instruction'
					? {
						...run,
						state: {
							...run.state,
							messages: run.state.messages.map(message => message.role === 'user' ? { ...message, content: '用户消息内容被改写' } : message),
						},
					}
					: run),
			};
		},
	};
	const contentChangedRef = await createConversationSourceRef(contentChangedStore, { conversationId: 'conv-instruction', taskId: 'task-instruction', kind: 'message' });
	assert.notEqual(contentChangedRef.sourceVersion, messageRef.sourceVersion);
	const host = memoryDrive();
	const store = await openMemoryStore({ drive: host.drive, journal: host.journal, workspacePath: '/工作区/甲' });
	const saved = await store.save({ ...baseInput('experience', '指令定位记忆'), sources: [messageRef] });
	assert.ok(saved.id);
	assert.equal((await store.reconcileSources(conversations)).length, 0);
	const invalidated = await store.reconcileSources(changedStore);
	assert.equal(invalidated.length, 1);
	assert.equal(invalidated[0]?.status, 'invalid');
});

void test('真实 ConversationStore.fork 下任务与消息来源保持稳定分支身份并防同源复活', async t => {
	const directory = await tempVault(t);
	const conversations = createConversationStore(directory);
	const taskId = 'task-fork';
	await conversations.append('conv-fork-a', [
		convStart('conv-fork-a', taskId, '分叉前的首条用户指令'),
		{
			type: 'messages',
			taskId,
			messages: [
				{ role: 'user', content: '分叉前的首条用户指令' },
				{ id: 'assistant-one', role: 'assistant', content: '第一段回答' },
				{ id: 'assistant-two', role: 'assistant', content: '第二段回答' },
			],
		},
	]);
	const fork = await conversations.fork('conv-fork-a', taskId);
	const branchConversationId = fork.id;
	assert.notEqual(branchConversationId, 'conv-fork-a');
	const taskA = await createConversationSourceRef(conversations, { kind: 'task', conversationId: 'conv-fork-a', taskId });
	const taskB = await createConversationSourceRef(conversations, { kind: 'task', conversationId: branchConversationId, taskId });
	assert.match(taskA.branch ?? '', /^task-[a-f0-9]{32}$/u);
	assert.equal(taskA.branch, taskB.branch);
	assert.notEqual(taskA.branch, 'conv-fork-a');
	assert.notEqual(taskA.branch, branchConversationId);
	assert.equal(taskA.sourceVersion, taskB.sourceVersion);
	assert.equal(evidenceKey(taskA), evidenceKey(taskB));
	assert.equal(independentSourceKey(taskA), independentSourceKey(taskB));
	assert.equal((await checkConversationSource(conversations, taskA)).valid, true);
	assert.equal((await checkConversationSource(conversations, taskB)).valid, true);

	const firstA = await createConversationSourceRef(conversations, { kind: 'message', conversationId: 'conv-fork-a', taskId });
	const firstB = await createConversationSourceRef(conversations, { kind: 'message', conversationId: branchConversationId, taskId });
	assert.equal(firstA.messageId, undefined);
	assert.equal(firstA.branch, taskA.branch);
	assert.equal(firstB.branch, taskB.branch);
	assert.equal(firstA.sourceVersion, firstB.sourceVersion);
	assert.equal(evidenceKey(firstA), evidenceKey(firstB));

	const messageA1 = await createConversationSourceRef(conversations, { kind: 'message', conversationId: 'conv-fork-a', taskId, messageId: 'assistant-one' });
	const messageA2 = await createConversationSourceRef(conversations, { kind: 'message', conversationId: 'conv-fork-a', taskId, messageId: 'assistant-two' });
	const messageB1 = await createConversationSourceRef(conversations, { kind: 'message', conversationId: branchConversationId, taskId, messageId: 'assistant-one' });
	assert.equal(messageA1.branch, taskA.branch);
	assert.equal(messageB1.branch, taskB.branch);
	assert.equal(messageA1.sourceVersion, messageB1.sourceVersion);
	assert.notEqual(messageA1.sourceVersion, messageA2.sourceVersion);
	assert.notEqual(evidenceKey(messageA1), evidenceKey(messageA2));
	assert.equal(evidenceKey(messageA1), evidenceKey(messageB1));
	for (const ref of [firstA, firstB, messageA1, messageA2, messageB1]) {
		assert.equal((await checkConversationSource(conversations, ref)).valid, true);
	}

	const host = memoryDrive();
	const store = await openMemoryStore({ drive: host.drive, journal: host.journal, workspacePath: '/工作区/甲' });
	const deduped = await store.save({ ...baseInput('experience', '同一任务去重'), sources: [taskA, taskB] });
	assert.equal(deduped.evidence.length, 1);
	assert.equal(independentSourceCount(deduped.evidence), 1);
	const saved = await store.save({ ...baseInput('experience', '分叉任务经验'), sources: [taskA] });
	await store.purge(saved.id);
	await rejectsMemory(store.save({ ...baseInput('experience', '分叉任务同源复活'), sources: [taskB] }), 'resurrection');
	const firstSaved = await store.save({ ...baseInput('experience', '分叉首条指令经验'), sources: [firstA] });
	await store.purge(firstSaved.id);
	await rejectsMemory(store.save({ ...baseInput('experience', '分叉首条指令复活'), sources: [firstB] }), 'resurrection');
	const messageSaved = await store.save({ ...baseInput('experience', '分叉消息经验'), sources: [messageA1] });
	await store.purge(messageSaved.id);
	await rejectsMemory(store.save({ ...baseInput('experience', '分叉消息同源复活'), sources: [messageB1] }), 'resurrection');
});

void test('停用仅允许 active，恢复不会绕过被取代、待确认与核心改动验证', async () => {
	const host = memoryDrive();
	const store = await openMemoryStore({ drive: host.drive, journal: host.journal, workspacePath: '/工作区/甲' });
	const active = await store.save({ ...baseInput('experience', '正常停用恢复'), sources: [source('d1')] });
	await store.disable(active.id);
	await rejectsMemory(store.disable(active.id), 'invalid-transition');
	const restoredActive = await store.restore(active.id);
	assert.equal(restoredActive.status, 'active');

	const oldEntry = await store.save({ ...baseInput('experience', '旧经验'), sources: [source('d2')] });
	const newEntry = await store.save({ ...baseInput('experience', '新经验'), sources: [source('d3')] });
	await store.supersede(oldEntry.id, newEntry.id);
	await rejectsMemory(store.disable(oldEntry.id), 'invalid-transition');

	const legacy = await store.save({ ...baseInput('experience', '手动取代停用'), sources: [source('d4')] });
	await store.disable(legacy.id);
	const legacyParsed = parseMemoryMarkdown(host.files.get(legacy.path)!, 1);
	assert.ok(legacyParsed);
	host.files.set(legacy.path, serializeMemoryMarkdown({ ...legacyParsed, supersededBy: newEntry.id }));
	await store.refresh();
	const restoredLegacy = await store.restore(legacy.id);
	assert.notEqual(restoredLegacy.status, 'active');
	assert.equal(restoredLegacy.status, 'superseded');

	const candidate = await store.save({ ...baseInput('experience', '待确认候选'), status: 'pending', sources: [source('d5')] });
	await rejectsMemory(store.disable(candidate.id), 'invalid-transition');
	const pendingValidation = await store.save({ ...baseInput('experience', '待验证'), status: 'pending-validation', sources: [source('d6')] });
	await rejectsMemory(store.disable(pendingValidation.id), 'invalid-transition');
	const candidateWithRef = await store.save({ ...baseInput('experience', '被取代候选'), status: 'pending', sources: [source('d10')] });
	const candidateParsed = parseMemoryMarkdown(host.files.get(candidateWithRef.path)!, 1);
	assert.ok(candidateParsed);
	host.files.set(candidateWithRef.path, serializeMemoryMarkdown({ ...candidateParsed, supersededBy: newEntry.id }));
	await store.refresh();
	await rejectsMemory(store.confirm(candidateWithRef.id), 'invalid-transition');

	const edited = await store.save({ ...baseInput('experience', '停用后改核心'), sources: [source('d7')] });
	await store.disable(edited.id);
	const editedRaw = host.files.get(edited.path)!;
	host.files.set(edited.path, editedRaw.replace('这样能成功', '停用后改了成功方法'));
	await store.refresh();
	const restoredEdited = await store.restore(edited.id);
	assert.equal(restoredEdited.status, 'pending-validation');
	assert.equal(restoredEdited.experience.success, '停用后改了成功方法');

	const persisted = await store.save({ ...baseInput('experience', '停用改核心后重启'), sources: [source('d8')] });
	await store.disable(persisted.id);
	host.files.set(persisted.path, host.files.get(persisted.path)!.replace('这样能成功', '重启前改核心'));
	await store.refresh();
	const reopened = await openMemoryStore({ drive: host.drive, journal: host.journal, workspacePath: '/工作区/甲' });
	const restoredReopened = await reopened.restore(persisted.id);
	assert.equal(restoredReopened.status, 'pending-validation');

	const manual = await store.save({ ...baseInput('experience', '手动停用状态'), status: 'pending', sources: [source('d11')] });
	const manualParsed = parseMemoryMarkdown(host.files.get(manual.path)!, 1);
	assert.ok(manualParsed);
	host.files.set(manual.path, serializeMemoryMarkdown({ ...manualParsed, status: 'disabled' }));
	await store.refresh();
	const restoredManual = await store.restore(manual.id);
	assert.notEqual(restoredManual.status, 'active');
	assert.equal(restoredManual.status, 'pending-validation');

	const apiEdited = await store.save({ ...baseInput('experience', '停用API改核心'), sources: [source('d9')] });
	await store.disable(apiEdited.id);
	const updatedApi = await store.update(apiEdited.id, { experience: { success: 'API改核心' } });
	assert.equal(updatedApi.status, 'disabled');
	const restoredApi = await store.restore(apiEdited.id);
	assert.equal(restoredApi.status, 'pending-validation');
});

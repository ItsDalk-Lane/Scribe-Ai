import { seedPreviousActiveImport } from './s5Fix3ImportFixture';
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, writeFile, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { makeService, ownerContext, tempVault, TEST_OWNER } from './fixtures';
import { serializeMemoryMarkdown, type MemoryEntryContent } from '../../memory/markdown';
import { DEFAULT_MEMORY_ROOT, memoryEntryPath, workspaceScopeId } from '../../memory/paths';
import type { MemoryV2Context } from '../types';

/** S5-FIX1 旧库预览与确认导入红绿回归：根目录覆盖、身份归属、遗留状态、单次预览绑定与撤销闭环。 */

function oldEntry(overrides: Partial<MemoryEntryContent> & { id: string; category: MemoryEntryContent['category']; scope: MemoryEntryContent['scope'] }): MemoryEntryContent {
	return {
		version: 1, status: 'active', title: overrides.id, summary: '摘要 ' + overrides.id, tags: [], conditions: [],
		experience: { success: '', steps: [] }, failures: [], result: '', verification: '', evidence: [], supersedes: [],
		notes: '', createdAt: 1, updatedAt: 1, ...overrides,
	};
}

async function writeOldMarkdown(vault: string, root: string, entry: MemoryEntryContent): Promise<string> {
	const path = memoryEntryPath(root, entry.scope, entry.category, entry.id);
	const absolute = join(vault, path);
	await mkdir(join(absolute, '..'), { recursive: true });
	await writeFile(absolute, serializeMemoryMarkdown(entry), 'utf8');
	return absolute;
}

async function writeOldTopic(vault: string, scope: string, topic: string, summary: string, workspace?: string): Promise<string> {
	const dir = join(vault, '.scribe-ai', 'memory', scope);
	await mkdir(dir, { recursive: true });
	const absolute = join(dir, topic + '.txt');
	const header = JSON.stringify({ topic, summary, updatedAt: '2026-06-03T00:00:00.000Z', ...(workspace ? { workspace } : {}) });
	await writeFile(absolute, header + '\n正文 ' + topic, 'utf8');
	return absolute;
}

async function writeJournal(vault: string, root: string, state: Record<string, unknown>): Promise<void> {
	const dir = join(vault, '.scribe-ai', 'long-term-memory');
	await mkdir(dir, { recursive: true });
	const { sha256 } = await import('../scope');
	const file = root === DEFAULT_MEMORY_ROOT ? 'state.json' : `state-${sha256(root).slice(0, 16)}.json`;
	await writeFile(join(dir, file), JSON.stringify({ version: 1, revision: 1, entries: {}, tombstones: {}, exclusions: {}, undo: [], ...state }), 'utf8');
}

async function setup(t: Parameters<typeof makeService>[0]) {
	const vault = await tempVault(t);
	const service = makeService(t, vault, { conversations: undefined, authorizeSource: () => ({ allowed: true }) });
	await service.updateLibrarySettings(ownerContext(), { masterEnabled: true });
	const ctx: MemoryV2Context = { actor: TEST_OWNER, workspace: { mode: 'vault', path: vault } };
	return { vault, service, ctx };
}

void test('S5-FIX1-L01 指定自定义与历史根目录后仍覆盖默认目录', async t => {
	const { vault, service, ctx } = await setup(t);
	await writeOldMarkdown(vault, DEFAULT_MEMORY_ROOT, oldEntry({ id: 'pref-default', category: 'preference', scope: { kind: 'global' } }));
	await writeOldMarkdown(vault, '自定义记忆', oldEntry({ id: 'pref-custom', category: 'preference', scope: { kind: 'global' } }));
	await writeOldMarkdown(vault, '历史记忆', oldEntry({ id: 'pref-history', category: 'preference', scope: { kind: 'global' } }));
	const preview = await service.previewLegacyImport(ctx, { memoryRoot: '自定义记忆', memoryRoots: ['历史记忆'] });
	assert.equal(preview.items.some(item => item.title === 'pref-default'), true, '漏掉默认目录');
	assert.equal(preview.items.some(item => item.title === 'pref-custom'), true);
	assert.equal(preview.items.some(item => item.title === 'pref-history'), true);
	assert.equal(preview.counts.markdown, 3);
});

void test('S5-FIX1-L02 旧主题按真实身份归属识别：其他身份主题明确标注且不可导入', async t => {
	const { vault, service, ctx } = await setup(t);
	for (let index = 0; index < 105; index++) {
		await writeOldTopic(vault, TEST_OWNER, 'topic-' + index, '摘要 ' + index);
	}
	await writeOldTopic(vault, 'other-identity', 'foreign-topic', '其他身份摘要');
	const preview = await service.previewLegacyImport(ctx, {});
	const own = preview.items.filter(item => item.format === 'topic' && item.title.startsWith('topic-'));
	assert.equal(own.length, 105);
	const foreign = preview.items.filter(item => item.format === 'topic' && item.title === 'foreign-topic');
	assert.equal(foreign.length <= 1, true);
	if (foreign.length === 1) {
		assert.equal(foreign[0]!.reason, 'identity-mismatch', '其他身份主题未明确标注归属不符');
		assert.equal(foreign[0]!.status, 'pending');
	}
	assert.equal((preview.counts as unknown as { ownIdentityTopics?: number }).ownIdentityTopics, 105, '缺少按身份归属的完整数量');
	// 其他身份主题不得被导入为有效记录。
	const result = await service.confirmLegacyImport(ctx, {
		token: preview.token, selectedKeys: preview.items.map(item => item.legacyKey), confirmShared: true,
	});
	void result;
	const records = await service.listRecords(ctx, { includeForgotten: true });
	assert.equal(records.some(record => record.title === 'foreign-topic'), false, '其他身份主题被激活');
});

void test('S5-FIX1-L03 旧日志遗留状态只读识别：删除、排除、未恢复事务、已取代与无依据经验不得激活', async t => {
	const { vault, service, ctx } = await setup(t);
	const wsId = workspaceScopeId('/tmp/fictional-workspace');
	const binding = await service.resolveWorkspace({ mode: 'vault', path: vault });
	await writeOldMarkdown(vault, DEFAULT_MEMORY_ROOT, oldEntry({ id: 'tomb-1', category: 'preference', scope: { kind: 'global' } }));
	await writeOldMarkdown(vault, DEFAULT_MEMORY_ROOT, oldEntry({ id: 'excl-1', category: 'preference', scope: { kind: 'global' } }));
	await writeOldMarkdown(vault, DEFAULT_MEMORY_ROOT, oldEntry({ id: 'pend-1', category: 'preference', scope: { kind: 'global' } }));
	await writeOldMarkdown(vault, DEFAULT_MEMORY_ROOT, oldEntry({ id: 'superseded-1', category: 'decision', scope: { kind: 'workspace', workspaceId: wsId }, status: 'superseded' }));
	await writeOldMarkdown(vault, DEFAULT_MEMORY_ROOT, oldEntry({
		id: 'exp-noverify', category: 'experience', scope: { kind: 'workspace', workspaceId: wsId },
		experience: { success: '成功', steps: ['步骤一'] }, result: '', verification: '',
	}));
	await writeJournal(vault, DEFAULT_MEMORY_ROOT, {
		tombstones: { 'tomb-1': { id: 'tomb-1', path: 'x', sources: [], deletedAt: 5, reason: 'deleted' } },
		exclusions: { 'excl-1': { entryId: 'excl-1', at: 5, reason: 'source-revoked' } },
		pending: { files: [], locationsBefore: {}, tombstonesBefore: {}, exclusionsBefore: {} },
	});
	const preview = await service.previewLegacyImport(ctx, { workspaceMapping: { [wsId]: binding.key } });
	const titles = preview.items.map(item => item.title);
	assert.equal(titles.includes('tomb-1'), false, '旧删除标记被复活');
	assert.equal(titles.includes('excl-1'), false, '旧排除记录被复活');
	assert.equal(titles.includes('superseded-1'), false, '已取代项被当成有效');
	const pending = preview.items.find(item => item.title === 'pend-1');
	assert.ok(pending);
	assert.equal(pending.status, 'pending', '未恢复事务项被激活');
	const experience = preview.items.find(item => item.title === 'exp-noverify');
	assert.ok(experience);
	assert.notEqual(experience.status, 'active', '无依据经验被激活');
	const result = await service.confirmLegacyImport(ctx, {
		token: preview.token, selectedKeys: preview.items.map(item => item.legacyKey),
		workspaceMapping: { [wsId]: binding.key }, confirmShared: true,
	});
	void result;
	const records = await service.listRecords(ctx, {});
	assert.equal(records.some(record => record.title === 'tomb-1' || record.title === 'excl-1' || record.title === 'superseded-1'), false);
	assert.equal(records.some(record => record.kind === 'experience' && record.evidenceKind === 'verified'), false, '无依据经验升级为已验证');
});

void test('S5-FIX1-L04 来源性质分开保留；经验步骤与失败边界不得丢失', async t => {
	const { vault, service, ctx } = await setup(t);
	const wsId = workspaceScopeId('/tmp/fictional-workspace');
	const binding = await service.resolveWorkspace({ mode: 'vault', path: vault });
	await writeOldMarkdown(vault, DEFAULT_MEMORY_ROOT, oldEntry({
		id: 'exp-full', category: 'experience', scope: { kind: 'workspace', workspaceId: wsId },
		experience: { success: '复验通过', steps: ['校验清单', '补齐缺页'] },
		failures: ['超时情形未验证'], result: '复验通过', verification: '已核验',
		conditions: ['批量归档'], notes: '详细过程',
	}));
	const preview = await service.previewLegacyImport(ctx, { workspaceMapping: { [wsId]: binding.key } });
	const item = preview.items.find(entry => entry.title === 'exp-full')!;
	assert.ok(item);
	assert.equal(item.body.includes('校验清单'), true, '经验步骤缺失');
	assert.equal(item.body.includes('超时情形未验证'), true, '失败边界缺失');
	assert.equal(item.conditions.includes('批量归档'), true);
	const result = await service.confirmLegacyImport(ctx, {
		token: preview.token, selectedKeys: [item.legacyKey], workspaceMapping: { [wsId]: binding.key }, confirmShared: true,
	});
	assert.equal(result.imported, 1);
	const records = await service.listRecords(ctx, {});
	const record = records.find(entry => entry.title === 'exp-full')!;
	assert.ok(record);
	assert.equal(record.body.includes('校验清单'), true);
	assert.equal(record.body.includes('超时情形未验证'), true);
	// 旧导入来源不得伪装成用户直接录入。
	const sources = await service.listSources(ctx, record.id);
	assert.equal(sources.length >= 1, true);
	assert.equal(sources.every(source => source.locator?.origin !== 'legacy-import'), false, '来源统一伪装为手写');
	assert.equal(sources.some(source => source.locator?.legacyKey === item.legacyKey), true);
});

void test('S5-FIX1-L05 确认绑定不可变一次性预览：换成未核验范围不得返回成功导入', async t => {
	const { vault, service, ctx } = await setup(t);
	const wsId = workspaceScopeId('/tmp/fictional-workspace');
	const binding = await service.resolveWorkspace({ mode: 'vault', path: vault });
	await writeOldMarkdown(vault, DEFAULT_MEMORY_ROOT, oldEntry({ id: 'dec-1', category: 'decision', scope: { kind: 'workspace', workspaceId: wsId } }));
	const preview = await service.previewLegacyImport(ctx, { workspaceMapping: { [wsId]: binding.key } });
	const key = preview.items[0]!.legacyKey;
	// 确认时换成未核验的范围映射。
	await assert.rejects(() => service.confirmLegacyImport(ctx, {
		token: preview.token, selectedKeys: [key], workspaceMapping: { [wsId]: 'ws-unverified' },
	}), '未核验范围仍返回成功导入');
	const records = await service.listRecords(ctx, {});
	assert.equal(records.length, 0);
	// 同一预览不得二次消费。
	const preview2 = await service.previewLegacyImport(ctx, { workspaceMapping: { [wsId]: binding.key } });
	const first = await service.confirmLegacyImport(ctx, { token: preview2.token, selectedKeys: [preview2.items[0]!.legacyKey], workspaceMapping: { [wsId]: binding.key } });
	assert.equal(first.imported, 1);
	await assert.rejects(() => service.confirmLegacyImport(ctx, { token: preview2.token, selectedKeys: [preview2.items[0]!.legacyKey], workspaceMapping: { [wsId]: binding.key } }));
});

void test('S5-FIX1-L06 预览后旧项被删除或改写：确认必须重新核验并拒绝', async t => {
	const { vault, service, ctx } = await setup(t);
	const file = await writeOldMarkdown(vault, DEFAULT_MEMORY_ROOT, oldEntry({ id: 'pref-1', category: 'preference', scope: { kind: 'global' }, summary: '原始内容' }));
	const preview = await service.previewLegacyImport(ctx, {});
	const key = preview.items[0]!.legacyKey;
	// 预览后把旧项改成已删除。
	await writeFile(file, serializeMemoryMarkdown(oldEntry({ id: 'pref-1', category: 'preference', scope: { kind: 'global' }, status: 'deleted' })), 'utf8');
	await assert.rejects(() => service.confirmLegacyImport(ctx, { token: preview.token, selectedKeys: [key], confirmShared: true }), '预览后旧项已删除仍生效');
	assert.equal((await service.listRecords(ctx, {})).length, 0);
	// 预览后改写正文：内容版本变化必须拒绝。
	const file2 = await writeOldMarkdown(vault, DEFAULT_MEMORY_ROOT, oldEntry({ id: 'pref-2', category: 'preference', scope: { kind: 'global' }, summary: '原始内容二' }));
	const preview2 = await service.previewLegacyImport(ctx, {});
	const key2 = preview2.items.find(item => item.title === 'pref-2')!.legacyKey;
	await writeFile(file2, serializeMemoryMarkdown(oldEntry({ id: 'pref-2', category: 'preference', scope: { kind: 'global' }, summary: '改写后的内容' })), 'utf8');
	await assert.rejects(() => service.confirmLegacyImport(ctx, { token: preview2.token, selectedKeys: [key2], confirmShared: true }), '预览后内容版本变化仍生效');
});

void test('S5-FIX1-L07 同一身份与版本复制到两个旧根目录只产生一条导入', async t => {
	const { vault, service, ctx } = await setup(t);
	const entry = oldEntry({ id: 'pref-dup', category: 'preference', scope: { kind: 'global' }, summary: '同一内容' });
	await writeOldMarkdown(vault, DEFAULT_MEMORY_ROOT, entry);
	await writeOldMarkdown(vault, '历史记忆', entry);
	const preview = await service.previewLegacyImport(ctx, { memoryRoots: ['历史记忆'] });
	const keys = preview.items.filter(item => item.title === 'pref-dup').map(item => item.legacyKey);
	assert.equal(keys.length, 2);
	const result = await service.confirmLegacyImport(ctx, { token: preview.token, selectedKeys: keys, confirmShared: true });
	assert.equal(result.imported, 1, '同一来源跨根目录产生两条导入');
	assert.equal(result.duplicates, 1);
	assert.equal((await service.listRecords(ctx, {})).length, 1);
});

void test('S5-FIX1-L08 同源新版进入差异预览，不与旧版并列有效', async t => {
	const { vault, service, ctx } = await setup(t);
	const file = await writeOldMarkdown(vault, DEFAULT_MEMORY_ROOT, oldEntry({ id: 'pref-v', category: 'preference', scope: { kind: 'global' }, summary: '第一版' }));
	const preview = await service.previewLegacyImport(ctx, {});
	const first = await service.confirmLegacyImport(ctx, { token: preview.token, selectedKeys: [preview.items[0]!.legacyKey], confirmShared: true });
	assert.equal(first.imported, 1);
	await writeFile(file, serializeMemoryMarkdown(oldEntry({ id: 'pref-v', category: 'preference', scope: { kind: 'global' }, summary: '第二版', version: 2 })), 'utf8');
	const preview2 = await service.previewLegacyImport(ctx, {});
	const item = preview2.items.find(entry => entry.title === 'pref-v')!;
	assert.ok(item);
	assert.equal((item as unknown as { supersededRecordId?: string }).supersededRecordId !== undefined || item.reason === 'new-version-diff', true, '新版未走差异预览');
	const second = await service.confirmLegacyImport(ctx, { token: preview2.token, selectedKeys: [item.legacyKey], confirmShared: true });
	void second;
	const records = await service.listRecords(ctx, {});
	const active = records.filter(record => record.title === 'pref-v' && record.status === 'active');
	assert.equal(active.length <= 1, true, '新版与旧版并列有效');
});

void test('S5-FIX1-L09 撤销通过标准版本操作联动失效派生记录；重导按屏蔽处理', async t => {
	const { vault, service, ctx } = await setup(t);
	const wsId = workspaceScopeId('/tmp/fictional-workspace');
	const binding = await service.resolveWorkspace({ mode: 'vault', path: vault });
	await writeOldMarkdown(vault, DEFAULT_MEMORY_ROOT, oldEntry({ id: 'dec-u', category: 'decision', scope: { kind: 'workspace', workspaceId: wsId }, summary: '待撤销内容' }));
	const preview = await service.previewLegacyImport(ctx, { workspaceMapping: { [wsId]: binding.key } });
	const result = await service.confirmLegacyImport(ctx, { token: preview.token, selectedKeys: [preview.items[0]!.legacyKey], workspaceMapping: { [wsId]: binding.key } });
	assert.equal(result.imported, 1);
	const [pending] = await service.listRecords(ctx, {});
	assert.equal(pending!.status, 'pending');
	await seedPreviousActiveImport(service.dbPath, pending!.id);
	const record = (await service.listRecords(ctx, {}))[0]!;
	assert.equal(record.status, 'active');
	// 建立依赖该导入条目的派生视图。
	await service.createDerivedItem(ctx, { kind: 'wiki', scopeType: 'workspace', inputs: [{ recordId: record.id, version: 1 }], content: '派生正文' });
	const undo = await service.undoLegacyImport(ctx, result.batchId);
	assert.equal(undo.undone, 1);
	const sqlite = await import('../../knowledge/sqlite');
	const Sqlite = await sqlite.loadNodeSqlite();
	const handle = new Sqlite!.DatabaseSync(service.dbPath, { readOnly: true });
	const derived = handle.prepare("SELECT status FROM derived_items WHERE kind = 'wiki'").all() as { status: string }[];
	const versions = handle.prepare('SELECT status FROM record_versions WHERE record_id = ? ORDER BY version DESC').all(record.id) as { status: string }[];
	handle.close();
	assert.equal(derived.length, 1);
	assert.equal(derived.every(row => row.status === 'invalid'), true, '撤销后派生记录仍保留有效状态');
	assert.equal(versions[0]?.status, 'forgotten', '撤销未联动当前版本状态');
	// 重导同一来源必须按屏蔽处理，不复活。
	const preview2 = await service.previewLegacyImport(ctx, { workspaceMapping: { [wsId]: binding.key } });
	const again = await service.confirmLegacyImport(ctx, { token: preview2.token, selectedKeys: [preview2.items[0]!.legacyKey], workspaceMapping: { [wsId]: binding.key } });
	assert.equal(again.imported, 0, '撤销后重导仍复活');
	assert.equal((await service.listRecords(ctx, {})).length, 0);
});

void test('S5-FIX1-L10 批次中途失败无半批生效；根目录内混杂普通文件不受影响', async t => {
	const { vault, service, ctx } = await setup(t);
	await writeOldMarkdown(vault, DEFAULT_MEMORY_ROOT, oldEntry({ id: 'pref-a', category: 'preference', scope: { kind: 'global' }, summary: '甲' }));
	await writeOldMarkdown(vault, DEFAULT_MEMORY_ROOT, oldEntry({ id: 'pref-b', category: 'preference', scope: { kind: 'global' }, summary: '乙' }));
	await writeFile(join(vault, DEFAULT_MEMORY_ROOT, '普通笔记.md'), '# 普通笔记\n不是记忆', 'utf8');
	await writeFile(join(vault, DEFAULT_MEMORY_ROOT, '偏好', 'notes.txt'), '普通文本', 'utf8');
	const preview = await service.previewLegacyImport(ctx, {});
	assert.equal(preview.items.length, 2);
	assert.equal(preview.skipped.some(item => item.reason === 'not-memory-file'), true, '混杂普通文件未明确跳过');
	// 合成数据库错误：第二条写入触发失败，五张表均不得留下半批。
	const sqlite = await import('../../knowledge/sqlite');
	const Sqlite = await sqlite.loadNodeSqlite();
	const handle = new Sqlite!.DatabaseSync(service.dbPath);
	handle.exec("CREATE TRIGGER fail_second BEFORE INSERT ON record_versions WHEN NEW.title = 'pref-b' BEGIN SELECT RAISE(ABORT, 'synthetic-db-failure'); END;");
	handle.close();
	await assert.rejects(() => service.confirmLegacyImport(ctx, { token: preview.token, selectedKeys: preview.items.map(item => item.legacyKey), confirmShared: true }));
	const check = new Sqlite!.DatabaseSync(service.dbPath, { readOnly: true });
	const counts = ['records', 'record_versions', 'sources', 'import_batches', 'import_items', 'operations'].map(table => {
		const row = check.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number };
		return Number(row.c);
	});
	check.close();
	assert.deepEqual(counts, [0, 0, 0, 0, 0, 0], '批次中途失败留下半批');
	assert.equal(await readFile(join(vault, DEFAULT_MEMORY_ROOT, '普通笔记.md'), 'utf8'), '# 普通笔记\n不是记忆');
});

void test('S5-FIX1-L11 超过百条主题完整数量、明确未处理原因与范围隔离；无法反查的哈希目录要求映射或跳过', async t => {
	const { vault, service, ctx } = await setup(t);
	for (let index = 0; index < 130; index++) {
		await writeOldTopic(vault, TEST_OWNER, 'topic-' + index, '摘要 ' + index, '/tmp/fictional-' + (index % 3));
	}
	// 无法反查的哈希目录。
	await writeOldTopic(vault, 'ws-0123456789abcdef0123456789abcdef', 'hashed-topic', '哈希目录摘要');
	const preview = await service.previewLegacyImport(ctx, {});
	assert.equal(preview.counts.topics >= 130, true);
	assert.equal((preview.counts as unknown as { unprocessed?: number }).unprocessed !== undefined, true, '缺少明确未处理数量');
	const hashed = preview.items.find(item => item.title === 'hashed-topic');
	if (hashed) assert.equal(hashed.reason === 'workspace-unmapped' || hashed.reason === 'identity-mismatch', true, '无法反查的哈希目录未要求映射或跳过');
	const files = await readdir(join(vault, '.scribe-ai', 'memory', TEST_OWNER));
	assert.equal(files.length, 130, '旧主题文件被改写或删除');
	// 未提供映射时不得导入为有效工作区记录。
	const result = await service.confirmLegacyImport(ctx, { token: preview.token, selectedKeys: preview.items.map(item => item.legacyKey), confirmShared: true });
	assert.equal(result.imported, 0);
	assert.equal((await service.listRecords(ctx, {})).length, 0);
});
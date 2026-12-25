import { seedPreviousActiveImport } from './s5Fix3ImportFixture';
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { makeService, ownerContext, tempVault, TEST_OWNER } from './fixtures';
import { serializeMemoryMarkdown, parseMemoryMarkdown, type MemoryEntryContent } from '../../memory/markdown';
import { DEFAULT_MEMORY_ROOT, memoryEntryPath, workspaceScopeId } from '../../memory/paths';
import { tempDirectory, workspaceObject } from './fixtures';
import type { MemoryV2Context } from '../types';

/** S5-FIX2 组 14：确认前完整复核、差异定位、待确认不激活、跨批撤销恢复、屏蔽复审与映射不可变。 */

function oldEntry(id: string, summary: string, scope: MemoryEntryContent['scope'], overrides: Partial<MemoryEntryContent> = {}): MemoryEntryContent {
	return {
		version: 1, status: 'active', title: id, summary, tags: [], conditions: [],
		experience: { success: '', steps: [] }, failures: [], result: '', verification: '', evidence: [], supersedes: [],
		notes: '', createdAt: 1, updatedAt: 1, category: 'decision', scope, id, ...overrides,
	};
}

async function writeEntry(vault: string, entry: MemoryEntryContent): Promise<string> {
	const path = memoryEntryPath(DEFAULT_MEMORY_ROOT, entry.scope, entry.category, entry.id);
	const absolute = join(vault, path);
	await mkdir(join(absolute, '..'), { recursive: true });
	await writeFile(absolute, serializeMemoryMarkdown(entry), 'utf8');
	return absolute;
}

async function writeTopic(vault: string, topic: string, body: string): Promise<string> {
	const dir = join(vault, '.scribe-ai', 'memory', TEST_OWNER);
	await mkdir(dir, { recursive: true });
	const absolute = join(dir, topic + '.txt');
	const header = JSON.stringify({ topic, summary: '摘要 ' + topic, updatedAt: '2026-06-03T00:00:00.000Z' });
	await writeFile(absolute, header + '\n' + body, 'utf8');
	return absolute;
}

async function writeJournal(vault: string, state: Record<string, unknown>): Promise<void> {
	const dir = join(vault, '.scribe-ai', 'long-term-memory');
	await mkdir(dir, { recursive: true });
	await writeFile(join(dir, 'state.json'), JSON.stringify({ version: 1, revision: 1, entries: {}, tombstones: {}, exclusions: {}, undo: [], ...state }), 'utf8');
}

async function setup(t: Parameters<typeof makeService>[0]) {
	const vault = await tempVault(t);
	const service = makeService(t, vault, { conversations: undefined, authorizeSource: () => ({ allowed: true }), verifyWorkspace: () => true });
	await service.updateLibrarySettings(ownerContext(), { masterEnabled: true });
	const ctx: MemoryV2Context = { actor: TEST_OWNER, workspace: { mode: 'vault', path: vault } };
	const binding = await service.resolveWorkspace({ mode: 'vault', path: vault });
	const wsId = workspaceScopeId('/tmp/fictional-workspace');
	return { vault, service, ctx, binding, wsId, mapping: { [wsId]: binding.key } };
}

type S = Awaited<ReturnType<typeof setup>>;

async function importAll(s: S, preview: { token: string; items: { legacyKey: string }[] }, extra: Record<string, unknown> = {}) {
	return s.service.confirmLegacyImport(s.ctx, { token: preview.token, selectedKeys: preview.items.map(item => item.legacyKey), workspaceMapping: s.mapping, ...extra });
}

void test('S5-FIX2-P01 预览后旧主题正文变化：确认必须拒绝而不是按原正文导入', async t => {
	const s = await setup(t);
	const file = await writeTopic(s.vault, 'topic-change', '原始正文');
	const preview = await s.service.previewLegacyImport(s.ctx, {});
	await writeFile(file, JSON.stringify({ topic: 'topic-change', summary: '摘要 topic-change', updatedAt: '2026-06-03T00:00:00.000Z' }) + '\n被改写的正文', 'utf8');
	await assert.rejects(() => importAll(s, preview), '预览后主题正文变化仍按原正文导入');
});

void test('S5-FIX2-P02 预览后旧条目改为停用或待确认：不得导入为有效', async t => {
	const s = await setup(t);
	const entry = oldEntry('status-change', '原始摘要', { kind: 'workspace', workspaceId: s.wsId });
	const file = await writeEntry(s.vault, entry);
	const preview = await s.service.previewLegacyImport(s.ctx, { workspaceMapping: s.mapping });
	await writeFile(file, serializeMemoryMarkdown({ ...entry, status: 'disabled', version: 2 }), 'utf8');
	await assert.rejects(() => importAll(s, preview), '预览后停用仍导入为有效');
});

void test('S5-FIX2-P03 预览后旧库出现未完成事务：不得导入为有效', async t => {
	const s = await setup(t);
	await writeEntry(s.vault, oldEntry('pending-tx', '原始摘要', { kind: 'workspace', workspaceId: s.wsId }));
	const preview = await s.service.previewLegacyImport(s.ctx, { workspaceMapping: s.mapping });
	await writeJournal(s.vault, { pending: { id: 'op', at: 5, label: '未完成', kind: 'create', entryIds: ['pending-tx'], files: [], locationsBefore: {}, tombstonesBefore: {}, exclusionsBefore: {}, locationsAfter: {}, tombstonesAfter: {}, exclusionsAfter: {} } });
	await assert.rejects(() => importAll(s, preview), '预览后出现未完成事务仍导入为有效');
});

void test('S5-FIX2-P04 原条目没有变化再次预览：不得标为新版差异', async t => {
	const s = await setup(t);
	await writeEntry(s.vault, oldEntry('no-change', '原始摘要', { kind: 'workspace', workspaceId: s.wsId }));
	const first = await s.service.previewLegacyImport(s.ctx, { workspaceMapping: s.mapping });
	await importAll(s, first);
	const second = await s.service.previewLegacyImport(s.ctx, { workspaceMapping: s.mapping });
	const item = second.items.find(entry => entry.title === 'no-change')!;
	assert.ok(item);
	assert.notEqual(item.reason, 'new-version-diff', '没有变化再次预览被标为新版差异');
});

void test('S5-FIX2-P05 已导入有效项新版明确为待确认：第二版不得直接有效', async t => {
	const s = await setup(t);
	const entry = oldEntry('pending-version', '原始摘要', { kind: 'workspace', workspaceId: s.wsId });
	const file = await writeEntry(s.vault, entry);
	const first = await s.service.previewLegacyImport(s.ctx, { workspaceMapping: s.mapping });
	await importAll(s, first);
	const [initial] = await s.service.listRecords(s.ctx, {});
	await seedPreviousActiveImport(s.service.dbPath, initial!.id);
	assert.equal((await s.service.getRecord(s.ctx, initial!.id))?.status, 'active');
	await writeFile(file, serializeMemoryMarkdown({ ...entry, status: 'pending', summary: '新版摘要', version: 2 }), 'utf8');
	const second = await s.service.previewLegacyImport(s.ctx, { workspaceMapping: s.mapping });
	const item = second.items.find(entry => entry.title === 'pending-version')!;
	assert.equal(item.status, 'pending');
	await importAll(s, second);
	const records = await s.service.listRecords(s.ctx, {});
	const record = records.find(record => record.title === 'pending-version')!;
	assert.ok(record);
	assert.equal(record.version, 2);
	assert.equal(record.status, 'pending', '待确认第二版仍直接有效');
});

void test('S5-FIX2-P06 撤销第二批更新：按实际操作前后版本恢复第一批而不是误判人工保护', async t => {
	const s = await setup(t);
	const entry = oldEntry('undo-update', '第一批摘要', { kind: 'workspace', workspaceId: s.wsId });
	const file = await writeEntry(s.vault, entry);
	const first = await s.service.previewLegacyImport(s.ctx, { workspaceMapping: s.mapping });
	const batch1 = await importAll(s, first);
	await writeFile(file, serializeMemoryMarkdown({ ...entry, summary: '第二批摘要', version: 2 }), 'utf8');
	const second = await s.service.previewLegacyImport(s.ctx, { workspaceMapping: s.mapping });
	const batch2 = await importAll(s, second);
	const undone = await s.service.undoLegacyImport(s.ctx, batch2.batchId);
	assert.equal(undone.undone, 1, '撤销第二批更新被误判为人工保护');
	const records = await s.service.listRecords(s.ctx, {});
	const record = records.find(record => record.title === 'undo-update')!;
	// 主规格 1.5 要求用新版本恢复旧内容，不可倒退、删除或复用版本号。
	assert.equal(record.version, 3, '撤销应在第三版恢复第一批内容');
	assert.equal(record.summary, '第一批摘要');
	assert.equal(record.status, 'pending', '第一批来源不明，恢复后同样应待确认');
	void batch1;
});

void test('S5-FIX2-P07 第一批撤销后同一旧身份更改正文重导：进入明确审核而不是重新生效', async t => {
	const s = await setup(t);
	const entry = oldEntry('undo-reimport', '第一批摘要', { kind: 'workspace', workspaceId: s.wsId });
	const file = await writeEntry(s.vault, entry);
	const first = await s.service.previewLegacyImport(s.ctx, { workspaceMapping: s.mapping });
	const batch1 = await importAll(s, first);
	await s.service.undoLegacyImport(s.ctx, batch1.batchId);
	await writeFile(file, serializeMemoryMarkdown({ ...entry, summary: '更改后的正文', version: 2 }), 'utf8');
	const second = await s.service.previewLegacyImport(s.ctx, { workspaceMapping: s.mapping });
	await importAll(s, second);
	const records = await s.service.listRecords(s.ctx, {});
	const active = records.filter(record => record.title === 'undo-reimport' && record.status === 'active');
	assert.equal(active.length, 0, '撤销后同源新版重新生成有效记录');
	const pending = records.filter(record => record.title === 'undo-reimport' && record.status === 'pending');
	assert.equal(pending.length >= 1, true, '同源新版未进入明确审核');
});

void test('S5-FIX2-P08 第二批选择另一个已核验工作区：不得更新原工作区旧记录', async t => {
	const s = await setup(t);
	const entry = oldEntry('cross-ws', '原始摘要', { kind: 'workspace', workspaceId: s.wsId });
	const file = await writeEntry(s.vault, entry);
	const first = await s.service.previewLegacyImport(s.ctx, { workspaceMapping: s.mapping });
	await importAll(s, first);
	const dir = await tempDirectory(t);
	const otherBinding = await s.service.resolveWorkspace(workspaceObject(dir));
	// 先让另一个工作区成为已核验登记工作区。
	await s.service.createRecord({ actor: TEST_OWNER, entry: 'agent', workspace: workspaceObject(dir) }, { summary: '另一工作区记录。', kind: 'cognition', scopeType: 'workspace' });
	await writeFile(file, serializeMemoryMarkdown({ ...entry, summary: '第二批摘要', version: 2 }), 'utf8');
	const second = await s.service.previewLegacyImport(s.ctx, { workspaceMapping: { [s.wsId]: otherBinding.key } });
	await assert.rejects(
		() => s.service.confirmLegacyImport(s.ctx, { token: second.token, selectedKeys: second.items.map(item => item.legacyKey), workspaceMapping: { [s.wsId]: otherBinding.key } }),
		'第二批用另一个工作区映射更新了原工作区旧记录',
	);
	const records = await s.service.listRecords(s.ctx, {});
	const record = records.find(record => record.title === 'cross-ws')!;
	assert.equal(record.summary, '原始摘要', '原工作区记录被跨范围更新');
});

void test('S5-FIX2-P09 用户手工更正后再导入旧来源新版：不得并列有效，进入审核', async t => {
	const s = await setup(t);
	const entry = oldEntry('manual-protect', '原始摘要', { kind: 'workspace', workspaceId: s.wsId });
	const file = await writeEntry(s.vault, entry);
	const first = await s.service.previewLegacyImport(s.ctx, { workspaceMapping: s.mapping });
	await importAll(s, first);
	const records = await s.service.listRecords(s.ctx, {});
	const record = records.find(record => record.title === 'manual-protect')!;
	await seedPreviousActiveImport(s.service.dbPath, record.id);
	await s.service.correctRecord(s.ctx, { id: record.id, expectedVersion: record.version, summary: '用户手工更正。' });
	await writeFile(file, serializeMemoryMarkdown({ ...entry, summary: '旧来源新版', version: 2 }), 'utf8');
	const second = await s.service.previewLegacyImport(s.ctx, { workspaceMapping: s.mapping });
	await importAll(s, second);
	const all = await s.service.listRecords(s.ctx, {});
	const active = all.filter(record => record.title === 'manual-protect' && record.status === 'active');
	assert.equal(active.length, 1, '人工记录与新导入记录并列有效');
	assert.equal(active[0]!.summary, '用户手工更正。', '人工更正被覆盖');
	const pending = all.filter(record => record.title === 'manual-protect' && record.status === 'pending');
	assert.equal(pending.length >= 1, true, '旧来源新版未进入审核');
	void readFile;
	void parseMemoryMarkdown;
});
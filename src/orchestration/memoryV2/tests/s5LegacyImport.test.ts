import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { makeService, ownerContext, tempVault, TEST_OWNER } from './fixtures';
import { serializeMemoryMarkdown, type MemoryEntryContent } from '../../memory/markdown';
import { memoryEntryPath, workspaceScopeId } from '../../memory/paths';
import type { MemoryV2Context } from '../types';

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

async function setup(t: Parameters<typeof makeService>[0]) {
	const vault = await tempVault(t);
	const service = makeService(t, vault, { conversations: undefined, authorizeSource: () => ({ allowed: true }) });
	await service.updateLibrarySettings(ownerContext(), { masterEnabled: true });
	const ctx: MemoryV2Context = { actor: TEST_OWNER, workspace: { mode: 'vault', path: vault } };
	return { vault, service, ctx };
}

void test('S5-IMPORT M20：新装空库预览不扫描旧对话，无旧文件时为零', async t => {
	const { service, ctx } = await setup(t);
	const preview = await service.previewLegacyImport(ctx, {});
	assert.equal(preview.counts.total, 0);
	assert.equal(preview.items.length, 0);
});

void test('S5-IMPORT M20：旧三类与旧主题只读预览，普通文件不受影响，旧文件摘要不变', async t => {
	const { vault, service, ctx } = await setup(t);
	const wsId = workspaceScopeId('/tmp/some-workspace');
	await writeOldMarkdown(vault, 'Scribe 记忆', oldEntry({ id: 'pref-1', category: 'preference', scope: { kind: 'global' }, summary: '偏好内容' }));
	await writeOldMarkdown(vault, 'Scribe 记忆', oldEntry({ id: 'dec-1', category: 'decision', scope: { kind: 'workspace', workspaceId: wsId }, summary: '决定内容' }));
	await writeOldMarkdown(vault, 'Scribe 记忆', oldEntry({ id: 'exp-1', category: 'experience', scope: { kind: 'workspace', workspaceId: wsId }, status: 'pending-validation', summary: '经验内容' }));
	// 旧主题文件名按真实旧格式为小写 ASCII 短标识；中文标题保存在正文头部。
	const topicFile = await writeOldTopic(vault, TEST_OWNER, 'archive', '归档主题摘要');
	// 普通笔记文件不应被识别。
	await writeFile(join(vault, '普通笔记.md'), '# 普通笔记\n不是记忆', 'utf8');
	const before = await readFile(topicFile, 'utf8');
	const preview = await service.previewLegacyImport(ctx, {});
	assert.equal(preview.counts.markdown, 3);
	assert.equal(preview.counts.topics, 1);
	assert.equal(preview.items.length, 4);
	// 偏好进入待确认（个人共享需确认）。
	const pref = preview.items.find(item => item.category === 'preference')!;
	assert.equal(pref.scopeType, 'personal');
	assert.equal(pref.status, 'pending');
	// 旧文件未被改写。
	assert.equal(await readFile(topicFile, 'utf8'), before);
	assert.equal(await readFile(join(vault, '普通笔记.md'), 'utf8'), '# 普通笔记\n不是记忆');
});

void test('S5-IMPORT M20：旧主题超过 100 份全部列出，不以首批为全部', async t => {
	const { vault, service, ctx } = await setup(t);
	for (let index = 0; index < 130; index++) {
		await writeOldTopic(vault, TEST_OWNER, 'topic-' + index, '摘要 ' + index);
	}
	const preview = await service.previewLegacyImport(ctx, {});
	assert.equal(preview.counts.topics, 130);
	assert.equal(preview.items.filter(item => item.format === 'topic').length, 130);
});

void test('S5-IMPORT M20：批次导入原子提交，重复跨批去重，未确认共享与未映射工作区跳过', async t => {
	const { vault, service, ctx } = await setup(t);
	const wsId = workspaceScopeId('/tmp/some-workspace');
	const binding = await service.resolveWorkspace({ mode: 'vault', path: vault });
	await writeOldMarkdown(vault, 'Scribe 记忆', oldEntry({ id: 'pref-1', category: 'preference', scope: { kind: 'global' } }));
	await writeOldMarkdown(vault, 'Scribe 记忆', oldEntry({ id: 'dec-1', category: 'decision', scope: { kind: 'workspace', workspaceId: wsId } }));
	const preview = await service.previewLegacyImport(ctx, {});
	const keys = preview.items.map(item => item.legacyKey);
	// 未确认共享、未提供工作区映射：全部跳过，无半批。
	const first = await service.confirmLegacyImport(ctx, { token: preview.token, selectedKeys: keys });
	assert.equal(first.imported, 0);
	assert.equal(first.skipped >= 2, true);
	// 重新预览并确认共享 + 工作区映射。
	const preview2 = await service.previewLegacyImport(ctx, { workspaceMapping: { [wsId]: binding.key } });
	const keys2 = preview2.items.map(item => item.legacyKey);
	const second = await service.confirmLegacyImport(ctx, { token: preview2.token, selectedKeys: keys2, workspaceMapping: { [wsId]: binding.key }, confirmShared: true });
	assert.equal(second.imported, 2);
	// 跨批重复导入同一来源不制造新副本。
	const preview3 = await service.previewLegacyImport(ctx, { workspaceMapping: { [wsId]: binding.key } });
	const third = await service.confirmLegacyImport(ctx, { token: preview3.token, selectedKeys: preview3.items.map(item => item.legacyKey), workspaceMapping: { [wsId]: binding.key }, confirmShared: true });
	assert.equal(third.imported, 0);
	assert.equal(third.duplicates, 2);
	const records = await service.listRecords(ctx, {});
	assert.equal(records.length, 2);
});

void test('S5-IMPORT M20：撤销批次只影响该批次，后续手工编辑受保护不被覆盖', async t => {
	const { vault, service, ctx } = await setup(t);
	await writeOldMarkdown(vault, 'Scribe 记忆', oldEntry({ id: 'pref-1', category: 'preference', scope: { kind: 'global' }, summary: '原始偏好' }));
	await writeOldMarkdown(vault, 'Scribe 记忆', oldEntry({ id: 'pref-2', category: 'preference', scope: { kind: 'global' }, summary: '另一偏好' }));
	const preview = await service.previewLegacyImport(ctx, {});
	const result = await service.confirmLegacyImport(ctx, { token: preview.token, selectedKeys: preview.items.map(item => item.legacyKey), confirmShared: true });
	assert.equal(result.imported, 2);
	const records = await service.listRecords(ctx, {});
	const edited = records.find(record => record.summary === '原始偏好')!;
	// 手工编辑其中一条（版本增加）。
	await service.correctRecord(ctx, { id: edited.id, expectedVersion: 1, summary: '手工修改后的偏好' });
	const undo = await service.undoLegacyImport(ctx, result.batchId);
	assert.equal(undo.undone, 1);
	assert.equal(undo.protected, 1);
	const after = await service.getRecord(ctx, edited.id);
	assert.equal(after!.summary, '手工修改后的偏好');
	assert.equal(after!.version, 2);
	assert.notEqual(after!.status, 'forgotten');
});

void test('S5-IMPORT M20：已删除不复活、停用不激活、待确认保持待确认', async t => {
	const { vault, service, ctx } = await setup(t);
	await writeOldMarkdown(vault, 'Scribe 记忆', oldEntry({ id: 'del-1', category: 'preference', scope: { kind: 'global' }, status: 'deleted' }));
	await writeOldMarkdown(vault, 'Scribe 记忆', oldEntry({ id: 'dis-1', category: 'preference', scope: { kind: 'global' }, status: 'disabled' }));
	await writeOldMarkdown(vault, 'Scribe 记忆', oldEntry({ id: 'pen-1', category: 'preference', scope: { kind: 'global' }, status: 'pending' }));
	const preview = await service.previewLegacyImport(ctx, {});
	// 已删除被跳过。
	assert.equal(preview.skipped.some(item => item.reason === 'deleted-or-invalid'), true);
	assert.equal(preview.items.some(item => item.title === 'del-1'), false);
	const dis = preview.items.find(item => item.title === 'dis-1')!;
	assert.equal(dis.status, 'disabled');
	const pen = preview.items.find(item => item.title === 'pen-1')!;
	assert.equal(pen.status, 'pending');
	const result = await service.confirmLegacyImport(ctx, { token: preview.token, selectedKeys: preview.items.map(item => item.legacyKey), confirmShared: true });
	// 停用项不导入为有效。
	assert.equal(result.skipped >= 1, true);
	const records = await service.listRecords(ctx, { includeForgotten: true });
	assert.equal(records.some(record => record.title === 'del-1'), false);
});

void test('S5-IMPORT M20/M23：总开关关闭时拒绝导入，不假保存', async t => {
	const { vault, service, ctx } = await setup(t);
	await service.updateLibrarySettings(ownerContext(), { masterEnabled: false });
	await writeOldMarkdown(vault, 'Scribe 记忆', oldEntry({ id: 'pref-1', category: 'preference', scope: { kind: 'global' } }));
	const preview = await service.previewLegacyImport(ctx, {});
	await assert.rejects(() => service.confirmLegacyImport(ctx, { token: preview.token, selectedKeys: preview.items.map(item => item.legacyKey), confirmShared: true }));
	const records = await service.listRecords(ctx, {});
	assert.equal(records.length, 0);
});
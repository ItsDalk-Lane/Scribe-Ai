import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { makeService, ownerContext, tempVault, TEST_OWNER } from './fixtures';
import { serializeMemoryMarkdown, type MemoryEntryContent } from '../../memory/markdown';
import { DEFAULT_MEMORY_ROOT, memoryEntryPath, workspaceScopeId } from '../../memory/paths';
import { evidenceKey } from '../../memory/sources';
import { openDb } from './s5Fix2Harness';
import type { MemoryV2Context } from '../types';

/** S5-FIX2 组 13：旧排除日志按真实来源证据键识别；未知状态隔离；无依据旧项不激活；预览不存可还原正文。 */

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

async function writeOldTopic(vault: string, scope: string, topic: string, summary: string): Promise<string> {
	const dir = join(vault, '.scribe-ai', 'memory', scope);
	await mkdir(dir, { recursive: true });
	const absolute = join(dir, topic + '.txt');
	const header = JSON.stringify({ topic, summary, updatedAt: '2026-06-03T00:00:00.000Z' });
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

void test('S5-FIX2-L01 旧排除日志按来源证据键保存：明确排除的来源不得预览为有效并导入', async t => {
	const { vault, service, ctx } = await setup(t);
	const source = { kind: 'task' as const, conversationId: 'conv-old', taskId: 'task-old', sourceVersion: 'version-1' };
	const key = evidenceKey(source);
	await writeOldMarkdown(vault, DEFAULT_MEMORY_ROOT, oldEntry({
		id: 'excl-real', category: 'decision', scope: { kind: 'workspace', workspaceId: workspaceScopeId('/tmp/fictional-workspace') },
		evidence: [{ id: key, source, active: true, addedAt: 1 }],
	}));
	await writeJournal(vault, DEFAULT_MEMORY_ROOT, { exclusions: { [key]: { entryId: 'excl-real', at: 5, reason: 'source-revoked' } } });
	const preview = await service.previewLegacyImport(ctx, {});
	assert.equal(preview.items.some(item => item.title === 'excl-real'), false, '按真实证据键排除的来源仍预览为有效');
	assert.equal(preview.skipped.some(item => item.reason === 'source-excluded'), true);
	const result = await service.confirmLegacyImport(ctx, { token: preview.token, selectedKeys: preview.items.map(item => item.legacyKey), confirmShared: true });
	void result;
	const records = await service.listRecords(ctx, { includeForgotten: true });
	assert.equal(records.some(record => record.title === 'excl-real'), false, '被排除来源成功导入');
});

void test('S5-FIX2-L02 旧状态文件版本无法识别：关联旧项隔离为待确认而不是按空状态激活', async t => {
	const { vault, service, ctx } = await setup(t);
	const wsId = workspaceScopeId('/tmp/fictional-workspace');
	const binding = await service.resolveWorkspace({ mode: 'vault', path: vault });
	await writeOldMarkdown(vault, DEFAULT_MEMORY_ROOT, oldEntry({ id: 'unknown-state', category: 'decision', scope: { kind: 'workspace', workspaceId: wsId } }));
	await writeJournal(vault, DEFAULT_MEMORY_ROOT, { version: 99 });
	const preview = await service.previewLegacyImport(ctx, { workspaceMapping: { [wsId]: binding.key } });
	const item = preview.items.find(entry => entry.title === 'unknown-state')!;
	assert.ok(item);
	assert.equal(item.status, 'pending', '未知状态版本按空状态继续，关联旧项被激活');
	assert.equal(item.reason, 'legacy-state-unknown');
});

void test('S5-FIX2-L03 来源未核验的旧决定与仅凭模型自称验证的旧经验不得进入有效状态', async t => {
	const { vault, service, ctx } = await setup(t);
	const wsId = workspaceScopeId('/tmp/fictional-workspace');
	const binding = await service.resolveWorkspace({ mode: 'vault', path: vault });
	await writeOldMarkdown(vault, DEFAULT_MEMORY_ROOT, oldEntry({
		id: 'decision-unverified', category: 'decision', scope: { kind: 'workspace', workspaceId: wsId },
		evidence: [{ id: 'e1', source: { kind: 'task', conversationId: 'conv-old', taskId: 'task-old', sourceVersion: 'v1' }, active: true, addedAt: 1 }],
	}));
	await writeOldMarkdown(vault, DEFAULT_MEMORY_ROOT, oldEntry({
		id: 'exp-model-claim', category: 'experience', scope: { kind: 'workspace', workspaceId: wsId },
		experience: { success: '成功', steps: ['步骤一'] }, verification: '模型称已验证',
	}));
	const preview = await service.previewLegacyImport(ctx, { workspaceMapping: { [wsId]: binding.key } });
	const decision = preview.items.find(item => item.title === 'decision-unverified')!;
	const experience = preview.items.find(item => item.title === 'exp-model-claim')!;
	assert.ok(decision && experience);
	assert.equal(decision.status, 'pending', '来源尚未核验的旧决定进入有效状态');
	assert.equal(experience.status, 'pending', '仅凭模型自称验证的旧经验进入有效状态');
});

void test('S5-FIX2-L04 其他身份主题不返回正文；预览持久化不保留可还原正文副本', async t => {
	const { vault, service, ctx } = await setup(t);
	await writeOldTopic(vault, TEST_OWNER, 'own-topic', '本身份摘要');
	await writeOldTopic(vault, 'other-identity', 'foreign-topic', '其他身份摘要');
	const preview = await service.previewLegacyImport(ctx, {});
	// 其他身份只显示数量和未处理原因，不返回主题标题、身份、路径、摘要或正文。
	assert.equal(preview.counts.topics, 2);
	assert.equal(preview.counts.ownIdentityTopics, 1);
	assert.equal(preview.counts.unprocessed, 1);
	assert.equal(preview.skipped.filter(item => item.reason === 'identity-mismatch').length, 1);
	assert.doesNotMatch(JSON.stringify(preview), /其他身份摘要|foreign-topic|other-identity/u);
	const handle = await openDb(service.dbPath);
	const row = handle.prepare('SELECT payload_json FROM import_previews WHERE token = ?').get(preview.token) as { payload_json: string };
	handle.close();
	assert.equal(row.payload_json.includes('正文 foreign-topic'), false, '数据库预览表保留其他身份完整内容');
	assert.equal(row.payload_json.includes('正文 own-topic'), false, '已确认预览持久化保留可还原正文副本');
	assert.equal(row.payload_json.includes('own-topic'), true, '预览持久化缺少必要定位');
	// 确认导入仍按真实文件内容成功。
	const result = await service.confirmLegacyImport(ctx, { token: preview.token, selectedKeys: preview.items.filter(item => item.reason !== 'identity-mismatch').map(item => item.legacyKey), confirmShared: true });
	assert.equal(result.imported >= 1, true, '剥离预览正文后确认导入失败');
});
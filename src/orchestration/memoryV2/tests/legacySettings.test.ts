import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { evaluateScopePath, scanKnowledgeScope } from '../../knowledge';
import { DEFAULT_MEMORY_ROOT, memoryIndexExclusion, normalizeWorkspacePath, shouldExcludeMemoryFromNoteIndex } from '../../settings/memoryPaths';
import { memoryRoots, normalizeMemorySettings } from '../../settings/legacyMemory';
import { normalizeSettings } from '../../settings/defaults';
import { includedNote } from '../../semantic/sourceIndex';
import { tempVault } from './fixtures';

void test('旧记忆开关默认关闭，非法值回退为关闭', () => {
	assert.deepEqual(normalizeSettings(null).memory, { enabled: false });
	assert.deepEqual(normalizeMemorySettings(undefined), { enabled: false });
	assert.deepEqual(normalizeMemorySettings({ enabled: 'true' }), { enabled: false });
	assert.deepEqual(normalizeMemorySettings({ enabled: true }), { enabled: true });
});

void test('旧复盘与召回配置保留原有缺省值、上下限和授权收窄规则', () => {
	const defaults = normalizeMemorySettings({ retrospective: null, recall: null });
	assert.deepEqual(defaults.retrospective, {
		enabled: false, authorized: false, model: null, paused: false, dailyLimit: 12, monthlyLimit: 120, maxInputBytes: 12_000,
	});
	assert.deepEqual(defaults.recall, { budgetTokens: 1_600, experienceBudgetTokens: 2_400, limit: 3 });
	const old = normalizeMemorySettings({
		retrospective: {
			enabled: true, authorized: true, model: { providerId: ' p ', model: ' m ' }, paused: 'yes',
			dailyLimit: 0, monthlyLimit: -2, maxInputBytes: 10,
		},
		recall: { budgetTokens: 30_000, experienceBudgetTokens: 0, limit: 99 },
	});
	assert.deepEqual(old.retrospective, {
		enabled: true, authorized: true, model: { providerId: 'p', model: 'm' }, paused: false,
		dailyLimit: 1, monthlyLimit: 1, maxInputBytes: 64,
	});
	assert.deepEqual(old.recall, { budgetTokens: 20_000, experienceBudgetTokens: 200, limit: 10 });
	const disabled = normalizeMemorySettings({
		retrospective: { enabled: false, authorized: true, model: { providerId: '', model: 'm' } },
		consolidation: { enabled: false, skillsEnabled: true },
	});
	assert.equal(disabled.retrospective?.authorized, false);
	assert.equal(disabled.retrospective?.model, null);
	assert.equal(disabled.consolidation?.skillsEnabled, false);
});

void test('旧目录历史在设置重载后仍完整排除，重复项和无效项不占用 100 个有效名额', () => {
	const history = Array.from({ length: 100 }, (_, index) => '资料/旧目录-' + index);
	const root = '资料/当前目录';
	const memory = normalizeMemorySettings({
		enabled: false, root, historicalRoots: [root, '../无效', history[0], ...history, '超出上限'],
	});
	const reloaded = normalizeSettings({ memory }).memory;
	assert.deepEqual(reloaded?.historicalRoots, history);
	const rules = memoryIndexExclusion({ memoryRoots: memoryRoots(reloaded) });
	for (const folder of [DEFAULT_MEMORY_ROOT, root, ...history]) {
		assert.equal(rules.isExcluded(folder + '/偏好/旧例.md'), true, folder);
	}
	assert.equal(rules.isExcluded('资料/旧目录-0副本/普通.md'), false);
});

void test('记忆目录被旧笔记索引与知识库范围共同拦截', async (t) => {
	assert.equal(includedNote('Scribe 记忆/偏好/条目.md', [], undefined), false);
	assert.equal(includedNote('.scribe-ai/long-term-memory/state.json', [], undefined), false);
	assert.equal(includedNote('普通笔记/索引.md', [], undefined), true);

	const root = await tempVault(t);
	await mkdir(join(root, 'Scribe 记忆', '偏好'), { recursive: true });
	await mkdir(join(root, '笔记'), { recursive: true });
	await writeFile(join(root, 'Scribe 记忆', '偏好', '条目.md'), '# 私密记忆');
	await writeFile(join(root, '笔记', '普通.md'), '# 普通笔记');
	const scan = await scanKnowledgeScope(root, { kind: 'vault' });
	assert.equal(scan.ok, true);
	if (!scan.ok) return;
	assert.deepEqual(scan.files.map(file => file.path), ['笔记/普通.md']);
	assert.equal(scan.skipped.find(item => item.path === 'Scribe 记忆')?.reason, 'excluded');
	const blocked = evaluateScopePath('Scribe 记忆/偏好/条目.md', { vaultRoot: root });
	assert.equal(blocked.allowed, false);
	assert.equal(blocked.reason, 'excluded');
	assert.equal(evaluateScopePath('笔记/普通.md', { vaultRoot: root }).allowed, true);
});

void test('旧设置往返保存保留原字段，当前与历史记忆目录统一排除出笔记与知识库范围', async (t) => {
	const settings = normalizeMemorySettings({
		enabled: true, root: '资料/记忆库', historicalRoots: ['旧记忆', '旧记忆', '../bad', '当前无关'],
		recall: { budgetTokens: 900, limit: 4 },
		retrospective: { enabled: true, authorized: true, dailyLimit: 7, monthlyLimit: 70, maxInputBytes: 2_000 },
		consolidation: { enabled: true, skillsEnabled: false },
	});
	assert.equal(settings.root, '资料/记忆库');
	assert.deepEqual(settings.historicalRoots, ['旧记忆', '当前无关']);
	assert.deepEqual(settings.recall, { budgetTokens: 900, experienceBudgetTokens: 2_400, limit: 4 });
	assert.equal(settings.retrospective?.dailyLimit, 7);
	assert.equal(settings.consolidation?.skillsEnabled, false);
	// 精简结构保持兼容：未保存的新字段不自动出现。
	assert.deepEqual(normalizeMemorySettings({ enabled: true }), { enabled: true });
	assert.deepEqual(normalizeMemorySettings({ recall: { budgetTokens: 10, limit: 99 } }).recall, { budgetTokens: 200, experienceBudgetTokens: 2_400, limit: 10 });

	assert.deepEqual(normalizeSettings({ memory: settings }).memory, settings);
	const roots = memoryRoots({ root: settings.root, historicalRoots: settings.historicalRoots });
	assert.ok(roots.includes(DEFAULT_MEMORY_ROOT));
	assert.ok(roots.includes('资料/记忆库'));
	assert.ok(roots.includes('旧记忆'));
	assert.ok(roots.includes('当前无关'));
	const rules = memoryIndexExclusion({ memoryRoots: roots });
	assert.ok(rules.excludeDirectories.includes('资料/记忆库'));
	assert.ok(rules.excludeDirectories.includes('旧记忆'));
	assert.equal(rules.isExcluded('资料/记忆库/偏好/a.md'), true);
	assert.equal(rules.isExcluded('旧记忆/工作区/a.md'), true);
	assert.equal(shouldExcludeMemoryFromNoteIndex('普通.md', { memoryRoots: roots }), false);

	const root = await tempVault(t);
	for (const [path, text] of [
		['普通笔记.md', '# 普通'],
		['资料/记忆库/偏好/新.md', '# 新记忆'],
		['旧记忆/笔记.md', '# 旧记忆'],
		[`${DEFAULT_MEMORY_ROOT}/旧.md`, '# 默认记忆'],
		['旧记忆副本/保留.md', '# 不应误排除'],
	] as const) {
		await mkdir(dirname(join(root, path)), { recursive: true });
		await writeFile(join(root, path), text);
	}
	const scan = await scanKnowledgeScope(root, { kind: 'vault' }, { memoryRoots: roots, configDir: '.test-config', pluginDataDir: '.scribe-ai' });
	assert.equal(scan.ok, true);
	if (!scan.ok) return;
	const included = scan.files.map(file => file.path);
	assert.ok(included.includes('普通笔记.md'));
	assert.ok(included.includes('旧记忆副本/保留.md'));
	assert.equal(included.includes('资料/记忆库/偏好/新.md'), false);
	assert.equal(included.includes('旧记忆/笔记.md'), false);
	assert.equal(included.includes(`${DEFAULT_MEMORY_ROOT}/旧.md`), false);
	const blocked = evaluateScopePath('旧记忆/笔记.md', { memoryRoots: roots, configDir: '.test-config', pluginDataDir: '.scribe-ai' });
	assert.equal(blocked.allowed, false);
	assert.equal(blocked.reason, 'excluded');
});

void test('知识库笔记索引排除判定覆盖记忆根目录、隐藏与私有元数据', () => {
	const privateDirectory = '.scribe-ai/long-term-memory';
	const root = 'Scribe 记忆/规则.md';
	assert.equal(shouldExcludeMemoryFromNoteIndex(root), true);
	assert.equal(shouldExcludeMemoryFromNoteIndex('Scribe 记忆'), true);
	assert.equal(shouldExcludeMemoryFromNoteIndex('Scribe 记忆/工作区/ws-0123456789abcdef0123456789abcdef/决定.md'), true);
	assert.equal(shouldExcludeMemoryFromNoteIndex(`${privateDirectory}/state.json`), true);
	assert.equal(shouldExcludeMemoryFromNoteIndex('.config/plugins/x.md'), true);
	assert.equal(shouldExcludeMemoryFromNoteIndex('普通笔记/索引.md'), false);
	assert.equal(shouldExcludeMemoryFromNoteIndex('Scribe 记忆副本/笔记.md'), false);
	assert.equal(shouldExcludeMemoryFromNoteIndex('../escape.md'), true);
	assert.equal(shouldExcludeMemoryFromNoteIndex('自定义记忆/条目.md', { memoryRoot: '自定义记忆' }), true);
	assert.equal(shouldExcludeMemoryFromNoteIndex('普通.md', { memoryRoot: '自定义记忆' }), false);
	const rules = memoryIndexExclusion({ memoryRoot: '自定义记忆' });
	assert.deepEqual(rules.excludeDirectories, ['自定义记忆', privateDirectory]);
	assert.equal(rules.isExcluded('自定义记忆/a.md'), true);
});

void test('工作区路径规范化保持跨平台一致，非法旧目录不参与知识库排除', () => {
	assert.equal(normalizeWorkspacePath('/a/b/'), '/a/b');
	assert.equal(normalizeWorkspacePath('c:\\vault\\work\\..\\notes\\'), 'C:/vault/notes');
	assert.equal(normalizeWorkspacePath('/vault/Cafe\u0301/'), '/vault/Café');
	assert.throws(() => normalizeWorkspacePath(''));
	assert.throws(() => normalizeWorkspacePath('bad\0path'));
	for (const root of ['../outside', '/absolute', 'C:\\vault', 'a//b', 'a/.hidden', 'a/CON', 'dir/aux.md', 'a/b.']) {
		const settings = normalizeMemorySettings({ root, historicalRoots: [root] });
		assert.equal(settings.root, undefined);
		assert.deepEqual(memoryRoots(settings), [DEFAULT_MEMORY_ROOT]);
	}
});

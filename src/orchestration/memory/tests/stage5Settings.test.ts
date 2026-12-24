import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { evaluateScopePath, scanKnowledgeScope } from '../../knowledge';
import { DEFAULT_MEMORY_ROOT, memoryIndexExclusion, shouldExcludeMemoryFromNoteIndex } from '../paths';
import { memoryRoots, normalizeMemoryRecallSettings, normalizeMemorySettings, updateMemoryConsolidationSettings, updateMemoryRecallSettings, updateMemoryRetrospectiveSettings } from '../settings';
import { createFileMemoryJournal } from '../journal';
import { createMemoryConsolidationTrigger } from '../consolidationTrigger';
import { createLongTermMemoryService } from '../runtime';
import { importLegacyTopics, previewLegacyTopics } from '../legacyImport';
import { tempVault } from './helpers';

void test('阶段5设置保留新字段，当前与历史记忆目录统一排除出笔记与知识库范围', async (t) => {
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
	assert.deepEqual(normalizeMemoryRecallSettings(undefined), { budgetTokens: 1_600, experienceBudgetTokens: 2_400, limit: 3 });
	assert.deepEqual(normalizeMemoryRecallSettings({ budgetTokens: 10, limit: 99 }), { budgetTokens: 200, experienceBudgetTokens: 2_400, limit: 10 });
	// 设置更新辅助保留其它字段；已授权时更换复盘模型立即撤权。
	const updatedRetro = updateMemoryRetrospectiveSettings(settings, { model: { providerId: 'p', model: 'm2' } });
	assert.equal(updatedRetro.retrospective?.authorized, false);
	assert.equal(updatedRetro.root, '资料/记忆库');
	assert.equal(updatedRetro.consolidation?.skillsEnabled, false);
	assert.deepEqual(updatedRetro.recall, { budgetTokens: 900, experienceBudgetTokens: 2_400, limit: 4 });
	const updatedAgain = updateMemoryRetrospectiveSettings(settings, { dailyLimit: 9 });
	assert.equal(updatedAgain.retrospective?.authorized, true, '未改变模型时保留授权');
	assert.equal(updateMemoryRecallSettings(settings, { limit: 5 }).recall?.limit, 5);
	assert.equal(updateMemoryRecallSettings(settings, { limit: 5 }).root, '资料/记忆库');
	assert.equal(updateMemoryConsolidationSettings(settings, { skillsEnabled: true }).consolidation?.skillsEnabled, true);
	assert.equal(updateMemoryConsolidationSettings(settings, { skillsEnabled: true }).retrospective?.authorized, true);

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

void test('自定义记忆根目录可动态切换：旧目录保留且不自动带入，目录日志与向量清理各自隔离', async (t) => {
	const root = await tempVault(t);
	let currentRoot = '记忆甲';
	const removedEvents: { workspacePath: string; entryIds: string[] }[] = [];
	const service = createLongTermMemoryService({
		vaultRoot: root,
		journal: memoryRoot => createFileMemoryJournal(root, memoryRoot),
		enabled: () => true,
		memoryRoot: () => currentRoot,
		configuredRoots: () => memoryRoots({ root: currentRoot, historicalRoots: [currentRoot === '记忆甲' ? '记忆乙' : '记忆甲'] }),
		recallSettings: () => ({ budgetTokens: 400, experienceBudgetTokens: 2_400, limit: 1 }),
		onMemoryRemoved: (event) => removedEvents.push(event),
	});
	const storeA = await service.storeFor(root);
	const saved = await storeA.save({ category: 'preference', title: '甲目录偏好', summary: '只存在于甲目录' });
	currentRoot = '记忆乙';
	const storeB = await service.storeFor(root);
	assert.equal((await storeB.list({ includeDeleted: true })).some(entry => entry.id === saved.id), false, '切换目录后不会自动带入旧记忆');
	const decisionB = await storeB.save({ category: 'decision', title: '乙目录决定', summary: '只在乙目录生效' });
	assert.ok(decisionB.path.startsWith('记忆乙/'));
	currentRoot = '记忆甲';
	const storeAAgain = await service.storeFor(root);
	assert.ok((await storeAAgain.get(saved.id))?.title === '甲目录偏好');
	assert.equal((await storeAAgain.list({ includeDeleted: true })).some(entry => entry.id === decisionB.id), false);
	const files = await readdir(join(root, '.scribe-ai', 'long-term-memory'));
	assert.equal(files.some(name => /^state-[a-f0-9]{16}\.json$/u.test(name)), true, '自定义目录使用独立日志');
	assert.ok(saved.path.startsWith('记忆甲/'));
	assert.ok(decisionB.path.startsWith('记忆乙/'));

	// 召回预算与条数生效。
	await storeAAgain.save({ category: 'preference', title: '长偏好', summary: '很长偏好的内容'.repeat(200) });
	await storeAAgain.save({ category: 'decision', title: '长决定', summary: '很长决定的内容'.repeat(200) });
	const run = service.createRun({ workspacePath: root, conversationId: 'conv-budget', taskId: 'task-budget' });
	assert.equal(run.maxRecallEntries(), 1);
	const resident = await run.resident();
	assert.ok(resident.text);
	const block = resident.text.split('\n\n').slice(1).join('\n\n');
	assert.ok(Buffer.byteLength(block, 'utf8') <= 401 * 2 + 200, '常驻块遵守自定义总预算（2 字节/token 估算）');
	run.dispose();

	// 删除与彻底清除都会通知后台整理清理与重算。
	const removable = await storeAAgain.save({ category: 'preference', title: '待删除', summary: '删除通知' });
	await storeAAgain.delete(removable.id);
	assert.equal(removedEvents.some(event => event.entryIds.includes(removable.id)), true);
	await storeAAgain.purge(removable.id);
	assert.equal(removedEvents.filter(event => event.entryIds.includes(removable.id)).length, 2);
	const triggerCalls: string[] = [];
	const trigger = createMemoryConsolidationTrigger({
		service: {
			run: async () => { triggerCalls.push('run'); return { workspacePath: '/ws', merged: [], suggestions: [], invalidated: [], revision: 0 }; },
			cleanup: async () => { triggerCalls.push('cleanup'); return { workspacePath: '/ws', removed: [], revision: 0 }; },
			reconcile: async () => { triggerCalls.push('reconcile'); return { workspacePath: '/ws', results: [], invalidated: [], revision: 0 }; },
		},
		schedule: task => task(),
	});
	trigger.notifyMemoryRemoved({ workspacePath: '/ws', entryIds: ['gone'] });
	await trigger.flush();
	assert.deepEqual(triggerCalls, ['cleanup', 'reconcile', 'run']);
	trigger.dispose();
	await service.pruneVectors();
	await delay(20);
	service.dispose();
});

void test('旧版主题文件只读预览，确认后导入为待确认记忆且重复导入跳过', async (t) => {
	const root = await tempVault(t);
	const scope = 'device-scope';
	const legacyDir = join(root, '.scribe-ai', 'memory', scope);
	await mkdir(legacyDir, { recursive: true });
	const alpha = JSON.stringify({ topic: 'alpha-topic', summary: '旧主题摘要', updatedAt: '2025-01-02T03:04:05.000Z' }) + '\n旧主题正文内容';
	const beta = JSON.stringify({ topic: 'beta-topic', summary: '项目旧主题', updatedAt: '2025-01-03T03:04:05.000Z', workspace: '/项目/乙' }) + '\n项目旧主题正文';
	await writeFile(join(legacyDir, 'alpha-topic.txt'), alpha);
	await writeFile(join(legacyDir, 'beta-topic.txt'), beta);
	await writeFile(join(legacyDir, 'broken.txt'), 'not-json');
	const scan = await previewLegacyTopics(root, scope);
	assert.equal(scan.topics.length, 2);
	assert.equal(scan.skipped, 1);
	const previewA = scan.topics.find(item => item.topic === 'alpha-topic')!;
	assert.equal(previewA.category, 'preference');
	assert.deepEqual(previewA.scope, { kind: 'global' });
	assert.match(previewA.entryId, /^legacy-[a-f0-9]{24}$/u);
	const previewB = scan.topics.find(item => item.topic === 'beta-topic')!;
	assert.equal(previewB.category, 'decision');
	assert.equal(previewB.workspacePath, '/项目/乙');
	// 预览不修改旧文件。
	assert.equal(await readFile(join(legacyDir, 'alpha-topic.txt'), 'utf8'), alpha);

	const service = createLongTermMemoryService({
		vaultRoot: root, journal: memoryRoot => createFileMemoryJournal(root, memoryRoot), enabled: () => true,
	});
	const result = await importLegacyTopics(workspacePath => service.storeFor(workspacePath), scan.topics, root);
	assert.deepEqual(result, { imported: 2, skipped: 0 });
	const store = await service.storeFor(root);
	const entries = await store.list({ includeDeleted: true, crossScope: true });
	assert.equal(entries.length, 2);
	const importedA = entries.find(entry => entry.title === 'alpha-topic')!;
	assert.equal(importedA.status, 'pending');
	assert.equal(importedA.summary, '旧主题摘要');
	assert.ok(importedA.notes.includes('旧主题正文内容'));
	assert.equal(await readFile(join(legacyDir, 'alpha-topic.txt'), 'utf8'), alpha, '导入后旧文件保持不动');
	const again = await importLegacyTopics(workspacePath => service.storeFor(workspacePath), scan.topics, root);
	assert.deepEqual(again, { imported: 0, skipped: 2 });
	service.dispose();
});

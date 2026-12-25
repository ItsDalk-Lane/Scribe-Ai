import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createRequire } from 'node:module';
import { MemoryV2Error } from '../types';
import { isEffectiveRecord } from '../rules';
import {
	makeService, ownerContext, seedConversation, tempVault, TEST_DEVICE,
} from './fixtures';

const nodeRequire = createRequire(join(process.cwd(), 'package.json'));
const { DatabaseSync } = nodeRequire('node:sqlite') as { DatabaseSync: new (path: string) => { exec(sql: string): void; close(): void } };

async function rejectsCode(promise: Promise<unknown>, code: MemoryV2Error['code']): Promise<MemoryV2Error> {
	let caught: unknown;
	try { await promise; } catch (error) { caught = error; }
	assert.ok(caught instanceof MemoryV2Error, `应抛出记忆 V2 错误，实际 ${String(caught)}`);
	assert.equal(caught.code, code, `期望错误码 ${code}，实际 ${caught.code}`);
	return caught;
}

async function enabledService(t: TestContext, vault: string, overrides: Parameters<typeof makeService>[2] = {}) {
	const service = makeService(t, vault, overrides);
	const ctx = ownerContext();
	await service.updateLibrarySettings(ctx, { masterEnabled: true });
	return { service, ctx };
}

void test('首启空库不创建文件；最小手工表单预览、确认与真实落盘读取', async t => {
	const vault = await tempVault(t);
	const service = makeService(t, vault);
	const ctx = ownerContext({ workspace: { mode: 'vault', path: vault } });
	const { readdir } = await import('node:fs/promises');
	assert.deepEqual(await readdir(vault), [], '首启空库不得提前创建文件');
	assert.equal((await service.status()).exists, false);
	assert.deepEqual(await service.listRecords(ctx), []);
	await service.updateLibrarySettings(ctx, { masterEnabled: true });
	const form = {
		kind: 'cognition' as const, summary: '发布前先运行全部测试。', body: '发布前先在完整测试集运行一遍，再打包。', conditions: '准备发布时',
		scopeType: 'workspace' as const, pinned: true,
	};
	const preview = await service.previewForm(ctx, form);
	assert.equal(preview.budget.resident.blockEnabled, true);
	assert.equal(preview.visibility.scopeType, 'workspace');
	assert.equal(preview.requiresConfirmation.pin, true);
	assert.ok(preview.shortText.includes('发布前先运行全部测试'));
	assert.ok(preview.budget.resident.usedTokens > 0);
	await rejectsCode(service.createRecord(ctx, { ...form, confirmations: { pin: false } }), 'confirmation-required');
	const created = await service.createRecord(ctx, { ...form, confirmations: { pin: true } });
	assert.equal(created.record.version, 1);
	assert.equal(created.record.pinned, true);
	assert.equal(created.record.pinGroup, 'manual');
	assert.equal(created.record.evidenceKind, 'manual');
	assert.equal(created.record.manualLocked, true);
	const duplicate = await service.createRecord(ctx, { ...form, confirmations: { pin: true } });
	assert.equal(duplicate.duplicate, true);
	assert.equal(duplicate.record.id, created.record.id);
	assert.equal((await service.listRecords(ctx)).length, 1, '重复确认只落一条');
	await service.dispose();
	const reopened = makeService(t, vault);
	const loaded = await reopened.getRecord(ctx, created.record.id);
	assert.equal(loaded?.summary, '发布前先运行全部测试。');
	assert.equal(loaded?.pinned, true);
	assert.equal(loaded?.conditions, '准备发布时');
	// 扩大为个人共享必须显式确认，且列出影响范围。
	const sharedPreview = await reopened.previewForm(ctx, { ...form, scopeType: 'personal', pinned: false });
	assert.equal(sharedPreview.visibility.sharedWithAllWorkspaces, true);
	assert.equal(sharedPreview.requiresConfirmation.scopeExpansion, true);
	await rejectsCode(reopened.createRecord(ctx, { ...form, scopeType: 'personal', pinned: false }), 'confirmation-required');
	const shared = await reopened.createRecord(ctx, { ...form, scopeType: 'personal', pinned: false, confirmations: { scopeExpansion: true } });
	assert.equal(shared.record.scope.type, 'personal');
	assert.equal(shared.record.pinned, false);
});

void test('范围与默认值：缺少工作区拒绝保存，普通对话只写本对话，任务与主题不能常驻', async t => {
	const vault = await tempVault(t);
	const { service, ctx } = await enabledService(t, vault);
	await rejectsCode(service.createRecord(ctx, { summary: '缺少工作区', scopeType: 'workspace' }), 'workspace-unavailable');
	const dialogCtx = ownerContext({ conversationId: 'dialog-1', conversationKind: 'dialog' });
	const dialogRecord = await service.createRecord(dialogCtx, { summary: '对话内约定' });
	assert.equal(dialogRecord.record.scope.type, 'conversation', '普通对话默认仅本对话');
	await rejectsCode(service.createRecord(dialogCtx, { summary: '对话共享', scopeType: 'personal' }), 'confirmation-required');
	await rejectsCode(service.createRecord(ctx, { summary: '任务常驻', kind: 'task', scopeType: 'personal', pinned: true, confirmations: { scopeExpansion: true, pin: true } }), 'invalid');
	const topic = await service.createRecord(ctx, { summary: '主题派生结论', kind: 'topic', scopeType: 'personal', confirmations: { scopeExpansion: true } });
	assert.equal(topic.record.evidenceKind, 'derived');
	await rejectsCode(service.setPin(ctx, { id: topic.record.id, pinned: true, confirmations: { pin: true } }), 'invalid');
	await rejectsCode(service.createRecord(ctx, { summary: '   ' }), 'invalid');
});

void test('版本、冲突、纠正、取代、整组撤销与并发写入', async t => {
	const vault = await tempVault(t);
	const { service, ctx } = await enabledService(t, vault);
	const created = await service.createRecord(ctx, { summary: '规则一：先列风险', scopeType: 'personal', confirmations: { scopeExpansion: true } });
	const corrected = await service.correctRecord(ctx, { id: created.record.id, expectedVersion: 1, summary: '规则一：先列风险，再列进展' });
	assert.equal(corrected.record.version, 2);
	const conflict = await rejectsCode(service.correctRecord(ctx, { id: created.record.id, expectedVersion: 1, summary: '覆盖旧版本' }), 'conflict');
	assert.equal((conflict.details as { currentVersion?: number } | undefined)?.currentVersion, 2);
	const versions = await service.getVersions(ctx, created.record.id);
	assert.equal(versions.length, 2);
	assert.equal(versions[0]!.summary, '规则一：先列风险');
	assert.equal(versions[1]!.summary, '规则一：先列风险，再列进展');

	const second = await service.createRecord(ctx, { summary: '旧规则 B', scopeType: 'personal', confirmations: { scopeExpansion: true } });
	const superseded = await service.supersedeRecord(ctx, { id: second.record.id, expectedVersion: 1, summary: '新规则 B', scopeType: 'personal' });
	assert.equal(superseded.record.status, 'active');
	assert.equal(superseded.superseded.status, 'superseded');
	assert.equal((await service.getRecord(ctx, second.record.id))?.status, 'superseded');
	const preview = await service.previewUndo(ctx, superseded.operationId);
	assert.equal(preview.eligible, true);
	assert.equal(preview.versions[second.record.id], 2);
	assert.equal(preview.versions[superseded.record.id], 1);
	const undone = await service.undo(ctx, { operationId: superseded.operationId, versions: preview.versions });
	assert.equal(undone.applied, true);
	assert.equal((await service.getRecord(ctx, second.record.id))?.status, 'active');
	assert.equal((await service.getRecord(ctx, superseded.record.id))?.status, 'disabled');
	await rejectsCode(service.undo(ctx, { operationId: superseded.operationId, versions: preview.versions }), 'undo-invalid');

	// 另一写入先完成时，旧版本撤销必须失败。
	const third = await service.createRecord(ctx, { summary: '规则 C 一版', scopeType: 'personal', confirmations: { scopeExpansion: true } });
	const sup3 = await service.supersedeRecord(ctx, { id: third.record.id, expectedVersion: 1, summary: '规则 C 二版', scopeType: 'personal' });
	await service.correctRecord(ctx, { id: sup3.record.id, expectedVersion: 1, summary: '规则 C 三版（并行写入）' });
	await rejectsCode(service.undo(ctx, { operationId: sup3.operationId }), 'conflict');

	// 两个真实连接：后写成功，先读旧版本的连接得到冲突而不是静默覆盖。
	const fourth = await service.createRecord(ctx, { summary: '规则 D 初版', scopeType: 'personal', confirmations: { scopeExpansion: true } });
	const other = makeService(t, vault);
	const seen = await other.getRecord(ctx, fourth.record.id);
	assert.ok(seen);
	await service.correctRecord(ctx, { id: fourth.record.id, expectedVersion: 1, summary: '规则 D 由另一连接更新' });
	await rejectsCode(other.correctRecord(ctx, { id: fourth.record.id, expectedVersion: seen.version, summary: '旧版本覆盖' }), 'conflict');
});

void test('停用、恢复、忘记、彻底清除二次确认与撤销失效；来源屏蔽保留下次提炼拦截', async t => {
	const vault = await tempVault(t);
	const seeded = await seedConversation(vault, { id: 'conv-purge', taskId: 'task-purge', instruction: '记住：虚构待清除约定' });
	const { service, ctx: baseCtx } = await enabledService(t, vault, { conversations: seeded.store });
	const ctx = { ...baseCtx, workspace: { mode: 'vault' as const, path: vault } };
	const source = await service.createSource(ctx, { kind: 'message', conversationId: 'conv-purge', taskId: 'task-purge' });
	const created = await service.createRecord(ctx, { summary: '虚构待清除约定', sourceIds: [source.id], evidenceKind: 'unverified' });
	const correct = await service.correctRecord(ctx, { id: created.record.id, expectedVersion: 1, summary: '虚构待清除约定（修订）' });
	const disabled = await service.disableRecord(ctx, { id: created.record.id, expectedVersion: correct.record.version });
	assert.equal(disabled.record.status, 'disabled');
	assert.equal(isEffectiveRecord(disabled.record, 100), false);
	const restored = await service.restoreRecord(ctx, { id: created.record.id, expectedVersion: disabled.record.version });
	assert.equal(restored.record.status, 'active');
	const forgotten = await service.forgetRecord(ctx, { id: created.record.id, expectedVersion: restored.record.version });
	assert.equal(forgotten.record.status, 'forgotten');
	assert.deepEqual(await service.listRecords(ctx), [], '软删除默认不在管理列表显示');
	const forgottenList = await service.listRecords(ctx, { includeForgotten: true });
	assert.equal(forgottenList.length, 1);
	const undoPreview = await service.previewUndo(ctx, forgotten.operationId);
	assert.equal(undoPreview.eligible, true);
	await service.undo(ctx, { operationId: forgotten.operationId, versions: undoPreview.versions });
	const afterUndo = await service.getRecord(ctx, created.record.id);
	assert.equal(afterUndo?.status, 'active');
	assert.equal(afterUndo?.summary, '虚构待清除约定（修订）');

	const derived = await service.createDerivedItem(ctx, {
		kind: 'topic', scopeType: 'workspace', inputs: [{ recordId: created.record.id, version: afterUndo.version }], content: '主题正文',
	});
	assert.equal(derived.status, 'valid');
	const prepare = await service.preparePurge(ctx, created.record.id);
	assert.equal(prepare.requiresSecondConfirmation, true);
	assert.ok(prepare.versions >= 4, '应列明清除影响');
	assert.ok(prepare.derivedItems >= 1);
	await rejectsCode(service.purgeRecord(ctx, { id: created.record.id, token: 'bad-token' }), 'denied');
	const purged = await service.purgeRecord(ctx, { id: created.record.id, token: prepare.token });
	assert.equal(purged.purged, true);
	assert.equal(purged.alreadyPurged, false);
	assert.equal((await service.getVersions(ctx, created.record.id)).length, 0, '彻底清除所有版本正文');
	assert.equal((await service.getDerivedItem(ctx, derived.id))?.status, 'invalid');
	const again = await service.purgeRecord(ctx, { id: created.record.id, token: prepare.token });
	assert.equal(again.purged, true);
	assert.equal(again.alreadyPurged, true, '重复确认幂等');
	for (const operationId of [correct.operationId, disabled.operationId, restored.operationId, forgotten.operationId]) {
		const preview = await service.previewUndo(ctx, operationId);
		assert.equal(preview.eligible, false);
		await rejectsCode(service.undo(ctx, { operationId, versions: preview.versions }), 'undo-invalid');
	}
	const blocks = await service.listSourceBlocks();
	assert.ok(blocks.length >= 1, '彻底清除后应保留无正文的来源屏蔽标记');
	await rejectsCode(service.createRecord(ctx, { summary: '虚构待清除约定（修订）', sourceIds: [source.id], evidenceKind: 'unverified' }), 'blocked');
	assert.equal(blocks.some(block => block.kind === 'forgotten-content'), true);
	// 清除后的无正文来源标记不能作为有效来源；同会话的其他独立来源不受影响。
	await rejectsCode(service.createRecord(ctx, { summary: '复用已清除来源', sourceIds: [source.id], evidenceKind: 'unverified' }), 'blocked');
	const otherSource = await service.createSource(ctx, { kind: 'task', conversationId: 'conv-purge', taskId: 'task-purge' });
	const otherFact = await service.createRecord(ctx, { summary: '同一会话的另一条独立事实', sourceIds: [otherSource.id], evidenceKind: 'unverified' });
	assert.equal(otherFact.record.status, 'active');
});

void test('常驻顺序独立于正文版本：调序、取消常驻、停用、过期与预算超额', async t => {
	const vault = await tempVault(t);
	const { service, ctx } = await enabledService(t, vault);
	const first = await service.createRecord(ctx, { summary: '第一条常驻短文', scopeType: 'personal', pinned: true, confirmations: { scopeExpansion: true, pin: true } });
	const second = await service.createRecord(ctx, { summary: '第二条常驻短文', scopeType: 'personal', pinned: true, confirmations: { scopeExpansion: true, pin: true } });
	const third = await service.createRecord(ctx, { summary: '第三条按需短文', scopeType: 'personal', confirmations: { scopeExpansion: true } });
	let reordered = await service.reorderPins(ctx, { orderedIds: [second.record.id, first.record.id] });
	assert.equal(reordered.order[0], second.record.id);
	assert.equal(reordered.configVersion > 0, true);
	assert.equal((await service.getRecord(ctx, first.record.id))?.version, 1, '调序不改变正文版本');
	const paginated = await service.listRecords(ctx, { pinned: true });
	assert.deepEqual(paginated.map(item => item.id), [second.record.id, first.record.id]);
	await rejectsCode(service.reorderPins(ctx, { orderedIds: [first.record.id, second.record.id], expectedConfigVersion: 0 }), 'conflict');
	const unpin = await service.setPin(ctx, { id: second.record.id, pinned: false });
	assert.equal(unpin.record.pinned, false);
	assert.equal(unpin.record.version, 1, '取消常驻不改变正文版本');
	assert.equal((await service.getRecord(ctx, second.record.id))?.status, 'active', '取消常驻仍可按需使用');
	const disable = await service.disableRecord(ctx, { id: first.record.id, expectedVersion: first.record.version });
	assert.equal(disable.record.status, 'disabled');
	const preview = await service.previewForm(ctx, { summary: '候选常驻', scopeType: 'personal', pinned: true });
	assert.equal(preview.budget.resident.items.some(item => item.id === first.record.id), false, '停用条目不再装入');
	await service.updateLibrarySettings(ctx, { residentEnabled: false });
	const closedPreview = await service.previewForm(ctx, { summary: '关闭常驻后的候选', scopeType: 'personal', pinned: true });
	assert.equal(closedPreview.budget.resident.blockEnabled, false);
	assert.equal(closedPreview.budget.recall.items.some(item => String(item.id).startsWith('draft')), false, '关闭常驻块不能借快速召回绕过');

	// 预算极小：长条不截断，跳过后续继续装入短条；否定词与条件不截断。
	await service.updateLibrarySettings(ctx, { residentEnabled: true, residentBudgetTokens: 200 });
	const longText = '这是一条包含否定词“不要外发原文”的长规则，'.repeat(8);
	const longPreview = await service.previewForm(ctx, { summary: longText, conditions: '仅当用户要求外发时', scopeType: 'personal', pinned: true });
	const overflow = longPreview.budget.resident.overflow.find(item => item.reason === '常驻超额');
	assert.ok(overflow, '超限条目应有明确原因');
	const shortAndLong = await service.previewForm(ctx, {
		summary: longText, conditions: '仅当用户要求外发时', scopeType: 'personal', pinned: true,
	});
	assert.ok(shortAndLong.budget.resident.overflow.length >= 1);
	const shortPreview = await service.previewForm(ctx, { summary: '短规则', scopeType: 'personal', pinned: true });
	assert.equal(shortPreview.budget.resident.overflow.length, 0);
	assert.equal(shortPreview.budget.resident.usedTokens <= 200, true);
	// 有效期区间 [开始, 结束)
	const timed = await service.createRecord(ctx, {
		summary: '限时规则', scopeType: 'personal', validity: { from: 100, until: 200 }, confirmations: { scopeExpansion: true },
	});
	assert.equal(isEffectiveRecord(timed.record, 100), true);
	assert.equal(isEffectiveRecord(timed.record, 199), true);
	assert.equal(isEffectiveRecord(timed.record, 200), false);
	const blocked = await service.createRecord(ctx, { summary: '无有效期规则', scopeType: 'personal', confirmations: { scopeExpansion: true } });
	assert.equal(isEffectiveRecord(blocked.record, 1_000_000), true);
	assert.equal(third.record.status, 'active');
});

void test('设置默认值、范围校验、工作区覆盖与恢复继承', async t => {
	const vault = await tempVault(t);
	const { service, ctx } = await enabledService(t, vault);
	const alphaDir = join(vault, 'alpha');
	const betaDir = join(vault, 'beta');
	await mkdir(alphaDir, { recursive: true });
	await mkdir(betaDir, { recursive: true });
	const alpha = await service.resolveWorkspace({ mode: 'directory', path: alphaDir, device: TEST_DEVICE });
	const beta = await service.resolveWorkspace({ mode: 'directory', path: betaDir, device: TEST_DEVICE });
	const alphaCtx = ownerContext({ workspace: { mode: 'directory', path: alphaDir, device: TEST_DEVICE, version: '11111111-1111-4111-8111-111111111111' } });
	const initial = await service.getSettings(alphaCtx);
	assert.equal(initial.library.residentBudgetTokens, 1_200);
	assert.equal(initial.library.recallBudgetTokens, 800);
	assert.equal(initial.library.recallLimit, 3);
	assert.equal(initial.library.residentEnabled, true);
	assert.equal(initial.library.recallEnabled, true);
	assert.equal(initial.library.masterEnabled, true);
	await rejectsCode(service.updateLibrarySettings(ctx, { residentBudgetTokens: 199 }), 'invalid');
	assert.equal((await service.getSettings(alphaCtx)).library.residentBudgetTokens, 1_200, '非法值不得替换上次有效值');
	await rejectsCode(service.updateLibrarySettings(ctx, { residentBudgetTokens: 20_001 }), 'invalid');
	await rejectsCode(service.updateLibrarySettings(ctx, { recallBudgetTokens: 50_001 }), 'invalid');
	await rejectsCode(service.updateLibrarySettings(ctx, { recallLimit: 11 }), 'invalid');
	await service.updateLibrarySettings(ctx, { residentBudgetTokens: 20_000, recallBudgetTokens: 50_000, recallLimit: 10 });
	assert.equal((await service.getSettings(alphaCtx)).library.residentBudgetTokens, 20_000);
	await service.updateLibrarySettings(ctx, { residentBudgetTokens: 200, recallBudgetTokens: 200, recallLimit: 1 });
	await service.updateWorkspaceSettings(alphaCtx, alpha.key, { residentBudgetTokens: 2_000, recallEnabled: false, recallLimit: 5 });
	const alphaSettings = await service.getSettings(alphaCtx);
	assert.equal(alphaSettings.effective.residentBudgetTokens, 2_000);
	assert.equal(alphaSettings.effective.recallEnabled, false);
	assert.equal(alphaSettings.effective.recallLimit, 5);
	assert.deepEqual(alphaSettings.overrides, { residentBudgetTokens: 2_000, recallEnabled: false, recallLimit: 5 });
	const betaSettings = await service.getSettings(ownerContext({ workspace: { mode: 'directory', path: betaDir, device: TEST_DEVICE, version: '11111111-1111-4111-8111-111111111111' } }));
	assert.equal(betaSettings.effective.residentBudgetTokens, 200, '其他工作区不被覆盖');
	assert.equal(betaSettings.effective.recallEnabled, true);
	await rejectsCode(service.updateWorkspaceSettings(alphaCtx, alpha.key, { masterEnabled: false } as never), 'invalid');
	await service.updateWorkspaceSettings(alphaCtx, alpha.key, { residentBudgetTokens: 1_999 });
	await service.clearWorkspaceSettings(alphaCtx, alpha.key);
	const restored = await service.getSettings(alphaCtx);
	assert.equal(restored.effective.residentBudgetTokens, 200);
	assert.deepEqual(restored.overrides, {});
	assert.notEqual(alpha.key, beta.key);
});

void test('数据库不可用、版本过新与迁移失败：保留原库、关闭写入、不假成功也不回退旧系统', async t => {
	// sqlite 不可用
	const vaultA = await tempVault(t);
	const unavailable = makeService(t, vaultA, { sqliteLoader: async () => undefined });
	const ctx = ownerContext();
	const statusA = await unavailable.status();
	assert.equal(statusA.available, false);
	assert.equal(statusA.reason, 'sqlite-unavailable');
	await rejectsCode(unavailable.updateLibrarySettings(ctx, { masterEnabled: true }), 'unavailable');
	await assert.rejects(readFile(join(vaultA, '.scribe-ai', 'memory-v2', 'memory.sqlite')), /ENOENT/);

	// 版本过新：文件字节保持不变
	const vaultB = await tempVault(t);
	const folderB = join(vaultB, '.scribe-ai', 'memory-v2');
	await mkdir(folderB, { recursive: true });
	const dbB = join(folderB, 'memory.sqlite');
	const rawDb = new DatabaseSync(dbB);
	rawDb.exec('PRAGMA user_version = 99; CREATE TABLE future_only(x TEXT); INSERT INTO future_only VALUES (\'保留原库\');');
	rawDb.close();
	const bytesBefore = await readFile(dbB);
	const tooNew = makeService(t, vaultB);
	const statusB = await tooNew.status();
	assert.equal(statusB.available, false);
	assert.equal(statusB.reason, 'too-new');
	await rejectsCode(tooNew.updateLibrarySettings(ctx, { masterEnabled: true }), 'too-new');
	await rejectsCode(tooNew.createRecord(ctx, { summary: '不能写入过新库' }), 'too-new');
	assert.equal(createHash('sha256').update(await readFile(dbB)).digest('hex'), createHash('sha256').update(bytesBefore).digest('hex'));

	// 迁移失败：保留原库字节，关闭后续写入
	const vaultC = await tempVault(t);
	const folderC = join(vaultC, '.scribe-ai', 'memory-v2');
	await mkdir(folderC, { recursive: true });
	const dbC = join(folderC, 'memory.sqlite');
	const oldDb = new DatabaseSync(dbC);
	oldDb.exec('CREATE TABLE legacy_only(value TEXT); INSERT INTO legacy_only VALUES (\'旧数据保留\');');
	oldDb.close();
	const bytesC = await readFile(dbC);
	const migrationFailed = makeService(t, vaultC, {
		migrationFault: stage => { if (stage === 'after-schema') throw new Error('模拟迁移中断'); },
	});
	await rejectsCode(migrationFailed.updateLibrarySettings(ctx, { masterEnabled: true }), 'migration-failed');
	assert.equal(createHash('sha256').update(await readFile(dbC)).digest('hex'), createHash('sha256').update(bytesC).digest('hex'));
	const statusC = await migrationFailed.status();
	assert.equal(statusC.available, false);
	assert.equal(statusC.reason, 'migration-failed');
	await rejectsCode(migrationFailed.updateLibrarySettings(ctx, { masterEnabled: true }), 'migration-failed');
});

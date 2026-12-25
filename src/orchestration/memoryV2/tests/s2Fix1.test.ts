import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { MemoryV2Error, type MemoryV2TaskGrant } from '../types';
import { renderBudgetCard, residentPayload } from '../budget';
import { targetVersionOf } from '../scope';
import {
	conversationStore, finishEntry, makeService, messagesEntry, ordinaryMessages, ownerContext, seedConversation,
	startEntry, tempDirectory, tempVault, TEST_OWNER, workspaceObject,
} from './fixtures';
import type { Workspace } from '../../workspace';
import type { Message } from '../../../types';

const nodeRequire = createRequire(join(process.cwd(), 'package.json'));
const { DatabaseSync } = nodeRequire('node:sqlite') as {
	DatabaseSync: new (path: string, options?: { readOnly?: boolean }) => {
		prepare(sql: string): { all(...args: unknown[]): unknown[]; get(...args: unknown[]): unknown; run(...args: unknown[]): unknown };
		exec(sql: string): void; close(): void;
	};
};

async function rejectsCode(promise: Promise<unknown>, code: MemoryV2Error['code']): Promise<MemoryV2Error> {
	let caught: unknown;
	try { await promise; } catch (error) { caught = error; }
	assert.ok(caught instanceof MemoryV2Error, `应抛出记忆 V2 错误，实际 ${String(caught)}`);
	assert.equal(caught.code, code, `期望错误码 ${code}，实际 ${caught.code}: ${caught.message}`);
	return caught;
}

async function rejectsAny(promise: Promise<unknown>): Promise<unknown> {
	let caught: unknown;
	try { await promise; } catch (error) { caught = error; }
	assert.ok(caught, '应拒绝操作');
	return caught;
}

const recipient = {
	providerId: 'provider-fixture', model: 'model-fixture', protocol: 'openai-completions',
	baseUrl: 'https://model.example/v1', fingerprint: 'fp-fixture',
};

function vaultWorkspace(vault: string): Workspace {
	return { mode: 'vault', path: vault };
}

async function enabled(t: TestContext, vault: string, overrides: Parameters<typeof makeService>[2] = {}) {
	const service = makeService(t, vault, overrides);
	const ctx = ownerContext({ workspace: vaultWorkspace(vault) });
	await service.updateLibrarySettings(ctx, { masterEnabled: true });
	return { service, ctx };
}

function scanDatabaseForText(path: string, needle: string): string[] {
	const db = new DatabaseSync(path, { readOnly: true });
	try {
		const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[]).map(row => row.name);
		const hits: string[] = [];
		for (const table of tables) {
			const columns = (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(row => row.name);
			for (const column of columns) {
				const rows = db.prepare(`SELECT "${column}" AS value FROM "${table}" WHERE CAST("${column}" AS TEXT) LIKE ?`).all('%' + needle + '%') as { value?: unknown }[];
				if (rows.length) hits.push(`${table}.${column}`);
			}
		}
		return hits;
	} finally { db.close(); }
}

// 一、并发初始化与迁移保护
void test('修复1：双实例与单实例并发首次写入不删除已提交数据库；带 WAL 迁移中断保留已提交内容', async t => {
	// 双实例：先都做状态检查，再分别首写。
	const vaultA = await tempVault(t);
	const a = makeService(t, vaultA);
	const b = makeService(t, vaultA);
	const ctx = ownerContext({ workspace: vaultWorkspace(vaultA) });
	await a.status();
	await b.status();
	await a.updateLibrarySettings(ctx, { masterEnabled: true });
	const ra = await a.createRecord(ctx, { summary: '实例 A 写入记录', scopeType: 'workspace' });
	await b.updateLibrarySettings(ctx, { residentBudgetTokens: 1500 });
	const rb = await b.createRecord(ctx, { summary: '实例 B 写入记录', scopeType: 'workspace' });
	const reopened = makeService(t, vaultA);
	const records = await reopened.listRecords(ctx);
	assert.deepEqual(records.map(item => item.id).sort(), [ra.record.id, rb.record.id].sort());
	assert.equal((await reopened.getSettings(ctx)).library.residentBudgetTokens, 1500);

	// 单实例两次并发首写。
	const vaultB = await tempVault(t);
	const single = makeService(t, vaultB);
	const ctxB = ownerContext({ workspace: vaultWorkspace(vaultB) });
	const results = await Promise.allSettled([
		single.updateLibrarySettings(ctxB, { masterEnabled: true, residentBudgetTokens: 1234 }),
		single.updateLibrarySettings(ctxB, { recallBudgetTokens: 2345 }),
	]);
	assert.equal(results.every(item => item.status === 'fulfilled'), true, JSON.stringify(results));
	assert.equal(existsSync(single.dbPath), true);
	const reopenedSingle = makeService(t, vaultB);
	const settings = await reopenedSingle.getSettings(ctxB);
	assert.equal(settings.library.masterEnabled, true);
	assert.equal(settings.library.residentBudgetTokens, 1234);
	assert.equal(settings.library.recallBudgetTokens, 2345);

	// 带 WAL 的迁移中断：不能删除 WAL 辅助文件，也不能丢掉已提交旧数据。
	const vaultC = await tempVault(t);
	const folderC = join(vaultC, '.scribe-ai', 'memory-v2');
	await mkdir(folderC, { recursive: true });
	const dbPath = join(folderC, 'memory.sqlite');
	const writer = new DatabaseSync(dbPath);
	writer.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;');
	writer.exec("CREATE TABLE legacy_only(value TEXT); INSERT INTO legacy_only VALUES ('旧库已提交数据');");
	assert.equal(existsSync(dbPath + '-wal'), true, '夹具应产生 WAL 文件');
	const faulted = makeService(t, vaultC, { migrationFault: stage => { if (stage === 'after-schema') throw new Error('模拟迁移中断'); } });
	const ctxC = ownerContext({ workspace: vaultWorkspace(vaultC) });
	await rejectsCode(faulted.updateLibrarySettings(ctxC, { masterEnabled: true }), 'migration-failed');
	assert.equal(existsSync(dbPath + '-wal'), true, '迁移失败不得删除原有 WAL 文件');
	writer.close();
	const healthy = makeService(t, vaultC);
	const healthyStatus = await healthy.status();
	assert.equal(healthyStatus.available, true);
	await healthy.updateLibrarySettings(ctxC, { masterEnabled: true });
	const created = await healthy.createRecord(ctxC, { summary: '迁移恢复后写入的新记录', scopeType: 'workspace' });
	const raw = new DatabaseSync(dbPath, { readOnly: true });
	try {
		const legacy = raw.prepare('SELECT value FROM legacy_only').get() as { value?: string };
		assert.equal(legacy.value, '旧库已提交数据');
	} finally { raw.close(); }
	const restarted = makeService(t, vaultC);
	assert.equal((await restarted.getRecord(ctxC, created.record.id))?.summary, '迁移恢复后写入的新记录');
});

// 二、彻底清除与遗忘阻止范围
void test('修复2：过期清除确认被拒绝；彻底清除不留可恢复正文；遗忘只阻止对应范围', async t => {
	const vault = await tempVault(t);
	const seeded = await seedConversation(vault, { id: 'conv-purge-fix', taskId: 'task-purge-fix', instruction: '记住：虚构待清除内容' });
	const { service, ctx } = await enabled(t, vault, { conversations: seeded.store });
	const source = await service.createSource(ctx, { kind: 'message', conversationId: 'conv-purge-fix', taskId: 'task-purge-fix' });
	const created = await service.createRecord(ctx, {
		summary: '虚构待清除原文标记', body: '唯一私密正文 SECRET-PURGE-BODY', subject: '原主体文本', topic: '原主题文本',
		sourceIds: [source.id], evidenceKind: 'unverified', confirmations: { scopeExpansion: true },
	});
	const preview = await service.preparePurge(ctx, created.record.id);
	const corrected = await service.correctRecord(ctx, { id: created.record.id, expectedVersion: 1, summary: '新版本必须保留' });
	await rejectsCode(service.purgeRecord(ctx, { id: created.record.id, token: preview.token }), 'conflict');
	assert.equal((await service.getRecord(ctx, created.record.id))?.summary, '新版本必须保留');
	const derived = await service.createDerivedItem(ctx, {
		kind: 'topic', scopeType: 'workspace', inputs: [{ recordId: created.record.id, version: corrected.record.version }], content: '派生文本 SECRET-DERIVED',
	});
	const second = await service.preparePurge(ctx, created.record.id);
	const purged = await service.purgeRecord(ctx, { id: created.record.id, token: second.token });
	assert.equal(purged.purged, true);
	const db = new DatabaseSync(service.dbPath, { readOnly: true });
	try {
		const recordRow = db.prepare('SELECT subject, topic, status FROM records WHERE id = ?').get(created.record.id) as { subject?: string | null; topic?: string | null; status?: string };
		assert.equal(recordRow.subject, null);
		assert.equal(recordRow.topic, null);
		assert.equal(recordRow.status, 'purged');
		for (const table of ['record_versions', 'record_sources', 'relations', 'derived_inputs']) {
			const column = table === 'relations' ? 'from_id' : table === 'derived_inputs' ? 'record_id' : 'record_id';
			const count = db.prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE ${column} = ?`).get(created.record.id) as { c: number };
			assert.equal(count.c, 0, table);
		}
		const derivedRow = db.prepare('SELECT content FROM derived_items WHERE id = ?').get(derived.id) as { content?: string | null };
		assert.equal(derivedRow.content, null);
	} finally { db.close(); }
	for (const needle of ['SECRET-PURGE-BODY', 'SECRET-DERIVED', '原主体文本', '原主题文本', '虚构待清除原文标记']) {
		assert.deepEqual(scanDatabaseForText(service.dbPath, needle), [], `数据库不应残留 ${needle}`);
	}
	for (const operationId of [created.operationId, corrected.operationId]) {
		const undoPreview = await service.previewUndo(ctx, operationId);
		assert.equal(undoPreview.eligible, false);
		await rejectsCode(service.undo(ctx, { operationId, versions: undoPreview.versions }), 'undo-invalid');
	}
	assert.ok((await service.listSourceBlocks()).length > 0);

	// 遗忘只阻止同一作用范围，不影响其他工作区独立创建相似手工记录。
	const workspaceVault = await tempVault(t);
	const workspaceB = await tempDirectory(t);
	const alpha = await enabled(t, workspaceVault);
	const alphaCtx = ownerContext({ workspace: vaultWorkspace(workspaceVault) });
	const betaCtx = ownerContext({ workspace: workspaceObject(workspaceB) });
	await alpha.service.createRecord(alphaCtx, { summary: '同摘要不同工作区测试', scopeType: 'workspace' });
	const forgotten = (await alpha.service.listRecords(alphaCtx))[0]!;
	await alpha.service.forgetRecord(alphaCtx, { id: forgotten.id, expectedVersion: forgotten.version });
	const createdB = await alpha.service.createRecord(betaCtx, { summary: '同摘要不同工作区测试', scopeType: 'workspace' });
	assert.equal(createdB.record.status, 'active');
	await rejectsCode(alpha.service.createRecord(alphaCtx, { summary: '同摘要不同工作区测试', scopeType: 'workspace' }), 'blocked');
	void ctx;
});

// 三、范围提升、撤销权限与常驻恢复
void test('修复3：工作区转个人只生成独立摘要；跨工作区撤销被拒；遗忘常驻后撤销恢复排序', async t => {
	const vault = await tempVault(t);
	const service = makeService(t, vault);
	const dirA = await tempDirectory(t, 'scribe-fix3-a-');
	const dirB = await tempDirectory(t, 'scribe-fix3-b-');
	const ctxA = ownerContext({ workspace: workspaceObject(dirA) });
	const ctxB = ownerContext({ workspace: workspaceObject(dirB) });
	await service.updateLibrarySettings(ctxA, { masterEnabled: true });
	const privateRecord = await service.createRecord(ctxA, {
		summary: '工作区 A 的公开短摘要', body: '工作区 A 私有正文 PRIVATE-A-BODY', scopeType: 'workspace',
	});
	const promoted = await service.correctRecord(ctxA, {
		id: privateRecord.record.id, expectedVersion: 1, summary: '提升后的独立个人摘要', scopeType: 'personal',
		confirmations: { scopeExpansion: true },
	});
	assert.notEqual(promoted.record.id, privateRecord.record.id, '提升为个人共享必须建立独立记录');
	assert.equal(promoted.record.scope.type, 'personal');
	assert.equal(promoted.record.summary, '提升后的独立个人摘要');
	assert.equal(promoted.record.body.includes('PRIVATE-A-BODY'), false);
	const inB = await service.getRecord(ctxB, promoted.record.id);
	assert.ok(inB);
	assert.equal(JSON.stringify(inB).includes('PRIVATE-A-BODY'), false);
	const versionsB = await service.getVersions(ctxB, promoted.record.id);
	assert.equal(versionsB.length, 1);
	assert.equal(JSON.stringify(versionsB).includes('PRIVATE-A-BODY'), false);
	assert.equal(await service.getRecord(ctxB, privateRecord.record.id), undefined, 'B 不能读取 A 的原记录');
	const originalA = await service.getRecord(ctxA, privateRecord.record.id);
	assert.equal(originalA?.body, '工作区 A 私有正文 PRIVATE-A-BODY');
	assert.equal(originalA?.version, 1, '原工作区记录与版本保持不变');

	// 跨工作区撤销 A 的纠正必须被拒绝。
	const corrected = await service.correctRecord(ctxA, { id: privateRecord.record.id, expectedVersion: 1, summary: 'A 的纠正版本' });
	const previewB = await service.previewUndo(ctxB, corrected.operationId);
	assert.equal(previewB.eligible, false);
	assert.equal(previewB.reason, 'permission-denied');
	await rejectsAny(service.undo(ctxB, { operationId: corrected.operationId }));
	assert.equal((await service.getRecord(ctxA, privateRecord.record.id))?.summary, 'A 的纠正版本');

	// 遗忘常驻记录后撤销恢复常驻与顺序。
	const pinA = await service.createRecord(ctxA, { summary: '常驻一', scopeType: 'workspace', pinned: true, confirmations: { pin: true } });
	const pinB = await service.createRecord(ctxA, { summary: '常驻二', scopeType: 'workspace', pinned: true, confirmations: { pin: true } });
	await service.reorderPins(ctxA, { orderedIds: [pinB.record.id, pinA.record.id] });
	const beforeOrder = (await service.getRecord(ctxA, pinA.record.id))!;
	const forget = await service.forgetRecord(ctxA, { id: pinA.record.id, expectedVersion: beforeOrder.version });
	await service.undo(ctxA, { operationId: forget.operationId });
	const restored = await service.getRecord(ctxA, pinA.record.id);
	assert.equal(restored?.status, 'active');
	assert.equal(restored?.pinned, true);
	assert.equal(restored?.pinGroup, 'manual');
	assert.equal(restored?.pinOrder, beforeOrder.pinOrder);
	const pinned = await service.listRecords(ctxA, { pinned: true });
	assert.deepEqual(pinned.map(item => item.id), [pinB.record.id, pinA.record.id]);
	await service.dispose();
	const reopened = makeService(t, vault);
	assert.deepEqual((await reopened.listRecords(ctxA, { pinned: true })).map(item => item.id), [pinB.record.id, pinA.record.id]);
});

// 四、作用域与派生失效
void test('修复4：目录改名、换工作区会话、跨区来源/派生、关系与纠正后派生失效', async t => {
	const vault = await tempVault(t);
	const service = makeService(t, vault);
	const dirA = await tempDirectory(t, 'scribe-fix4-a-');
	const dirB = await tempDirectory(t, 'scribe-fix4-b-');
	const ctxA = ownerContext({ workspace: workspaceObject(dirA), conversationId: 'conv-shared' });
	const ctxB = ownerContext({ workspace: workspaceObject(dirB), conversationId: 'conv-shared' });
	await service.updateLibrarySettings(ctxA, { masterEnabled: true });
	const recordA = await service.createRecord(ctxA, { summary: 'A 工作区专属记录', scopeType: 'workspace' });
	const convA = await service.createRecord(ctxA, { summary: 'A 工作区会话内记忆', scopeType: 'conversation' });
	const previewB = await service.previewForm(ctxB, { summary: 'B 工作区候选', scopeType: 'conversation' });
	assert.equal(previewB.budget.resident.items.some(item => item.id === convA.record.id), false, '换工作区沿用会话号不能看到旧会话记忆');
	assert.equal((await service.listRecords(ctxB)).some(item => item.id === convA.record.id), false);

	// 工作区目录改名后复用旧对象不能继续写入。
	const renamed = dirA + '-renamed';
	await rename(dirA, renamed);
	await rejectsCode(service.createRecord(ctxA, { summary: '改名后不应写入', scopeType: 'workspace' }), 'workspace-unavailable');
	const ctxRenamed = ownerContext({ workspace: workspaceObject(renamed) });
	assert.equal(await service.getRecord(ctxRenamed, recordA.record.id), undefined);
	const createdRenamed = await service.createRecord(ctxRenamed, { summary: '新目录自己的记录', scopeType: 'workspace' });
	assert.equal(createdRenamed.record.scope.type, 'workspace');

	// B 不能列出 A 的来源，也不能使用 A 的记录创建个人派生内容。
	const seeded = await seedConversation(vault, { id: 'conv-scope', taskId: 'task-scope', instruction: '记住：作用域来源原话' });
	const scoped = makeService(t, vault, { conversations: seeded.store });
	const scopedCtxA = ownerContext({ workspace: vaultWorkspace(vault) });
	await scoped.updateLibrarySettings(scopedCtxA, { masterEnabled: true });
	const saved = await scoped.createSource(scopedCtxA, { kind: 'message', conversationId: 'conv-scope', taskId: 'task-scope' });
	const withSource = await scoped.createRecord(scopedCtxA, { summary: 'A 带来源记录', scopeType: 'workspace', sourceIds: [saved.id], evidenceKind: 'unverified' });
	assert.deepEqual(await scoped.listSources(ownerContext({ workspace: workspaceObject(dirB) }), withSource.record.id), []);
	const scopedCtxB = ownerContext({ workspace: workspaceObject(dirB) });
	await rejectsAny(scoped.createDerivedItem(scopedCtxB, {
		kind: 'topic', scopeType: 'personal', inputs: [{ recordId: withSource.record.id, version: 1 }], content: '跨区派生',
	}));
	const derivedA = await scoped.createDerivedItem(scopedCtxA, {
		kind: 'topic', scopeType: 'workspace', inputs: [{ recordId: withSource.record.id, version: 1 }], content: 'A 主题正文',
	});
	assert.equal(await scoped.getDerivedItem(derivedA.id, scopedCtxB), undefined);
	assert.equal((await scoped.getDerivedItem(scopedCtxA, derivedA.id))?.content, 'A 主题正文');
	const recordB = await scoped.createRecord(scopedCtxB, { summary: 'B 另一记录', scopeType: 'workspace' });
	await rejectsAny(scoped.addRelation(scopedCtxB, { fromId: recordB.record.id, toId: withSource.record.id, kind: 'depends' }));

	// 纠正、停用、取代、撤销后旧派生内容立即失效。
	const personal = await enabled(t, await tempVault(t));
	const p = personal.service;
	const pctx = ownerContext();
	const base = await p.createRecord(pctx, { summary: '第一版结论', scopeType: 'personal', confirmations: { scopeExpansion: true } });
	const derived = await p.createDerivedItem(pctx, {
		kind: 'topic', scopeType: 'personal', inputs: [{ recordId: base.record.id, version: 1 }], content: '基于第一版的主题',
	});
	assert.equal(derived.status, 'valid');
	const correction = await p.correctRecord(pctx, { id: base.record.id, expectedVersion: 1, summary: '第二版结论' });
	const afterCorrect = await p.getDerivedItem(pctx, derived.id);
	assert.equal(afterCorrect?.status, 'invalid');
	assert.equal(afterCorrect?.content, undefined);
	const derived2 = await p.createDerivedItem(pctx, {
		kind: 'topic', scopeType: 'personal', inputs: [{ recordId: base.record.id, version: correction.record.version }], content: '基于第二版的主题',
	});
	const disable = await p.disableRecord(pctx, { id: base.record.id, expectedVersion: correction.record.version });
	assert.equal((await p.getDerivedItem(pctx, derived2.id))?.status, 'invalid');
	await p.undo(pctx, { operationId: disable.operationId });
	const derived3 = await p.createDerivedItem(pctx, {
		kind: 'topic', scopeType: 'personal', inputs: [{ recordId: base.record.id, version: (await p.getRecord(pctx, base.record.id))!.version }], content: '恢复后主题',
	});
	const sup = await p.supersedeRecord(pctx, { id: base.record.id, expectedVersion: (await p.getRecord(pctx, base.record.id))!.version, summary: '取代后的新结论', scopeType: 'personal' });
	assert.equal((await p.getDerivedItem(pctx, derived3.id))?.status, 'invalid');
	const derivedNew = await p.createDerivedItem(pctx, {
		kind: 'topic', scopeType: 'personal', inputs: [{ recordId: sup.record.id, version: 1 }], content: '新条目主题',
	});
	assert.equal((await p.getDerivedItem(pctx, derivedNew.id))?.status, 'valid');
	await p.undo(pctx, { operationId: sup.operationId });
	assert.equal((await p.getDerivedItem(pctx, derivedNew.id))?.status, 'invalid');
	void vault; void mkdir;
});

// 五、来源归属、回执证据、原话定位与历史授权
void test('修复5：来源保留事件工作区并当场核验授权；回执需成功凭据；排除/删除阻止写入；原话定位不含混', async t => {
	const vault = await tempVault(t);
	const store = conversationStore(vault);
	const eventWorkspace = vaultWorkspace(vault);
	const messages: Message[] = [
		{ role: 'user', content: '运行测试验证' },
		{ role: 'assistant', content: '', toolCalls: [{ id: 'call-1', name: 'Bash', input: { command: 'npm test' } }] },
		{ role: 'tool', toolCallId: 'call-1', toolName: 'Bash', content: '9 tests passed' },
		{ role: 'assistant', content: '完成' },
	];
	await store.append('conv-fix5', [
		startEntry('conv-fix5', 'task-fix5', '运行测试验证', { workspace: eventWorkspace }),
		messagesEntry('task-fix5', messages),
		finishEntry('task-fix5'),
	]);
	const dirB = await tempDirectory(t, 'scribe-fix5-b-');
	const ctxVault = ownerContext({ workspace: eventWorkspace });
	const ctxB = ownerContext({ workspace: workspaceObject(dirB) });
	let decision: { allowed: boolean; permanent?: boolean; reason?: string } = { allowed: false, reason: '虚构拒绝' };
	const service = makeService(t, vault, { conversations: store, authorizeSource: async () => decision });
	await service.updateLibrarySettings(ctxVault, { masterEnabled: true });
	await rejectsCode(service.createSource(ctxVault, { kind: 'message', conversationId: 'conv-fix5', taskId: 'task-fix5' }), 'source-invalid');
	decision = { allowed: true };
	await rejectsAny(service.createSource(ctxB, { kind: 'message', conversationId: 'conv-fix5', taskId: 'task-fix5' }));
	const source = await service.createSource(ctxVault, { kind: 'message', conversationId: 'conv-fix5', taskId: 'task-fix5' });
	const expectedWorkspaceKey = (await service.resolveWorkspace(eventWorkspace)).key;
	assert.equal(source.workspaceKey, expectedWorkspaceKey, '来源必须保留事件发生时的真实工作区');

	// 缺少成功凭据的回执不能升级为已验证经验。
	const receipt = await service.createSource(ctxVault, { kind: 'receipt', conversationId: 'conv-fix5', taskId: 'task-fix5', callId: 'call-1' });
	assert.equal(receipt.verification, 'unverified');
	await rejectsCode(service.createRecord(ctxVault, { summary: '不应验证成功', evidenceKind: 'verified', sourceIds: [receipt.id] }), 'source-invalid');

	// 明确排除后不能用于创建已验证或普通内容。
	decision = { allowed: false, permanent: false, reason: 'message-excluded' };
	const excluded = await service.verifySource(ctxVault, source.id);
	assert.equal(excluded.status, 'excluded');
	for (const evidenceKind of ['verified', 'unverified'] as const) {
		await rejectsCode(service.createRecord(ctxVault, { summary: '不应使用排除来源', evidenceKind, sourceIds: [source.id] }), 'source-invalid');
	}

	// 普通编辑改名不能把失效状态恢复为正常。
	decision = { allowed: true };
	const source2 = await service.createSource(ctxVault, { kind: 'message', conversationId: 'conv-fix5', taskId: 'task-fix5', messageId: undefined, ordinal: 0 });
	void source2;
	const store2 = conversationStore(vault);
	const sourceForInvalid = await service.createSource(ctxVault, { kind: 'message', conversationId: 'conv-fix5', taskId: 'task-fix5', messageId: undefined, ordinal: 0 }).catch(() => undefined);
	void sourceForInvalid;
	// 使用现有仍有效来源：先创建另一会话来源避免已被排除的记录。
	await store.append('conv-fix5b', [
		startEntry('conv-fix5b', 'task-fix5b', '记录一个虚构事实', { workspace: eventWorkspace }),
		messagesEntry('task-fix5b', ordinaryMessages('记录一个虚构事实', { withReceipt: false })),
		finishEntry('task-fix5b'),
	]);
	const srcB = await service.createSource(ctxVault, { kind: 'message', conversationId: 'conv-fix5b', taskId: 'task-fix5b' });
	const rec = await service.createRecord(ctxVault, { summary: '依赖仍有效来源', sourceIds: [srcB.id], evidenceKind: 'unverified' });
	decision = { allowed: false, permanent: false, reason: 'message-excluded' };
	await service.verifySource(ctxVault, srcB.id);
	assert.notEqual((await service.getRecord(ctxVault, rec.record.id))?.verification, 'ok');
	const renamed = await service.correctRecord(ctxVault, { id: rec.record.id, expectedVersion: 1, title: '只修改名称' });
	assert.equal(renamed.record.verification, 'invalid', '改标题不能恢复失效资格');
	void store2;

	// 无编号原话：首条不匹配时即使后续出现相同指令也拒绝，不返回错误序号。
	const store3 = conversationStore(vault);
	await store3.append('conv-quote', [
		startEntry('conv-quote', 'task-quote', '原始指令', { workspace: eventWorkspace }),
		messagesEntry('task-quote', [
			{ role: 'user', content: '别的开场内容' },
			{ role: 'assistant', content: '回应', toolCalls: [{ id: 'call-m', name: 'SearchMemory', input: { query: '偏好' } }] },
			{ role: 'tool', toolCallId: 'call-m', toolName: 'SearchMemory', content: '回忆回执', isError: false, shellStatus: 'success' },
			{ role: 'user', content: '原始指令' },
			{ role: 'assistant', content: '完成' },
		]),
		finishEntry('task-quote'),
	]);
	const quoteService = makeService(t, vault, { conversations: store3 });
	await quoteService.updateLibrarySettings(ctxVault, { masterEnabled: true });
	await rejectsCode(quoteService.createSource(ctxVault, { kind: 'message', conversationId: 'conv-quote', taskId: 'task-quote' }), 'unlocatable');
	await rejectsCode(quoteService.createSource(ctxVault, { kind: 'message', conversationId: 'conv-quote', taskId: 'task-quote', ordinal: 2 }), 'unlocatable');
	const memoryReceipt = await quoteService.createSource(ctxVault, { kind: 'receipt', conversationId: 'conv-quote', taskId: 'task-quote', callId: 'call-m' });
	assert.equal(memoryReceipt.verification, 'excluded');
	await rejectsCode(quoteService.createRecord(ctxVault, { summary: '不能用记忆回执验证', evidenceKind: 'verified', sourceIds: [memoryReceipt.id] }), 'source-invalid');
	const syntheticMessages: Message[] = [
		{ role: 'user', content: '正常指令' },
		{ role: 'user', content: '合成提醒', taskPrompt: { instruction: 4, references: 0, quotes: 0, notice: true } },
		{ role: 'assistant', content: '完成' },
	];
	await store3.append('conv-synthetic', [
		startEntry('conv-synthetic', 'task-syn', '正常指令', { workspace: eventWorkspace }),
		messagesEntry('task-syn', syntheticMessages),
		finishEntry('task-syn'),
	]);
	await rejectsCode(quoteService.createSource(ctxVault, { kind: 'message', conversationId: 'conv-synthetic', taskId: 'task-syn', ordinal: 1 }), 'unlocatable');

	// 复核时授权引用带上回执编号与精确序号，避免旧索引误归首条用户消息。
	let seenRef: { callId?: string; ordinal?: number; messageId?: string } | undefined;
	const refService = makeService(t, vault, {
		conversations: store3,
		authorizeSource: async ref => { seenRef = ref; return { allowed: true }; },
	});
	await refService.updateLibrarySettings(ctxVault, { masterEnabled: true });
	const receiptForRef = await refService.createSource(ctxVault, { kind: 'receipt', conversationId: 'conv-fix5', taskId: 'task-fix5', callId: 'call-1' }).catch(() => undefined);
	void receiptForRef;
	await refService.verifySource(ctxVault, memoryReceipt.id);
	assert.equal(seenRef?.callId, 'call-m');
	void store;
});

void test('修复5b：历史一次性授权核验开关、工作区、接收方与来源版本', async t => {
	const vault = await tempVault(t);
	const workspace = vaultWorkspace(vault);
	const store = conversationStore(vault);
	await store.append('conv-hist-fix', [
		startEntry('conv-hist-fix', 'task-hist-fix', '历史任务：记住虚构规则', { workspace }),
		messagesEntry('task-hist-fix', ordinaryMessages('历史任务：记住虚构规则', { withReceipt: false })),
		finishEntry('task-hist-fix'),
		startEntry('conv-hist-fix', 'task-no-workspace', '缺少工作区绑定的历史任务'),
		messagesEntry('task-no-workspace', ordinaryMessages('缺少工作区绑定的历史任务', { withReceipt: false })),
		finishEntry('task-no-workspace'),
	]);
	const service = makeService(t, vault, { conversations: store });
	const ctx = ownerContext({ workspace });
	await service.updateLibrarySettings(ctx, { masterEnabled: true });
	const preview = await service.previewHistoryExtraction(ctx, { conversationIds: ['conv-hist-fix'], recipient });
	assert.deepEqual(preview.available.map(item => item.taskId), ['task-hist-fix']);
	assert.equal(preview.skipped.some(item => item.taskId === 'task-no-workspace' && item.reason === 'workspace-unavailable'), true);
	await service.authorizeHistoryExtraction(ctx, { token: preview.token, recipient, confirm: true });

	// 缺少接收方不能完成授权。
	const noRecipientPreview = await service.previewHistoryExtraction(ctx, { conversationIds: ['conv-hist-fix'] });
	await rejectsAny(service.authorizeHistoryExtraction(ctx, { token: noRecipientPreview.token, confirm: true }));

	// 关闭总开关后旧预览不能授权。
	await service.updateLibrarySettings(ctx, { masterEnabled: false });
	const closedPreview: unknown = await service.previewHistoryExtraction(ctx, { conversationIds: ['conv-hist-fix'], recipient }).catch((error: unknown) => error);
	// 预览仍可展示，但授权必须因关闭总开关被拒。
	let tokenForClosed: string;
	if (closedPreview instanceof MemoryV2Error) {
		await service.updateLibrarySettings(ctx, { masterEnabled: true });
		const tmp = await service.previewHistoryExtraction(ctx, { conversationIds: ['conv-hist-fix'], recipient });
		await service.updateLibrarySettings(ctx, { masterEnabled: false });
		tokenForClosed = tmp.token;
	} else {
		tokenForClosed = (closedPreview as { token: string }).token;
	}
	await rejectsAny(service.authorizeHistoryExtraction(ctx, { token: tokenForClosed, recipient, confirm: true }));
	await service.updateLibrarySettings(ctx, { masterEnabled: true });

	// 更换工作区后旧预览不能授权。
	const previewA = await service.previewHistoryExtraction(ctx, { conversationIds: ['conv-hist-fix'], recipient });
	const dirB = await tempDirectory(t, 'scribe-fix5b-b-');
	await rejectsAny(service.authorizeHistoryExtraction(ownerContext({ workspace: workspaceObject(dirB) }), { token: previewA.token, recipient, confirm: true }));

	// 预览后来源版本变化必须重新预览。
	const previewB = await service.previewHistoryExtraction(ctx, { conversationIds: ['conv-hist-fix'], recipient });
	await store.append('conv-hist-fix', [{ type: 'messages', taskId: 'task-hist-fix', messages: ordinaryMessages('历史任务：记住虚构规则', { withReceipt: false }) }]);
	await rejectsAny(service.authorizeHistoryExtraction(ctx, { token: previewB.token, recipient, confirm: true }));
});

// 六、真实入口授权绑定
void test('修复6：真实入口授权绑定实际工作区、任务、排队与中途指令收窄', async () => {
	const { fixture, emptyModelResponse, fakeStream } = await import('../../../runtime/tests/agentFixture');
	const { createContextBuilder } = await import('../../context/contextBuilder');
	const { createSessionController } = await import('../../sessionController');
	const { normalizeSettings } = await import('../../settings/defaults');
	const { queuedModelDestination } = await import('../../settings/modelConnection');
	const { createConversationStore } = await import('../../storage/conversationStore');
	const { createAgentLoop } = await import('../../../runtime/agentLoop');
	const { bindAgent } = await import('../../../runtime/createAgent');
	const { createModelCoordinator } = await import('../../../runtime/modelCoordinator');
	const { createRunState } = await import('../../../runtime/runState');
	const { createToolCoordinator } = await import('../../../runtime/toolCoordinator');
	const { createToolRegistry } = await import('../../../tools');
	const { createToolExecutor } = await import('../../../tools/executor');
	const { default: testModule } = await import('node:test');
	void testModule;
	for (const scenario of ['submit', 'queue', 'steer-parent-round-disabled', 'steer-parent-revoked'] as const) {
		await testModule.test('场景 ' + scenario, async (t: TestContext) => {
			const f = await fixture(t);
			const store = createConversationStore(join(f.cwd, 'transcripts-' + scenario));
			const service = makeService(t, f.cwd, { ownerContext: '', deviceBinding: '', conversations: store });
			const settings = normalizeSettings(null);
			settings.providerId = 'test-provider';
			settings.model = 'test-model';
			settings.memoryV2 = { runtime: 'v2' };
			settings.memory = { enabled: false };
			const requests: import('../../../types').ModelRequest[] = [];
			const stream = (request: import('../../../types').ModelRequest) => {
				const response = Promise.resolve().then(async () => {
					await request.beforeSend?.('https://model.test/v1/chat');
					await request.onDispatch?.('https://model.test/v1/chat', 0);
					requests.push(request);
					await delay(200);
					return emptyModelResponse('完成');
				});
				return {
					async *[Symbol.asyncIterator]() { yield* fakeStream(await response, request.signal); },
					result: () => response,
					cancel() {},
				};
			};
			const registry = createToolRegistry([]);
			const coordinator = createModelCoordinator({ stream, contextLimits: () => ({ contextWindow: 128_000, maxTokens: 8_192 }), tracksDispatch: true }, createContextBuilder(registry, f.app));
			const tools = createToolCoordinator(f.app, createToolExecutor(registry));
			const runtime = {
				newState: createRunState, tools, models: coordinator,
				createAgent: bindAgent(createAgentLoop(coordinator, tools)),
			};
			const connection = (providerId: string, model: string) => ({ api: 'openai-completions', baseUrl: 'https://model.test/v1', providerId, model, source: 'configured' as const });
			const models = { ...coordinator, modelConnection: connection } as never;
			const destination = queuedModelDestination({ providerId: settings.providerId, model: settings.model }, connection);
			const sessions = createSessionController(f.app, settings, runtime, store, undefined, models, undefined, undefined, undefined,
				undefined, undefined, undefined, undefined, undefined, undefined, undefined, service);
			await service.updateLibrarySettings({ actor: '' }, { masterEnabled: true });
			const waitFor = async (check: () => boolean, timeout = 3000) => {
				const deadline = Date.now() + timeout;
				while (!check()) {
					if (Date.now() > deadline) throw new Error('等待条件超时');
					await delay(5);
				}
			};
			if (scenario === 'submit') {
				const submitted = sessions.submit({ conversationId: 'conv-fix6', instruction: '记住：先列风险', refs: [] }, {}, undefined, { executionMode: 'full-access' });
				await submitted.result;
				const snapshot = await store.load('conv-fix6');
				const run = snapshot.runs.at(-1)!;
				const grant = run.request.memoryV2Grant;
				assert.ok(grant);
				assert.equal(run.request.workspace?.mode, 'vault');
				const requestWorkspace = run.request.workspace; assert.ok(requestWorkspace);
				const workspaceKey = (await service.resolveWorkspace(requestWorkspace)).key;
				assert.equal(grant.workspaceKey, workspaceKey, '授权必须绑定请求保存的实际工作区');
				assert.equal(grant.taskId, submitted.taskId);
				const evaluation = await service.evaluateTaskGrant({ actor: '', workspace: run.request.workspace, conversationId: run.request.conversationId }, {
					grant,
					current: { recipient: { providerId: destination!.providerId, model: destination!.model, protocol: destination!.api, baseUrl: destination!.baseUrl, fingerprint: destination!.fingerprint }, taskId: submitted.taskId, targetVersion: targetVersionOf(run.request) },
				});
				assert.equal(evaluation.purposes.read.allowed, true, JSON.stringify(evaluation));
				return;
			}
			if (scenario === 'queue') {
				await store.enqueue('conv-fix6q', {
					id: 'fix6-q1', at: Date.now(),
					request: { conversationId: 'conv-fix6q', instruction: '排队记住：先核对版本', refs: [] },
					...(destination ? { destination } : {}),
				} as never);
				const queued = (await store.getQueued('conv-fix6q')).find(item => item.id === 'fix6-q1')!;
				const started = sessions.submitQueued(queued, {}, () => {}, { executionMode: 'full-access' });
				await started.result;
				const snapshot = await store.load('conv-fix6q');
				const run = snapshot.runs.at(-1)!;
				const queuedGrant = run.request.memoryV2Grant;
				assert.ok(queuedGrant);
				assert.equal(queuedGrant.taskId, run.state.taskId, '排队启动后授权绑定实际任务');
				assert.equal((await service.getGrant(queuedGrant.id))?.taskId, run.state.taskId);
				assert.ok(queuedGrant.workspaceKey);
				return;
			}
			const parentInstruction = scenario === 'steer-parent-round-disabled' ? '这次不要使用长期记忆，先整理步骤' : '先整理发布步骤';
			const submitted = sessions.submit({ conversationId: 'conv-fix6s', instruction: parentInstruction, refs: [] }, {}, undefined, { executionMode: 'full-access' });
			await waitFor(() => requests.length > 0);
			const parentRun = (await store.load('conv-fix6s')).runs.at(-1)!;
			const parentGrant = parentRun.request.memoryV2Grant!;
			if (scenario === 'steer-parent-revoked') {
				await service.revokeGrant({ actor: '' }, { grantId: parentGrant.id, purposes: ['read'], reason: '父任务撤权' });
			}
			await store.enqueue('conv-fix6s', {
				id: 'fix6-steer-1', at: Date.now(),
				request: { conversationId: 'conv-fix6s', instruction: '补充一条中途指令', refs: [] },
				...(destination ? { destination } : {}),
			} as never);
			const queued = (await store.getQueued('conv-fix6s')).find(item => item.id === 'fix6-steer-1')!;
			const steerResult = sessions.steer(submitted.taskId, queued).catch(() => undefined);
			let child: MemoryV2TaskGrant | undefined;
			const grantsDeadline = Date.now() + 2000;
			while (!child && Date.now() < grantsDeadline) {
				child = (await service.listGrants()).filter(grant => grant.capturedBy === 'steer').sort((x, y) => y.capturedAt - x.capturedAt)[0];
				if (!child) await delay(5);
			}
			assert.ok(child, '中途指令应捕获独立授权');
			assert.equal(child.parentGrantId, parentGrant.id);
			assert.equal(child.taskId, submitted.taskId);
			assert.equal(child.workspaceKey, parentGrant.workspaceKey);
			if (scenario === 'steer-parent-round-disabled') assert.equal(child.purposes.read.decision, 'denied');
			if (scenario === 'steer-parent-revoked') assert.equal(child.purposes.read.decision, 'denied');
			await submitted.result;
			await steerResult;
			const snapshot = await store.load('conv-fix6s');
			const steerMessage = snapshot.runs.at(-1)!.state.messages.find(message => message.id === 'steer:fix6-steer-1');
			assert.ok(steerMessage, '保存的用户指令存在');
			assert.equal(steerMessage.memoryV2Grant?.id, child.id, '保存的用户指令带对应授权快照');
			assert.equal(steerMessage.memoryV2Grant?.taskId, submitted.taskId);
		});
	}
});

// 七、授权权威性与身份变化
void test('修复7：授权以数据库为准、独立输入编号、接收方必填、实时开关、父任务撤权与重绑失效', async t => {
	const vault = await tempVault(t);
	const service = makeService(t, vault);
	const ctx = ownerContext({ conversationId: 'conv-fix7' });
	await service.updateLibrarySettings(ctx, { masterEnabled: true });
	const request = (instruction = '相同文字任务') => ({ conversationId: 'conv-fix7', instruction, refs: [] });
	const first = await service.captureGrant(ctx, { request: request(), entry: 'agent', capturedBy: 'submit', recipient, taskId: 'task-one' });
	const second = await service.captureGrant(ctx, { request: request(), entry: 'agent', capturedBy: 'submit', recipient });
	assert.notEqual(first.id, second.id, '相同文字重复提交必须生成独立授权编号');
	const boundSecond = await service.bindGrantTask(ctx, second.id, 'task-two');
	assert.equal(boundSecond.taskId, 'task-two');
	assert.equal((await service.evaluateTaskGrant(ctx, { grant: first, current: { recipient, taskId: 'task-two' } })).purposes.read.allowed, false);
	assert.equal((await service.evaluateTaskGrant(ctx, { grant: boundSecond, current: { recipient, taskId: 'task-two' } })).purposes.read.allowed, true);

	// 数据库不存在的编号与篡改快照都不被接受。
	const fake = { ...first, id: 'g_does_not_exist', purposes: { ...first.purposes } } as MemoryV2TaskGrant;
	const fakeEval = await service.evaluateTaskGrant(ctx, { grant: fake, current: { recipient, taskId: 'task-one' } });
	assert.equal(fakeEval.purposes.read.allowed, false);
	assert.equal(fakeEval.purposes.read.reason, 'grant-not-found');
	assert.equal((await service.evaluateTaskGrant(ctx, { grant: undefined, current: { recipient } })).state, 'missing');
	await service.updateLibrarySettings(ctx, { masterEnabled: false });
	const denied = await service.captureGrant(ctx, { request: request('关闭时'), entry: 'agent', capturedBy: 'submit', recipient });
	await service.updateLibrarySettings(ctx, { masterEnabled: true });
	const tampered = { ...denied, purposes: { ...denied.purposes, read: { decision: 'allowed', recipient } } } as MemoryV2TaskGrant;
	assert.equal((await service.evaluateTaskGrant(ctx, { grant: tampered, current: { recipient } })).purposes.read.allowed, false);

	// 双方接收方缺失都不能通过。
	const noRecipient = await service.captureGrant(ctx, { request: request('无接收方'), entry: 'agent', capturedBy: 'submit' });
	assert.equal(noRecipient.purposes.read.decision, 'denied');
	const withRecipient = await service.captureGrant(ctx, { request: request('有接收方'), entry: 'agent', capturedBy: 'submit', recipient });
	const missingRecipientEval = await service.evaluateTaskGrant(ctx, { grant: withRecipient, current: {} });
	assert.equal(missingRecipientEval.purposes.read.allowed, false);
	assert.equal(missingRecipientEval.purposes.read.reason, 'recipient-missing');

	// 关闭自动提取后旧快照不能继续提取；整理用途授权可用；关闭再开启总开关不恢复授权。
	await service.updateLibrarySettings(ctx, { extractEnabled: true, extractAuthorized: true, consolidateEnabled: true, consolidateAuthorized: true, deepEnabled: true, deepAuthorized: true });
	const extractGrant = await service.captureGrant(ctx, { request: request('提取任务'), entry: 'agent', capturedBy: 'submit', recipient, deepAuthorized: true, deepRecipient: { ...recipient, providerId: 'deep', model: 'deep-model' } });
	assert.equal(extractGrant.purposes['auto-extract'].decision, 'allowed');
	assert.equal(extractGrant.purposes.consolidate.decision, 'allowed');
	const extractEval = await service.evaluateTaskGrant(ctx, { grant: extractGrant, current: { recipient, deepRecipient: { ...recipient, providerId: 'deep', model: 'deep-model' } } });
	assert.equal(extractEval.purposes['auto-extract'].allowed, true);
	assert.equal(extractEval.purposes.consolidate.allowed, true, '已授权整理用途不应始终被拒');
	assert.equal(extractEval.purposes.deep.allowed, true);
	await service.updateLibrarySettings(ctx, { extractEnabled: false });
	const afterDisableExtract = await service.evaluateTaskGrant(ctx, { grant: extractGrant, current: { recipient, deepRecipient: { ...recipient, providerId: 'deep', model: 'deep-model' } } });
	assert.equal(afterDisableExtract.purposes['auto-extract'].allowed, false);
	await service.updateLibrarySettings(ctx, { masterEnabled: false });
	const clearedSettings = await service.getSettings(ctx);
	assert.equal(clearedSettings.library.extractAuthorized, false);
	assert.equal(clearedSettings.library.consolidateAuthorized, false);
	assert.equal(clearedSettings.library.deepAuthorized, false);
	await service.updateLibrarySettings(ctx, { masterEnabled: true });
	const afterReenable = await service.evaluateTaskGrant(ctx, { grant: extractGrant, current: { recipient } });
	assert.equal(afterReenable.purposes.deep.allowed, false);
	assert.equal(afterReenable.purposes.consolidate.allowed, false);
	const freshAfterReenable = await service.captureGrant(ctx, { request: request('重开后新任务'), entry: 'agent', capturedBy: 'submit', recipient });
	assert.equal(freshAfterReenable.purposes.deep.decision, 'denied');
	assert.equal(freshAfterReenable.purposes.consolidate.decision, 'denied');

	// 父任务撤权后子授权同步失效；伪造父编号不能获得授权。
	await service.updateLibrarySettings(ctx, { masterEnabled: true });
	const parent = await service.captureGrant(ctx, { request: request('父任务'), entry: 'agent', capturedBy: 'submit', recipient, taskId: 'task-parent' });
	const child = await service.captureGrant(ctx, { request: request('子插话'), entry: 'agent', capturedBy: 'steer', recipient, taskId: 'task-parent', parentGrant: parent, parentGrantId: parent.id });
	assert.equal((await service.evaluateTaskGrant(ctx, { grant: child, current: { recipient, taskId: 'task-parent' } })).purposes.read.allowed, true);
	await service.revokeGrant(ctx, { grantId: parent.id, purposes: ['read'], reason: '父任务撤权' });
	const childAfter = await service.evaluateTaskGrant(ctx, { grant: child, current: { recipient, taskId: 'task-parent' } });
	assert.equal(childAfter.purposes.read.allowed, false);
	assert.equal(childAfter.purposes['tool-write'].allowed, true);
	const fakeChild = await service.captureGrant(ctx, { request: request('伪造父'), entry: 'agent', capturedBy: 'steer', recipient, taskId: 'task-parent', parentGrantId: 'g_missing_parent' });
	assert.equal(fakeChild.purposes.read.decision === 'allowed', false);

	// 重新绑定库归属后清除模型授权，旧服务实例不能再写入。
	const rebind = makeService(t, vault, { ownerContext: 'owner-new' });
	const preview = await rebind.previewRebind();
	await rebind.confirmRebind(preview.token);
	const settingsAfter = await rebind.getSettings({ actor: 'owner-new' });
	assert.equal(settingsAfter.library.deepAuthorized, false);
	assert.equal(settingsAfter.library.consolidateAuthorized, false);
	assert.equal(settingsAfter.library.extractAuthorized, false);
	await rejectsCode(service.updateLibrarySettings(ctx, { masterEnabled: true }), 'rebind-required');
	await rejectsCode(service.createRecord(ctx, { summary: '旧实例不得写入' }), 'rebind-required');
});

// 八、去重、期限与临时任务持久化
void test('修复8：常驻多轮切换、重排、纠正后独立创建与非法期限/作用域拒绝', async t => {
	const vault = await tempVault(t);
	const { service, ctx } = await enabled(t, vault);
	const r1 = await service.createRecord(ctx, { summary: '常驻候选一', scopeType: 'workspace' });
	await service.setPin(ctx, { id: r1.record.id, pinned: true, confirmations: { pin: true } });
	await service.setPin(ctx, { id: r1.record.id, pinned: false });
	const pinnedAgain = await service.setPin(ctx, { id: r1.record.id, pinned: true, confirmations: { pin: true } });
	assert.equal(pinnedAgain.record.pinned, true, '取消后再次常驻必须生效');
	const r2 = await service.createRecord(ctx, { summary: '常驻候选二', scopeType: 'workspace', pinned: true, confirmations: { pin: true } });
	const r3 = await service.createRecord(ctx, { summary: '常驻候选三', scopeType: 'workspace', pinned: true, confirmations: { pin: true } });
	const seq1 = await service.reorderPins(ctx, { orderedIds: [r2.record.id, r1.record.id, r3.record.id] });
	const seq2 = await service.reorderPins(ctx, { orderedIds: [r3.record.id, r2.record.id, r1.record.id] });
	const seq3 = await service.reorderPins(ctx, { orderedIds: [r2.record.id, r1.record.id, r3.record.id] });
	assert.deepEqual(seq3.order, [r2.record.id, r1.record.id, r3.record.id]);
	assert.ok(seq2.configVersion > seq1.configVersion && seq3.configVersion > seq2.configVersion);
	assert.deepEqual((await service.listRecords(ctx, { pinned: true })).map(item => item.id), [r2.record.id, r1.record.id, r3.record.id]);
	await service.dispose();
	const restarted = makeService(t, vault);
	assert.deepEqual((await restarted.listRecords(ctx, { pinned: true })).map(item => item.id), [r2.record.id, r1.record.id, r3.record.id]);
	assert.equal((await restarted.getRecord(ctx, r1.record.id))?.pinned, true);

	// 创建 → 纠正 → 再独立创建原始内容，应得到新记录。
	const created = await restarted.createRecord(ctx, { summary: '可重复的原始内容', scopeType: 'workspace' });
	await restarted.correctRecord(ctx, { id: created.record.id, expectedVersion: 1, summary: '纠正后的新内容' });
	const independent = await restarted.createRecord(ctx, { summary: '可重复的原始内容', scopeType: 'workspace' });
	assert.notEqual(independent.record.id, created.record.id);
	assert.equal(independent.record.version, 1);
	assert.equal(independent.record.summary, '可重复的原始内容');
	assert.equal((await restarted.getRecord(ctx, created.record.id))?.summary, '纠正后的新内容');
	const duplicateClick = await restarted.createRecord(ctx, { summary: '可重复的原始内容', scopeType: 'workspace' });
	assert.equal(duplicateClick.duplicate, true);
	assert.equal(duplicateClick.record.id, independent.record.id);
	const editPinBase = await restarted.createRecord(ctx, { summary: '编辑常驻撤销测试', scopeType: 'workspace' });
	const editPin = await restarted.correctRecord(ctx, { id: editPinBase.record.id, expectedVersion: 1, pinned: true, confirmations: { pin: true } });
	assert.equal(editPin.record.pinned, true);
	await restarted.undo(ctx, { operationId: editPin.operationId });
	assert.equal((await restarted.getRecord(ctx, editPinBase.record.id))?.pinned, false, '撤销编辑常驻应恢复原常驻状态');

	// 非法期限、临时任务记录与作用域。
	await rejectsCode(restarted.createRecord(ctx, { summary: '期限非法', scopeType: 'workspace', validity: { from: 200, until: 100 } }), 'invalid');
	await rejectsCode(restarted.createRecord(ctx, { summary: '期限类型非法', scopeType: 'workspace', validity: { from: 'bad' as never } }), 'invalid');
	await rejectsCode(restarted.previewForm(ctx, { summary: '预览期限非法', scopeType: 'workspace', validity: { from: 100, until: 100 } }), 'invalid');
	await rejectsCode(restarted.createRecord(ctx, { summary: '临时任务不能变永久', kind: 'task', scopeType: 'workspace' }), 'invalid');
	await rejectsCode(restarted.createRecord(ctx, { summary: '任务范围需要任务键', kind: 'task', scopeType: 'task' }), 'invalid');
	const taskCtx = ownerContext({ workspace: vaultWorkspace(vault), conversationId: 'conv-task', taskId: 'task-1', targetVersion: 'target-1' });
	const taskRecord = await restarted.createRecord(taskCtx, { summary: '临时任务进度', kind: 'task', scopeType: 'task' });
	assert.equal(taskRecord.record.scope.type, 'task');
	await rejectsCode(restarted.setPin(taskCtx, { id: taskRecord.record.id, pinned: true, confirmations: { pin: true } }), 'invalid');
	const dialogWithWorkspace = ownerContext({ workspace: vaultWorkspace(vault), conversationId: 'conv-dialog', conversationKind: 'dialog' });
	await rejectsAny(restarted.createRecord(dialogWithWorkspace, { summary: '对话不能写工作区', scopeType: 'workspace' }));
	await rejectsAny(restarted.createRecord(ownerContext({ entry: 'plan' }), { summary: '计划模式不能写入' }));
});

// 九预算序列化与长度（服务部分）
void test('修复9b：预算按转义后序列化计算，短文与条件限制生效', async t => {
	const vault = await tempVault(t);
	const { service, ctx } = await enabled(t, vault);
	await service.updateLibrarySettings(ctx, { residentBudgetTokens: 200 });
	const escapedText = '<>&'.repeat(60);
	const card = { id: 'M1', version: 1, scope: 'personal', text: escapedText, when: '', at: null, refs: ['U1'], title: 'x', pinnedGroup: 'manual' as const, rank: 1 };
	const interpreted = { id: 'M1', version: 1, scope: 'personal', text: 'abc'.repeat(60), when: '', at: null, refs: ['U1'], title: 'x', pinnedGroup: 'manual' as const, rank: 1 };
	const escapedTokens = Math.ceil(Buffer.byteLength(residentPayload([card]), 'utf8') / 2);
	const rawTokens = Math.ceil(Buffer.byteLength(JSON.stringify({ items: [{ id: 'M1', v: 1, scope: 'personal', text: escapedText, when: '', at: null, refs: ['U1'] }] }), 'utf8') / 2);
	assert.ok(escapedTokens > 500, `转义后预算应明显增加，实际 ${escapedTokens}`);
	assert.ok(rawTokens < 300);
	assert.ok(renderBudgetCard(card).includes('\\u003c\\u003e\\u0026'));
	const preview = await service.previewForm(ctx, { summary: escapedText, scopeType: 'workspace', pinned: true });
	assert.equal(preview.budget.resident.items.some(item => item.id === 'draft:form'), false, '转义后超过 200 不能装入');
	assert.equal(preview.budget.resident.overflow.some(item => item.reason === '常驻超额'), true);
	await rejectsCode(service.previewForm(ctx, { summary: '长'.repeat(241), scopeType: 'workspace' }), 'invalid');
	await rejectsCode(service.previewForm(ctx, { summary: '条件过长', conditions: '条'.repeat(101), scopeType: 'workspace' }), 'invalid');
	void interpreted;
});

// 十、运行时选择与旧管线回退保护（服务层）
void test('修复10：选择 V2 但服务缺失时旧开关不能启用旧写入，运行中切换不混用管线', async t => {
	const { createSessionController } = await import('../../sessionController');
	const { normalizeSettings } = await import('../../settings/defaults');
	const { fixture, emptyModelResponse, fakeStream } = await import('../../../runtime/tests/agentFixture');
	const { createContextBuilder } = await import('../../context/contextBuilder');
	const { createConversationStore } = await import('../../storage/conversationStore');
	const { createAgentLoop } = await import('../../../runtime/agentLoop');
	const { bindAgent } = await import('../../../runtime/createAgent');
	const { createModelCoordinator } = await import('../../../runtime/modelCoordinator');
	const { createRunState } = await import('../../../runtime/runState');
	const { createToolCoordinator } = await import('../../../runtime/toolCoordinator');
	const { createToolRegistry } = await import('../../../tools');
	const { createToolExecutor } = await import('../../../tools/executor');
	const f = await fixture(t);
	const store = createConversationStore(join(f.cwd, 'transcripts-noservice'));
	const settings = normalizeSettings(null);
	settings.providerId = 'test-provider'; settings.model = 'test-model';
	settings.memoryV2 = { runtime: 'v2' }; settings.memory = { enabled: true };
	const stream = (request: import('../../../types').ModelRequest) => {
		const response = Promise.resolve().then(async () => { await request.beforeSend?.('https://model.test/v1/chat'); return emptyModelResponse('完成'); });
		return { async *[Symbol.asyncIterator]() { yield* fakeStream(await response, request.signal); }, result: () => response, cancel() {} };
	};
	const registry = createToolRegistry([]);
	const coordinator = createModelCoordinator({ stream, contextLimits: () => ({ contextWindow: 128_000, maxTokens: 8_192 }) }, createContextBuilder(registry, f.app));
	const tools = createToolCoordinator(f.app, createToolExecutor(registry));
	const runtime = { newState: createRunState, tools, models: coordinator, createAgent: bindAgent(createAgentLoop(coordinator, tools)) };
	const connection = (providerId: string, model: string) => ({ api: 'openai-completions', baseUrl: 'https://model.test/v1', providerId, model, source: 'configured' as const });
	const models = { ...coordinator, modelConnection: connection } as never;
	// 不传入 memoryV2 服务：选择 V2 时不得建立旧长期记忆备用实例，也不得捕获旧授权。
	const sessions = createSessionController(f.app, settings, runtime, store, undefined, models, undefined, undefined, undefined,
		undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined);
	const run = sessions.submit({ conversationId: 'conv-noservice', instruction: '记住：审批约定', refs: [] }, {}, undefined, { executionMode: 'full-access' });
	await run.result;
	const snapshot = await store.load('conv-noservice');
	const saved = snapshot.runs.at(-1)!;
	assert.equal(saved.request.memoryV2Grant, undefined);
	assert.equal(saved.request.memoryGrant, undefined);
	assert.equal(saved.request.memoryV2Disabled, true, '服务缺失须保留明确拒绝');

	// 运行中修改选择：已有 V2 服务时切换为旧版不会立刻把写入交给旧管线。
	const service2 = makeService(t, f.cwd, { ownerContext: '', deviceBinding: '', conversations: store });
	settings.memoryV2 = { runtime: 'v2' };
	const sessions2 = createSessionController(f.app, settings, runtime, store, undefined, models, undefined, undefined, undefined,
		undefined, undefined, undefined, undefined, undefined, undefined, undefined, service2);
	await service2.updateLibrarySettings({ actor: '' }, { masterEnabled: true });
	settings.memoryV2 = { runtime: 'legacy' };
	const switched = sessions2.submit({ conversationId: 'conv-noservice-2', instruction: '切换后任务', refs: [] }, {}, undefined, { executionMode: 'full-access' });
	await switched.result;
	const saved2 = (await store.load('conv-noservice-2')).runs.at(-1)!;
	assert.equal(saved2.request.memoryV2Grant, undefined, '运行中切到旧版不会静默使用旧管线授权');
	void TEST_OWNER;
});


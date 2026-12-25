import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { MemoryV2Error } from '../types';
import type { Message } from '../../../types';
import type { Workspace } from '../../workspace';
import {
	conversationStore, finishEntry, makeService, messagesEntry, ownerContext, startEntry, tempVault,
} from './fixtures';

const nodeRequire = createRequire(join(process.cwd(), 'package.json'));
const { DatabaseSync } = nodeRequire('node:sqlite') as {
	DatabaseSync: new (path: string) => {
		prepare(sql: string): { run(...args: unknown[]): unknown };
		close(): void;
	};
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

async function rejectsCode(promise: Promise<unknown>, code: MemoryV2Error['code']): Promise<MemoryV2Error> {
	let caught: unknown;
	try { await promise; } catch (error) { caught = error; }
	assert.ok(caught instanceof MemoryV2Error, `应抛出记忆 V2 错误，实际 ${String(caught)}`);
	assert.equal(caught.code, code, `期望错误码 ${code}，实际 ${caught.code}: ${caught.message}`);
	return caught;
}

async function rejectsAny(promise: Promise<unknown>): Promise<MemoryV2Error> {
	let caught: unknown;
	try { await promise; } catch (error) { caught = error; }
	assert.ok(caught instanceof MemoryV2Error, `应抛出记忆 V2 错误，实际 ${String(caught)}`);
	return caught;
}

function verifiedMessages(): Message[] {
	return [
		{ role: 'user', content: '执行验证任务' },
		{ role: 'assistant', content: '', toolCalls: [{ id: 'call-fix5-ok', name: 'Bash', input: { command: 'npm test' } }] },
		{ role: 'tool', toolCallId: 'call-fix5-ok', toolName: 'Bash', content: '全部通过', shellStatus: 'success', isError: false },
		{ role: 'assistant', content: '完成' },
	];
}

void test('S2-FIX5 关系1a：更正后的迟到关系与不存在版本被拒绝，停用上游后常驻保持有效并跨重启恢复', async t => {
	const vault = await tempVault(t);
	const { service, ctx } = await enabled(t, vault);
	const x = await service.createRecord(ctx, { summary: '有效前提 X：虚构上游', scopeType: 'workspace' });
	const y = await service.createRecord(ctx, {
		summary: '常驻 Y：待更正后迟到关联', scopeType: 'workspace', pinned: true, confirmations: { pin: true },
	});
	const corrected = await service.correctRecord(ctx, { id: y.record.id, expectedVersion: 1, summary: '常驻 Y：已更正到第二版' });
	assert.equal(corrected.record.version, 2);

	// 迟到关系声称 Y 仍是版本 1，必须返回冲突。
	const late = await rejectsCode(service.addRelation(ctx, {
		fromId: y.record.id, toId: x.record.id, kind: 'depends', fromVersion: 1,
	}), 'conflict');
	assert.equal(late.details?.reason, 'relation-version-stale');

	// 另一个常驻记录指定不存在的自身版本 89，必须拒绝。
	const z = await service.createRecord(ctx, {
		summary: '常驻 Z：不存在自身版本', scopeType: 'workspace', pinned: true, confirmations: { pin: true },
	});
	await rejectsAny(service.addRelation(ctx, { fromId: z.record.id, toId: x.record.id, kind: 'depends', fromVersion: 89 }));

	// 五类关系两端的不存在版本都必须拒绝。
	for (const kind of ['source', 'supplement', 'depends', 'conflict', 'supersedes'] as const) {
		await rejectsAny(service.addRelation(ctx, { fromId: y.record.id, toId: x.record.id, kind, toVersion: 89 }));
		await rejectsAny(service.addRelation(ctx, { fromId: y.record.id, toId: x.record.id, kind, fromVersion: 89 }));
	}

	// 停用 X 后，被拒绝的迟到关系不得让 Y/Z 变成待核验或退出常驻预览。
	await service.disableRecord(ctx, { id: x.record.id, expectedVersion: 1 });
	for (const id of [y.record.id, z.record.id]) {
		const current = await service.getRecord(ctx, id);
		assert.equal(current?.status, 'active');
		assert.equal(current?.verification, 'ok', '被拒绝的关系不得影响当前版本核验状态');
	}
	let preview = await service.previewForm(ctx, { summary: '常驻预览草稿', scopeType: 'workspace', pinned: true });
	assert.equal(preview.budget.resident.items.some(item => item.id === y.record.id), true, 'Y 应继续可进入常驻预览');
	assert.equal(preview.budget.resident.items.some(item => item.id === z.record.id), true, 'Z 应继续可进入常驻预览');

	// 重启后主动复核仍能恢复并保持常驻。
	await service.dispose();
	const reopened = makeService(t, vault);
	preview = await reopened.previewForm(ctx, { summary: '重启后常驻预览草稿', scopeType: 'workspace', pinned: true });
	assert.equal(preview.budget.resident.items.some(item => item.id === y.record.id), true);
	assert.equal(preview.budget.resident.items.some(item => item.id === z.record.id), true);
	assert.equal((await reopened.verifyRecordSources(ctx, y.record.id)).verification, 'ok', '重启复核 Y 应恢复正常');
	assert.equal((await reopened.verifyRecordSources(ctx, z.record.id)).verification, 'ok', '重启复核 Z 应恢复正常');
});

void test('S2-FIX5 关系1b：五类关系两端版本都核验，合法关系在停用恢复生命周期中保持约束', async t => {
	const vault = await tempVault(t);
	const { service, ctx } = await enabled(t, vault);
	const x = await service.createRecord(ctx, { summary: '正常关系目标 X', scopeType: 'workspace' });
	const y = await service.createRecord(ctx, { summary: '正常关系起点 Y', scopeType: 'workspace' });

	// 目标端旧版本在纠正后属于迟到变更，必须返回冲突。
	const upstream = await service.createRecord(ctx, { summary: '会被纠正的上游', scopeType: 'workspace' });
	await service.correctRecord(ctx, { id: upstream.record.id, expectedVersion: 1, summary: '会被纠正的上游（第二版）' });
	await rejectsCode(service.addRelation(ctx, {
		fromId: y.record.id, toId: upstream.record.id, kind: 'supplement', toVersion: 1,
	}), 'conflict');
	await rejectsCode(service.addRelation(ctx, {
		fromId: y.record.id, toId: upstream.record.id, kind: 'depends', toVersion: 1,
	}), 'conflict');

	// 五类关系都支持当前版本的合法写入。
	for (const kind of ['source', 'supplement', 'conflict', 'supersedes'] as const) {
		const relation = await service.addRelation(ctx, { fromId: y.record.id, toId: x.record.id, kind });
		assert.equal(relation.kind, kind);
		assert.equal(relation.fromVersion, 1);
		assert.equal(relation.toVersion, 1);
	}

	// 合法依赖在停用、恢复后仍保留约束：前提停用后下游进入待核验并跨重启不能自行恢复。
	const premise = await service.createRecord(ctx, { summary: '生命周期前提 P', scopeType: 'workspace' });
	const downstream = await service.createRecord(ctx, {
		summary: '生命周期下游 Q', scopeType: 'workspace', pinned: true, confirmations: { pin: true },
	});
	const relation = await service.addRelation(ctx, { fromId: downstream.record.id, toId: premise.record.id, kind: 'depends' });
	assert.equal(relation.kind, 'depends');
	const disabledDownstream = await service.disableRecord(ctx, { id: downstream.record.id, expectedVersion: 1 });
	const restoredDownstream = await service.restoreRecord(ctx, { id: downstream.record.id, expectedVersion: disabledDownstream.record.version });
	assert.equal(restoredDownstream.record.status, 'active', '前提有效时下游可以恢复');
	assert.equal((await service.verifyRecordSources(ctx, downstream.record.id)).verification, 'ok');
	await service.disableRecord(ctx, { id: premise.record.id, expectedVersion: 1 });
	assert.notEqual((await service.getRecord(ctx, downstream.record.id))?.verification, 'ok', '前提停用后下游必须失效');
	const blockedPreview = await service.previewForm(ctx, { summary: '失效后常驻预览草稿', scopeType: 'workspace', pinned: true });
	assert.equal(blockedPreview.budget.resident.items.some(item => item.id === downstream.record.id), false);
	await service.dispose();
	const reopened = makeService(t, vault);
	assert.notEqual((await reopened.verifyRecordSources(ctx, downstream.record.id)).verification, 'ok', '重启复核仍受生命周期依赖约束');
});

void test('S2-FIX5 关系1c：残留在旧版本上的依赖边不影响已更正版本，失效传播只针对当前版本', async t => {
	const vault = await tempVault(t);
	let { service, ctx } = await enabled(t, vault);
	const x = await service.createRecord(ctx, { summary: '残留关系测试上游 X', scopeType: 'workspace' });
	const y = await service.createRecord(ctx, {
		summary: '已更正到第二版的 Y', scopeType: 'workspace', pinned: true, confirmations: { pin: true },
	});
	await service.correctRecord(ctx, { id: y.record.id, expectedVersion: 1, summary: '已更正到第二版的 Y（修订）' });
	const z = await service.createRecord(ctx, {
		summary: '自身版本不存在的 Z', scopeType: 'workspace', pinned: true, confirmations: { pin: true },
	});
	const dbPath = service.dbPath;
	await service.dispose();
	const db = new DatabaseSync(dbPath);
	try {
		db.prepare(`INSERT INTO relations(id, kind, from_id, from_version, to_id, to_version, created_at, created_by)
			VALUES (?, 'depends', ?, ?, ?, ?, ?, ?)`).run('rel-stale-y', y.record.id, 1, x.record.id, 1, 1, 'fixture-owner');
		db.prepare(`INSERT INTO relations(id, kind, from_id, from_version, to_id, to_version, created_at, created_by)
			VALUES (?, 'depends', ?, ?, ?, ?, ?, ?)`).run('rel-stale-z', z.record.id, 89, x.record.id, 1, 1, 'fixture-owner');
	} finally { db.close(); }

	service = makeService(t, vault);
	assert.equal((await service.verifyRecordSources(ctx, y.record.id)).verification, 'ok', '旧版本依赖边不得影响已更正版本');
	assert.equal((await service.verifyRecordSources(ctx, z.record.id)).verification, 'ok', '不存在的自身版本关系不得影响当前记录');
	await service.disableRecord(ctx, { id: x.record.id, expectedVersion: 1 });
	assert.equal((await service.getRecord(ctx, y.record.id))?.verification, 'ok', '失效传播不得命中旧版本关系');
	assert.equal((await service.getRecord(ctx, z.record.id))?.verification, 'ok', '失效传播不得命中不存在版本关系');
	const preview = await service.previewForm(ctx, { summary: '常驻预览草稿', scopeType: 'workspace', pinned: true });
	assert.equal(preview.budget.resident.items.some(item => item.id === y.record.id), true);
	assert.equal(preview.budget.resident.items.some(item => item.id === z.record.id), true);
	await service.dispose();
	const reopened = makeService(t, vault);
	assert.equal((await reopened.verifyRecordSources(ctx, y.record.id)).verification, 'ok');
	assert.equal((await reopened.getRecord(ctx, y.record.id))?.verification, 'ok');
});

void test('S2-FIX5 常驻2a：编辑新增常驻与直接设置共用前提判定，依赖失效时预览与提交都拒绝且不写新版本', async t => {
	const vault = await tempVault(t);
	const store = conversationStore(vault);
	await store.append('conv-fix5-pin', [
		startEntry('conv-fix5-pin', 'task-fix5-pin', '执行验证任务', { workspace: vaultWorkspace(vault) }),
		messagesEntry('task-fix5-pin', verifiedMessages()),
		finishEntry('task-fix5-pin'),
	]);
	const service = makeService(t, vault, { conversations: store });
	const ctx = ownerContext({ workspace: vaultWorkspace(vault), conversationId: 'conv-fix5-pin' });
	await service.updateLibrarySettings(ctx, { masterEnabled: true });
	const receipt = await service.createSource(ctx, { kind: 'receipt', conversationId: 'conv-fix5-pin', taskId: 'task-fix5-pin', callId: 'call-fix5-ok' });
	const x = await service.createRecord(ctx, { summary: '依赖前提 X：虚构已验证前提', scopeType: 'workspace' });
	const y = await service.createRecord(ctx, {
		summary: '已验证经验 Y 的短文', title: '已验证经验 Y', body: '完整步骤：先验证再常驻',
		kind: 'experience', evidenceKind: 'verified', sourceIds: [receipt.id], scopeType: 'workspace',
	});
	await service.addRelation(ctx, { fromId: y.record.id, toId: x.record.id, kind: 'depends' });

	// 彻底清除前提后，Y 进入待核验。
	const prepared = await service.preparePurge(ctx, x.record.id);
	await service.purgeRecord(ctx, { id: x.record.id, token: prepared.token });
	const pending = await service.getRecord(ctx, y.record.id);
	assert.equal(pending?.version, 1);
	assert.equal(pending?.pinned, false);
	assert.notEqual(pending?.verification, 'ok');

	// 直接设置常驻正确拒绝。
	const direct = await rejectsAny(service.setPin(ctx, { id: y.record.id, pinned: true, confirmations: { pin: true } }));
	assert.equal(direct.details?.reason, 'dependency-invalidated');

	// 编辑预览不得把草稿显示成可生效常驻。
	assert.ok(pending);
	const previewError = await rejectsAny(service.previewForm(ctx, {
		recordId: y.record.id, kind: 'experience', title: pending.title, summary: pending.summary, body: pending.body,
		conditions: pending.conditions, scopeType: 'workspace', pinned: true,
	}));
	assert.equal(previewError.details?.reason, 'dependency-invalidated');

	// 编辑提交不得成功新增常驻标记或写入新版本。
	const editInput = {
		id: y.record.id, expectedVersion: 1, title: pending.title, summary: pending.summary, body: pending.body,
		conditions: pending.conditions, kind: 'experience' as const, scopeType: 'workspace' as const,
		pinned: true, confirmations: { pin: true },
	};
	const submitError = await rejectsAny(service.correctRecord(ctx, editInput));
	assert.equal(submitError.details?.reason, 'dependency-invalidated');
	let unchanged = await service.getRecord(ctx, y.record.id);
	assert.equal(unchanged?.version, 1, '拒绝时不得写入新版本');
	assert.equal(unchanged?.pinned, false, '拒绝时不得新增常驻标记');
	assert.equal(unchanged?.evidenceKind, 'verified');

	// 重启后保持一致。
	await service.dispose();
	const reopened = makeService(t, vault, { conversations: conversationStore(vault) });
	unchanged = await reopened.getRecord(ctx, y.record.id);
	assert.equal(unchanged?.version, 1);
	assert.equal(unchanged?.pinned, false);
	await rejectsAny(reopened.correctRecord(ctx, editInput));
	assert.equal((await reopened.getRecord(ctx, y.record.id))?.version, 1);
});

void test('S2-FIX5 常驻2b：取消常驻、普通合法编辑与有效依赖下新增常驻仍可用', async t => {
	const vault = await tempVault(t);
	const { service, ctx } = await enabled(t, vault);
	const x = await service.createRecord(ctx, { summary: '有效前提 X2', scopeType: 'workspace' });
	const y = await service.createRecord(ctx, {
		summary: '已常驻待取消 Y2', title: '已常驻待取消 Y2', scopeType: 'workspace', pinned: true, confirmations: { pin: true },
	});
	await service.addRelation(ctx, { fromId: y.record.id, toId: x.record.id, kind: 'depends' });
	const z = await service.createRecord(ctx, { summary: '合法待新增常驻 Z2', title: '合法待新增常驻 Z2', scopeType: 'workspace' });
	await service.addRelation(ctx, { fromId: z.record.id, toId: x.record.id, kind: 'depends' });

	// 依赖有效时编辑新增常驻可以预览并保存。
	const preview = await service.previewForm(ctx, {
		recordId: z.record.id, title: z.record.title, summary: z.record.summary, body: z.record.body,
		conditions: z.record.conditions, scopeType: 'workspace', pinned: true,
	});
	assert.equal(preview.budget.resident.items.some(item => item.id === z.record.id), true, '合法依赖的常驻预览应计入候选');
	const pinnedZ = await service.correctRecord(ctx, {
		id: z.record.id, expectedVersion: 1, title: z.record.title, summary: z.record.summary, body: z.record.body,
		conditions: z.record.conditions, kind: z.record.kind, scopeType: 'workspace', pinned: true, confirmations: { pin: true },
	});
	assert.equal(pinnedZ.record.pinned, true);
	assert.equal(pinnedZ.record.verification, 'ok');

	// 前提失效后的待核验常驻仍可取消常驻。
	const prepared = await service.preparePurge(ctx, x.record.id);
	await service.purgeRecord(ctx, { id: x.record.id, token: prepared.token });
	const yPending = await service.getRecord(ctx, y.record.id);
	assert.notEqual(yPending?.verification, 'ok');
	assert.equal(yPending?.pinned, true, '失效后存储上的原常驻标记仍在，需允许取消');
	const unpinned = await service.correctRecord(ctx, {
		id: y.record.id, expectedVersion: y.record.version, title: y.record.title, summary: y.record.summary,
		body: y.record.body, conditions: y.record.conditions, kind: y.record.kind, scopeType: 'workspace', pinned: false,
	});
	assert.equal(unpinned.record.pinned, false);
	assert.equal(unpinned.record.status, 'active');
	assert.notEqual(unpinned.record.verification, 'ok', '取消常驻不冒充恢复正常核验');

	// 普通合法编辑仍可用。
	const w = await service.createRecord(ctx, { summary: '普通编辑原内容', title: '普通编辑原内容', scopeType: 'workspace' });
	const edited = await service.correctRecord(ctx, {
		id: w.record.id, expectedVersion: 1, title: w.record.title, summary: '普通编辑后的内容',
		body: w.record.body, conditions: w.record.conditions, kind: w.record.kind, scopeType: 'workspace', pinned: false,
	});
	assert.equal(edited.record.version, 2);
	assert.equal(edited.record.summary, '普通编辑后的内容');
});

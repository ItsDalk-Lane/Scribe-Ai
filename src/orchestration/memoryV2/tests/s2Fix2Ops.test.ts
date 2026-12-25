import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { MemoryV2Error } from '../types';
import { makeService, ownerContext, tempVault, conversationStore, startEntry, messagesEntry, finishEntry } from './fixtures';
import type { Workspace } from '../../workspace';

function vaultWorkspace(vault: string): Workspace {
	return { mode: 'vault', path: vault };
}

async function rejectsCode(promise: Promise<unknown>, code: MemoryV2Error['code']): Promise<void> {
	let caught: unknown;
	try { await promise; } catch (error) { caught = error; }
	assert.ok(caught instanceof MemoryV2Error, `应抛出记忆 V2 错误，实际 ${String(caught)}`);
	assert.equal(caught.code, code, `期望错误码 ${code}，实际 ${caught.code}: ${caught.message}`);
}

async function rejectsAny(promise: Promise<unknown>): Promise<void> {
	let caught: unknown;
	try { await promise; } catch (error) { caught = error; }
	assert.ok(caught, '应拒绝操作');
}

async function enabled(t: TestContext, vault: string, overrides: Parameters<typeof makeService>[2] = {}) {
	const service = makeService(t, vault, overrides);
	const ctx = ownerContext({ workspace: vaultWorkspace(vault) });
	await service.updateLibrarySettings(ctx, { masterEnabled: true });
	return { service, ctx };
}

void test('S2-FIX2 修复8a：显式操作号绑定动作、目标及归一化内容；不同内容或目标同号冲突', async t => {
	const vault = await tempVault(t);
	const { service, ctx } = await enabled(t, vault);
	const first = await service.createRecord(ctx, { summary: '同一操作号的第一份内容', scopeType: 'workspace', operationId: 'op-shared-fix2' });
	assert.equal(first.duplicate, false);
	// 相同内容重试返回已有结果。
	const retry = await service.createRecord(ctx, { summary: '同一操作号的第一份内容', scopeType: 'workspace', operationId: 'op-shared-fix2' });
	assert.equal(retry.duplicate, true);
	assert.equal(retry.record.id, first.record.id);
	// 同一操作号提交不同内容必须冲突，不能返回第一份内容。
	await rejectsCode(service.createRecord(ctx, { summary: '同一操作号的第二份不同内容', scopeType: 'workspace', operationId: 'op-shared-fix2' }), 'conflict');
	// 同一操作号用于不同目标（更正）必须冲突。
	await rejectsCode(service.correctRecord(ctx, { id: first.record.id, expectedVersion: 1, summary: '更正第一份', operationId: 'op-shared-fix2' }), 'conflict');
	const corrected = await service.correctRecord(ctx, { id: first.record.id, expectedVersion: 1, summary: '第一份已更正', operationId: 'op-correct-1' });
	assert.equal(corrected.record.summary, '第一份已更正');
	await rejectsCode(service.correctRecord(ctx, { id: first.record.id, expectedVersion: 1, summary: '不同更正内容', operationId: 'op-correct-1' }), 'conflict');

	// 用 X 的常驻操作号对 Y 常驻必须冲突，不能返回 X 的旧配置版本。
	const x = await service.createRecord(ctx, { summary: '常驻目标 X', scopeType: 'workspace' });
	const y = await service.createRecord(ctx, { summary: '常驻目标 Y', scopeType: 'workspace' });
	const pinX = await service.setPin(ctx, { id: x.record.id, pinned: true, confirmations: { pin: true }, operationId: 'op-pin-shared' });
	assert.equal(pinX.duplicate, false);
	await rejectsCode(service.setPin(ctx, { id: y.record.id, pinned: true, confirmations: { pin: true }, operationId: 'op-pin-shared' }), 'conflict');
	const yAfter = await service.getRecord(ctx, y.record.id);
	assert.equal(yAfter?.pinned, false, '冲突操作不得把 Y 设为常驻');
	// 对 X 同一真实操作重试仍是重复。
	const pinXRetry = await service.setPin(ctx, { id: x.record.id, pinned: true, confirmations: { pin: true }, operationId: 'op-pin-shared' });
	assert.equal(pinXRetry.duplicate, true);
	assert.equal(pinXRetry.configVersion, pinX.configVersion);
});

void test('S2-FIX2 修复8b：撤销保存并核对类别、常驻配置版本；遗忘撤销准确解除本次屏蔽', async t => {
	const vault = await tempVault(t);
	const seeded = conversationStore(vault);
	await seeded.append('conv-fix2-forget', [
		startEntry('conv-fix2-forget', 'task-fix2-forget', '记住：来源遗忘撤销检查', { workspace: vaultWorkspace(vault) }),
		messagesEntry('task-fix2-forget', [
			{ role: 'user', content: '记住：来源遗忘撤销检查' },
			{ role: 'assistant', content: '完成' },
		]),
		finishEntry('task-fix2-forget'),
	]);
	const { service, ctx } = await enabled(t, vault, { conversations: seeded });

	// 认知改为经历后撤销必须恢复原类别。
	const cognition = await service.createRecord(ctx, { summary: '原认知结论', kind: 'cognition', scopeType: 'workspace' });
	const toEpisode = await service.correctRecord(ctx, { id: cognition.record.id, expectedVersion: 1, kind: 'episode', summary: '改成经历' });
	assert.equal(toEpisode.record.kind, 'episode');
	const undoneKind = await service.undo(ctx, { operationId: toEpisode.operationId });
	assert.equal(undoneKind.records.find(item => item.id === cognition.record.id)?.kind, 'cognition', '撤销类别变更必须恢复原类别');

	// 编辑取消常驻后独立常驻/取消，再撤销旧编辑不能覆盖最新取消状态。
	const pinned = await service.createRecord(ctx, {
		summary: '常驻配置版本测试', scopeType: 'workspace', pinned: true, confirmations: { pin: true },
	});
	const editUnpin = await service.correctRecord(ctx, {
		id: pinned.record.id, expectedVersion: 1, summary: '常驻配置版本测试', pinned: false,
	});
	assert.equal(editUnpin.record.pinned, false);
	await service.setPin(ctx, { id: pinned.record.id, pinned: true, confirmations: { pin: true } });
	await service.setPin(ctx, { id: pinned.record.id, pinned: false });
	await rejectsAny(service.undo(ctx, { operationId: editUnpin.operationId }));
	const latestPin = await service.getRecord(ctx, pinned.record.id);
	assert.equal(latestPin?.pinned, false, '撤销旧编辑不得覆盖后续独立取消常驻');

	// 遗忘后撤销，再独立保存相同内容应允许；其他记录的遗忘屏蔽不得被误解除。
	const contentA = '唯一虚构遗忘内容甲-不重复';
	const contentB = '唯一虚构遗忘内容乙-不重复';
	const recordA = await service.createRecord(ctx, { summary: contentA, scopeType: 'workspace' });
	const recordB = await service.createRecord(ctx, { summary: contentB, scopeType: 'workspace' });
	const forgetA = await service.forgetRecord(ctx, { id: recordA.record.id, expectedVersion: 1 });
	const forgetB = await service.forgetRecord(ctx, { id: recordB.record.id, expectedVersion: 1 });
	assert.ok(forgetA.operationId && forgetB.operationId);
	await service.undo(ctx, { operationId: forgetA.operationId });
	const recreatedA = await service.createRecord(ctx, { summary: contentA, scopeType: 'workspace' });
	assert.equal(recreatedA.record.summary, contentA, '撤销遗忘后同内容应能独立保存');
	await rejectsCode(service.createRecord(ctx, { summary: contentB, scopeType: 'workspace' }), 'blocked');
	// 来源内容在撤销遗忘后也可再次引用同一来源。
	const source = await service.createSource(ctx, { kind: 'message', conversationId: 'conv-fix2-forget', taskId: 'task-fix2-forget' });
	const withSource = await service.createRecord(ctx, { summary: '依赖来源的记录', sourceIds: [source.id], evidenceKind: 'unverified' });
	const forgotten = await service.forgetRecord(ctx, { id: withSource.record.id, expectedVersion: 1 });
	await service.undo(ctx, { operationId: forgotten.operationId });
	const reused = await service.createRecord(ctx, { summary: '依赖来源的记录', sourceIds: [source.id], evidenceKind: 'unverified' });
	assert.equal(reused.record.status, 'active');
	const otherInVault = await service.createRecord(ctx, { summary: '同源其他独立事实', sourceIds: [source.id], evidenceKind: 'unverified' });
	assert.equal(otherInVault.record.status, 'active');
});

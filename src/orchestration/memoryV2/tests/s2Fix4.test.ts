import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { MemoryV2Error } from '../types';
import type { MemoryV2Source, MemoryV2SourceQuery } from '../types';
import type { Workspace } from '../../workspace';
import {
	conversationStore, finishEntry, makeService, messagesEntry, ordinaryMessages, ownerContext, startEntry, tempVault,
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

async function enabled(t: Parameters<typeof makeService>[0], vault: string, overrides: Parameters<typeof makeService>[2] = {}) {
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

async function rejectsAny(promise: Promise<unknown>): Promise<unknown> {
	let caught: unknown;
	try { await promise; } catch (error) { caught = error; }
	assert.ok(caught, '应拒绝操作');
	return caught;
}

async function seedMultiTaskConversation(vault: string, id: string, tasks: { taskId: string; instruction: string }[]) {
	const store = conversationStore(vault);
	const entries = tasks.flatMap(task => [
		startEntry(id, task.taskId, task.instruction, { workspace: vaultWorkspace(vault) }),
		messagesEntry(task.taskId, ordinaryMessages(task.instruction)),
		finishEntry(task.taskId),
	]);
	await store.append(id, entries);
	return store;
}

function sha(value: string): string {
	return createHash('sha256').update(value).digest('hex');
}

/** 复现旧实现按调用方自填分支算出的伪造身份与屏蔽键，用于检验复核是否重算真实谱系。 */
function forgedBranchKeys(source: MemoryV2Source, fakeBranch: string): { identityKey: string; blockKey: string } {
	const kind = source.kind;
	const taskId = source.taskId ?? '';
	const messageId = source.messageId;
	const ordinal = source.ordinal;
	const callId = source.callId ?? '';
	const identityParts = kind === 'conversation'
		? ['conversation', fakeBranch]
		: kind === 'task'
			? ['task', fakeBranch, taskId]
			: kind === 'message'
				? ['message', fakeBranch, taskId, messageId ?? ordinal]
				: ['receipt', fakeBranch, taskId, callId];
	const blockParts = kind === 'conversation'
		? ['conversation', fakeBranch]
		: kind === 'task'
			? ['task', fakeBranch, taskId]
			: kind === 'message'
				? messageId ? ['message', fakeBranch, taskId, messageId] : ['message-ordinal', fakeBranch, taskId, ordinal]
				: ['receipt', fakeBranch, taskId, callId];
	return {
		identityKey: sha('scribe-memory-v2-source\0' + JSON.stringify(identityParts)),
		blockKey: sha('scribe-memory-v2-block\0' + JSON.stringify(blockParts)),
	};
}

void test('S2-FIX4 依赖1a：停用或忘记下游后清除前提，恢复、撤销与跨重启均不能使其复活', async t => {
	const vault = await tempVault(t);
	const { service, ctx } = await enabled(t, vault);
	const upstream = await service.createRecord(ctx, { summary: '前提 X：虚构上游条件', scopeType: 'workspace' });
	const downstream = await service.createRecord(ctx, {
		summary: '常驻下游 Y：依赖上游条件', scopeType: 'workspace', pinned: true, confirmations: { pin: true },
	});
	await service.addRelation(ctx, { fromId: downstream.record.id, toId: upstream.record.id, kind: 'depends' });

	// 停用 Y 后彻底清除 X：恢复与撤销停用都必须拒绝。
	const disabled = await service.disableRecord(ctx, { id: downstream.record.id, expectedVersion: 1 });
	const purgeX = await service.preparePurge(ctx, upstream.record.id);
	await service.purgeRecord(ctx, { id: upstream.record.id, token: purgeX.token });
	await rejectsAny(service.restoreRecord(ctx, { id: downstream.record.id, expectedVersion: disabled.record.version }));
	await rejectsAny(service.undo(ctx, { operationId: disabled.operationId }));
	assert.equal((await service.getRecord(ctx, downstream.record.id))?.status, 'disabled', '恢复与撤销失败后应保持停用');
	const previewDisabled = await service.previewForm(ctx, { summary: '常驻预览草稿', scopeType: 'workspace', pinned: true });
	assert.equal(previewDisabled.budget.resident.items.some(item => item.id === downstream.record.id), false, '恢复被拒后不得进入常驻');

	// 忘记 Y 后彻底清除 X：撤销忘记也必须拒绝。
	const upstream2 = await service.createRecord(ctx, { summary: '前提 X2：第二个上游条件', scopeType: 'workspace' });
	const downstream2 = await service.createRecord(ctx, {
		summary: '常驻下游 Y2：依赖第二个上游条件', scopeType: 'workspace', pinned: true, confirmations: { pin: true },
	});
	await service.addRelation(ctx, { fromId: downstream2.record.id, toId: upstream2.record.id, kind: 'depends' });
	const forgotten = await service.forgetRecord(ctx, { id: downstream2.record.id, expectedVersion: 1 });
	const purgeX2 = await service.preparePurge(ctx, upstream2.record.id);
	await service.purgeRecord(ctx, { id: upstream2.record.id, token: purgeX2.token });
	await rejectsAny(service.undo(ctx, { operationId: forgotten.operationId }));
	assert.equal((await service.getRecord(ctx, downstream2.record.id, { includeForgotten: true }))?.status, 'forgotten', '撤销忘记失败后应保持忘记');

	// 跨重启：不能借旧核验结论恢复有效，也不能生成主题。
	await service.dispose();
	const reopened = makeService(t, vault);
	const previewRestart = await reopened.previewForm(ctx, { summary: '重启后常驻预览草稿', scopeType: 'workspace', pinned: true });
	assert.equal(previewRestart.budget.resident.items.some(item => item.id === downstream.record.id), false);
	assert.notEqual((await reopened.getRecord(ctx, downstream.record.id))?.verification, 'ok');
	await rejectsAny(reopened.createDerivedItem(ctx, {
		kind: 'topic', scopeType: 'workspace', inputs: [{ recordId: downstream.record.id, version: disabled.record.version }], content: '不得生成主题',
	}));
	await rejectsAny(reopened.undo(ctx, { operationId: forgotten.operationId }));
	assert.equal((await reopened.getRecord(ctx, downstream2.record.id, { includeForgotten: true }))?.status, 'forgotten');
});

void test('S2-FIX4 依赖1b：建立依赖核验前提状态、有效期、版本与完整链路；共享上游可恢复，真实循环被拒绝', async t => {
	const vault = await tempVault(t);
	const { service, ctx } = await enabled(t, vault);
	const y = await service.createRecord(ctx, { summary: '有效常驻下游 Y', scopeType: 'workspace', pinned: true, confirmations: { pin: true } });

	// 指向已停用、已过期或不存在的上游版本都必须拒绝。
	const disabledUpstream = await service.createRecord(ctx, { summary: '已停用的上游', scopeType: 'workspace' });
	await service.disableRecord(ctx, { id: disabledUpstream.record.id, expectedVersion: 1 });
	await rejectsAny(service.addRelation(ctx, { fromId: y.record.id, toId: disabledUpstream.record.id, kind: 'depends' }));
	const activeUpstream = await service.createRecord(ctx, { summary: '有效上游 X', scopeType: 'workspace' });
	await rejectsAny(service.addRelation(ctx, { fromId: y.record.id, toId: activeUpstream.record.id, kind: 'depends', toVersion: 89 }));
	const expiredUpstream = await service.createRecord(ctx, {
		summary: '已过期上游', scopeType: 'workspace', validity: { from: 1, until: 2 },
	});
	await rejectsAny(service.addRelation(ctx, { fromId: y.record.id, toId: expiredUpstream.record.id, kind: 'depends' }));

	// 上游版本变化后，下游复核与恢复都不能沿用旧关系。
	const versioned = await service.createRecord(ctx, { summary: '会有新版本的上游', scopeType: 'workspace' });
	const dependent = await service.createRecord(ctx, { summary: '依赖会变版本的上游', scopeType: 'workspace' });
	await service.addRelation(ctx, { fromId: dependent.record.id, toId: versioned.record.id, kind: 'depends' });
	await service.correctRecord(ctx, { id: versioned.record.id, expectedVersion: 1, summary: '会有新版本的上游（已更正）' });
	const rechecked = await service.verifyRecordSources(ctx, dependent.record.id);
	assert.notEqual(rechecked.verification, 'ok', '上游版本变化后下游复核不得恢复为正常');
	const disabledDependent = await service.disableRecord(ctx, { id: dependent.record.id, expectedVersion: 1 });
	await rejectsAny(service.restoreRecord(ctx, { id: dependent.record.id, expectedVersion: disabledDependent.record.version }));

	// 合法共享同一有效上游不是循环：U 停用后必须可以恢复并回到常驻。
	const sharedRoot = await service.createRecord(ctx, { summary: '共享有效前提 X', scopeType: 'workspace' });
	const branchY = await service.createRecord(ctx, { summary: '分支 Y 依赖 X', scopeType: 'workspace' });
	const branchZ = await service.createRecord(ctx, { summary: '分支 Z 依赖 X', scopeType: 'workspace' });
	const union = await service.createRecord(ctx, { summary: '联合 U 同时依赖 Y 与 Z', scopeType: 'workspace', pinned: true, confirmations: { pin: true } });
	await service.addRelation(ctx, { fromId: branchY.record.id, toId: sharedRoot.record.id, kind: 'depends' });
	await service.addRelation(ctx, { fromId: branchZ.record.id, toId: sharedRoot.record.id, kind: 'depends' });
	await service.addRelation(ctx, { fromId: union.record.id, toId: branchY.record.id, kind: 'depends' });
	await service.addRelation(ctx, { fromId: union.record.id, toId: branchZ.record.id, kind: 'depends' });
	const disabledUnion = await service.disableRecord(ctx, { id: union.record.id, expectedVersion: 1 });
	const restoredUnion = await service.restoreRecord(ctx, { id: union.record.id, expectedVersion: disabledUnion.record.version });
	assert.equal(restoredUnion.record.status, 'active', '共享同一有效前提不是循环，应允许恢复');
	const preview = await service.previewForm(ctx, { summary: '常驻预览草稿', scopeType: 'workspace', pinned: true });
	assert.equal(preview.budget.resident.items.some(item => item.id === union.record.id), true);

	// 真实循环与自依赖必须拒绝。
	const a = await service.createRecord(ctx, { summary: '循环 A', scopeType: 'workspace' });
	const b = await service.createRecord(ctx, { summary: '循环 B', scopeType: 'workspace' });
	await service.addRelation(ctx, { fromId: a.record.id, toId: b.record.id, kind: 'depends' });
	await rejectsAny(service.addRelation(ctx, { fromId: b.record.id, toId: a.record.id, kind: 'depends' }));
	await rejectsAny(service.addRelation(ctx, { fromId: a.record.id, toId: a.record.id, kind: 'depends' }));

	// 跨重启后共享上游仍可复核与常驻。
	await service.dispose();
	const reopened = makeService(t, vault);
	const previewRestart = await reopened.previewForm(ctx, { summary: '重启后常驻预览草稿', scopeType: 'workspace', pinned: true });
	assert.equal(previewRestart.budget.resident.items.some(item => item.id === union.record.id), true);
	const reverifiedUnion = await reopened.verifyRecordSources(ctx, union.record.id);
	assert.equal(reverifiedUnion.verification, 'ok');
});

void test('S2-FIX4 依赖1c：有效期边界使两级下游的常驻、主题与复核一致失效并跨重启保持', async t => {
	const vault = await tempVault(t);
	const clock = { now: 100 };
	const service = makeService(t, vault, { now: () => clock.now });
	const ctx = ownerContext({ workspace: vaultWorkspace(vault) });
	await service.updateLibrarySettings(ctx, { masterEnabled: true });
	const upstream = await service.createRecord(ctx, { summary: '限时上游 X', scopeType: 'workspace', validity: { until: 200 } });
	const middle = await service.createRecord(ctx, { summary: '中间级 M 依赖 X', scopeType: 'workspace', pinned: true, confirmations: { pin: true } });
	const bottom = await service.createRecord(ctx, { summary: '末级 L 依赖 M', scopeType: 'workspace', pinned: true, confirmations: { pin: true } });
	await service.addRelation(ctx, { fromId: middle.record.id, toId: upstream.record.id, kind: 'depends' });
	await service.addRelation(ctx, { fromId: bottom.record.id, toId: middle.record.id, kind: 'depends' });
	const derived = await service.createDerivedItem(ctx, {
		kind: 'topic', scopeType: 'workspace', inputs: [{ recordId: bottom.record.id, version: 1 }], content: '有效期内的虚构主题',
	});
	assert.equal(derived.status, 'valid');
	const previewBefore = await service.previewForm(ctx, { summary: '常驻预览草稿', scopeType: 'workspace', pinned: true });
	assert.equal(previewBefore.budget.resident.items.some(item => item.id === middle.record.id), true);
	assert.equal(previewBefore.budget.resident.items.some(item => item.id === bottom.record.id), true);
	assert.equal((await service.getDerivedItem(ctx, derived.id))?.status, 'valid');

	clock.now = 200; // 结束时刻不包含
	const previewAtBoundary = await service.previewForm(ctx, { summary: '常驻预览草稿', scopeType: 'workspace', pinned: true });
	assert.equal(previewAtBoundary.budget.resident.items.some(item => item.id === middle.record.id), false, '有效期结束后中间级不得继续常驻');
	assert.equal(previewAtBoundary.budget.resident.items.some(item => item.id === bottom.record.id), false, '有效期结束后末级不得继续常驻');
	assert.equal((await service.getDerivedItem(ctx, derived.id))?.status, 'invalid', '旧主题必须失效');
	await rejectsAny(service.createDerivedItem(ctx, {
		kind: 'topic', scopeType: 'workspace', inputs: [{ recordId: bottom.record.id, version: 1 }], content: '过期后新主题',
	}));
	await rejectsAny(service.createDerivedItem(ctx, {
		kind: 'topic', scopeType: 'workspace', inputs: [{ recordId: middle.record.id, version: 1 }], content: '过期后新主题二',
	}));
	const checkedBottom = await service.verifyRecordSources(ctx, bottom.record.id);
	assert.notEqual(checkedBottom.verification, 'ok', '只复核末级也必须识别过期前提');
	const checkedMiddle = await service.verifyRecordSources(ctx, middle.record.id);
	assert.notEqual(checkedMiddle.verification, 'ok', '复核中间级必须退出');
	assert.notEqual((await service.getRecord(ctx, bottom.record.id))?.verification, 'ok', '复核中间级后末级也退出');
	assert.equal((await service.getDerivedItem(ctx, derived.id))?.status, 'invalid');

	await service.dispose();
	const reopened = makeService(t, vault, { now: () => clock.now });
	const previewRestart = await reopened.previewForm(ctx, { summary: '重启后常驻预览草稿', scopeType: 'workspace', pinned: true });
	assert.equal(previewRestart.budget.resident.items.some(item => item.id === middle.record.id), false);
	assert.equal(previewRestart.budget.resident.items.some(item => item.id === bottom.record.id), false);
	assert.equal((await reopened.getDerivedItem(ctx, derived.id))?.status, 'invalid');
	await rejectsAny(reopened.createDerivedItem(ctx, {
		kind: 'topic', scopeType: 'workspace', inputs: [{ recordId: bottom.record.id, version: 1 }], content: '重启后仍不能生成主题',
	}));
});

void test('S2-FIX4 来源2a：会话来源自填分支不能绕过屏蔽，同源分叉仍受屏蔽，独立事实和重启正常', async t => {
	const vault = await tempVault(t);
	const id = 'conv-fix4-branch';
	const instruction = '记住：虚构分支核对原话。';
	const store = await seedMultiTaskConversation(vault, id, [
		{ taskId: 'task-a', instruction },
		{ taskId: 'task-b', instruction: '记住：同会话独立事实 B。' },
	]);
	const service = makeService(t, vault, { conversations: store });
	const ctx = ownerContext({ workspace: vaultWorkspace(vault), conversationId: id });
	await service.updateLibrarySettings(ctx, { masterEnabled: true });
	const real = await service.createSource(ctx, { kind: 'conversation', conversationId: id });
	assert.equal(real.status, 'active');
	await service.blockSource(ctx, { sourceId: real.id, reason: '虚构会话来源屏蔽' });
	await rejectsCode(service.createSource(ctx, { kind: 'conversation', conversationId: id, branch: 'self-declared-branch' }), 'source-invalid');
	assert.equal((await service.getSource(ctx, real.id))?.status, 'blocked');

	// 真实分叉属于同源分支，必须沿用同一真实谱系与屏蔽键。
	const fork = await store.fork(id, 'task-b');
	const forkSource = await service.createSource(ctx, { kind: 'conversation', conversationId: fork.id });
	assert.equal(forkSource.blockKey, real.blockKey, '同源分支必须使用同一屏蔽键');
	assert.equal(forkSource.status, 'blocked', '同源分叉的会话来源不能绕过屏蔽');

	// 同一会话里的其他独立事实仍可正常使用。
	const independent = await service.createSource(ctx, { kind: 'task', conversationId: id, taskId: 'task-b' });
	assert.equal(independent.status, 'active');
	assert.notEqual(independent.blockKey, real.blockKey);
	const record = await service.createRecord(ctx, {
		summary: '同会话独立事实的常驻记录', sourceIds: [independent.id], evidenceKind: 'unverified', pinned: true, confirmations: { pin: true },
	});

	await service.dispose();
	const reopened = makeService(t, vault, { conversations: conversationStore(vault) });
	assert.equal((await reopened.verifySource(ctx, real.id)).status, 'blocked');
	assert.equal((await reopened.verifySource(ctx, independent.id)).status, 'active');
	assert.equal((await reopened.getRecord(ctx, record.record.id))?.verification, 'ok');
	const preview = await reopened.previewForm(ctx, { summary: '重启后常驻预览草稿', scopeType: 'workspace', pinned: true });
	assert.equal(preview.budget.resident.items.some(item => item.id === record.record.id), true);
});

void test('S2-FIX4 来源2b：会话、任务、消息、回执四类来源的自填分支声明均不能绕过屏蔽，独立来源正常', async t => {
	const vault = await tempVault(t);
	const id = 'conv-fix4-kinds';
	const store = await seedMultiTaskConversation(vault, id, [
		{ taskId: 'task-a', instruction: '记住：四类来源屏蔽核对。' },
		{ taskId: 'task-b', instruction: '记住：独立事实保留来源。' },
	]);
	await seedMultiTaskConversation(vault, 'conv-fix4-other', [
		{ taskId: 'task-c', instruction: '记住：独立会话保留来源。' },
	]);
	const service = makeService(t, vault, { conversations: store });
	const ctx = ownerContext({ workspace: vaultWorkspace(vault), conversationId: id });
	await service.updateLibrarySettings(ctx, { masterEnabled: true });
	const kinds: { label: string; query: MemoryV2SourceQuery }[] = [
		{ label: '会话', query: { kind: 'conversation', conversationId: id } },
		{ label: '任务', query: { kind: 'task', conversationId: id, taskId: 'task-a' } },
		{ label: '消息', query: { kind: 'message', conversationId: id, taskId: 'task-a' } },
		{ label: '回执', query: { kind: 'receipt', conversationId: id, taskId: 'task-a', callId: 'call-1' } },
	];
	for (const item of kinds) {
		const source = await service.createSource(ctx, item.query);
		assert.equal(source.status, 'active', `${item.label}来源应可登记`);
		await service.blockSource(ctx, { sourceId: source.id, reason: `虚构屏蔽-${item.label}` });
		await rejectsCode(service.createSource(ctx, { ...item.query, branch: `forged-branch-${item.label}` }), 'source-invalid');
		assert.equal((await service.getSource(ctx, source.id))?.status, 'blocked');
	}
	for (const query of [
		{ kind: 'task' as const, conversationId: id, taskId: 'task-b' },
		{ kind: 'message' as const, conversationId: id, taskId: 'task-b' },
		{ kind: 'receipt' as const, conversationId: id, taskId: 'task-b', callId: 'call-1' },
		{ kind: 'conversation' as const, conversationId: 'conv-fix4-other' },
	]) {
		const source = await service.createSource(ctx, query);
		assert.equal(source.status, 'active', '独立事实或独立会话不得被同源屏蔽误伤');
	}
});

void test('S2-FIX4 来源2c：复核重新计算真实谱系，伪造自填分支来源在重启后失效且不能引用常驻', async t => {
	const vault = await tempVault(t);
	const id = 'conv-fix4-reverify';
	const store = await seedMultiTaskConversation(vault, id, [
		{ taskId: 'task-a', instruction: '记住：复核重算谱系核对。' },
		{ taskId: 'task-b', instruction: '记住：真实独立来源核对。' },
	]);
	let service = makeService(t, vault, { conversations: store });
	const ctx = ownerContext({ workspace: vaultWorkspace(vault), conversationId: id });
	await service.updateLibrarySettings(ctx, { masterEnabled: true });
	const kinds: { label: string; query: MemoryV2SourceQuery }[] = [
		{ label: 'conversation', query: { kind: 'conversation', conversationId: id } },
		{ label: 'task', query: { kind: 'task', conversationId: id, taskId: 'task-a' } },
		{ label: 'message', query: { kind: 'message', conversationId: id, taskId: 'task-a' } },
		{ label: 'receipt', query: { kind: 'receipt', conversationId: id, taskId: 'task-a', callId: 'call-1' } },
	];
	const sources: { label: string; source: MemoryV2Source }[] = [];
	for (const item of kinds) {
		sources.push({ label: item.label, source: await service.createSource(ctx, item.query) });
	}
	const dbPath = service.dbPath;
	await service.dispose();
	const forgeries: { id: string; label: string }[] = [];
	const db = new DatabaseSync(dbPath);
	try {
		for (const item of sources) {
			const fakeBranch = `forged-branch-${item.label}`;
			const keys = forgedBranchKeys(item.source, fakeBranch);
			const forgedId = `src_forged_${item.label}`;
			db.prepare(`INSERT INTO sources(id, kind, identity_key, block_key, independence_key, fingerprint, status,
				verification, conversation_id, task_id, message_id, call_id, branch_key, ordinal, instruction_fingerprint,
				content_fingerprint, workspace_key, locator_json, created_at, verified_at)
				VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
				.run(forgedId, item.source.kind, keys.identityKey, keys.blockKey, fakeBranch, item.source.fingerprint,
					item.source.verification ?? null, item.source.conversationId ?? id, item.source.taskId ?? null,
					item.source.messageId ?? null, item.source.callId ?? null, fakeBranch, item.source.ordinal ?? null,
					item.source.instructionFingerprint ?? null, item.source.contentFingerprint ?? null, item.source.workspaceKey ?? null,
					JSON.stringify(item.source.locator ?? { conversationId: id }), 1, 1);
			forgeries.push({ id: forgedId, label: item.label });
		}
	} finally { db.close(); }

	service = makeService(t, vault, { conversations: conversationStore(vault) });
	for (const forged of forgeries) {
		const verified = await service.verifySource(ctx, forged.id);
		assert.notEqual(verified.status, 'active', `${forged.label}伪造分支来源复核不得保持有效`);
		assert.equal(verified.status, 'changed', `${forged.label}伪造分支来源复核必须重新计算真实谱系`);
		await rejectsAny(service.createRecord(ctx, {
			summary: `伪造来源写入 ${forged.label}`, sourceIds: [forged.id], evidenceKind: 'unverified', pinned: true, confirmations: { pin: true },
		}));
	}

	await service.dispose();
	const reopened = makeService(t, vault, { conversations: conversationStore(vault) });
	for (const forged of forgeries) {
		assert.equal((await reopened.getSource(ctx, forged.id))?.status, 'changed', '跨重启伪造来源仍不得恢复有效');
	}
	const good = await reopened.createSource(ctx, { kind: 'task', conversationId: id, taskId: 'task-b' });
	assert.equal(good.status, 'active');
	const record = await reopened.createRecord(ctx, {
		summary: '真实独立来源的常驻记录', sourceIds: [good.id], evidenceKind: 'unverified', pinned: true, confirmations: { pin: true },
	});
	const preview = await reopened.previewForm(ctx, { summary: '常驻预览草稿', scopeType: 'workspace', pinned: true });
	assert.equal(preview.budget.resident.items.some(item => item.id === record.record.id), true);
});

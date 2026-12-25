import assert from 'node:assert/strict';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { MemoryV2Error } from '../types';
import {
	compressedConversation, conversationStore, finishEntry, makeService, messagesEntry, ordinaryMessages,
	ownerContext, seedConversation, createSegmentedConversation, startEntry, tempVault,
} from './fixtures';

async function rejectsCode(promise: Promise<unknown>, code: MemoryV2Error['code']): Promise<void> {
	await assert.rejects(promise, (error: unknown) => {
		assert.ok(error instanceof MemoryV2Error, '应抛出记忆 V2 错误');
		assert.equal(error.code, code);
		return true;
	});
}

void test('已提交来源：普通、分段、归档共享会话与无编号首条原话均可定位复核', async t => {
	const vault = await tempVault(t);
	// 普通会话：首条用户原话没有消息编号。
	const ordinary = await seedConversation(vault);
	const service = makeService(t, vault, { conversations: ordinary.store });
	const ctx = ownerContext({ workspace: { mode: 'vault', path: vault } });
	const messageSource = await service.createSource(ctx, { kind: 'message', conversationId: ordinary.id, taskId: ordinary.taskId });
	assert.equal(messageSource.kind, 'message');
	assert.equal(messageSource.taskId, ordinary.taskId);
	assert.equal(messageSource.status, 'active');
	assert.ok(messageSource.fingerprint.length >= 16);
	assert.ok(messageSource.instructionFingerprint, '无编号原话应记录任务与首条指令指纹');
	assert.equal(messageSource.ordinal, 0);
	const verified = await service.verifySource(ctx, messageSource.id);
	assert.equal(verified.status, 'active');
	await rejectsCode(service.createSource(ctx, { kind: 'message', conversationId: ordinary.id, taskId: ordinary.taskId, messageId: 'missing-message' }), 'unlocatable');
	await rejectsCode(service.createSource(ctx, { kind: 'message', conversationId: ordinary.id, taskId: 'missing-task' }), 'unlocatable');

	// 归档 + 共享正文 + 流式增量。
	const compressed = await compressedConversation(vault);
	const compressedService = makeService(t, vault, { conversations: compressed.store });
	const archivedSource = await compressedService.createSource(ctx, { kind: 'task', conversationId: compressed.id, taskId: compressed.taskId });
	assert.equal(archivedSource.status, 'active');
	assert.equal((await compressedService.verifySource(ctx, archivedSource.id)).status, 'active');
	await rejectsCode(compressedService.createSource(ctx, { kind: 'task', conversationId: compressed.id, taskId: 'task-missing' }), 'unlocatable');

	// 分段会话：两段明文记录由真实加载器合并还原。
	const segmentedRoot = await tempVault(t);
	const segmentedStore = await createSegmentedConversation(segmentedRoot, { id: 'conv-segmented', taskId: 'task-seg', instruction: '分段会话的虚构原话' });
	const snapshot = await segmentedStore.load('conv-segmented');
	assert.equal(snapshot.runs.length, 1);
	assert.equal(snapshot.runs[0]!.state.messages[0]!.content, '分段会话的虚构原话');
	const segmentedService = makeService(t, segmentedRoot, { conversations: segmentedStore });
	const segmentedCtx = ownerContext({ workspace: { mode: 'vault', path: segmentedRoot } });
	const segmentedSource = await segmentedService.createSource(segmentedCtx, { kind: 'message', conversationId: 'conv-segmented', taskId: 'task-seg' });
	assert.equal(segmentedSource.status, 'active');
	assert.equal((await segmentedService.verifySource(segmentedCtx, segmentedSource.id)).status, 'active');
});

void test('同源分叉只计一次独立证据；屏蔽来源覆盖同源分支但不影响同会话其他独立事实', async t => {
	const vault = await tempVault(t);
	const store = conversationStore(vault);
	const id = 'conv-multi';
	await store.append(id, [
		startEntry(id, 'task-a', '记住：虚构事实 A 优先核对原文。', { workspace: { mode: 'vault' as const, path: vault } }),
		messagesEntry('task-a', ordinaryMessages('记住：虚构事实 A 优先核对原文。', { withReceipt: false })),
		finishEntry('task-a'),
		startEntry(id, 'task-b', '记住：虚构事实 B 保留来源链接。', { workspace: { mode: 'vault' as const, path: vault } }),
		messagesEntry('task-b', ordinaryMessages('记住：虚构事实 B 保留来源链接。', { withReceipt: false })),
		finishEntry('task-b'),
	]);
	const forkSnapshot = await store.fork(id, 'task-b');
	assert.ok(forkSnapshot.id !== id, '真实分叉应生成新会话编号');
	const service = makeService(t, vault, { conversations: store });
	const ctx = ownerContext({ workspace: { mode: 'vault', path: vault } });
	const sourceA = await service.createSource(ctx, { kind: 'message', conversationId: id, taskId: 'task-a' });
	const forkSourceA = await service.createSource(ctx, { kind: 'message', conversationId: forkSnapshot.id, taskId: 'task-a' });
	const sourceB = await service.createSource(ctx, { kind: 'message', conversationId: id, taskId: 'task-b' });
	assert.equal(sourceA.id, forkSourceA.id, '复制的同源分支指向同一来源证据');
	assert.equal(sourceA.branchKey, forkSourceA.branchKey);
	assert.equal(sourceA.blockKey, forkSourceA.blockKey);
	assert.notEqual(sourceA.blockKey, sourceB.blockKey, '同一会话的不同独立事实具有不同来源屏蔽键');
	await service.updateLibrarySettings(ctx, { masterEnabled: true });
	const recordA = await service.createRecord(ctx, { summary: '虚构事实 A 优先核对原文', sourceIds: [sourceA.id], evidenceKind: 'unverified' });
	const recordB = await service.createRecord(ctx, { summary: '虚构事实 B 保留来源链接', sourceIds: [sourceB.id], evidenceKind: 'unverified' });
	assert.equal(recordA.record.independentSourceCount, 1);
	const forkSourceB = await service.createSource(ctx, { kind: 'message', conversationId: forkSnapshot.id, taskId: 'task-b' });
	const combined = await service.createRecord(ctx, {
		summary: '两条同源分支证实的虚构事实', sourceIds: [sourceA.id, forkSourceA.id, sourceB.id, forkSourceB.id], evidenceKind: 'unverified',
	});
	assert.equal(combined.record.sourceIds.length, 2, '重复分支来源去重');
	assert.equal(combined.record.independentSourceCount, 2, '同源分支只算一个独立依据');
	const blocked = await service.blockSource(ctx, { sourceId: sourceA.id, reason: '虚构来源屏蔽' });
	assert.ok(blocked.affectedRecords.includes(recordA.record.id));
	assert.equal(blocked.affectedRecords.includes(recordB.record.id), false);
	const afterA = await service.getRecord(ctx, recordA.record.id);
	const afterB = await service.getRecord(ctx, recordB.record.id);
	assert.notEqual(afterA?.verification, 'ok');
	assert.equal(afterB?.verification, 'ok');
	assert.equal((await service.verifySource(ctx, sourceB.id)).status, 'active');
	await rejectsCode(service.createRecord(ctx, { summary: '再次引用被屏蔽来源', sourceIds: [sourceA.id], evidenceKind: 'unverified' }), 'blocked');
	await rejectsCode(service.createRecord(ctx, { summary: '用分叉编号绕过屏蔽', sourceIds: [forkSourceA.id], evidenceKind: 'unverified' }), 'blocked');
});

void test('工具回执：只认完整成功回执；截断、失败、缺失或排除不能升级为已验证经验', async t => {
	const vault = await tempVault(t);
	const store = conversationStore(vault);
	await store.append('conv-ok', [
		startEntry('conv-ok', 'task-ok', '运行测试验证', { workspace: { mode: 'vault' as const, path: vault } }), messagesEntry('task-ok', ordinaryMessages('运行测试验证')), finishEntry('task-ok'),
	]);
	await store.append('conv-trunc', [
		startEntry('conv-trunc', 'task-trunc', '运行测试验证', { workspace: { mode: 'vault' as const, path: vault } }),
		messagesEntry('task-trunc', ordinaryMessages('运行测试验证', { receipt: { execution: { truncated: true }, content: '输出被截断…' } })),
		finishEntry('task-trunc'),
	]);
	await store.append('conv-fail', [
		startEntry('conv-fail', 'task-fail', '运行测试验证', { workspace: { mode: 'vault' as const, path: vault } }),
		messagesEntry('task-fail', ordinaryMessages('运行测试验证', { receipt: { isError: true, shellStatus: 'failed', content: 'exit 1' } })),
		finishEntry('task-fail'),
	]);
	await store.append('conv-missing', [
		startEntry('conv-missing', 'task-missing', '运行测试验证', { workspace: { mode: 'vault' as const, path: vault } }),
		messagesEntry('task-missing', ordinaryMessages('运行测试验证', { withReceipt: false })), finishEntry('task-missing'),
	]);
	const service = makeService(t, vault, { conversations: store });
	const ctx = ownerContext({ workspace: { mode: 'vault', path: vault } });
	await service.updateLibrarySettings(ctx, { masterEnabled: true });
	const ok = await service.createSource(ctx, { kind: 'receipt', conversationId: 'conv-ok', taskId: 'task-ok', callId: 'call-1' });
	assert.equal(ok.verification, 'verified');
	const verified = await service.createRecord(ctx, { summary: '验证过：测试通过后修复完成', evidenceKind: 'verified', sourceIds: [ok.id] });
	assert.equal(verified.record.evidenceKind, 'verified');
	for (const [conversationId, taskId, expected] of [
		['conv-trunc', 'task-trunc', 'truncated'],
		['conv-fail', 'task-fail', 'failed'],
		['conv-missing', 'task-missing', 'missing'],
	] as const) {
		const source = await service.createSource(ctx, { kind: 'receipt', conversationId, taskId, callId: 'call-1' });
		assert.equal(source.verification, expected);
		await rejectsCode(service.createRecord(ctx, { summary: '不应升级为经验', evidenceKind: 'verified', sourceIds: [source.id] }), 'source-invalid');
	}
	const noCall = await service.createSource(ctx, { kind: 'receipt', conversationId: 'conv-ok', taskId: 'task-ok', callId: 'call-unknown' });
	assert.equal(noCall.verification, 'missing');
	const manual = await service.createRecord(ctx, { summary: '用户手工约定：先跑测试', evidenceKind: 'manual' });
	const manualSources = await service.listSources(ctx, manual.record.id);
	assert.equal(manualSources.length, 1);
	assert.equal(manualSources[0]!.kind, 'manual');
	assert.equal(manualSources[0]!.manualVersion, 1);
	assert.equal(manualSources[0]!.conversationId, undefined, '手工来源不得伪造会话定位');
	const corrected = await service.correctRecord(ctx, { id: manual.record.id, expectedVersion: 1, summary: '用户手工约定：先跑失败用例再修' });
	const sourcesAfter = await service.listSources(ctx, manual.record.id);
	assert.ok(sourcesAfter.some(item => item.kind === 'manual' && item.manualVersion === 2));
	assert.equal(corrected.record.version, 2);
});

void test('来源撤回、变更与读取失败分别处理，并反向失效派生结果与依赖项', async t => {
	const vault = await tempVault(t);
	const seeded = await seedConversation(vault, { id: 'conv-dep', taskId: 'task-dep', instruction: '记住：虚构依赖原话' });
	let readFails = false;
	let decision: { allowed: boolean; permanent?: boolean; reason?: string } = { allowed: true };
	const storeProxy = {
		load: async (id: string) => {
			if (readFails) throw new Error('模拟暂时无法读取会话');
			return seeded.store.load(id);
		},
	};
	const service = makeService(t, vault, {
		conversations: storeProxy,
		authorizeSource: async () => decision,
	});
	const ctx = ownerContext({ workspace: { mode: 'vault', path: vault } });
	await service.updateLibrarySettings(ctx, { masterEnabled: true });
	const source = await service.createSource(ctx, { kind: 'message', conversationId: 'conv-dep', taskId: 'task-dep' });
	const record = await service.createRecord(ctx, { summary: '依赖来源的虚构结论', sourceIds: [source.id], evidenceKind: 'unverified' });
	const downstream = await service.createRecord(ctx, { summary: '下游依赖结论', evidenceKind: 'manual' });
	await service.addRelation(ctx, { fromId: downstream.record.id, toId: record.record.id, kind: 'depends' });
	const derived = await service.createDerivedItem(ctx, {
		kind: 'topic', scopeType: 'workspace', inputs: [{ recordId: record.record.id, version: 1 }], content: '主题摘要：依赖来源的虚构结论',
	});
	assert.equal(derived.status, 'valid');

	// 可恢复读取失败：标为待核实，不是永久删除。
	readFails = true;
	const unreadable = await service.verifySource(ctx, source.id);
	assert.equal(unreadable.status, 'unreadable');
	const pendingRecord = await service.getRecord(ctx, record.record.id);
	assert.equal(pendingRecord?.verification, 'pending');
	assert.equal((await service.getDerivedItem(ctx, derived.id))?.status, 'invalid');
	readFails = false;
	const restored = await service.verifySource(ctx, source.id);
	assert.equal(restored.status, 'active');
	const rechecked = await service.verifyRecordSources(ctx, record.record.id);
	assert.equal(rechecked.verification, 'ok');

	// 源版本变化：停用待复核，派生结果失效。
	const file = join(vault, '.scribe-ai', 'conversations', 'conv-dep', 'conv-dep.jsonl');
	const originalFile = await readFile(file, 'utf8');
	await writeFile(file, originalFile.replace('虚构依赖原话', '虚构依赖原话（已被改写）'));
	const changedStore = makeService(t, vault, { conversations: conversationStore(vault) });
	const changedSource = await changedStore.verifySource(ctx, source.id);
	assert.equal(changedSource.status, 'changed');
	const changedRecord = await changedStore.getRecord(ctx, record.record.id);
	assert.equal(changedRecord?.verification, 'pending');
	assert.equal((await changedStore.getDerivedItem(ctx, derived.id))?.status, 'invalid');
	await writeFile(file, originalFile);

	// 明确排除：永久性由判定给出；非永久排除标为 excluded。
	decision = { allowed: false, permanent: false, reason: 'message-excluded' };
	const excluded = await service.verifySource(ctx, source.id);
	assert.equal(excluded.status, 'excluded');
	const excludedRecord = await service.getRecord(ctx, record.record.id);
	assert.notEqual(excludedRecord?.verification, 'ok');
	assert.ok((await service.listInvalidations(ctx, record.record.id)).length > 0);

	// 会话删除：来源缺失，直接依赖与派生项失效。
	decision = { allowed: true };
	await rm(join(vault, '.scribe-ai', 'conversations', 'conv-dep'), { recursive: true, force: true });
	const missing = await service.verifySource(ctx, source.id);
	assert.equal(missing.status, 'deleted');
	const deletedRecord = await service.getRecord(ctx, record.record.id);
	assert.notEqual(deletedRecord?.verification, 'ok');
	assert.equal((await service.getDerivedItem(ctx, derived.id))?.status, 'invalid');
	const dependent = await service.getRecord(ctx, downstream.record.id);
	assert.notEqual(dependent?.verification, 'ok', '反向依赖的下游项必须一起失效');
});
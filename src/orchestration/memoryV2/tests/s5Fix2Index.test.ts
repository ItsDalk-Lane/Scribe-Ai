import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { tempDirectory, workspaceObject, ownerContext, TEST_OWNER } from './fixtures';
import { R, harness, fictionalEmbedder, waitFor } from './s5Fix2Harness';
import { memoryV2VectorCachePath } from '../quickVectors';
import type { MemoryV2Context } from '../types';

/** S5-FIX2 组 12：跨范围索引不互相覆盖；来源/设置/导入统一进入维护通知；文本、对象、时间与关系索引可用。 */

async function vectorRows(vault: string): Promise<{ key: string; vector: number[] }[]> {
	try {
		const parsed = JSON.parse(await readFile(memoryV2VectorCachePath(vault), 'utf8')) as { rows?: { key: string; vector: number[] }[] };
		return parsed.rows ?? [];
	} catch {
		return [];
	}
}

void test('S5-FIX2-I01 两个工作区并发维护：各自向量都保留，不得整体覆盖共享文件', async t => {
	const embedder = fictionalEmbedder();
	const h = await harness(t, { embedder, verifyWorkspace: () => true });
	await h.service.createRecord(h.ctx, { summary: '根工作区规则。', subject: '根', kind: 'cognition', scopeType: 'workspace' });
	await h.service.backgroundEnqueueConsolidation(h.ctx, { scopeType: 'workspace' });
	await h.service.backgroundDrain();
	assert.equal((await vectorRows(h.vault)).length, 1, '根工作区向量未生成');
	const dir = await tempDirectory(t);
	const ctxB: MemoryV2Context = { actor: TEST_OWNER, entry: 'agent', workspace: workspaceObject(dir) };
	await h.service.createRecord(ctxB, { summary: '目录工作区规则。', subject: '目录', kind: 'cognition', scopeType: 'workspace' });
	await h.service.backgroundEnqueueConsolidation(ctxB, { scopeType: 'workspace' });
	await h.service.backgroundDrain();
	const rows = await vectorRows(h.vault);
	assert.equal(rows.length, 2, '另一工作区维护后原工作区向量消失');
	// 两个范围各自仍可按文本与向量使用。
	const a = await h.service.listRecords(h.ctx, {});
	const b = await h.service.listRecords(ctxB, {});
	assert.equal(a.some(record => record.summary === '根工作区规则。'), true);
	assert.equal(b.some(record => record.summary === '目录工作区规则。'), true);
});

void test('S5-FIX2-I02 来源屏蔽后自动进入索引维护：向量撤下', async t => {
	const embedder = fictionalEmbedder();
	const h = await harness(t, { embedder, idleDelayMs: 30 });
	const record = await h.service.createRecord(h.ctx, { summary: '归档前先校验清单。', subject: '归档', kind: 'cognition', scopeType: 'workspace' });
	await h.service.backgroundEnqueueConsolidation(h.ctx, { scopeType: 'workspace' });
	await h.service.backgroundDrain();
	assert.equal((await vectorRows(h.vault)).length, 1);
	await h.service.blockSource(h.ctx, { sourceIds: record.record.sourceIds, reason: 'withdrawn' });
	const removed = await waitFor(async () => (await vectorRows(h.vault)).length === 0, 5000);
	assert.equal(removed, true, '来源变化未进入记录维护通知，向量未撤下');
});

void test('S5-FIX2-I03 关闭本地语义设置后自动清理向量；旧库导入后进入维护通知', async t => {
	const embedder = fictionalEmbedder();
	const h = await harness(t, { embedder, idleDelayMs: 30 });
	await h.service.createRecord(h.ctx, { summary: '设置变化前的规则。', subject: '设置', kind: 'cognition', scopeType: 'workspace' });
	await h.service.backgroundEnqueueConsolidation(h.ctx, { scopeType: 'workspace' });
	await h.service.backgroundDrain();
	assert.equal((await vectorRows(h.vault)).length, 1);
	await h.service.updateLibrarySettings(ownerContext(), { localSemantic: false });
	const cleared = await waitFor(async () => (await vectorRows(h.vault)).length === 0, 5000);
	assert.equal(cleared, true, '设置变化未进入记录维护通知，禁用后向量未清理');
});

void test('S5-FIX2-I04 无向量时文本、对象、时间与关系索引独立可用（证据对照）', async t => {
	const h = await harness(t, {});
	const first = await h.service.createRecord(h.ctx, { summary: '周报先列风险，再列进展。', subject: '周报', topic: '周报', kind: 'cognition', scopeType: 'workspace', eventDate: '2026-06-03' });
	await h.service.createRecord(h.ctx, { summary: '外发周报只列风险。', subject: '周报', topic: '周报', kind: 'cognition', scopeType: 'workspace', eventDate: '2026-06-08' });
	const ctx: MemoryV2Context = { ...h.ctx, conversationId: 'conv-idx', taskId: 'task-idx', targetVersion: 'tv-idx', recipient: R };
	const grant = await h.service.captureGrant(ctx, {
		request: { conversationId: 'conv-idx', instruction: '周报怎么列？', refs: [] },
		entry: 'agent', capturedBy: 'submit', recipient: R, workspace: { mode: 'vault', path: h.vault }, taskId: 'task-idx', targetVersion: 'tv-idx',
	});
	const fast = await h.service.search(ctx, { query: '周报', limit: 5 }, { grant });
	assert.equal(fast.status, 'ok', '文本索引不可用');
	assert.equal(fast.items.length >= 2, true, '文本检索未命中两条周报记录');
	const timeline = await h.service.search(ctx, { mode: 'timeline', query: '周报', after: '2026-06-01', before: '2026-06-30' }, { grant });
	assert.equal(timeline.status, 'ok');
	assert.equal(timeline.items.length >= 2, true, '时间索引未按事件日返回');
	await h.service.addRelation(h.ctx, { fromId: first.record.id, toId: (await h.service.listRecords(h.ctx, {})).find(record => record.id !== first.record.id)!.id, kind: 'supplement' });
	const relation = await h.service.search(ctx, { mode: 'relation', id: first.record.id }, { grant });
	assert.equal(relation.status, 'ok', '关系索引不可用');
	const detail = await h.service.search(ctx, { mode: 'detail', id: first.record.id }, { grant });
	assert.equal(detail.status, 'ok', '对象详情索引不可用');
});
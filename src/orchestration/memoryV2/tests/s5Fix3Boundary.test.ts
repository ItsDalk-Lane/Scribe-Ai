import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { harness3, ADDRESS, BELIEF, fictionalEmbedder } from './s5Fix3Harness';
import { task, json, sent } from './s5Fix3CoreHelpers';
import { memoryV2VectorCachePath } from '../quickVectors';

for (const source of ['转述', '限制', '完整']) void test('S5-FIX3-D 完整表达语境 ' + source, async t => {
	const rule = BELIEF.summary + '外部版本不列风险。';
	const h = await harness3(t, { send: async req => {
		await req.onDispatch!(ADDRESS, 0);
		const quote = source === '完整' ? rule : BELIEF.summary;
		return json({ candidates: [{ ...BELIEF, quote, summary: quote }] });
	} });
	await task(h, 'one', source === '转述' ? '收到客户来信，原文如下。\n' + BELIEF.summary + '\n请逐句翻译。' : rule);
	const active = await h.service.listRecords(h.ctx, { status: 'active' });
	assert.equal(active.length, source === '完整' ? 1 : 0);
	if (source === '完整') assert.equal(active[0]!.summary, rule);
});

void test('S5-FIX3-I 本机推理暂时不可用仍清理已删除来源的向量', async t => {
	const embedder = fictionalEmbedder();
	const h = await harness3(t, { embedder, send: sent });
	await task(h);
	await h.service.backgroundDrain();
	const size = async () => (JSON.parse(await readFile(memoryV2VectorCachePath(h.vault), 'utf8')) as {rows: unknown[]}).rows.length;
	assert.equal(await size(), 1);
	embedder.available = () => false;
	await h.raw.delete('one');
	await h.service.handleConversationDeleted('one');
	await h.service.backgroundDrain();
	assert.equal(await size(), 0);
	assert.equal(embedder.calls.length, 1);
});

void test('S5-FIX3-R 撤销一次冲突按新版本同时恢复旧事实并停用新候选', async t => {
	const { result, rows } = await import('./s5Fix3CoreHelpers');
	const h = await harness3(t, { send: async req => {
		await req.onDispatch!(ADDRESS, 0);
		return result(req, 'conflict');
	} });
	await task(h);
	const [base] = await h.service.listRecords(h.ctx, {});
	assert.ok(base);
	await task(h, 'two', '以后周报只列进展。');
	const before = await h.service.listRecords(h.ctx, { status: 'conflict' });
	assert.equal(before.length, 2);
	const created = before.find(x => x.id !== base.id)!;
	const [operation] = await rows(h, "SELECT o.id FROM operations o JOIN background_jobs j ON j.id=o.job_id WHERE j.conversation_id='two'");
	assert.ok(operation);
	await h.service.undo(h.ctx, { operationId: String(operation.id) });
	const restored = await h.service.getRecord(h.ctx, base.id);
	assert.deepEqual([restored?.version, restored?.status, restored?.verification, restored?.summary], [3,'active','ok',base.summary]);
	assert.deepEqual(restored?.sourceIds, base.sourceIds);
	const disabled = await h.service.getRecord(h.ctx, created.id);
	assert.deepEqual([disabled?.version, disabled?.status], [2, 'disabled']);
	await assert.rejects(h.service.undo(h.ctx, { operationId: String(operation.id) }));
});

void test('S5-FIX3-W 在工具预览确认后按个人共享归属安排自动整理', async t => {
	const { CHAT, payloadOf } = await import('./s5Fix3Harness');
	const { DREAM_SYSTEM_PROMPT } = await import('../backgroundContract');
	const h = await harness3(t, { consolidate: true, send: sent });
	for (const [index, text] of ['全库共享规则只列风险。', '全库共享规则只发简报。'].entries()) {
		const instruction = '记住：' + text;
		const ctx = { ...h.ctx, conversationId: 'share', taskId: 'share-' + index, targetVersion: 'version-' + index, recipient: CHAT };
		const grant = await h.service.captureGrant(ctx, { request: { conversationId: 'share', instruction, refs: [] },
			entry: 'agent', capturedBy: 'submit', recipient: CHAT, workspace: ctx.workspace, taskId: ctx.taskId, targetVersion: ctx.targetVersion });
		let previewId = '';
		const pending = await h.service.write(ctx, { action: 'remember', quote: instruction, scope: 'personal', text },
			{ grant, instruction, userTexts: [instruction], onWritePreview: preview => { previewId = preview.id; } });
		assert.equal(pending.status, 'preview');
		assert.equal((await h.service.confirmWrite(ctx, previewId)).status, 'applied');
	}
	assert.equal((await h.service.listRecords(h.ctx, { scopeType:'personal' })).length, 2);
	await h.service.backgroundDrain();
	await h.service.backgroundEnqueueConsolidation(h.ctx,{scopeType:'personal'});
	await h.service.backgroundDrain();
	assert.ok(!h.calls.some(r=>r.system===DREAM_SYSTEM_PROMPT));
	const requests = h.calls;
	assert.equal(requests.length, 2);
	assert.deepEqual(requests.flatMap(r=>(payloadOf(r) as {items:{scope:string}[]}).items.map(i=>i.scope)),['personal','personal']);
});

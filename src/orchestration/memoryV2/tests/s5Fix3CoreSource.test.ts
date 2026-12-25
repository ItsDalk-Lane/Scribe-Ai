import assert from 'node:assert/strict';
import test from 'node:test';
import { harness3, startEntry, messagesEntry, ordinaryMessages, makeService, R, ADDRESS, BELIEF, quotaCounts, openDb, jobTextFields } from './s5Fix3Harness';
import { seedOldTask } from './s5Fix2Harness';
import { finishEntry } from './fixtures';
import { task, json, restricted, rows } from './s5Fix3CoreHelpers';

for (const change of ['replace','block','deny','workspace']) void test('S5-FIX3-A 适配器收到历史请求后重新核对 ' + change, async t => {
	let workspace = true, transmissions = 0;
	const h = await harness3(t, { verifyWorkspace: () => workspace, send: async req => {
		await req.beforeSend!(ADDRESS);
		await req.onDispatch!(ADDRESS, 0);
		transmissions++;
		return json({ candidates: [] });
	} });
	await seedOldTask(h, 'origin', 'old', BELIEF.quote);
	const preview = await h.service.previewHistoryExtraction(h.ctx, { conversationIds: ['origin'], recipient: R });
	const grant = await h.service.authorizeHistoryExtraction(h.ctx, { token: preview.token, confirm: true });
	assert.equal(await h.service.backgroundEnqueueHistory(h.ctx, grant), 1);
	let changed = false;
	h.gate = async () => {
		if (change === 'replace') {
			await h.raw.replaceFrom('origin', 'old', [startEntry('origin', 'old', '周报简写。', { workspace: h.ctx.workspace }),
				messagesEntry('old', ordinaryMessages('周报简写。')), finishEntry('old', 'done')]);
			await h.service.handleConversationChanged('origin');
		} else if (change === 'block') {
			const src = await h.service.createSource(h.ctx, { kind: 'message', conversationId: 'origin', taskId: 'old', ordinal: 0 });
			await h.service.blockSource(h.ctx, { sourceIds: [src.id], reason: 'withdrawn' });
		} else if (change === 'deny') h.authorize.allowed = false;
		else workspace = false;
		changed = true;
	};
	await h.service.backgroundDrain();
	assert.equal(changed, true);
	assert.deepEqual([transmissions, await quotaCounts(h.service.dbPath)], [0, { day: 0, month: 0 }]);
});
void test('S5-FIX3-A 新身份不能列出旧身份的任何状态或会话编号', async t => {
	const h = await harness3(t);
	await task(h);
	assert.ok((await h.service.backgroundListJobs(h.ctx)).length);
	const other = makeService(t, h.vault, { ownerContext: 'another-owner' });
	await other.confirmRebind((await other.previewRebind()).token);
	assert.equal((await other.backgroundListJobs({ actor: 'another-owner' })).length, 0);
});

for (const variant of ['missing','empty']) void test('S5-FIX3-H 旧批次必须重新预览授权 ' + variant, async t => {
	const h = await harness3(t);
	await seedOldTask(h, 'origin', 'old', BELIEF.quote);
	const preview = await h.service.previewHistoryExtraction(h.ctx, { conversationIds: ['origin'], recipient: R });
	const grant = await h.service.authorizeHistoryExtraction(h.ctx, { token: preview.token, confirm: true });
	assert.ok(grant.batch?.items?.length);
	const batch = structuredClone(grant.batch);
	if (variant === 'missing') delete batch.items;
	else batch.items![0]!.versionFingerprint = '';
	const db = await openDb(h.service.dbPath, false);
	try { db.prepare('UPDATE grants SET batch_json = ? WHERE id = ?').run(JSON.stringify(batch), grant.id); } finally { db.close(); }
	let count = 0;
	try { count = await h.service.backgroundEnqueueHistory(h.ctx, { ...grant, batch }); }
	catch (e) { assert.match(String(e), /历史|批次|预览/u); }
	await h.service.backgroundDrain();
	assert.deepEqual([count, h.calls.length], [0, 0]);
});
void test('S5-FIX3-H 费用预览覆盖任务数、实际消息封装和最多四次裁决', async t => {
	const h = await harness3(t);
	const priced = makeService(t, h.vault, { conversations: h.raw, background: { resolveExtractReceiver: () => R,
		modelPrice: () => ({ input: 2, output: 10, cacheRead: 0, cacheWrite: 0, endpoint: 'mock' }) } });
	for (const id of ['a','b']) await seedOldTask(h, id, 'old', BELIEF.quote);
	const one = await priced.previewHistoryExtraction(h.ctx, { conversationIds: ['a'], recipient: R });
	const two = await priced.previewHistoryExtraction(h.ctx, { conversationIds: ['a','b'], recipient: R });
	assert.deepEqual([one.available.length,two.available.length], [1,2]);
	assert.deepEqual([one.costEstimate?.output, two.costEstimate?.output], [0.075,0.15]);
	assert.ok(two.estimatedInputBytes >= 2 * one.estimatedInputBytes && one.estimatedInputBytes > 2200 * 4);
});

const archive = '归档前校验清单。';
for (const operation of ['forget','purge','progress']) void test('S5-FIX3-S 同条消息独立事实及最小进度 ' + operation, async t => {
	const h = await harness3(t, { send: async req => {
		await req.onDispatch!(ADDRESS, 0);
		return json({ candidates: [BELIEF, { ...BELIEF, cid: 'C2', quote: archive, summary: archive, subject: '归档', topic: '归档', when: '归档' }] });
	} });
	await task(h, 'one', BELIEF.quote + archive);
	const records = await h.service.listRecords(h.ctx, {});
	assert.equal(records.length, 2);
	const a = records.find(r => r.subject === '周报')!, b = records.find(r => r.subject === '归档')!;
	if (operation === 'forget') await h.service.forgetRecord(h.ctx, { id: a.id, expectedVersion: 1 });
	else await h.service.purgeRecord(h.ctx, { id: a.id, token: (await h.service.preparePurge(h.ctx, a.id)).token });
	if (operation === 'progress') {
		assert.equal(JSON.stringify(await jobTextFields(h.service.dbPath)).includes(BELIEF.summary), false);
		return;
	}
	await h.service.verifyRecordSources(h.ctx, b.id);
	assert.equal((await h.service.getRecord(h.ctx, b.id))!.verification, 'ok');
	assert.equal((await h.service.listRecords(h.ctx, { status: 'active' })).length, 1);
});
for (const field of ['summary','quote','result','steps','topic']) void test('S5-FIX3-P 整包拒绝且进度不得保存受限字段 ' + field, async t => {
	const h = await harness3(t, { send: async req => {
		await req.onDispatch!(ADDRESS, 0);
		const other = field === 'steps' || field === 'result'
			? { ...BELIEF, kind: 'method', quote: '', refs: ['V1'], steps: ['检查状态'], result: '完成' } : BELIEF;
		return json({ candidates: [BELIEF, { ...other, cid: 'C2', [field]: field === 'steps' ? [restricted] : restricted }] });
	} });
	await task(h);
	const jobs = await rows(h, "SELECT error FROM background_jobs WHERE kind='extract'");
	assert.deepEqual([jobs[0]?.error, (await h.service.listRecords(h.ctx, {})).length, JSON.stringify(await jobTextFields(h.service.dbPath)).includes(restricted)], ['restricted-batch',0,false]);
});


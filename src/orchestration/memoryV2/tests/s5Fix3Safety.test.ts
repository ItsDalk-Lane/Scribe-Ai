import assert from 'node:assert/strict';
import test from 'node:test';
import { ADDRESS, BELIEF, harness3, makeService, openDb, quotaCounts } from './s5Fix3Harness';
import { json, rows, sent, task, result } from './s5Fix3CoreHelpers';

for (const mode of ['denied', 'second-forgotten', 'second-purged', 'ok']) void test('S5-FIX3-S 撤销只释放本事实来源保护 ' + mode, async t => {
	const second = '归档前校验清单。';
	const h = await harness3(t, { send: async req => {
		await req.onDispatch!(ADDRESS, 0);
		return json({ candidates: [BELIEF, { ...BELIEF, cid: 'C2', quote: second, summary: second, subject: '归档', topic: '归档', when: '归档' }] });
	} });
	await task(h, 'one', BELIEF.quote + second);
	const records = await h.service.listRecords(h.ctx, {});
	assert.equal(records.length, 2);
	const weekly = records.find(r => r.subject === '周报')!, archive = records.find(r => r.subject === '归档')!;
	const { operationId } = await h.service.forgetRecord(h.ctx, { id: weekly.id, expectedVersion: 1 });
	const protection = async () => (await rows(h, "SELECT key FROM source_blocks WHERE kind='forgotten-source'")).length;
	assert.equal(await protection(), 1);
	if (mode === 'second-forgotten') await h.service.forgetRecord(h.ctx, { id: archive.id, expectedVersion: 1 });
	if (mode === 'second-purged') await h.service.purgeRecord(h.ctx, { id: archive.id, token: (await h.service.preparePurge(h.ctx, archive.id)).token });
	if (mode === 'denied') {
		h.authorize.allowed = false;
		await assert.rejects(h.service.undo(h.ctx, { operationId }));
	} else {
		await h.service.undo(h.ctx, { operationId });
		assert.equal((await h.service.verifyRecordSources(h.ctx, weekly.id)).verification, 'ok');
	}
	assert.equal(await protection(), mode === 'ok' ? 0 : 1);
});

for (const mode of ['reopen', 'purge']) void test('S5-FIX3-S 老格式进度不保留候选副本 ' + mode, async t => {
	const h = await harness3(t, { send: sent });
	await task(h);
	const [record] = await h.service.listRecords(h.ctx, {});
	assert.ok(record);
	const old = await openDb(h.service.dbPath, false);
	try { old.prepare("UPDATE background_jobs SET progress_json=? WHERE kind='extract'").run(JSON.stringify({ candidates: [BELIEF], next: 1 })); }
	finally { old.close(); }
	if (mode === 'reopen') {
		const peer = makeService(t, h.vault, { conversations: h.raw });
		await peer.backgroundRecover();
	} else await h.service.purgeRecord(h.ctx, { id: record.id, token: (await h.service.preparePurge(h.ctx, record.id)).token });
	const retained = await rows(h, "SELECT progress_json FROM background_jobs WHERE kind='extract'");
	assert.equal(retained.length, 1);
	assert.equal(retained[0]!.progress_json === null, true);
});
void test('S5-FIX3-Q 多次实际派发不得遗留未结算的预留或在途请求', async t => {
	const h = await harness3(t, { send: async req => {
		await req.onDispatch!(ADDRESS, 0);
		await req.onDispatch!(ADDRESS, 1);
		return result(req);
	} });
	await task(h);
	assert.deepEqual(await quotaCounts(h.service.dbPath), { day: 2, month: 2 });
	const pending = await rows(h, "SELECT id FROM background_requests WHERE outcome IN ('reserved','dispatched','received')");
	assert.equal(pending.length, 0);
});

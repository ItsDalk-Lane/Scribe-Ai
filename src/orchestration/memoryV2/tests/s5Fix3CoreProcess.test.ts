import assert from 'node:assert/strict';
import test from 'node:test';
import { createMemoryV2Service } from '../service';
import { TEST_DEVICE } from './fixtures';
import { RECONCILE_SYSTEM_PROMPT } from '../backgroundContract';
import { harness3, commitTask3, TEST_OWNER, R, ADDRESS, BELIEF, childPayload, runChildProcess, conversationStore, quotaCounts, openDb } from './s5Fix3Harness';
import { task, result, json, sent, rows } from './s5Fix3CoreHelpers';

const child = process.env.SCRIBE_FIX3_CHILD;
async function worker() {
	const { vault, now } = childPayload() as { vault: string; now: number };
	let sentCount = 0;
	const service = createMemoryV2Service({ vaultRoot: vault, ownerContext: TEST_OWNER, deviceBinding: TEST_DEVICE,
		conversations: conversationStore(vault), now: () => now,
		authorizeSource: async () => {
			if (child === 'partial') {
				const db = await openDb(service.dbPath);
				const row = db.prepare("SELECT COUNT(*) AS c FROM operations o JOIN background_jobs j ON j.id=o.job_id WHERE j.status='running' AND o.action='auto-create'").get();
				db.close();
				if (Number(row?.c) === 1) process.exit(32);
			}
			return { allowed: true };
		},
		background: { resolveReceiver: () => R, idleDelayMs: 60000, send: async req => {
			await req.beforeSend!(ADDRESS);
			if (child === 'exit-before') process.exit(33);
			await req.onDispatch!(ADDRESS, 0);
			sentCount++;
			if (child === 'judgment' && req.system === RECONCILE_SYSTEM_PROMPT) process.exit(31);
			if (child === 'partial') return json({ candidates: [BELIEF, { ...BELIEF, cid: 'C2', subject: '归档', topic: '归档', when: '归档', summary: '归档核验清单。', quote: '归档核验清单。' }] });
			return result(req);
		} },
	});
	const { recovered } = await service.backgroundRecover();
	await service.backgroundDrain();
	process.stdout.write(JSON.stringify([recovered, sentCount]));
	await service.dispose();
}
if (child) void worker().then(() => process.exit(0), err => { console.error(err); process.exit(1); });
const check = child ? (() => undefined) as unknown as typeof test : test;
for (const mode of ['before','after','expired']) void check('S5-FIX3-C 跨进程共享数据库与领取租约 ' + mode, async t => {
	let now = Date.now(), delivered = 0;
	let other: ReturnType<typeof runChildProcess> | undefined;
	const h = await harness3(t, { now: () => now, leaseMs: 30000, send: async req => {
		if (mode === 'after') { await req.onDispatch!(ADDRESS, 0); delivered++; }
		if (mode === 'expired') now += 31000;
		other = runChildProcess(__filename, 'contend', { vault: h.vault, now });
		if (mode !== 'after') { await req.onDispatch!(ADDRESS, 0); delivered++; }
		return result(req);
	} });
	await task(h);
	assert.equal(other?.code, 0, other?.stderr);
	const peer: unknown = JSON.parse(other.stdout);
	assert.deepEqual(peer,[0,0],'存活的进程仍在模型等待阶段，租约超时也不能并发取材');
	if(mode==='expired') {
		assert.equal(delivered,0);
		assert.equal((await h.service.listRecords(h.ctx,{})).length,0);
		const recovery=await h.service.backgroundRecover();
		assert.equal(recovery.recovered,1);
		return;
	}
	assert.deepEqual([delivered,await quotaCounts(h.service.dbPath)],[1,{day:1,month:1}]);
	assert.equal((await h.service.listRecords(h.ctx, {})).length, 1);
	assert.equal((await h.service.backgroundListJobs(h.ctx)).find(j => j.kind === 'extract')!.status, 'success');
});
for (const mode of ['judgment','partial','exit-before']) void check('S5-FIX3-C 真进程退出且核实事务边界 ' + mode, async t => {
	const h = await harness3(t, { send: sent });
	if (mode === 'judgment') await task(h);
	await commitTask3(h, { id: 'two', taskId: 'two', instruction: mode === 'partial' ? BELIEF.quote + '归档核验清单。' : '以后外发周报只列风险。', extractRecipient: R });
	await h.service.backgroundFlush();
	const other = runChildProcess(__filename, mode, { vault: h.vault, now: Date.now() });
	assert.equal(other.code, mode === 'judgment' ? 31 : mode === 'partial' ? 32 : 33, other.stderr);
	const job = (await rows(h, "SELECT * FROM background_jobs WHERE conversation_id='two'"))[0]!;
	assert.equal(job.status, 'running');
	if (mode === 'partial') assert.equal((await rows(h, 'SELECT * FROM operations WHERE job_id=?', String(job.id))).length, 1);
	if (mode === 'judgment') assert.equal((await rows(h, "SELECT * FROM background_requests WHERE stage='reconcile' AND dispatched=1")).length, 1);
	await h.service.backgroundRecover();
	await h.service.backgroundDrain();
	const final = (await h.service.backgroundListJobs(h.ctx)).find(j => j.id === job.id)!;
	if (mode === 'judgment') {
		assert.deepEqual([final.error,h.calls.length,await quotaCounts(h.service.dbPath)], ['unknown-dispatch',1,{ day: 3, month: 3 }]);
		assert.equal(await h.service.backgroundRetry(final.id, h.ctx), false);
	} else {
		assert.equal(final.status, 'success');
		assert.equal(h.calls.length, mode === 'partial' ? 0 : 1);
		assert.equal((await h.service.listRecords(h.ctx, {})).length, mode === 'partial' ? 2 : 1);
		assert.deepEqual(await quotaCounts(h.service.dbPath), { day: 1, month: 1 });
	}
});
void check('S5-FIX3-Q 第二个请求未发出只归还它自己的预留一次', async t => {
	const h = await harness3(t, { send: async (req, host) => {
		if (host.calls.length === 2) throw new Error('本地传输尚未开始');
		return sent(req);
	} });
	await task(h); await task(h, 'two');
	assert.equal(h.dispatches, 1);
	assert.deepEqual(await quotaCounts(h.service.dbPath), { day: 1, month: 1 });
});
for (const limit of [1,2]) void check('S5-FIX3-Q 按实际尝试原子核对限额和唯一标识 ' + limit, async t => {
	let count = 0;
	const h = await harness3(t, { limits: { dailyLimit: limit }, send: async req => {
		for (let i = 0; i < 2; i++) { await req.onDispatch!(ADDRESS, i); count++; }
		return result(req);
	} });
	await task(h);
	const ids = await rows(h, 'SELECT DISTINCT request_id FROM background_requests WHERE dispatched=1');
	assert.deepEqual([count,ids.length,await quotaCounts(h.service.dbPath)], [2,2,{ day:2,month:2 }]);
});
void check('S5-FIX3-Q 已知裁决输出错误允许人工重试且不重复提取', async t => {
	let first = true;
	const h = await harness3(t, { send: async req => {
		await req.onDispatch!(ADDRESS, 0);
		if (first && req.system === RECONCILE_SYSTEM_PROMPT) { first = false; return json('bad'); }
		return result(req);
	} });
	await task(h); await task(h, 'two', '以后外发周报只列风险。');
	const failed = (await h.service.backgroundListJobs(h.ctx)).find(j => j.conversationId === 'two')!;
	assert.equal(failed.status, 'failed');
	assert.equal(await h.service.backgroundRetry(failed.id, h.ctx), true);
	await h.service.backgroundDrain();
	assert.equal(h.calls.length, 4);
	assert.equal(h.calls[3]!.system, RECONCILE_SYSTEM_PROMPT);
	assert.equal((await h.service.listRecords(h.ctx, { status: 'active' })).length, 2);
	assert.deepEqual(await quotaCounts(h.service.dbPath), { day: 4, month: 4 });
});

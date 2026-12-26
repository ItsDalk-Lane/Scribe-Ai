import assert from 'node:assert/strict';
import test from 'node:test';
import { makeService, ownerContext, TEST_OWNER } from './fixtures';
import { BELIEF, R, ADDRESS, response, harness, commitTask, waitFor, openDb, quotaCounts } from './s5Fix2Harness';
import { RECONCILE_SYSTEM_PROMPT, WIKI_SYSTEM_PROMPT } from '../backgroundContract';
import type { MemoryV2Context } from '../types';
import { conversationStore } from './fixtures';

/** S5-FIX2 组 5：两实例/独立进程领取代次、暂停与取消阻止迟到提交、派发前取消后的迟到派发通知。 */

void test('S5-FIX2-C01 第一实例等待派发时第二实例启动恢复：不得重新领取仍有存活执行者的任务', async t => {
	let release: (() => void) | undefined;
	const gate = new Promise<void>(resolve => { release = resolve; });
	const h = await harness(t, {
		send: async request => { await request.onDispatch?.(ADDRESS, 0); await gate; return response(JSON.stringify({ candidates: [BELIEF] })); },
	});
	await commitTask(h, { extractRecipient: R });
	await h.service.backgroundFlush();
	const draining = h.service.backgroundDrain();
	await waitFor(() => h.calls.length === 1);
	// 第二实例：同一数据库，独立引擎。
	const second = makeService(t, h.vault, {
		conversations: conversationStore(h.vault), authorizeSource: () => ({ allowed: true }),
		background: { resolveReceiver: () => R,  idleDelayMs: 60_000 },
	});
	const recovered = await second.backgroundRecover();
	assert.equal(recovered.recovered, 0, '第二实例把存活执行者的运行中任务重新领取');
	const jobs = await second.backgroundListJobs(ownerContext());
	assert.equal(jobs.find(job => job.conversationId === 'conv-fix2')!.status, 'running', '存活任务被错误终结或重排');
	release!();
	await draining;
	const after = await h.service.backgroundListJobs(ownerContext());
	assert.equal(after.find(job => job.conversationId === 'conv-fix2')!.status, 'success');
	assert.equal(h.dispatches, 1, '两实例各派发一次');
	const records = await h.service.listRecords(h.ctx, {});
	assert.equal(records.filter(record => record.summary === BELIEF.summary).length, 1);
});

void test('S5-FIX2-C02 执行者租约过期后第二实例恢复：迟到结果不得写入', async t => {
	let release: (() => void) | undefined;
	const gate = new Promise<void>(resolve => { release = resolve; });
	const h = await harness(t, {
		send: async request => { await gate; await request.onDispatch?.(ADDRESS, 0); return response(JSON.stringify({ candidates: [BELIEF] })); },
	});
	await commitTask(h, { extractRecipient: R });
	await h.service.backgroundFlush();
	const draining = h.service.backgroundDrain();
	await waitFor(() => h.calls.length === 1);
	// 第二实例以零租约模拟执行者已死亡（租约立即过期）；此时尚未实际派发。
	const second = makeService(t, h.vault, {
		conversations: conversationStore(h.vault), authorizeSource: () => ({ allowed: true }),
		background: {
			resolveReceiver: () => R,  idleDelayMs: 60_000, leaseMs: 0,
			send: async (request: import('../../../types').ModelRequest) => { await request.beforeSend?.(ADDRESS); await request.onDispatch?.(ADDRESS, 0); return response(JSON.stringify({ candidates: [BELIEF] })); },
		},
	});
	const recovered = await second.backgroundRecover();
	assert.equal(recovered.recovered, 0, '活跃的执行者不能被抢占');
	const raw = await openDb(h.service.dbPath,false);
	raw.exec('UPDATE executor SET cancelled=1');
	raw.close();
	release!();
	await draining;
	assert.equal((await h.service.listRecords(h.ctx, {})).length,0);
	await second.backgroundRecover();
	await second.backgroundDrain();
	const records = await h.service.listRecords(h.ctx, {});
	assert.equal(records.filter(record => record.summary === BELIEF.summary).length, 1, '迟到结果与恢复结果重复写入');
});

void test('S5-FIX2-C03 裁决回调期间暂停：旧记录不得被更新到第二版', async t => {
	let release: (() => void) | undefined;
	const gate = new Promise<void>(resolve => { release = resolve; });
	const h = await harness(t, {
		send: async request => {
			await request.onDispatch?.(ADDRESS, 0);
			if (request.system === RECONCILE_SYSTEM_PROMPT) {
				await gate;
				const payload = JSON.parse(request.messages[0]!.content.slice('本次输入（只读 JSON）\n'.length)) as { current: { id: string; v: number }[] };
				const target = payload.current[0]!;
				return response(JSON.stringify({ action: 'enrich', target: { id: target.id, v: target.v }, refs: ['U1'], reason: '补充细节。' }));
			}
			const evidence = (JSON.parse(request.messages[0]!.content.slice('本次输入（只读 JSON）\n'.length)) as { evidence: { kind: string; text: string }[] }).evidence;
			const user = evidence.find(item => item.kind === 'user')!;
			return response(JSON.stringify({ candidates: [{ ...BELIEF, summary: user.text.replace(/^以后/u, ''), quote: user.text }] }));
		},
	});
	await commitTask(h, { id: 'conv-a', taskId: 'task-a', extractRecipient: R });
	await h.service.backgroundFlush();
	await h.service.backgroundDrain();
	const first = (await h.service.listRecords(h.ctx, {}))[0]!;
	await commitTask(h, { id: 'conv-b', taskId: 'task-b', instruction: '以后周报先列风险，再列进展，并标注日期。', extractRecipient: R });
	await h.service.backgroundFlush();
	const draining = h.service.backgroundDrain();
	await waitFor(() => h.calls.some(request => request.system === RECONCILE_SYSTEM_PROMPT));
	h.service.backgroundPause();
	release!();
	await draining;
	const after = await h.service.getRecord(h.ctx, first.id);
	assert.equal(after!.version, 1, '暂停期间裁决迟到结果仍把旧记录更新到第二版');
	assert.equal(after!.summary, first.summary);
});

void test('S5-FIX2-C04 主题请求期间暂停：不得写成有效主题页', async t => {
	let release: (() => void) | undefined;
	const gate = new Promise<void>(resolve => { release = resolve; });
	const h = await harness(t, {
		consolidate: true,
		send: async request => {
			await request.onDispatch?.(ADDRESS, 0);
			if (request.system === WIKI_SYSTEM_PROMPT) {
				await gate;
				const payload = JSON.parse(request.messages[0]!.content.slice('本次输入（只读 JSON）\n'.length)) as { items: { id: string; text: string }[] };
				return response(JSON.stringify({ summary: [{ text: payload.items[0]!.text, ids: [payload.items[0]!.id] }], timeline: [], links: [], gaps: [] }));
			}
			return response(JSON.stringify({ proposals: [] }));
		},
	});
	await h.service.createRecord(h.ctx, { summary: '周报先列风险。', subject: '周报', topic: '周报', kind: 'cognition', scopeType: 'workspace', eventDate: '2026-06-03' });
	await h.service.createRecord(h.ctx, { summary: '外发周报只列风险。', subject: '周报', topic: '周报', kind: 'cognition', scopeType: 'workspace', eventDate: '2026-06-08' });
	await h.service.backgroundEnqueueConsolidation(h.ctx, { scopeType: 'workspace', topic: '周报' });
	const draining = h.service.backgroundDrain();
	await waitFor(() => h.calls.some(request => request.system === WIKI_SYSTEM_PROMPT));
	h.service.backgroundPause();
	release!();
	await draining;
	const handle = await openDb(h.service.dbPath);
	const valid = handle.prepare("SELECT COUNT(*) AS c FROM derived_items WHERE kind = 'wiki' AND status = 'valid'").get() as { c: number };
	handle.close();
	assert.equal(Number(valid.c), 0, '暂停期间主题仍成功写入有效页');
	const jobs = await h.service.backgroundListJobs(ownerContext());
	assert.equal(jobs.filter(job => job.kind === 'wiki' && job.status === 'success').length, 0);
});

void test('S5-FIX2-C05 派发前取消后迟到的实际派发通知：不得标为已派发，派发记录保持为零', async t => {
	const h = await harness(t, {
		send: async request => {
			await request.beforeSend?.(ADDRESS);
			const jobs = await h.service.backgroundListJobs(ownerContext());
			const running = jobs.find(job => job.status === 'running')!;
			await h.service.backgroundCancel(running.id, ownerContext());
			// 取消后迟到的实际派发通知。
			await request.onDispatch?.(ADDRESS, 0);
			return response(JSON.stringify({ candidates: [BELIEF] }));
		},
	});
	await commitTask(h, { extractRecipient: R });
	await h.service.backgroundFlush();
	await h.service.backgroundDrain();
	const jobs = await h.service.backgroundListJobs(ownerContext());
	assert.equal(jobs[0]!.status, 'cancelled');
	const handle = await openDb(h.service.dbPath);
	const row = handle.prepare('SELECT dispatched FROM background_jobs WHERE id = ?').get(jobs[0]!.id) as { dispatched: number };
	handle.close();
	assert.equal(Number(row.dispatched), 0, '取消后迟到派发通知仍把任务标为已派发');
	const counts = await quotaCounts(h.service.dbPath);
	assert.equal(counts.day, 0, '未派发取消后额度计数不为零');
	assert.equal(counts.month, 0);
	assert.equal((await h.service.listRecords(h.ctx, {})).length, 0);
	void TEST_OWNER;
	void ({} as MemoryV2Context);
});
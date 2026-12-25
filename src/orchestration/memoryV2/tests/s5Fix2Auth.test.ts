import assert from 'node:assert/strict';
import test from 'node:test';
import { makeService, ownerContext, TEST_OWNER } from './fixtures';
import { BELIEF, R, R2, ADDRESS, response, harness, commitTask, waitFor, openDb } from './s5Fix2Harness';
import { RECONCILE_SYSTEM_PROMPT } from '../backgroundContract';
import type { MemoryV2Context } from '../types';

/** S5-FIX2 组 2：实际派发回调复核当前授权、提交时重新解析接收方、路径边界与身份重绑定作废旧待办。 */

void test('S5-FIX2-A01 实际派发前关闭提取：发送前回调必须拒绝派发', async t => {
	const h = await harness(t, {
		send: async request => {
			// 模拟适配器在真正派发前关闭提取，再执行实际发送前回调。
			await h.service.updateLibrarySettings(ownerContext(), { extractEnabled: false, extractAuthorized: false });
			await request.beforeSend?.(ADDRESS);
			await request.onDispatch?.(ADDRESS, 0);
			return response(JSON.stringify({ candidates: [BELIEF] }));
		},
	});
	await commitTask(h, { extractRecipient: R });
	await h.service.backgroundFlush();
	await h.service.backgroundDrain();
	assert.equal(h.dispatches, 0, '关闭提取后发送前回调仍放行实际派发');
	assert.equal((await h.service.listRecords(h.ctx, {})).length, 0);
});

void test('S5-FIX2-A02 提取请求已发出后切换模型：原结果不得写成有效记录', async t => {
	const h = await harness(t, {
		send: async request => {
			await request.onDispatch?.(ADDRESS, 0);
			h.state.extract = R2;
			return response(JSON.stringify({ candidates: [BELIEF] }));
		},
	});
	await commitTask(h, { extractRecipient: R });
	await h.service.backgroundFlush();
	await h.service.backgroundDrain();
	assert.equal((await h.service.listRecords(h.ctx, {})).length, 0, '派发后切换模型，旧接收方结果仍写成有效记录');
	const jobs = await h.service.backgroundListJobs(ownerContext());
	assert.equal(jobs[0]!.status === 'success', false);
});

void test('S5-FIX2-A03 裁决期间切换模型：不得更新旧记录', async t => {
	const h = await harness(t, {
		send: async request => {
			await request.onDispatch?.(ADDRESS, 0);
			if (request.system === RECONCILE_SYSTEM_PROMPT) {
				h.state.extract = R2;
				h.state.consolidate = R2;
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
	assert.ok(first);
	await commitTask(h, { id: 'conv-b', taskId: 'task-b', instruction: '以后周报先列风险，再列进展，并标注日期。', extractRecipient: R });
	await h.service.backgroundFlush();
	await h.service.backgroundDrain();
	const after = await h.service.getRecord(h.ctx, first.id);
	assert.equal(after!.version, 1, '裁决期间切换模型，旧记录仍被更新到第二版');
});

void test('S5-FIX2-A04 授权服务路径 /v1 不得接受同站点 /v10 实际地址', async t => {
	const h = await harness(t, {
		send: async request => {
			// 实际发送地址是同站点另一个服务路径。
			await request.beforeSend?.('https://bg.example/v10/chat/completions');
			await request.onDispatch?.(ADDRESS, 0);
			return response(JSON.stringify({ candidates: [BELIEF] }));
		},
	});
	await commitTask(h, { extractRecipient: R });
	await h.service.backgroundFlush();
	await h.service.backgroundDrain();
	assert.equal(h.dispatches, 0, '路径前缀比较接受了 /v10 实际地址');
	assert.equal((await h.service.listRecords(h.ctx, {})).length, 0);
});

void test('S5-FIX2-A05 本地身份重新绑定：旧身份排队任务作废且新身份不可列出', async t => {
	const h = await harness(t, { idleDelayMs: 60_000 });
	await commitTask(h, { extractRecipient: R });
	await h.service.backgroundFlush();
	const before = await h.service.backgroundListJobs(ownerContext());
	assert.equal(before.length, 1);
	const other = makeService(t, h.vault, { ownerContext: 'owner-rebound', conversations: undefined });
	const preview = await other.previewRebind();
	await other.confirmRebind(preview.token);
	const otherCtx: MemoryV2Context = { actor: 'owner-rebound' };
	const jobs = await other.backgroundListJobs(otherCtx);
	assert.equal(jobs.filter(job => job.status === 'queued' || job.status === 'running').length, 0, '新身份仍能列出旧身份已排队的会话任务');
	const handle = await openDb(other.dbPath);
	const stale = handle.prepare("SELECT COUNT(*) AS c FROM background_jobs WHERE status = 'stale'").get() as { c: number };
	const events = handle.prepare('SELECT COUNT(*) AS c FROM background_events WHERE consumed_at IS NULL').get() as { c: number };
	handle.close();
	assert.equal(Number(stale.c) >= 1, true, '重新绑定未作废旧待办');
	assert.equal(Number(events.c), 0, '重新绑定未作废旧未消费事件');
	void TEST_OWNER;
	void waitFor;
});
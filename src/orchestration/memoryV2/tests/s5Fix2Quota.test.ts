import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { makeService, ownerContext, tempVault, conversationStore, startEntry, messagesEntry, finishEntry, ordinaryMessages, TEST_OWNER, TEST_DEVICE } from './fixtures';
import { BELIEF, R, CHAT, ADDRESS, response, harness, commitTask, quotaCounts, openDb, payloadOf } from './s5Fix2Harness';
import { EXTRACT_SYSTEM_PROMPT, RECONCILE_SYSTEM_PROMPT, DREAM_SYSTEM_PROMPT, WIKI_SYSTEM_PROMPT } from '../backgroundContract';
import { withBackgroundCommitObserver } from '../backgroundOps';
import { captureTaskGrant } from '../capture';
import type { MemoryV2Context } from '../types';
import type { Message } from '../../../types';

/** S5-FIX2 组 6：每次独立请求独立预留、只归还未派发预留、分包计次、裁决额度续跑与多候选部分恢复。 */

const CHILD_FLAG = 'SCRIBE_S5FIX2_QUOTA_CHILD';

async function runChildScenario(vault: string): Promise<void> {
	const { createMemoryV2Service } = await import('../service');
	const { DatabaseSync } = await import('node:sqlite');
	const path = await import('node:path');
	const dbPath = path.join(vault, '.scribe-ai', 'memory-v2', 'memory.sqlite');
	const raw = conversationStore(vault);
	const service = createMemoryV2Service({
		vaultRoot: vault, ownerContext: TEST_OWNER, deviceBinding: TEST_DEVICE, conversations: raw,
		authorizeSource: () => {
			// 第一个候选提交后、第二个候选处理期间退出：按真实提交记录判定中断点，不依赖调用计数。
			try {
				const handle = new DatabaseSync(dbPath, { readOnly: true });
				const row = handle.prepare("SELECT COUNT(*) AS c FROM operations WHERE action = 'auto-create'").get() as { c: number };
				handle.close();
				if (Number(row.c) >= 1) process.exit(0);
			} catch { /* 库尚未建立时继续 */ }
			return { allowed: true };
		},
		background: {
			resolveExtractReceiver: () => R, resolveConsolidateReceiver: () => R,
			send: async request => {
				await request.beforeSend?.(ADDRESS);
				await request.onDispatch?.(ADDRESS, 0);
				return response(JSON.stringify({ candidates: [
					BELIEF,
					{ ...BELIEF, cid: 'C2', subject: '归档', topic: '归档', when: '批量归档' },
				] }));
			},
		},
	});
	await service.updateLibrarySettings({ actor: TEST_OWNER }, { masterEnabled: true, extractEnabled: true, extractAuthorized: true });
	const grant = await captureTaskGrant(service, {
		ownerContext: TEST_OWNER,
		request: { conversationId: 'conv-partial', instruction: '以后周报先列风险，再列进展。', refs: [], workspace: { mode: 'vault', path: vault } } as never,
		capturedBy: 'submit', recipient: CHAT, extractRecipient: R, workspace: { mode: 'vault', path: vault }, taskId: 'task-partial',
	});
	const store = withBackgroundCommitObserver(raw, {
		notifyCommitted: (id, entries) => service.backgroundNotifyCommitted(id, entries),
		notifyConversationDeleted: id => service.backgroundNotifyConversationDeleted(id),
		flush: () => service.backgroundFlush(),
	});
	await store.append('conv-partial', [
		startEntry('conv-partial', 'task-partial', '以后周报先列风险，再列进展。', { workspace: { mode: 'vault', path: vault }, memoryV2Grant: grant } as never),
		messagesEntry('task-partial', ordinaryMessages('以后周报先列风险，再列进展。')),
		finishEntry('task-partial', 'done'),
	]);
	await service.backgroundFlush();
	await service.backgroundDrain();
	process.exit(0);
}

if (process.env[CHILD_FLAG]) {
	void runChildScenario(process.env[CHILD_FLAG]).then(() => process.exit(0), () => process.exit(1));
}

const maybeTest: typeof test = process.env[CHILD_FLAG] ? (() => undefined) as never : test;

/** 按环节返回合法输出的模拟接收方。 */
function stageResponder(h: { calls: unknown[] }) {
	void h;
	return async (request: import('../../../types').ModelRequest) => {
		await request.onDispatch?.(ADDRESS, 0);
		if (request.system === EXTRACT_SYSTEM_PROMPT) {
			const evidence = (payloadOf(request) as { evidence: { kind: string; text: string }[] }).evidence;
			const user = evidence.find(item => item.kind === 'user')!;
			return response(JSON.stringify({ candidates: [{ ...BELIEF, summary: user.text.replace(/^以后/u, ''), quote: user.text }] }));
		}
		if (request.system === RECONCILE_SYSTEM_PROMPT) {
			const payload = payloadOf(request) as { current: { id: string; v: number }[] };
			const target = payload.current[0]!;
			return response(JSON.stringify({ action: 'parallel', target: { id: target.id, v: target.v }, refs: ['U1'], reason: '条件不同可并存。' }));
		}
		if (request.system === DREAM_SYSTEM_PROMPT) return response(JSON.stringify({ proposals: [] }));
		const payload = payloadOf(request) as { items: { id: string; text: string }[] };
		return response(JSON.stringify({ summary: [{ text: payload.items[0]!.text, ids: [payload.items[0]!.id] }], timeline: [], links: [payload.items[0]!.id], gaps: [] }));
	};
}

void maybeTest('S5-FIX2-Q01 实际通信次数、日月额度三方一致：提取两次裁决一次整理分包主题分包', async t => {
	const h = await harness(t, { consolidate: true, send: stageResponder({ calls: [] }) });
	await commitTask(h, { id: 'conv-a', taskId: 'task-a', extractRecipient: R });
	await commitTask(h, { id: 'conv-b', taskId: 'task-b', instruction: '以后外发周报只列风险。', extractRecipient: R });
	await h.service.backgroundFlush();
	await h.service.backgroundDrain();
	// 21 张同主题卡片：2 条自动学习 + 19 条手工；记录变更自动安排整理与主题分包。
	for (let index = 0; index < 19; index++) {
		await h.service.createRecord(h.ctx, { summary: `周报补充规则 ${index}。`, subject: '周报', topic: '周报', kind: 'cognition', scopeType: 'workspace' });
	}
	await h.service.backgroundDrain();
	const wikiCalls = h.calls.filter(request => request.system === WIKI_SYSTEM_PROMPT).length;
	assert.equal(wikiCalls, 2, '21 张卡片主题未分两包');
	const counts = await quotaCounts(h.service.dbPath);
	assert.equal(counts.day, h.dispatches, `日额度 ${counts.day} 与实际派发 ${h.dispatches} 不一致`);
	assert.equal(counts.month, h.dispatches, `月额度 ${counts.month} 与实际派发 ${h.dispatches} 不一致`);
	assert.equal(h.dispatches, h.calls.length);
});

void maybeTest('S5-FIX2-Q02 取消尚未领取的排队任务：不得归还其他请求的预留', async t => {
	const h = await harness(t, { send: stageResponder({ calls: [] }) });
	await commitTask(h, { id: 'conv-a', taskId: 'task-a', extractRecipient: R });
	await h.service.backgroundFlush();
	await h.service.backgroundDrain();
	const before = await quotaCounts(h.service.dbPath);
	assert.equal(before.day, 1);
	await commitTask(h, { id: 'conv-b', taskId: 'task-b', instruction: '以后归档前先校验清单。', extractRecipient: R });
	await h.service.backgroundFlush();
	const jobs = await h.service.backgroundListJobs(ownerContext());
	const queued = jobs.find(job => job.conversationId === 'conv-b' && job.status === 'queued')!;
	assert.ok(queued);
	await h.service.backgroundCancel(queued.id, ownerContext());
	const after = await quotaCounts(h.service.dbPath);
	assert.equal(after.day, 1, '取消未领取任务把已派发请求的额度从一降至零');
	assert.equal(after.month, 1);
});

void maybeTest('S5-FIX2-Q03 关闭提取后处理已排队项：未派发不得占用额度', async t => {
	const h = await harness(t, { send: stageResponder({ calls: [] }) });
	await commitTask(h, { extractRecipient: R });
	await h.service.backgroundFlush();
	await h.service.updateLibrarySettings(ownerContext(), { extractEnabled: false, extractAuthorized: false });
	await h.service.backgroundDrain();
	assert.equal(h.dispatches, 0);
	const counts = await quotaCounts(h.service.dbPath);
	assert.equal(counts.day, 0, '未派发的等待授权任务占用额度');
	assert.equal(counts.month, 0);
	const jobs = await h.service.backgroundListJobs(ownerContext());
	assert.equal(jobs[0]!.status, 'waiting-auth');
});

void maybeTest('S5-FIX2-Q04 全部材料超长未发生派发：不得占用额度', async t => {
	const h = await harness(t, { send: stageResponder({ calls: [] }) });
	const long = '以后周报先列风险，再列进展。' + '补充说明。'.repeat(120);
	const messages: Message[] = [{ role: 'user', content: long }, { role: 'assistant', content: '已完成。' }];
	await commitTask(h, { instruction: long, messages, extractRecipient: R });
	await h.service.backgroundFlush();
	await h.service.backgroundDrain();
	assert.equal(h.dispatches, 0);
	const counts = await quotaCounts(h.service.dbPath);
	assert.equal(counts.day, 0, '未发生派发仍占额度');
	const jobs = await h.service.backgroundListJobs(ownerContext());
	assert.equal(jobs[0]!.error, 'input-budget');
});

void maybeTest('S5-FIX2-Q05 整理仅一项无需请求：成功但不占额度；同一请求两次实际派发分别计次', async t => {
	const h = await harness(t, { consolidate: true, send: stageResponder({ calls: [] }) });
	await h.service.createRecord(h.ctx, { summary: '唯一规则。', subject: '整理', topic: '整理', kind: 'cognition', scopeType: 'workspace' });
	await h.service.backgroundEnqueueConsolidation(h.ctx, { scopeType: 'workspace' });
	await h.service.backgroundDrain();
	assert.equal(h.dispatches, 0, '仅一项整理不应发起模型请求');
	const counts = await quotaCounts(h.service.dbPath);
	assert.equal(counts.day, 0, '无需请求的整理占用额度');
	// 同一请求收到两次实际派发通知：两次真实尝试分别计入上限。
	const h2 = await harness(t, {
		send: async request => {
			await request.onDispatch?.(ADDRESS, 0);
			await request.onDispatch?.(ADDRESS, 0);
			return response(JSON.stringify({ candidates: [] }));
		},
	});
	await commitTask(h2, { extractRecipient: R });
	await h2.service.backgroundFlush();
	await h2.service.backgroundDrain();
	const counts2 = await quotaCounts(h2.service.dbPath);
	assert.equal(counts2.day, 2, '同一请求两次实际派发只计一次');
	assert.equal(counts2.month, 2);
});

void maybeTest('S5-FIX2-Q06 裁决额度不足：任务等待额度，人工重试从裁决步骤继续而不重复提取', async t => {
	const h = await harness(t, { limits: { dailyLimit: 2, monthlyLimit: 2 }, send: stageResponder({ calls: [] }) });
	await commitTask(h, { id: 'conv-a', taskId: 'task-a', extractRecipient: R });
	await h.service.backgroundFlush();
	await h.service.backgroundDrain();
	await commitTask(h, { id: 'conv-b', taskId: 'task-b', instruction: '以后外发周报只列风险。', extractRecipient: R });
	await h.service.backgroundFlush();
	await h.service.backgroundDrain();
	const jobs = await h.service.backgroundListJobs(ownerContext());
	const b = jobs.find(job => job.conversationId === 'conv-b')!;
	assert.equal(b.status, 'waiting-quota', '裁决额度不足被记作候选失败');
	h.state.limits = { dailyLimit: 10, monthlyLimit: 10 };
	assert.equal(await h.service.backgroundRetry(b.id, ownerContext()), true, '额度不足后人工重试返回拒绝');
	await h.service.backgroundDrain();
	const after = await h.service.backgroundListJobs(ownerContext());
	assert.equal(after.find(job => job.id === b.id)!.status, 'success');
	const extractCalls = h.calls.filter(request => request.system === EXTRACT_SYSTEM_PROMPT).length;
	assert.equal(extractCalls, 2, '重试重复提取');
	const records = await h.service.listRecords(h.ctx, {});
	assert.equal(records.some(record => record.summary === '外发周报只列风险。'), true, '续跑后裁决结论未写入');
});

void maybeTest('S5-FIX2-Q07 取代操作必须关联后台任务标识', async t => {
	const h = await harness(t, {
		send: async request => {
			await request.onDispatch?.(ADDRESS, 0);
			if (request.system === RECONCILE_SYSTEM_PROMPT) {
				const payload = payloadOf(request) as { current: { id: string; v: number }[] };
				const target = payload.current[0]!;
				return response(JSON.stringify({ action: 'supersede', target: { id: target.id, v: target.v }, refs: ['U1'], reason: '明确改用新规则。' }));
			}
			const evidence = (payloadOf(request) as { evidence: { kind: string; text: string }[] }).evidence;
			const user = evidence.find(item => item.kind === 'user')!;
			return response(JSON.stringify({ candidates: [{ ...BELIEF, summary: user.text.replace(/^以后/u, '').replace(/^从现在起/u, ''), quote: user.text }] }));
		},
	});
	await commitTask(h, { id: 'conv-a', taskId: 'task-a', extractRecipient: R });
	await h.service.backgroundFlush();
	await h.service.backgroundDrain();
	await commitTask(h, { id: 'conv-b', taskId: 'task-b', instruction: '从现在起周报改为只列进展。', extractRecipient: R });
	await h.service.backgroundFlush();
	await h.service.backgroundDrain();
	const handle = await openDb(h.service.dbPath);
	const rows = handle.prepare("SELECT action, job_id FROM operations WHERE action = 'supersede'").all() as { action: string; job_id: string | null }[];
	handle.close();
	assert.equal(rows.length >= 1, true, '未执行取代');
	assert.equal(rows.every(row => typeof row.job_id === 'string' && row.job_id.length > 0), true, '取代操作缺少后台任务关联');
});

void maybeTest('S5-FIX2-Q08 多候选部分提交后中断：恢复按候选续跑，不重复提取也不丢弃未完成项', async t => {
	const vault = await tempVault(t);
	const child = spawnSync(process.execPath, [__filename], {
		env: { ...process.env, [CHILD_FLAG]: vault, TMPDIR: tmpdir() },
		encoding: 'utf8', timeout: 60_000,
	});
	assert.equal(child.status, 0, '子进程未正常退出：' + (child.stderr ?? '').slice(0, 400));
	let extractCalls = 0;
	const service = makeService(t, vault, {
		conversations: conversationStore(vault), authorizeSource: () => ({ allowed: true }),
		background: {
			resolveExtractReceiver: () => R, resolveConsolidateReceiver: () => R, idleDelayMs: 60_000,
			send: async request => {
				await request.beforeSend?.(ADDRESS);
				if (request.system === EXTRACT_SYSTEM_PROMPT) extractCalls++;
				await request.onDispatch?.(ADDRESS, 0);
				return response(JSON.stringify({ candidates: [] }));
			},
		},
	});
	await service.backgroundRecover();
	await service.backgroundDrain();
	const ctx: MemoryV2Context = { actor: TEST_OWNER, entry: 'agent', workspace: { mode: 'vault', path: vault } };
	const records = await service.listRecords(ctx, {});
	assert.equal(records.length, 2, '部分完成恢复丢弃了未完成候选');
	assert.equal(extractCalls, 0, '恢复重复提取');
	const jobs = await service.backgroundListJobs(ownerContext());
	assert.equal(jobs.find(job => job.kind === 'extract')!.status, 'success');
});
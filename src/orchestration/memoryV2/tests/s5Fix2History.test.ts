import assert from 'node:assert/strict';
import test from 'node:test';
import { BELIEF, R, ADDRESS, response, harness, commitTask, seedOldTask, waitFor } from './s5Fix2Harness';
import { startEntry, messagesEntry, finishEntry, ordinaryMessages } from './fixtures';
import { EXTRACT_SYSTEM_PROMPT } from '../backgroundContract';

/** S5-FIX2 组 4：历史授权完整组合、在途真实替换、真实证据投影费用预览与日期筛选。 */

void test('S5-FIX2-H01 确认集合按会话+任务完整组合：重复编号的普通对话不得被扩大入队', async t => {
	const h = await harness(t, {
		send: async request => { await request.onDispatch?.(ADDRESS, 0); return response(JSON.stringify({ candidates: [] })); },
	});
	// 会话 A：任务一（主 Agent）与编号同为任务二的普通对话；会话 B：任务二（主 Agent）。
	await seedOldTask(h, 'conv-a', 'task-1', '以后周报先列风险，再列进展。');
	await seedOldTask(h, 'conv-a', 'task-2', '普通对话的私密内容不应外发。', { extra: { conversationKind: 'dialog' } });
	await seedOldTask(h, 'conv-b', 'task-2', '以后归档前先校验清单。');
	const preview = await h.service.previewHistoryExtraction(h.ctx, { conversationIds: ['conv-a', 'conv-b'], taskIds: ['task-1', 'task-2'], recipient: R });
	assert.equal(preview.available.length, 2, '预览应只允许 A 任务一与 B 任务二');
	assert.equal(preview.skipped.some(item => item.conversationId === 'conv-a' && item.taskId === 'task-2'), true, '预览未排除普通对话');
	const grant = await h.service.authorizeHistoryExtraction(h.ctx, { token: preview.token, confirm: true });
	const enqueued = await h.service.backgroundEnqueueHistory(h.ctx, grant);
	assert.equal(enqueued, 2, '实际入队拆成独立会话/任务集合后扩大到三项');
	await h.service.backgroundDrain();
	assert.equal(h.calls.length, 2);
	const sent = h.calls.map(request => request.messages[0]!.content).join('\n');
	assert.equal(sent.includes('普通对话的私密内容'), false, '未确认的普通对话正文进入请求');
});

void test('S5-FIX2-H02 派发后真实替换同编号原文：旧结论不得落为有效记录', async t => {
	let release: (() => void) | undefined;
	const gate = new Promise<void>(resolve => { release = resolve; });
	const h = await harness(t, {
		send: async request => { await request.onDispatch?.(ADDRESS, 0); await gate; return response(JSON.stringify({ candidates: [BELIEF] })); },
	});
	const { id, taskId } = await commitTask(h, { extractRecipient: R });
	await h.service.backgroundFlush();
	const draining = h.service.backgroundDrain();
	await waitFor(() => h.calls.length === 1);
	// 真实会话替换操作：同编号任务原文被改写。
	await h.raw.replaceFrom(id, taskId, [
		startEntry(id, taskId, '以后周报只列进展。', { workspace: { mode: 'vault', path: h.vault } }),
		messagesEntry(taskId, ordinaryMessages('以后周报只列进展。')),
		finishEntry(taskId, 'done'),
	]);
	release!();
	await draining;
	assert.equal((await h.service.listRecords(h.ctx, {})).length, 0, '派发后替换原文，旧结论仍成为有效记录');
});

void test('S5-FIX2-H03 预览费用按真实证据投影与实际限额估算，不是指令长度加固定常数', async t => {
	const h = await harness(t, {
		limits: { maxOutputTokens: 800 },
		send: async request => { await request.onDispatch?.(ADDRESS, 0); return response(JSON.stringify({ candidates: [] })); },
	});
	await seedOldTask(h, 'conv-est', 'task-est', '以后周报先列风险，再列进展。');
	const preview = await h.service.previewHistoryExtraction(h.ctx, { conversationIds: ['conv-est'], recipient: R });
	assert.equal(preview.available.length, 1);
	const grant = await h.service.authorizeHistoryExtraction(h.ctx, { token: preview.token, confirm: true });
	await h.service.backgroundEnqueueHistory(h.ctx, grant);
	await h.service.backgroundDrain();
	assert.equal(h.calls.length, 1);
	const request = h.calls[0]!;
	const actualBytes = Buffer.byteLength(request.system ?? '', 'utf8') + Buffer.byteLength(request.messages[0]!.content, 'utf8');
	assert.equal(preview.estimatedInputBytes >= actualBytes, true,
		`预览估算 ${preview.estimatedInputBytes} 字节小于实际两段消息 ${actualBytes} 字节`);
	assert.equal(preview.maxOutputTokens, 800, '输出预算固定 1500，未按实际限额估算');
	const counts = (preview as unknown as { requestCount?: { extract: number; reconcileMax: number } }).requestCount;
	assert.ok(counts, '预览缺少按任务数与可能裁决的请求数估算');
	assert.equal(counts.extract, 1);
	assert.equal(counts.reconcileMax >= 1, true);
});

void test('S5-FIX2-H04 历史提炼支持日期筛选输入：范围外任务不进入可用集合', async t => {
	const h = await harness(t, {
		send: async request => { await request.onDispatch?.(ADDRESS, 0); return response(JSON.stringify({ candidates: [] })); },
	});
	await seedOldTask(h, 'conv-june', 'task-june', '以后周报先列风险，再列进展。', { finishedAt: Date.parse('2026-06-03T10:00:00Z') });
	await seedOldTask(h, 'conv-july', 'task-july', '以后归档前先校验清单。', { finishedAt: Date.parse('2026-07-05T10:00:00Z') });
	const preview = await h.service.previewHistoryExtraction(h.ctx, {
		conversationIds: ['conv-june', 'conv-july'], recipient: R,
		dateStart: '2026-07-01', dateEnd: '2026-07-31',
	});
	assert.equal(preview.available.length, 1, '日期筛选输入未生效');
	assert.equal(preview.available[0]!.conversationId, 'conv-july');
	assert.equal(preview.skipped.some(item => item.conversationId === 'conv-june' && item.reason === 'outside-date-range'), true);
	void EXTRACT_SYSTEM_PROMPT;
});
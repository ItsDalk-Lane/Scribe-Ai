import assert from 'node:assert/strict';
import test from 'node:test';
import type { Message } from '../../../types';
import { BELIEF, R, ADDRESS, response, harness, commitTask, seedOldTask, payloadOf } from './s5Fix2Harness';
import { ownerContext } from './fixtures';

/** S5-FIX2 组 3：消息级来源屏蔽、转发-only 任务、受限回执、缺授权历史分叉去重与忘记前置阻断。 */

void test('S5-FIX2-S01 通过实际来源接口屏蔽首条用户消息：原话不得进入提取请求', async t => {
	const h = await harness(t, {
		send: async request => { await request.onDispatch?.(ADDRESS, 0); return response(JSON.stringify({ candidates: [] })); },
	});
	h.authorize.blockOrdinal = 0;
	const instruction = '以后周报先列风险，再列进展。';
	const messages: Message[] = [
		{ role: 'user', content: instruction },
		{ role: 'user', content: '以后归档前先校验清单。' },
		{ role: 'assistant', content: '', toolCalls: [{ id: 'call-1', name: 'Bash', input: { command: 'npm test' } }] },
		{ role: 'tool', toolCallId: 'call-1', toolName: 'Bash', content: '9 tests passed', isError: false, shellStatus: 'success' },
		{ role: 'assistant', content: '已完成。' },
	];
	await commitTask(h, { instruction, messages, extractRecipient: R });
	await h.service.backgroundFlush();
	await h.service.backgroundDrain();
	assert.equal(h.calls.length, 1);
	const texts = (payloadOf(h.calls[0]!) as { evidence: { text: string }[] }).evidence.map(item => item.text).join('\n');
	assert.equal(texts.includes('周报先列风险'), false, '被来源接口屏蔽的首条用户原话仍进入提取请求');
	assert.equal(texts.includes('归档前先校验清单'), true, '未屏蔽的独立消息被误删');
});

void test('S5-FIX2-S02 仅有转发用户内容的任务：不得入队外发工具回执，历史预览列为不可用', async t => {
	const h = await harness(t, {
		send: async request => { await request.onDispatch?.(ADDRESS, 0); return response(JSON.stringify({ candidates: [] })); },
	});
	const instruction = '整理归档步骤';
	const messages: Message[] = [
		{ role: 'user', content: '转发的用户内容：以后归档前先校验清单。', conversationSource: { conversationId: 'conv-other', title: '转发来源' } },
		{ role: 'assistant', content: '', toolCalls: [{ id: 'call-1', name: 'Bash', input: { command: 'npm test' } }] },
		{ role: 'tool', toolCallId: 'call-1', toolName: 'Bash', content: '9 tests passed', isError: false, shellStatus: 'success' },
		{ role: 'assistant', content: '已完成。' },
	];
	await commitTask(h, { instruction, messages, extractRecipient: R });
	await h.service.backgroundFlush();
	await h.service.backgroundDrain();
	assert.equal(h.calls.length, 0, '无可用真实用户来源时仅靠工具结果启动学习');
	const preview = await h.service.previewHistoryExtraction(h.ctx, { conversationIds: ['conv-fix2'], recipient: R });
	assert.equal(preview.available.length, 0, '转发-only 任务仍被列为可用历史来源');
	assert.equal(preview.skipped.some(item => item.reason === 'no-usable-user-source'), true, '缺少不可用原因');
});

void test('S5-FIX2-S03 工具回执含仅限本地处理禁止外发：不得标为已验证证据发送', async t => {
	const h = await harness(t, {
		send: async request => { await request.onDispatch?.(ADDRESS, 0); return response(JSON.stringify({ candidates: [] })); },
	});
	const instruction = '以后归档前先校验清单。';
	const messages: Message[] = [
		{ role: 'user', content: instruction },
		{ role: 'assistant', content: '', toolCalls: [{ id: 'call-1', name: 'Bash', input: { command: 'archive' } }] },
		{ role: 'tool', toolCallId: 'call-1', toolName: 'Bash', content: '仅限本地处理，禁止外发：归档完成。', isError: false, shellStatus: 'success' },
		{ role: 'assistant', content: '已完成。' },
	];
	await commitTask(h, { instruction, messages, extractRecipient: R });
	await h.service.backgroundFlush();
	await h.service.backgroundDrain();
	assert.equal(h.calls.length, 1);
	const evidence = (payloadOf(h.calls[0]!) as { evidence: { kind: string; text: string }[] }).evidence;
	assert.equal(evidence.some(item => item.text.includes('仅限本地处理')), false, '受限回执仍被标为已验证证据发送');
});

void test('S5-FIX2-S04 缺授权旧任务真实分叉：预览同源只计一次，忘记后分叉不得再次外发', async t => {
	const h = await harness(t, {
		send: async request => { await request.onDispatch?.(ADDRESS, 0); return response(JSON.stringify({ candidates: [BELIEF] })); },
	});
	await seedOldTask(h, 'conv-orig', 'task-orig', '以后周报先列风险，再列进展。');
	const forked = await h.raw.fork('conv-orig', 'task-orig');
	const preview = await h.service.previewHistoryExtraction(h.ctx, { conversationIds: ['conv-orig', forked.id], recipient: R });
	assert.equal(preview.available.length, 1, '缺授权旧记录的同源分叉被当成两项可用来源');
	const grant = await h.service.authorizeHistoryExtraction(h.ctx, { token: preview.token, confirm: true });
	await h.service.backgroundEnqueueHistory(h.ctx, grant);
	await h.service.backgroundDrain();
	assert.equal(h.calls.length, 1);
	const records = await h.service.listRecords(h.ctx, {});
	assert.equal(records.length, 1);
	await h.service.forgetRecord(h.ctx, { id: records[0]!.id, expectedVersion: records[0]!.version });
	const after = await h.service.previewHistoryExtraction(h.ctx, { conversationIds: [forked.id], recipient: R });
	assert.equal(after.available.length, 0, '忘记后分叉仍可再次授权');
	if (after.available.length > 0) {
		const grant2 = await h.service.authorizeHistoryExtraction(h.ctx, { token: after.token, confirm: true });
		await h.service.backgroundEnqueueHistory(h.ctx, grant2);
		await h.service.backgroundDrain();
	}
	assert.equal(h.calls.length, 1, '忘记后分叉重复外发已发生');
});

void test('S5-FIX2-S05 忘记一项不屏蔽同会话其他独立事实；其他任务仍正常学习', async t => {
	let phase = 0;
	const h = await harness(t, {
		send: async request => {
			await request.onDispatch?.(ADDRESS, 0);
			phase++;
			if (phase === 1) {
				return response(JSON.stringify({ candidates: [
					BELIEF,
					{ ...BELIEF, cid: 'C2', subject: '归档', topic: '归档', summary: '归档前先校验清单。', when: '批量归档', quote: '以后归档前先校验清单。', refs: ['U2'] },
				] }));
			}
			return response(JSON.stringify({ candidates: [] }));
		},
	});
	const instruction = '以后周报先列风险，再列进展。';
	const messages: Message[] = [
		{ role: 'user', content: instruction },
		{ role: 'user', content: '以后归档前先校验清单。' },
		{ role: 'assistant', content: '已完成。' },
	];
	await commitTask(h, { id: 'conv-multi', taskId: 'task-multi', instruction, messages, extractRecipient: R });
	await h.service.backgroundFlush();
	await h.service.backgroundDrain();
	const records = await h.service.listRecords(h.ctx, {});
	assert.equal(records.length, 2, '两项独立事实未分别写入');
	const weekly = records.find(record => record.summary === BELIEF.summary)!;
	await h.service.forgetRecord(h.ctx, { id: weekly.id, expectedVersion: weekly.version });
	const remaining = await h.service.listRecords(h.ctx, {});
	assert.equal(remaining.some(record => record.summary === '归档前先校验清单。' && record.status === 'active'), true, '忘记一项误删其他独立事实');
	// 同一会话的新任务仍正常学习。
	await commitTask(h, { id: 'conv-multi', taskId: 'task-other', instruction: '以后发布前先跑测试。', extractRecipient: R });
	await h.service.backgroundFlush();
	await h.service.backgroundDrain();
	assert.equal(h.calls.length, 2, '同会话其他任务被误屏蔽');
	void ownerContext;
});
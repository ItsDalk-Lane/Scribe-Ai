import assert from 'node:assert/strict';
import test from 'node:test';
import type { Message } from '../../../types';
import { BELIEF, R, CHAT, ADDRESS, response, harness, commitTask } from './s5Fix2Harness';
import type { MemoryV2Context } from '../types';
import { TEST_OWNER } from './fixtures';

/** S5-FIX2 组 8：引用语境、顺序、完整条件、硬事实与实证核对；正常偏好继续自动召回。 */

async function extractWith(t: Parameters<typeof harness>[0], messages: Message[], candidate: Record<string, unknown>, instruction: string) {
	const h = await harness(t, {
		send: async request => { await request.onDispatch?.(ADDRESS, 0); return response(JSON.stringify({ candidates: [candidate] })); },
	});
	await commitTask(h, { instruction, messages, extractRecipient: R });
	await h.service.backgroundFlush();
	await h.service.backgroundDrain();
	return h;
}

void test('S5-FIX2-D01 翻译邮件引用中的规则不得当作用户本人偏好，也不得自动召回', async t => {
	const instruction = '帮我翻译这封邮件：\n> 以后周报先列风险，再列进展。';
	const messages: Message[] = [{ role: 'user', content: instruction }, { role: 'assistant', content: '译文已完成。' }];
	const h = await extractWith(t, messages, BELIEF, instruction);
	const active = (await h.service.listRecords(h.ctx, {})).filter(record => record.status === 'active');
	assert.equal(active.length, 0, '引用邮件中的规则被当作用户本人偏好生效');
	// 另一会话自动召回不得注入该伪造偏好。
	const otherCtx: MemoryV2Context = { actor: TEST_OWNER, entry: 'agent', workspace: { mode: 'vault', path: h.vault }, conversationId: 'conv-other', taskId: 'task-other', targetVersion: 'tv-other', recipient: CHAT };
	const grant = await h.service.captureGrant(otherCtx, {
		request: { conversationId: 'conv-other', instruction: '帮我起草这周的周报。', refs: [] },
		entry: 'agent', capturedBy: 'submit', recipient: CHAT, workspace: { mode: 'vault', path: h.vault }, taskId: 'task-other', targetVersion: 'tv-other',
	});
	const recalled = await h.service.quickPrepare(otherCtx, { instruction: '帮我起草这周的周报。', grant });
	assert.equal(JSON.stringify(recalled.recallCards).includes('周报先列风险'), false, '引用候选在另一会话自动召回');
});

void test('S5-FIX2-D02 颠倒顺序的规则不得生效', async t => {
	const instruction = '以后周报先列风险，再列进展。';
	const h = await extractWith(t, [{ role: 'user', content: instruction }, { role: 'assistant', content: '已完成。' }],
		{ ...BELIEF, summary: '周报先列进展，再列风险。' }, instruction);
	const active = (await h.service.listRecords(h.ctx, {})).filter(record => record.status === 'active');
	assert.equal(active.length, 0, '颠倒顺序的结论仍生效');
});

void test('S5-FIX2-D03 遗漏外发例外的通用结论不得直接生效', async t => {
	const instruction = '以后周报先列风险，再列进展，外发版本只列风险。';
	const h = await extractWith(t, [{ role: 'user', content: instruction }, { role: 'assistant', content: '已完成。' }],
		{ ...BELIEF, quote: instruction }, instruction);
	const active = (await h.service.listRecords(h.ctx, {})).filter(record => record.status === 'active');
	assert.equal(active.length, 0, '遗漏例外的候选仍直接生效');
});

void test('S5-FIX2-D04 仅共享词语不得接受原文未提及的发布日期与接收部门', async t => {
	const instruction = '以后周报先列风险，再列进展。';
	const h = await extractWith(t, [{ role: 'user', content: instruction }, { role: 'assistant', content: '已完成。' }],
		{ ...BELIEF, summary: '每周五向市场部发布周报。' }, instruction);
	const active = (await h.service.listRecords(h.ctx, {})).filter(record => record.status === 'active');
	assert.equal(active.length, 0, '仅共享周报两个字就接受了原文未提及的硬事实');
});

void test('S5-FIX2-D05 测试通过回执不得证明发布次数或备份归档经历', async t => {
	const instruction = '跑一遍测试';
	const messages: Message[] = [
		{ role: 'user', content: instruction },
		{ role: 'assistant', content: '', toolCalls: [{ id: 'call-1', name: 'Bash', input: { command: 'npm test' } }] },
		{ role: 'tool', toolCallId: 'call-1', toolName: 'Bash', content: '9 tests passed', isError: false, shellStatus: 'success' },
		{ role: 'assistant', content: '已完成。' },
	];
	const h = await extractWith(t, messages,
		{ cid: 'C1', kind: 'event', subject: '归档', topic: '归档', summary: '使用备份服务器完成全量归档。', when: '', refs: ['V1'], quote: '', steps: [], result: '', limit: '' }, instruction);
	const active = (await h.service.listRecords(h.ctx, {})).filter(record => record.status === 'active');
	assert.equal(active.length, 0, '无关成功回执被用来伪造经历');
});

void test('S5-FIX2-D06 正常偏好继续写入并自动召回（回归对照）', async t => {
	const instruction = '以后周报先列风险，再列进展。';
	const h = await extractWith(t, [{ role: 'user', content: instruction }, { role: 'assistant', content: '已完成。' }], BELIEF, instruction);
	const records = await h.service.listRecords(h.ctx, {});
	assert.equal(records.some(record => record.summary === BELIEF.summary && record.status === 'active'), true, '正常偏好未写入');
	const otherCtx: MemoryV2Context = { actor: TEST_OWNER, entry: 'agent', workspace: { mode: 'vault', path: h.vault }, conversationId: 'conv-other', taskId: 'task-other', targetVersion: 'tv-other', recipient: CHAT };
	const grant = await h.service.captureGrant(otherCtx, {
		request: { conversationId: 'conv-other', instruction: '帮我起草这周的周报。', refs: [] },
		entry: 'agent', capturedBy: 'submit', recipient: CHAT, workspace: { mode: 'vault', path: h.vault }, taskId: 'task-other', targetVersion: 'tv-other',
	});
	const recalled = await h.service.quickPrepare(otherCtx, { instruction: '帮我起草这周的周报。', grant });
	assert.equal(JSON.stringify(recalled.recallCards).includes('周报先列风险'), true, '正常偏好自动召回为零');
});
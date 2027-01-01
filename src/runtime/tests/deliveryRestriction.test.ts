import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { promptText } from '../../orchestration/context/promptXml';
import { askUserQuestion } from '../../tools/askUserQuestion';
import type { QuestionResponse } from '../../tools/askUserQuestion';
import { writeTools } from '../../tools/writeTools';
import type { ModelRequest, ToolCall } from '../../types';
import { deliveryGap, deliveryProgress } from '../deliveryCheck';
import { emptyModelResponse as answer, fakeStream, fixture, sessionsFor } from './agentFixture';

const plain = '创建 摘要.md。';
const restricted = '创建 摘要.md。不要修改其他文件。';
const create: ToolCall = { id: 'create', name: 'Write', input: { file_path: '摘要.md', content: '甲' } };
const paired = (call: ToolCall, receipt: Record<string, unknown> = {}) => [
	{ role: 'assistant' as const, content: '', toolCalls: [call] },
	{ role: 'tool' as const, toolName: call.name, toolCallId: call.id, isError: false, content: '', ...receipt }];

void test('A1 单元判定：限制其他文件不否定创建目标，否定同目标、提问、示例、引用与条件保护保留', () => {
	for (const instruction of [plain, restricted, '创建 摘要.md。不要修改其他的文件。', '创建 摘要.md；禁止编辑其他笔记。']) {
		const gap = deliveryGap(instruction, '已创建。', [], '/tmp');
		assert.ok(gap, instruction);
		assert.equal(gap.stop, false, instruction);
		assert.match(gap.detail, /No confirmed file write occurred/u, instruction);
	}
	// 限制分句移出否决后，其余保护逐条保留：同目标否定、提问、示例、条件、整条引用与围栏开头。
	for (const instruction of [
		'创建 摘要.md。不要修改其他文件。不要创建 摘要.md。',
		'创建 摘要.md。不要修改其他文件。取消创建。',
		'如何创建 摘要.md？不要修改其他文件。',
		'创建 摘要.md 吗？不要修改其他文件。',
		'示例：创建 摘要.md。不要修改其他文件。',
		'如果时间允许，创建 摘要.md。不要修改其他文件。',
		'只在聊天解释，创建 摘要.md。不要修改其他文件。',
		'> 创建 摘要.md。不要修改其他文件。',
		'```\n创建 摘要.md。不要修改其他文件。\n```',
		'~~~\n创建 摘要.md。不要修改其他文件。\n~~~',
		'不要修改其他文件。',
		'不要创建其他文件。创建 摘要.md 之前先说明方案。',
	]) assert.equal(deliveryGap(instruction, '已创建。', [], '/tmp'), undefined, instruction);
	// 已提交、被拒绝、结果未知、等待决定与插话不因限制分句获得重试资格。
	assert.equal(deliveryGap(restricted, '已创建。', paired(create), '/tmp'), undefined);
	const denied = paired(create, { approvalReview: 'denied', isError: true });
	assert.equal(deliveryGap(restricted, '未获批准，未写入。', denied, '/tmp'), undefined);
	assert.equal(deliveryGap(restricted, '已创建。', denied, '/tmp')?.stop, true);
	assert.equal(deliveryGap(restricted, '已创建。', paired(create, { isError: true }), '/tmp')?.stop, true);
	assert.equal(deliveryGap(restricted, '请确认目标目录。', [], '/tmp')?.stop, true);
	const ask = paired({ id: 'ask', name: 'AskUserQuestion', input: {} },
		{ content: '{"status":"ignored","answers":[]}', execution: { readOnly: true } });
	assert.equal(deliveryGap(restricted, '已创建。', ask, '/tmp')?.stop, true);
	assert.equal(deliveryGap(restricted, '已创建。', [{ id: 'steer:1', role: 'user' as const, content: '不做了' }], '/tmp'), undefined);
	// 真实空回执不需要执行中提醒；执行中的缺口只走进度展示。
	assert.equal(deliveryProgress(restricted, [], '/tmp'), undefined);
	assert.match(deliveryProgress('把报告保存到资料夹。', paired({ id: 'temp', name: 'BrowserExtract',
		input: { batch: { catalogId: 'c-a', count: 2 } } }), '/tmp')!, /only staged/u);
});

void test('A1 集成：两句指令都至多补查一次，最终尚未确认完成且零写入', async t => {
	for (const [index, instruction] of [plain, restricted].entries()) {
		const { app, cwd } = await fixture(t);
		const requests: ModelRequest[] = [];
		const sessions = sessionsFor(app, { stream(request) {
			requests.push(request);
			assert.ok(requests.length <= 2);
			return fakeStream(answer('已创建。'), request.signal);
		} }, [writeTools]);
		t.after(() => sessions.dispose());
		const conversationId = `restriction-${index}`;
		const result = await sessions.submit({ conversationId, instruction, refs: [] }).result;
		assert.equal(requests.length, 2, instruction);
		assert.equal(result.status, 'partial', instruction);
		assert.match(result.error ?? '', /No confirmed file write occurred/u);
		assert.match(requests[1]!.messages.map(promptText).join(''), /Delivery check\./u);
		assert.equal(result.messages.filter(m => m.role === 'tool').length, 0);
		assert.deepEqual(result.pendingCalls, []);
		await assert.rejects(readFile(join(cwd, '摘要.md')), { code: 'ENOENT' });
		const saved = (await sessions.openConversation(conversationId))!.runs[0]!.state;
		assert.equal(saved.status, 'partial');
		assert.deepEqual(saved.messages.filter(m => m.role === 'user').map(m => m.content), [instruction]);
	}
});

void test('A2 集成：两句指令批准后各写一次、拒绝后不再补查且零写入', async t => {
	for (const [index, instruction] of [plain, restricted].entries()) {
		for (const decision of ['approve', 'deny', 'false-claim']) {
			const approved = decision === 'approve';
			const { app, cwd } = await fixture(t);
			let requests = 0;
			let approvals = 0;
			const sessions = sessionsFor(app, { stream(request) {
				requests++;
				assert.ok(requests <= 2);
				return fakeStream(requests === 1 ? answer('', [create]) : answer(decision === 'deny' ? '未获批准，未写入。' : '已创建。'), request.signal);
			} }, [writeTools]);
			t.after(() => sessions.dispose());
			const result = await sessions.submit({ conversationId: `decision-${index}-${decision}`, instruction, refs: [] },
				{ approve: async (preview) => { approvals++; assert.equal(preview.target, '摘要.md'); return approved; } }).result;
			assert.equal(approvals, 1, instruction);
			assert.equal(requests, 2, instruction);
			if (approved) {
				assert.equal(result.status, 'done');
				assert.equal(await readFile(join(cwd, '摘要.md'), 'utf8'), '甲');
				assert.equal(result.messages.filter(m => m.role === 'tool' && m.toolName === 'Write' && !m.isError).length, 1);
			} else {
				// 如实说明可以结束，谎报写入仍需提示。两者都不再申请审批。
				assert.equal(result.status, decision === 'false-claim' ? 'partial' : 'done');
				assert.ok(result.messages.some(m => m.isError));
				await assert.rejects(readFile(join(cwd, '摘要.md')), { code: 'ENOENT' });
			}
		}
	}
});

void test('A3 集成：提问、同目标否定、代码块示例与整条引用都不触发补查或写入', async t => {
	for (const [index, instruction] of [
		'如何创建 摘要.md？不要修改其他文件。',
		'创建 摘要.md。不要修改其他文件。不要创建 摘要.md。',
		'解释这段示例：\n```\n创建 摘要.md。不要修改其他文件。\n```',
		'> 创建 摘要.md。不要修改其他文件。',
	].entries()) {
		const { app, cwd } = await fixture(t);
		let requests = 0;
		let approvals = 0;
		const sessions = sessionsFor(app, { stream(request) {
			requests++;
			return fakeStream(answer('已创建。'), request.signal);
		} }, [writeTools]);
		t.after(() => sessions.dispose());
		const result = await sessions.submit({ conversationId: `protect-${index}`, instruction, refs: [] },
			{ approve: async () => { approvals++; return true; } }).result;
		assert.equal(requests, 1, instruction);
		assert.equal(approvals, 0);
		assert.equal(result.status, 'done', instruction);
		assert.equal(result.messages.filter(m => m.role === 'tool').length, 0);
		await assert.rejects(readFile(join(cwd, '摘要.md')), { code: 'ENOENT' });
	}
});

void test('A3/A4 集成：写入后取消不重放已提交文件，用户忽略提问后不被催促', async t => {
	{
		const { app, cwd } = await fixture(t);
		let requests = 0;
		let approvals = 0;
		const sessions = sessionsFor(app, { stream(request) {
			requests++;
			assert.ok(requests <= 2);
			return fakeStream(answer(requests === 1 ? '' : '已创建。', requests === 1 ? [create] : []), request.signal);
		} }, [writeTools]);
		t.after(() => sessions.dispose());
		const run = sessions.submit({ conversationId: 'cancel-after-write', instruction: restricted, refs: [] }, {
			approve: async () => { approvals++; return true; },
			onEvent(event) { if (event.type === 'tool-end' && event.call.id === create.id) void sessions.cancel(run.taskId); },
		});
		const result = await run.result;
		assert.equal(result.status, 'cancelled');
		assert.equal(approvals, 1);
		assert.equal(result.messages.filter(m => m.role === 'tool' && m.toolName === 'Write' && !m.isError).length, 1);
		assert.equal(await readFile(join(cwd, '摘要.md'), 'utf8'), '甲');
	}
	{
		const { app, cwd } = await fixture(t);
		let requests = 0;
		let approvals = 0;
		const question = { id: 'ask', name: 'AskUserQuestion', input: { questions: [
			{ header: '正文', question: '摘要正文写什么？', options: [{ label: '甲', description: '虚构内容' }] }] } };
		const sessions = sessionsFor(app, { stream(request) {
			requests++;
			assert.ok(requests <= 2);
			return fakeStream(requests === 1 ? answer('', [question]) : answer('需要你确认正文内容后再写入。'), request.signal);
		} }, [writeTools, askUserQuestion]);
		t.after(() => sessions.dispose());
		const result = await sessions.submit({ conversationId: 'await-decision', instruction: restricted, refs: [] }, {
			approve: async () => { approvals++; return true; },
			askUser: { available: () => true, request: () => Promise.resolve<QuestionResponse>({ status: 'ignored' }) },
		}).result;
		assert.equal(requests, 2);
		assert.equal(approvals, 0);
		// 等待用户决定：缺口如实保留但不再催促，第三次请求不会出现。
		assert.equal(result.status, 'partial');
		assert.equal(result.messages.filter(m => m.role === 'tool' && m.toolName === 'Write').length, 0);
		await assert.rejects(readFile(join(cwd, '摘要.md')), { code: 'ENOENT' });
	}
});

void test('A4 集成：两篇笔记只核对遗漏的第二篇，进度与缺口共享一次补查', async t => {
	const { app, cwd } = await fixture(t);
	const a = { id: 'first', name: 'Write', input: { file_path: 'A.md', content: '甲' } };
	const b = { id: 'second', name: 'Write', input: { file_path: 'B.md', content: '乙' } };
	const replies = [answer('', [a]), answer('A.md 已写入，B.md 尚未写入。'), answer('', [b]), answer('均已写入。')];
	const requests: ModelRequest[] = [];
	const approved: string[] = [];
	const sessions = sessionsFor(app, { stream(request) {
		requests.push(request);
		assert.ok(requests.length <= 4);
		return fakeStream(replies.shift()!, request.signal);
	} }, [writeTools]);
	t.after(() => sessions.dispose());
	const result = await sessions.submit({ conversationId: 'two-notes', instruction: '创建 A.md 和 B.md。不要修改其他文件。', refs: [] },
		{ approve: async (preview) => { approved.push(preview.target); return true; } }).result;
	assert.equal(result.status, 'done', result.error);
	assert.equal(requests.length, 4);
	assert.deepEqual(approved, ['A.md', 'B.md']);
	assert.equal(await readFile(join(cwd, 'A.md'), 'utf8'), '甲');
	assert.equal(await readFile(join(cwd, 'B.md'), 'utf8'), '乙');
	const checks = requests.map(r => r.messages.map(promptText).join('').includes('Delivery check.'));
	assert.deepEqual(checks, [false, false, true, false]);
	assert.match(requests[2]!.messages.map(promptText).join(''), /1 explicitly requested file\(s\) still lack a write receipt/u);
});

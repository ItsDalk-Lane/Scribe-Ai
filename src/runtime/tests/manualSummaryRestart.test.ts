import assert from 'node:assert/strict';
import test from 'node:test';
import { promptText } from '../../orchestration/context/promptXml';
import type { ModelRequest } from '../../types';
import { fixture } from './agentFixture';
import { ask, restart, scripted } from './deliveryFixture';

const summaryText = (request: ModelRequest) => request.messages
	.map((message, index) => ({ index, text: promptText(message) }))
	.filter(({ text }) => text.includes('Earlier conversation summary (reference only)'));
const messageText = (request: ModelRequest) => request.messages.map(promptText).join('\n');
const noteHint = 'If this turn asks to verify an earlier note version';

void test('手动摘要固定在开场之后、保留历史之前：跨轮与重启只呈现一份，引用核验提示不随提问移动，版本变化才重建', async t => {
	const { app } = await fixture(t);
	const live = scripted(['第一轮完成。', '第二轮完成。', '第三轮完成。', '第四轮完成。']);
	const runtime = restart(app, { service: live.service });
	t.after(() => runtime.sessions.dispose());
	const id = await runtime.sessions.createConversation();
	const first = await ask(runtime.sessions, id, '第一问。');
	await ask(runtime.sessions, id, '第二问。');
	await runtime.store.saveManualCompaction(id, { throughTaskId: first.taskId, text: '摘要：第一轮决定保留青鸟。' });

	const third = scripted(['第三轮完成。', '第四轮完成。']);
	const after = restart(app, { service: third.service });
	t.after(() => after.sessions.dispose());
	await ask(after.sessions, id, '第三问。');
	const request3 = third.requests[0]!;
	const found3 = summaryText(request3);
	assert.equal(found3.length, 1, '手动摘要只有一份');
	assert.match(found3[0]!.text, /摘要：第一轮决定保留青鸟/u);
	const historyAt3 = request3.messages.findIndex((message) => message.content.startsWith('第二问。'));
	assert.ok(found3[0]!.index > 0 && found3[0]!.index < historyAt3, '摘要位于开场之后、保留历史之前');
	assert.match(promptText(request3.messages[found3[0]!.index]!), new RegExp(noteHint.slice(0, 24), 'u'), '引用核验提示固定在摘要旁');
	const userMessages3 = request3.messages.filter((message) => message.role === 'user' && message.taskPrompt);
	assert.ok(userMessages3.every((message) => !promptText(message).includes('Earlier conversation summary')), '摘要不挂在用户提问上');
	assert.ok(userMessages3.every((message) => !promptText(message).includes(noteHint)), '引用核验提示不随每轮提问移动');

	await ask(after.sessions, id, '第四问。');
	const request4 = third.requests[1]!;
	const found4 = summaryText(request4);
	assert.equal(found4.length, 1);
	assert.equal(found4[0]!.index, found3[0]!.index, '下一轮摘要位置不变');
	assert.equal(JSON.stringify(request4.messages[found4[0]!.index]), JSON.stringify(request3.messages[found3[0]!.index]), '摘要与提示逐字节一致');
	assert.ok(request4.messages.slice(0, request3.messages.length - 1).every((message, index) =>
		JSON.stringify(message) === JSON.stringify(request3.messages[index])), '保留历史继续作为稳定前缀');

	// 重启后同一摘要仍只有一份，位置不变。
	const fourth = scripted(['第五轮完成。', '第六轮完成。']);
	const reopened = restart(app, { service: fourth.service });
	t.after(() => reopened.sessions.dispose());
	await ask(reopened.sessions, id, '第五问。');
	const found5 = summaryText(fourth.requests[0]!);
	assert.equal(found5.length, 1);
	assert.equal(found5[0]!.index, found3[0]!.index);
	assert.equal(JSON.stringify(fourth.requests[0]!.messages[found5[0]!.index]), JSON.stringify(request3.messages[found3[0]!.index]));

	// 摘要版本变化才重建；旧摘要不再重复残留。
	const taskIds = (await reopened.store.load(id)).runs.map((run) => run.state.taskId);
	await reopened.store.saveManualCompaction(id, { throughTaskId: taskIds[1]!, text: '摘要：第二轮更新为白鹭。' });
	await ask(reopened.sessions, id, '第六问。');
	const request6 = fourth.requests[1]!;
	const found6 = summaryText(request6);
	assert.equal(found6.length, 1, '摘要版本变化后仍只有一份');
	assert.match(found6[0]!.text, /摘要：第二轮更新为白鹭/u);
	assert.doesNotMatch(messageText(request6), /摘要：第一轮决定保留青鸟/u);
});

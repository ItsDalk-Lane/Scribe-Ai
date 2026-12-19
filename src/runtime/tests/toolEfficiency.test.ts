import assert from 'node:assert/strict';
import test from 'node:test';
import { conversationHistory } from '../../orchestration/context/conversationHistory';
import { promptText } from '../../orchestration/context/promptXml';
import { taskToolNames } from '../../tools/toolDiscovery';
import type { Message, SavedRun } from '../../types';
import { nextToolAdvice } from '../toolEfficiency';

function sequence(name: string, length: number): Message[] {
	return Array.from({ length }, (_, i): Message[] => {
		const id = 'call-' + i;
		const input = { conversation_id: 'peer-' + i, archived: true };
		return [
			{ role: 'assistant', content: '', toolCalls: [{ id, name, input }] },
			{ role: 'tool', content: 'receipt-' + i, toolName: name, toolCallId: id, isError: false },
		];
	}).flat();
}

void test('重复决策识别不同目标，不会合并相反状态或越过插话和失败', () => {
	for (const [name, preferred] of Object.entries({ Write: 'BatchFiles', TaskCreate: 'BatchTasks',
		UpdateConversation: 'ArchiveConversations', Read: 'run_code', search_tools: 'search_tools' })) {
		const items = sequence(name, 3);
		assert.equal(nextToolAdvice(items)?.name, preferred);
		assert.equal(nextToolAdvice(items.slice(0, 4)), undefined);
		items[1]!.isError = true;
		assert.equal(nextToolAdvice(items), undefined);
		items[1] = { role: 'user', content: '换一个目标' };
		assert.equal(nextToolAdvice(items), undefined);
	}
	const mixed = sequence('UpdateConversation', 3);
	mixed[2]!.toolCalls![0]!.input = { archived: false };
	assert.equal(nextToolAdvice(mixed), undefined);
	assert.equal(nextToolAdvice(sequence('SendConversationMessage', 3)), undefined);
	assert.equal(nextToolAdvice(sequence('BrowserAct', 3)), undefined);
});

void test('常规工具优先控制和刚发现的能力，超过预算时不突破二十个', () => {
	const discovered = Array.from({ length: 30 }, (_, i) => 'tool' + i);
	const selected = taskToolNames(['search_tools', 'SubmitPlan', ...discovered], { text: '', discovered: new Set(discovered),
		browser: false, hasMcp: false, hasChildren: false, hasTasks: false, hasSkills: false, sideChat: false, generic: false, used: new Set() });
	assert.deepEqual([...selected], ['search_tools', 'SubmitPlan', ...discovered.slice(0, 18)]);
});

void test('历史回执只在已结束的成功段成组折叠，保留来源、失败、审批、原文及当前任务', () => {
	const changes = sequence('UpdateConversation', 12);
	const other = sequence('Read', 12);
	const messages: Message[] = [{ role: 'user', content: '归档' }, ...changes, ...other, { role: 'assistant', content: '已处理。' }];
	const run: SavedRun = { request: { conversationId: 'chat', instruction: '归档', refs: [] }, finalized: true,
		model: { providerId: 'test', model: 'test' },
		state: { taskId: 'turn', createdAt: 0, status: 'done', messages, pendingCalls: [], turn: 25 } };
	const snapshot = { id: 'chat', runs: [run] };
	const before = JSON.stringify(snapshot);
	const { history, historySources } = conversationHistory(snapshot);
	assert.match(promptText(history![1]!), /archived 12/);
	assert.deepEqual(historySources?.get(history![1]!)?.originals, changes);
	assert.equal(history!.filter(m => m.role === 'tool').length, 12);
	assert.deepEqual(history!.slice(2, -1), other);
	assert.equal(JSON.stringify(snapshot), before);
	assert.deepEqual(conversationHistory(snapshot, true).history, messages);
	run.finalized = false;
	assert.deepEqual(conversationHistory(snapshot).history, messages);
	run.finalized = true;
	for (const fields of [{ isError: true }, { approvalId: 'review' }, { skipped: true }, { toolCallId: 'mismatch' },
		{ execution: { truncated: true } }, { execution: { destructive: true } }]) {
		messages[2] = { ...changes[1]!, ...fields };
		assert.deepEqual(conversationHistory(snapshot).history, messages);
	}
});

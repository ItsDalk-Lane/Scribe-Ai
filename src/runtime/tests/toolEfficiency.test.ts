import assert from 'node:assert/strict';
import test from 'node:test';
import { conversationHistory } from '../../orchestration/context/conversationHistory';
import { foldCompletedReceipts } from '../../orchestration/context/receiptProjection';
import { createContextBuilder, inputBytes, taskMessage } from '../../orchestration/context/contextBuilder';
import { createRunContext } from '../../orchestration/runContext';
import { createTask } from '../../orchestration/taskManager';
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

/** 主聊天：回执原样回放，是否折叠等组装时按实际预算决定。 */
const mainChat = (snapshot: Parameters<typeof conversationHistory>[0]) => conversationHistory(snapshot, false, undefined, undefined, false, true);

void test('历史回执：主聊天原样回放、只登记可折叠的段，其余场景照旧折叠；摘要保留来源，失败、审批、原文及当前任务不折叠', () => {
	const changes = sequence('UpdateConversation', 12);
	const other = sequence('Read', 12);
	const messages: Message[] = [{ role: 'user', content: '归档' }, ...changes, ...other, { role: 'assistant', content: '已处理。' }];
	const run: SavedRun = { request: { conversationId: 'chat', instruction: '归档', refs: [] }, finalized: true,
		model: { providerId: 'test', model: 'test' },
		state: { taskId: 'turn', createdAt: 0, status: 'done', messages, pendingCalls: [], turn: 25 } };
	const snapshot = { id: 'chat', runs: [run] };
	const before = JSON.stringify(snapshot);
	// 不跨轮回放的隔离场景沿用原来的做法：任务结束就折成计数摘要，与主聊天的按需折叠互不影响。
	const eager = conversationHistory(snapshot);
	assert.match(promptText(eager.history![1]!), /counts only\): archived 12/u);
	assert.deepEqual(eager.historySources?.get(eager.history![1]!), { source: { taskId: 'turn', derivedIndex: 1 }, originals: changes });
	assert.equal(eager.history!.filter((m) => m.role === 'tool').length, 12);
	assert.equal(eager.receiptGroups, undefined);
	// 主聊天正常预算下不折叠：调用与回执、顺序与批次边界原样保留，只把这一段登记为可折叠。
	const { history, historySources, receiptGroups } = mainChat(snapshot);
	assert.deepEqual(history, messages);
	assert.deepEqual(historySources?.get(history[1]!), { source: { taskId: 'turn', messageIndex: 1 }, original: changes[0] });
	assert.equal(receiptGroups?.length, 1);
	const group = receiptGroups[0]!;
	assert.deepEqual(group.messages, changes);
	assert.deepEqual(group.originals, changes);
	assert.deepEqual(group.source, { taskId: 'turn', derivedIndex: 1 });
	assert.match(promptText(group.summary), /archived 12/u);
	// 真正需要压缩时才折叠：摘要顶替整段，其余消息保持原位，摘要可回溯到它覆盖的原始记录。
	const folded = foldCompletedReceipts(history, receiptGroups)!;
	assert.deepEqual(folded.history, [messages[0], group.summary, ...other, messages.at(-1)]);
	assert.deepEqual(folded.sources.get(group.summary), { source: group.source, originals: changes });
	assert.equal(foldCompletedReceipts(history, []), undefined);
	const later = foldCompletedReceipts([...other, ...changes], receiptGroups)!;
	assert.deepEqual(later.history, [...other, group.summary], '段在历史后部时同样原位顶替');
	// 段里某一条被改写、缩短成新对象或移出请求：从它所在的那一批起不再并入同一段，前后仍连续且完整的批次各折成一条摘要。
	// 第 5 条是第 3 批的助手消息：它被改写后，这一批的回执留在原位（不从孤立回执开始新段），后面 9 批照常折叠。
	const shortened = history.map((message, index) => index === 5 ? { ...message } : message);
	const split = foldCompletedReceipts(shortened, receiptGroups)!;
	assert.deepEqual(split.history.slice(0, 5), [messages[0], split.history[1], history[5], changes[5], split.history[4]],
		'被改写的那一条和它那一批的回执留在原位，其余各折成一条摘要');
	assert.deepEqual(split.history.slice(5), history.slice(25));
	assert.match(promptText(split.history[1]!), /archived 2\b/u);
	assert.equal(split.history[3], changes[5], '被改写的那一批的回执没有被折走');
	assert.match(promptText(split.history[4]!), /archived 9\b/u);
	assert.deepEqual(split.sources.get(split.history[1]!), { source: { taskId: 'turn', derivedIndex: 1 }, originals: changes.slice(0, 4) });
	assert.deepEqual(split.sources.get(split.history[4]!), { source: { taskId: 'turn', derivedIndex: 7 }, originals: changes.slice(6) });
	// 移走一条回执：它所属的那一批不完整，整批留在原位。
	const rest = foldCompletedReceipts(history.filter((message) => message !== changes[3]), receiptGroups)!;
	assert.equal(rest.history.length, history.length - 1 - 22 + 2);
	assert.match(promptText(rest.history[1]!), /archived 1\b/u);
	assert.equal(rest.history[2], changes[2], '不完整的那一批只剩下助手消息，留在原位');
	assert.match(promptText(rest.history[3]!), /archived 10\b/u);
	assert.equal(JSON.stringify(snapshot), before);
	assert.deepEqual(conversationHistory(snapshot, true).history, messages);
	assert.equal(conversationHistory(snapshot, true).receiptGroups, undefined, '侧聊保留全部资料，不登记可折叠的段');
	assert.deepEqual(folded.history, eager.history, '真正需要压缩时折出的摘要与位置，和隔离场景一致');
	assert.deepEqual(folded.sources.get(group.summary), eager.historySources?.get(eager.history![1]!));
	run.finalized = false;
	assert.deepEqual(mainChat(snapshot).history, messages);
	assert.equal(mainChat(snapshot).receiptGroups, undefined, '未结束的任务不折叠');
	assert.deepEqual(conversationHistory(snapshot).history, messages);
	run.finalized = true;
	for (const fields of [{ isError: true }, { approvalId: 'review' }, { skipped: true }, { toolCallId: 'mismatch' },
		{ execution: { truncated: true } }, { execution: { destructive: true } }]) {
		messages[2] = { ...changes[1]!, ...fields };
		assert.deepEqual(mainChat(snapshot).history, messages);
		assert.equal(mainChat(snapshot).receiptGroups, undefined);
		assert.deepEqual(conversationHistory(snapshot).history, messages);
	}
});

void test('回执折叠只在确实放不下时发生，并在这一次任务内保持：预算放宽后的后续请求不展开，没发出的折叠不留状态', async () => {
	const messages: Message[] = [{ role: 'user', content: '归档' }, ...sequence('UpdateConversation', 12), { role: 'assistant', content: '已处理。' }];
	const snapshot = { id: 'chat', runs: [{ request: { conversationId: 'chat', instruction: '归档', refs: [] }, finalized: true,
		model: { providerId: 'test', model: 'test' },
		state: { taskId: 'turn', createdAt: 0, status: 'done', messages, pendingCalls: [], turn: 25 } } satisfies SavedRun] };
	const { history, historySources, receiptGroups } = mainChat(snapshot);
	const builder = createContextBuilder({ all: () => [], find: () => undefined });
	const context = async (instruction: string) => {
		const request = { conversationId: 'chat', instruction, refs: [] };
		const ctx = await createRunContext(createTask(request), { cwd: process.cwd(), model: { providerId: 'test', model: 'test' },
			signal: new AbortController().signal, observer: {} }, '.test-settings', () => true, false, 'full-access');
		ctx.history = history;
		ctx.historySources = historySources;
		ctx.receiptGroups = receiptGroups;
		return { ctx, current: [taskMessage(request)] };
	};
	const { ctx, current } = await context('继续');
	// 放得下：原样发送。这次试组装没有发出，不改变任何状态。
	const roomy = await builder.build(ctx, current, 400_000);
	assert.doesNotMatch(promptText(roomy.messages[1]!), /counts only/u);
	assert.equal(roomy.messages.filter(({ role }) => role === 'tool').length, 12);
	// 放不下：折成计数摘要后发出。
	const tight = await builder.build(ctx, current, inputBytes(roomy) - 1_200);
	assert.match(promptText(tight.messages[1]!), /counts only/u);
	await tight.commitTools?.();
	// 同一次任务里预算放宽：保持折叠，之后的请求不会又展开。
	assert.match(promptText((await builder.build(ctx, current, 400_000)).messages[1]!), /counts only/u);
	// 换一次任务且放得下：恢复逐条回放。
	const next = await context('再继续');
	assert.doesNotMatch(promptText((await builder.build(next.ctx, next.current, 400_000)).messages[1]!), /counts only/u);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import type { ConversationEntry, Message, ToolCall } from '../../types';
import { parseConversationEntry, replayConversation } from '../../orchestration/storage/taskStore';
import { isPendingResumeResult, pairedMessages, pendingResume, unresolvedCalls } from '../toolResultPairing';

const call = (id: string, name = 'Read', input: Record<string, unknown> = {}): ToolCall => ({ id, name, input });
const assistant = (id: string, calls: ToolCall[]): Message => ({ role: 'assistant', id, content: '', toolCalls: calls });
const receipt = (callId: string, content: string, extra: Partial<Message> = {}): Message =>
	({ role: 'tool', toolCallId: callId, content, isError: false, ...extra });

void test('批次内配对：同号只认第一条结果，跨轮复用编号互不覆盖，名称不符不配对', () => {
	const first = call('dup');
	const second = call('dup');
	const other = call('other');
	const messages: Message[] = [
		assistant('a1', [first, other]),
		receipt('dup', '第一次结果'),
		receipt('dup', '后来的同号结果'),
		receipt('other', '另一项结果'),
		assistant('a2', [second]),
		receipt('dup', '第二轮结果'),
	];
	const paired = new Map(Array.from(pairedMessages(messages)).flatMap(({ call, message }) => call ? [[call, message] as const] : []));
	assert.equal(paired.get(first)?.content, '第一次结果');
	assert.equal(paired.get(other)?.content, '另一项结果');
	assert.equal(paired.get(second)?.content, '第二轮结果');
	assert.equal(paired.size, 3);

	// 冲突回执既不能作为成功证据，也不能产生第二条“未执行”结果。
	const mismatched: Message[] = [assistant('a1', [call('x', 'Read')]), receipt('x', '伪造', { toolName: 'Write' })];
	assert.ok(Array.from(pairedMessages(mismatched)).every(row => !row.call));
	assert.equal(Array.from(pairedMessages(mismatched)).at(-1)?.conflict?.name, 'Read');
	assert.deepEqual(unresolvedCalls(mismatched), []);
});

void test('截断后待办只按最后一批计算：早先轮次同号结果不算数', () => {
	const early = call('reuse');
	const later = call('reuse');
	const kept = call('kept');
	const messages: Message[] = [
		assistant('a1', [early]),
		receipt('reuse', '旧结果'),
		assistant('a2', [later, kept]),
		receipt('kept', '已完成'),
	];
	assert.deepEqual(unresolvedCalls(messages).map(({ id }) => id), ['reuse']);
	assert.deepEqual(unresolvedCalls([...messages, receipt('reuse', '新结果')]), []);
});

void test('退出占位保留三种旧文字，显式原因优先，冲突、伪造和未知原因不取得覆盖资格', () => {
	const skipped = receipt('c', pendingResume, { isError: true, skipped: true });
	const record = (message: object) => {
		const entry = parseConversationEntry(JSON.stringify({ type: 'messages', taskId: 't', messages: [message] }), 1);
		assert.equal(entry.type, 'messages');
		return entry.messages[0]!;
	};
	for (const content of [
		'Not executed before exit. Complete this step when resuming; file modifications still require fresh confirmation.',
		'退出前未执行。继续任务时需要重新请求确认。',
		'退出前未执行。继续任务时请补做此步骤，修改文件仍需重新请求确认。',
	]) assert.ok(isPendingResumeResult(record({ ...skipped, content })));
	const current = { ...skipped, content: '未実行', skipReason: 'not-executed-before-exit' as const };
	assert.ok(isPendingResumeResult(record(current)));
	assert.throws(() => record({ ...current, skipped: undefined }));
	for (const invalid of [
		receipt('c', pendingResume), record({ ...skipped, skipReason: 'unknown' }),
		{ ...skipped, content: '退出前未执行（伪造）' }, { ...skipped, isError: false },
		{ ...current, approvalReview: 'denied' as const }, { ...current, execution: { fileCommitted: true as const } },
	]) assert.equal(isPendingResumeResult(invalid), false);
});

function start(conversationId: string, id: string, instruction: string): Extract<ConversationEntry, { type: 'start' }> {
	return { type: 'start', task: { id, request: { conversationId, instruction, refs: [] }, status: 'pending', createdAt: 1, updatedAt: 1 },
		model: { providerId: 'test-provider', model: 'test-model' } };
}
const messages = (taskId: string, ...rows: Message[]): Extract<ConversationEntry, { type: 'messages' }> => ({ type: 'messages', taskId, messages: rows });
const approval = (taskId: string, callId: string): Extract<ConversationEntry, { type: 'approval' }> => ({
	type: 'approval', taskId, approval: { approvalId: 'ap-' + callId, callId, toolName: 'Write', phase: 'decision', at: 1, outcome: 'allow-once', fileCreate: true, target: 'a.md' },
});

void test('回放保留跨轮同号待办，名称冲突的回执不能重开调用', async () => {
	const read = call('reuse', 'Read');
	const write = call('reuse', 'Write');
	const snapshot = await replayConversation('chat', [
		start('chat', 'task', '核对并修改'),
		messages('task', assistant('assistant:task:1', [read]), receipt('reuse', '读取完成', { toolName: 'Read' })),
		messages('task', assistant('assistant:task:2', [write])),
	]);
	assert.deepEqual(snapshot.runs[0]?.state.pendingCalls.map(({ id, name }) => [id, name]), [['reuse', 'Write']]);

	const mismatch = await replayConversation('chat', [
		start('chat', 'task', '修改'),
		messages('task', assistant('assistant:task:1', [write]), receipt('reuse', '伪造', { toolName: 'Read' })),
	]);
	assert.deepEqual(mismatch.runs[0]?.state.pendingCalls, []);
});

void test('回放：新一批助手请求清除旧批次审批，同号新调用不继承旧确认', async () => {
	const snapshot = await replayConversation('chat', [
		start('chat', 'task', '创建笔记'),
		messages('task', assistant('assistant:task:1', [call('same', 'Write')])),
		approval('task', 'same'),
		messages('task', assistant('assistant:task:2', [call('same', 'Write')])),
	]);
	assert.equal(snapshot.runs[0]?.lastApproval, undefined);
	assert.deepEqual(snapshot.runs[0]?.state.pendingCalls.map(({ id }) => id), ['same']);
});

void test('改写只计算保留分支的待办，之前的同号回执和之后的审批、回执均不生效', async () => {
	const earlier = call('reuse', 'Read');
	const later = call('reuse', 'Write');
	const entries: ConversationEntry[] = [
		start('chat', 'task', '核对并修改'),
		messages('task', assistant('first', [earlier]), receipt('reuse', '已读取', { toolName: 'Read' })),
		messages('task', assistant('second', [later]), { role: 'user', content: '换个做法', id: 'steer:new' }),
		{ type: 'approval', taskId: 'task', approval: { approvalId: 'ap', callId: 'reuse', toolName: 'Write',
			phase: 'decision', at: 1, outcome: 'allow-once', fileCreate: true, target: 'a.md' } },
		messages('task', receipt('reuse', '未来写入', { toolName: 'Write' })),
	];
	assert.deepEqual((await replayConversation('chat', entries)).runs[0]?.state.pendingCalls, []);
	const { runs: [run] } = await replayConversation('chat', [...entries, { type: 'truncate-from', taskId: 'task', messageId: 'steer:new' }]);
	assert.equal(run?.state.status, 'interrupted');
	assert.deepEqual(run.state.pendingCalls, [later]);
	assert.equal(run.lastApproval, undefined);
	assert.ok(run.finalized);
});

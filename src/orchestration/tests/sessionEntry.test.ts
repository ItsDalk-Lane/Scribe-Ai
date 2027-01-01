import assert from 'node:assert/strict';
import test from 'node:test';
import type {
	ConversationSummary, ExecutionMode, Message, PermissionPolicy,
	TaskRequest, ToolCall, ToolDefinition, ToolResult,
} from '../../types';
import { knowledgeLookupToolName } from '../knowledge/chatRun';
import { createTask } from '../taskManager';
import {
	chatAcknowledgement,
	localKnowledgePermissions,
	runSessionEntry,
	type LocalPermissionOverride,
	type SessionEntryContext,
	type SessionEntryHost,
} from '../sessionEntry';

const stubTool = (name: string, isReadOnly = true): ToolDefinition => ({
	name, description: name, isReadOnly, effects: [],
	inputSchema: { type: 'object', properties: {} },
	prepare: () => ({ run: () => '' }),
});

const makeContext = (request: Partial<TaskRequest> = {}, overrides: Partial<SessionEntryContext> = {}): SessionEntryContext => ({
	task: createTask({ conversationId: 'conv-1', instruction: '普通问题', refs: [], ...request }),
	signal: new AbortController().signal,
	...overrides,
});

function makeHost(overrides: Partial<SessionEntryHost> = {}) {
	const events: string[] = [];
	const calls: { call: ToolCall; permissions?: LocalPermissionOverride }[] = [];
	const finished: string[] = [];
	let turns = 0;
	let newMessageChecks = 0;
	const host: SessionEntryHost = {
		resuming: false,
		messages: [],
		async runLocalCall(call, permissions) {
			events.push(`call:${call.name}`);
			calls.push({ call, permissions });
			return { callId: call.id, content: 'ok', isError: false };
		},
		async finishLocal(content) { events.push('finish'); finished.push(content); },
		async advanceTurn() { events.push('turn'); turns++; },
		async hasNewMessage() { events.push('new-message'); newMessageChecks++; return false; },
		...overrides,
	};
	return { host, events, calls, finished, turns: () => turns, newMessageChecks: () => newMessageChecks };
}

void test('仅识别本次聊天的确认词，带附件或专用目标的消息不得直接确认', () => {
	const base: TaskRequest = { conversationId: 'c1', instruction: '', refs: [] };
	const keep = '留存以下记录，只回复“已记”。';
	const cases: [TaskRequest, string | undefined][] = [
		[{ ...base, instruction: '留存以下独立工作记录，后续一起整理，只回复“已记”。\n第一条：第二期延后。' }, '已记'],
		[{ ...base, instruction: '请在本次聊天里保留这段会议内容，请仅回答「已记录」！\n正文' }, '已记录'],
		[{ ...base, instruction: '先记下这份信息到当前对话中；只回复『已收到』：' }, '已收到'],
		[{ ...base, instruction: '留存这些材料到本聊天里，之后再核对，仅回复"已收"' }, '已收'],
		[{ ...base, instruction: '只在对话内保存下面记录，稍后处理，只回答\'收到\'。' }, '收到'],
		[{ ...base, instruction: '把这份记录保存到交付.md，只回复“已记”。' }, undefined],
		[{ ...base, instruction: '留存以下记录，只回复“好的”。' }, undefined],
		[{ ...base, instruction: keep, refs: [{ path: 'note.md' }] }, undefined],
		[{ ...base, instruction: keep, selection: { path: 'a.md', title: 'a', text: 'x', lines: [1, 1] } }, undefined],
		[{ ...base, instruction: keep, target: { kind: 'agent', id: 'a', label: 'a' } }, undefined],
		[{ ...base, instruction: keep, intent: 'plan' }, undefined],
		[{ ...base, instruction: keep, goalRound: true }, undefined],
		[{ ...base, instruction: keep, approvedPlanTaskId: 't0' }, undefined],
		[{ ...base, instruction: keep, conversationSource: { conversationId: 'other', title: 'other' } }, undefined],
		[{ ...base, instruction: keep, subagentNotice: { id: 'n', agentId: 'a', kind: 'result' } }, undefined],
		[{ ...base, instruction: keep, skillMentions: [{ id: 's1', name: 'skill', start: 0, end: 5 }] }, undefined],
		[{ ...base, instruction: keep, workspace: { mode: 'directory', path: '/tmp/w' } }, undefined],
	];
	for (const [request, expected] of cases) assert.equal(chatAcknowledgement(request), expected, request.instruction);
});

void test('显式检索保留原有授权限制与实时执行模式，不向模型授予额外权限', () => {
	let mode: ExecutionMode = 'ask';
	const base: PermissionPolicy = {
		get executionMode() { return mode; },
		canRead: (path) => path === '/vault/a.md',
		canWrite: () => false,
		canRetrieveKnowledge: (path) => path === '/vault/a.md',
		readLines: (path) => path === '/vault/a.md' ? [1, 5] : undefined,
		canCallTool: (tool) => tool.name === 'Read',
		canSendOutbound: () => false,
	};
	const local = localKnowledgePermissions(base);
	assert.notEqual(local, base);
	assert.equal(local.canCallTool(stubTool(knowledgeLookupToolName)), true);
	assert.equal(local.canCallTool(stubTool('Read')), true);
	assert.equal(local.canCallTool(stubTool('Bash', false)), false);
	assert.equal(local.canCallTool(stubTool('DeleteConversation', false)), false);
	assert.equal(base.canCallTool(stubTool(knowledgeLookupToolName)), false, '基础策略与模型侧仍无此权限');
	assert.equal(local.canSendOutbound(), false);
	assert.equal(local.canRead('/vault/a.md'), true);
	assert.equal(local.canWrite('/vault/a.md'), false);
	assert.equal(local.canRetrieveKnowledge?.('/vault/a.md'), true);
	assert.deepEqual(local.readLines?.('/vault/a.md'), [1, 5]);
	assert.equal(local.executionMode, 'ask');
	mode = 'full-access';
	assert.equal(local.executionMode, 'full-access');
});

void test('简短确认覆盖插话、邮箱、协作阻塞、恢复与取消保护', async () => {
	const instruction = '留存以下独立工作记录，后续一起整理，只回复“已记”。\n第一条：延后一周。';
	const ok = makeHost();
	assert.equal(await runSessionEntry(makeContext({ instruction }), ok.host), 'done');
	assert.deepEqual(ok.finished, ['已记']);
	assert.equal(ok.calls.length, 0);
	assert.equal(ok.turns(), 0);
	assert.equal(ok.newMessageChecks(), 1);

	const resumed = makeHost({ resuming: true });
	assert.equal(await runSessionEntry(makeContext({ instruction }), resumed.host), 'continue');
	assert.equal(resumed.finished.length, 0);
	assert.equal(resumed.newMessageChecks(), 0);

	const steered = makeHost({ hasNewMessage: async () => true });
	assert.equal(await runSessionEntry(makeContext({ instruction }), steered.host), 'continue');
	assert.equal(steered.finished.length, 0);

	for (const extra of [
		{ inbox: () => [{ id: 'm1', from: 'user', to: 'root', kind: 'message' as const, text: '补充一下' }] },
		{ collaboration: { pending: () => ({ blocking: true, questions: false, actionable: false }), waitForProgress: async () => {} } },
		{ subagentId: 'child-1' },
		{ delegatedRun: true },
		{ submission: { textOnly: true, staged: () => false, save: async () => {} } },
	] as Partial<SessionEntryContext>[]) {
		const skipped = makeHost();
		assert.equal(await runSessionEntry(makeContext({ instruction }, extra), skipped.host), 'continue');
		assert.equal(skipped.finished.length, 0);
		assert.equal(skipped.newMessageChecks(), 0);
	}

	const controller = new AbortController();
	const aborted = makeHost({ hasNewMessage: async () => { controller.abort(new Error('cancelled')); return false; } });
	await assert.rejects(() => runSessionEntry(makeContext({ instruction }, { signal: controller.signal }), aborted.host), /cancelled/);
	assert.equal(aborted.finished.length, 0);
});

void test('原样前台命令覆盖退出码、缺省兜底、恢复与取消保护', async () => {
	const commandCall: ToolCall = { id: 'goal-command:t1', name: 'Bash', input: { command: 'test 0 = 0' } };
	for (const [result, expected] of [
		[{ callId: commandCall.id, content: 'ok', isError: false, execution: { exitCode: 0 } }, '前台命令已结束，退出码为 0。'],
		[{ callId: commandCall.id, content: 'fail', isError: true, execution: { exitCode: 2 } }, '前台命令已结束，退出码为 2。'],
		[undefined, '没有取得前台命令的退出码。实际结果见工具回执。'],
		[{ callId: commandCall.id, content: 'User denied', isError: true }, '没有取得前台命令的退出码。实际结果见工具回执。'],
		[{ callId: commandCall.id, content: 'bad', isError: true, execution: { exitCode: Number.NaN } }, '没有取得前台命令的退出码。实际结果见工具回执。'],
	] as [ToolResult | undefined, string][]) {
		const run = makeHost({
			runLocalCall: async (call, permissions) => {
				assert.equal(call, commandCall);
				assert.equal(permissions, undefined);
				return result;
			},
		});
		assert.equal(await runSessionEntry(makeContext({}, { goalCommand: commandCall }), run.host), 'done');
		assert.deepEqual(run.finished, [expected]);
	}

	const resumed = makeHost({ resuming: true });
	assert.equal(await runSessionEntry(makeContext({}, { goalCommand: commandCall }), resumed.host), 'reply-only');
	assert.equal(resumed.calls.length, 0);

	const controller = new AbortController();
	const aborted = makeHost({
		runLocalCall: async (call) => {
			controller.abort(new Error('stopped'));
			return { callId: call.id, content: 'ok', isError: false, execution: { exitCode: 0 } };
		},
	});
	await assert.rejects(() => runSessionEntry(makeContext({}, { signal: controller.signal, goalCommand: commandCall }), aborted.host), /stopped/);
	assert.equal(aborted.finished.length, 0);
});

void test('测试对话清理覆盖计数、部分失败、轮次推进、恢复与取消保护', async () => {
	const targets: ConversationSummary[] = [{ id: 'c-a', title: '[测试] 甲', updatedAt: 1 }, { id: 'c-b', title: '【测试】乙', updatedAt: 1 }];

	const empty = makeHost();
	assert.equal(await runSessionEntry(makeContext({}, { testCleanup: async () => ({ targets: [], unmarked: 2 }) }), empty.host), 'done');
	assert.equal(empty.turns(), 0);
	assert.equal(empty.calls.length, 0);
	assert.deepEqual(empty.finished, [
		'找到 0 个明确标记的测试对话，已删除 0 个。 另有 2 个未标记对话。若其中有测试对话，可以先在标题加「[测试]」再清理。',
	]);

	const full = makeHost();
	const fullCtx = makeContext({}, { testCleanup: async () => ({ targets, unmarked: 0 }) });
	assert.equal(await runSessionEntry(fullCtx, full.host), 'done');
	assert.deepEqual(full.events, ['turn', 'call:DeleteConversation', 'finish']);
	assert.equal(full.calls[0]?.permissions, undefined);
	assert.deepEqual(full.calls[0]?.call, {
		id: `test-cleanup:${fullCtx.task.id}`, name: 'DeleteConversation', input: { conversation_ids: ['c-a', 'c-b'] },
	});
	assert.deepEqual(full.finished, ['找到 2 个明确标记的测试对话，已删除 2 个。']);

	const partial = makeHost({
		runLocalCall: async (call) => ({
			callId: call.id, isError: true,
			content: JSON.stringify({ referenceOnly: true, deletedIds: ['c-a'], failure: 'disk busy' }),
		}),
	});
	assert.equal(await runSessionEntry(makeContext({}, { testCleanup: async () => ({ targets, unmarked: 1 }) }), partial.host), 'done');
	assert.deepEqual(partial.finished, [
		'找到 2 个明确标记的测试对话，已删除 1 个。 遇到拒绝或执行失败，已停止，剩余候选未处理。具体结果见操作记录。 另有 1 个未标记对话。若其中有测试对话，可以先在标题加「[测试]」再清理。',
	]);

	for (const result of [
		undefined,
		{ callId: 'x', isError: true, content: 'User declined deletion' },
		{ callId: 'x', isError: true, content: '{not-json' },
		{ callId: 'x', isError: true, content: '{"deletedIds":"abc"}' },
	] as (ToolResult | undefined)[]) {
		const failed = makeHost({ runLocalCall: async () => result });
		assert.equal(await runSessionEntry(makeContext({}, { testCleanup: async () => ({ targets, unmarked: 0 }) }), failed.host), 'done');
		assert.deepEqual(failed.finished, [
			'找到 2 个明确标记的测试对话，已删除 0 个。 遇到拒绝或执行失败，已停止，剩余候选未处理。具体结果见操作记录。',
		]);
	}

	let listed = false;
	const resumed = makeHost({ resuming: true });
	assert.equal(await runSessionEntry(makeContext({}, {
		testCleanup: async () => { listed = true; return { targets, unmarked: 0 }; },
	}), resumed.host), 'continue');
	assert.equal(listed, false);
	assert.equal(resumed.turns(), 0);

	const listAbort = new AbortController();
	const abortedOnList = makeHost();
	await assert.rejects(() => runSessionEntry(makeContext({}, {
		signal: listAbort.signal,
		testCleanup: async () => { listAbort.abort(new Error('stopped-list')); return { targets, unmarked: 0 }; },
	}), abortedOnList.host), /stopped-list/);
	assert.equal(abortedOnList.turns(), 0);
	assert.equal(abortedOnList.calls.length, 0);

	const deleteAbort = new AbortController();
	const abortedOnDelete = makeHost({
		runLocalCall: async (call) => {
			deleteAbort.abort(new Error('stopped-delete'));
			return { callId: call.id, isError: false, content: '{}' };
		},
	});
	await assert.rejects(() => runSessionEntry(makeContext({}, {
		signal: deleteAbort.signal, testCleanup: async () => ({ targets, unmarked: 0 }),
	}), abortedOnDelete.host), /stopped-delete/);
	assert.equal(abortedOnDelete.finished.length, 0);
});

void test('显式查询优先于留存确认，恢复与中止不重复检索', async () => {
	const instruction = '留存记录，只回复“已记”。';
	const knowledgeCall: ToolCall = { id: 'knowledge-command:t1', name: knowledgeLookupToolName, input: { query: instruction } };
	const fakeKnowledge = {} as NonNullable<SessionEntryContext['knowledge']>;

	const fresh = makeHost();
	assert.equal(await runSessionEntry(makeContext({ instruction }, { knowledge: fakeKnowledge, knowledgeCommand: knowledgeCall }), fresh.host), 'continue');
	assert.equal(fresh.calls.length, 1);
	assert.equal(fresh.calls[0]?.call, knowledgeCall);
	assert.equal(fresh.calls[0]?.permissions, localKnowledgePermissions);
	assert.equal(fresh.finished.length, 0);

	const noRuntime = makeHost();
	assert.equal(await runSessionEntry(makeContext({ instruction }, { knowledgeCommand: knowledgeCall }), noRuntime.host), 'continue');
	assert.equal(noRuntime.calls.length, 1);
	assert.equal(noRuntime.calls[0]?.permissions, undefined);

	for (const messages of [
		[{ role: 'tool', content: '{}', toolCallId: knowledgeCall.id, toolName: knowledgeLookupToolName }],
		[{ role: 'assistant', content: '', toolCalls: [knowledgeCall] }],
	] as Message[][]) {
		const alreadyDone = makeHost({ resuming: true, messages });
		assert.equal(await runSessionEntry(makeContext({ instruction }, { knowledge: fakeKnowledge, knowledgeCommand: knowledgeCall }), alreadyDone.host), 'continue');
		assert.equal(alreadyDone.calls.length, 0);
	}

	const pendingOnResume = makeHost({ resuming: true, messages: [{ role: 'user', content: instruction }] });
	assert.equal(await runSessionEntry(makeContext({ instruction }, { knowledge: fakeKnowledge, knowledgeCommand: knowledgeCall }), pendingOnResume.host), 'continue');
	assert.equal(pendingOnResume.calls.length, 1);
	assert.equal(pendingOnResume.calls[0]?.permissions, localKnowledgePermissions);

	const controller = new AbortController();
	const aborted = makeHost({
		runLocalCall: async (call) => {
			controller.abort(new Error('paused'));
			return { callId: call.id, content: '{}', isError: false };
		},
	});
	await assert.rejects(() => runSessionEntry(makeContext({ instruction }, {
		signal: controller.signal, knowledge: fakeKnowledge, knowledgeCommand: knowledgeCall,
	}), aborted.host), /paused/);

	const plain = makeHost();
	assert.equal(await runSessionEntry(makeContext({ instruction: '你好' }), plain.host), 'continue');
	assert.equal(plain.events.length, 0);
});

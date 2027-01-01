import assert from 'node:assert/strict';
import test from 'node:test';
import { createRunContext } from '../../orchestration/runContext';
import { createTask } from '../../orchestration/taskManager';
import type { Message, ModelCoordinator, RunContext, SubagentNote, TaskRequest, ToolCall } from '../../types';
import { tableOnlyReply } from '../explicitReply';
import { directToolReply, finalizeTurnReply, planTurnReply } from '../replyDelivery';
import { createRunState } from '../runState';
import { emptyModelResponse, fixture } from './agentFixture';

type TurnResponse = Awaited<ReturnType<ModelCoordinator['nextTurn']>>;

const calcPrompt = '请分析「inputs」目录的全部数据文件。统计各组条数，返回 {"groups":{名称:数量},"ids":[标识,...]}。只读。仅回复 JSON 对象。';
const calcInput = { source: { path: 'inputs' }, deliver: true, code: 'return {};' };
const calcCall: ToolCall = { id: 'calc-1', name: 'run_code', input: calcInput };
const calcResult = { groups: { a: 2 }, ids: ['a', 'b'] };

function calcReceipt(overrides: Record<string, unknown> = {}, messageOverrides: Partial<Message> = {}): Message {
	const base = {
		result: calcResult,
		citations: [],
		parsed: { allListedRead: true, files: 2, rows: 2, rejected: 0 },
		calculation: { passes: 2, orderStable: true },
	};
	return {
		role: 'tool',
		toolCallId: calcCall.id,
		toolName: calcCall.name,
		isError: false,
		execution: { readOnly: true },
		content: JSON.stringify({ ...base, ...overrides }),
		...messageOverrides,
	};
}

async function makeContext(t: test.TestContext, request: Partial<TaskRequest> = {}, overrides: Partial<RunContext> = {}) {
	const { app, cwd } = await fixture(t);
	const task = createTask({ conversationId: 'reply-delivery', instruction: '按资料核对，只交付表格。', refs: [], ...request });
	const base = await createRunContext(task, {
		cwd,
		model: { providerId: 'fake', model: 'fake' },
		signal: new AbortController().signal,
		observer: {},
	}, app.vault.configDir);
	return { ...base, ...overrides };
}

void test('纯表格请求暂缓显示，收到插话或待处理问题时仍按常规流程回复', async (t) => {
	const ctx = await makeContext(t);
	assert.deepEqual(planTurnReply(ctx, []), { deferTextStream: true });
	assert.deepEqual(planTurnReply(await makeContext(t, { instruction: '整理一下这份材料。' }), []), { deferTextStream: false });

	const childResult: SubagentNote = { id: 'n1', from: 'child-1', to: 'root', kind: 'result', text: '323' };
	const childQuestion: SubagentNote = { id: 'n2', from: 'child-1', to: 'root', kind: 'question', text: '确认范围？' };
	const userNote: SubagentNote = { id: 'n3', from: 'user', to: 'root', kind: 'message', text: '顺便解释一下' };
	assert.deepEqual(planTurnReply(ctx, [], [childResult]), { deferTextStream: true });
	assert.deepEqual(planTurnReply(ctx, [], [childResult, childQuestion]), { deferTextStream: false });
	assert.deepEqual(planTurnReply(ctx, [], [userNote]), { deferTextStream: false });

	const steer: Message = { role: 'user', id: 'steer:1', content: '改为文字说明' };
	assert.deepEqual(planTurnReply(ctx, [], undefined, [steer]), { deferTextStream: false });
	assert.deepEqual(planTurnReply(ctx, [steer]), { deferTextStream: false });

	assert.deepEqual(planTurnReply(await makeContext(t, { conversationKind: 'dialog' }), []), { deferTextStream: true });
	assert.deepEqual(planTurnReply(await makeContext(t, {}, { sideChat: true }), []), { deferTextStream: true });

	for (const blocked of [
		await makeContext(t, { intent: 'plan' }),
		await makeContext(t, { goalRound: true }),
		await makeContext(t, { approvedPlanTaskId: 'plan-1' }),
		await makeContext(t, { target: { kind: 'mcp', id: 'srv', label: 'srv' } }),
		await makeContext(t, { subagentNotice: { id: 'sn1', agentId: 'child-1', kind: 'result' } }),
		await makeContext(t, {}, { subagentId: 'sub-1' }),
		await makeContext(t, {}, { delegatedRun: true }),
		await makeContext(t, {}, { goalCommand: { id: 'cmd', name: 'Bash', input: {} } }),
		await makeContext(t, {}, { submission: { textOnly: true, staged: () => false, save: async () => {} } }),
	]) {
		assert.deepEqual(planTurnReply(blocked, []), { deferTextStream: false });
	}
});

void test('完整答复按证据更正引文，工具调用与未改写的答复保留签名', () => {
	const table = '| 来源 | 决定 |\n| --- | --- |\n| [[纪要/A.md\\|甲]] | “保留纸质副本。”（第 7 行） |';
	const searchReceipt: Message = {
		role: 'tool',
		toolName: 'ObsidianSearch',
		isError: false,
		content: JSON.stringify({
			notes: [{ path: '纪要/A.md', fields: [{ kind: 'section', matches: [{ firstLine: 7, lastLine: 8, bodyFirstLine: 8, quote: '## 决定\n保留纸质副本。' }] }] }],
		}),
	};

	const stripped = finalizeTurnReply('只交付表格。', emptyModelResponse('前言\n\n' + table + '\n\n额外说明'), [searchReceipt], {
		deferTextStream: true, held: false, continuing: false,
	});
	assert.equal(stripped.content, table.replace('第 7 行', '第 8 行'));
	assert.equal(stripped.keepRaw, false);

	const exactTable = '| 项目 | 值 |\n| --- | --- |\n| 甲 | 1 |';
	assert.deepEqual(finalizeTurnReply('只交付表格。', emptyModelResponse(exactTable), [], {
		deferTextStream: true, held: false, continuing: false,
	}), { content: exactTable, keepRaw: true });

	assert.deepEqual(finalizeTurnReply('只交付表格。', emptyModelResponse('暂无表格数据。'), [], {
		deferTextStream: true, held: false, continuing: false,
	}), { content: '暂无表格数据。', keepRaw: true });

	const readProof: Message = {
		role: 'tool',
		toolName: 'Read',
		isError: false,
		fileRead: { path: '/fixture/授权.md', fingerprint: 'v1', start: 0, end: 3, lineCount: 3 },
		content: '授权.md（第 1–3 行）\n1\t签批\n2\t批准上限：420 件\n3\t复核：通过',
	};
	const amountTable = '| 来源 | 上限 |\n| --- | --- |\n| 授权.md 第 3 行 | 420 件 |';
	const combined = finalizeTurnReply('只交付表格，标明精确行号。', emptyModelResponse('前言\n\n' + amountTable), [readProof], {
		deferTextStream: true, held: false, continuing: false,
	});
	assert.equal(combined.content, amountTable.replace('第 3 行', '第 2 行'));
	assert.equal(combined.keepRaw, false);

	const draft = '- 上限：**420 件**（`授权.md` 第 3 行）';
	const fixed = finalizeTurnReply('标明精确行号', emptyModelResponse(draft), [readProof], {
		deferTextStream: false, held: false, continuing: false,
	});
	assert.equal(fixed.content, draft.replace('第 3 行', '第 2 行'));
	assert.equal(fixed.keepRaw, false);

	for (const [instruction, history] of [
		['按旧版标明行号', [readProof]],
		['标明精确行号', [readProof, { ...readProof, fileRead: { ...readProof.fileRead!, fingerprint: 'v2' } }]],
		['标明精确行号', [{ ...readProof, content: readProof.content.replace('签批', '签批 420 件') }]],
	] as const) {
		assert.deepEqual(finalizeTurnReply(instruction, emptyModelResponse(draft), history, {
			deferTextStream: false, held: false, continuing: false,
		}), { content: draft, keepRaw: true });
	}

	// 工具调用轮次不改写正文，保留原始模型记录和签名。
	const withCalls = emptyModelResponse('前言\n\n' + amountTable, [{ id: 't1', name: 'Read', input: { file_path: '授权.md' } }]);
	assert.deepEqual(finalizeTurnReply('只交付表格，标明精确行号。', withCalls, [readProof], {
		deferTextStream: true, held: false, continuing: false,
	}), { content: withCalls.content, keepRaw: true });

	// 协作暂挂、截断和续写片段各自按原规则处理。
	assert.deepEqual(finalizeTurnReply('只交付表格。', emptyModelResponse(exactTable), [], {
		deferTextStream: true, held: true, continuing: false,
	}), { content: '', keepRaw: false });
	assert.deepEqual(finalizeTurnReply('只交付表格。', emptyModelResponse('前言\n\n' + exactTable, [], 'limit'), [], {
		deferTextStream: true, held: false, continuing: false,
	}), { content: '前言\n\n' + exactTable, keepRaw: false });
	assert.deepEqual(finalizeTurnReply('只交付表格。', emptyModelResponse('重复行\n剩余行'), [], {
		deferTextStream: true, segment: '剩余行', held: false, continuing: true,
	}), { content: '剩余行', keepRaw: false });
	assert.deepEqual(finalizeTurnReply('只交付表格。', emptyModelResponse('剩余行'), [], {
		deferTextStream: true, segment: '剩余行', held: false, continuing: true,
	}), { content: '剩余行', keepRaw: true });
});

void test('首轮计算只有证据完整且无交付缺口时才能直接交付', async (t) => {
	const ctx = await makeContext(t, { instruction: calcPrompt });
	const response: TurnResponse = { ...emptyModelResponse('', [calcCall]), calculationDelivery: true };
	const makeState = (messages: Message[], overrides: Partial<ReturnType<typeof createRunState>> = {}) => ({
		...createRunState(ctx),
		turn: 1,
		messages,
		pendingCalls: [],
		...overrides,
	});
	const paired = (receipt: Message): Message[] => [
		{ role: 'user', content: calcPrompt },
		{ role: 'assistant', content: '', toolCalls: [calcCall] },
		receipt,
	];

	assert.equal(directToolReply(ctx, makeState(paired(calcReceipt())), response, {
		calls: [calcCall], content: '   ', ordinaryTask: true, resuming: false,
	}), JSON.stringify(calcResult));

	// 证据不足时交回模型：缺字段、换序不一致、拒收行、非直交。
	for (const bad of [
		calcReceipt({ result: { groups: { a: 2 } } }),
		calcReceipt({ calculation: { passes: 2, orderStable: false } }),
		calcReceipt({ calculation: { passes: 1, orderStable: true } }),
		calcReceipt({ parsed: { allListedRead: true, files: 2, rows: 2, rejected: 1 } }),
		calcReceipt({}, { isError: true }),
	]) {
		assert.equal(directToolReply(ctx, makeState(paired(bad)), response, {
			calls: [calcCall], content: '', ordinaryTask: true, resuming: false,
		}), undefined);
	}
	assert.equal(directToolReply(ctx, makeState(paired(calcReceipt())), response, {
		calls: [{ ...calcCall, input: { ...calcInput, deliver: false } }], content: '', ordinaryTask: true, resuming: false,
	}), undefined);

	// 轮次与前置条件不满足时均不直交。
	const okState = makeState(paired(calcReceipt()));
	assert.equal(directToolReply(ctx, okState, emptyModelResponse('', [calcCall]), {
		calls: [calcCall], content: '', ordinaryTask: true, resuming: false,
	}), undefined);
	assert.equal(directToolReply(ctx, okState, response, {
		calls: [calcCall], content: '', ordinaryTask: false, resuming: false,
	}), undefined);
	assert.equal(directToolReply(ctx, okState, response, {
		calls: [calcCall], content: '', ordinaryTask: true, resuming: true,
	}), undefined);
	assert.equal(directToolReply(ctx, makeState(paired(calcReceipt()), { turn: 2 }), response, {
		calls: [calcCall], content: '', ordinaryTask: true, resuming: false,
	}), undefined);
	assert.equal(directToolReply(ctx, okState, response, {
		calls: [calcCall], content: '仍有疑问。', ordinaryTask: true, resuming: false,
	}), undefined);
	assert.equal(directToolReply(ctx, okState, response, {
		calls: [calcCall, { ...calcCall, id: 'calc-2' }], content: '', ordinaryTask: true, resuming: false,
	}), undefined);
	assert.equal(directToolReply(ctx, makeState(paired(calcReceipt()), { pendingCalls: [calcCall] }), response, {
		calls: [calcCall], content: '', ordinaryTask: true, resuming: false,
	}), undefined);
	assert.equal(directToolReply(ctx, okState, response, {
		calls: [calcCall], content: '', ordinaryTask: true, resuming: false,
		inbox: [{ id: 'i1', from: 'child', to: 'root', kind: 'result', text: 'ok' }],
	}), undefined);
	assert.equal(directToolReply(ctx, okState, response, {
		calls: [calcCall], content: '', ordinaryTask: true, resuming: false,
		steering: [{ role: 'user', id: 'steer:1', content: '补充' }],
	}), undefined);
	assert.equal(directToolReply({
		...ctx,
		collaboration: { pending: () => ({ blocking: true, questions: false, actionable: false }), waitForProgress: async () => {} },
	}, okState, response, {
		calls: [calcCall], content: '', ordinaryTask: true, resuming: false,
	}), undefined);
	assert.equal(directToolReply({
		...ctx,
		subagents: { hasChildren: () => true } as NonNullable<RunContext['subagents']>,
	}, okState, response, {
		calls: [calcCall], content: '', ordinaryTask: true, resuming: false,
	}), undefined);

	// 绝不跳过 deliveryGap：明确写入要求缺回执，或搜索存在未覆盖分页时必须阻止直接交付。
	const writeInstruction = '请分析「inputs」目录的全部数据文件，并把结果保存到 汇总.md。返回 {"groups":{名称:数量},"ids":[标识,...]}。只读。仅回复 JSON 对象。';
	const writeCtx = await makeContext(t, { instruction: writeInstruction });
	assert.equal(directToolReply(writeCtx, makeState([
		{ role: 'user', content: writeInstruction },
		{ role: 'assistant', content: '', toolCalls: [calcCall] },
		calcReceipt(),
	]), response, {
		calls: [calcCall], content: '', ordinaryTask: true, resuming: false,
	}), undefined);

	const incompleteSearchCall: ToolCall = { id: 'glob-1', name: 'Glob', input: { pattern: '*.md', limit: 1 } };
	assert.equal(directToolReply(ctx, makeState([
		{ role: 'user', content: calcPrompt },
		{ role: 'assistant', content: '', toolCalls: [incompleteSearchCall] },
		{ role: 'tool', toolCallId: incompleteSearchCall.id, toolName: 'Glob', isError: false, content: 'a.md',
			execution: { readOnly: true, searchPage: { complete: false, nextOffset: 1 } } },
		{ role: 'assistant', content: '', toolCalls: [calcCall] },
		calcReceipt(),
	]), response, {
		calls: [calcCall], content: '', ordinaryTask: true, resuming: false,
	}), undefined);
});

void test('只读的消息列表可用于整理表格', () => {
	const readonlyMessages: readonly Message[] = [];
	const table = '| A | B |\n| --- | --- |\n| 1 | 2 |';
	assert.equal(tableOnlyReply('说明\n\n' + table, readonlyMessages), table);
});

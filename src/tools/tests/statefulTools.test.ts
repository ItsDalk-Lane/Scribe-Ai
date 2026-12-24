import assert from 'node:assert/strict';
import test from 'node:test';
import { parseNumberedGoalReport } from '../../interaction/chatGoal';
import type { AutomationRule } from '../../orchestration/automation/rules';
import { createTask } from '../../orchestration/taskManager';
import { createReadDelivery } from '../../runtime/readDelivery';
import type { ConversationAudit, Message, SubagentToolAccess, ToolContext } from '../../types';
import { askUserQuestion, parseUserQuestions } from '../askUserQuestion';
import { automationDraftTool } from '../automationDraftTool';
import { chatTaskTools } from '../chatTaskTools';
import { conversationTools } from '../conversationTools';
import { goalTools } from '../goalTool';
import { memoryTools } from '../memoryTools';
import { planTools } from '../planTools';
import { nextResponseSchema, structuredOutputTool } from '../structuredOutputTool';
import { subagentRequestTool, subagentTools } from '../subagentTools';
import { classifyTool, parallelAllowed } from '../toolBehavior';
import { createToolExecutor } from '../executor';
import { createToolRegistry } from '../toolRegistry';
import { assertEnglishTool } from './toolLanguage';

function context(overrides: Partial<ToolContext> = {}): ToolContext {
	return {
		app: {} as ToolContext['app'], cwd: '/vault', signal: new AbortController().signal,
		task: createTask({ conversationId: 'current', instruction: '核对', refs: [] }),
		permissions: { canRead: () => true, canWrite: () => false, canCallTool: () => true, canSendOutbound: () => true },
		readFiles: new Map(), readDelivery: createReadDelivery(), ...overrides,
	};
}

const registry = createToolRegistry([chatTaskTools, memoryTools, conversationTools, planTools, goalTools, subagentTools,
	askUserQuestion, structuredOutputTool, automationDraftTool(async () => assert.fail(), async () => [])]);

void test('状态型工具的英文声明不暴露兼容字段，只有原有只读查询可以并发', () => {
	const tools = registry.all();
	for (const tool of tools) {
		assertEnglishTool(tool);
		for (const key of ['modelInputSchema', 'outputSchema', 'beforeValidate', 'resultError', 'adaptLegacyInput']) {
			assert.ok(!(key in tool), tool.name);
		}
	}
	assert.deepEqual(tools.filter(parallelAllowed).map(t => t.name).sort(),
		['ListConversations', 'ReadConversation', 'SearchChatHistory', 'SearchLocal', 'SearchMemory', 'TaskList']);
	assert.deepEqual(tools.filter(t => t.destructive).map(t => t.name), ['DeleteConversation']);
	for (const [name, keys] of [['DeleteConversation', ['conversation_ids']], ['SubmitPlan', ['title', 'body', 'criteria', 'decisions']]] as const) {
		const schema = registry.find(name)!.inputSchema;
		assert.deepEqual(Object.keys(schema.properties as object), keys);
		assert.ok(!('oneOf' in schema));
	}
});

void test('单条和批量删除保留各自的入参、审批及部分失败回执，混合格式不能执行', async () => {
	const tool = registry.find('DeleteConversation')!;
	const received: unknown[] = [];
	const partial = { content: '{"deletedIds":["old"],"failure":"busy"}', isError: true } as const;
	const ctx = context({ conversationTools: {
		allows: () => true,
		prepare(...[name, input]) {
			assert.equal(name, tool.name);
			received.push(input);
			return { approval: { title: '删除对话', target: 'old', humanRequired: true },
				run: async () => 'conversation_ids' in input ? partial : '{"id":"old","deleted":true}' };
		},
	} });
	const legacy = { conversation_id: 'old' };
	const batch = { conversation_ids: ['old', 'busy'] };
	for (const input of [{ ...legacy, ...batch }, { conversation_ids: [] }, { conversation_ids: ['a', 'a'] }, { ...legacy, extra: 'x' }]) {
		assert.throws(() => tool.prepare(input, ctx));
	}
	assert.throws(() => tool.prepare(null, context()), /Conversation tools unavailable/u);
	assert.throws(() => registry.find('SendConversationMessage')!.prepare({ message: '发给对方' }, ctx), /authorize the recipient and content directly/u);
	const first = await tool.prepare({ ...legacy, conversation_ids: undefined }, ctx);
	const second = await tool.prepare({ ...batch, conversation_id: undefined }, ctx);
	assert.deepEqual(received, [legacy, batch]);
	assert.equal(first.approval?.humanRequired, true);
	assert.deepEqual(second.approval, first.approval);
	assert.equal(await first.run(), '{"id":"old","deleted":true}');
	assert.deepEqual(await second.run(), partial);
});

void test('提交计划只在计划模式生效，旧稿原样保留，新稿拒绝混填和重复验收条件', async () => {
	const submitted: string[] = [];
	const ctx = context({ plan: { path: 'plan', canEnter: () => true, enter: async () => 'ok', read: async () => undefined,
		submit: async markdown => { submitted.push(markdown); return 'ok'; } } });
	const tool = registry.find('SubmitPlan')!;
	assert.throws(() => tool.prepare({}, ctx), /Plan mode/u);
	ctx.task.request.intent = 'plan';
	const old = { markdown: '  # 保留原文\n' };
	const current = { title: ' 整理 ', body: ' 分组 ', criteria: [' 无遗漏 '] };
	for (const input of [{ ...old, ...current }, { ...current, criteria: ['核对', ' 核对 '] }, { ...old, extra: 1 }]) {
		assert.throws(() => tool.prepare(input, ctx));
	}
	for (const callOrigin of ['model', 'internal', 'history', 'legacy'] as const) {
		const source = { ...ctx, callOrigin };
		await tool.prepare(old, source);
		await tool.prepare(current, source);
		assert.throws(() => tool.prepare({ ...old, ...current }, source));
	}
	const operations = await Promise.all([tool.prepare(old, ctx), tool.prepare({ ...current, decisions: undefined }, ctx)]);
	assert.deepEqual(submitted, []);
	for (const operation of operations) {
		assert.equal(operation.independent, true);
		assert.equal(await operation.run(), 'ok');
	}
	assert.deepEqual(submitted, [old.markdown, '# 整理\n\n分组\n\n## Acceptance criteria\n- 无遗漏']);
});

void test('子助手不可伪造恢复状态或扩大动作范围，交稿明细只在核验任务中接收', async () => {
	const calls: unknown[] = [];
	const access: SubagentToolAccess = {
		canSpawn: true, resuming: true,
		execute: async (name, input) => { calls.push([name, input]); return 'done'; },
	};
	const ctx = context({ subagents: access });
	const contact = registry.find('contact_subagent')!;
	const manage = registry.find('manage_subagents')!;
	const report = registry.find('report_to_parent')!;
	const message = { target: 'child', message: '核对' };
	assert.throws(() => contact.prepare({ ...message, resuming: false }, ctx));
	assert.throws(() => manage.prepare({ action: 'reopen', target: 'child' }, ctx), /unavailable/u);
	assert.throws(() => manage.prepare({ action: 'list', target: 'child' }, ctx));
	assert.throws(() => report.prepare({ action: 'report', message: 'done' }, ctx), /unavailable/u);
	assert.deepEqual(classifyTool(manage, { action: 'list' }, ctx), { parallel: false, effects: [], requireResourceKey: false });
	assert.deepEqual(classifyTool(manage, { action: 'close' }, ctx).effects, ['agent-control']);
	const groups = [{ group: 'S-1', unit: '件', receipts: [{ id: 's', quantity: 2, path: 'list.md', line: 1 }] }];
	const result = { action: 'report', message: 'done', receipt_groups: groups };
	access.canAskParent = true;
	assert.throws(() => report.prepare(result, ctx));
	assert.doesNotMatch(JSON.stringify(subagentRequestTool(report, access, false).inputSchema), /receipt_groups/u);
	access.receiptAudit = true;
	assert.match(JSON.stringify(subagentRequestTool(report, access, false).inputSchema), /receipt_groups/u);
	assert.throws(() => report.prepare({ ...result, action: 'ask' }, ctx));
	assert.throws(() => report.prepare({ ...result, receipt_groups: [{ ...groups[0], receipts: [{ id: 's' }] }] }, ctx));
	const handoff = await report.prepare(result, ctx);
	assert.deepEqual(calls, []);
	await (await contact.prepare(message, ctx)).run();
	await handoff.run();
	assert.deepEqual(calls, [['contact_subagent', { ...message, resuming: true }], ['report_result', { message: 'done', receipt_groups: groups }]]);
});

void test('分工、等待和验收继续校验角色互斥、目标、时长与退回理由', () => {
	const ctx = context({ subagents: { canSpawn: true, execute: async () => assert.fail() } });
	const spawn = registry.find('spawn_agent')!;
	assert.throws(() => spawn.prepare({ message: '核对', agent_type: 'A', system_instructions: 'B' }, ctx), /role/u);
	assert.throws(() => spawn.prepare({ message: '  ' }, ctx));
	assert.throws(() => spawn.prepare({ message: '核对', fork_turns: 'other' }, ctx), /fork_turns/u);
	for (const args of [{ targets: [' '] }, { targets: [] }, { timeout_ms: Number.MAX_SAFE_INTEGER + 1 }, { timeout_ms: -1 }]) {
		assert.throws(() => registry.find('wait_agent')!.prepare(args, ctx));
	}
	const review = registry.find('review_subagent_result')!;
	assert.throws(() => review.prepare({ result_id: 'r', decision: 'blocked' }, ctx), /reason/u);
	assert.throws(() => review.prepare({ result_id: 'r', decision: 'revise', reason: '不完整' }, ctx), /error_key/u);
});

void test('提问的历史卡片和新调用共用校验，忽略与多选回执保持原格式', async () => {
	const tool = registry.find('AskUserQuestion')!;
	const question = { header: ' 范围 ', question: ' 包括哪些？ ', multiSelect: true,
		options: [{ label: ' A ', description: ' 第一项 ' }, { label: 'B', description: '第二项' }] };
	const input = { questions: [question] };
	const ctx = context({ askUser: async questions => {
		assert.deepEqual(questions, parseUserQuestions(input));
		return { status: 'answered', answers: [{ optionIndices: [1, 9, 0, 1], text: ' C ' }] };
	} });
	assert.throws(() => tool.prepare(null, context()), /input area/u);
	for (const invalid of [{ questions: [] }, { questions: [{ ...question, multiSelect: 'yes' }] },
		{ questions: [{ ...question, options: [] }] }, { questions: [{ ...question, header: ' ' }] }]) {
		assert.throws(() => tool.prepare(invalid, ctx));
		assert.throws(() => parseUserQuestions(invalid));
	}
	assert.equal(await (await tool.prepare(input, ctx)).run(),
		'{"status":"answered","answers":[{"questionIndex":1,"optionIndices":[1,2],"values":["A","B","C"],"value":"A, B, C"}]}');
	ctx.askUser = async () => ({ status: 'ignored' });
	const single = { questions: [{ ...question, multiSelect: undefined }] };
	assert.ok(!('multiSelect' in parseUserQuestions(single)[0]!));
	assert.throws(() => tool.prepare({ questions: [{ ...question, unknown: undefined }] }, ctx));
	assert.equal(await (await tool.prepare(single, ctx)).run(), '{"status":"ignored","answers":[],"message":"The user dismissed the question."}');
});

void test('目标报告先检查当前轮次，继续拒绝重复编号和超出本轮范围的证据', async () => {
	const tool = registry.find('ReportGoal')!;
	const ctx = context({ goalReport: { criterionCount: 2, recorded: () => false } });
	assert.throws(() => tool.prepare(null, ctx), /active chat goals/u);
	ctx.task.request.goalRound = true;
	const check = { criterion: 1, evidence: '通过' };
	for (const checks of [[check, check], [{ ...check, criterion: 3 }], [{ ...check, notePaths: ['../secret.md'] }]]) {
		assert.throws(() => tool.prepare({ checks, remaining: [] }, ctx), /Invalid goal report/u);
	}
	for (const invalid of [
		{ checks: [{ ...check, evidence: '  ' }], remaining: [] },
		{ checks: [{ ...check, evidence: '📝'.repeat(301) }], remaining: [] },
		{ checks: [check], remaining: ['a\0b'] }, { checks: [check], remaining: [], blocked: '\n' },
		{ checks: [{ ...check, notePaths: ['a.txt'] }], remaining: [] },
		{ checks: [{ ...check, notePaths: [5] }], remaining: [] },
		{ checks: [check, check], remaining: [] }, { checks: [null], remaining: [] },
	]) {
		assert.throws(() => tool.prepare(invalid, ctx));
		assert.equal(parseNumberedGoalReport(invalid, 2), undefined);
	}
	assert.deepEqual(parseNumberedGoalReport({ old: 1, checks: [{ ...check, evidence: ' 通过 ', extra: 1 }],
		remaining: [' 待查 '], blocked: ' 待定 ' }, 2), { checks: [check], remaining: ['待查'], blocked: '待定' });
	const report = await tool.prepare({ checks: [{ ...check, notePaths: undefined }], remaining: ['复核'], blocked: undefined }, ctx);
	const text = await report.run();
	assert.ok(typeof text === 'string');
	assert.match(text, /Goal report recorded/u);
	ctx.goalReport!.recorded = () => true;
	assert.throws(() => report.run(), /Progress recorded for this round/u);
	assert.throws(() => tool.prepare({}, ctx), /Progress recorded for this round/u);
});

void test('自动化兼容旧笔记规则，草稿仅在主聊天执行时打开，取消和错误参数不会打开草稿', async () => {
	const drafts: AutomationRule[] = [];
	const tool = automationDraftTool(async rule => { drafts.push(rule); }, async () => [])()[0]!;
	const ctx = context({ automationDraft: true });
	const legacy = { kind: 'note', title: ' 笔记 ', folder: '记录', trigger: 'file-created' };
	assert.throws(() => tool.prepare(null, { ...ctx, sideChat: true }), /Agent chat/u);
	assert.throws(() => tool.prepare(legacy, { ...ctx, subagentId: 'child' }), /Agent chat/u);
	assert.throws(() => tool.prepare({ ...legacy, frontmatterFilter: { invalid: [] } }, ctx));
	assert.throws(() => tool.prepare({ ...legacy, extra: 1 }, ctx));
	const abort = new AbortController();
	const pending = await tool.prepare(legacy, { ...ctx, signal: abort.signal });
	abort.abort();
	await assert.rejects(async () => pending.run(), { name: 'AbortError' });
	const prepared = await tool.prepare(legacy, ctx);
	assert.equal(drafts.length, 0);
	await prepared.run();
	assert.ok(drafts[0]?.kind === 'hook');
	assert.equal(drafts[0].title, '笔记');
	assert.equal(drafts[0].hook.folder, '记录');
	assert.equal(drafts[0].hook.trigger, 'file-created');
});

void test('结构化答复只采用成功调用的对象声明，保留 UTF-8 字节上限', async () => {
	const tool = registry.find('set_response_schema')!;
	const ctx = context();
	const schema = { type: 'object', properties: { title: { type: 'string' } }, required: ['title'], additionalProperties: false };
	assert.throws(() => tool.prepare({ schema: { type: 'array' } }, ctx), /object/u);
	assert.throws(() => tool.prepare({ schema: { ...schema, description: '长'.repeat(6000) } }, ctx), /16 KiB/u);
	assert.throws(() => tool.prepare({ schema, unrelated: 1 }, ctx));
	const prepared = await tool.prepare({ schema }, ctx);
	const request: Message = { role: 'assistant', content: '', toolCalls: [{ name: tool.name, id: 'c', input: { schema } }] };
	const content = await prepared.run();
	assert.ok(typeof content === 'string');
	const receipt: Message = { role: 'tool', toolName: tool.name, toolCallId: 'c', content };
	assert.equal(nextResponseSchema([request, { ...receipt, isError: true }]), undefined);
	assert.equal(nextResponseSchema([request, { ...receipt, skipped: true }]), undefined);
	assert.deepEqual(nextResponseSchema([request, receipt]), schema);
});

void test('协作记录区分查询、关闭和读取已交稿内容，保持原角色准入', async () => {
	const executor = createToolExecutor(registry);
	const events: ConversationAudit[] = [];
	const calls: string[] = [];
	const ctx = context({ recordAudit: async event => { events.push(event); },
		subagents: { canSpawn: true, execute: async operation => { calls.push(operation); return 'ok'; } } });
	for (const [operation, input] of [['list_agents', { action: 'list' }], ['close_agent', { action: 'close', target: 'child' }],
		['read_subagent_result', { path: 'child/result' }]] as const) {
		const name = 'path' in input ? operation : 'manage_subagents';
		const result = await executor.execute({ id: operation, name, input }, ctx);
		assert.equal(result.isError, false, result.content);
		const audit = events.filter(event => event.kind === 'tool');
		assert.deepEqual(audit.map(row => row.phase), ['start', 'end']);
		for (const value of [result.execution, ...audit]) {
			assert.equal(value?.readOnly, true);
			assert.equal(value?.operation, operation);
			assert.deepEqual(value?.impacts, operation === 'close_agent' ? ['agent-control'] : []);
		}
		assert.equal(calls.at(-1), operation);
		events.length = 0;
	}
});

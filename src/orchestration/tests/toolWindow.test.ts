import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import type { App } from 'obsidian';
import { createContextBuilder, inputBytes, taskMessage } from '../context/contextBuilder';
import { createRunPromptContext } from '../context/promptContext';
import { promptText } from '../context/promptXml';
import { createTask } from '../taskManager';
import { createReadDelivery } from '../../runtime/readDelivery';
import { createToolRegistry } from '../../tools';
import { deferredTools, deferredSearchName } from '../../tools/deferredTools';
import { programmaticReadTools } from '../../tools/programmaticRead';
import { createToolExecutor } from '../../tools/executor';
import type { ExecutionMode, Message, ModelRequest, RunContext, ToolDefinition, ToolSpec } from '../../types';
import { flushToolWindow, persistToolWindow, restoreToolWindowHost, toolWindowRoute } from '../../tools/toolWindow';
import type { SavedToolWindow, ToolTransport, ToolWindowHost, ToolWindowState } from '../../tools/toolWindow';

const app = {} as App;

function stub(name: string, extra: Partial<ToolDefinition> = {}): ToolDefinition {
	return {
		name, description: `${name} fixture tool`,
		inputSchema: { type: 'object', properties: {}, additionalProperties: false },
		isReadOnly: true, effects: [], prepare: () => ({ run: () => 'ok' }), ...extra,
	};
}

const stubNames = ['Read', 'Write', 'Edit', 'Glob', 'Grep', 'ObsidianSearch', 'ReadFiles', 'list_skills',
	'BrowserAct', 'BrowserRead', 'BrowserExtract', 'BrowserMerge', 'AskUserQuestion', 'TaskCreate', 'TaskUpdate', 'TaskList',
	'Bash', 'web_search', 'web_fetch', 'KnowledgeLookup', 'EnterPlanMode', 'SubmitPlan', 'ReportGoal'];

function fixture(options: { transport?: ToolTransport; realProgram?: boolean } = {}) {
	const registry = createToolRegistry([
		...(options.realProgram
			? [programmaticReadTools(name => registry.find(name), () => executor), () => stubNames.map((name) => stub(name))]
			: [() => stubNames.map((name) => stub(name))]),
		deferredTools(() => registry.all()),
	]);
	const executor = createToolExecutor(registry);
	const builder = createContextBuilder(registry, app, () => true);
	return { registry, builder, executor, transport: options.transport ?? 'flat' };
}

interface HarnessOptions {
	transport?: ToolTransport;
	realProgram?: boolean;
	skillGuidance?: string;
	history?: Message[];
	host?: RunContext['toolWindow'];
	conversationId?: string;
	instruction?: string;
	executionMode?: ExecutionMode;
}

function createHarness(options: HarnessOptions = {}) {
	const built = fixture({ transport: options.transport, realProgram: options.realProgram });
	const host: NonNullable<RunContext['toolWindow']> = options.host ?? {};
	const journal = createRunPromptContext([], undefined, async () => {});
	const make = (instruction = options.instruction ?? '整理资料。', history = options.history ?? []) => {
		const task = createTask({ conversationId: options.conversationId ?? 'window-chat', instruction, refs: [] });
		const ctx: RunContext = {
			cwd: process.cwd(),
			model: { providerId: 'test', model: 'test' },
			task, observer: {}, history,
			permissions: {
				canRead: () => true, canWrite: () => true, canCallTool: () => true,
				canSendOutbound: () => true, executionMode: options.executionMode ?? 'full-access',
			},
			signal: new AbortController().signal,
			readFiles: new Map(), readDelivery: createReadDelivery(),
			promptContext: journal,
			skillRun: { canUse: () => true, project: async (messages: Message[]) => ({ messages,
				...(options.skillGuidance && { guidance: options.skillGuidance }) }) } as unknown as RunContext['skillRun'],
			chatTasks: { list: async () => [], get: async () => { throw new Error('none'); },
				create: async () => { throw new Error('none'); }, update: async () => { throw new Error('none'); } },
			toolWindow: host, toolTransport: options.transport ?? 'flat',
		};
		return { ctx, task };
	};
	const build = async (ctx: RunContext, current: Message[], maxBytes = 100_000) => {
		const request = await built.builder.build(ctx, current, maxBytes);
		await request.commitTools?.();
		return request;
	};
	return { ...built, host, make, build };
}

function toolsOf(request: ModelRequest): ToolSpec[] {
	return request.tools;
}

function toolNames(request: ModelRequest): string[] {
	return toolsOf(request).map(({ name }) => name);
}

function toolEvents(request: ModelRequest): Message[] {
	return request.messages.filter((message) => message.role === 'system' && message.toolsAdded?.length);
}

function searchResult(ids: string[], entries: { name: string; direct?: boolean }[]): Message[] {
	const calls = ids.map((id, index) => ({ id, name: deferredSearchName, input: { query: entries[index]?.name ?? '' } }));
	const results = ids.map((id, index) => ({
		role: 'tool' as const, toolCallId: id, toolName: deferredSearchName,
		content: JSON.stringify({ tools: [entries[index]!] }),
	}));
	return [{ role: 'assistant', content: '', toolCalls: calls }, ...results];
}

void test('普通工具声明按首批排序、发现批次只追加且跨轮保持', async () => {
	const harness = createHarness();
	const first = harness.make();
	const request1 = await harness.build(first.ctx, [taskMessage(first.ctx.task.request)]);
	const initial = toolNames(request1);
	assert.deepEqual(initial, [...initial].sort((a, b) => a.localeCompare(b)));
	assert.ok(initial.includes('search_tools') && initial.includes('Read'));
	assert.ok(!toolEvents(request1).length);

	const secondRun = [
		taskMessage(first.ctx.task.request),
		...searchResult(['find-1'], [{ name: 'list_skills' }, { name: 'TaskUpdate' }]).slice(0, 2),
		{ role: 'assistant' as const, content: '已查看。' },
	];
	// 同一批次发现两个工具时，内部按名称排序后只追加。
	const parallel = [
		taskMessage(first.ctx.task.request),
		{ role: 'assistant' as const, content: '', toolCalls: [
			{ id: 'find-a', name: deferredSearchName, input: { query: 'TaskUpdate' } },
			{ id: 'find-b', name: deferredSearchName, input: { query: 'list_skills' } },
		] },
		{ role: 'tool' as const, toolCallId: 'find-a', toolName: deferredSearchName, content: JSON.stringify({ tools: [{ name: 'TaskUpdate', direct: true }] }) },
		{ role: 'tool' as const, toolCallId: 'find-b', toolName: deferredSearchName, content: JSON.stringify({ tools: [{ name: 'list_skills', direct: true }] }) },
	];
	const request2 = await harness.build(first.ctx, parallel);
	const appended = toolNames(request2);
	assert.deepEqual(appended.slice(0, initial.length), initial);
	assert.deepEqual(appended.slice(initial.length), ['list_skills', 'TaskUpdate']);
	assert.equal(request1.system, request2.system);

	const turn2 = harness.make('再读一份文档。', [
		...parallel,
		{ role: 'assistant', content: '已查找工具。' },
	]);
	const request3 = await harness.build(turn2.ctx, [taskMessage(turn2.ctx.task.request)]);
	assert.deepEqual(toolNames(request3), appended);
	assert.equal(request1.system, request3.system);
	// 同会话第二轮普通任务保留已有声明，不重新全量排序或轮换移除。
	assert.ok(request3.system?.includes('You are Scribe Ai in Obsidian.'));
	assert.ok(!toolEvents(request3).length);
	assert.ok(secondRun.length > 0);
});

void test('纯任务聚焦不重置主会话窗口并补齐浏览器工具', async () => {
	const harness = createHarness();
	const turn1 = harness.make('整理资料。');
	const request1 = await harness.build(turn1.ctx, [taskMessage(turn1.ctx.task.request)]);
	const firstNames = toolNames(request1);
	assert.ok(!firstNames.includes('BrowserAct'));
	const messagesAfter1: Message[] = [
		{ role: 'user', content: '整理资料。' },
		...searchResult(['find-skill'], [{ name: 'list_skills', direct: true }]),
		{ role: 'assistant', content: '已使用技能清单。' },
	];
	const turn2 = harness.make('打开 https://example.com 并提取文章', messagesAfter1);
	const request2 = await harness.build(turn2.ctx, [taskMessage(turn2.ctx.task.request)]);
	const names2 = toolNames(request2);
	for (const name of firstNames) assert.ok(names2.includes(name), '旧声明应保留：' + name);
	assert.ok(names2.includes('BrowserAct') && names2.includes('BrowserRead') && names2.includes('BrowserExtract'));
	assert.equal(request2.system, request1.system);

	const turn3 = harness.make('继续整理资料。', [...messagesAfter1, { role: 'user', content: '打开 https://example.com 并提取文章' },
		{ role: 'assistant', content: '已提取。' }]);
	const request3 = await harness.build(turn3.ctx, [taskMessage(turn3.ctx.task.request)]);
	assert.deepEqual(toolNames(request3), names2);
	assert.equal(request3.system, request1.system);
});

void test('原生上下文在首次发现后的消息边界追加工具事件并跨轮重放同一位置', async () => {
	const harness = createHarness({ transport: 'native-changes' });
	const turn1 = harness.make();
	const user = taskMessage(turn1.ctx.task.request);
	const request1 = await harness.build(turn1.ctx, [user]);
	const initial = toolNames(request1);
	assert.deepEqual(initial, [...initial].sort((a, b) => a.localeCompare(b)));
	assert.equal(toolEvents(request1).length, 0);

	const discovery: Message[] = [
		user,
		{ role: 'assistant', content: '', toolCalls: [
			{ id: 'find-a', name: deferredSearchName, input: { query: 'TaskUpdate' } },
			{ id: 'find-b', name: deferredSearchName, input: { query: 'list_skills' } },
		] },
		{ role: 'tool', toolCallId: 'find-a', toolName: deferredSearchName, content: JSON.stringify({ tools: [{ name: 'TaskUpdate', direct: true }] }) },
		{ role: 'tool', toolCallId: 'find-b', toolName: deferredSearchName, content: JSON.stringify({ tools: [{ name: 'list_skills', direct: true }] }) },
	];
	const request2 = await harness.build(turn1.ctx, discovery);
	assert.deepEqual(toolNames(request2), initial, '原生模式首批声明保持稳定');
	const events2 = toolEvents(request2);
	assert.equal(events2.length, 1);
	assert.deepEqual(events2[0]!.toolsAdded?.map(({ name }) => name), ['list_skills', 'TaskUpdate']);
	const resultIndex2 = request2.messages.findIndex((message) => message.toolCallId === 'find-b');
	const eventIndex2 = request2.messages.findIndex((message) => message.role === 'system' && message.toolsAdded?.length);
	assert.ok(resultIndex2 >= 0 && eventIndex2 > resultIndex2, '事件放在发现回执之后的消息边界');

	// 下一用户轮：同一事件保持原位置，位于发现回执之后、后续回复之前。
	const history = [...discovery, { role: 'assistant' as const, content: '工具已就位。' }];
	const turn2 = harness.make('继续整理资料。', history);
	const request3 = await harness.build(turn2.ctx, [taskMessage(turn2.ctx.task.request)]);
	assert.deepEqual(toolNames(request3), initial);
	const events3 = toolEvents(request3);
	assert.equal(events3.length, 1);
	assert.deepEqual(events3[0]!.toolsAdded?.map(({ name }) => name), ['list_skills', 'TaskUpdate']);
	const resultIndex3 = request3.messages.findIndex((message) => message.toolCallId === 'find-b');
	const eventIndex3 = request3.messages.findIndex((message) => message.role === 'system' && message.toolsAdded?.length);
	const replyIndex3 = request3.messages.findIndex((message) => message.role === 'assistant' && message.content === '工具已就位。');
	assert.ok(resultIndex3 >= 0 && eventIndex3 > resultIndex3 && replyIndex3 > eventIndex3);

	// 后续再发现新工具：旧事件保留原位，新事件放在新回执之后。
	const nextDiscovery: Message[] = [
		taskMessage(turn2.ctx.task.request),
		...searchResult(['find-c'], [{ name: 'TaskCreate', direct: true }]),
	];
	const request4 = await harness.build(turn2.ctx, nextDiscovery);
	const events4 = toolEvents(request4);
	assert.equal(events4.length, 2);
	assert.deepEqual(events4[0]!.toolsAdded?.map(({ name }) => name), ['list_skills', 'TaskUpdate']);
	assert.deepEqual(events4[1]!.toolsAdded?.map(({ name }) => name), ['TaskCreate']);
	const oldResult4 = request4.messages.findIndex((message) => message.toolCallId === 'find-b');
	const newResult4 = request4.messages.findIndex((message) => message.toolCallId === 'find-c');
	const oldEvent4 = request4.messages.findIndex((message) => message.role === 'system' && message.toolsAdded?.some((tool) => tool.name === 'list_skills'));
	const newEvent4 = request4.messages.findIndex((message) => message.role === 'system' && message.toolsAdded?.some((tool) => tool.name === 'TaskCreate'));
	assert.ok(oldEvent4 > oldResult4 && newEvent4 > newResult4 && newEvent4 > oldEvent4);
});

void test('旧版 Claude 延迟搜索窗口只记录新增工具，再次搜索初始工具不改变名单', async () => {
	const harness = createHarness({ transport: 'native-deferred' });
	const turn1 = harness.make();
	const user = taskMessage(turn1.ctx.task.request);
	const request1 = await harness.build(turn1.ctx, [user]);
	const initial = toolNames(request1);
	assert.ok(initial.includes('Read') && initial.includes('search_tools'));
	assert.deepEqual(request1.toolSearchDeferred, []);

	const discovery = [user, ...searchResult(['find'], [{ name: 'TaskCreate', direct: true }])];
	const request2 = await harness.build(turn1.ctx, discovery);
	assert.deepEqual(toolNames(request2).slice(0, initial.length), initial);
	assert.ok(toolNames(request2).includes('TaskCreate'));
	assert.deepEqual(request2.toolSearchDeferred, ['TaskCreate']);
	assert.equal(toolEvents(request2).length, 0, '延迟搜索模式不插入系统工具事件');
	assert.equal(request2.system, request1.system);

	const nextTurn: Message[] = [
		...discovery,
		{ role: 'assistant', id: 'assistant:research:1', content: '', toolCalls: [
			{ id: 'search-read', name: deferredSearchName, input: { query: 'Read' } }] },
		{ role: 'tool', toolCallId: 'search-read', toolName: deferredSearchName,
			content: JSON.stringify({ tools: [{ name: 'Read', direct: true }] }) },
	];
	const request3 = await harness.build(turn1.ctx, nextTurn);
	assert.deepEqual(request3.toolSearchDeferred, ['TaskCreate']);
	assert.ok(!request3.toolSearchDeferred?.includes('Read'));
	assert.ok(toolNames(request3).includes('Read'));
});

void test('真实压缩换窗后旧搜索回执不再延期首批工具', async () => {
	const harness = createHarness({ transport: 'native-deferred' });
	const turn1 = harness.make('整理资料。');
	const user = taskMessage(turn1.ctx.task.request);
	await harness.build(turn1.ctx, [user]);
	const discovery = [user, ...searchResult(['find'], [{ name: 'TaskCreate', direct: true }])];
	const discovered = await harness.build(turn1.ctx, discovery);
	assert.deepEqual(discovered.toolSearchDeferred, ['TaskCreate']);

	const usedHistory: Message[] = [
		...discovery,
		{ role: 'assistant', id: 'assistant:use:1', content: '', toolCalls: [{ id: 'use-task', name: 'TaskCreate', input: {} }] },
		{ role: 'tool', toolCallId: 'use-task', toolName: 'TaskCreate', content: '已创建' },
		{ role: 'assistant', id: 'assistant:use:2', content: '完成。' },
	];
	const manual = harness.make('整理资料。', usedHistory);
	manual.ctx.manualSummary = '摘要：整理了工具。';
	manual.ctx.manualSummaryBoundary = 'through-find';
	const compaction = await harness.builder.build(manual.ctx, [taskMessage(manual.ctx.task.request)], 100_000);
	await compaction.commitTools?.();
	assert.deepEqual(compaction.toolSearchDeferred, []);
	const compactedNames = toolNames(compaction);
	assert.ok(compactedNames.includes('Read'));
	assert.ok(compactedNames.includes('TaskCreate'), '近期使用的发现工具进入首批');
});

void test('真实压缩换窗同步重整，单独缩短回执不清空事件窗口', async () => {
	const harness = createHarness({ transport: 'native-changes' });
	const turn1 = harness.make();
	const user = taskMessage(turn1.ctx.task.request);
	await harness.build(turn1.ctx, [user]);
	const discovery = [user, ...searchResult(['find'], [{ name: 'TaskCreate', direct: true }])];
	const request2 = await harness.build(turn1.ctx, discovery);
	assert.equal(toolEvents(request2).length, 1);
	const committedEvents = harness.host.state?.events.length;
	assert.equal(committedEvents, 1);

	// 只有超长回执需要缩短、历史消息都还保留时，窗口不变。
	const longResult: Message = { role: 'tool', toolCallId: 'read-1', toolName: 'Read', content: '重要开头\n' + '长文本'.repeat(12_000) };
	const historyKept: Message[] = [...discovery, { role: 'assistant', content: '继续。' }];
	const readTurn: Message[] = [taskMessage(turn1.ctx.task.request), { role: 'assistant', content: '', toolCalls: [{ id: 'read-1', name: 'Read', input: {} }] }, longResult];
	const probe = await harness.builder.build({ ...turn1.ctx, history: historyKept }, readTurn, 100_000);
	const overhead = inputBytes({ ...probe, messages: [] });
	const shortenedRequest = await harness.build({ ...turn1.ctx, history: historyKept }, readTurn, overhead + 5_000);
	assert.equal(toolEvents(shortenedRequest).length, 1, '仅缩短回执仍保留原有工具事件');
	assert.equal(harness.host.state?.initial.length, request2.tools.length);

	// 历史真正被丢弃换窗时，本次请求就重整为首批，不再保留悬空事件。
	const longHistory: Message[] = [
		{ role: 'user', content: '很早的问题' },
		{ role: 'assistant', content: '旧内容'.repeat(20_000) },
		...Array.from({ length: 24 }, (_, index) => ({ role: 'user' as const, content: `第 ${index} 轮问题` })),
	];
	const compaction = await harness.builder.build({ ...turn1.ctx, history: longHistory }, [user], overhead + 3_000);
	await compaction.commitTools?.();
	assert.equal(toolEvents(compaction).length, 0, '换窗请求同步重整，不再携带旧事件');
	const resetTools = toolNames(compaction);
	assert.deepEqual(resetTools, [...resetTools].sort((a, b) => a.localeCompare(b)));
	assert.ok(harness.host.state?.events.length === 0);
	assert.ok(harness.host.state?.windowKey);
	// 这个 TaskCreate 的发现回执已不在压缩后的消息里，属于过期发现，不再沿用。
	assert.ok(!resetTools.includes('TaskCreate'));
});

void test('撤权立即从初始声明和历史事件移除，发送前复核阻止未发出请求写入窗口', async () => {
	const harness = createHarness({ transport: 'native-changes' });
	const turn1 = harness.make();
	const user = taskMessage(turn1.ctx.task.request);
	const request1 = await harness.build(turn1.ctx, [user]);
	assert.ok(toolNames(request1).includes('Write'));
	const discovery = [user, ...searchResult(['find'], [{ name: 'TaskCreate', direct: true }])];
	const request2 = await harness.build(turn1.ctx, discovery);
	assert.deepEqual(toolEvents(request2)[0]?.toolsAdded?.map(({ name }) => name), ['TaskCreate']);
	assert.ok(toolNames(request2).includes('Write'));

	// 发送前撤权：复核报错且不提交窗口。
	const originalPermissions = turn1.ctx.permissions;
	const allowed = (tool: Parameters<typeof originalPermissions.canCallTool>[0]) => originalPermissions.canCallTool(tool);
	const before = JSON.stringify(harness.host.state);
	turn1.ctx.permissions = { ...originalPermissions,
		canCallTool: (tool) => tool.name !== 'Write' && tool.name !== 'TaskCreate' && allowed(tool) };
	await assert.rejects(async () => request2.beforeSend?.('https://fixture.test/v1/messages'), /工具权限已变化/u);
	assert.equal(JSON.stringify(harness.host.state), before);

	// 下一次组装立即撤下，且历史事件与初始声明都不再重发已撤权定义。
	const current = [...discovery, { role: 'assistant' as const, content: '工具已用。' }];
	const request3 = await harness.build(turn1.ctx, current);
	const finalNames = toolNames(request3);
	assert.ok(!finalNames.includes('Write'));
	assert.ok(!finalNames.includes('TaskCreate'));
	const serialized = JSON.stringify(request3.messages);
	assert.doesNotMatch(serialized, /"name":"Write"/u);
	assert.ok(!toolEvents(request3).some((message) => message.toolsAdded?.some((tool) => tool.name === 'Write' || tool.name === 'TaskCreate')));
	const state = harness.host.state!;
	assert.ok(!state.initial.some(({ name }) => name === 'Write'));
	assert.ok(!state.events.some((event) => event.tools?.some((tool) => tool.name === 'Write' || tool.name === 'TaskCreate')));
});

void test('无宿主时的试组装不写入本地窗口，直接执行仍按当前权限复核', async () => {
	const { builder, registry, executor } = fixture();
	const makeCtx = (host?: RunContext['toolWindow']) => {
		const task = createTask({ conversationId: 'trial', instruction: '整理资料。', refs: [] });
		const ctx: RunContext = {
			cwd: process.cwd(), model: { providerId: 'test', model: 'test' }, task, observer: {},
			permissions: { canRead: () => true, canWrite: () => true, canCallTool: () => true, canSendOutbound: () => true, executionMode: 'full-access' },
			signal: new AbortController().signal, readFiles: new Map(), readDelivery: createReadDelivery(),
			toolTransport: 'flat', ...(host && { toolWindow: host }),
		};
		return ctx;
	};
	const ctx = makeCtx();
	const first = await builder.build(ctx, [taskMessage(ctx.task.request)], 100_000);
	const second = await builder.build(ctx, [taskMessage(ctx.task.request)], 100_000);
	assert.deepEqual(second.tools, first.tools);
	// 未调用 commitTools/onDispatch 时窗口保持空白。
	const withHost = makeCtx({});
	await builder.build(withHost, [taskMessage(withHost.task.request)], 100_000);
	assert.equal(withHost.toolWindow?.state, undefined);
	await assert.rejects(builder.build(withHost, [], 100), /超出/);
	assert.equal(withHost.toolWindow?.state, undefined);
	// 工具撤权后的直接调用仍会被执行器拒绝。
	ctx.permissions.canCallTool = (tool) => tool.name !== 'Read';
	const result = await executor.execute({ id: 'read-1', name: 'Read', input: {} }, { ...ctx, app, readDelivery: createReadDelivery() });
	assert.equal(result.isError, true);
	assert.match(result.content, /not authorized|未授权|Tool not authorized/iu);
	assert.ok(registry.find('Read'));
});

void test('run_code 声明稳定，任务专用提示只在本轮尾部出现，系统模板固定', async () => {
	const { builder, registry } = fixture({ realProgram: true });
	const host: NonNullable<RunContext['toolWindow']> = {};
	const make = (instruction: string, history: Message[] = []) => {
		const task = createTask({ conversationId: 'calc-chat', instruction, refs: [] });
		return {
			cwd: process.cwd(), model: { providerId: 'test', model: 'test' }, task, observer: {}, history,
			permissions: { canRead: () => true, canWrite: () => true, canCallTool: () => true, canSendOutbound: () => true, executionMode: 'full-access' },
			signal: new AbortController().signal, readFiles: new Map(), readDelivery: createReadDelivery(),
			toolWindow: host, toolTransport: 'flat' as const,
		} satisfies RunContext;
	};
	const countTask = make('按文件夹统计全部笔记的字数。');
	const calc = await builder.build(countTask, [taskMessage(countTask.task.request)], 100_000);
	await calc.commitTools?.();
	const runCode1 = calc.tools.find(({ name }) => name === 'run_code');
	assert.ok(runCode1);
	assert.match(JSON.stringify(runCode1.inputSchema), /"verify"/u);
	assert.match(JSON.stringify(runCode1.inputSchema), /"source"/u);
	assert.match(JSON.stringify(runCode1.inputSchema), /"deliver"/u);
	assert.match(JSON.stringify(calc.messages), /run_code/u);
	assert.match(JSON.stringify(calc.messages), /source|Compute once|Prefer a specialized query|Suggested run_code/u);
	const system = calc.system;
	assert.ok(system && !/Solve the requested read-only calculation/u.test(system));

	// 普通文本轮：声明保持不变，任务提示不残留，系统模板不切换。
	const poemTask = make('请写一首关于春天的诗。', [taskMessage(countTask.task.request), { role: 'assistant', content: '已统计。' }]);
	const poem = await builder.build(poemTask, [taskMessage(poemTask.task.request)], 100_000);
	await poem.commitTools?.();
	const runCode2 = poem.tools.find(({ name }) => name === 'run_code');
	assert.ok(runCode2);
	assert.deepEqual(runCode2, runCode1);
	assert.equal(poem.system, system);
	assert.doesNotMatch(JSON.stringify(poem.messages), /Solve the requested read-only calculation|Suggested run_code patterns|Compute once/u);
	assert.ok(registry.find('run_code'));

	// 首轮普通聊天后切到计算任务，仍通过尾巴获得计算指导。
	const plainHost: NonNullable<RunContext['toolWindow']> = {};
	const chatTask = { ...make('你好。'), toolWindow: plainHost };
	const chat = await builder.build(chatTask, [taskMessage(chatTask.task.request)], 100_000);
	await chat.commitTools?.();
	assert.equal(chat.system, system);
	const laterCalc = { ...make('按文件夹统计全部笔记的字数。', [...chat.messages]), toolWindow: plainHost };
	const later = await builder.build(laterCalc, [taskMessage(laterCalc.task.request)], 100_000);
	await later.commitTools?.();
	assert.equal(later.system, system);
	assert.match(JSON.stringify(later.messages), /run_code/u);
	assert.match(JSON.stringify(later.messages), /source|Compute once|Prefer a specialized query|Suggested run_code/u);
});

void test('预算紧张时先重整声明窗口，保留当前任务与新工具', async () => {
	const extraNames = Array.from({ length: 28 }, (_, index) => `Extra${String(index).padStart(2, '0')}`);
	const registry = createToolRegistry([
		() => [...stubNames, ...extraNames].map((name) => stub(name, { description: name + ' ' + 'd'.repeat(120) })),
		deferredTools(() => registry.all()),
	]);
	const builder = createContextBuilder(registry, app, () => true);
	const host: NonNullable<RunContext['toolWindow']> = {};
	const task = createTask({ conversationId: 'budget-window', instruction: '整理资料，请使用 Extra00。', refs: [] });
	const ctx: RunContext = {
		cwd: process.cwd(), model: { providerId: 'test', model: 'test' }, task, observer: {},
		permissions: { canRead: () => true, canWrite: () => true, canCallTool: () => true, canSendOutbound: () => true, executionMode: 'full-access' },
		signal: new AbortController().signal, readFiles: new Map(), readDelivery: createReadDelivery(),
		toolWindow: host, toolTransport: 'flat',
	};
	const first = await builder.build(ctx, [taskMessage(task.request)], 100_000);
	await first.commitTools?.();
	const user = taskMessage(task.request);
	// 先追加一批旧工具，再由新任务发现一个新工具。
	const oldDiscover = [
		user,
		{ role: 'assistant' as const, content: '', toolCalls: [
			{ id: 'old-1', name: deferredSearchName, input: { query: 'Extra03' } },
			{ id: 'old-2', name: deferredSearchName, input: { query: 'Extra04' } },
		] },
		{ role: 'tool' as const, toolCallId: 'old-1', toolName: deferredSearchName, content: JSON.stringify({ tools: [{ name: 'Extra03', direct: true }] }) },
		{ role: 'tool' as const, toolCallId: 'old-2', toolName: deferredSearchName, content: JSON.stringify({ tools: [{ name: 'Extra04', direct: true }] }) },
	];
	await builder.build(ctx, oldDiscover, 100_000);
	const probe = await builder.build(ctx, [user], 100_000);
	const fixed = inputBytes({ ...probe, messages: [] });
	// 预算只比声明和系统提示多出一点点；发现的新工具必须进入声明，旧闲置工具可被移出。
	const tight = fixed + 1_200;
	const discoverNew = [
		user,
		{ role: 'assistant' as const, content: '', toolCalls: [{ id: 'new-1', name: deferredSearchName, input: { query: 'Extra20' } }] },
		{ role: 'tool' as const, toolCallId: 'new-1', toolName: deferredSearchName, content: JSON.stringify({ tools: [{ name: 'Extra20', direct: true }] }) },
	];
	const compacted = await builder.build(ctx, discoverNew, tight);
	await compacted.commitTools?.();
	assert.ok(toolNames(compacted).includes('Extra20'), '新工具不能因满额不可用');
	assert.ok(!toolNames(compacted).includes('Extra03'), '硬预算下可整理掉闲置旧工具');
	assert.ok(inputBytes(compacted) <= tight);
});

void test('已交付技能目录在浏览器聚焦任务中保持在原消息前缀，不随工具新增改写', async () => {
	const harness = createHarness({ skillGuidance: '整理：归档资料' });
	const turn1 = harness.make('整理资料。');
	const request1 = await harness.build(turn1.ctx, [taskMessage(turn1.ctx.task.request)]);
	await request1.beforeSend?.('https://fixture.test/v1/messages');
	const prefix1 = promptText(request1.messages[0]!);
	assert.match(prefix1, /<available-skills>[\s\S]*整理：归档资料/u);
	const firstNames = toolNames(request1);

	const turn2 = harness.make('打开 https://example.com 并提取文章', [
		taskMessage(turn1.ctx.task.request), { role: 'assistant', content: '已整理。' },
	]);
	const request2 = await harness.build(turn2.ctx, [taskMessage(turn2.ctx.task.request)]);
	assert.equal(promptText(request2.messages[0]!), prefix1, '已交付的目录消息前缀保持原字节');
	for (const name of firstNames) assert.ok(toolNames(request2).includes(name));
	assert.ok(toolNames(request2).includes('BrowserExtract'));
	assert.ok(!request2.messages.some(({ promptSections }) => promptSections?.some(({ text }) => text.includes('目录已撤销'))));

	const turn3 = harness.make('继续整理资料。', [
		taskMessage(turn1.ctx.task.request), { role: 'assistant', content: '已整理。' },
		{ role: 'user', content: '打开 https://example.com 并提取文章' }, { role: 'assistant', content: '已提取。' },
	]);
	const request3 = await harness.build(turn3.ctx, [taskMessage(turn3.ctx.task.request)]);
	assert.equal(promptText(request3.messages[0]!), prefix1);
	assert.deepEqual(toolNames(request3), toolNames(request2));
});

for (const transport of ['flat', 'native-changes', 'native-additions'] as const) {
	void test(`重复 toolCallId 跨轮发现仍区分且事件位置正确（${transport}）`, async () => {
		const harness = createHarness({ transport });
		const turn1 = harness.make('整理资料。');
		const user1 = taskMessage(turn1.ctx.task.request);
		await harness.build(turn1.ctx, [user1]);
		const discovery1: Message[] = [user1,
			{ role: 'assistant', id: 'assistant:t1:1', content: '', toolCalls: [
				{ id: 'same-id', name: deferredSearchName, input: { query: 'list_skills' } }] },
			{ role: 'tool', toolCallId: 'same-id', toolName: deferredSearchName,
				content: JSON.stringify({ tools: [{ name: 'list_skills', direct: true }] }) }];
		const declared = (request: ModelRequest) => transport === 'flat'
			? toolNames(request)
			: [...toolNames(request), ...toolEvents(request).flatMap((message) => message.toolsAdded?.map(({ name }) => name) ?? [])];
		const request1 = await harness.build(turn1.ctx, discovery1);
		assert.ok(declared(request1).includes('list_skills'));
		const reply1: Message = { role: 'assistant', id: 'assistant:t1:2', content: '第一轮完成。' };
		const turn2 = harness.make('继续整理资料。', [...discovery1, reply1]);
		const user2 = taskMessage(turn2.ctx.task.request);
		await harness.build(turn2.ctx, [user2]);
		const reply2: Message = { role: 'assistant', id: 'assistant:t2:2', content: '第二轮完成。' };
		const turn3 = harness.make('登记任务。', [...discovery1, reply1, user2, reply2]);
		const user3 = taskMessage(turn3.ctx.task.request);
		const discovery3: Message[] = [user3,
			{ role: 'assistant', id: 'assistant:t3:1', content: '', toolCalls: [
				{ id: 'same-id', name: deferredSearchName, input: { query: 'TaskCreate' } }] },
			{ role: 'tool', toolCallId: 'same-id', toolName: deferredSearchName,
				content: JSON.stringify({ tools: [{ name: 'TaskCreate', direct: true }] }) }];
		const request3 = await harness.builder.build(turn3.ctx, discovery3, 100_000);
		await request3.commitTools?.();
		const names3 = declared(request3);
		assert.ok(names3.includes('TaskCreate'), '第三个任务的同名 toolCallId 回执不能被旧去重记录吞掉');
		assert.ok(names3.includes('list_skills'));
		const processed = harness.host.state?.processed ?? [];
		const sameIdProcessed = processed.filter((key) => key.includes('same-id'));
		assert.equal(new Set(sameIdProcessed).size, 2);
		if (transport === 'flat') {
			assert.equal(toolEvents(request3).length, 0);
			assert.ok(names3.indexOf('TaskCreate') > names3.indexOf('list_skills'));
		} else {
			const events = toolEvents(request3);
			assert.equal(events.length, 2);
			assert.deepEqual(events[0]?.toolsAdded?.map(({ name }) => name), ['list_skills']);
			assert.deepEqual(events[1]?.toolsAdded?.map(({ name }) => name), ['TaskCreate']);
			const resultPositions = request3.messages.flatMap((message, index) =>
				message.role === 'tool' && message.toolCallId === 'same-id' && message.toolName === deferredSearchName ? [index] : []);
			assert.equal(resultPositions.length, 2);
			const firstEvent = request3.messages.findIndex((message) => message.role === 'system'
				&& message.toolsAdded?.some(({ name }) => name === 'list_skills'));
			const secondEvent = request3.messages.findIndex((message) => message.role === 'system'
				&& message.toolsAdded?.some(({ name }) => name === 'TaskCreate'));
			assert.ok(firstEvent > resultPositions[0]! && firstEvent < resultPositions[1]!);
			assert.ok(secondEvent > resultPositions[1]!);
		}
		// 重试或重建同一请求只重放已有事件，不重复追加。
		const retry = await harness.builder.build(turn3.ctx, discovery3, 100_000);
		await retry.commitTools?.();
		assert.deepEqual(declared(retry), names3);
		assert.equal(toolEvents(retry).length, transport === 'flat' ? 0 : 2);
		assert.equal(new Set(harness.host.state?.processed ?? []).size, sameIdProcessed.length);
	});
}

void test('手动摘要换窗时扁平工具重新排序，同一摘要重复不重整且后续继续追加', async () => {
	const harness = createHarness();
	const turn1 = harness.make('整理资料。');
	const first = await harness.build(turn1.ctx, [taskMessage(turn1.ctx.task.request)]);
	const initialCount = first.tools.length;
	const discovery: Message[] = [taskMessage(turn1.ctx.task.request),
		{ role: 'assistant', id: 'assistant:m1:1', content: '', toolCalls: [
			{ id: 'search-old', name: deferredSearchName, input: { query: 'list_skills' } }] },
		{ role: 'tool', toolCallId: 'search-old', toolName: deferredSearchName,
			content: JSON.stringify({ tools: [{ name: 'list_skills', direct: true }] }) }];
	const discovered = await harness.build(turn1.ctx, discovery);
	assert.equal(toolNames(discovered).at(-1), 'list_skills');
	assert.equal(toolNames(discovered).length, initialCount + 1);
	const oldProcessed = [...harness.host.state?.processed ?? []];
	assert.ok(oldProcessed.length > 0);
	const usedHistory: Message[] = [
		{ role: 'user', content: '列出技能。' },
		{ role: 'assistant', id: 'assistant:used:1', content: '', toolCalls: [
			{ id: 'use-skills', name: 'list_skills', input: {} }] },
		{ role: 'tool', toolCallId: 'use-skills', toolName: 'list_skills', content: '整理：归档资料' },
		{ role: 'assistant', id: 'assistant:used:2', content: '已列出。' },
	];
	const manual = harness.make('整理资料。', usedHistory);
	manual.ctx.manualSummary = '手动摘要：保留近期整理记录。';
	manual.ctx.manualSummaryBoundary = 'through-task-1';
	const manualRequest = await harness.builder.build(manual.ctx, [taskMessage(manual.ctx.task.request)], 100_000);
	await manualRequest.commitTools?.();
	const manualNames = toolNames(manualRequest);
	assert.deepEqual(manualNames, [...manualNames].sort((a, b) => a.localeCompare(b)));
	assert.ok(manualNames.includes('list_skills'));
	const manualKey = harness.host.state?.windowKey;
	assert.ok(manualKey?.includes('"manual"'));
	// 旧发现回执已不在当前消息中，对应去重记录随换窗清理。
	const processedAfterManual = harness.host.state?.processed ?? [];
	assert.ok(oldProcessed.every((anchor) => !processedAfterManual.includes(anchor)));
	const initialState = harness.host.state?.initial;

	// 同一摘要边界重复组装：不再次重整。
	const repeated = await harness.builder.build(manual.ctx, [taskMessage(manual.ctx.task.request)], 100_000);
	await repeated.commitTools?.();
	assert.deepEqual(toolNames(repeated), manualNames);
	assert.equal(harness.host.state?.windowKey, manualKey);
	assert.equal(harness.host.state?.initial, initialState);

	// 同一摘要后的新请求仍继续追加新发现工具。
	const append = harness.make('整理资料。', usedHistory);
	append.ctx.manualSummary = '手动摘要：保留近期整理记录。';
	append.ctx.manualSummaryBoundary = 'through-task-1';
	const appendMessages: Message[] = [taskMessage(append.ctx.task.request),
		{ role: 'assistant', id: 'assistant:append:1', content: '', toolCalls: [
			{ id: 'search-new', name: deferredSearchName, input: { query: 'TaskCreate' } }] },
		{ role: 'tool', toolCallId: 'search-new', toolName: deferredSearchName,
			content: JSON.stringify({ tools: [{ name: 'TaskCreate', direct: true }] }) }];
	const appended = await harness.builder.build(append.ctx, appendMessages, 100_000);
	await appended.commitTools?.();
	const appendedNames = toolNames(appended);
	assert.equal(appendedNames.at(-1), 'TaskCreate');
	assert.equal(harness.host.state?.windowKey, manualKey);
});

void test('真实压缩保留当前任务、刚发现和近期使用，丢弃过期发现与无效去重记录', async () => {
	const harness = createHarness();
	const turn1 = harness.make('整理资料。');
	const user1 = taskMessage(turn1.ctx.task.request);
	await harness.build(turn1.ctx, [user1]);
	const discovery: Message[] = [user1,
		{ role: 'assistant', id: 'assistant:p1:1', content: '', toolCalls: [
			{ id: 'old-a', name: deferredSearchName, input: { query: 'TaskUpdate' } },
			{ id: 'old-b', name: deferredSearchName, input: { query: 'list_skills' } },
		] },
		{ role: 'tool', toolCallId: 'old-a', toolName: deferredSearchName,
			content: JSON.stringify({ tools: [{ name: 'TaskUpdate', direct: true }] }) },
		{ role: 'tool', toolCallId: 'old-b', toolName: deferredSearchName,
			content: JSON.stringify({ tools: [{ name: 'list_skills', direct: true }] }) }];
	await harness.build(turn1.ctx, discovery);
	const oldProcessed = [...harness.host.state?.processed ?? []];
	assert.ok(oldProcessed.length > 0);
	const recentHistory: Message[] = [
		{ role: 'user', content: '列出技能。' },
		{ role: 'assistant', id: 'assistant:recent:1', content: '', toolCalls: [
			{ id: 'use-skills', name: 'list_skills', input: {} }] },
		{ role: 'tool', toolCallId: 'use-skills', toolName: 'list_skills', content: '整理：归档资料' },
		{ role: 'assistant', id: 'assistant:recent:2', content: '已列出。' },
	];
	const manual = harness.make('整理资料。', recentHistory);
	manual.ctx.manualSummary = '压缩摘要：保留当前进度。';
	manual.ctx.manualSummaryBoundary = 'through-p1';
	const current: Message[] = [taskMessage(manual.ctx.task.request),
		{ role: 'assistant', id: 'assistant:fresh:1', content: '', toolCalls: [
			{ id: 'fresh', name: deferredSearchName, input: { query: 'TaskCreate' } }] },
		{ role: 'tool', toolCallId: 'fresh', toolName: deferredSearchName,
			content: JSON.stringify({ tools: [{ name: 'TaskCreate', direct: true }] }) }];
	const compacted = await harness.builder.build(manual.ctx, current, 100_000);
	await compacted.commitTools?.();
	const names = toolNames(compacted);
	assert.ok(names.includes('TaskCreate'), '刚发现的工具保留');
	assert.ok(names.includes('list_skills'), '近期使用过的工具保留');
	assert.ok(names.includes('Read') && names.includes('search_tools'), '当前任务工具保留');
	assert.ok(!names.includes('TaskUpdate'), '过期发现不再沿用');
	assert.deepEqual(names, [...names].sort((a, b) => a.localeCompare(b)));
	const processed = harness.host.state?.processed ?? [];
	assert.ok(oldProcessed.every((anchor) => !processed.includes(anchor)), '无效旧去重记录已清理');
	assert.ok(processed.some((anchor) => anchor.includes('fresh')));
});

void test('隔离模式使用独立窗口，不覆盖同会话主窗口', async () => {
	const harness = createHarness();
	const turn1 = harness.make('整理资料。');
	const request1 = await harness.build(turn1.ctx, [taskMessage(turn1.ctx.task.request)]);
	const initial = toolNames(request1);
	const mainState = JSON.stringify(harness.host.state);

	const noTools = harness.make('不要调用任何工具。', [...request1.messages]);
	const requestNoTools = await harness.build(noTools.ctx, [taskMessage(noTools.ctx.task.request)]);
	assert.equal(requestNoTools.tools.length, 0);
	assert.equal(JSON.stringify(harness.host.state), mainState, '显式禁用工具的隔离窗口不覆盖主窗口');

	const next = harness.make('继续整理资料。', [...request1.messages, { role: 'assistant', content: '完成。' }]);
	const requestNext = await harness.build(next.ctx, [taskMessage(next.ctx.task.request)]);
	assert.deepEqual(toolNames(requestNext), initial);
});

void test('压缩边界随窗口保存：重启后同一窗口不重整也不重复写，仅缩短回执不重置', async () => {
	const dispatch = (request: ModelRequest) => request.onDispatch?.('https://fixture.test/v1/messages', 0);
	const saved: SavedToolWindow[] = [];
	// 宿主一律经运行入口的同一函数构造：它决定路由指纹、读回哪份记录，以及是否重复写。
	const hostFor = (savedToolWindows: SavedToolWindow[], writes: SavedToolWindow[]) => restoreToolWindowHost({
		model: { providerId: 'test', model: 'test' }, cwd: process.cwd(), permissions: { executionMode: 'full-access' },
		savedToolWindows, recordToolWindow: async (window) => { writes.push(window); },
	});
	const live = createHarness({ transport: 'native-changes', host: hostFor([], saved) });
	const turn1 = live.make();
	const user = taskMessage(turn1.ctx.task.request);
	await dispatch(await live.builder.build(turn1.ctx, [user], 100_000));
	const discovery = [user, ...searchResult(['find'], [{ name: 'TaskCreate', direct: true }])];
	const expanded = await live.builder.build(turn1.ctx, discovery, 100_000);
	await dispatch(expanded);
	assert.equal(toolEvents(expanded).length, 1);
	// 重启后的宿主只带会话记录，没有内存里的定义。
	const reopen = (window: SavedToolWindow, writes: SavedToolWindow[] = []) => createHarness({ transport: 'native-changes', host: hostFor([window], writes) });

	// 只有超长回执需要缩短、历史消息都还保留时：沿用原窗口和事件，压缩边界不变，也不重复写。
	const longResult: Message = { role: 'tool', toolCallId: 'read-1', toolName: 'Read', content: '重要开头\n' + '长文本'.repeat(12_000) };
	const historyKept: Message[] = [...discovery, { role: 'assistant', content: '继续。' }];
	const readTurn: Message[] = [taskMessage(turn1.ctx.task.request),
		{ role: 'assistant', content: '', toolCalls: [{ id: 'read-1', name: 'Read', input: {} }] }, longResult];
	const shortened = reopen(saved.at(-1)!);
	const shortenedCtx = { ...shortened.make().ctx, history: historyKept };
	const overhead = inputBytes({ ...await shortened.builder.build(shortenedCtx, readTurn, 100_000), messages: [] });
	const writes: SavedToolWindow[] = [];
	const kept = reopen(saved.at(-1)!, writes);
	const shortenedRequest = await kept.builder.build({ ...kept.make().ctx, history: historyKept }, readTurn, overhead + 5_000);
	await dispatch(shortenedRequest);
	assert.equal(toolEvents(shortenedRequest).length, 1, '仅缩短回执仍保留原有工具事件');
	assert.equal(kept.host.state?.windowKey, undefined);
	assert.deepEqual(writes, []);

	// 历史真正被丢弃换窗：重整为新的稳定首批，压缩边界随窗口写入会话记录。
	const longHistory: Message[] = [
		{ role: 'user', content: '很早的问题' },
		{ role: 'assistant', content: '旧内容'.repeat(20_000) },
		...Array.from({ length: 24 }, (_, index) => ({ role: 'user' as const, content: `第 ${index} 轮问题` })),
	];
	// 真实运行里每条历史消息都带着它所属的任务；压缩边界按这份来源记录，跨轮保持稳定。
	const sources: RunContext['historySources'] = new Map(longHistory.map((message, messageIndex) =>
		[message, { source: { taskId: 'earlier', messageIndex } }]));
	const compaction = await live.builder.build({ ...turn1.ctx, history: longHistory, historySources: sources }, [user], overhead + 3_000);
	await dispatch(compaction);
	assert.equal(toolEvents(compaction).length, 0);
	const generation = saved.at(-1)!;
	assert.ok(generation.windowKey, '新一代窗口带上压缩边界');
	assert.ok(!generation.initial.concat(generation.events.flatMap(({ tools }) => tools ?? [])).some(({ name }) => name === 'TaskCreate'));

	// 重启后同一批历史、同一预算：与压缩后那次请求一致，不再重整，也不重复写。
	const again: SavedToolWindow[] = [];
	const reopened = reopen(generation, again);
	const request = await reopened.builder.build({ ...reopened.make().ctx, history: longHistory, historySources: sources }, [user], overhead + 3_000);
	await dispatch(request);
	assert.deepEqual(request.tools, compaction.tools);
	assert.deepEqual(request.messages, compaction.messages);
	assert.equal(reopened.host.state?.windowKey, generation.windowKey);
	assert.deepEqual(again, []);
});

void test('有新增的搜索回执记为已处理，撤权再重授后旧回执不会把工具带回，全新搜索照常添加', async () => {
	const harness = createHarness({ transport: 'native-changes' });
	const turn = harness.make();
	const user = taskMessage(turn.ctx.task.request);
	await harness.build(turn.ctx, [user]);
	const discovery = [user, ...searchResult(['find'], [{ name: 'TaskCreate', direct: true }])];
	const found = await harness.build(turn.ctx, discovery);
	const anchor = harness.host.state!.processed.at(-1)!;
	// 原生增量模式下，顶层声明和增量事件里的工具都算已声明。
	const declared = (request: ModelRequest) => [...toolNames(request), ...toolEvents(request).flatMap(({ toolsAdded }) => toolsAdded?.map(({ name }) => name) ?? [])];
	const added = (request: ModelRequest) => toolEvents(request).map(({ toolsAdded }) => toolsAdded?.map(({ name }) => name));
	assert.deepEqual(added(found), [['TaskCreate']]);

	// 同一批工具再搜一次：没有新增，不产生事件，也不进入要保存的名单，只在本轮记为已见。
	const again = [...discovery, { role: 'assistant' as const, content: '' }, ...searchResult(['find-again'], [{ name: 'TaskCreate', direct: true }])];
	const repeated = await harness.build(turn.ctx, again);
	assert.deepEqual(added(repeated), [['TaskCreate']]);
	assert.deepEqual(harness.host.state!.processed, [anchor]);
	assert.equal(harness.host.state!.redundant?.length, 1);

	// 撤权：顶层和增量声明里都没有它。
	const policy = turn.ctx.permissions;
	turn.ctx.permissions = { ...policy, canCallTool: (tool) => tool.name !== 'TaskCreate' && policy.canCallTool(tool) };
	const revoked = await harness.build(turn.ctx, again);
	assert.ok(!declared(revoked).includes('TaskCreate'));
	assert.deepEqual(added(revoked), []);
	// 同一轮里重新授权：两条旧回执都已处理，不会经任何路径把工具带回。
	turn.ctx.permissions = policy;
	const regranted = await harness.build(turn.ctx, again);
	assert.ok(!declared(regranted).includes('TaskCreate'), '重新授权后需要重新搜索才会回来');
	assert.deepEqual(added(regranted), []);
	assert.deepEqual(harness.host.state!.processed, [anchor]);

	// 随后一次全新的搜索照常添加，增量事件放在新回执之后。
	const fresh = [...again, { role: 'assistant' as const, content: '' }, ...searchResult(['find-new'], [{ name: 'TaskCreate', direct: true }])];
	const searched = await harness.build(turn.ctx, fresh);
	assert.deepEqual(added(searched), [['TaskCreate']]);
	const receipt = searched.messages.findIndex(({ toolCallId }) => toolCallId === 'find-new');
	const event = searched.messages.findIndex((message) => message.role === 'system' && message.toolsAdded?.length);
	assert.ok(receipt >= 0 && event > receipt);
	assert.equal(harness.host.state!.processed.length, 2);
});

void test('补写只针对最新一次没写成的窗口；之后派发的内容与已保存相同时，旧的未写成窗口作废', async () => {
	const disk: SavedToolWindow[] = [];
	let failures = 0;
	const host: ToolWindowHost = { route: 'route', persist: async (window) => {
		if (failures-- > 0) throw new Error('disk full');
		disk.push(window);
	} };
	const state = (names: string[]): ToolWindowState => ({ mode: 'flat', surface: 'default', events: [], processed: [],
		initial: names.map((name) => ({ name, description: `${name} tool`, inputSchema: { type: 'object' } })) });
	const none = () => undefined;
	const onDisk = () => disk.map((window) => window.initial.map(({ name }) => name));
	const first = state(['Read']);
	await persistToolWindow(host, first, 1, none);
	assert.deepEqual(onDisk(), [['Read']]);
	failures = 1;
	await persistToolWindow(host, state(['Read', 'Write']), 2, none);
	assert.equal(host.unsaved?.window.initial.length, 2, '写失败，留给之后的提交或本轮结束时补写');
	await persistToolWindow(host, first, 3, none);
	await flushToolWindow(host);
	assert.deepEqual(onDisk(), [['Read']], '已被取代的内容不能补写');
	assert.equal(host.unsaved, undefined);

	// 仍然是最新状态的没写成窗口，本轮结束时补写一次；成功后不再重复。
	failures = 1;
	await persistToolWindow(host, state(['Read', 'Edit']), 4, none);
	await flushToolWindow(host);
	assert.deepEqual(onDisk(), [['Read'], ['Read', 'Edit']]);
	await flushToolWindow(host);
	assert.equal(disk.length, 2);
	// 一直写不进去就只沿用上次成功的那份。
	failures = 2;
	await persistToolWindow(host, state(['Read', 'Edit', 'Grep']), 5, none);
	await flushToolWindow(host);
	assert.deepEqual(onDisk(), [['Read'], ['Read', 'Edit']]);
	assert.equal(host.unsaved, undefined);
});


void test('工具窗口路由不因思考档位切换而另起清单，兼容旧档位记录且不放宽其他边界', () => {
	const destination = { providerId: 'p', model: 'm', baseUrl: 'https://example.test/v1', api: 'anthropic-messages', fingerprint: 'f'.repeat(64) };
	const route = (model: RunContext['model'], dest = destination, cwd = '/vault', mode: ExecutionMode = 'full-access') =>
		toolWindowRoute(model, dest, cwd, mode);
	// 旧格式回归：附件/技能/文件等共享调用传去除档位的对象仍必须得到与旧版本完全一致的路由。
	const legacyShared = createHash('sha256').update(JSON.stringify([{ providerId: 'p', model: 'm' },
		destination.fingerprint, destination.api, '/vault', null])).digest('hex');
	assert.equal(toolWindowRoute({ providerId: 'p', model: 'm' }, destination, '/vault', undefined), legacyShared);
	assert.equal(toolWindowRoute({ providerId: 'p', model: 'm', reasoning: 'none' }, destination, '/vault', undefined), legacyShared);
	assert.equal(route({ providerId: 'p', model: 'm', reasoning: 'low' }), route({ providerId: 'p', model: 'm', reasoning: 'high' }), '仅思考档位变化共享窗口');
	assert.equal(route({ providerId: 'p', model: 'm', reasoning: 'none' }), route({ providerId: 'p', model: 'm', reasoning: 'low' }));
	assert.notEqual(route({ providerId: 'p', model: 'm', reasoning: 'low' }), route({ providerId: 'other', model: 'm' }));
	assert.notEqual(route({ providerId: 'p', model: 'm' }), route({ providerId: 'p', model: 'm2' }));
	assert.notEqual(route({ providerId: 'p', model: 'm' }), route({ providerId: 'p', model: 'm' }, { ...destination, fingerprint: 'a'.repeat(64) }));
	assert.notEqual(route({ providerId: 'p', model: 'm' }), route({ providerId: 'p', model: 'm' }, { ...destination, api: 'openai-responses' }));
	assert.notEqual(route({ providerId: 'p', model: 'm' }), route({ providerId: 'p', model: 'm' }, destination, '/other'));
	assert.notEqual(route({ providerId: 'p', model: 'm' }), route({ providerId: 'p', model: 'm' }, destination, '/vault', 'ask'));

	// 旧版本路由把完整模型对象（含思考档位）纳入哈希：按实际支持档位（包括 none/自定义）兼容旧记录。
	for (const [savedReasoning, currentReasoning, levels] of [
		['high', 'low', ['none', 'low', 'high']], ['none', 'low', ['none', 'low']], ['custom-level', 'low', ['custom-level', 'low']],
	] as const) {
		const legacy = createHash('sha256').update(JSON.stringify([{ providerId: 'p', model: 'm', reasoning: savedReasoning },
			destination.fingerprint, destination.api, '/vault', 'full-access'])).digest('hex');
		const saved: SavedToolWindow = { route: legacy, transport: 'flat', after: 1, initial: [{ name: 'Read', fingerprint: 'b'.repeat(64) }], events: [], processed: [] };
		const restored = restoreToolWindowHost({
			model: { providerId: 'p', model: 'm', reasoning: currentReasoning }, modelDestination: destination,
			cwd: '/vault', savedToolWindows: [saved], recordToolWindow: async () => {}, reasoningLevels: levels,
			permissions: { executionMode: 'full-access' },
		});
		assert.ok(restored.restored, `旧档位 ${savedReasoning} 记录在切换档位后也可被还原`);
		assert.equal(restored.restored?.initial[0]?.name, 'Read');
	}
});

void test('原生延迟搜索的既有窗口不因推断或效率建议追加常驻声明，明确要求与真实搜索仍可加载', async () => {
	const names = ['Read', 'Glob', 'TaskCreate', 'TaskUpdate', 'TaskList', 'run_code', 'Bash'];
	let registry!: ReturnType<typeof createToolRegistry>;
	registry = createToolRegistry([
		() => names.map((name) => stub(name)),
		deferredTools(() => registry.all()),
	]);
	const builder = createContextBuilder(registry, app, () => true);
	const host: NonNullable<RunContext['toolWindow']> = {};
	const make = (instruction: string, current?: Message[]) => {
		const request = { conversationId: 'native-deferred-window', instruction, refs: [] };
		const task = createTask(request);
		const ctx: RunContext = {
			cwd: process.cwd(), model: { providerId: 'anthropic', model: 'claude-sonnet-4-6' }, task, observer: {},
			permissions: { canRead: () => true, canWrite: () => true, canCallTool: () => true, canSendOutbound: () => true, executionMode: 'full-access' },
			signal: new AbortController().signal, readFiles: new Map(), readDelivery: createReadDelivery(),
			chatTasks: { list: async () => [], get: async () => { throw new Error('none'); },
				create: async () => { throw new Error('none'); }, update: async () => { throw new Error('none'); } },
			toolWindow: host, toolTransport: 'native-deferred',
		};
		return { ctx, current: current ?? [taskMessage(request)] };
	};
	const build = async (instruction: string, current?: Message[]) => {
		const { ctx, current: messages } = make(instruction, current);
		const built = await builder.build(ctx, messages, 100_000);
		await built.commitTools?.();
		return built;
	};
	const namesOf = (request: ModelRequest) => request.tools.map(({ name }) => name);
	const tail = (request: ModelRequest) => request.messages.map((message) => promptText(message)).join('\n');

	const first = await build('你好，随便聊聊。');
	const initial = namesOf(first);
	assert.equal(initial.includes('TaskCreate'), false);
	const taskAsk = await build('现在整理任务清单并列出待办事项。');
	assert.deepEqual(namesOf(taskAsk), initial, '任务推断只进入尾部提示，不改动既有常驻声明');
	assert.match(tail(taskAsk), /search_tools/u);
	assert.match(tail(taskAsk), /TaskCreate|TaskUpdate|TaskList/u);

	// 连续三次成功读取后的效率建议也不追加 run_code。
	const readPair = (index: number): Message[] => [
		{ role: 'assistant', content: '', toolCalls: [{ id: `r${index}`, name: 'Read', input: { file_path: `${index}.md` } }] },
		{ role: 'tool', toolCallId: `r${index}`, toolName: 'Read', content: 'ok' },
	];
	const adviceTask = make('继续。');
	const advice = await builder.build(adviceTask.ctx, [taskMessage(adviceTask.ctx.task.request), ...readPair(0), ...readPair(1), ...readPair(2)], 100_000);
	await advice.commitTools?.();
	assert.equal(namesOf(advice).includes('run_code'), false, '效率建议不追加常驻声明');
	assert.match(tail(advice), /search_tools/u);
	assert.match(tail(advice), /run_code/u);

	// 明确点名工具仍可直接开放。
	const explicit = await build('请使用 TaskCreate 创建下一步。');
	assert.ok(namesOf(explicit).includes('TaskCreate'), '明确要求的工具立即可用');

	// 真实搜索结果才交付延迟名单与引用证据。
	const searchMessages: Message[] = [
		taskMessage({ conversationId: 'native-deferred-window', instruction: '搜索工具', refs: [] }),
		{ role: 'assistant', content: '', toolCalls: [{ id: 'find', name: deferredSearchName, input: { query: 'TaskUpdate' } }] },
		{ role: 'tool', toolCallId: 'find', toolName: deferredSearchName, content: JSON.stringify({ tools: [{ name: 'TaskUpdate', direct: true }], offset: 0 }) },
	];
	const searched = await build('搜索工具', searchMessages);
	assert.ok(namesOf(searched).includes('TaskUpdate'), '真实搜索命中的工具进入窗口');
	assert.ok(searched.toolSearchDeferred?.includes('TaskUpdate'), '交给原生延迟声明与引用层');

	// search_tools 无权限时不发搜索建议，也不把建议工具拆成无法加载的提示；仍按原方式追加必需项。
	const denied = make('现在整理任务清单并列出待办事项。');
	denied.ctx.permissions = { ...denied.ctx.permissions, canCallTool: (tool) => tool.name !== deferredSearchName };
	const deniedBuilt = await builder.build(denied.ctx, denied.current, 100_000);
	await deniedBuilt.commitTools?.();
	assert.equal(/use search_tools/u.test(tail(deniedBuilt)), false, '没有搜索权限时不提示调用不存在的搜索工具');
	assert.ok(namesOf(deniedBuilt).includes('TaskCreate'), '不可搜索时按原路径立即提供任务工具');
});

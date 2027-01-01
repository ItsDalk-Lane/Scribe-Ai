import assert from 'node:assert/strict';
import test from 'node:test';
import type { App, FileSystemAdapter } from 'obsidian';
import { join } from 'node:path';
import type { ChatTask } from '../../orchestration/storage/chatTasks';
import type { Message, ModelRequest, RunContext, RunState, ToolCall, ToolDefinition } from '../../types';
import { savedTaskChain, type SavedContextDelivery } from '../../orchestration/context/contextDelivery';
import { createConversationStore } from '../../orchestration/storage/conversationStore';
import { chatTaskTools } from '../../tools/chatTaskTools';
import { deferredSearchName } from '../../tools/deferredTools';
import { createReadDelivery } from '../../runtime/readDelivery';
import { createContextBuilder, inputBytes, taskMessage } from '../../orchestration/context/contextBuilder';
import { isMainEntry, isSkippableType } from '../../orchestration/storage/taskStore';
import { createTask } from '../../orchestration/taskManager';
import { emptyModelResponse } from './agentFixture';
import { ask, assertReplayed, assertStablePrefix, defaultModules, fixture, restart, scripted, text,
	type RestartOptions, type Store } from './deliveryFixture';

const create = (subject: string): ToolCall => ({ id: `create-${subject}`, name: 'TaskCreate', input: { subject, description: subject } });
const change = (id: string, status: string): ToolCall => ({ id: `update-${id}-${status}`, name: 'TaskUpdate', input: { taskId: id, status } });
const findTasks = (query = 'TaskCreate TaskUpdate TaskList', id = 'find-tasks'): ToolCall => ({ id, name: deferredSearchName, input: { query } });
function reply(content: string, calls: ToolCall[] = []) {
	return emptyModelResponse(content, calls);
}
/** 请求里与共享待办有关的段落：挂在用户提问上的完整清单，以及跟在工具批次之后的增量。 */
function lists(request: ModelRequest) {
	const of = (message: ModelRequest['messages'][number]) => (message.promptSections ?? []).map(({ text }) => text)
		.filter((value) => value.startsWith('Shared task list'));
	return {
		onUser: request.messages.filter(({ taskPrompt }) => taskPrompt).flatMap(of),
		appended: request.messages.filter(({ taskPrompt }) => !taskPrompt).flatMap(of),
	};
}
const deliveries = async (store: Store, id: string) => (await store.load(id)).runs.flatMap((run) => run.deliveries ?? []);
const open = (app: App, service: ReturnType<typeof scripted>['service'], options: Partial<Omit<RestartOptions, 'service'>> = {}) =>
	restart(app, { service, ...options });
const denyTaskList = (ctx: RunContext) => {
	const policy = ctx.permissions;
	ctx.permissions = { ...policy, get executionMode() { return policy.executionMode; },
		canCallTool: (tool) => tool.name !== 'TaskList' && policy.canCallTool(tool) };
};
/** 增量必须跟在它依据的工具批次之后，且不夹在调用与回执之间。 */
function afterBatch(request: ModelRequest, index: number, lastResult: string) {
	const end = request.messages.findIndex(({ toolCallId }) => toolCallId === lastResult);
	const target = lists(request).appended[index];
	const at = request.messages.findIndex(({ promptSections }) => promptSections?.some(({ text }) => text === target));
	assert.ok(end > 0 && at > end, '增量位于工具批次之后');
	assert.ok(request.messages.slice(end + 1, at).every(({ role }) => role !== 'tool'), '增量与它依据的回执之间没有其他工具结果');
}
const has = (texts: string[], pattern: RegExp) => assert.ok(texts.some((value) => pattern.test(value)), `缺少 ${pattern}`);

void test('共享待办：空清单不注入，跨轮与重启后按原位置回放，变化只追加增量', async t => {
	const { app } = await fixture(t);
	const live = scripted([
		(request) => {
			assert.doesNotMatch(text(request), /Shared task list/u, '空清单不注入');
			assert.equal(request.tools.some(tool => tool.name === 'TaskCreate'), false, '中性输入首请求不得预声明未发现待办工具');
			return reply('', [findTasks()]);
		},
		(request) => {
			assert.doesNotMatch(text(request), /Shared task list/u, '空清单不注入');
			assert.equal(request.tools.some(tool => tool.name === 'TaskCreate'), true, '真实搜索后应声明 TaskCreate');
			return reply('', [create('核对出处'), create('复查表格')]);
		},
		(request) => {
			// 这一轮提问发出时清单为空：任务出现后只在工具批次之后追加，不改写已发出的提问。
			assert.deepEqual(lists(request).onUser, []);
			assert.equal(lists(request).appended.length, 1);
			has(lists(request).appended, /"subject":"核对出处"[\s\S]*"subject":"复查表格"/u);
			afterBatch(request, 0, 'create-复查表格');
			return reply('', [change('1', 'in_progress')]);
		},
		(request) => {
			assert.equal(lists(request).appended.length, 2);
			has(lists(request).appended.slice(1), /"id":"1"[\s\S]*"status":"in_progress"/u);
			assert.doesNotMatch(lists(request).appended[1]!, /核对出处|复查表格/u, '增量只带变化');
			assertStablePrefix(live.requests[2]!, request, '同一轮内');
			return reply('', [change('1', 'completed')]);
		},
		(request) => {
			assert.equal(lists(request).appended.length, 3);
			has(lists(request).appended.slice(2), /"id":"1"[\s\S]*"status":"completed"/u);
			return reply('第一轮完成。');
		},
		(request) => {
			assert.equal(lists(request).appended.length, 3, '清单没变：续聊不重复注入');
			assert.deepEqual(lists(request).onUser, []);
			assertStablePrefix(live.requests[4]!, request, '普通续聊');
			return reply('第二轮完成。');
		},
	]);
	const before = open(app, live.service);
	t.after(() => before.sessions.dispose());
	const id = await before.sessions.createConversation();
	const first = await ask(before.sessions, id, '核对材料并复查表格。');
	await ask(before.sessions, id, '继续核对。');
	assert.equal(live.requests.length, 6);
	const continued = live.requests[5]!;
	let saved = await deliveries(before.store, id);
	// 清单没变的最后一步不写；每条记录只写这次新追加的增量。
	assert.deepEqual(saved.map(({ kind, after }) => [kind, after]), [['tasks', 6], ['tasks', 8], ['tasks', 10]], '每次变化各记一条，只写新追加的增量');
	const chain = savedTaskChain(saved)!;
	assert.equal(chain.base, undefined, '没有把完整清单挂到提问上');
	assert.deepEqual(chain.updates.map(({ after }) => after), [6, 8, 10]);
	assert.ok(saved.every((delivery) => delivery.kind === 'tasks' && !delivery.reset && delivery.update));

	// 分叉继承分叉点的增量链；重启后从同一份会话记录复原，消息内容与顺序完全一致。
	const branch = await before.sessions.forkConversation(id, first.taskId);
	const forked = scripted(['分支完成。']);
	const fork = open(app, forked.service);
	t.after(() => fork.sessions.dispose());
	await ask(fork.sessions, branch.id, '继续核对。');
	assertReplayed(continued, forked.requests[0]!, '分叉续问');
	assert.deepEqual(await deliveries(fork.store, branch.id), saved);

	const reopened = scripted([
		(request) => {
			assertReplayed(continued, request, '重启后原位置原样回放');
			assert.equal(lists(request).appended.length, 3);
			return reply('', [change('2', 'deleted')]);
		},
		(request) => {
			assert.equal(lists(request).appended.length, 4, '删除之后增量跟在删除批次后面');
			assert.match(lists(request).appended[3]!, /"removed":\["2"\]/u);
			assert.doesNotMatch(lists(request).appended[3]!, /"updated"/u, '移除只说明移除');
			afterBatch(request, 3, 'update-2-deleted');
			assertStablePrefix(reopened.requests[0]!, request, '移除之后');
			return reply('第三轮完成。');
		},
		(request) => {
			assert.equal(lists(request).appended.length, 4);
			assertStablePrefix(reopened.requests[1]!, request, '移除之后续聊');
			return reply('第四轮完成。');
		},
	]);
	const after = open(app, reopened.service);
	t.after(() => after.sessions.dispose());
	await ask(after.sessions, id, '清理清单。');
	saved = await deliveries(after.store, id);
	assert.deepEqual(saved.map(({ kind, after }) => [kind, after]), [['tasks', 6], ['tasks', 8], ['tasks', 10], ['tasks', 3]], '移除增量记在它所属的那一轮');
	assert.equal(savedTaskChain(saved)!.updates.length, 4);
	await ask(after.sessions, id, '再核对。');
	assert.deepEqual(await deliveries(after.store, id), saved, '清单没有再变，不重复写');

	// 任务清单工具撤权后：历史里回放的清单与增量都不再发送，也不再记录。
	const denied = scripted([(request) => {
		// 工具回执里的任务原文属于历史记录；清单与增量本身不再出现。
		assert.doesNotMatch(text(request), /Shared task list/u);
		return reply('好的。');
	}]);
	const revoked = open(app, denied.service, { prepare: denyTaskList });
	t.after(() => revoked.sessions.dispose());
	await ask(revoked.sessions, id, '不要使用任务清单。');
	assert.deepEqual(await deliveries(revoked.store, id), saved);
});

void test('共享待办：清空后用移除增量说明，不再注入空清单', async t => {
	const { app } = await fixture(t);
	const live = scripted([
		reply('', [findTasks()]),
		reply('', [create('核对出处')]),
		'第一轮完成。',
		(request) => { assert.equal(lists(request).appended.length, 1); return reply('', [change('1', 'deleted')]); },
		(request) => {
			assert.deepEqual(lists(request).onUser, [], '空清单不注入');
			assert.equal(lists(request).appended.length, 2);
			assert.match(lists(request).appended[1]!, /"removed":\["1"\]/u);
			return reply('第二轮完成。');
		},
	]);
	const before = open(app, live.service);
	t.after(() => before.sessions.dispose());
	const id = await before.sessions.createConversation();
	await ask(before.sessions, id, '登记核对任务。');
	await ask(before.sessions, id, '清掉它。');
	const settled = live.requests.at(-1)!;
	// 清空之后不留下旧的清单状态：记录与接续用的最近一次清单都是空的。
	const cleared = await deliveries(before.store, id);
	const removal = cleared.at(-1)!;
	assert.ok(removal.kind === 'tasks' && removal.update?.section.text.includes('"removed":["1"]'), '移除增量入账');
	assert.ok(removal.kind === 'tasks' && removal.latest.tasks.length === 0, '记录里的最近一次清单是空的');
	assert.deepEqual(savedTaskChain(cleared)!.latest.tasks, [], '下一轮据此接着算，不会带回旧清单');
	const again = scripted([(request) => {
		assert.equal(lists(request).appended.length, 2);
		assert.deepEqual(lists(request).onUser, []);
		return reply('好的。');
	}]);
	const after = open(app, again.service);
	t.after(() => after.sessions.dispose());
	await ask(after.sessions, id, '继续。');
	assertReplayed(settled, again.requests[0]!, '重启后移除增量回到原位置');
});

void test('共享待办：从中间改写后不再带入被替换轮次的增量，按保留历史里最近一次交付接着算', async t => {
	const { app } = await fixture(t);
	const live = scripted([
		reply('', [findTasks()]),
		reply('', [create('核对出处')]),
		'第一轮完成。',
		(request) => { assert.equal(lists(request).appended.length, 1); return reply('', [create('复查表格')]); },
		(request) => {
			assert.equal(lists(request).appended.length, 2);
			has(lists(request).appended.slice(1), /"subject":"复查表格"/u);
			return reply('第二轮完成。');
		},
	]);
	const before = open(app, live.service);
	t.after(() => before.sessions.dispose());
	const id = await before.sessions.createConversation();
	await ask(before.sessions, id, '登记核对任务。');
	const second = await ask(before.sessions, id, '再登记一项。');
	assert.deepEqual((await deliveries(before.store, id)).map(({ after }) => after), [5, 3]);

	// 从第二轮的第一条消息改写：这一轮创建的任务与它的增量记录一起作废。
	const edited = scripted([
		(request) => {
			assert.equal(lists(request).appended.length, 1, '被替换轮次的增量不再出现');
			has(lists(request).appended, /"subject":"核对出处"/u);
			assert.doesNotMatch(text(request), /再登记一项|复查表格/u);
			return reply('重新完成。');
		},
	]);
	const edit = open(app, edited.service);
	t.after(() => edit.sessions.dispose());
	await ask(edit.sessions, id, '换个做法。', { replaceFromTaskId: second.taskId });
	assert.deepEqual((await deliveries(edit.store, id)).map(({ after }) => after), [5], '改写点之后的记录不再生效');
});

void test('共享待办：真实压缩后旧清单已不在上下文里，按当前有界清单重新开始', async t => {
	const { app } = await fixture(t);
	const live = scripted([
		reply('', [findTasks()]),
		reply('', [create('核对出处'), create('复查表格')]),
		'第一轮结论。'.repeat(9_000),
		(request) => {
			assert.deepEqual(lists(request).appended, [], '旧增量随被压缩的历史一起退出');
			assert.equal(lists(request).onUser.length, 1);
			has(lists(request).onUser, /"subject":"核对出处"[\s\S]*"subject":"复查表格"/u);
			return reply('第二轮完成。');
		},
	]);
	live.service.contextLimits = () => ({ contextWindow: 48_000, maxTokens: 4_000 });
	const before = open(app, live.service);
	t.after(() => before.sessions.dispose());
	const id = await before.sessions.createConversation();
	await ask(before.sessions, id, '核对材料并复查表格。');
	await ask(before.sessions, id, '继续核对。');
	const saved = await deliveries(before.store, id);
	assert.equal(saved.length, 2, '压缩后重新开始的清单另记一条');
	const restarted = saved[1]!;
	assert.ok(restarted.kind === 'tasks' && restarted.base?.text.startsWith('Shared task list for this conversation'));
});

/** 一批工具回执之后的消息边界：原生工具事件在前，共享待办的增量紧随其后，中间不夹任何工具回执。 */
function eventBeforeListUpdate(request: ModelRequest, tool: string, lastResult: string) {
	const end = request.messages.findIndex(({ toolCallId }) => toolCallId === lastResult);
	const event = request.messages.findIndex(({ role, toolsAdded }) => role === 'system' && toolsAdded?.some(({ name }) => name === tool));
	const update = request.messages.findIndex(({ taskPrompt, promptSections }) => !taskPrompt && promptSections?.some(({ text }) => text.startsWith('Shared task list')));
	assert.ok(end > 0 && event > end, '工具事件紧跟在它依据的回执之后');
	assert.ok(update > event, '清单增量排在工具事件之后');
	assert.ok(request.messages.slice(end + 1, update).every(({ role }) => role !== 'tool'), '工具批次与事件之间不夹清单增量，也不拆开工具批次');
	return { end, event, update };
}

for (const transport of ['native-changes', 'native-additions'] as const) {
	void test(`共享待办：同一工具批次后的清单增量排在原生工具事件之后，首次发送与进入历史后次序一致（${transport}）`, async t => {
		const { app } = await fixture(t);
		const extra: ToolDefinition = { name: 'ExtraLookup', description: 'Lookup a fixture value.',
			inputSchema: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'], additionalProperties: false },
			isReadOnly: true, effects: [], prepare: () => ({ run: () => 'fixture-value' }) };
		const modules = (all: () => ToolDefinition[]) => defaultModules(all, [() => [extra]]);
		// 真实发现过程：先搜索发现 TaskCreate，再在同一批次里同时发起 ExtraLookup 发现与两项任务创建。
		const live = scripted([
			(request) => {
				assert.equal(request.tools.some(tool => tool.name === 'TaskCreate'), false, '中性输入首请求不得预声明 TaskCreate');
				assert.equal(request.tools.some(tool => tool.name === 'ExtraLookup'), false, '中性输入首请求不得预声明 ExtraLookup');
				return reply('', [findTasks('TaskCreate', 'find-create')]);
			},
			(request) => {
				assert.equal(request.tools.some(tool => tool.name === 'TaskCreate'), false, '原生增量声明不得改写初始工具清单');
				assert.equal(request.messages.some(m => m.role === 'system' && m.toolsAdded?.some(({ name }) => name === 'TaskCreate')), true, 'TaskCreate 必须由原生工具事件首次加入');
				return reply('', [{ id: 'find-extra', name: deferredSearchName, input: { query: 'ExtraLookup' } }, create('核对出处'), create('复查表格')]);
			},
			(request) => {
				const first = eventBeforeListUpdate(request, 'ExtraLookup', 'create-复查表格');
				assert.match(request.messages[first.update]!.promptSections![0]!.text, /"subject":"核对出处"/u);
				// 同一锚点上的工具增量事件包含新发现的 ExtraLookup 与随非空清单首次加入的 TaskUpdate/TaskList，且不改写初始清单。
				assert.equal(request.tools.some(tool => tool.name === 'ExtraLookup'), false);
				assert.equal(request.tools.some(tool => tool.name === 'TaskUpdate'), false);
				assert.ok(request.messages[first.event]!.toolsAdded?.some(({ name }) => name === 'ExtraLookup'));
				assert.ok(request.messages[first.event]!.toolsAdded?.some(({ name }) => name === 'TaskUpdate'));
				assert.ok(request.messages[first.event]!.toolsAdded?.some(({ name }) => name === 'TaskList'));
				return reply('', [change('1', 'in_progress')]);
			},
			(request) => {
				eventBeforeListUpdate(request, 'ExtraLookup', 'create-复查表格');
				// 第二批没有新工具：增量仍紧跟在它依据的回执之后。
				const end = request.messages.findIndex(({ toolCallId }) => toolCallId === 'update-1-in_progress');
				assert.equal(request.messages[end + 1]?.promptSections?.some(({ text }) => text.includes('"status":"in_progress"')), true);
				return reply('第一轮完成。');
			},
			(request) => {
				eventBeforeListUpdate(request, 'ExtraLookup', 'create-复查表格');
				assertStablePrefix(live.requests[3]!, request, '进入历史后');
				return reply('第二轮完成。');
			},
		], { transport });
		const before = restart(app, { service: live.service, modules });
		t.after(() => before.sessions.dispose());
		const id = await before.sessions.createConversation();
		await ask(before.sessions, id, '登记核对任务。');
		await ask(before.sessions, id, '继续。');
		assert.equal(live.requests.length, 5);

		const reopened = scripted([(request) => {
			eventBeforeListUpdate(request, 'ExtraLookup', 'create-复查表格');
			assertReplayed(live.requests[4]!, request, '重启后');
			return reply('第三轮完成。');
		}], { transport });
		const after = restart(app, { service: reopened.service, modules });
		t.after(() => after.sessions.dispose());
		await ask(after.sessions, id, '再继续。');
	});
}

void test('共享待办：仅缩短超长回执不算换窗，本轮的增量链照旧，清单变化只追加增量', async t => {
	const { app } = await fixture(t);
	const bulk: ToolDefinition = { name: 'BigOutput', description: 'Return a long fixture result.',
		inputSchema: { type: 'object', properties: {}, additionalProperties: false }, isReadOnly: true, effects: [],
		prepare: () => ({ run: () => '很长的工具结果。'.repeat(30_000) }) };
	const live = scripted([
		// 首个请求时清单为空：先按真实路径发现任务与 BigOutput 工具，再创建任务。
		reply('', [findTasks('TaskCreate TaskUpdate TaskList BigOutput', 'find-bulk-tasks')]),
		reply('', [create('核对出处'), create('复查表格')]),
		(request) => {
			assert.deepEqual(lists(request).onUser, []);
			assert.equal(lists(request).appended.length, 1);
			// 同一批里既改了任务，又带回一条会被缩短的超长回执。
			return reply('', [change('1', 'in_progress'), { id: 'bulk', name: 'BigOutput', input: {} }]);
		},
		(request) => {
			// 超长回执被缩短了，但历史与本周的消息都还在：不算换窗，不重新开始。
			assert.deepEqual(lists(request).onUser, [], '提问不被改写，也不挂上完整清单');
			assert.equal(lists(request).appended.length, 2, '之前的增量留在原位，清单变化只追加一条');
			// 被缩短的回执换成了新对象：新增量仍接着放在它之后，没有把工具批次和增量拆开。
			const end = request.messages.findIndex(({ toolName }) => toolName === 'BigOutput');
			assert.ok(end > 0);
			assert.match(request.messages[end + 1]?.promptSections?.[0]?.text ?? '', /"status":"in_progress"/u);
			// 认领的任务在结束时会释放，清单又会变一次：这一轮里直接做完它。
			return reply('', [change('1', 'completed')]);
		},
		(request) => {
			assert.deepEqual(lists(request).onUser, []);
			assert.equal(lists(request).appended.length, 3);
			// 第三条增量跟在它依据的这一批回执之后，前两条原位不动。
			const last = request.messages.findIndex(({ toolCallId }) => toolCallId === 'update-1-completed');
			assert.match(request.messages[last + 1]?.promptSections?.[0]?.text ?? '', /"status":"completed"/u);
			const shortened = request.messages.findIndex(({ toolName }) => toolName === 'BigOutput');
			assert.match(request.messages[shortened + 1]?.promptSections?.[0]?.text ?? '', /"status":"in_progress"/u);
			return reply('第一轮完成。');
		},
	]);
	live.service.contextLimits = () => ({ contextWindow: 100_000, maxTokens: 8_192 });
	const before = restart(app, { service: live.service, modules: (all) => defaultModules(all, [() => [bulk]]) });
	t.after(() => before.sessions.dispose());
	const id = await before.sessions.createConversation();
	await ask(before.sessions, id, '登记核对任务。');
	const saved = await deliveries(before.store, id);
	assert.deepEqual(saved.map(({ kind, after }) => [kind, after]), [['tasks', 6], ['tasks', 9], ['tasks', 11]], '三次变化各记一条增量，没有重新开始');
	assert.ok(saved.every((delivery) => delivery.kind === 'tasks' && !delivery.reset));
	assert.equal(savedTaskChain(saved)!.updates.length, 3);

	// 下一轮照原记录回放：各条增量回到原来的工具批次之后，清单没变就不再注入。
	const later = scripted([(request) => {
		assert.deepEqual(lists(request).onUser, []);
		assert.equal(lists(request).appended.length, 3);
		const end = request.messages.findIndex(({ toolName }) => toolName === 'BigOutput');
		assert.match(request.messages[end + 1]?.promptSections?.[0]?.text ?? '', /"status":"in_progress"/u);
		return reply('好的。');
	}]);
	later.service.contextLimits = () => ({ contextWindow: 100_000, maxTokens: 8_192 });
	const after = open(app, later.service);
	t.after(() => after.sessions.dispose());
	await ask(after.sessions, id, '继续。');
	assert.deepEqual(await deliveries(after.store, id), saved, '没有新的交付');
});

void test('共享待办：真实压缩换窗时不用同一轮内存里的旧增量链，按当前清单重新开始', async () => {
	const tools = chatTaskTools();
	const builder = createContextBuilder({ all: () => tools, find: (name) => tools.find((tool) => tool.name === name) });
	const rows: ChatTask[] = [];
	const ctx = {
		cwd: '', model: { providerId: 'test', model: 'test' }, observer: {},
		task: { id: 'compaction', status: 'running', createdAt: 0, updatedAt: 0, request: { conversationId: 'compaction', instruction: '核对。', refs: [] } },
		permissions: { canRead: () => false, canWrite: () => false, canCallTool: () => true, canSendOutbound: () => true },
		signal: new AbortController().signal, readFiles: new Map(), readDelivery: createReadDelivery(),
		chatTasks: { list: async () => [{ id: 1, tasks: rows }], get: async () => assert.fail(), create: async () => assert.fail(), update: async () => assert.fail() },
	} as unknown as RunContext;
	const current: Message[] = [taskMessage(ctx.task.request)];
	const sections = (request: ModelRequest) => request.messages.filter(({ taskPrompt }) => taskPrompt)
		.flatMap(({ promptSections }) => promptSections ?? []).map(({ text }) => text).filter((text) => text.startsWith('Shared task list'));
	const appended = (request: ModelRequest) => request.messages.filter(({ taskPrompt }) => !taskPrompt)
		.flatMap(({ promptSections }) => promptSections ?? []).map(({ text }) => text).filter((text) => text.startsWith('Shared task list'));
	const task = { id: '1', subject: '核对出处', description: '', status: 'pending', blockedBy: [], blocks: [] } as ChatTask;
	// 先后发出完整清单与一条增量，同一轮的内存里已经有了这条增量链。
	rows.push(task);
	await (await builder.build(ctx, current, 100_000)).commitTools?.();
	rows[0] = { ...task, status: 'completed' };
	const steady = await builder.build(ctx, current, 100_000);
	assert.match(sections(steady)[0]!, /"status":"pending"/u, '完整清单保持首次发出的样子');
	assert.match(appended(steady).at(-1)!, /"status":"completed"/u, '变化以增量追加');
	await steady.commitTools?.();

	// 真实压缩：较早的历史放不下，被移出上下文。旧清单可能已不在上下文里，按当前清单重新开始。
	ctx.history = [{ role: 'user', content: '更早的问题' }, { role: 'assistant', content: '很早以前的回复。'.repeat(6_000) }];
	const roomy = await builder.build(ctx, current, 400_000);
	const compacted = await builder.build(ctx, current, inputBytes({ ...roomy, messages: [] }) + 60_000);
	assert.ok(compacted.contextCompactionId, '这次请求确实压缩换窗');
	assert.equal(sections(compacted).length, 1, '只保留重新开始的完整清单');
	assert.match(sections(compacted)[0]!, /"status":"completed"/u, '重新开始用的是当前清单');
	assert.deepEqual(appended(compacted), [], '旧增量链不再出现');
});

void test('共享待办：主聊天里未发出的组装不改变真正发出那次的交付内容与锚点', async () => {
	const tools = chatTaskTools();
	const builder = createContextBuilder({ all: () => tools, find: (name) => tools.find((tool) => tool.name === name) });
	// 主聊天的记录宿主：会话记录和本轮内存里的增量链都等请求真正发出才推进。
	const make = (taskId: string, writes: SavedContextDelivery[]) => {
		const rows: ChatTask[] = [];
		const ctx = {
			cwd: '', model: { providerId: 'test', model: 'test' }, observer: {},
			task: { id: taskId, status: 'running', createdAt: 0, updatedAt: 0, request: { conversationId: 'trial-tasks', instruction: '核对。', refs: [] } },
			permissions: { canRead: () => false, canWrite: () => false, canCallTool: () => true, canSendOutbound: () => true },
			signal: new AbortController().signal, readFiles: new Map(), readDelivery: createReadDelivery(),
			chatTasks: { list: async () => [{ id: 1, tasks: rows }], get: async () => assert.fail(), create: async () => assert.fail(), update: async () => assert.fail() },
			delivered: { saved: new Map<string, readonly SavedContextDelivery[]>(), record: async (pending: SavedContextDelivery[]) => { writes.push(...pending); } },
		} as unknown as RunContext;
		return { ctx, rows };
	};
	const batch = (ctx: RunContext, call: string): Message[] => [taskMessage(ctx.task.request),
		{ role: 'assistant', content: '', toolCalls: [{ id: call, name: 'TaskList', input: {} }] },
		{ role: 'tool', toolCallId: call, toolName: 'TaskList', content: '{}' }];
	const sent = async (ctx: RunContext, current: Message[], maxBytes: number, reason?: 'overflow') => {
		const request = await builder.build(ctx, current, maxBytes, reason);
		await request.commitTools?.();
		return request;
	};
	const appended = (request: ModelRequest) => request.messages.filter(({ taskPrompt }) => !taskPrompt)
		.flatMap(({ promptSections }) => promptSections ?? []).map(({ text }) => text).filter((text) => text.startsWith('Shared task list'));
	const onUser = (request: ModelRequest) => request.messages.filter(({ taskPrompt }) => taskPrompt)
		.flatMap(({ promptSections }) => promptSections ?? []).map(({ text }) => text).filter((text) => text.startsWith('Shared task list'));
	const task = { id: '1', subject: '核对出处', description: '', status: 'pending', blockedBy: [], blocks: [] } as ChatTask;
	const extra: ChatTask = { ...task, id: '2', subject: '复查表格' };
	const both = (rows: ChatTask[]) => { rows.push({ ...task }, { ...extra }); };
	const body = (request: ModelRequest) => JSON.stringify(request.messages);

	// 对照：清单为空的请求发出后，两项任务出现，正常组装并发出。提问发出时清单为空，
	// 所以不改写提问，只在工具批次之后追加一份完整清单。
	const control = make('control', []);
	await sent(control.ctx, [taskMessage(control.ctx.task.request)], 100_000);
	both(control.rows);
	const expected = await sent(control.ctx, batch(control.ctx, 'call-1'), 100_000);
	assert.deepEqual(onUser(expected), []);
	assert.equal(appended(expected).length, 1);
	assert.match(appended(expected)[0]!, /^Shared task list update[\s\S]*"subject":"核对出处"[\s\S]*"subject":"复查表格"/u);

	// 一、只组装未发出（预览或发送前失败）：其间清单又变了，真正发出那次与对照完全一致，
	// 不会把未发出那次的增量当成已经交付。
	const preview = make('preview', []);
	await sent(preview.ctx, [taskMessage(preview.ctx.task.request)], 100_000);
	preview.rows.push({ ...task });
	await builder.build(preview.ctx, batch(preview.ctx, 'call-1'), 100_000);
	preview.rows.push({ ...extra });
	const afterPreview = await sent(preview.ctx, batch(preview.ctx, 'call-1'), 100_000);
	assert.equal(body(afterPreview), body(expected));

	// 二、按溢出重试的口径试组装一次（会压缩并重新开始），但不发出。
	const trial = make('trial', []);
	await sent(trial.ctx, [taskMessage(trial.ctx.task.request)], 100_000);
	both(trial.rows);
	const current = batch(trial.ctx, 'call-1');
	const probe = await builder.build(trial.ctx, current, 100_000);
	const overflow = await builder.build(trial.ctx, current, inputBytes({ ...probe, messages: [] }) + 4_000, 'overflow');
	assert.equal(onUser(overflow).length, 1, '试组装确实把完整清单挂到了提问上');
	const actual = await sent(trial.ctx, current, 100_000);
	assert.equal(body(actual), body(expected), '试组装的重新开始没有被带进真正发出的请求');

	// 三、未发出的组装也不写记录：另一个任务从干净的状态开始，同样与对照一致。
	const unsentWrites: SavedContextDelivery[] = [];
	const unsent = make('unsent', unsentWrites);
	both(unsent.rows);
	await builder.build(unsent.ctx, batch(unsent.ctx, 'call-1'), 100_000);
	assert.equal(unsentWrites.length, 0, '未发出不写记录');
	const otherWrites: SavedContextDelivery[] = [];
	const other = make('other', otherWrites);
	await sent(other.ctx, [taskMessage(other.ctx.task.request)], 100_000);
	both(other.rows);
	const next = await sent(other.ctx, batch(other.ctx, 'call-1'), 100_000);
	assert.equal(body(next), body(expected));
	assert.equal(otherWrites.length, 1, '另一个任务只记下它自己真正发出的那一次');
	const delivered = otherWrites[0]!;
	assert.ok(delivered.kind === 'tasks' && delivered.update && !delivered.reset);
	assert.match(delivered.update.section.text, /"subject":"复查表格"/u);

	// 四、没有持久化宿主的独立组装也只在派发后推进内存增量链。
	const standalone = make('bare', []);
	const bare = { ...standalone.ctx, delivered: undefined } as RunContext;
	await sent(bare, [taskMessage(bare.task.request)], 100_000);
	standalone.rows.push({ ...task });
	const barePreview = await builder.build(bare, batch(bare, 'call-1'), 100_000);
	const bareSent = await sent(bare, batch(bare, 'call-1'), 100_000);
	assert.equal(body(barePreview), body(bareSent));
	standalone.rows.push({ ...extra });
	const continued = await builder.build(bare, batch(bare, 'call-1'), 100_000);
	assert.equal(appended(continued).length, 2, '独立组装里上一拍的增量已被记下，这一拍只追加新的变化');
	assert.match(appended(continued)[1]!, /"subject":"复查表格"/u);
	assert.doesNotMatch(appended(continued)[1]!, /"subject":"核对出处"/u);
});

void test('共享待办：主聊天里增量链接不上而重新开始时，会话记录与回放只含实际发出的段落', async () => {
	const tools = chatTaskTools();
	const builder = createContextBuilder({ all: () => tools, find: (name) => tools.find((tool) => tool.name === name) });
	const sections = (request: ModelRequest) => request.messages.flatMap(({ promptSections }) => promptSections ?? [])
		.map(({ text }) => text).filter((text) => text.startsWith('Shared task list'));
	const replayed = (records: readonly SavedContextDelivery[]) => { const chain = savedTaskChain(records)!; return (chain.base ? 1 : 0) + chain.updates.length; };
	const last = (writes: SavedContextDelivery[]) => writes.at(-1)!;
	const task = { id: '1', subject: '核对出处', description: '', status: 'pending', blockedBy: [] as string[], blocks: [] as string[] } as ChatTask;
	const setup = (taskId: string) => {
		const rows: ChatTask[] = [];
		const writes: SavedContextDelivery[] = [];
		const ctx = {
			cwd: '', model: { providerId: 'test', model: 'test' }, observer: {},
			task: { id: taskId, status: 'running', createdAt: 0, updatedAt: 0, request: { conversationId: 'task-fallback', instruction: '核对。', refs: [] } },
			permissions: { canRead: () => false, canWrite: () => false, canCallTool: () => true, canSendOutbound: () => true },
			signal: new AbortController().signal, readFiles: new Map(), readDelivery: createReadDelivery(),
			chatTasks: { list: async () => [{ id: 1, tasks: rows }], get: async () => assert.fail(), create: async () => assert.fail(), update: async () => assert.fail() },
			delivered: { saved: new Map<string, readonly SavedContextDelivery[]>(), record: async (pending: SavedContextDelivery[]) => { writes.push(...pending); } },
		} as unknown as RunContext;
		const current = (): Message[] => [taskMessage(ctx.task.request),
			{ role: 'assistant', content: '', toolCalls: [{ id: 'call-1', name: 'TaskList', input: {} }] },
			{ role: 'tool', toolCallId: 'call-1', toolName: 'TaskList', content: '{}' }];
		const sent = async (maxBytes: number) => {
			const request = await builder.build(ctx, current(), maxBytes);
			await request.commitTools?.();
			return request;
		};
		// 从接得上整条增量链的预算逐步收紧，记下清单段数每次变化时的预算；这些试组装不提交。
		const tighten = async () => {
			const roomy = await builder.build(ctx, current(), 400_000);
			let count = sections(roomy).length;
			const steps: { budget: number; count: number; texts: string[] }[] = [];
			for (let cut = 32; cut < 8_192; cut += 32) {
				let request: ModelRequest;
				try { request = await builder.build(ctx, current(), inputBytes(roomy) - cut); } catch { break; }
				const texts = sections(request);
				if (texts.length !== count) steps.push({ budget: inputBytes(roomy) - cut, count: texts.length, texts });
				count = texts.length;
				if (!count) break;
			}
			return steps;
		};
		return { rows, writes, sent, tighten };
	};

	// 任务改为完成，旧增量加新增量放不下：只发当前完整清单，记录带 reset 与 base、不带没有插入的增量。
	const first = setup('fallback-tight');
	await first.sent(400_000);
	first.rows.push({ ...task });
	const opened = await first.sent(400_000);
	assert.equal(sections(opened).length, 1, '任务出现时追加一条增量');
	first.rows[0] = { ...task, status: 'completed' };
	const step = (await first.tighten()).find((item) => item.count === 1);
	assert.ok(step, '收紧到只放得下完整清单');
	const restarted = await first.sent(step.budget);
	assert.deepEqual(sections(restarted).map((text) => text.split('\n')[0]), ['Shared task list for this conversation'], '只发当前完整清单，不重复带增量');
	assert.match(sections(restarted)[0]!, /"status":"completed"/u);
	assert.equal(first.writes.length, 2);
	const reset = last(first.writes);
	assert.ok(reset.kind === 'tasks' && reset.reset === true && reset.base && !reset.update, '记录里只有重新开始的完整清单');
	assert.equal(replayed(first.writes), sections(restarted).length, '回放与实际发送一致');

	// 曾有任务后清空：先收到只够移除说明的余量，再收到连移除说明都放不下的余量。
	first.rows.length = 0;
	const steps = await first.tighten();
	const notice = steps.find((item) => item.count === 1);
	const gone = steps.find((item) => item.count === 0);
	assert.ok(notice && gone, '清空后先只放得下移除说明，再什么都放不下');
	const removed = await first.sent(notice.budget);
	assert.match(sections(removed)[0]!, /^Shared task list update[\s\S]*"removed":\["1"\]/u, '清空有明示：只发一条移除说明');
	const removal = last(first.writes);
	assert.ok(removal.kind === 'tasks' && removal.reset === true && removal.update && !removal.base, '移除说明如实记录');
	assert.equal(replayed(first.writes), 1);
	const dropped = await first.sent(gone.budget);
	assert.deepEqual(sections(dropped), [], '连移除说明都放不下时不发');
	const cleared = last(first.writes);
	assert.ok(cleared.kind === 'tasks' && cleared.reset === true && !cleared.update && !cleared.base && cleared.latest.tasks.length === 0, '清空后的重新开始有明示');
	assert.equal(replayed(first.writes), 0, '回放也是 0 段');

	// 清空之后没有新变化、旧增量链又接不上：这一步没发旧增量，也要明确记下重新开始。
	const second = setup('fallback-settled');
	await second.sent(400_000);
	second.rows.push({ ...task });
	await second.sent(400_000);
	second.rows.length = 0;
	const removedEarlier = await second.sent(400_000);
	assert.equal(sections(removedEarlier).length, 2, '余量充足时移除说明跟在旧增量之后');
	const kept = last(second.writes);
	assert.ok(kept.kind === 'tasks' && kept.update && !kept.reset, '移除说明如实记录');
	const settledStep = (await second.tighten()).find((item) => item.count === 0);
	assert.ok(settledStep);
	const settled = await second.sent(settledStep.budget);
	assert.deepEqual(sections(settled), [], '旧增量与移除说明这一步都不在请求里');
	const explicit = last(second.writes);
	assert.ok(explicit.kind === 'tasks' && explicit.reset === true && !explicit.update, '没有新内容也记下重新开始');
	assert.equal(replayed(second.writes), 0, '下一轮不会把它们带回');
});

void test('共享待办：中断续做接续同一轮的增量链，不重新注入完整清单', async t => {
	const { app } = await fixture(t);
	let running: { taskId: string; result: Promise<RunState> } | undefined;
	const live = scripted([
		reply('', [findTasks()]),
		reply('', [create('核对出处'), create('复查表格')]),
		() => {
			assert.equal(lists(live.requests[2]!).appended.length, 1);
			before.sessions.pause(running!.taskId);
			return reply('不应到达。');
		},
	]);
	const before = open(app, live.service);
	t.after(() => before.sessions.dispose());
	const id = await before.sessions.createConversation();
	running = before.sessions.submit({ conversationId: id, instruction: '核对材料并复查表格。', refs: [] }, {}, undefined, { executionMode: 'full-access' });
	const paused = await running.result;
	assert.equal(paused.status, 'interrupted');
	const saved = await deliveries(before.store, id);
	assert.deepEqual(saved.map(({ kind, after }) => [kind, after]), [['tasks', 6]]);

	const resumed = scripted([
		(request) => {
			assert.equal(lists(request).appended.length, 1, '续做的首个请求接续中断前的增量');
			assert.deepEqual(lists(request).onUser, []);
			assertReplayed(live.requests[2]!, request, '续做的首个请求与中断前逐字节一致');
			return reply('', [change('1', 'in_progress')]);
		},
		(request) => {
			assert.equal(lists(request).appended.length, 2);
			return reply('续做完成。');
		},
	]);
	const after = open(app, resumed.service);
	t.after(() => after.sessions.dispose());
	const done = await after.sessions.resume(id, paused.taskId).result;
	assert.equal(done.status, 'done', done.error);
	const records = await deliveries(after.store, id);
	assert.deepEqual(records.map(({ kind, after }) => [kind, after]), [['tasks', 6], ['tasks', 8]], '续做后只追加新交付的增量');
	assert.equal(savedTaskChain(records)!.updates.length, 2);
});

void test('共享待办：计划模式等隔离场景不记录也不回放，主聊天的记录不受影响', async t => {
	const { app } = await fixture(t);
	const live = scripted([reply('', [findTasks()]), reply('', [create('核对出处')]), '第一轮完成。']);
	const before = open(app, live.service);
	t.after(() => before.sessions.dispose());
	const id = await before.sessions.createConversation();
	await ask(before.sessions, id, '登记核对任务。');
	const saved = await deliveries(before.store, id);
	assert.equal(saved.length, 1);

	// 计划模式没有交付记录入口：既不沿用主聊天的增量链，也不新增记录。
	const plans = scripted([reply('', [findTasks('TaskCreate', 'find-plan-task')]), reply('', [create('计划里的任务')]), reply('<!-- scribe-plan -->\n# 分步核对\n## 验收条件\n- 复查结论\n<!-- /scribe-plan -->')]);
	const planned = open(app, plans.service, { prepare: (ctx) => { assert.equal(ctx.delivered, undefined, '隔离场景不提供记录入口'); } });
	t.after(() => planned.sessions.dispose());
	await planned.sessions.submit({ conversationId: id, instruction: '列出核对步骤', refs: [], intent: 'plan' }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.deepEqual(await deliveries(planned.store, id), saved, '隔离场景不新增记录');

	// 回到主聊天：仍只按主聊天的记录接续，不带入计划模式那一轮的清单。
	const back = scripted([(request) => {
		assert.equal(lists(request).onUser.length, 0, '计划模式的完整清单不属于主聊天的增量链');
		return reply('完成。');
	}]);
	const main = open(app, back.service);
	t.after(() => main.sessions.dispose());
	await ask(main.sessions, id, '继续。');
});

for (const tracked of [true, false]) void test(`共享待办：发送前失败的请求不算交付，不留下记录（${tracked ? '派发时提交' : '发送前检查后提交'}）`, async t => {
	const { app } = await fixture(t);
	// 先正常登记一项任务，留下一条已交付的增量。
	const seed = scripted([reply('', [findTasks()]), reply('', [create('已有任务')]), '已登记。']);
	const first = open(app, seed.service);
	t.after(() => first.sessions.dispose());
	const id = await first.sessions.createConversation();
	await ask(first.sessions, id, '登记任务。');
	const delivered = await deliveries(first.store, id);
	assert.equal(delivered.length, 1);

	// 下一次提问带着这份清单，却在发送前被拒绝：试组装的内容不入库。
	const live = scripted([reply('不应到达。')], { beforeSendOnly: !tracked });
	const failing = open(app, live.service, { prepare: (ctx) => { ctx.destinationCheck = async () => { throw new Error('发送前权限已变化'); }; } });
	t.after(() => failing.sessions.dispose());
	const failed = await failing.sessions.submit({ conversationId: id, instruction: '核对材料。', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(failed.status, 'failed');
	assert.equal(live.requests.length, 0, '请求没有发出');
	assert.deepEqual(await deliveries(failing.store, id), delivered);

	// 之后的正常运行照常回放，不带入失败那次的任何内容；清单没变就不新增记录。
	const ok = scripted([(request) => {
		assert.equal(lists(request).appended.length, 1);
		assert.deepEqual(lists(request).onUser, []);
		return reply('完成。');
	}], { beforeSendOnly: !tracked });
	const after = open(app, ok.service);
	t.after(() => after.sessions.dispose());
	await ask(after.sessions, id, '核对材料。');
	assert.deepEqual(await deliveries(after.store, id), delivered, '没有新的交付，不新增记录');
});

void test('已交付记录：旧版本可安全跳过，内容无效或超出消息范围的记录被忽略，改写后丢弃其后的记录', async t => {
	const { app } = await fixture(t);
	assert.equal(isMainEntry({ type: 'context-delivery', taskId: 'task', delivery: { bogus: true } }), true);
	assert.equal(isSkippableType('context-delivery'), true, '旧版本可以安全跳过');
	const valid: SavedContextDelivery = { kind: 'tasks', after: 1, reset: true, latest: { tasks: [] } };
	const later: SavedContextDelivery = { kind: 'tasks', after: 2, update: { after: 2, section: { tag: 'reference-material', text: 'Shared task list update {}' } },
		latest: { tasks: [] } };
	const model = { providerId: 'p', model: 'm' };
	const task = createTask({ conversationId: 'chat', instruction: '整理资料。', refs: [] });
	const store = createConversationStore(join((app.vault.adapter as FileSystemAdapter).getBasePath(), 'transcripts'));
	await store.append('chat', [
		{ type: 'start', task, model },
		{ type: 'messages', taskId: task.id, messages: [{ role: 'user', content: '整理资料。' }, { role: 'assistant', id: `assistant:${task.id}:1`, content: '继续。' }] },
		{ type: 'context-delivery', taskId: task.id, delivery: { kind: 'tasks', after: 1, updates: [], latest: { tasks: 'bad' } } as unknown as SavedContextDelivery },
		// 清单里混进空值：读回时整条跳过，之后的增量计算不会读到 task.id 崩溃。
		{ type: 'context-delivery', taskId: task.id, delivery: { kind: 'tasks', after: 1, reset: true, latest: { tasks: [null] } } as unknown as SavedContextDelivery },
		{ type: 'context-delivery', taskId: task.id, delivery: { ...valid, after: 9 } },
		{ type: 'context-delivery', taskId: task.id, delivery: valid },
		{ type: 'context-delivery', taskId: task.id, delivery: later },
	]);
	assert.deepEqual((await store.load('chat')).runs[0]!.deliveries, [valid, later], '内容无效或超出已保存范围的记录被忽略');
	await store.replaceFrom('chat', task.id, [{ type: 'start', task: createTask({ conversationId: 'chat', instruction: '重新整理。', refs: [] }), model }], `assistant:${task.id}:1`);
	assert.deepEqual((await store.load('chat')).runs[0]!.deliveries, [valid], '改写点之后的记录不再生效');
});

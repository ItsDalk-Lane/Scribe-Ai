import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createContextBuilder } from '../../orchestration/context/contextBuilder';
import { createRunContext } from '../../orchestration/runContext';
import type { ChatTask } from '../../orchestration/storage/chatTasks';
import type { RunChatTasks, Task, ToolContext } from '../../types';
import { chatTaskTools } from '../chatTaskTools';
import { createToolExecutor } from '../executor';
import { createToolRegistry } from '..';

function fixture() {
	const registry = createToolRegistry([chatTaskTools]);
	const executor = createToolExecutor(registry);
	const history: unknown[] = [];
	const task = { id: '8', subject: '核对引用', description: '核对每个引用的出处', status: 'pending' as const, blockedBy: [], blocks: [] };
	const chatTasks: RunChatTasks = {
		list: async () => [{ id: 1, tasks: [{ ...task, id: '3' }] }, { id: 2, tasks: [task] }],
		get: async (id) => ({ ...task, id }),
		create: async (input) => { history.push(input); return task; },
		update: async (input) => { history.push(input); return task; },
	};
	const create = async (intent?: 'plan' | 'review', side = false, enabled = true) => {
		const task: Task = { id: 'run', request: { conversationId: 'chat', instruction: '核对引用', refs: [], intent },
			status: 'running', createdAt: 0, updatedAt: 0 };
		const run = await createRunContext(task, { cwd: process.cwd(), signal: new AbortController().signal,
			model: { providerId: 'p', model: 'm' }, observer: {} }, 'vault-config', () => enabled, side);
		return { ...run, chatTasks };
	};
	const execute = (ctx: Awaited<ReturnType<typeof create>>, name: string, input: unknown) =>
		executor.execute({ id: 'call', name, input }, { ...ctx, app: {} as ToolContext['app'], approve: () => assert.fail('不应发起审批') });
	return { create, execute, builder: createContextBuilder(registry), history };
}

void test('chat checklist tools expose the latest batch, use the bound chat, and validate fields before mutation', async () => {
	const { create, execute, builder, history } = fixture();
	const run = await create();
	const request = await builder.build(run, [], 100_000);
	assert.deepEqual(request.tools.map(({ name }) => name).sort(), ['TaskCreate', 'TaskList', 'TaskUpdate']);
	assert.match(request.system ?? '', /simple questions directly/u);
	const list = JSON.parse((await execute(run, 'TaskList', {})).content) as { batch: number; tasks: { id: string; description?: string }[] };
	assert.equal(list.batch, 2);
	assert.deepEqual(list.tasks.map(({ id }) => id), ['8']);
	assert.ok(!list.tasks[0]!.description);
	assert.match((await execute(run, 'TaskList', { taskId: '8' })).content, /核对每个引用/u);
	const item = { subject: '核对引用', description: '逐条核对', blockedBy: ['3'] };
	assert.equal((await execute(run, 'TaskCreate', { ...item, i: '整理步骤' })).isError, false);
	assert.equal((await execute(run, 'TaskUpdate', { taskId: '8', status: 'in_progress' })).isError, false);
	assert.equal((await execute(run, 'TaskUpdate', { taskId: '8', status: 'completed' })).isError, false);
	assert.equal((await execute(run, 'TaskUpdate', { taskId: '8', status: 'deleted' })).content, '{"id":"8","deleted":true}');
	for (const input of [{ taskId: '8' }, { taskId: '8', status: 'stopped' }, { taskId: '8', status: 'deleted', subject: '冲突' },
		{ taskId: '8', addBlocks: [8] }, { taskId: '8', owner: 'another' }, { taskId: '8', description: '  ' }]) {
		assert.equal((await execute(run, 'TaskUpdate', input)).isError, true);
	}
	assert.equal((await execute(run, 'TaskCreate', { ...item, conversationId: 'elsewhere' })).isError, true);
	assert.equal((await execute(run, 'TaskList', { taskId: 8 })).isError, true);
	assert.equal(history.length, 4);
});

void test('清单与详情保持原有字段顺序，未设置的可选字段不进入回执', async () => {
	const { create, execute } = fixture();
	const run = await create();
	run.chatTasks.list = async () => [];
	assert.equal((await execute(run, 'TaskList', {})).content, '{"tasks":[]}');
	const item = await run.chatTasks.get('8');
	run.chatTasks.list = async () => [{ id: 2, tasks: [{ ...item, planRunId: 'plan' }] }];
	assert.equal((await execute(run, 'TaskList', { intent: '核对清单' })).content,
		'{"batch":2,"tasks":[{"id":"8","subject":"核对引用","status":"pending","blockedBy":[],"blocks":[],"awaitingPlanApproval":true}]}');
	run.chatTasks.get = async () => ({ ...item, status: 'in_progress', owner: 'writer', activeForm: '核对中' });
	assert.equal((await execute(run, 'TaskList', { taskId: '8' })).content,
		'{"id":"8","subject":"核对引用","status":"in_progress","owner":"writer","blockedBy":[],"blocks":[],"description":"核对每个引用的出处","activeForm":"核对中"}');
});

void test('plan uses the same checklist definitions while enforcing drafting-only access, and review or disabled tools cannot access the checklist', async () => {
	const { create, execute, builder, history } = fixture();
	const plan = await create('plan');
	const planned = await builder.build(plan, [], 100_000);
	const regular = await builder.build(await create(), [], 100_000);
	assert.deepEqual(planned.tools, regular.tools);
	for (const status of ['in_progress', 'completed']) {
		assert.equal((await execute(plan, 'TaskUpdate', { taskId: '8', status })).isError, true);
	}
	assert.equal((await execute(plan, 'TaskCreate', { subject: '写草案', description: '确定验收条件' })).isError, false);
	assert.equal((await execute(plan, 'TaskUpdate', { taskId: '8', addBlockedBy: ['3'] })).isError, false);
	for (const run of [await create('review'), await create(undefined, false, false)]) {
		assert.deepEqual((await builder.build(run, [], 100_000)).tools, []);
		assert.equal((await execute(run, 'TaskList', {})).isError, true);
		assert.equal((await execute(run, 'TaskUpdate', { taskId: '8', status: 'completed' })).isError, true);
	}
	// 侧聊有自己的清单板，权限按自身执行模式判定，不走只读白名单。
	const side = await create(undefined, true);
	assert.deepEqual((await builder.build(side, [], 100_000)).tools, regular.tools);
	assert.equal((await execute(side, 'TaskList', {})).isError, false);
	assert.equal(history.length, 2);
	assert.deepEqual((await builder.build({ ...plan, chatTasks: undefined }, [], 100_000)).tools, []);
});

void test('清单写操作保留字段顺序、旧可选 undefined、计划删除与回执失败保护', async () => {
	const tools = chatTaskTools();
	assert.deepEqual(tools.map(({ name }) => name), ['TaskList', 'TaskCreate', 'TaskUpdate']);
	const taskCreate = tools.find(({ name }) => name === 'TaskCreate')!;
	const taskUpdate = tools.find(({ name }) => name === 'TaskUpdate')!;
	for (const tool of [taskCreate, taskUpdate]) {
		assert.ok(!('outputSchema' in tool) && !('resultError' in tool) && !('adaptLegacyInput' in tool));
	}
	const { create, execute, history } = fixture();
	const run = await create();
	const detailed: ChatTask = {
		id: '8', subject: '核对引用', description: '逐条核对', status: 'in_progress',
		owner: 'writer', blockedBy: ['3'], blocks: ['9'], planRunId: 'plan', activeForm: '核对中',
	};
	run.chatTasks.create = async (input) => { history.push(input); return detailed; };
	run.chatTasks.update = async (input) => { history.push(input); return detailed; };
	const expectedJson = '{"id":"8","subject":"核对引用","status":"in_progress","owner":"writer","blockedBy":["3"],"blocks":["9"],"awaitingPlanApproval":true,"description":"逐条核对","activeForm":"核对中"}';
	const created = await execute(run, 'TaskCreate', {
		subject: '核对引用', description: '逐条核对', activeForm: undefined, blockedBy: undefined, blocks: undefined,
	});
	assert.equal(created.isError, false);
	assert.equal(created.content, expectedJson);
	assert.deepEqual(history[0], { subject: '核对引用', description: '逐条核对', blockedBy: undefined, blocks: undefined });

	const updated = await execute(run, 'TaskUpdate', {
		taskId: '8', status: 'in_progress', subject: undefined, activeForm: undefined, addBlockedBy: undefined,
	});
	assert.equal(updated.isError, false);
	assert.equal(updated.content, expectedJson);
	assert.deepEqual(history[1], { id: '8', status: 'in_progress' });

	const plan = await create('plan');
	assert.equal((await execute(plan, 'TaskUpdate', { taskId: '8', status: 'pending' })).isError, false);
	assert.match((await execute(plan, 'TaskUpdate', { taskId: '8', status: 'deleted', subject: undefined })).content, /only ID and status to delete a task/u);
	assert.equal((await execute(plan, 'TaskUpdate', { taskId: '8', status: 'deleted' })).content, '{"id":"8","deleted":true}');
	assert.match((await execute(plan, 'TaskUpdate', { taskId: '8', status: 'completed' })).content, /plan requires user confirmation before execution/u);

	const ctx: ToolContext = { ...run, app: {} as ToolContext['app'] };
	assert.throws(() => taskCreate.prepare({ subject: undefined, description: 'ok' }, ctx), /subject must be nonempty text/u);
	assert.throws(() => taskCreate.prepare({ subject: 'ok', description: 'ok', extra: undefined }, ctx), /Unsupported: extra/u);
	assert.throws(() => taskCreate.prepare({ subject: 'ok', description: 'ok', blockedBy: ['  '] }, ctx), /blockedBy must be a list of task IDs/u);
	assert.throws(() => taskUpdate.prepare({ taskId: '8' }, ctx), /Specify fields to change/u);
	const unchanged = await taskUpdate.prepare({ taskId: '8', subject: undefined }, ctx);
	await unchanged.run();
	assert.deepEqual(history.at(-1), { id: '8' });
	assert.throws(() => taskUpdate.prepare({ taskId: '8', status: 'stopped' }, ctx), /Invalid task status/u);
	assert.throws(() => taskUpdate.prepare({ taskId: '8', owner: undefined }, ctx), /Unsupported: owner/u);
	assert.throws(() => taskUpdate.prepare({ taskId: '8', addBlocks: ['  '] }, ctx), /addBlocks must be a list of task IDs/u);
	const reviewCtx: ToolContext = { ...await create('review'), app: {} as ToolContext['app'] };
	assert.throws(() => taskCreate.prepare({ subject: 'ok', description: 'ok' }, reviewCtx), /Chat task list unavailable/u);
	assert.throws(() => taskUpdate.prepare({ taskId: '8', status: 'pending' }, { ...ctx, chatTasks: undefined }), /Chat task list unavailable/u);

	let createCalls = 0;
	const brokenCreateCtx: ToolContext = {
		...ctx,
		chatTasks: {
			...run.chatTasks,
			create: async () => {
				createCalls++;
				return { id: '8', subject: 'secret-leak', status: 'broken' } as unknown as ChatTask;
			},
		},
	};
	const badCreate = await taskCreate.prepare({ subject: '核对引用', description: '逐条核对' }, brokenCreateCtx);
	await assert.rejects(async () => badCreate.run(), (error: unknown) => {
		assert.ok(error instanceof Error && 'code' in error);
		assert.equal(error.code, 'task-result-processing-failed');
		assert.match(error.message, /do not repeat/u);
		assert.doesNotMatch(error.message, /secret-leak/u);
		return true;
	});
	assert.equal(createCalls, 1);

	let updateCalls = 0;
	const failingUpdateCtx: ToolContext = {
		...ctx,
		chatTasks: {
			...run.chatTasks,
			update: async () => {
				updateCalls++;
				if (updateCalls === 1) throw new Error('任务依赖成环。');
				return { id: '8', subject: 'secret-update', status: 'broken' } as unknown as ChatTask;
			},
		},
	};
	const firstUpdate = await taskUpdate.prepare({ taskId: '8', status: 'in_progress' }, failingUpdateCtx);
	await assert.rejects(async () => firstUpdate.run(), /任务依赖成环/u);
	const secondUpdate = await taskUpdate.prepare({ taskId: '8', status: 'in_progress' }, failingUpdateCtx);
	await assert.rejects(async () => secondUpdate.run(), (error: unknown) => {
		assert.ok(error instanceof Error && 'code' in error);
		assert.equal(error.code, 'task-result-processing-failed');
		assert.match(error.message, /do not repeat/u);
		assert.doesNotMatch(error.message, /secret-update/u);
		return true;
	});
	assert.equal(updateCalls, 2);
});

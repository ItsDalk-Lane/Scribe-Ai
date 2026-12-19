import assert from 'node:assert/strict';
import { syncBuiltinESMExports } from 'node:module';
import fs, { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createContextBuilder } from '../../orchestration/context/contextBuilder';
import { createLongTermMemory } from '../../orchestration/context/longTermMemory';
import { createRunContext } from '../../orchestration/runContext';
import type { ChatTask } from '../../orchestration/storage/chatTasks';
import { initializeLocalState } from '../../orchestration/storage/localState';
import { scribeDataPaths } from '../../orchestration/storage/paths';
import { testSecretStorage } from '../../orchestration/tests/testSecretStorage';
import type { RunChatTasks, Task, ToolApproval, ToolContext } from '../../types';
import { chatTaskTools } from '../chatTaskTools';
import { createToolExecutor } from '../executor';
import { memoryTools } from '../memoryTools';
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

void test('长期记忆写操作保留异步拒绝、只读门禁顺序、强制审批、并发复核与回执保护', async (t) => {
	const tools = memoryTools();
	assert.deepEqual(tools.map(({ name }) => name), ['SearchChatHistory', 'MemoryRead', 'MemorySave', 'MemoryRemove']);
	const saveTool = tools.find(({ name }) => name === 'MemorySave')!;
	const removeTool = tools.find(({ name }) => name === 'MemoryRemove')!;
	for (const tool of [saveTool, removeTool]) {
		assert.ok(!('outputSchema' in tool) && !('resultError' in tool) && !('asyncPreparation' in tool) && !('beforeValidate' in tool));
	}

	const root = await realpath(await mkdtemp(join(tmpdir(), 'scribe-memory-write-')));
	t.after(() => rm(root, { recursive: true, force: true }));
	const paths = scribeDataPaths(root);
	await mkdir(paths.root);
	const state = await initializeLocalState(paths.state, {
		secretStorage: testSecretStorage(), loadLocalStorage: () => null, saveLocalStorage: () => {},
	}, []);
	await state.saveMemoryEnabled(true);
	const memory = createLongTermMemory(root, state);

	const makeCtx = async (intent?: 'plan' | 'review', mode?: 'ask' | 'auto-review' | 'full-access'): Promise<ToolContext> => {
		const task: Task = { id: 'run', request: { conversationId: 'chat', instruction: '记忆测试', refs: [], intent },
			status: 'running', createdAt: 0, updatedAt: 0 };
		const run = await createRunContext(task, { cwd: root, signal: new AbortController().signal,
			model: { providerId: 'p', model: 'm' }, observer: {} }, 'vault-config', () => true, false, mode);
		return { ...run, app: {} as ToolContext['app'], memory };
	};

	const ctx = await makeCtx(undefined, 'auto-review');
	const planCtx = await makeCtx('plan');
	const reviewCtx = await makeCtx('review');

	// prepare 必须是异步拒绝，且只读门禁先于参数校验执行。
	for (const readonlyCtx of [planCtx, reviewCtx]) {
		const savePromise = saveTool.prepare(null, readonlyCtx);
		assert.ok(savePromise instanceof Promise);
		await assert.rejects(savePromise, /Read-only/u);
		const removePromise = removeTool.prepare({ unknown: 1 }, readonlyCtx);
		assert.ok(removePromise instanceof Promise);
		await assert.rejects(removePromise, /Read-only/u);
	}
	const invalidSave = saveTool.prepare({ topic: 'style', summary: '偏好', content: '正文', extra: 'x' }, ctx);
	assert.ok(invalidSave instanceof Promise);
	await assert.rejects(invalidSave, /Unsupported: extra/u);
	const missingTopic = removeTool.prepare({ topic: 123 }, ctx);
	assert.ok(missingTopic instanceof Promise);
	await assert.rejects(missingTopic, /topic must be nonempty text/u);
	const subagentSave = saveTool.prepare({ topic: 'style', summary: '偏好', content: '简洁' }, { ...ctx, subagentId: 'child' });
	assert.ok(subagentSave instanceof Promise);
	await assert.rejects(subagentSave, /Long-term memory unavailable/u);
	await assert.rejects(async () => removeTool.prepare({ topic: 'missing' }, ctx), /Memory topic not found/u);

	const executor = createToolExecutor(createToolRegistry([memoryTools]));
	const previews: ToolApproval[] = [];
	const createResult = await executor.execute(
		{ id: 'save-1', name: 'MemorySave', input: { topic: 'style', summary: '写作偏好', content: '使用短句。' } },
		{ ...ctx, approve: async (preview) => { previews.push(preview); return true; } },
	);
	assert.equal(createResult.isError, false, createResult.content);
	assert.equal(createResult.content, 'Saved topic: style');
	assert.ok(previews[0]);
	assert.deepEqual(previews[0], { title: 'Save long-term memory', target: 'style', humanRequired: true, after: '写作偏好\n\n使用短句。' });
	assert.equal('before' in previews[0], false);

	const staleUpdate = await saveTool.prepare({ topic: 'style', summary: '新版摘要', content: '新版正文。' }, ctx);
	assert.deepEqual(staleUpdate.approval, {
		title: 'Update long-term memory', target: 'style', humanRequired: true,
		before: '写作偏好\n\n使用短句。', after: '新版摘要\n\n新版正文。',
	});
	const staleRemove = await removeTool.prepare({ topic: 'style' }, ctx);
	assert.deepEqual(staleRemove.approval, {
		title: 'Remove long-term memory', target: 'style',
		before: '写作偏好\n\n使用短句。', after: '', humanRequired: true,
	});
	// 并发改写后，旧 prepare 的保存和移除都须被 prior 复核拒绝，并保留原始业务报错。
	const current = await memory.read('style');
	assert.ok(current);
	await memory.save('style', '并发摘要', '并发正文。', current);
	await assert.rejects(async () => staleUpdate.run(), /changed/u);
	await assert.rejects(async () => staleRemove.run(), /changed/u);

	const removeResult = await executor.execute(
		{ id: 'rm-1', name: 'MemoryRemove', input: { topic: 'style' } },
		{ ...ctx, approve: async (preview) => { previews.push(preview); return true; } },
	);
	assert.equal(removeResult.isError, false, removeResult.content);
	assert.equal(removeResult.content, 'Removed topic: style');
	assert.deepEqual(previews[1], {
		title: 'Remove long-term memory', target: 'style',
		before: '并发摘要\n\n并发正文。', after: '', humanRequired: true,
	});
	assert.equal(await memory.read('style'), undefined);

	// 写成功后回执处理失败须返回 memory-result-processing-failed，避免盲重试且不泄漏内容。
	let saveCount = 0;
	const brokenMemoryCtx: ToolContext = {
		...ctx,
		memory: {
			...memory,
			prepareSave: () => ({ summary: '摘要', content: '正文', commit: async () => {
				saveCount++;
				return { topic: 'secret-topic' } as unknown as Awaited<ReturnType<typeof memory.save>>;
			} }),
		},
	};
	const preparedBroken = await saveTool.prepare({ topic: 'style', summary: '摘要', content: '正文' }, brokenMemoryCtx);
	await assert.rejects(async () => preparedBroken.run(), (error: unknown) => {
		assert.ok(error instanceof Error && 'code' in error);
		assert.equal(error.code, 'memory-result-processing-failed');
		assert.match(error.message, /do not repeat/u);
		assert.doesNotMatch(error.message, /secret-topic/u);
		return true;
	});
	assert.equal(saveCount, 1);
});

void test('记忆发布前撤权或取消不落盘，发布后登记失败仍保留提交事实', async t => {
	const root = await realpath(await mkdtemp(join(tmpdir(), 'scribe-memory-commit-')));
	t.after(() => rm(root, { recursive: true, force: true }));
	const paths = scribeDataPaths(root);
	await mkdir(paths.root);
	const state = await initializeLocalState(paths.state, {
		secretStorage: testSecretStorage(), loadLocalStorage: () => null, saveLocalStorage: () => {},
	}, []);
	await state.saveMemoryEnabled(true);
	const memory = createLongTermMemory(root, state);
	const executor = createToolExecutor(createToolRegistry([memoryTools]));
	const task: Task = { id: 'run', request: { conversationId: 'chat', instruction: '记忆', refs: [] },
		status: 'running', createdAt: 0, updatedAt: 0 };
	for (const mode of ['disable', 'abort', 'feature', 'save', 'overwrite', 'remove', 'committed']) {
		const controller = new AbortController();
		let enabled = true, hit = false, started = false;
		const run = await createRunContext(task, { cwd: root, signal: controller.signal,
			model: { providerId: 'p', model: 'm' }, observer: {} }, 'vault-config', () => enabled, false, 'ask');
		const previousVersion = memory.version();
		const { open, rename } = fs;
		const published = t.mock.method(fs, 'rename', async (...args: Parameters<typeof rename>) => {
			await rename(...args);
			if (mode === 'committed' && String(args[1]).startsWith(paths.memory)) controller.abort();
		});
		const hook = t.mock.method(fs, 'open', async (...args: Parameters<typeof open>) => {
			const file = await open(...args);
			if (started && String(args[0]).startsWith(paths.memory)) {
				if (mode === 'remove') { hit = true; enabled = false; }
				if (args[1] === 'wx') {
					const sync = file.sync.bind(file);
					file.sync = async () => {
						await sync();
						hit = true;
						if (mode === 'abort') controller.abort();
						else if (mode === 'feature') await state.saveMemoryEnabled(false);
						else if (mode !== 'save' && mode !== 'committed') enabled = false;
					};
				}
			}
			return file;
		});
		syncBuiltinESMExports();
		try {
			const input = mode === 'remove' ? { topic: 'test' } : { topic: 'test', summary: 'test', content: mode };
			const result = await executor.execute({ id: mode, name: mode === 'remove' ? 'MemoryRemove' : 'MemorySave', input },
				{ ...run, memory, app: {} as ToolContext['app'], approve: async () => true, recordAudit: async event => {
					if (event.kind !== 'tool') return;
					if (event.phase === 'start') started = true;
					else if (mode === 'save') throw new Error('audit fault');
				} });
			assert.ok(hit, mode);
			const committed = mode === 'save' || mode === 'committed';
			assert.equal(result.isError, !committed, result.content);
			if (committed) {
				assert.equal(memory.version(), previousVersion + 1);
				assert.deepEqual(result.execution?.progress, { kind: 'memory', action: 'saved' });
				if (mode === 'save') assert.deepEqual(result.execution?.completionIssues, ['tool-audit-end']);
				else assert.ok(controller.signal.aborted);
			} else assert.equal(result.execution?.progress, undefined);
		} finally { hook.mock.restore(); published.mock.restore(); syncBuiltinESMExports(); }
		if (mode === 'feature') await state.saveMemoryEnabled(true);
		assert.equal((await createLongTermMemory(root, state).read('test'))?.content,
			['abort', 'disable', 'feature'].includes(mode) ? undefined : mode === 'committed' ? mode : 'save');
	}
});

void test('记忆保存和移除会在旧值句柄关闭后核对文件版本', async t => {
	const root = await realpath(await mkdtemp(join(tmpdir(), 'scribe-memory-conflict-')));
	t.after(() => rm(root, { recursive: true, force: true }));
	const paths = scribeDataPaths(root);
	await mkdir(paths.root);
	const state = await initializeLocalState(paths.state, {
		secretStorage: testSecretStorage(), loadLocalStorage: () => null, saveLocalStorage: () => {},
	}, []);
	await state.saveMemoryEnabled(true);
	const memory = createLongTermMemory(root, state);
	for (const action of ['save', 'remove']) for (const replace of [true, false]) {
		const topic = action + (replace ? '-replace' : '-overwrite');
		await memory.save(topic, 'summary', 'original');
		const expected = await memory.read(topic);
		const path = join(paths.memory, state.memoryScope, topic + '.txt');
		const other = (await fs.readFile(path, 'utf8')).replace('original', 'another writer');
		let final = action === 'remove', injected = false;
		const open = fs.open;
		const hook = t.mock.method(fs, 'open', async (...args: Parameters<typeof open>) => {
			const file = await open(...args);
			if (args[1] === 'wx') final = true;
			if (args[0] === path && final && !injected) {
				const close = file.close.bind(file);
				file.close = async () => {
					injected = true;
					if (replace) await fs.rename(path, path + '.old');
					await fs.writeFile(path, other);
					await close();
				};
			}
			return file;
		});
		syncBuiltinESMExports();
		try {
			await assert.rejects(action === 'save' ? memory.save(topic, 'new', 'mine', expected)
				: memory.remove(topic, expected), /memory changed/u);
			assert.ok(injected);
			assert.equal((await createLongTermMemory(root, state).read(topic))?.content, 'another writer');
		} finally { hook.mock.restore(); syncBuiltinESMExports(); }
	}
});

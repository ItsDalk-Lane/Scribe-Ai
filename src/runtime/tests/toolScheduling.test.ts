import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { reportGoalToolName } from '../../interaction/chatGoal';
import { createRunContext } from '../../orchestration/runContext';
import { createTask } from '../../orchestration/taskManager';
import { createToolRegistry } from '../../tools';
import { defineTool, objectSchema, textOutput } from '../../tools/defineTool';
import { deferredInvokeName, deferredSearchName, deferredTools } from '../../tools/deferredTools';
import { createToolExecutor } from '../../tools/executor';
import { goalTools } from '../../tools/goalTool';
import { planTools } from '../../tools/planTools';
import { readTools } from '../../tools/readTools';
import { skillTools } from '../../tools/skillTools';
import { ToolError } from '../../tools/toolErrors';
import type { ConversationAudit, RunContext, ToolCall, ToolContext, ToolDefinition, ToolExecutor, ToolResult } from '../../types';
import { createRunState } from '../runState';
import { createToolCoordinator } from '../toolCoordinator';
import { fixture } from './agentFixture';

const readCall = (path: string, id = path): ToolCall => ({ id, name: 'Read', input: { file_path: path } });
const searchCall = (id: string, query: string): ToolCall => ({ id, name: deferredSearchName, input: { query } });

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>(release => { resolve = release; });
	return { promise, resolve };
}

async function collect(coordinator: ReturnType<typeof createToolCoordinator>, ctx: RunContext, pendingCalls: ToolCall[], approve?: ToolContext['approve']) {
	const out: Array<{ call: ToolCall; result: ToolResult; group?: number; skipped?: boolean }> = [];
	for await (const item of coordinator.runCalls({ ...createRunState(ctx), pendingCalls }, ctx, approve)) out.push(item);
	return out;
}

function trackUnhandledRejections(t: TestContext) {
	const rejected: unknown[] = [];
	const onUnhandled = (reason: unknown) => {
		rejected.push(reason);
	};
	process.on('unhandledRejection', onUnhandled);
	t.after(() => {
		process.off('unhandledRejection', onUnhandled);
	});
	return rejected;
}

async function createBaseRun(t: TestContext, overrides: Partial<RunContext> = {}, signal = new AbortController().signal) {
	const { app, cwd } = await fixture(t);
	const task = createTask({ conversationId: 'tool-scheduling', instruction: '验证并发调度行为', refs: [] });
	const base = await createRunContext(task, {
		cwd,
		model: { providerId: 'local-mock', model: 'local-mock' },
		signal,
		observer: {},
	}, app.vault.configDir, () => true, false, 'full-access');
	return { app, cwd, ctx: { ...base, ...overrides } };
}

function makeReadOnlyTool(name: string, onRun: (input: { target: string; secret?: string }, ctx: ToolContext) => Promise<string> | string): ToolDefinition {
	return defineTool({
		name,
		description: 'Inspect a local read-only target for scheduling tests.',
		inputSchema: objectSchema({
			target: { type: 'string', description: 'Target identifier to inspect.' },
			secret: { type: 'string', description: 'Optional sensitive token that must not leak.' },
		}, ['target']),
		...textOutput,
		isReadOnly: true,
		concurrentSafe: true,
		effects: ['file-read'],
		prepare(input, ctx) {
			return {
				resourceKeys: [`item:${input.target}`],
				run: () => onRun(input, ctx),
			};
		},
	});
}

void test('并发与串行检索对计划、目标、权限、按需通道及审计的处理一致', { timeout: 8000 }, async t => {
	const { app, cwd, ctx: base } = await createBaseRun(t);
	const file = 'note.md';
	await writeFile(join(cwd, file), '正文内容');
	Object.assign(app.vault, {
		getFileByPath: (path: string) => path === file ? { path } : null,
		readBinary: () => readFile(join(cwd, file)),
	});
	const blockedTools = new Set<string>();
	const audits: ConversationAudit[] = [];

	const registry = createToolRegistry([
		readTools,
		planTools,
		goalTools,
		skillTools,
		deferredTools(() => registry.all()),
	]);
	const executor = createToolExecutor(registry);
	const runCtx: RunContext = {
		...base,
		plan: {
			path: 'plan.md',
			canEnter: () => true,
			enter: async () => '已进入计划模式。',
			read: async () => undefined,
			submit: async () => '已提交计划。',
		},
		goalReport: { criterionCount: 2, recorded: () => false },
		skillRun: {
			canUse: (name: string) => name === 'list_skills',
			list: () => [],
		} as unknown as RunContext['skillRun'],
		recordAudit: async row => { audits.push(row); },
		permissions: {
			...base.permissions,
			canCallTool: tool => base.permissions.canCallTool(tool) && !blockedTools.has(tool.name),
		},
	};
	const coordinator = createToolCoordinator(app, executor, () => 4);

	const runBatch = (calls: ToolCall[]) => collect(coordinator, runCtx, calls, async () => true);

	// 单次串行路径检索 plan / goalReport / 按需技能工具。
	const serialPlan = await runBatch([searchCall('s-plan', 'EnterPlanMode')]);
	const serialGoal = await runBatch([searchCall('s-goal', reportGoalToolName)]);
	const serialSkill = await runBatch([searchCall('s-skill', 'list_skills')]);
	assert.equal(serialPlan[0]!.group, undefined);
	assert.match(serialPlan[0]!.result.content, /EnterPlanMode/u);
	assert.match(serialGoal[0]!.result.content, new RegExp(reportGoalToolName, 'u'));
	assert.match(serialSkill[0]!.result.content, /list_skills/u);
	assert.match(serialSkill[0]!.result.content, /"inputSchema"/u, '允许 call_tool 时按需工具应返回完整 schema');

	// 并发只读路径与串行路径产出必须完全一致，且同样写入工具起止审计。
	audits.length = 0;
	const concurrent = await runBatch([
		searchCall('c-plan', 'EnterPlanMode'),
		searchCall('c-goal', reportGoalToolName),
		searchCall('c-skill', 'list_skills'),
		readCall(file, 'c-read'),
	]);
	assert.equal(concurrent.length, 4);
	assert.ok(concurrent.every(item => item.group !== undefined), '只读与 search_tools 应在同一并发组内执行');
	assert.equal(concurrent[0]!.result.content, serialPlan[0]!.result.content);
	assert.equal(concurrent[1]!.result.content, serialGoal[0]!.result.content);
	assert.equal(concurrent[2]!.result.content, serialSkill[0]!.result.content);
	assert.equal(concurrent[3]!.result.isError, false);
	const toolAudits = audits.filter((row): row is Extract<ConversationAudit, { kind: 'tool' }> => row.kind === 'tool');
	for (const id of ['c-plan', 'c-goal', 'c-skill', 'c-read']) {
		assert.ok(toolAudits.some(row => row.callId === id && row.phase === 'start'), `缺少 ${id} 的开始审计`);
		assert.ok(toolAudits.some(row => row.callId === id && row.phase === 'end' && row.ok === true), `缺少 ${id} 的结束审计`);
	}

	// 动态权限收紧后，单次与并发检索立即反映新权限；call_tool 通道始终走串行屏障。
	blockedTools.add('EnterPlanMode');
	blockedTools.add(deferredInvokeName);
	const serialRestricted = await runBatch([searchCall('sr-plan', 'EnterPlanMode')]);
	const serialNoChannel = await runBatch([searchCall('sr-skill', 'list_skills')]);
	const concurrentRestricted = await runBatch([
		searchCall('cr-plan', 'EnterPlanMode'),
		searchCall('cr-skill', 'list_skills'),
	]);
	assert.equal(concurrentRestricted[0]!.result.content, serialRestricted[0]!.result.content);
	assert.doesNotMatch(concurrentRestricted[0]!.result.content, /EnterPlanMode/u);
	assert.equal(concurrentRestricted[1]!.result.content, serialNoChannel[0]!.result.content);
	assert.match(concurrentRestricted[1]!.result.content, /"direct":true/u, '禁用 call_tool 后按需工具不再走通道 schema');

	blockedTools.delete(deferredInvokeName);
	const channelBatch = await runBatch([
		searchCall('before-channel', 'list_skills'),
		{ id: 'via-channel', name: deferredInvokeName, input: { name: 'list_skills', arguments: {} } },
		readCall(file, 'after-channel'),
	]);
	assert.equal(channelBatch[1]!.group, undefined, 'call_tool 按需通道不得进入并发组');
});

void test('并发查询可以读取附件报告和批注并写入审计，同时隔离写入与审批入口', async t => {
	const seen: { concurrent?: ToolContext; serial?: ToolContext } = {};
	const readTool = makeReadOnlyTool('InspectContext', async (input, ctx) => {
		const report = ctx.attachmentReports?.get('attachment-report:0') ?? '缺失报告';
		const note = await ctx.readNoteAnnotations?.('demo.md', '正文') ?? '缺失批注';
		if (input.target === 'serial') seen.serial = ctx;
		else seen.concurrent = ctx;
		return `${input.target}|${report}|${note}`;
	});
	const registry = createToolRegistry([() => [readTool]]);
	const executor = createToolExecutor(registry);
	const audits: ConversationAudit[] = [];
	const attachmentReports = new Map([['attachment-report:0', '附件解析摘要']]);
	const readNoteAnnotations: NonNullable<RunContext['readNoteAnnotations']> = async () => '批注内容';
	const plan: NonNullable<RunContext['plan']> = {
		path: 'plan.md',
		canEnter: () => true,
		enter: async () => 'ok',
		read: async () => undefined,
		submit: async () => 'ok',
	};
	const { app, ctx } = await createBaseRun(t, {
		plan,
		attachmentReports,
		readNoteAnnotations,
		recordAudit: async row => { audits.push(row); },
		recordFileChange: async () => { throw new Error('并发只读不应获得写盘回执记录器'); },
		recordRollback: async () => { throw new Error('并发只读不应获得回滚记录器'); },
	});
	const coordinator = createToolCoordinator(app, executor, () => 4);

	const inspect = (id: string, target: string) => ({ id, name: 'InspectContext', input: { target } });
	const serialOut = await collect(coordinator, ctx, [inspect('s1', 'serial')], async () => true);
	const concurrentOut = await collect(coordinator, ctx, [inspect('c1', 'alpha'), inspect('c2', 'beta')], async () => true);
	assert.equal(serialOut[0]!.group, undefined);
	assert.equal(serialOut[0]!.result.content, 'serial|附件解析摘要|批注内容');
	assert.equal(concurrentOut[0]!.result.content, 'alpha|附件解析摘要|批注内容');
	assert.equal(concurrentOut[1]!.result.content, 'beta|附件解析摘要|批注内容');
	assert.ok(concurrentOut[0]!.group !== undefined && concurrentOut[0]!.group === concurrentOut[1]!.group);

	assert.equal(seen.concurrent?.plan, plan);
	assert.equal(seen.concurrent?.attachmentReports, attachmentReports);
	assert.equal(seen.concurrent?.readNoteAnnotations, readNoteAnnotations);
	assert.equal(seen.concurrent?.recordAudit, ctx.recordAudit);

	// 并发上下文必须保留只读约束，不能暴露审批、写盘、回滚或提问能力。
	assert.equal(seen.concurrent?.approve, undefined);
	assert.equal(seen.concurrent?.recordApproval, undefined);
	assert.equal(seen.concurrent?.saveApprovalMode, undefined);
	assert.equal(seen.concurrent?.askUser, undefined);
	assert.equal(seen.concurrent?.recordFileChange, undefined);
	assert.equal(seen.concurrent?.recordRollback, undefined);
	assert.equal(seen.concurrent?.recordRequest, undefined);
	assert.equal(seen.concurrent?.beforeFileCommit, undefined);
	assert.ok(audits.some(row => row.kind === 'tool' && row.callId === 'c1' && row.phase === 'end' && row.ok === true));
});

void test('并发队首异步拒绝与同步抛错不悬挂、不漏配对、无未处理拒绝且错误不泄漏输入', { timeout: 8000 }, async t => {
	const unhandled = trackUnhandledRejections(t);
	const audits: ConversationAudit[] = [];
	const workEvents: boolean[] = [];
	const { app, ctx } = await createBaseRun(t, {
		recordAudit: async row => { audits.push(row); },
		observer: { onWork: (_id, active) => { workEvents.push(active); } },
	});

	const releaseSlow = deferred();
	t.after(() => releaseSlow.resolve());
	const started: string[] = [];

	const executor: ToolExecutor = {
		concurrentCall: () => true,
		prepareConcurrentGroup: async calls => calls.map(call => () => {
			started.push(call.id);
			if (call.id === 'head-reject') {
				return Promise.reject(new Error('失败详情包含敏感输入 secret-head-reject'));
			}
			if (call.id === 'head-sync-throw') {
				// eslint-disable-next-line @typescript-eslint/only-throw-error -- 刻意抛出非 Error 对象以验证兜底与不泄漏输入。
				throw { leaked: 'secret-sync-throw', input: call.input };
			}
			if (call.id === 'mid-proxy-throw') {
				// eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- 刻意以异常 Proxy 拒绝以验证兜底安全。
				return Promise.reject(new Proxy({}, {
					getPrototypeOf() { throw new Error('secret-proxy-trap'); },
				}));
			}
			if (call.id === 'slow-head') {
				return releaseSlow.promise.then(() => ({ callId: call.id, isError: false, content: '慢队首完成' }));
			}
			if (call.id === 'refill-ok') {
				releaseSlow.resolve();
			}
			return Promise.resolve({ callId: call.id, isError: false, content: `完成:${call.id}` });
		}),
		execute: async call => ({ callId: call.id, isError: false, content: `串行:${call.id}` }),
	};

	const coordinator = createToolCoordinator(app, executor, () => 2);

	// 场景 1：队首异步拒绝，不触发 Promise.race([]) 悬挂，保序配对且不泄漏输入。
	const batch1Calls: ToolCall[] = [
		{ id: 'head-reject', name: 'Read', input: { file_path: 'a.md', token: 'secret-head-reject' } },
		{ id: 'tail-ok', name: 'Read', input: { file_path: 'b.md' } },
	];
	const batch1 = await collect(coordinator, ctx, batch1Calls);
	assert.deepEqual(batch1.map(x => [x.call.id, x.result.isError]), [['head-reject', true], ['tail-ok', false]]);
	assert.doesNotMatch(batch1[0]!.result.content, /secret-head-reject/u);
	assert.equal(batch1[0]!.result.content, 'Tool execution failed.');
	assert.equal(workEvents.at(-1), false);

	// 场景 2：队首同步抛错（非 Error 对象），不泄漏输入且工作状态正确归零。
	const batch2Calls: ToolCall[] = [
		{ id: 'head-sync-throw', name: 'Read', input: { file_path: 'c.md', token: 'secret-sync-throw' } },
		{ id: 'after-sync-ok', name: 'Read', input: { file_path: 'd.md' } },
	];
	const batch2 = await collect(coordinator, ctx, batch2Calls);
	assert.deepEqual(batch2.map(x => [x.call.id, x.result.isError]), [['head-sync-throw', true], ['after-sync-ok', false]]);
	assert.doesNotMatch(batch2[0]!.result.content, /secret-sync-throw/u);
	assert.equal(workEvents.at(-1), false);

	// 场景 3：慢队首在飞期间第二项抛出 hostile Proxy，槽位仍能滑动补位第三项并按原顺序交付。
	started.length = 0;
	const batch3Calls: ToolCall[] = [
		{ id: 'slow-head', name: 'Read', input: { file_path: 'e.md' } },
		{ id: 'mid-proxy-throw', name: 'Read', input: { file_path: 'f.md', token: 'secret-proxy-trap' } },
		{ id: 'refill-ok', name: 'Read', input: { file_path: 'g.md' } },
	];
	const batch3 = await collect(coordinator, ctx, batch3Calls);
	assert.deepEqual(started, ['slow-head', 'mid-proxy-throw', 'refill-ok']);
	assert.deepEqual(batch3.map(x => [x.call.id, x.result.isError]), [
		['slow-head', false],
		['mid-proxy-throw', true],
		['refill-ok', false],
	]);
	assert.doesNotMatch(batch3[1]!.result.content, /secret-proxy-trap/u);
	assert.equal(workEvents.at(-1), false);

	// 审计中记录的错误同样不能泄漏敏感输入，且全程零未处理拒绝。
	const errorAudits = audits.filter((row): row is Extract<ConversationAudit, { kind: 'error' }> => row.kind === 'error');
	assert.deepEqual(errorAudits.map(row => row.id), ['head-reject', 'head-sync-throw', 'mid-proxy-throw']);
	for (const row of errorAudits) {
		assert.doesNotMatch(JSON.stringify(row), /secret-/u);
	}
	await nextTurn();
	assert.deepEqual(unhandled, []);
});

void test('审计写入失败、受控 ToolError 与串行屏障抛错均保持配对、工作状态平衡且不泄漏输入', async t => {
	const unhandled = trackUnhandledRejections(t);
	const workEvents: boolean[] = [];
	let appliedMode = false;
	const { app, ctx } = await createBaseRun(t, {
		recordAudit: async () => { throw new Error('审计磁盘已满 secret-audit-leak'); },
		commitApprovalMode: async () => () => { appliedMode = true; },
		observer: { onWork: (_id, active) => { workEvents.push(active); } },
	});

	const executor: ToolExecutor = {
		concurrentCall: call => call.name === 'Read',
		prepareConcurrentGroup: async calls => calls.map(call => () => {
			if (call.id === 'controlled') return Promise.reject(new ToolError('tool-output-invalid', '输出结构校验失败。'));
			return Promise.reject(new Error('未捕获异常 secret-concurrent-raw'));
		}),
		execute(call, toolCtx) {
			if (call.id === 'barrier-sync') {
				throw new Error('串行同步抛错 secret-barrier-sync');
			}
			return (async () => {
				await toolCtx.saveApprovalMode?.('full-access');
				throw new Error('串行异步拒绝 secret-barrier-async');
			})();
		},
	};
	const coordinator = createToolCoordinator(app, executor, () => 2);
	const calls: ToolCall[] = [
		{ id: 'controlled', name: 'Read', input: { file_path: 'a.md' } },
		{ id: 'raw-fail', name: 'Read', input: { file_path: 'b.md', token: 'secret-concurrent-raw' } },
		{ id: 'barrier-sync', name: 'Write', input: { file_path: 'c.md', content: 'secret-barrier-sync' } },
		{ id: 'barrier-async', name: 'Write', input: { file_path: 'd.md', content: 'secret-barrier-async' } },
	];
	const results: Array<{ id: string; isError: boolean; content: string; group?: number }> = [];
	for await (const item of coordinator.runCalls({ ...createRunState(ctx), pendingCalls: calls }, ctx, async () => true)) {
		results.push({ id: item.call.id, isError: item.result.isError, content: item.result.content, group: item.group });
	}
	assert.deepEqual(results.map(r => [r.id, r.isError]), [
		['controlled', true],
		['raw-fail', true],
		['barrier-sync', true],
		['barrier-async', true],
	]);
	assert.equal(results[0]!.content, '输出结构校验失败。');
	assert.equal(results[1]!.content, 'Tool execution failed.');
	assert.equal(results[2]!.content, 'Tool execution failed.');
	assert.equal(results[3]!.content, 'Tool execution failed.');
	for (const row of results) {
		assert.doesNotMatch(row.content, /secret-/u);
	}
	assert.equal(appliedMode, true, '串行屏障异常时仍应在收尾应用已提交的模式切换');
	assert.equal(workEvents.at(-1), false);
	await nextTurn();
	assert.deepEqual(unhandled, []);
});

void test('中止与普通 AbortError 区分：任务中止须等待在飞任务收尾并不启动后续调用，工具内部 AbortError 按普通失败配对', { timeout: 8000 }, async t => {
	const unhandled = trackUnhandledRejections(t);

	// 场景 A：任务 signal 中止，正在执行的在飞任务必须全部收尾后才退出，未启动项不再启动。
	const controller = new AbortController();
	const workEvents: boolean[] = [];
	const { app, ctx } = await createBaseRun(t, {
		observer: { onWork: (_id, active) => { workEvents.push(active); } },
	}, controller.signal);

	const slowDone = deferred();
	const bothStarted = deferred();
	t.after(() => { slowDone.resolve(); bothStarted.resolve(); });
	let slowSettled = false;
	const launched: string[] = [];

	const abortExecutor: ToolExecutor = {
		concurrentCall: () => true,
		prepareConcurrentGroup: async calls => calls.map(call => () => {
			launched.push(call.id);
			if (launched.length === 2) bothStarted.resolve();
			if (call.id === 'c0') {
				return slowDone.promise.then(() => {
					slowSettled = true;
					return { callId: call.id, isError: false, content: '已收尾' };
				});
			}
			return new Promise<ToolResult>((_resolve, reject) => {
				controller.signal.addEventListener('abort', () => {
					const reason: unknown = controller.signal.reason;
					reject(reason instanceof Error ? reason : new DOMException('已取消', 'AbortError'));
				}, { once: true });
			});
		}),
		execute: async call => ({ callId: call.id, isError: false, content: call.id }),
	};
	const coordinator = createToolCoordinator(app, abortExecutor, () => 2);
	const delivered: string[] = [];
	let settledRun = false;
	const runPromise = (async () => {
		for await (const item of coordinator.runCalls(
			{ ...createRunState(ctx), pendingCalls: [readCall('c0'), readCall('c1'), readCall('c2')] },
			ctx,
			undefined,
		)) {
			delivered.push(item.call.id);
		}
	})().finally(() => { settledRun = true; });

	await bothStarted.promise;
	controller.abort(new DOMException('用户取消任务', 'AbortError'));
	await nextTurn();
	assert.equal(settledRun, false, '在飞任务 c0 尚未收尾时，调度器不得提前返回');
	assert.deepEqual(launched, ['c0', 'c1'], '中止后不得补位启动 c2');

	slowDone.resolve();
	await assert.rejects(runPromise, { name: 'AbortError' });
	assert.equal(slowSettled, true);
	assert.deepEqual(delivered, []);
	assert.equal(workEvents.at(-1), false);

	// 场景 B：任务 signal 未中止，但工具内部抛出 AbortError，应作为普通失败保序配对，不中断批次。
	const healthy = await createBaseRun(t);
	const internalAbortExecutor: ToolExecutor = {
		concurrentCall: () => true,
		prepareConcurrentGroup: async calls => calls.map(call => () => {
			if (call.id === 'c0') return Promise.reject(new DOMException('内部超时', 'AbortError'));
			return Promise.resolve({ callId: call.id, isError: false, content: '正常完成' });
		}),
		execute: async call => ({ callId: call.id, isError: false, content: call.id }),
	};
	const healthyOut: Array<[string, boolean]> = [];
	for await (const item of createToolCoordinator(healthy.app, internalAbortExecutor, () => 2).runCalls(
		{ ...createRunState(healthy.ctx), pendingCalls: [readCall('c0'), readCall('c1')] },
		healthy.ctx,
		undefined,
	)) {
		healthyOut.push([item.call.id, item.result.isError]);
	}
	assert.deepEqual(healthyOut, [['c0', true], ['c1', false]]);
	await nextTurn();
	assert.deepEqual(unhandled, []);
});

void test('消费方提前 break 时等待在飞任务收尾并复位工作状态，且不产生未处理拒绝', { timeout: 8000 }, async t => {
	const unhandled = trackUnhandledRejections(t);
	const workEvents: boolean[] = [];
	const { app, ctx } = await createBaseRun(t, {
		observer: { onWork: (_id, active) => { workEvents.push(active); } },
	});
	const tailGate = deferred();
	t.after(() => tailGate.resolve());
	let tailFinished = false;
	const launched: string[] = [];

	const executor: ToolExecutor = {
		concurrentCall: () => true,
		prepareConcurrentGroup: async calls => calls.map(call => () => {
			launched.push(call.id);
			if (call.id === 'c0') return Promise.resolve({ callId: call.id, isError: false, content: '首项完成' });
			return tailGate.promise.then(() => {
				tailFinished = true;
				return Promise.reject(new Error('消费方已退出后的延迟拒绝'));
			});
		}),
		execute: async call => ({ callId: call.id, isError: false, content: call.id }),
	};
	const coordinator = createToolCoordinator(app, executor, () => 2);
	let loopExited = false;
	const driver = (async () => {
		for await (const item of coordinator.runCalls(
			{ ...createRunState(ctx), pendingCalls: [readCall('c0'), readCall('c1'), readCall('c2')] },
			ctx,
			undefined,
		)) {
			assert.equal(item.call.id, 'c0');
			break;
		}
		loopExited = true;
	})();

	await nextTurn();
	assert.equal(loopExited, false, '在飞任务 c1 尚未完成前，for await 的 finally 不得提前退出');
	tailGate.resolve();
	await driver;
	assert.equal(tailFinished, true);
	assert.equal(workEvents.at(-1), false);
	await nextTurn();
	assert.deepEqual(unhandled, []);
});

void test('单槽上限直接走串行屏障，不调用并发准备、不打组标识、推进恢复点', async t => {
	const { app, ctx } = await createBaseRun(t);
	let prepareCalls = 0;
	let parallelStarts = 0;
	const recordedStarts: string[] = [];
	const executed: string[] = [];
	const runCtx: RunContext = {
		...ctx,
		record: async event => { if (event.type === 'tool-start') recordedStarts.push(event.call.id); },
		recordParallelStart: () => { parallelStarts++; },
	};
	const executor: ToolExecutor = {
		concurrentCall: () => true,
		prepareConcurrentGroup: async () => {
			prepareCalls++;
			return [];
		},
		execute: async call => {
			executed.push(call.id);
			return { callId: call.id, isError: false, content: call.id };
		},
	};

	for (const limit of [1, 0, -3, 1.9]) {
		prepareCalls = 0;
		parallelStarts = 0;
		recordedStarts.length = 0;
		executed.length = 0;
		const coordinator = createToolCoordinator(app, executor, () => limit);
		const groups: Array<number | undefined> = [];
		for await (const item of coordinator.runCalls(
			{ ...createRunState(runCtx), pendingCalls: [readCall('a'), readCall('b'), readCall('c')] },
			runCtx,
			undefined,
		)) {
			groups.push(item.group);
		}
		assert.equal(prepareCalls, 0, `上限 ${limit} 为单槽，不应调用 prepareConcurrentGroup`);
		assert.equal(parallelStarts, 0, `上限 ${limit} 为单槽，不应写并发开始审计`);
		assert.deepEqual(recordedStarts, ['a', 'b', 'c']);
		assert.deepEqual(executed, ['a', 'b', 'c']);
		assert.deepEqual(groups, [undefined, undefined, undefined]);
	}
});

void test('每组并发上限在组开始时读取一次：组内改设置不影响已在飞的组，下一组立即生效并钳制越界值', { timeout: 8000 }, async t => {
	const { app, ctx } = await createBaseRun(t);
	let configuredLimit = 2;
	let active = 0;
	const groupPeaks = new Map<string, number>();
	const group1Gate = deferred();
	const group2Gate = deferred();
	t.after(() => { group1Gate.resolve(); group2Gate.resolve(); });
	let g1Started = 0;
	let g2Started = 0;

	const executor: ToolExecutor = {
		concurrentCall: call => call.name === 'Read',
		prepareConcurrentGroup: async calls => calls.map(call => async () => {
			const tag = call.id.startsWith('g1') ? 'g1' : 'g2';
			active++;
			groupPeaks.set(tag, Math.max(groupPeaks.get(tag) ?? 0, active));
			try {
				if (tag === 'g1') {
					g1Started++;
					// 组 1 已有 2 项在飞时调大配置，不得影响当前在飞的组 1 上限。
					if (g1Started === 2) {
						configuredLimit = 99;
						await nextTurn();
						group1Gate.resolve();
					} else {
						await group1Gate.promise;
					}
				} else {
					if (++g2Started === 3) group2Gate.resolve();
					await group2Gate.promise;
				}
				return { callId: call.id, isError: false, content: call.id };
			} finally {
				active--;
			}
		}),
		execute: async call => {
			assert.equal(active, 0, '串行屏障执行时不应仍有并发项在飞');
			return { callId: call.id, isError: false, content: call.id };
		},
	};

	const coordinator = createToolCoordinator(app, executor, () => configuredLimit);
	const calls: ToolCall[] = [
		readCall('g1-0'),
		readCall('g1-1'),
		readCall('g1-2'),
		{ id: 'write-barrier', name: 'Write', input: { file_path: 'x.md', content: 'x' } },
		readCall('g2-0'),
		readCall('g2-1'),
		readCall('g2-2'),
	];
	const delivered: Array<{ id: string; group?: number }> = [];
	for await (const item of coordinator.runCalls({ ...createRunState(ctx), pendingCalls: calls }, ctx, async () => true)) {
		delivered.push({ id: item.call.id, group: item.group });
	}
	assert.deepEqual(delivered.map(x => x.id), calls.map(c => c.id));
	assert.equal(groupPeaks.get('g1'), 2, '组 1 必须保持组开始时读取的上限 2');
	assert.equal(groupPeaks.get('g2'), 3, '组 2 必须使用新上限（钳制至 8）并发执行 3 项');
	assert.ok(delivered[0]!.group !== undefined && delivered[0]!.group === delivered[2]!.group);
	assert.equal(delivered[3]!.group, undefined);
	assert.ok(delivered[4]!.group !== undefined && delivered[4]!.group !== delivered[0]!.group);

	// 非有限数值（NaN / Infinity）回退默认并发上限 4，而非降级或失控。
	for (const badLimit of [Number.NaN, Number.POSITIVE_INFINITY]) {
		let peak = 0;
		let running = 0;
		const four = deferred();
		t.after(() => four.resolve());
		const fallbackExecutor: ToolExecutor = {
			concurrentCall: () => true,
			prepareConcurrentGroup: async batch => batch.map(call => async () => {
				running++;
				peak = Math.max(peak, running);
				try {
					if (peak === 4) four.resolve();
					await four.promise;
					return { callId: call.id, isError: false, content: call.id };
				} finally {
					running--;
				}
			}),
			execute: async call => ({ callId: call.id, isError: false, content: call.id }),
		};
		const batchCalls = Array.from({ length: 5 }, (_, i) => readCall(`f-${i}`));
		await collect(createToolCoordinator(app, fallbackExecutor, () => badLimit), ctx, batchCalls);
		assert.equal(peak, 4, `非有限上限 ${String(badLimit)} 应回退到默认并发 4`);
	}
});

void test('提前停止、回退异常、参数快照与无效调用混排均保持严格保序配对与工作状态清理', { timeout: 8000 }, async t => {
	// 场景 1：组内中途触发 skip，已启动项按并发组交付，未启动项按串行屏障跳过，且不串用旧续页事实。
	const work1: boolean[] = [];
	const { app, ctx } = await createBaseRun(t, {
		observer: { onWork: (_id, active) => { work1.push(active); } },
	});
	let deliveredPages = 0;
	let stopAfterSecond = false;
	const firstGate = deferred();
	t.after(() => firstGate.resolve());
	const parallelLaunched: string[] = [];
	const executor1: ToolExecutor = {
		concurrentCall: () => true,
		prepareConcurrentGroup: async (calls, _shared, contexts) => calls.map((call, idx) => async () => {
			parallelLaunched.push(call.id);
			contexts?.[idx]?.programmaticSearchPage?.({ complete: true }, () => { deliveredPages++; });
			if (call.id === 'r0') await firstGate.promise;
			if (call.id === 'r1') {
				stopAfterSecond = true;
				firstGate.resolve();
			}
			return { callId: call.id, isError: false, content: call.id };
		}),
		execute: async call => ({ callId: call.id, isError: false, content: call.id }),
	};
	const midStopOut: Array<{ id: string; skipped: boolean; group?: number }> = [];
	for await (const item of createToolCoordinator(app, executor1, () => 2).runCalls(
		{ ...createRunState(ctx), pendingCalls: [readCall('r0'), readCall('r1'), readCall('r2'), readCall('r3')] },
		ctx,
		undefined,
		call => stopAfterSecond && (call.id === 'r2' || call.id === 'r3') ? '收到新指令，未执行后续项。' : undefined,
	)) {
		midStopOut.push({ id: item.call.id, skipped: Boolean(item.skipped), group: item.group });
	}
	assert.deepEqual(parallelLaunched, ['r0', 'r1']);
	assert.deepEqual(midStopOut, [
		{ id: 'r0', skipped: false, group: 1 },
		{ id: 'r1', skipped: false, group: 1 },
		{ id: 'r2', skipped: true, group: undefined },
		{ id: 'r3', skipped: true, group: undefined },
	]);
	assert.equal(deliveredPages, 2);
	assert.equal(work1.at(-1), false);

	// 场景 2：prepareConcurrentGroup 抛错或返回非法长度时安全回退到串行屏障，且清理残留续页状态与 onWork。
	for (const mode of ['throw', 'short-array', 'sparse'] as const) {
		const work2: boolean[] = [];
		const staleDelivered: string[] = [];
		const fallbackRun = await createBaseRun(t, {
			observer: { onWork: (_id, active) => { work2.push(active); } },
		});
		const serialSeen: string[] = [];
		const badPrepareExecutor: ToolExecutor = {
			concurrentCall: () => true,
			prepareConcurrentGroup: async (calls, _shared, contexts) => {
				contexts?.[0]?.programmaticSearchPage?.({ complete: true }, () => { staleDelivered.push(calls[0]!.id); });
				if (mode === 'throw') throw new Error('并发探测意外失败');
				if (mode === 'sparse') return new Array<() => Promise<ToolResult>>(calls.length);
				return [async () => ({ callId: calls[0]!.id, isError: false, content: '不应执行' })];
			},
			execute: async call => {
				serialSeen.push(call.id);
				return { callId: call.id, isError: false, content: `回退:${call.id}` };
			},
		};
		const serial = await collect(createToolCoordinator(fallbackRun.app, badPrepareExecutor, () => 2), fallbackRun.ctx,
			[readCall('fb-0'), readCall('fb-1')]);
		const out = serial.map(({ call, group, result }) => ({ id: call.id, group, content: result.content }));
		assert.deepEqual(serialSeen, ['fb-0', 'fb-1']);
		assert.deepEqual(out, [
			{ id: 'fb-0', group: undefined, content: '回退:fb-0' },
			{ id: 'fb-1', group: undefined, content: '回退:fb-1' },
		]);
		assert.deepEqual(staleDelivered, [], '回退串行后不得触发探测阶段遗留的续页回调');
		assert.equal(work2.at(-1), false);
	}

	// 场景 3：批次混入非法循环参数调用与合法并发调用，且外部修改原输入不影响已冻结快照。
	const audits: ConversationAudit[] = [];
	const mixedRun = await createBaseRun(t, {
		recordAudit: async row => { audits.push(row); },
	});
	const cyclicInput: Record<string, unknown> = { secret: 'secret-cyclic-input' };
	cyclicInput.self = cyclicInput;
	const mutableInput = { file_path: 'initial.md' };
	const seenInputs = new Map<string, unknown>();
	const snapExecutor: ToolExecutor = {
		concurrentCall: call => call.name === 'Read',
		prepareConcurrentGroup: async calls => calls.map(call => async () => {
			seenInputs.set(call.id, call.input);
			return { callId: call.id, isError: false, content: String((call.input as { file_path?: string }).file_path) };
		}),
		execute: async call => {
			seenInputs.set(call.id, call.input);
			return { callId: call.id, isError: false, content: String((call.input as { file_path?: string }).file_path) };
		},
	};
	const mixedCalls: ToolCall[] = [
		{ id: 'ok-0', name: 'Read', input: { file_path: 'zero.md' } },
		{ id: 'bad-cyclic', name: 'Read', input: cyclicInput },
		{ id: 'ok-1', name: 'Read', input: mutableInput },
		{ id: 'ok-2', name: 'Read', input: { file_path: 'two.md' } },
	];
	const iter = createToolCoordinator(mixedRun.app, snapExecutor, () => 2).runCalls(
		{ ...createRunState(mixedRun.ctx), pendingCalls: mixedCalls },
		mixedRun.ctx,
		undefined,
	)[Symbol.asyncIterator]();
	const first = await iter.next();
	// 首次等待后修改原对象，并发组必须仍使用首次等待前冻结的快照。
	mutableInput.file_path = 'tampered.md';
	const rest: Array<{ id: string; isError: boolean; content: string; group?: number }> = [];
	if (!first.done) rest.push({ id: first.value.call.id, isError: first.value.result.isError, content: first.value.result.content, group: first.value.group });
	for (;;) {
		const step = await iter.next();
		if (step.done) break;
		rest.push({ id: step.value.call.id, isError: step.value.result.isError, content: step.value.result.content, group: step.value.group });
	}
	assert.deepEqual(rest.map(r => [r.id, r.isError, r.content]), [
		['ok-0', false, 'zero.md'],
		['bad-cyclic', true, 'Invalid tool arguments. Circular references are not supported.'],
		['ok-1', false, 'initial.md'],
		['ok-2', false, 'two.md'],
	]);
	assert.equal(rest[0]!.group, undefined);
	assert.equal(rest[1]!.group, undefined);
	assert.ok(rest[2]!.group !== undefined && rest[2]!.group === rest[3]!.group);
	assert.ok(audits.some(row => row.kind === 'error' && row.id === 'bad-cyclic' && row.code === 'tool-input-invalid'));
	assert.doesNotMatch(JSON.stringify(audits), /secret-cyclic-input/u);
});

void test('askUser 中止时不重复发出空闲状态，正常作答后跳过同批后续调用', async t => {
	const controller = new AbortController();
	const workEvents: boolean[] = [];
	const { app, ctx } = await createBaseRun(t, {
		observer: {
			onWork: (_id, active) => { workEvents.push(active); },
			askUser: {
				available: () => true,
				request: async (_questions, signal) => {
					controller.abort(new DOMException('已停止提问', 'AbortError'));
					signal.throwIfAborted();
					return { status: 'ignored' };
				},
			},
		},
	}, controller.signal);

	const askExecutor: ToolExecutor = {
		execute: async (call, toolCtx) => {
			await toolCtx.askUser?.([{ header: '确认', question: '是否继续？', options: [{ label: '是', description: '继续' }] }]);
			return { callId: call.id, isError: false, content: '已回答' };
		},
	};
	await assert.rejects(async () => {
		for await (const _ of createToolCoordinator(app, askExecutor).runCalls(
			{ ...createRunState(ctx), pendingCalls: [{ id: 'ask-1', name: 'AskUserQuestion', input: {} }] },
			ctx,
			undefined,
		)) { void _; }
	}, { name: 'AbortError' });
	assert.deepEqual(workEvents, [true, false], '提问期间中止只应发出一对 true -> false，不重复发 false');

	// 正常作答后，后续同批工具即使可并发也必须按串行屏障跳过。
	const answeredWork: boolean[] = [];
	const answeredRun = await createBaseRun(t, {
		observer: {
			onWork: (_id, active) => { answeredWork.push(active); },
			askUser: {
				available: () => true,
				request: async () => ({ status: 'answered', answers: [{ optionIndex: 1 }] }),
			},
		},
	});
	let prepareCalled = 0;
	const mixedExecutor: ToolExecutor = {
		concurrentCall: call => call.name === 'Read',
		prepareConcurrentGroup: async () => { prepareCalled++; return []; },
		execute: async (call, toolCtx) => {
			if (call.name === 'AskUserQuestion') {
				await toolCtx.askUser?.([{ header: '确认', question: '是否继续？', options: [{ label: '是', description: '继续' }] }]);
				return { callId: call.id, isError: false, content: '已收到答复' };
			}
			return { callId: call.id, isError: false, content: call.id };
		},
	};
	const items: Array<{ id: string; skipped: boolean; group?: number }> = [];
	for await (const item of createToolCoordinator(answeredRun.app, mixedExecutor, () => 4).runCalls(
		{
			...createRunState(answeredRun.ctx),
			pendingCalls: [
				{ id: 'ask', name: 'AskUserQuestion', input: {} },
				readCall('r1'),
				readCall('r2'),
			],
		},
		answeredRun.ctx,
		undefined,
	)) {
		items.push({ id: item.call.id, skipped: Boolean(item.skipped), group: item.group });
	}
	assert.equal(prepareCalled, 0, '提问后的同批后续只读项不得再进入并发准备');
	assert.deepEqual(items, [
		{ id: 'ask', skipped: false, group: undefined },
		{ id: 'r1', skipped: true, group: undefined },
		{ id: 'r2', skipped: true, group: undefined },
	]);
	assert.deepEqual(answeredWork, [true, false, true, false]);
});

void test('多轮补位和乱序完成保留单项耗时，累计只计算运行时间的并集', { timeout: 5000 }, async t => {
	const { app, ctx } = await createBaseRun(t);
	const pendingCalls = ['a', 'b', 'c', 'd'].map(name => readCall(name));
	const started = pendingCalls.map(() => deferred());
	const finish = pendingCalls.map(() => deferred());
	const first = deferred();
	let now = 0;
	t.mock.method(performance, 'now', () => now);
	const coordinator = createToolCoordinator(app, {
		concurrentCall: () => true,
		prepareConcurrentGroup: async calls => calls.map((call, i) => async () => {
			started[i]!.resolve();
			await finish[i]!.promise;
			return { callId: call.id, isError: false, content: call.id };
		}),
		execute: () => { throw new Error('不应退串行'); },
	}, () => 2);
	const rows: unknown[] = [];
	const collect = (async () => {
		for await (const { result, activeMs } of coordinator.runCalls({ ...createRunState(ctx), pendingCalls }, ctx, undefined)) {
			rows.push([result.callId, result.durationMs, activeMs]);
			if (result.callId === 'a') first.resolve();
		}
	})();
	await started[1]!.promise;
	now = 20;
	finish[1]!.resolve();
	await started[2]!.promise;
	now = 55;
	finish[2]!.resolve();
	await started[3]!.promise;
	now = 65;
	finish[0]!.resolve();
	await first.promise;
	now = 95;
	finish[3]!.resolve();
	await collect;
	assert.deepEqual(rows, [['a', 65, 65], ['b', 20, 0], ['c', 35, 0], ['d', 40, 30]]);
});

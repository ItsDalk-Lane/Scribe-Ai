import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';
import { confirmModelRequest } from '../../communication/modelRequestConfirmation';
import { createAgentLoop } from '../../runtime/agentLoop';
import { bindAgent } from '../../runtime/createAgent';
import { createModelCoordinator } from '../../runtime/modelCoordinator';
import { createRunState } from '../../runtime/runState';
import { createToolCoordinator } from '../../runtime/toolCoordinator';
import { emptyModelResponse, fakeStream, fixture } from '../../runtime/tests/agentFixture';
import { createToolRegistry } from '../../tools';
import { createToolExecutor } from '../../tools/executor';
import { goalTools } from '../../tools/goalTool';
import { readTools } from '../../tools/readTools';
import { writeTools } from '../../tools/writeTools';
import type { ConversationStore, Message, ModelRequest, ModelService, ModelStream, RunState, RuntimeLayer, ToolCall } from '../../types';
import { goalRoundInstruction, reportGoalToolName, restoreChatGoal } from '../chatGoal';
import type { ChatGoal } from '../chatGoal';
import { createChatGoalScheduler } from '../chatGoalScheduler';
import { createContextBuilder } from '../context/contextBuilder';
import { promptText } from '../context/promptXml';
import { createSessionController } from '../sessionController';
import { normalizeSettings } from '../settings/defaults';
import { createConversationStore } from '../storage/conversationStore';

function deferred<T = void>() {
	let resolve!: (value: T | PromiseLike<T>) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
	return { promise, resolve, reject };
}

function readNote(path: string, lines: string[]): Message {
	return {
		role: 'tool',
		toolName: 'Read',
		toolCallId: `read:${path}`,
		isError: false,
		content: [`${path}（第 1–${lines.length} 行）`, ...lines.map((line, i) => `${i + 1}\t${line}`)].join('\n'),
	};
}

function progressRun(taskId: string, messages: Message[], checks: { criterion: number; evidence: string; notePaths?: string[] }[], remaining: string[], goalReview?: RunState['goalReview']): RunState {
	return {
		taskId,
		turn: 1,
		status: 'done',
		pendingCalls: [],
		...(goalReview && { goalReview }),
		messages: [
			...messages,
			{ role: 'assistant', content: `<!-- scribe-goal-report: ${JSON.stringify({ checks, remaining })} -->` },
		],
	};
}

async function waitUntil(predicate: () => boolean, label: string, maxTurns = 1600) {
	for (let i = 0; i < maxTurns; i++) {
		if (predicate()) return;
		await (i < 20 ? setImmediate() : delay(5));
	}
	assert.fail(`Timed out waiting for: ${label}`);
}

function memoryStore(initial: Record<string, ChatGoal | null | undefined> = {}) {
	const data = new Map<string, ChatGoal | null | undefined>(Object.entries(initial));
	const saves: Array<{ id: string; goal: ChatGoal | null }> = [];
	let loadCalls = 0;
	let beforeSave: ((id: string, goal: ChatGoal | null) => Promise<void> | void) | undefined;
	let beforeLoad: ((id: string) => Promise<void> | void) | undefined;
	const store: Pick<ConversationStore, 'loadGoal' | 'saveGoal'> = {
		async loadGoal(id) {
			loadCalls++;
			await beforeLoad?.(id);
			const value = data.get(id);
			return value ? structuredClone(value) : value;
		},
		async saveGoal(id, goal) {
			await beforeSave?.(id, goal);
			const copy = goal ? structuredClone(goal) : null;
			data.set(id, copy);
			saves.push({ id, goal: copy });
		},
	};
	return {
		store,
		data,
		saves,
		loadCalls: () => loadCalls,
		setBeforeSave: (fn?: (id: string, goal: ChatGoal | null) => Promise<void> | void) => { beforeSave = fn; },
		setBeforeLoad: (fn?: (id: string) => Promise<void> | void) => { beforeLoad = fn; },
	};
}

void test('同名目标并发编辑时，旧界面无法改写、清除或替换另一处新保存的验收条件', async () => {
	const disk = memoryStore();
	const goals = createChatGoalScheduler({ store: disk.store });
	const id = 'same-objective';
	const first = goals.attach(id, { open: true, canContinue: false });
	const second = goals.attach(id, { open: true, canContinue: false });
	await waitUntil(() => goals.snapshot(id).ready, 'same goal ready');
	const original: ChatGoal = { objective: '核对', criteria: ['甲'], status: 'active', usedRounds: 0, totalRounds: 0 };
	assert.ok(await goals.create(id, original));
	const { definition } = goals.snapshot(id);
	assert.ok(definition);
	await goals.pause(id, 'manual');
	assert.equal(goals.snapshot(id).definition, definition, '仅状态改变不应使草稿失效');
	const saved = goals.edit(id, { objective: '核对', criteria: ['乙'] }, definition);
	const stale = goals.edit(id, { objective: '核对', criteria: ['丙'] }, definition);
	assert.equal(await saved, 'saved');
	assert.equal(await stale, 'stale');
	assert.equal(await goals.clear(id, definition), false);
	assert.equal(await goals.create(id, original, definition), false);
	assert.deepEqual(disk.data.get(id)?.criteria, ['乙']);
	assert.equal(disk.saves.length, 3);
	const current = goals.snapshot(id).definition;
	assert.ok(current && current !== definition);
	assert.ok(await goals.clear(id, current));
	assert.equal(goals.snapshot(id).definition, null);
	first.detach();
	second.detach();
	goals.dispose();
});

void test('双观察共享同一目标调度：每轮只启动一次，仅最后一处关闭才暂停并释放已关闭会话', async () => {
	const disk = memoryStore();
	const goals = createChatGoalScheduler({ store: disk.store });
	const round1 = deferred<RunState | undefined>();
	const round2 = deferred<RunState | undefined>();
	const startedA: ChatGoal[] = [];
	const startedB: ChatGoal[] = [];
	let stopsA = 0;

	const first = goals.attach('conv-1', {
		open: true,
		canContinue: true,
		start: (value) => {
			startedA.push(value);
			return startedA.length === 1 ? round1.promise : round2.promise;
		},
		stop: () => { stopsA++; },
	});
	const second = goals.attach('conv-1', {
		open: true,
		canContinue: true,
		start: (value) => {
			startedB.push(value);
			return round2.promise;
		},
	});

	await waitUntil(() => goals.snapshot('conv-1').ready, 'initial load');
	assert.equal(disk.loadCalls(), 1, '双观察只恢复一次');

	const active: ChatGoal = {
		objective: '核对两份笔记',
		criteria: ['核对 [[甲.md]]', '核对 [[乙.md]]'],
		status: 'active',
		usedRounds: 0,
		totalRounds: 0,
	};
	assert.equal(await goals.create('conv-1', active, null), true);
	await waitUntil(() => startedA.length === 1, 'round 1 started');
	assert.equal(startedB.length, 0, '双观察不得同时启动两轮');
	assert.equal(goals.snapshot('conv-1').working, true);

	// 关闭第二个观察者时仍有第一个观察者打开，不应暂停活动目标。
	second.detach();
	await setImmediate();
	assert.equal(goals.snapshot('conv-1').goal?.status, 'active');
	assert.equal(stopsA, 0);

	// 第一轮完成后仅启动一次第二轮。
	round1.resolve(progressRun('t1', [readNote('甲.md', ['# 甲'])],
		[{ criterion: 1, evidence: '已读甲', notePaths: ['甲.md'] }], ['核对 [[乙.md]]']));
	await waitUntil(() => startedA.length === 2, 'round 2 started');
	assert.equal(startedB.length, 0);
	assert.equal(startedA[1]?.usedRounds, 2);

	// 关闭最后一个打开观察者：立即停止当前轮次并保存 closed 暂停状态。
	first.detach();
	assert.equal(stopsA, 1);
	await waitUntil(() => disk.data.get('conv-1')?.status === 'paused', 'closed pause saved');
	assert.equal(disk.data.get('conv-1')?.reason, 'closed');

	// 旧第二轮迟到结果不得覆盖已关闭状态。
	round2.resolve(progressRun('t2', [readNote('乙.md', ['# 乙'])],
		[{ criterion: 2, evidence: '已读乙', notePaths: ['乙.md'] }], [], 'passed'));
	await setImmediate();
	assert.equal(disk.data.get('conv-1')?.status, 'paused');
	assert.equal(disk.data.get('conv-1')?.reason, 'closed');

	// 已关闭且无残留观察者/订阅/在途任务的会话已被释放，重开会从存储重新读取最新记录。
	assert.equal(goals.snapshot('conv-1').ready, false, '关闭并落盘后不应长驻内存');
	const loadsBeforeReopen = disk.loadCalls();
	const reopened = goals.attach('conv-1', { open: true, canContinue: true, start: async () => undefined });
	await waitUntil(() => goals.snapshot('conv-1').ready, 'reopened load');
	assert.equal(disk.loadCalls(), loadsBeforeReopen + 1);
	assert.equal(goals.snapshot('conv-1').goal?.status, 'paused');
	assert.equal(goals.snapshot('conv-1').goal?.reason, 'closed');
	reopened.detach();
});

void test('暂停阻止旧结果，旧执行未退出前不抢跑，保存失败停下并保留可诊断动作', async () => {
	let clock = 1_000;
	const disk = memoryStore();
	const goals = createChatGoalScheduler({ store: disk.store, now: () => clock });
	const runs: Array<{ goal: ChatGoal; controls: { setWorkActive: (active: boolean) => void }; done: ReturnType<typeof deferred<RunState | undefined>> }> = [];
	let stops = 0;

	const handle = goals.attach('conv-race', {
		open: true,
		canContinue: true,
		start: (goal, controls) => {
			const done = deferred<RunState | undefined>();
			runs.push({ goal, controls, done });
			return done.promise;
		},
		stop: () => { stops++; },
	});
	await waitUntil(() => goals.snapshot('conv-race').ready, 'ready');

	const firstGoal: ChatGoal = {
		objective: '目标一',
		criteria: ['检查 [[一.md]]', '检查 [[二.md]]'],
		status: 'active',
		usedRounds: 0,
		totalRounds: 0,
	};
	assert.equal(await goals.create('conv-race', firstGoal, null), true);
	await waitUntil(() => runs.length === 1, 'run 1 started');
	runs[0]!.controls.setWorkActive(true);
	clock = 1_600;

	// 暂停并立刻恢复：第一轮尚未退出时，绝不能抢跑启动第二轮。
	assert.equal(await goals.pause('conv-race', 'manual'), true);
	assert.equal(stops, 1);
	assert.equal(goals.snapshot('conv-race').goal?.status, 'paused');
	assert.equal(goals.snapshot('conv-race').goal?.workedMs, 600);
	assert.equal(await goals.resume('conv-race'), true);
	await setImmediate();
	assert.equal(runs.length, 1, '旧执行尚未退出时不得抢跑第二轮');

	// 旧第一轮迟到并声称验收通过：结果与迟到计时均被忽略，退出后才启动真正的新一轮。
	clock = 2_000;
	runs[0]!.controls.setWorkActive(true);
	runs[0]!.done.resolve(progressRun('stale-1', [readNote('一.md', ['# 一']), readNote('二.md', ['# 二'])],
		[{ criterion: 1, evidence: '一', notePaths: ['一.md'] }, { criterion: 2, evidence: '二', notePaths: ['二.md'] }], [], 'passed'));
	await waitUntil(() => runs.length === 2, 'run 2 started after run 1 exited');
	assert.equal(goals.snapshot('conv-race').goal?.status, 'active');
	assert.equal(goals.snapshot('conv-race').goal?.progress, undefined, '旧结果不得污染恢复后的目标');
	assert.equal(runs[1]!.goal.usedRounds, 1);

	// 在第二轮运行期间替换成新目标：旧第二轮退出前不抢跑，且旧第二轮迟到结果不覆盖新目标。
	const secondGoal: ChatGoal = {
		objective: '新目标二',
		criteria: ['检查 [[甲.md]]', '检查 [[乙.md]]'],
		status: 'active',
		usedRounds: 0,
		totalRounds: 0,
	};
	assert.equal(await goals.create('conv-race', secondGoal, goals.snapshot('conv-race').definition), true);
	await setImmediate();
	assert.equal(runs.length, 2, '替换目标后旧轮未退出前也不抢跑');
	runs[1]!.done.resolve(progressRun('stale-2', [readNote('一.md', ['# 一'])],
		[{ criterion: 1, evidence: '一', notePaths: ['一.md'] }], ['检查 [[二.md]]']));
	await waitUntil(() => runs.length === 3, 'new goal round 1 started');
	assert.equal(runs[2]!.goal.objective, '新目标二');

	// 上一轮进度保存未完成前，下一轮不得提前启动。
	const gateSave = deferred<void>();
	let roundSaveEntered = false;
	disk.setBeforeSave(async (_id, value) => {
		if (value?.progress?.checks.length === 1) {
			roundSaveEntered = true;
			await gateSave.promise;
		}
	});
	runs[2]!.done.resolve(progressRun('g2-r1', [readNote('甲.md', ['# 甲'])],
		[{ criterion: 1, evidence: '甲完成', notePaths: ['甲.md'] }], ['检查 [[乙.md]]']));
	await waitUntil(() => roundSaveEntered, 'round 1 goal save in flight');
	await setImmediate();
	assert.equal(runs.length, 3, '上一轮目标进度未落盘前不得启动下一轮');
	gateSave.resolve();
	await waitUntil(() => runs.length === 4, 'round 2 started after save succeeded');

	// 保存失败：自动推进立刻停下，保留暂停态和可诊断失败动作，且磁盘仍保持上一次成功保存版本。
	disk.setBeforeSave(() => { throw new Error('disk full'); });
	runs[3]!.done.resolve(progressRun('g2-r2', [readNote('乙.md', ['# 乙'])],
		[{ criterion: 2, evidence: '乙完成', notePaths: ['乙.md'] }], [], 'passed'));
	await waitUntil(() => goals.snapshot('conv-race').failure?.kind === 'save', 'save failure recorded');
	const failed = goals.snapshot('conv-race');
	assert.deepEqual(failed.failure, { kind: 'save', action: 'round' });
	assert.equal(failed.goal?.status, 'paused');
	assert.equal(failed.goal?.reason, 'failed');
	assert.equal(failed.working, false);
	assert.equal(disk.data.get('conv-race')?.progress?.checks.length, 1, '未落盘的完成态不得写入磁盘');
	goals.nudge('conv-race');
	await setImmediate();
	assert.equal(runs.length, 4, '保存失败后不得继续推进');

	// 存储恢复后手动继续可清除失败诊断并推进。
	disk.setBeforeSave(undefined);
	assert.equal(await goals.resume('conv-race'), true);
	assert.equal(goals.snapshot('conv-race').failure, undefined);
	await waitUntil(() => runs.length === 5, 'resumed after storage recovered');
	runs[4]!.done.resolve(progressRun('g2-r3', [readNote('乙.md', ['# 乙'])],
		[{ criterion: 2, evidence: '乙完成', notePaths: ['乙.md'] }], [], 'passed'));
	await waitUntil(() => goals.snapshot('conv-race').goal?.status === 'complete', 'completed');
	assert.equal(runs.length, 5);
	handle.detach();
});

void test('快速切换会话保持隔离，加载失败可重开重试，插件卸载会暂停并持久化工作时长', async () => {
	let clock = 100;
	const disk = memoryStore();
	let failLoad = true;
	disk.setBeforeLoad((id) => {
		if (id === 'conv-load' && failLoad) throw new Error('read failed');
	});
	const goals = createChatGoalScheduler({ store: disk.store, now: () => clock });

	// 加载失败可诊断并在重开后重试恢复。
	const failedHandle = goals.attach('conv-load', { open: true, canContinue: true });
	await waitUntil(() => goals.snapshot('conv-load').failure?.kind === 'load', 'load failure');
	assert.equal(goals.snapshot('conv-load').ready, false);
	failedHandle.detach();
	failLoad = false;
	const retried = goals.attach('conv-load', { open: true, canContinue: true });
	await waitUntil(() => goals.snapshot('conv-load').ready, 'load recovered');
	assert.equal(goals.snapshot('conv-load').failure, undefined);
	retried.detach();

	// 快速切换 conv-a -> conv-b -> conv-a：在 conv-a 的关闭暂停写盘尚未完成时立刻切回，不应重复启动。
	const saveCloseGate = deferred<void>();
	let closeSaveStarted = false;
	disk.setBeforeSave(async (id, value) => {
		if (id === 'conv-a' && value?.status === 'paused' && value.reason === 'closed') {
			closeSaveStarted = true;
			await saveCloseGate.promise;
		}
	});
	const runsA: ReturnType<typeof deferred<RunState | undefined>>[] = [];
	const runsB: ReturnType<typeof deferred<RunState | undefined>>[] = [];
	let handleA = goals.attach('conv-a', {
		open: true,
		canContinue: true,
		start: (_goal, controls) => {
			controls.setWorkActive(true);
			const d = deferred<RunState | undefined>();
			runsA.push(d);
			return d.promise;
		},
	});
	await waitUntil(() => goals.snapshot('conv-a').ready, 'conv-a ready');
	assert.equal(await goals.create('conv-a', {
		objective: '对话 A 目标', criteria: ['完成 A'], status: 'active', usedRounds: 0, totalRounds: 0,
	}, null), true);
	await waitUntil(() => runsA.length === 1, 'conv-a round 1 started');

	// 切换到 conv-b，再迅速切回 conv-a。
	handleA.detach();
	const handleB = goals.attach('conv-b', {
		open: true,
		canContinue: true,
		start: (_goal, controls) => {
			controls.setWorkActive(true);
			const d = deferred<RunState | undefined>();
			runsB.push(d);
			return d.promise;
		},
	});
	await waitUntil(() => closeSaveStarted && goals.snapshot('conv-b').ready, 'close save in flight and conv-b ready');
	assert.equal(await goals.create('conv-b', {
		objective: '对话 B 目标', criteria: ['完成 B'], status: 'active', usedRounds: 0, totalRounds: 0,
	}, null), true);
	await waitUntil(() => runsB.length === 1, 'conv-b round 1 started');

	handleA = goals.attach('conv-a', {
		open: true,
		canContinue: true,
		start: () => {
			const d = deferred<RunState | undefined>();
			runsA.push(d);
			return d.promise;
		},
	});
	saveCloseGate.resolve();
	runsA[0]!.resolve(progressRun('late-a', [], [{ criterion: 1, evidence: '完成' }], [], 'passed'));
	await waitUntil(() => goals.snapshot('conv-a').goal?.status === 'paused', 'conv-a settled paused');
	assert.equal(goals.snapshot('conv-a').goal?.reason, 'closed');
	assert.equal(runsA.length, 1, '快速切回不得自动重启已关闭目标');

	// 插件卸载（dispose）停止 conv-b 活动轮次、按 closed 暂停并持久化累计用时。
	clock = 2_600;
	disk.setBeforeSave(undefined);
	goals.dispose();
	await waitUntil(() => disk.data.get('conv-b')?.status === 'paused', 'dispose persisted pause');
	assert.equal(disk.data.get('conv-b')?.reason, 'closed');
	assert.equal(disk.data.get('conv-b')?.workedMs, 2_500);
	runsB[0]!.resolve(progressRun('late-b', [], [{ criterion: 1, evidence: '完成' }], [], 'passed'));
	await setImmediate();
	assert.equal(disk.data.get('conv-b')?.status, 'paused', '卸载后迟到结果不得覆盖磁盘');
	handleA.detach();
	handleB.detach();
});

const goalEndpoint = 'https://fixture.goal.invalid/v1/chat/completions';

function atGoalEndpoint(request: ModelRequest, stream: ModelStream): ModelStream {
	let confirmed = false;
	const confirm = async () => {
		if (confirmed) return;
		confirmed = true;
		await confirmModelRequest(new URL(goalEndpoint), { beforeSend: request.beforeSend, controller: new AbortController() });
	};
	return {
		...stream,
		async *[Symbol.asyncIterator]() {
			await confirm();
			yield* stream;
		},
		async result() {
			await confirm();
			return stream.result();
		},
	};
}

async function createRealSessionFixture(t: TestContext, options: {
	stream: (request: ModelRequest) => ModelStream;
	send?: ModelService['send'];
	failAppendOnFinish?: () => boolean;
}) {
	const { root, cwd, app } = await fixture(t);
	const storeDir = join(root, 'conversations');
	const settings = normalizeSettings(null);
	settings.providerId = 'fixture-provider';
	settings.model = 'fixture-model';
	const registry = createToolRegistry([readTools, writeTools, goalTools]);
	const rawStore = createConversationStore(storeDir);
	const store: ConversationStore = options.failAppendOnFinish ? {
		...rawStore,
		async append(id, entries, consumption) {
			if (options.failAppendOnFinish?.() && entries.some((entry) => entry.type === 'finish')) {
				throw new Error('simulated transcript finish failure');
			}
			return rawStore.append(id, entries, consumption);
		},
	} : rawStore;
	const service: Pick<ModelService, 'stream' | 'send' | 'contextLimits'> = {
		stream: options.stream,
		send: options.send ?? (async (request) => options.stream(request).result()),
		contextLimits: () => ({ contextWindow: 128_000, maxTokens: 8192 }),
	};
	const models = createModelCoordinator(service, createContextBuilder(registry));
	const tools = createToolCoordinator(app, createToolExecutor(registry));
	const runtime: RuntimeLayer = { newState: createRunState, createAgent: bindAgent(createAgentLoop(models, tools)), models, tools };
	const connect = () => {
		const sessions = createSessionController(app, settings, runtime, store, undefined, service);
		t.after(() => sessions.dispose());
		return sessions;
	};
	return { cwd, storeDir, store, connect };
}

function submitGoalRound(sessions: ReturnType<typeof createSessionController>, conversationId: string) {
	let activeTaskId: string | undefined;
	return {
		start: (value: ChatGoal, controls: { setWorkActive: (active: boolean) => void }) => {
			const submitted = sessions.submit(
				{
					conversationId,
					instruction: value.objective,
					refs: value.refs ?? [],
					chatQuotes: value.chatQuotes,
					goalRound: true,
					goalContext: goalRoundInstruction(value),
				},
				{ onWork: (_id, active) => controls.setWorkActive(active) },
				undefined,
				{ executionMode: 'full-access', goal: value, rememberConversation: false },
			);
			activeTaskId = submitted.taskId;
			return submitted.result.finally(() => {
				if (activeTaskId === submitted.taskId) activeTaskId = undefined;
				controls.setWorkActive(false);
			});
		},
		stop: () => {
			if (activeTaskId) void sessions.cancel(activeTaskId);
		},
	};
}

void test('D1 真实会话实测：双观察多轮自动推进、验收时笔记刚被编辑不通过、记录落盘失败不推进与重启恢复', async (t) => {
	let mode: 'multi-round' | 'edited-during-review' | 'transcript-fail' = 'multi-round';
	let failFinish = false;
	let mainRequests = 0;
	let reviewRequests = 0;
	let editedDuringReply = false;
	let cwd = '';

	const env = await createRealSessionFixture(t, {
		failAppendOnFinish: () => failFinish,
		stream(request) {
			mainRequests++;
			const lastTool = request.messages.at(-1);
			if (mode === 'multi-round') {
				const isRoundTwo = request.messages.some(m => m.role === 'user' && promptText(m).includes('Verified in previous round'));
				if (!isRoundTwo) {
					if (lastTool?.toolCallId === 'read-a') {
						const call: ToolCall = { id: 'report-1', name: reportGoalToolName, input: {
							checks: [{ criterion: 1, evidence: '标题为甲', notePaths: ['甲.md'] }], remaining: ['确认 [[乙.md]] 说明了发布结论'],
						} };
						return atGoalEndpoint(request, fakeStream(emptyModelResponse('', [call]), request.signal));
					}
					if (lastTool?.toolCallId === 'report-1') {
						return atGoalEndpoint(request, fakeStream(emptyModelResponse('第一项已完成。'), request.signal));
					}
					return atGoalEndpoint(request, fakeStream(emptyModelResponse('', [{ id: 'read-a', name: 'Read', input: { file_path: '甲.md' } }]), request.signal));
				}
				if (lastTool?.toolCallId === 'read-b') {
					const call: ToolCall = { id: 'report-2', name: reportGoalToolName, input: {
						checks: [{ criterion: 2, evidence: '已确认乙的发布结论', notePaths: ['乙.md'] }], remaining: [],
					} };
					return atGoalEndpoint(request, fakeStream(emptyModelResponse('', [call]), request.signal));
				}
				if (lastTool?.toolCallId === 'report-2') {
					return atGoalEndpoint(request, fakeStream(emptyModelResponse('两项均已完成。'), request.signal));
				}
				return atGoalEndpoint(request, fakeStream(emptyModelResponse('', [{ id: 'verify-a', name: 'Read', input: { file_path: '甲.md' } }, { id: 'read-b', name: 'Read', input: { file_path: '乙.md' } }]), request.signal));
			}

			if (mode === 'edited-during-review') {
				if (lastTool?.toolCallId === 'read-check') {
					const report = '已核对。\n<!-- scribe-goal-report: ' + JSON.stringify({
						checks: [{ criterion: 1, evidence: '标题为交付', notePaths: ['校验.md'] }], remaining: [],
					}) + ' -->';
					const inner = atGoalEndpoint(request, fakeStream(emptyModelResponse(report), request.signal));
					return {
						...inner,
						async *[Symbol.asyncIterator]() {
							if (!editedDuringReply) {
								editedDuringReply = true;
								await writeFile(join(cwd, '校验.md'), '# 验收期间已被编辑\n');
							}
							yield* inner;
						},
					};
				}
				return atGoalEndpoint(request, fakeStream(emptyModelResponse('', [{ id: 'read-check', name: 'Read', input: { file_path: '校验.md' } }]), request.signal));
			}

			// transcript-fail: 模型正常推进第一项，但存储写 finish 条目失败。
			if (lastTool?.toolCallId === 'read-fail') {
				const call: ToolCall = { id: 'report-fail', name: reportGoalToolName, input: {
					checks: [{ criterion: 1, evidence: '标题为甲', notePaths: ['甲.md'] }], remaining: ['确认 [[乙.md]] 说明了发布结论'],
				} };
				return atGoalEndpoint(request, fakeStream(emptyModelResponse('', [call]), request.signal));
			}
			if (lastTool?.toolCallId === 'report-fail') {
				return atGoalEndpoint(request, fakeStream(emptyModelResponse('已核对第一项。'), request.signal));
			}
			return atGoalEndpoint(request, fakeStream(emptyModelResponse('', [{ id: 'read-fail', name: 'Read', input: { file_path: '甲.md' } }]), request.signal));
		},
		async send(request) {
			await confirmModelRequest(new URL(goalEndpoint), { beforeSend: request.beforeSend, controller: new AbortController() });
			reviewRequests++;
			return emptyModelResponse(JSON.stringify(['乙的发布结论：准备就绪。']));
		},
	});
	cwd = env.cwd;
	await writeFile(join(cwd, '甲.md'), '# 甲\n');
	await writeFile(join(cwd, '乙.md'), '# 乙\n乙的发布结论：准备就绪。\n');
	await writeFile(join(cwd, '校验.md'), '# 交付\n');

	const sessions = env.connect();

	// 场景 A：双观察挂载同一会话，真实会话按轮串行执行并在两轮独立验收后完成。
	const idA = await sessions.createConversation(false);
	const runnerA1 = submitGoalRound(sessions, idA);
	const runnerA2 = submitGoalRound(sessions, idA);
	let runnerA2Starts = 0;
	const obsA1 = sessions.goals.attach(idA, { open: true, canContinue: true, ...runnerA1 });
	const obsA2 = sessions.goals.attach(idA, {
		open: true,
		canContinue: true,
		start: (value, controls) => { runnerA2Starts++; return runnerA2.start(value, controls); },
		stop: runnerA2.stop,
	});
	await waitUntil(() => sessions.goals.snapshot(idA).ready, 'idA ready');
	assert.equal(await sessions.goals.create(idA, {
		objective: '核对两篇笔记并确认发布结论',
		criteria: ['[[甲.md]] 的一级标题为「甲」', '确认 [[乙.md]] 说明了发布结论'],
		status: 'active',
		usedRounds: 0,
		totalRounds: 0,
	}, null), true);
	await waitUntil(() => sessions.goals.snapshot(idA).goal?.status !== 'active', 'idA settled');
	assert.equal(sessions.goals.snapshot(idA).goal?.status, 'complete');
	assert.equal(runnerA2Starts, 0, '双观察不重复启动');
	assert.equal(sessions.goals.snapshot(idA).goal?.totalRounds, 2);
	assert.equal((await env.store.load(idA)).runs.length, 2, '两轮对话记录均已落盘');
	assert.equal(reviewRequests, 1, '完成前应经独立语义验收一次');
	obsA1.detach();
	obsA2.detach();

	// 场景 B：验收时笔记刚被编辑 -> 旧笔记证据不通过，目标停在 verification 暂停态。
	mode = 'edited-during-review';
	const idB = await sessions.createConversation(false);
	const obsB = sessions.goals.attach(idB, { open: true, canContinue: true, ...submitGoalRound(sessions, idB) });
	await waitUntil(() => sessions.goals.snapshot(idB).ready, 'idB ready');
	assert.equal(await sessions.goals.create(idB, {
		objective: '[[校验.md]] 的一级标题为「交付」',
		criteria: ['[[校验.md]] 的一级标题为「交付」'],
		status: 'active',
		usedRounds: 0,
		totalRounds: 0,
	}, null), true);
	await waitUntil(() => sessions.goals.snapshot(idB).goal?.status === 'paused', 'idB paused on verification');
	assert.equal(sessions.goals.snapshot(idB).goal?.reason, 'verification');
	assert.equal((await createConversationStore(env.storeDir).loadGoal(idB))?.reason, 'verification');
	assert.equal((await env.store.load(idB)).runs.length, 1, '验收未通过后不再续跑第二轮');
	obsB.detach();

	// 场景 C：上一轮记录保存失败 -> 即使模型汇报进展也停在 failed 暂停态，不得推进第二轮。
	mode = 'transcript-fail';
	failFinish = true;
	const requestsBeforeFail = mainRequests;
	const idC = await sessions.createConversation(false);
	const obsC = sessions.goals.attach(idC, { open: true, canContinue: true, ...submitGoalRound(sessions, idC) });
	await waitUntil(() => sessions.goals.snapshot(idC).ready, 'idC ready');
	assert.equal(await sessions.goals.create(idC, {
		objective: '核对记录落盘前不推进',
		criteria: ['[[甲.md]] 的一级标题为「甲」', '确认 [[乙.md]] 说明了发布结论'],
		status: 'active',
		usedRounds: 0,
		totalRounds: 0,
	}, null), true);
	await waitUntil(() => sessions.goals.snapshot(idC).goal?.status === 'paused', 'idC paused on transcript save failure');
	assert.equal(sessions.goals.snapshot(idC).goal?.reason, 'failed');
	assert.equal(sessions.goals.snapshot(idC).goal?.progress?.checks.length ?? 0, 0, '记录未保存成功不得计入已核对进展');
	await setImmediate();
	assert.equal(mainRequests - requestsBeforeFail, 3, '仅执行第一轮，绝不推进第二轮');
	obsC.detach();

	// 场景 D：重启后重新打开已保存目标不会自动开跑，必须手动恢复。
	const idD = await sessions.createConversation(false);
	await env.store.saveGoal(idD, {
		objective: '重启后等待手动恢复',
		criteria: ['[[甲.md]] 的一级标题为「甲」'],
		status: 'active',
		usedRounds: 1,
		totalRounds: 1,
	});
	const sessionsAfterRestart = env.connect();
	let startedAfterRestart = 0;
	const obsD = sessionsAfterRestart.goals.attach(idD, {
		open: true,
		canContinue: true,
		start: async () => { startedAfterRestart++; return undefined; },
	});
	await waitUntil(() => sessionsAfterRestart.goals.snapshot(idD).ready, 'idD restored');
	await setImmediate();
	assert.equal(sessionsAfterRestart.goals.snapshot(idD).goal?.status, 'paused');
	assert.equal(sessionsAfterRestart.goals.snapshot(idD).goal?.reason, 'closed');
	assert.equal(startedAfterRestart, 0);
	assert.equal(restoreChatGoal(await createConversationStore(env.storeDir).loadGoal(idD))?.reason, 'closed');
	obsD.detach();
});

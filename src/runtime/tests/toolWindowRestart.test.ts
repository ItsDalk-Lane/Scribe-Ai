import assert from 'node:assert/strict';
import test from 'node:test';
import type { App, FileSystemAdapter } from 'obsidian';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createContextBuilder } from '../../orchestration/context/contextBuilder';
import { createSkillRegistry } from '../../orchestration/context/skills';
import { createTask } from '../../orchestration/taskManager';
import { normalizeSettings } from '../../orchestration/settings/defaults';
import { createSessionController } from '../../orchestration/sessionController';
import { createConversationStore } from '../../orchestration/storage/conversationStore';
import { isMainEntry, isSkippableType } from '../../orchestration/storage/taskStore';
import { createToolRegistry } from '../../tools';
import { createToolExecutor } from '../../tools/executor';
import { deferredSearchName, deferredTools } from '../../tools/deferredTools';
import { createMcpManager } from '../../tools/external/mcp';
import { createMcpTools } from '../../tools/external/mcpTools';
import { normalizeMcpSettings } from '../../tools/external/mcpConfig';
import type { McpManager } from '../../tools/external/mcp';
import type { SavedToolWindow, ToolTransport } from '../../tools/toolWindow';
import type { CredentialStore, ModelRequest, ModelResponse, ModelService, ModelStream, RuntimeLayer, ToolDefinition } from '../../types';
import { createModelService } from '../../communication/providers';
import { extractAnthropicCacheBreakpoints } from '../../communication/prefixCache';
import { createAgentLoop } from '../agentLoop';
import { bindAgent } from '../createAgent';
import { createModelCoordinator } from '../modelCoordinator';
import { createRunState } from '../runState';
import { createToolCoordinator } from '../toolCoordinator';
import { emptyModelResponse, fakeStream, fixture } from './agentFixture';

/** 每一步是一次模型请求：search 让模型调用一次工具搜索，字符串是最终答复，函数按当次请求给出应答。 */
type Step = { search: string } | string | ((request: ModelRequest) => ModelResponse);
/** 调用请求里声明的第一项远端工具，让它算作近期实际使用过。 */
const callRemote = (request: ModelRequest): ModelResponse => emptyModelResponse('',
	[{ id: 'call-record', name: request.tools.find(({ name }) => name.startsWith('mcp__'))!.name, input: { q: 'x' } }]);
const search = (query: string): Step => ({ search: query });
const followUp = '第二轮完成。';
/** 第一轮：先后搜索 TaskCreate 与 list_skills 后回复。 */
const firstTurn: Step[] = [search('TaskCreate'), search('list_skills'), '第一轮完成。'];
const stubNames = ['Read', 'Write', 'Edit', 'Glob', 'Grep', 'ObsidianSearch', 'ReadFiles', 'list_skills',
	'BrowserAct', 'BrowserRead', 'BrowserExtract', 'BrowserMerge', 'AskUserQuestion', 'TaskCreate', 'TaskUpdate', 'TaskList',
	'Bash', 'web_search', 'web_fetch', 'KnowledgeLookup', 'EnterPlanMode', 'SubmitPlan', 'ReportGoal'];

function stub(name: string, revised = false): ToolDefinition {
	return {
		name, description: revised ? `${name} revised tool` : `${name} fixture tool`,
		inputSchema: { type: 'object', properties: {}, additionalProperties: false },
		isReadOnly: true, effects: [], prepare: () => ({ run: () => 'ok' }),
	};
}

interface Scripted {
	requests: ModelRequest[];
	service: Pick<ModelService, 'stream' | 'contextLimits' | 'toolTransport'>;
}

/** 与真实服务一致：地址确认、请求实际发出并等窗口提交完成后，模型才应答。 */
function scripted(steps: Step[], transport?: ToolTransport, dispatched?: () => void): Scripted {
	const requests: ModelRequest[] = [];
	return { requests, service: {
		...(transport && { toolTransport: () => transport }),
		stream(request: ModelRequest): ModelStream {
			const response = Promise.resolve().then(async () => {
				await request.beforeSend?.('https://model.test/chat');
				await request.onDispatch?.('https://model.test/chat', 0);
				dispatched?.();
				requests.push(request);
				const step = steps[requests.length - 1];
				if (step === undefined) throw new Error('unexpected model request');
				return typeof step === 'string' ? emptyModelResponse(step) : typeof step === 'function' ? step(request)
					: emptyModelResponse('', [{ id: `find-${requests.length}`, name: deferredSearchName, input: { query: step.search } }]);
			});
			return {
				async *[Symbol.asyncIterator]() { yield* fakeStream(await response, request.signal); },
				result: () => response,
				cancel() {},
			};
		},
	} };
}

type Sessions = ReturnType<typeof createSessionController>;
type Store = ReturnType<typeof createConversationStore>;
interface RestartOptions {
	mcp?: McpManager;
	store?: Store;
	/** 插件升级后内置工具的定义发生变化。 */
	revised?: string;
	/** 重启后这些工具已撤权。 */
	denied?: string[];
	/** 模拟旧版本：运行入口不提供记录入口，会话记录里没有工具声明窗口。 */
	legacy?: boolean;
}

/** 每次调用都新建组装器、协调器和代理循环，共用同一个会话目录，相当于一次进程重启。 */
function restart(app: App, service: Scripted['service'], options: RestartOptions = {}) {
	const settings = normalizeSettings(null);
	settings.providerId = 'test-model-service';
	settings.model = 'test-model';
	const mcp = options.mcp;
	let registry!: ReturnType<typeof createToolRegistry>;
	registry = createToolRegistry([() => stubNames.map((name) => stub(name, name === options.revised)),
		...(mcp ? [() => createMcpTools(mcp)] : []), deferredTools(() => registry.all())]);
	const models = createModelCoordinator({ ...service,
		contextLimits: service.contextLimits ?? (() => ({ contextWindow: 128_000, maxTokens: 8192 })) }, createContextBuilder(registry));
	const tools = createToolCoordinator(app, createToolExecutor(registry));
	const bind = bindAgent(createAgentLoop(models, tools, mcp));
	const denied = options.denied;
	const runtime: RuntimeLayer = { newState: createRunState, tools, models,
		createAgent(ctx, state) {
			if (options.legacy) {
				ctx.recordToolWindow = undefined;
				ctx.savedToolWindows = undefined;
			}
			if (denied?.length) {
				const policy = ctx.permissions;
				ctx.permissions = { ...policy, get executionMode() { return policy.executionMode; },
					canCallTool: (tool) => !denied.includes(tool.name) && policy.canCallTool(tool) };
			}
			return bind(ctx, state);
		} };
	const store = options.store ?? createConversationStore(join((app.vault.adapter as FileSystemAdapter).getBasePath(), 'transcripts'));
	// 技能工具（如 list_skills）只有在技能注册表存在时才可见、可搜索，与真实插件一致。
	const skills = createSkillRegistry(app, settings, async () => {}, { draft: async () => false, install: async () => false });
	return { store, mcp, sessions: createSessionController(app, settings, runtime, store, undefined, undefined, undefined, skills) };
}

async function ask(sessions: Sessions, conversationId: string, instruction: string, options: { replaceFromTaskId?: string; executionMode?: 'ask' | 'full-access' } = {}) {
	const run = await sessions.submit({ conversationId, instruction, refs: [] }, {}, options.replaceFromTaskId,
		{ executionMode: options.executionMode ?? 'full-access' }).result;
	assert.equal(run.status, 'done', run.error);
	return run;
}

async function windows(store: Store, conversationId: string) {
	return (await store.load(conversationId)).runs.flatMap((run) => run.toolWindows ?? []);
}

function names(request: ModelRequest) {
	return request.tools.map(({ name }) => name);
}

/** 请求实际声明的全部工具：扁平与延期模式在顶层，原生增量模式还要算上事件里的。 */
function declared(request: ModelRequest) {
	return [...names(request), ...request.messages.flatMap(({ toolsAdded }) => toolsAdded?.map(({ name }) => name) ?? [])];
}

/** 请求里与工具声明有关的部分：顶层声明、系统提示、延期名单，以及工具事件和它前后的消息（核对原位重放）。 */
function assembled(request: ModelRequest) {
	const events = request.messages.flatMap((message, index) => message.role === 'system' && (message.toolsAdded?.length || message.toolsRemoved?.length)
		? [{ before: request.messages[index - 1], after: request.messages[index + 1],
			added: message.toolsAdded?.map(({ name }) => name), removed: message.toolsRemoved }] : []);
	return { tools: request.tools, system: request.system, deferred: request.toolSearchDeferred, events };
}

/** 同名只声明一次，也不残留空定义。 */
function assertDeclarationsIntact(request: ModelRequest) {
	const all = declared(request);
	assert.equal(new Set(all).size, all.length, '同名工具不应重复声明');
	for (const tool of [...request.tools, ...request.messages.flatMap(({ toolsAdded }) => toolsAdded ?? [])]) {
		assert.ok(tool.description.trim(), tool.name + ' 缺少说明');
		assert.ok(Object.keys(tool.inputSchema).length > 0, tool.name + ' 缺少参数定义');
	}
}

for (const transport of ['flat', 'native-changes', 'native-additions', 'native-deferred'] as const) {
	void test(`重启后从会话记录还原同一会话的工具声明窗口（${transport}）`, async t => {
		const { app } = await fixture(t);
		const live = scripted([...firstTurn, followUp], transport);
		const before = restart(app, live.service);
		t.after(() => before.sessions.dispose());
		const conversationId = await before.sessions.createConversation();
		const first = await ask(before.sessions, conversationId, '整理资料。');
		// 同一分叉点各开一个分支：历史与消息编号完全一致，一个在原进程续问，一个重启后再问。
		const sameProcess = await before.sessions.forkConversation(conversationId, first.taskId);
		const afterRestart = await before.sessions.forkConversation(conversationId, first.taskId);
		await ask(before.sessions, sameProcess.id, followUp);
		assert.equal(live.requests.length, 4);
		const initial = names(live.requests[0]!);
		const expanded = [...initial, 'TaskCreate', 'list_skills'];
		const reference = assembled(live.requests[3]!);
		assert.deepEqual(declared(live.requests[3]!), expanded, '不重启时第一轮发现的两项工具留在窗口里');

		// 保存点是本轮请求实际依据的消息数；记录里只有名称、指纹和锚点，内容不变的续问不重复写。
		const saved = await windows(before.store, afterRestart.id);
		assert.deepEqual(saved.map(({ after }) => after), [1, 3, 5]);
		assert.doesNotMatch(JSON.stringify(saved), /fixture tool|inputSchema|additionalProperties/u);
		const stored = saved.at(-1)!.initial.concat(saved.at(-1)!.events.flatMap(({ tools }) => tools ?? []));
		assert.deepEqual(stored.map(({ name }) => name), expanded);
		assert.ok(stored.every(({ fingerprint }) => /^[a-f0-9]{64}$/u.test(fingerprint)));

		// 重建运行时，从同一会话目录恢复后再问完全相同的问题。
		const reopened = scripted([followUp], transport);
		const after = restart(app, reopened.service);
		t.after(() => after.sessions.dispose());
		await ask(after.sessions, afterRestart.id, followUp);
		assert.equal(reopened.requests.length, 1);
		assert.deepEqual(assembled(reopened.requests[0]!), reference, '重启前后的组装结果一致');
		assert.deepEqual(reopened.requests[0]!.messages, live.requests[3]!.messages);
		assertDeclarationsIntact(reopened.requests[0]!);
		assert.equal((await windows(after.store, afterRestart.id)).length, 3, '内容不变不重复写');
		if (transport === 'native-deferred') assert.deepEqual(reference.deferred, ['TaskCreate', 'list_skills'], '旧版延迟搜索的延期名单复原');
		else if (transport !== 'flat') {
			assert.deepEqual(reference.events.map(({ added }) => added), [['TaskCreate'], ['list_skills']], '增量事件回到各自搜索回执之后');
		}
	});
}

for (const transport of ['flat', 'native-changes'] as const) {
	void test(`重复搜索同一工具不重写窗口记录，有新增的搜索照常保存（${transport}）`, async t => {
		const { app } = await fixture(t);
		// 第一轮搜索 TaskCreate；第二轮换一个调用编号再搜同一个工具，没有新增。
		const live = scripted([search('TaskCreate'), '第一轮完成。', search('TaskCreate'), '第二轮完成。'], transport);
		const before = restart(app, live.service);
		t.after(() => before.sessions.dispose());
		const conversationId = await before.sessions.createConversation();
		await ask(before.sessions, conversationId, '整理资料。');
		const expanded = declared(live.requests[1]!);
		assert.deepEqual(expanded.slice(-1), ['TaskCreate']);
		let saved = await windows(before.store, conversationId);
		assert.equal(saved.length, 2, '首批一次，追加 TaskCreate 一次');
		assert.equal(saved.at(-1)!.processed.length, 1, '只记下真正有新增的那次搜索');
		await ask(before.sessions, conversationId, '继续整理资料。');
		saved = await windows(before.store, conversationId);
		assert.equal(saved.length, 2, '重复搜索没有新增，不重写');
		assert.deepEqual(declared(live.requests[3]!), expanded);
		const events = (request: ModelRequest) => request.messages.filter((message) => message.role === 'system' && message.toolsAdded?.length).length;
		assert.equal(events(live.requests[3]!), transport === 'flat' ? 0 : 1, '不产生第二份增量声明');

		// 重启后：再重复搜索仍不写；搜到新工具才写，并记下它的回执；之后再重复搜索新工具也不写。
		const again = scripted([search('TaskCreate'), '完成。', search('list_skills'), '完成。', search('list_skills'), '完成。'], transport);
		const after = restart(app, again.service);
		t.after(() => after.sessions.dispose());
		await ask(after.sessions, conversationId, '继续整理资料。');
		assert.equal((await windows(after.store, conversationId)).length, 2);
		assert.deepEqual(declared(again.requests[1]!), expanded);
		await ask(after.sessions, conversationId, '继续整理资料。');
		saved = await windows(after.store, conversationId);
		assert.equal(saved.length, 3, '有新增的搜索照常保存');
		assert.deepEqual([...expanded, 'list_skills'], declared(again.requests[3]!));
		assert.equal(saved.at(-1)!.processed.length, 2, '两次有新增的搜索各留一个回执锚点');
		await ask(after.sessions, conversationId, '继续整理资料。');
		assert.equal((await windows(after.store, conversationId)).length, 3);
		assert.deepEqual(declared(again.requests[5]!), [...expanded, 'list_skills']);
		assert.equal(events(again.requests[5]!), transport === 'flat' ? 0 : 2);
	});
}

void test('重启后按当前权限和最新定义核对：撤权的移除，升级后的定义原位更新且不重复声明', async t => {
	const { app } = await fixture(t);
	const live = scripted(firstTurn, 'native-changes');
	const before = restart(app, live.service);
	t.after(() => before.sessions.dispose());
	const conversationId = await before.sessions.createConversation();
	const first = await ask(before.sessions, conversationId, '整理资料。');
	const expanded = declared(live.requests[2]!);
	const branch = async () => (await before.sessions.forkConversation(conversationId, first.taskId)).id;

	// 重启后 Write 与 TaskCreate 已撤权：初始声明和历史事件都不再带出它们，其余声明保持原位。
	const revoked = scripted([followUp], 'native-changes');
	const revokedBranch = await branch();
	const revokedRuntime = restart(app, revoked.service, { denied: ['Write', 'TaskCreate'] });
	t.after(() => revokedRuntime.sessions.dispose());
	await ask(revokedRuntime.sessions, revokedBranch, followUp);
	assert.deepEqual(declared(revoked.requests[0]!), expanded.filter((name) => name !== 'Write' && name !== 'TaskCreate'));
	assert.doesNotMatch(JSON.stringify(revoked.requests[0]!.messages), /"name":"Write"|"name":"TaskCreate"/u);
	assert.deepEqual((await windows(revokedRuntime.store, revokedBranch)).at(-1)!.initial.map(({ name }) => name),
		expanded.slice(0, -3), '移除后的窗口写回会话记录');

	// 插件升级后 Read 的定义变了：以最新授权定义为准留在原位，不额外追加同名的新旧两份声明。
	const upgraded = scripted([followUp], 'native-changes');
	const upgradedBranch = await branch();
	const upgradedRuntime = restart(app, upgraded.service, { revised: 'Read' });
	t.after(() => upgradedRuntime.sessions.dispose());
	await ask(upgradedRuntime.sessions, upgradedBranch, followUp);
	assertDeclarationsIntact(upgraded.requests[0]!);
	assert.deepEqual(declared(upgraded.requests[0]!), expanded);
	assert.equal(upgraded.requests[0]!.tools.find(({ name }) => name === 'Read')?.description, 'Read revised tool');
	assert.equal(upgraded.requests[0]!.messages.flatMap(({ toolsAdded }) => toolsAdded ?? []).some(({ name }) => name === 'Read'), false);
});

void test('显式禁用工具的轮次不覆盖主窗口，重启后主窗口照常还原', async t => {
	const { app } = await fixture(t);
	const live = scripted([...firstTurn, '好的，不调用工具。', followUp]);
	const before = restart(app, live.service);
	t.after(() => before.sessions.dispose());
	const conversationId = await before.sessions.createConversation();
	await ask(before.sessions, conversationId, '整理资料。');
	await ask(before.sessions, conversationId, '不要调用任何工具。');
	assert.equal(live.requests[3]!.tools.length, 0);
	const expanded = declared(live.requests[2]!);
	const main = (await windows(before.store, conversationId)).at(-1);
	await ask(before.sessions, conversationId, '继续整理资料。');
	assert.deepEqual(declared(live.requests[4]!), expanded);

	const reopened = scripted([followUp]);
	const after = restart(app, reopened.service);
	t.after(() => after.sessions.dispose());
	await ask(after.sessions, conversationId, '继续整理资料。');
	assert.deepEqual(declared(reopened.requests[0]!), expanded);
	assert.deepEqual((await windows(after.store, conversationId)).at(-1), main, '隔离场景不写入也不改写主窗口');
});

void test('改写某一轮后只沿用仍可见的记录，不带入被替换轮次的发现', async t => {
	const { app } = await fixture(t);
	const live = scripted([...firstTurn, search('TaskUpdate'), '已找到。', followUp, '重新整理。']);
	const before = restart(app, live.service);
	t.after(() => before.sessions.dispose());
	const conversationId = await before.sessions.createConversation();
	await ask(before.sessions, conversationId, '整理资料。');
	const second = await ask(before.sessions, conversationId, '登记任务。');
	await ask(before.sessions, conversationId, '继续整理资料。');
	const expanded = declared(live.requests[5]!);
	assert.equal(expanded.at(-1), 'TaskUpdate');
	// 从第二轮改写：第二轮发现的工具随被替换的记录一起作废。
	await ask(before.sessions, conversationId, '重新整理资料。', { replaceFromTaskId: second.taskId });
	assert.deepEqual(declared(live.requests[6]!), expanded.slice(0, -1));
	const visible = await windows(before.store, conversationId);
	assert.equal(visible.length, 3, '被替换轮次的窗口记录不再生效');

	const reopened = scripted(['重新整理。']);
	const after = restart(app, reopened.service);
	t.after(() => after.sessions.dispose());
	await ask(after.sessions, conversationId, '重新整理资料。');
	assert.deepEqual(declared(reopened.requests[0]!), expanded.slice(0, -1), '重启后也不带回已改写的发现');
	assert.deepEqual(await windows(after.store, conversationId), visible);
});

void test('分叉只继承分叉点的窗口，分叉与原对话各自续问互不影响', async t => {
	const { app } = await fixture(t);
	const live = scripted([...firstTurn, search('TaskUpdate'), '已找到。']);
	const before = restart(app, live.service);
	t.after(() => before.sessions.dispose());
	const conversationId = await before.sessions.createConversation();
	const first = await ask(before.sessions, conversationId, '整理资料。');
	await ask(before.sessions, conversationId, '登记任务。');
	const branch = await before.sessions.forkConversation(conversationId, first.taskId);
	assert.notEqual(branch.id, conversationId);

	const branchRun = scripted([followUp]);
	const branchRuntime = restart(app, branchRun.service);
	t.after(() => branchRuntime.sessions.dispose());
	await ask(branchRuntime.sessions, branch.id, '继续整理资料。');
	assert.deepEqual(declared(branchRun.requests[0]!), declared(live.requests[2]!));
	const origin = scripted([followUp]);
	const originRuntime = restart(app, origin.service);
	t.after(() => originRuntime.sessions.dispose());
	await ask(originRuntime.sessions, conversationId, '继续整理资料。');
	assert.deepEqual(declared(origin.requests[0]!), declared(live.requests[4]!));
});

void test('手动摘要之后只从保留历史恢复：首次请求重整为新一批，同一摘要边界重启不再重整', async t => {
	const { app } = await fixture(t);
	const live = scripted([...firstTurn, search('TaskUpdate'), '已找到。']);
	const before = restart(app, live.service);
	t.after(() => before.sessions.dispose());
	const conversationId = await before.sessions.createConversation();
	await ask(before.sessions, conversationId, '整理资料。');
	const second = await ask(before.sessions, conversationId, '登记任务。');
	await before.store.saveManualCompaction(conversationId, { throughTaskId: second.taskId, text: '摘要：整理了资料。' });

	const first = scripted([followUp]);
	const reopened = restart(app, first.service);
	t.after(() => reopened.sessions.dispose());
	await ask(reopened.sessions, conversationId, '继续整理资料。');
	const fresh = names(first.requests[0]!);
	assert.deepEqual(fresh, [...fresh].sort((a, b) => a.localeCompare(b)), '摘要之前的发现不再沿用，按当前任务重新选择稳定首批');
	for (const name of ['TaskUpdate', 'TaskCreate', 'list_skills']) assert.ok(!fresh.includes(name), name);
	const generation = (await windows(reopened.store, conversationId)).at(-1)!;
	assert.match(generation.windowKey ?? '', /"manual"/u);

	const again = scripted([followUp]);
	const second_ = restart(app, again.service);
	t.after(() => second_.sessions.dispose());
	await ask(second_.sessions, conversationId, '继续整理资料。');
	assert.deepEqual(names(again.requests[0]!), fresh);
	assert.deepEqual((await windows(second_.store, conversationId)).at(-1), generation, '同一摘要边界不重整也不重复写');
});

void test('旧版本的会话没有窗口记录时按当前任务安全重建', async t => {
	const { app } = await fixture(t);
	const legacy = scripted(firstTurn);
	const before = restart(app, legacy.service, { legacy: true });
	t.after(() => before.sessions.dispose());
	const conversationId = await before.sessions.createConversation();
	await ask(before.sessions, conversationId, '整理资料。');
	assert.deepEqual(await windows(before.store, conversationId), [], '旧版本的会话记录里没有窗口');

	const reopened = scripted([followUp]);
	const after = restart(app, reopened.service);
	t.after(() => after.sessions.dispose());
	await ask(after.sessions, conversationId, '继续整理资料。');
	const fresh = names(reopened.requests[0]!);
	assert.deepEqual(fresh, [...fresh].sort((a, b) => a.localeCompare(b)));
	assert.ok(!fresh.includes('TaskCreate') && !fresh.includes('list_skills'));
	assertDeclarationsIntact(reopened.requests[0]!);
});

void test('权限模式（属于路由指纹）不同的请求不沿用原窗口，回到原模式时仍能接上', async t => {
	const { app } = await fixture(t);
	const live = scripted(firstTurn);
	const before = restart(app, live.service);
	t.after(() => before.sessions.dispose());
	const conversationId = await before.sessions.createConversation();
	await ask(before.sessions, conversationId, '整理资料。');
	const expanded = declared(live.requests[2]!);
	const stored = await windows(before.store, conversationId);

	const other = scripted([followUp]);
	const otherRuntime = restart(app, other.service);
	t.after(() => otherRuntime.sessions.dispose());
	await ask(otherRuntime.sessions, conversationId, '继续整理资料。', { executionMode: 'ask' });
	assert.deepEqual(declared(other.requests[0]!), expanded.slice(0, -2), '权限模式不同，不沿用另一模式的窗口');

	const same = scripted([followUp]);
	const sameRuntime = restart(app, same.service);
	t.after(() => sameRuntime.sessions.dispose());
	await ask(sameRuntime.sessions, conversationId, '继续整理资料。');
	assert.deepEqual(declared(same.requests[0]!), expanded);
	assert.deepEqual((await windows(sameRuntime.store, conversationId)).slice(0, stored.length), stored);
});

void test('记录校验与回放：信封有效即可读，内容无效或超出消息范围的窗口忽略；真实落盘后从一轮中间改写会丢弃其后的窗口', async t => {
	const { app } = await fixture(t);
	assert.equal(isMainEntry({ type: 'tool-window', taskId: 'task', window: { bogus: true } }), true);
	assert.equal(isSkippableType('tool-window'), true, '旧版本可以安全跳过');
	const valid: SavedToolWindow = { route: 'a'.repeat(64), transport: 'flat', after: 1,
		initial: [{ name: 'Read', fingerprint: 'b'.repeat(64) }], events: [], processed: [] };
	const later: SavedToolWindow = { ...valid, after: 2 };
	const model = { providerId: 'p', model: 'm' };
	const task = createTask({ conversationId: 'chat', instruction: '整理资料。', refs: [] });
	const store = createConversationStore(join((app.vault.adapter as FileSystemAdapter).getBasePath(), 'transcripts'));
	await store.append('chat', [
		{ type: 'start', task, model },
		{ type: 'messages', taskId: task.id, messages: [{ role: 'user', content: '整理资料。' }, { role: 'assistant', id: `assistant:${task.id}:1`, content: '继续。' }] },
		{ type: 'tool-window', taskId: task.id, window: { bogus: true } as unknown as SavedToolWindow },
		{ type: 'tool-window', taskId: task.id, window: { ...valid, after: 9 } },
		{ type: 'tool-window', taskId: task.id, window: valid },
		{ type: 'tool-window', taskId: task.id, window: later },
	]);
	assert.deepEqual((await store.load('chat')).runs[0]!.toolWindows, [valid, later], '内容无效或超出已保存范围的窗口被忽略');
	// 从这轮的助手回复之前改写：回复之后提交的窗口属于已删去的未来状态。
	await store.replaceFrom('chat', task.id, [{ type: 'start', task: createTask({ conversationId: 'chat', instruction: '重新整理。', refs: [] }), model }], `assistant:${task.id}:1`);
	const snapshot = await store.load('chat');
	assert.deepEqual(snapshot.runs[0]!.toolWindows, [valid]);
	assert.equal(snapshot.runs[0]!.state.messages.length, 1);
});

void test('MCP 工具重启后按服务身份、连接配置与定义指纹重新绑定当前连接，不恢复过期授权', async t => {
	const { app, cwd } = await fixture(t);
	const build = (url: string, description = 'save test record') => {
		const settings = normalizeMcpSettings({ loading: 'deferred', servers: [{ id: 'example', name: 'Example', type: 'http', url, enabled: true }] });
		const catalog = [{ name: 'record', description, inputSchema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'], additionalProperties: false },
			annotations: { readOnlyHint: true } }];
		const manager = createMcpManager({ settings: () => settings, commit: async (next) => { Object.assign(settings, next); }, cwd,
			clientInfo: { name: 'fixture', version: '1' }, openBrowser: () => {}, storage: { getSecret: () => null, setSecret: () => {} },
			connect: () => ({ start: async () => ({ tools: catalog, resources: false }), login: async () => ({ tools: catalog, resources: false }),
				listTools: async () => catalog, listResources: async () => ({ content: '', isError: false }),
				readResource: async () => ({ content: '', isError: false }), callTool: async () => ({ content: 'ok', isError: false }),
				close: async () => {}, redact: (value: string) => value }) });
		manager.reconcile();
		return manager;
	};
	// “摘要换窗”场景：第二轮再发现一项工具并留下记录，同时实际调用过第一轮发现的远端工具；摘要边界落在第一轮。
	// 重启后的第一个请求就把窗口重整为新一批，保留历史里近期使用过的工具会被重新选中。
	const scenarios = ['同一配置的新连接', '工具定义已变化', '同一服务换了地址', '服务已停用', '工具已撤权',
		'摘要换窗后的新连接', '摘要换窗且工具定义已变化'] as const;
	for (const scenario of scenarios) {
		const summarized = scenario.startsWith('摘要换窗');
		const live = scripted(summarized ? [search('record'), '已找到。', search('TaskUpdate'), callRemote, '已找到。'] : [search('record'), '已找到。']);
		const before = restart(app, live.service, { mcp: build('https://example.test/mcp') });
		t.after(() => before.sessions.dispose());
		t.after(() => before.mcp?.dispose());
		const conversationId = await before.sessions.createConversation();
		const first = await ask(before.sessions, conversationId, '整理资料。');
		const alias = live.requests[1]!.tools.find(({ name }) => name.startsWith('mcp__'));
		assert.ok(alias, '第一轮发现的远端工具进入窗口');
		const saved = (await windows(before.store, conversationId)).at(-1)!;
		assert.deepEqual([saved.mcp?.[alias.name]?.server, saved.mcp?.[alias.name]?.tool], ['example', 'record']);
		assert.match(saved.mcp?.[alias.name]?.connection ?? '', /^[a-f0-9]{64}$/u);
		assert.doesNotMatch(JSON.stringify(saved), /example\.test|fixture tool|"binding"|save test record/u, '不保存地址、定义正文与连接代号');
		if (summarized) {
			await ask(before.sessions, conversationId, '登记任务。');
			await before.store.saveManualCompaction(conversationId, { throughTaskId: first.taskId, text: '摘要：整理了资料。' });
		}

		// 新进程：新的连接代号；按场景决定服务配置、定义或授权是否变化。
		const changed = scenario.includes('工具定义已变化');
		const manager = build(scenario === '同一服务换了地址' ? 'https://mirror.test/mcp' : 'https://example.test/mcp', changed ? 'new definition' : undefined);
		if (scenario === '服务已停用') await manager.setEnabled('example', false);
		const reopened = scripted([followUp]);
		const after = restart(app, reopened.service, { mcp: manager, denied: scenario === '工具已撤权' ? [alias.name] : [] });
		t.after(() => after.sessions.dispose());
		t.after(() => manager.dispose());
		await ask(after.sessions, conversationId, '继续整理资料。');
		const request = reopened.requests[0]!;
		const restored = scenario === '同一配置的新连接' || scenario === '摘要换窗后的新连接';
		assert.equal(declared(request).includes(alias.name), restored, scenario);
		assertDeclarationsIntact(request);
		// 换窗重整只保留当前任务必需和保留历史里近期实际使用过的工具；使用过的远端工具仍要过预校验。
		if (summarized) assert.deepEqual(names(request), [...names(request)].sort((a, b) => a.localeCompare(b)), '重整为稳定首批');
		else if (restored) assert.deepEqual(declared(request), declared(live.requests[1]!));
		else assert.deepEqual(declared(request), declared(live.requests[1]!).filter((name) => name !== alias.name), scenario);
	}
});

void test('派发路径等记录写入完成；写入失败不影响已发出的请求，之后的提交或本轮结束时补写，成功后才去重', async t => {
	const { app } = await fixture(t);
	const real = createConversationStore(join((app.vault.adapter as FileSystemAdapter).getBasePath(), 'transcripts'));
	// 第 1、3 次写入失败；每次写入耗时 15 毫秒，用来分辨派发是否真的等它完成。
	const writes: { finished?: number }[] = [];
	const append = real.append.bind(real);
	real.append = async (id, entries, consumption) => {
		for (const entry of entries) if (entry.type === 'tool-window') {
			const write: { finished?: number } = {};
			writes.push(write);
			if (writes.length === 1 || writes.length === 3) throw new Error('disk full');
			await delay(15);
			write.finished = performance.now();
		}
		return append(id, entries, consumption);
	};
	const dispatched: number[] = [];
	const live = scripted(firstTurn.concat(followUp), undefined, () => { dispatched.push(performance.now()); });
	const before = restart(app, live.service, { store: real });
	t.after(() => before.sessions.dispose());
	const conversationId = await before.sessions.createConversation();
	await ask(before.sessions, conversationId, '整理资料。');
	const turnEnd = performance.now();
	// 第 1 次请求的失败由内容已变化的第 2 次提交补写；第 3 次是本轮最后一拍，由本轮结束时的补写完成。
	assert.equal(writes.length, 4);
	assert.deepEqual(writes.map((write) => write.finished === undefined), [true, false, true, false]);
	assert.ok(writes[1]!.finished! <= dispatched[1]!, '模型应答前记录已写完');
	assert.ok(writes[3]!.finished! <= turnEnd, '本轮结束前补写完成');
	assert.deepEqual((await windows(real, conversationId)).map(({ after }) => after), [3, 5]);

	// 续问从补写的那一份复原，内容相同不再写。
	const reopened = scripted([followUp]);
	const after = restart(app, reopened.service);
	t.after(() => after.sessions.dispose());
	await ask(after.sessions, conversationId, '继续整理资料。');
	assert.deepEqual(names(reopened.requests[0]!), declared(live.requests[2]!), '续问从补写的那一份复原');
	assert.equal((await windows(real, conversationId)).length, 2);
});


const auditCredentials: CredentialStore = {
	read: async () => ({ type: 'api_key', key: 'fixture-key' }),
	readSecret: async () => ({ type: 'api_key', key: 'fixture-key' }),
	list: async () => [], modify: async () => undefined, delete: async () => {},
};
function auditAnthropicSse(text: string): string {
	const events = [
		{ type: 'message_start', message: { id: 'msg_fixture', type: 'message', role: 'assistant', model: 'claude', content: [],
			stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } },
		{ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
		{ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
		{ type: 'content_block_stop', index: 0 },
		{ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 2 } },
		{ type: 'message_stop' },
	];
	return events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');
}
function auditInlineTools(count: number): string {
	const messages = auditAnthropicSse('ok').split('\n\n');
	const blocks = [messages[0]!];
	for (let index = 0; index < count; index++) for (const entry of messages.slice(1, 4)) {
		const [first, data] = entry.split('\n');
		const event = JSON.parse(data!.slice(6)) as Record<string, unknown>;
		event.index = index;
		if (event.type === 'content_block_start') event.content_block = { type: 'tool_use', id: `read-${index}`, name: index ? 'Read' : 'search_tools', input: {} };
		if (event.type === 'content_block_delta') event.delta = { type: 'input_json_delta', partial_json: JSON.stringify(index ? { file_path: `synthetic${index}.md` } : { query: 'TaskCreate' }) };
		blocks.push(first + '\ndata: ' + JSON.stringify(event));
	}
	return [...blocks, ...messages.slice(4)].join('\n\n').replace('"end_turn"', '"tool_use"');
}
function auditActualRestart(app: App, service: ModelService, providerId: string, modelId: string) {
	const settings = normalizeSettings(null);
	settings.providerId = providerId;
	settings.model = modelId;
	let registry!: ReturnType<typeof createToolRegistry>;
	registry = createToolRegistry([() => stubNames.map((name) => stub(name)), deferredTools(() => registry.all())]);
	const models = createModelCoordinator({ ...service,
		contextLimits: () => ({ contextWindow: 128_000, maxTokens: 8192 }) }, createContextBuilder(registry));
	const tools = createToolCoordinator(app, createToolExecutor(registry));
	const bind = bindAgent(createAgentLoop(models, tools));
	const runtime: RuntimeLayer = { newState: createRunState, tools, models, createAgent(ctx, state) { return bind(ctx, state); } };
	const store = createConversationStore(join((app.vault.adapter as FileSystemAdapter).getBasePath(), 'transcripts'));
	const skills = createSkillRegistry(app, settings, async () => {}, { draft: async () => false, install: async () => false });
	return { store, sessions: createSessionController(app, settings, runtime, store, undefined, service, undefined, skills) };
}

void test('Claude 合法尾部延迟工具追加保留前次稳定断点：21 读取 + 搜索组合与真实常驻变化反例', async t => {
	const { app } = await fixture(t);
	const bodies: Array<Record<string, unknown>> = [];
	const modelService = () => createModelService(auditCredentials, {
		configure() {}, logs: () => [],
		async fetch(input, init) {
			bodies.push(await new Request(input, init).json() as Record<string, unknown>);
			const sequence = bodies.length;
			return new Response(sequence === 1 ? auditInlineTools(22) : auditAnthropicSse('ok'), { headers: { 'content-type': 'text/event-stream' } });
		},
	}, { promptCache: () => ({ retention: 'short' }) });
	const messagePositions = (body: Record<string, unknown>) => extractAnthropicCacheBreakpoints(body)
		.filter((item) => item.segment === 'messages').map((item) => item.position).sort((a, b) => a - b);
	const first = auditActualRestart(app, modelService(), 'anthropic', 'claude-sonnet-4-6');
	t.after(() => first.sessions.dispose());
	const id = await first.sessions.createConversation();
	await ask(first.sessions, id, '整理资料。');
	first.sessions.dispose();
	const second = auditActualRestart(app, modelService(), 'anthropic', 'claude-sonnet-4-6');
	t.after(() => second.sessions.dispose());
	await ask(second.sessions, id, followUp);
	assert.equal(bodies.length, 3);
	assert.deepEqual(messagePositions(bodies[0]!), [2, 3], '组合前请求的稳定断点');
	assert.deepEqual(messagePositions(bodies[1]!), [3, 47], '仅尾部追加合法延迟工具时保留可复用的前次位置 3 并保护当前末端 47');
	const tools = bodies[1]!.tools as Array<{ name?: string; defer_loading?: boolean; cache_control?: unknown }>;
	assert.deepEqual(tools.filter((tool) => tool.defer_loading === true).map((tool) => tool.name), ['TaskCreate']);
	assert.equal(tools.find((tool) => tool.name === 'TaskCreate')?.cache_control, undefined);
	assert.ok(tools.filter((tool) => tool.defer_loading !== true).at(-1)?.cache_control, '工具断点仍在最后一个稳定非延迟工具');
	assert.ok(messagePositions(bodies[2]!).length >= 1, '后续正常滚动继续产生稳定断点');
});

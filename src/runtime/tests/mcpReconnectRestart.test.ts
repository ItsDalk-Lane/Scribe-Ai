import assert from 'node:assert/strict';
import test from 'node:test';
import type { App } from 'obsidian';
import type { ConversationSnapshot, ModelRequest, RunContext, RunEvent, ToolCall } from '../../types';
import { createMcpManager, mcpConnectionFingerprint, type McpManager } from '../../tools/external/mcp';
import { McpAuthRequiredError } from '../../tools/external/mcpConnection';
import { createMcpTools } from '../../tools/external/mcpTools';
import { normalizeMcpSettings } from '../../tools/external/mcpConfig';
import { deferredSearchName } from '../../tools/deferredTools';
import { emptyModelResponse, fixture } from './agentFixture';
import { setTimeout as nodeSetTimeout } from 'node:timers';
import { ask, defaultModules, restart, scripted, text, type RestartOptions, type Scripted, type Step, type Store } from './deliveryFixture';

const alpha = 'Alpha 服务的使用说明。';
const beta = 'Beta 服务的使用说明。';
const header = 'Only some authorized tool names are shown. Search by a single English tool name to get the parameters before calling.\n';
const block = (server: string, value: string) => `Reference instructions from MCP server ${server}:\n${value}`;
const catalog = (lines: string[]) => block('Tool catalog', header + lines.join('\n'));
const lines = ['Alpha / a1', 'Alpha / a2', 'Beta / b1'];
const original = [block('Alpha', alpha), block('Beta', beta), catalog(lines)].join('\n\n');
const reply = (content: string, calls: ToolCall[] = []) => emptyModelResponse(content, calls);
const find = (query: string): ToolCall => ({ id: `find-${query}`, name: deferredSearchName, input: { query } });
const mcpBlocks = (request: ModelRequest) => request.messages.flatMap(({ promptSections }) => promptSections ?? [])
	.filter(({ tag }) => tag === 'mcp-context').map(({ text: value }) => value);
const toolNames = (request: ModelRequest) => request.tools.map(({ name }) => name);

interface Server { id: string; name: string; tools: string[]; instructions?: string; enabled?: boolean; disabledTools?: string[]; toolDescription?: string }
const servers = (): Server[] => [
	{ id: 'alpha', name: 'Alpha', instructions: alpha, tools: ['a1', 'a2'] },
	{ id: 'beta', name: 'Beta', instructions: beta, tools: ['b1'] },
];

function manager(cwd: string, list: Server[], options: {
	alphaGate?: Promise<void>;
	betaGate?: Promise<void>;
	alphaFail?: 'error' | 'auth';
	reconcile?: boolean;
	started?: string[];
} = {}): McpManager {
	const settings = normalizeMcpSettings({ loading: 'deferred', servers: list.map(({ id, name, enabled, disabledTools }) =>
		({ id, name, type: 'http', url: `https://${id}.test/mcp`, enabled: enabled !== false, required: false, ...(disabledTools && { disabledTools }) })) });
	const result = createMcpManager({ settings: () => settings, commit: async (next) => { Object.assign(settings, next); }, cwd,
		clientInfo: { name: 'fixture', version: '1' }, openBrowser: () => {}, storage: { getSecret: () => null, setSecret: () => {} },
		connect: ({ server }) => {
			options.started?.push(server.id ?? server.name);
			const config = list.find(({ name }) => name === server.name)!;
			const catalogTools = config.tools.map((name) => ({ name,
				description: config.toolDescription ?? `${name} fixture tool`,
				inputSchema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'], additionalProperties: false },
				annotations: { readOnlyHint: true } }));
			const start = async () => {
				if (config.id === 'alpha') {
					if (options.alphaGate) await options.alphaGate;
					if (options.alphaFail === 'error') throw new Error('connection failed');
					if (options.alphaFail === 'auth') throw new McpAuthRequiredError();
				}
				if (config.id === 'beta' && options.betaGate) await options.betaGate;
				return { tools: catalogTools, resources: false, instructions: config.instructions };
			};
			return { start, login: start, listTools: async () => catalogTools,
				listResources: async () => ({ content: '', isError: false }), readResource: async () => ({ content: '', isError: false }),
				callTool: async () => ({ content: 'ok', isError: false }), close: async () => {}, redact: (value: string) => value };
		} });
	if (options.reconcile !== false) result.reconcile();
	return result;
}

const open = (app: App, service: Scripted['service'], mcp: McpManager, options: Partial<Omit<RestartOptions, 'service' | 'mcp'>> = {}) =>
	restart(app, { service, mcp, modules: (all) => defaultModules(all, [() => createMcpTools(mcp)]), ...options });
const firstTurn: Step[] = [reply('', [find('a1')]), '第一轮完成。'];
const hasA1 = (request: ModelRequest) => toolNames(request).some((name) => name.startsWith('mcp__') && name.includes('__a1_'));
const windows = async (store: Store, id: string) => (await store.load(id)).runs.flatMap((run) => run.toolWindows ?? []);

void test('重启时已加载 MCP 服务重连：首请求有界等待，连上后原位恢复声明与目录，不需要重新搜索', async t => {
	const { app, cwd } = await fixture(t);
	const live = scripted(firstTurn);
	const before = open(app, live.service, manager(cwd, servers()));
	t.after(() => before.sessions.dispose());
	const id = await before.sessions.createConversation();
	await ask(before.sessions, id, '整理资料。');
	const savedWindows = await windows(before.store, id);
	const savedDeclarations = JSON.stringify(savedWindows.at(-1));

	let release!: () => void;
	const gate = new Promise<void>((resolve) => { release = resolve; });
	const after = scripted([
		(request) => {
			assert.ok(hasA1(request), '重连等待期间服务已连上，原生声明原位恢复');
			assert.deepEqual(mcpBlocks(request), [original], '头部目录与原快照一致，不出现缺项窗口');
			return reply('第二轮完成。');
		},
	], { transport: 'flat' });
	const runtime = open(app, after.service, manager(cwd, servers(), { alphaGate: gate }), {
		prepare(ctx: RunContext) { ctx.mcpRestoreWaitMs = 200; },
	});
	t.after(() => runtime.sessions.dispose());
	nodeSetTimeout(release, 30);
	await ask(runtime.sessions, id, '继续。');
	const restoredWindow = JSON.stringify((await windows(runtime.store, id)).at(-1));
	assert.equal(restoredWindow, savedDeclarations, '恢复不改变已保存的身份与顺序，不写入缺项窗口');
});

void test('重启等待超时只发可用项且不覆盖原窗口；随后连上自动原位恢复，禁用与定义变化不借缓存恢复', async t => {
	const { app, cwd } = await fixture(t);
	const live = scripted(firstTurn);
	const before = open(app, live.service, manager(cwd, servers()));
	t.after(() => before.sessions.dispose());
	const id = await before.sessions.createConversation();
	await ask(before.sessions, id, '整理资料。');
	const saved = JSON.stringify((await windows(before.store, id)).at(-1));

	let release!: () => void;
	const gate = new Promise<void>((resolve) => { release = resolve; });
	const after = scripted([
		(request) => {
			assert.equal(hasA1(request), false, '超时后不发送尚未连上的工具声明');
			assert.equal(mcpBlocks(request).length, 1, '只发送可用服务目录，不写入缺项快照');
			return reply('第二轮完成。');
		},
		(request) => {
			assert.ok(hasA1(request), '服务连上后无需重新搜索，原位恢复声明');
			assert.deepEqual(mcpBlocks(request), [original], '目录恢复原位且不重复追加');
			return reply('第三轮完成。');
		},
	]);
	const runtime = open(app, after.service, manager(cwd, servers(), { alphaGate: gate }), {
		prepare(ctx: RunContext) { ctx.mcpRestoreWaitMs = 25; },
	});
	t.after(() => runtime.sessions.dispose());
	await ask(runtime.sessions, id, '继续。');
	assert.equal(JSON.stringify((await windows(runtime.store, id)).at(-1)), saved, '超时请求没有用缺项窗口覆盖已加载的历史身份与顺序');
	release();
	await new Promise((resolve) => setImmediate(resolve));
	await ask(runtime.sessions, id, '再继续。');

	// 工具被停用：撤下声明，不保留占位；重新启用也不能凭旧缓存恢复，必须重新搜索。
	const disabled = scripted(['停用完成。', '重新启用完成。']);
	const disabledMcp = manager(cwd, servers().map((server) => server.id === 'alpha' ? { ...server, disabledTools: ['a1'] } : server));
	const reopened = open(app, disabled.service, disabledMcp, { prepare(ctx: RunContext) { ctx.mcpRestoreWaitMs = 25; } });
	t.after(() => reopened.sessions.dispose());
	await ask(reopened.sessions, id, '继续。');
	assert.equal(hasA1(disabled.requests[0]!), false, '停用的工具不恢复旧声明');
	await disabledMcp.setToolEnabled('alpha', 'a1', true);
	await ask(reopened.sessions, id, '继续。');
	assert.equal(hasA1(disabled.requests[1]!), false, '重新启用不能借旧窗口缓存绕过重新发现');

	// 定义变化：定义指纹不一致，不恢复旧声明；故障/鉴权失败同样不保留占位。
	const changed = scripted(['定义变化完成。']);
	const changedRuntime = open(app, changed.service, manager(cwd, servers().map((server) =>
		server.id === 'alpha' ? { ...server, toolDescription: 'a1 changed definition' } : server)), { prepare(ctx: RunContext) { ctx.mcpRestoreWaitMs = 25; } });
	t.after(() => changedRuntime.sessions.dispose());
	const branch = await before.sessions.forkConversation(id, (await before.store.load(id)).runs.at(-1)!.state.taskId);
	await ask(changedRuntime.sessions, branch.id, '继续。');
	assert.equal(hasA1(changed.requests[0]!), false, '定义变化的旧声明不恢复');

	const failed = scripted(['失败完成。']);
	const failedRuntime = open(app, failed.service, manager(cwd, servers(), { alphaFail: 'error' }), { prepare(ctx: RunContext) { ctx.mcpRestoreWaitMs = 25; } });
	t.after(() => failedRuntime.sessions.dispose());
	const branch2 = await before.sessions.forkConversation(id, (await before.store.load(id)).runs.at(-1)!.state.taskId);
	await ask(failedRuntime.sessions, branch2.id, '继续。');
	assert.equal(hasA1(failed.requests[0]!), false, '连接故障不恢复旧声明');
});

void test('MCP 可发现目录的字节预算随会话记录跨重启沿用，不因预算口径变化重排目录', async t => {
	const { app, cwd } = await fixture(t);
	const many: Server = { id: 'alpha', name: 'Alpha', instructions: alpha,
		tools: Array.from({ length: 80 }, (_, index) => `tool_name_${String(index).padStart(2, '0')}_with_a_long_name`) };
	const tight = scripted(['完成。']);
	tight.service.contextLimits = () => ({ contextWindow: 24_000, maxTokens: 4_000 });
	const before = open(app, tight.service, manager(cwd, [many]));
	t.after(() => before.sessions.dispose());
	const id = await before.sessions.createConversation();
	await ask(before.sessions, id, '整理资料。');
	const firstBlock = mcpBlocks(tight.requests[0]!)[0]!;
	const savedWindow = (await windows(before.store, id)).at(-1)!;
	assert.ok(savedWindow.mcpCatalogRoom && savedWindow.mcpCatalogRoom < 2_600, '紧预算时确定较小的目录字节上限');

	const roomy = scripted(['继续完成。']);
	roomy.service.contextLimits = () => ({ contextWindow: 200_000, maxTokens: 4_000 });
	const reopened = open(app, roomy.service, manager(cwd, [many]));
	t.after(() => reopened.sessions.dispose());
	await ask(reopened.sessions, id, '继续。');
	assert.deepEqual(mcpBlocks(roomy.requests[0]!), [firstBlock], '重启后沿用原目录预算，不追加新的目录增量');
});

void test('原生声明模式重启后也按原锚点与顺序恢复已加载工具，不丢失增量事件', async t => {
	const { app, cwd } = await fixture(t);
	const beforeLive = scripted(firstTurn, { transport: 'native-changes' });
	const before = open(app, beforeLive.service, manager(cwd, servers()));
	t.after(() => before.sessions.dispose());
	const id = await before.sessions.createConversation();
	await ask(before.sessions, id, '整理资料。');
	const eventAnchor = (request: ModelRequest) => {
		const first = request.messages.findIndex((message) => message.toolsAdded?.some((tool) => tool.name.includes('__a1_')));
		return [first, first >= 0 ? request.messages[first - 1]?.role : undefined] as const;
	};
	const originalAnchor = eventAnchor(beforeLive.requests[1]!);
	assert.ok(originalAnchor[0] >= 0, '原批次在发现后追加 a1 声明');
	let release!: () => void;
	const gate = new Promise<void>((resolve) => { release = resolve; });
	const afterLive = scripted(['第二轮完成。'], { transport: 'native-changes' });
	const after = open(app, afterLive.service, manager(cwd, servers(), { alphaGate: gate }), {
		prepare(ctx: RunContext) { ctx.mcpRestoreWaitMs = 200; },
	});
	t.after(() => after.sessions.dispose());
	nodeSetTimeout(release, 30);
	await ask(after.sessions, id, '继续。');
	const replayAnchor = eventAnchor(afterLive.requests[0]!);
	assert.ok(replayAnchor[0] >= 0, '重启等待重连后恢复原生事件声明');
	assert.equal(replayAnchor[1], originalAnchor[1], '恢复在原来的消息锚点之后，不重新发现');
	assert.equal(afterLive.requests[0]!.messages.flatMap((message) => message.toolsAdded ?? []).filter((tool) => tool.name.includes('__a1_')).length, 1, '不重复声明同一工具');
});

void test('打开旧会话前只准备曾用且仍授权可直连的 MCP，不唤醒全部服务或需新授权的连接', async () => {
	const settings = normalizeMcpSettings({ loading: 'deferred', servers: [
		{ id: 'alpha', name: 'Alpha', type: 'http', url: 'https://alpha.test/mcp', enabled: true, required: false },
		{ id: 'beta', name: 'Beta', type: 'http', url: 'https://beta.test/mcp', enabled: true, required: false },
		{ id: 'disabled', name: 'Disabled', type: 'http', url: 'https://disabled.test/mcp', enabled: false, required: false },
		{ id: 'changed', name: 'Changed', type: 'http', url: 'https://changed-new.test/mcp', enabled: true, required: false },
		{ id: 'revoked', name: 'Revoked', type: 'http', url: 'https://revoked.test/mcp', enabled: true, required: false, disabledTools: ['a1'] },
		{ id: 'local', name: 'Local', type: 'stdio', command: 'node', args: ['x.js'], enabled: true, required: false },
		{ id: 'oauth', name: 'OAuth', type: 'http', url: 'https://oauth.test/mcp', enabled: true, required: false, oauthClientId: 'client-id' },
	] });
	const server = (id: string) => settings.servers.find((item) => item.id === id)!;
	const started: string[] = [];
	let release!: () => void;
	const gate = new Promise<void>((resolve) => { release = resolve; });
	const mcp = createMcpManager({ settings: () => settings, commit: async (next) => { Object.assign(settings, next); }, cwd: '/vault',
		clientInfo: { name: 'fixture', version: '1' }, openBrowser: () => {}, storage: { getSecret: () => null, setSecret: () => {} },
		connect: ({ server: draft }) => {
			started.push(draft.id ?? draft.name);
			const start = async () => { if (draft.id === 'alpha') await gate; return { tools: [], resources: false }; };
			return { start, login: start, listTools: async () => [], listResources: async () => ({ content: '', isError: false }),
				readResource: async () => ({ content: '', isError: false }), callTool: async () => ({ content: '', isError: false }),
				close: async () => {}, redact: (value: string) => value };
		} });
	const identities = [
		{ server: 'alpha', connection: mcpConnectionFingerprint(server('alpha')), name: 'a1', important: true },
		{ server: 'disabled', connection: mcpConnectionFingerprint(server('disabled')), name: 'a1' },
		{ server: 'changed', connection: mcpConnectionFingerprint({ ...server('changed'), url: 'https://changed-old.test/mcp' }), name: 'a1' },
		{ server: 'revoked', connection: mcpConnectionFingerprint(server('revoked')), name: 'a1' },
		{ server: 'local', connection: mcpConnectionFingerprint(server('local')), name: 'x' },
		{ server: 'oauth', connection: mcpConnectionFingerprint(server('oauth')), name: 'x' },
	];
	const startAt = Date.now();
	mcp.prepareSaved(identities);
	assert.ok(Date.now() - startAt < 200, '准备连接不阻塞打开');
	await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual(started, ['alpha'], '只启动已用且已授权可直连的服务，不唤醒未用服务或需新授权的连接');
	mcp.prepareSaved(identities);
	await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual(started, ['alpha'], '复用已有连接不重复启动');
	const budgetImportant = mcp.estimateRestoreWait(identities.slice(0, 1));
	const budgetOther = mcp.estimateRestoreWait(identities.slice(2));
	assert.ok(budgetImportant > budgetOther, '按重要程度动态给等待预算');
	assert.ok(budgetImportant <= 6_000 && budgetOther >= 300, '有界等待');
	const aborted = new AbortController();
	aborted.abort(new Error('cancel test'));
	await assert.rejects(mcp.waitForServers(['alpha'], aborted.signal, 1000), /cancel|取消/u, '保留取消');
	release();
	await new Promise((resolve) => setImmediate(resolve));
	mcp.dispose();
});

void test('打开旧会话提前准备曾用服务并与运行时复用连接，重启后首请求原位恢复', async t => {
	const { app, cwd } = await fixture(t);
	const live = scripted(firstTurn);
	const before = open(app, live.service, manager(cwd, servers()));
	t.after(() => before.sessions.dispose());
	const id = await before.sessions.createConversation();
	await ask(before.sessions, id, '整理资料。');
	const saved = JSON.stringify((await windows(before.store, id)).at(-1));

	let release!: () => void;
	const gate = new Promise<void>((resolve) => { release = resolve; });
	const started: string[] = [];
	const afterLive = scripted(['第二轮完成。', '第三轮完成。']);
	const events: string[] = [];
	// Gamma 是本会话从未使用、也未被授权到该会话的服务：打开旧会话时不得被静默唤醒。
	const afterServers = [...servers(), { id: 'gamma', name: 'Gamma', instructions: 'Gamma 服务。', tools: ['g1'] }];
	const after = open(app, afterLive.service, manager(cwd, afterServers, { alphaGate: gate, reconcile: false, started }),
		{ prepare(ctx: RunContext) {
			ctx.mcpRestoreWaitMs = 200;
			const original = ctx.observer.onEvent;
			ctx.observer.onEvent = (event) => { if (event.type === 'mcp-restore') events.push(event.phase); original?.(event); };
		} });
	t.after(() => after.sessions.dispose());
	// 门控未释放时直接等待打开完成：若打开被连接阻塞，这里会一直等到用例超时。
	await after.sessions.openConversation(id);
	await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual(started, ['alpha'], '打开旧会话只准备有效范围里实际加载过的服务，不因目录/说明列出就准备其他服务：' + JSON.stringify(started));
	assert.equal(started.includes('gamma'), false, '不越权唤醒会话未使用的服务');
	assert.equal(started.includes('beta'), false, '仅出现在参考目录的服务不盲连');
	release();
	await new Promise((resolve) => setImmediate(resolve));
	await ask(after.sessions, id, '继续。');
	assert.ok(hasA1(afterLive.requests[0]!), '提前准备与运行时复用连接，首请求原位恢复声明');
	assert.deepEqual(mcpBlocks(afterLive.requests[0]!), [original]);
	assert.doesNotMatch(text(afterLive.requests[0]!), /MCP restore status|timed out|recovered/u, '状态不再注入模型提示或临时尾部');
	assert.ok(events.at(-1) === 'recovered', '用户界面收到本地恢复事件');
	const eventCount = events.length;
	assert.equal(JSON.stringify((await windows(after.store, id)).at(-1)), saved, '原位恢复不改写已保存身份窗口');
	await ask(after.sessions, id, '再继续。');
	assert.equal(events.length, eventCount, '已恢复后的普通续聊不重复提示');
});

void test('MCP 重连超时后状态标为超时暂缺，连上后标为恢复且继续沿用原窗口', async t => {
	const { app, cwd } = await fixture(t);
	const live = scripted(firstTurn);
	const before = open(app, live.service, manager(cwd, servers()));
	t.after(() => before.sessions.dispose());
	const id = await before.sessions.createConversation();
	await ask(before.sessions, id, '整理资料。');
	let release!: () => void;
	const gate = new Promise<void>((resolve) => { release = resolve; });
	const afterLive = scripted(['超时一轮。', '恢复一轮。', '普通一轮。']);
	const events: string[] = [];
	const after = open(app, afterLive.service, manager(cwd, servers(), { alphaGate: gate }),
		{ prepare(ctx: RunContext) {
			ctx.mcpRestoreWaitMs = 25;
			const original = ctx.observer.onEvent;
			ctx.observer.onEvent = (event) => { if (event.type === 'mcp-restore') events.push(event.phase); original?.(event); };
		} });
	t.after(() => after.sessions.dispose());
	await ask(after.sessions, id, '继续。');
	assert.equal(hasA1(afterLive.requests[0]!), false);
	assert.deepEqual(events, ['waiting', 'timed-out']);
	assert.doesNotMatch(text(afterLive.requests[0]!), /MCP restore status|timed out/u);
	release();
	await new Promise((resolve) => setImmediate(resolve));
	await ask(after.sessions, id, '再继续。');
	assert.ok(hasA1(afterLive.requests[1]!), '连上后原位恢复');
	assert.equal(events.at(-1), 'recovered');
	assert.doesNotMatch(text(afterLive.requests[1]!), /MCP restore status|recovered/u);
	await ask(after.sessions, id, '第三轮。');
	assert.ok(hasA1(afterLive.requests[2]!));
	const eventCount = events.length;
	await ask(after.sessions, id, '第四轮。').catch(() => undefined);
	assert.equal(events.filter((phase) => phase === 'recovered').length, 1, '恢复标记只报一次');
	assert.equal(events.length, eventCount, '普通续聊不重复提示');
});

void test('MCP 历史连接耗时只以摘要和有限时长本机持久化，重启后可复用且有界，损坏可降级', async () => {
	const stored = new Map<string, string>();
	const storage = { getSecret: (key: string) => stored.get(key) ?? null, setSecret: (key: string, value: string) => { stored.set(key, value); } };
	const settings = normalizeMcpSettings({ loading: 'deferred', servers: [
		{ id: 'alpha', name: 'Alpha', type: 'http', url: 'https://alpha.test/mcp', enabled: true, required: false },
	] });
	const alpha = settings.servers[0]!;
	const digest = mcpConnectionFingerprint(alpha);
	const historyKey = 'scribe-ai-mcp-connect-history';
	const connectFixture = () => ({ start: async () => ({ tools: [], resources: false }), login: async () => ({ tools: [], resources: false }),
		listTools: async () => [], listResources: async () => ({ content: '', isError: false }),
		readResource: async () => ({ content: '', isError: false }), callTool: async () => ({ content: '', isError: false }),
		close: async () => {}, redact: (value: string) => value });
	const identity = { server: 'alpha', connection: digest, name: 'a1', important: true };
	const empty = createMcpManager({ settings: () => settings, commit: async () => {}, cwd: '/vault', clientInfo: { name: 't', version: '1' },
		openBrowser: () => {}, storage: { getSecret: () => null, setSecret: () => {} }, connect: connectFixture });
	const defaultBudget = empty.estimateRestoreWait([identity]);
	assert.ok(defaultBudget >= 3_000 && defaultBudget <= 4_000);
	stored.set(historyKey, JSON.stringify([[digest, [4_000]]]));
	const reopened = createMcpManager({ settings: () => settings, commit: async () => {}, cwd: '/vault', clientInfo: { name: 't', version: '1' },
		openBrowser: () => {}, storage, connect: connectFixture });
	const slowBudget = reopened.estimateRestoreWait([identity]);
	assert.ok(slowBudget > defaultBudget && slowBudget <= 6_000, '重启后复用历史慢连接耗时并保持上限');
	// 实际连接记录写回摘要与时长，不保存服务地址或明文配置。
	const live = createMcpManager({ settings: () => settings, commit: async () => {}, cwd: '/vault', clientInfo: { name: 't', version: '1' },
		openBrowser: () => {}, storage, connect: connectFixture });
	live.reconcile();
	await new Promise((resolve) => setImmediate(resolve));
	await new Promise((resolve) => setImmediate(resolve));
	const saved = stored.get(historyKey) ?? '';
	assert.match(saved, new RegExp(digest));
	assert.doesNotMatch(saved, /alpha\.test|https?:/u, '不落盘明文地址或配置');
	// 损坏内容安全降级为默认等待。
	stored.set(historyKey, '{broken');
	const corrupt = createMcpManager({ settings: () => settings, commit: async () => {}, cwd: '/vault', clientInfo: { name: 't', version: '1' },
		openBrowser: () => {}, storage, connect: connectFixture });
	assert.equal(corrupt.estimateRestoreWait([identity]), defaultBudget);
	live.dispose(); reopened.dispose(); corrupt.dispose();
});

void test('准备工作区受限/仅列出目录/压缩前记录时不盲连，手动选中与自动恢复共用入口且不重复恢复标记', async t => {
	const { app } = await fixture(t);
	const settings = normalizeMcpSettings({ loading: 'deferred', servers: [
		{ id: 'alpha', name: 'Alpha', type: 'http', url: 'https://alpha.test/mcp', enabled: true, required: false },
		{ id: 'beta', name: 'Beta', type: 'http', url: 'https://beta.test/mcp', enabled: true, required: false },
	] });
	const alpha = settings.servers[0]!, beta = settings.servers[1]!;
	const digestAlpha = mcpConnectionFingerprint(alpha), digestBeta = mcpConnectionFingerprint(beta);
	const started: string[] = [];
	const managerFixture = createMcpManager({ settings: () => settings, commit: async () => {}, cwd: '/vault', clientInfo: { name: 't', version: '1' },
		openBrowser: () => {}, storage: { getSecret: () => null, setSecret: () => {} },
		connect: ({ server: draft }) => { started.push(draft.id ?? draft.name); return { start: async () => ({ tools: [], resources: false }),
			login: async () => ({ tools: [], resources: false }), listTools: async () => [],
			listResources: async () => ({ content: '', isError: false }), readResource: async () => ({ content: '', isError: false }),
			callTool: async () => ({ content: '', isError: false }), close: async () => {}, redact: (value: string) => value }; } });
	const runtime = restart(app, { service: scripted(['ok']).service, mcp: managerFixture });
	t.after(() => runtime.sessions.dispose());
	const run = { request: { conversationId: 'prep', instruction: '旧任务', refs: [] }, model: { providerId: 'test', model: 'test' },
		state: { taskId: 'old-task', turn: 1, status: 'done' as const, messages: [], pendingCalls: [] },
		deliveries: [{ kind: 'mcp', after: 1, key: 'mcp-key', entries: [{ kind: 'instructions', server: 'beta', connection: digestBeta, fingerprint: 'c'.repeat(64) }] }] };
	const window = { route: 'a'.repeat(64), transport: 'flat' as const, after: 1, initial: [{ name: 'mcp__x', fingerprint: 'b'.repeat(64) }],
		events: [], processed: [], mcp: { mcp__x: { server: 'alpha', tool: 'a1', connection: digestAlpha } } };
	// 仅列出过目录说明、没有工具窗口记录：不准备。
	await runtime.sessions.prepareConversation?.({ id: 'prep', runs: [run] } as ConversationSnapshot);
	await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual(started, [], '仅参考目录/说明里列出过的服务不盲连');
	// 手动压缩前的旧工具窗口不参与准备。
	await runtime.sessions.prepareConversation?.({ id: 'prep', manualCompaction: { throughTaskId: 'old-task', text: '摘要' },
		runs: [{ ...run, toolWindows: [window] }] } as ConversationSnapshot);
	await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual(started, [], '压缩前记录不触发连接');
	// 受限工作区（记录带错误）不准备。
	await runtime.sessions.prepareConversation?.({ id: 'prep', workspaceStatus: { workspace: { mode: 'vault', path: '/vault' }, locked: false, error: '受限' },
		runs: [{ ...run, toolWindows: [window] } as never] } as unknown as ConversationSnapshot);
	await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual(started, [], '受限工作区跳过准备');
	// 当前有效范围的最新工具窗口只准备实际加载过的 alpha，不被 beta 的目录交付带着走。
	await runtime.sessions.prepareConversation?.({ id: 'prep', runs: [{ ...run, toolWindows: [window] }] } as ConversationSnapshot);
	await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual(started, ['alpha']);
	// 取消/超时显式覆盖仍生效（由上面的调用和现有用例覆盖）。
});

void test('等待期间连上且已有恢复标记时，消费后下一轮不再重复恢复', async t => {
	const { app, cwd } = await fixture(t);
	const live = scripted(firstTurn);
	const before = open(app, live.service, manager(cwd, servers()));
	t.after(() => before.sessions.dispose());
	const id = await before.sessions.createConversation();
	await ask(before.sessions, id, '整理资料。');
	let release!: () => void;
	const gate = new Promise<void>((resolve) => { release = resolve; });
	const started: string[] = [];
	const events: string[] = [];
	const afterLive = scripted(['第一轮恢复。', '第二轮正常。']);
	const after = open(app, afterLive.service, manager(cwd, servers(), { alphaGate: gate, reconcile: false, started }),
		{ prepare(ctx: RunContext) {
			ctx.mcpRestoreWaitMs = 500;
			const original = ctx.observer.onEvent;
			ctx.observer.onEvent = (event) => { if (event.type === 'mcp-restore') events.push(event.phase); original?.(event); };
		} });
	t.after(() => after.sessions.dispose());
	await after.sessions.openConversation(id);
	await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual(started, ['alpha'], '打开时提前开始连接');
	const running = ask(after.sessions, id, '继续。');
	nodeSetTimeout(release, 30);
	await running;
	assert.ok(hasA1(afterLive.requests[0]!), '等待期间连上后原位恢复');
	assert.deepEqual(events, ['waiting', 'recovered']);
	await ask(after.sessions, id, '再继续。');
	assert.equal(events.filter((phase) => phase === 'recovered').length, 1, '恢复标记被消费后不再重复');
});

void test('重要工具连接与仅目录连接分别估算等待：重要工具就绪后，仅目录慢连接不借用长预算', async t => {
	const { app, cwd } = await fixture(t);
	const live = scripted(firstTurn);
	const before = open(app, live.service, manager(cwd, servers()));
	t.after(() => before.sessions.dispose());
	const id = await before.sessions.createConversation();
	await ask(before.sessions, id, '整理资料。');

	let release!: () => void;
	const gate = new Promise<void>((resolve) => { release = resolve; });
	const events: Extract<RunEvent, { type: 'mcp-restore' }>[] = [];
	const afterLive = scripted(['第二轮完成。']);
	const after = open(app, afterLive.service, manager(cwd, servers(), { betaGate: gate, reconcile: false }), {
		prepare(ctx: RunContext) {
			const original = ctx.observer.onEvent;
			ctx.observer.onEvent = (event) => { if (event.type === 'mcp-restore') events.push(event); original?.(event); };
		},
	});
	t.after(() => after.sessions.dispose());
	await after.sessions.openConversation(id);
	await new Promise((resolve) => setImmediate(resolve));
	const started = Date.now();
	await ask(after.sessions, id, '继续。');
	const elapsed = Date.now() - started;
	assert.ok(hasA1(afterLive.requests[0]!), '已加载的重要工具正常恢复');
	assert.ok(elapsed < 1_600, `仅目录慢连接不应拖满重要工具的长预算（实测 ${elapsed}ms）`);
	const result = events.find((event) => event.phase !== 'waiting');
	assert.ok(result, '收到恢复结果事件');
	assert.ok(result.reasons?.includes('recovered'), '重要工具恢复原因保留');
	assert.ok(result.reasons?.includes('timed-out'), '仅目录慢连接按自身较短预算记为超时仍在重连');
	assert.equal(result.recovered, 1, '恢复计数按服务而不是工具身份去重');
	release();
	await new Promise((resolve) => setImmediate(resolve));
});

void test('MCP 恢复结果按服务去重并区分停用、撤权、需登录、故障与定义变化，混合原因不丢失', async t => {
	const { app, cwd } = await fixture(t);
	const single: Server[] = [{ id: 'alpha', name: 'Alpha', instructions: alpha, tools: ['a1', 'a2'] }];
	const before = open(app, scripted(firstTurn).service, manager(cwd, single));
	t.after(() => before.sessions.dispose());
	const id = await before.sessions.createConversation();
	await ask(before.sessions, id, '整理资料。');
	const taskId = (await before.store.load(id)).runs.at(-1)!.state.taskId;

	const runScenario = async (mcp: McpManager) => {
		const live = scripted(['场景完成。']);
		const events: Extract<RunEvent, { type: 'mcp-restore' }>[] = [];
		const runtime = open(app, live.service, mcp, {
			prepare(ctx: RunContext) {
				ctx.mcpRestoreWaitMs = 25;
				const original = ctx.observer.onEvent;
				ctx.observer.onEvent = (event) => { if (event.type === 'mcp-restore') events.push(event); original?.(event); };
			},
		});
		t.after(() => runtime.sessions.dispose());
		const branch = await before.sessions.forkConversation(id, taskId);
		await ask(runtime.sessions, branch.id, '继续。');
		const result = events.find((event) => event.phase !== 'waiting');
		assert.ok(result, '收到本地恢复结果事件');
		return result;
	};

	const disabled = await runScenario(manager(cwd, single.map((server) => ({ ...server, enabled: false }))));
	assert.equal(disabled.phase, 'unavailable');
	assert.ok(disabled.reasons?.includes('disabled'));
	assert.equal(disabled.recovered, undefined);
	assert.equal(disabled.unavailable, 1, '停用服务只计一次');
	assert.doesNotMatch(JSON.stringify(disabled), /Alpha|alpha|https?:/iu, '事件不含服务名称或地址');

	const revoked = await runScenario(manager(cwd, single.map((server) => ({ ...server, disabledTools: ['a1'] }))));
	assert.ok(revoked.reasons?.includes('revoked'), '撤权与普通不可用区分');
	assert.equal(revoked.unavailable, 1, '撤权服务按服务去重');

	const changed = await runScenario(manager(cwd, single.map((server) => ({ ...server, toolDescription: 'changed' }))));
	assert.ok(changed.reasons?.includes('definition-changed'), '定义或连接变化单独可见');

	const failed = await runScenario(manager(cwd, single, { alphaFail: 'error' }));
	assert.ok(failed.reasons?.includes('failed'), '连接故障单独可见');

	const auth = await runScenario(manager(cwd, single, { alphaFail: 'auth' }));
	assert.ok(auth.reasons?.includes('auth'), '需要登录单独可见');

	// 两个服务都成功、共 5 个工具身份时，恢复计数按服务去重为 2。
	const multi: Server[] = [
		{ id: 'alpha', name: 'Alpha', instructions: alpha, tools: ['a1', 'a2', 'a3'] },
		{ id: 'beta', name: 'Beta', instructions: beta, tools: ['b1', 'b2'] },
	];
	const searchAll: Step[] = [
		reply('', ['a1', 'a2', 'a3', 'b1', 'b2'].map(find)),
		reply('加载完成。'),
	];
	const multiBefore = open(app, scripted(searchAll).service, manager(cwd, multi));
	t.after(() => multiBefore.sessions.dispose());
	const multiId = await multiBefore.sessions.createConversation();
	await ask(multiBefore.sessions, multiId, '整理资料。');
	const multiTask = (await multiBefore.store.load(multiId)).runs.at(-1)!.state.taskId;
	const multiLive = scripted(['恢复完成。']);
	const multiEvents: Extract<RunEvent, { type: 'mcp-restore' }>[] = [];
	const multiAfter = open(app, multiLive.service, manager(cwd, multi, { reconcile: false }), {
		prepare(ctx: RunContext) {
			const original = ctx.observer.onEvent;
			ctx.observer.onEvent = (event) => { if (event.type === 'mcp-restore') multiEvents.push(event); original?.(event); };
		},
	});
	t.after(() => multiAfter.sessions.dispose());
	const multiBranch = await multiBefore.sessions.forkConversation(multiId, multiTask);
	await ask(multiAfter.sessions, multiBranch.id, '继续。');
	const recovered = multiEvents.find((event) => event.phase !== 'waiting');
	assert.equal(recovered?.recovered, 2, '2 个服务成功恢复只报 2，不按 5 个工具身份重复计数');
	assert.deepEqual(recovered?.reasons, ['recovered']);

	// 混合结果：一个服务已恢复、另一个停用，两种原因都保留且计数各自按服务去重。
	const mixedLive = scripted(['混合完成。']);
	const mixedEvents: Extract<RunEvent, { type: 'mcp-restore' }>[] = [];
	const mixedAfter = open(app, mixedLive.service, manager(cwd, multi.map((server) => server.id === 'beta' ? { ...server, enabled: false } : server), { reconcile: false }), {
		prepare(ctx: RunContext) {
			const original = ctx.observer.onEvent;
			ctx.observer.onEvent = (event) => { if (event.type === 'mcp-restore') mixedEvents.push(event); original?.(event); };
		},
	});
	t.after(() => mixedAfter.sessions.dispose());
	const mixedBranch = await multiBefore.sessions.forkConversation(multiId, multiTask);
	await ask(mixedAfter.sessions, mixedBranch.id, '继续。');
	const mixed = mixedEvents.find((event) => event.phase !== 'waiting');
	assert.ok(mixed, '收到混合恢复结果事件');
	assert.ok(mixed.reasons?.includes('disabled') && mixed.reasons.includes('recovered'), '混合状态保留恢复与停用两种原因');
	assert.equal(mixed.recovered, 1);
	assert.equal(mixed.unavailable, 1);
	assert.equal(mixed.counts?.recovered, 1);
	assert.equal(mixed.counts?.disabled, 1);
});

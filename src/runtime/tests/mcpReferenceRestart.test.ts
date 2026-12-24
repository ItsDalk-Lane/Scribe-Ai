import assert from 'node:assert/strict';
import test from 'node:test';
import type { App } from 'obsidian';
import type { ModelRequest, RunContext, RunState, ToolCall } from '../../types';
import { createMcpManager } from '../../tools/external/mcp';
import type { McpManager } from '../../tools/external/mcp';
import { createMcpTools } from '../../tools/external/mcpTools';
import { normalizeMcpSettings } from '../../tools/external/mcpConfig';
import { deferredSearchName } from '../../tools/deferredTools';
import { emptyModelResponse, fixture } from './agentFixture';
import { ask, defaultModules, restart, scripted, text, type RestartOptions, type Scripted, type Step, type Store } from './deliveryFixture';

const alpha = 'Alpha 服务的使用说明。';
const beta = 'Beta 服务的使用说明。';
const header = 'Only some authorized tool names are shown. Search by a single English tool name to get the parameters before calling.\n';
const block = (server: string, value: string) => `Reference instructions from MCP server ${server}:\n${value}`;
const catalog = (lines: string[]) => block('Tool catalog', header + lines.join('\n'));
const lines = ['Alpha / a1', 'Alpha / a2', 'Alpha / a3', 'Beta / b1', 'Beta / b2'];
/** 首次请求交付的完整参考块：两份服务说明加五行可发现工具。 */
const original = [block('Alpha', alpha), block('Beta', beta), catalog(lines)].join('\n\n');
const reply = (content: string, calls: ToolCall[] = []) => emptyModelResponse(content, calls);
const find = (query: string): ToolCall => ({ id: `find-${query}`, name: deferredSearchName, input: { query } });
const mcpBlocks = (request: ModelRequest) => request.messages.flatMap(({ promptSections }) => promptSections ?? [])
	.filter(({ tag }) => tag === 'mcp-context').map(({ text: value }) => value);
const records = async (store: Store, id: string) => (await store.load(id)).runs.flatMap((run) => run.deliveries ?? [])
	.filter((delivery) => delivery.kind === 'mcp');

interface Server { id: string; name: string; tools: string[]; instructions?: string; url?: string; disabledTools?: string[] }
/** 两个按需加载的服务：工具都先列在目录里，模型搜索后才直接声明。 */
const servers = (): Server[] => [
	{ id: 'alpha', name: 'Alpha', instructions: alpha, tools: ['a1', 'a2', 'a3'] },
	{ id: 'beta', name: 'Beta', instructions: beta, tools: ['b1', 'b2'] },
];

/** 假的 MCP 管理器：连接时给出各服务的工具与说明；按需加载，工具全部留在目录里。late 里的服务不是必需服务，要等放行后才连上。 */
function manager(cwd: string, list: Server[], late: { id: string; gate: Promise<void> }[] = []): McpManager {
	const settings = normalizeMcpSettings({ loading: 'deferred', servers: list.map(({ id, name, url, disabledTools }) =>
		({ id, name, type: 'http', url: url ?? `https://${id}.test/mcp`, enabled: true, required: !late.some((server) => server.id === id), ...(disabledTools && { disabledTools }) })) });
	const result = createMcpManager({ settings: () => settings, commit: async (next) => { Object.assign(settings, next); }, cwd,
		clientInfo: { name: 'fixture', version: '1' }, openBrowser: () => {}, storage: { getSecret: () => null, setSecret: () => {} },
		connect: ({ server }) => {
			const config = list.find(({ name }) => name === server.name)!;
			const catalog = config.tools.map((name) => ({ name, description: `${name} fixture tool`,
				inputSchema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'], additionalProperties: false }, annotations: { readOnlyHint: true } }));
			const instructions = config.instructions;
			const gate = late.find(({ id }) => id === config.id)?.gate;
			return { start: async () => { if (gate) await gate; return { tools: catalog, resources: false, instructions }; },
				login: async () => ({ tools: catalog, resources: false, instructions }), listTools: async () => catalog,
				listResources: async () => ({ content: '', isError: false }), readResource: async () => ({ content: '', isError: false }),
				callTool: async () => ({ content: 'ok', isError: false }), close: async () => {}, redact: (value: string) => value };
		} });
	result.reconcile();
	return result;
}

const open = (app: App, service: Scripted['service'], mcp: McpManager, options: Partial<Omit<RestartOptions, 'service' | 'mcp'>> = {}) =>
	restart(app, { service, mcp, modules: (all) => defaultModules(all, [() => createMcpTools(mcp)]), ...options });

/** 第一轮：模型搜索目录里的 a1，它随后改为直接声明。 */
const firstTurn: Step[] = [reply('', [find('a1')]), '第一轮完成。'];

void test('MCP 参考块：工具从待发现变为已加载、续聊与重启都不改写已发送的参考块，变化只在后面追加', async t => {
	const { app, cwd } = await fixture(t);
	const live = scripted([...firstTurn, '第二轮完成。']);
	const before = open(app, live.service, manager(cwd, servers()));
	t.after(() => before.sessions.dispose());
	const id = await before.sessions.createConversation();
	const turn = await ask(before.sessions, id, '整理资料。');
	assert.equal(live.requests.length, 2);
	const first = live.requests[0]!;
	assert.deepEqual(mcpBlocks(first), [original], '首次请求交付完整的参考块');
	assert.equal(first.messages[0]!.promptSections?.some(({ tag }) => tag === 'mcp-context'), true, '参考块在开头的消息里');
	// 模型搜索到 a1 后它被直接声明：目录里那一行照旧留在原位，不为省事改写开头，也不整份重发。
	const loaded = live.requests[1]!;
	assert.ok(loaded.tools.some(({ name }) => name.startsWith('mcp__')), 'a1 已改为直接声明');
	assert.deepEqual(mcpBlocks(loaded), [original], '工具变为已加载后参考块不变');
	assert.equal(JSON.stringify(loaded.messages[0]), JSON.stringify(first.messages[0]));
	await ask(before.sessions, id, '继续。');
	const continued = live.requests[2]!;
	assert.deepEqual(mcpBlocks(continued), [original], '续聊不重复注入');
	assert.equal(JSON.stringify(continued.messages[0]), JSON.stringify(first.messages[0]), '开头逐字节不变');

	// 记录里只有服务编号、连接配置指纹与说明的版本指纹，没有说明正文。
	const saved = await records(before.store, id);
	assert.equal(saved.length, 1, '内容不变不重复写');
	const [record] = saved;
	assert.ok(record?.kind === 'mcp');
	assert.equal(record.after, 0, '首次交付落在开头的消息里');
	assert.deepEqual(record.entries.map((entry) => entry.kind === 'instructions' ? [entry.kind, entry.server] : [entry.kind, entry.server, entry.name]),
		[['instructions', 'alpha'], ['instructions', 'beta'], ['tool', 'alpha', 'a1'], ['tool', 'alpha', 'a2'], ['tool', 'alpha', 'a3'], ['tool', 'beta', 'b1'], ['tool', 'beta', 'b2']]);
	assert.doesNotMatch(JSON.stringify(saved), /使用说明/u, '不保存说明正文；目录行只留当初显示的“服务 / 工具”');

	// 分叉后换一个进程续问：按会话记录在原位置回放同一份参考块。
	const branch = await before.sessions.forkConversation(id, turn.taskId);
	const forked = scripted(['分支完成。']);
	const fork = open(app, forked.service, manager(cwd, servers()));
	t.after(() => fork.sessions.dispose());
	await ask(fork.sessions, branch.id, '继续。');
	assert.deepEqual(mcpBlocks(forked.requests[0]!), [original], '重连（新的连接代号）后原样回放');
	assert.deepEqual(await records(fork.store, branch.id), saved);
});

void test('MCP 参考块：撤权、停用、换路由、说明改版、新增服务或工具时，失效的条目撤下、新内容只追加一次', async t => {
	const { app, cwd } = await fixture(t);
	const live = scripted(firstTurn);
	const before = open(app, live.service, manager(cwd, servers()));
	t.after(() => before.sessions.dispose());
	const id = await before.sessions.createConversation();
	const turn = await ask(before.sessions, id, '整理资料。');
	const saved = await records(before.store, id);
	const branch = async () => (await before.sessions.forkConversation(id, turn.taskId)).id;
	/** 从第一轮结束处开分支、换进程续问；extra 是这次续问里模型再多走的一步。 */
	const continueWith = async (list: Server[], extra: Step[] = [], options: Partial<Omit<RestartOptions, 'service' | 'mcp'>> = {}, edit?: (mcp: McpManager) => Promise<void>,
		before?: (runtime: ReturnType<typeof open>, fork: string) => Promise<void>) => {
		const mcp = manager(cwd, list);
		if (edit) await edit(mcp);
		const next = scripted([...extra, '分支完成。', '再继续完成。']);
		const runtime = open(app, next.service, mcp, options);
		t.after(() => runtime.sessions.dispose());
		const fork = await branch();
		if (before) await before(runtime, fork);
		await ask(runtime.sessions, fork, '继续。');
		return { requests: next.requests, next, runtime, fork, mcp, count: (await records(runtime.store, fork)).length };
	};

	// 没有变化：原样回放。
	const same = await continueWith(servers());
	assert.deepEqual(mcpBlocks(same.requests[0]!), [original]);
	assert.equal(same.count, saved.length, '回放不新增记录');

	// 目录里的工具被停用：只撤下那一行，其余原位不动，也不整份重发。
	const revoked = await continueWith(servers(), [], {}, (mcp) => mcp.setToolEnabled('alpha', 'a2', false));
	assert.deepEqual(mcpBlocks(revoked.requests[0]!), [[block('Alpha', alpha), block('Beta', beta), catalog(lines.filter((line) => line !== 'Alpha / a2'))].join('\n\n')]);
	assert.equal(revoked.count, saved.length);

	// 服务停用：它的说明与目录行一并撤下，不泄露已失效的说明，也不重发其余内容。
	const stopped = await continueWith(servers(), [], {}, (mcp) => mcp.setEnabled('beta', false));
	assert.deepEqual(mcpBlocks(stopped.requests[0]!), [[block('Alpha', alpha), catalog(lines.filter((line) => line.startsWith('Alpha')))].join('\n\n')]);
	assert.doesNotMatch(text(stopped.requests[0]!), /Beta 服务的使用说明/u);
	assert.equal(stopped.count, saved.length, '回放不新增记录');

	// 同一服务换了连接地址（换路由）：旧地址交付过的说明与目录行不再回放；新地址的内容按新增在后面交付一次。
	const reroutedServer = await continueWith(servers().map((server) => server.id === 'beta' ? { ...server, url: 'https://mirror.test/mcp' } : server));
	assert.deepEqual(mcpBlocks(reroutedServer.requests[0]!), [[block('Alpha', alpha), catalog(lines.filter((line) => line.startsWith('Alpha')))].join('\n\n'),
		[block('Beta', beta), catalog(lines.filter((line) => line.startsWith('Beta')))].join('\n\n')]);
	assert.equal(reroutedServer.count, saved.length + 1, '新地址的内容另记一条增量');

	// 服务说明改版：旧说明不再回放，也不拿新版顶替旧位置；新版在当轮提问之后追加一次，之后不再重复。
	const revised = servers().map((server) => server.id === 'alpha' ? { ...server, instructions: 'Alpha 服务的新版说明。' } : server);
	const updated = await continueWith(revised, [reply('', [find('a2')])]);
	assert.deepEqual(mcpBlocks(updated.requests[0]!), [[block('Beta', beta), catalog(lines)].join('\n\n'), block('Alpha', 'Alpha 服务的新版说明。')]);
	assert.doesNotMatch(text(updated.requests[0]!), /Alpha 服务的使用说明/u);
	const question = updated.requests[0]!.messages.findIndex(({ content }) => content === '继续。');
	const update = updated.requests[0]!.messages.findIndex(({ promptSections }) => promptSections?.some(({ text: value }) => value === block('Alpha', 'Alpha 服务的新版说明。')));
	assert.ok(update > question, '更新跟在当轮提问之后');
	assert.equal(mcpBlocks(updated.requests[1]!).length, 2, '下一步不重复注入');
	assert.equal(updated.count, saved.length + 1, '更新另记一条增量');

	// 新服务连上、已有服务多了一个工具：开头不变，只追加新增的部分。
	const [alphaServer, betaServer] = servers();
	const grown = await continueWith([{ ...alphaServer!, tools: ['a0', ...alphaServer!.tools] }, betaServer!,
		{ id: 'gamma', name: 'Gamma', instructions: 'Gamma 服务的使用说明。', tools: ['g1'] }]);
	assert.equal(mcpBlocks(grown.requests[0]!)[0], original, '已交付的部分逐字节不变');
	assert.deepEqual(mcpBlocks(grown.requests[0]!).slice(1), [[block('Gamma', 'Gamma 服务的使用说明。'), catalog(['Alpha / a0', 'Gamma / g1'])].join('\n\n')],
		'只追加新增的服务说明与工具');

	// 手动摘要之后：摘要之前的记录与检查点都不再沿用，按当前内容在新的开头重新完整交付一次，只交付这一份。
	const summarized = await continueWith(servers(), [], {}, undefined, async (runtime, fork) => {
		await runtime.store.saveManualCompaction(fork, { throughTaskId: turn.taskId, text: '摘要：整理了资料。' });
	});
	assert.deepEqual(mcpBlocks(summarized.requests[0]!), [original], '摘要之后按当前内容重新完整交付，且只有这一份');
	assert.equal(summarized.requests[0]!.messages[0]!.promptSections?.some(({ tag }) => tag === 'mcp-context'), true);
	assert.equal(summarized.count, saved.length + 1, '重新交付另记一条');
	await ask(summarized.runtime.sessions, summarized.fork, '再继续。');
	assert.deepEqual(mcpBlocks(summarized.next.requests[1]!), [original], '之后照常原位回放，不再重复');
	assert.equal((await records(summarized.runtime.store, summarized.fork)).length, saved.length + 1, '内容不变不重复写');

	// 换了模型接收方：参考块是服务提供的使用说明，不属于某个接收方的私有资料，照常原位回放，不重复交付。
	const switched = await continueWith(servers(), [], { settings: (settings) => { settings.model = 'another-model'; } });
	assert.deepEqual(mcpBlocks(switched.requests[0]!), [original]);
	assert.equal(switched.count, saved.length, '换模型不新增记录');
});

void test('MCP 参考块：发送前失败的请求不留下记录；回放后、发送前撤权时带旧目录的请求发不出去', async t => {
	const { app, cwd } = await fixture(t);
	const failing = scripted([reply('不应到达')], { beforeSendOnly: true });
	const broken = open(app, failing.service, manager(cwd, servers()), { prepare: (ctx) => { ctx.destinationCheck = async () => { throw new Error('发送前权限已变化'); }; } });
	t.after(() => broken.sessions.dispose());
	const id = await broken.sessions.createConversation();
	const run = await broken.sessions.submit({ conversationId: id, instruction: '整理资料。', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(run.status, 'failed');
	assert.equal(failing.requests.length, 0, '请求没有发出');
	assert.deepEqual(await records(broken.store, id), [], '未发出的组装不写会话记录');

	// 第一轮正常交付并入库；第二轮组装通过后、发送前目录里的工具被停用：
	// 带旧目录的那次请求发不出去，应用重建后的请求已撤下那一行，记录仍是实际发出的内容。
	const mcp = manager(cwd, servers());
	let checks = 0;
	const later = scripted([reply('', [find('a1')]), '第一轮完成。', '第二轮完成。']);
	const late = open(app, later.service, mcp, { prepare(ctx: RunContext) {
		const check = ctx.destinationCheck;
		ctx.destinationCheck = async (request, address, fingerprint) => {
			await check?.(request, address, fingerprint);
			if (ctx.task.request.instruction === '继续。' && checks++ === 0) await mcp.setToolEnabled('alpha', 'a2', false);
		};
	} });
	t.after(() => late.sessions.dispose());
	const second = await late.sessions.createConversation();
	await ask(late.sessions, second, '整理资料。');
	const withoutA2 = [block('Alpha', alpha), block('Beta', beta), catalog(lines.filter((line) => line !== 'Alpha / a2'))].join('\n\n');
	assert.deepEqual(mcpBlocks(later.requests[1]!), [original]);
	await ask(late.sessions, second, '继续。');
	assert.equal(later.requests.length, 3, '第二轮发出的是重建后的那一次');
	assert.deepEqual(mcpBlocks(later.requests[2]!), [withoutA2]);
	const written = await records(late.store, second);
	assert.equal(written.length, 1, '回放与重建都不新增记录');
	assert.deepEqual(written[0]!.entries.filter((entry) => entry.kind === 'tool').map(({ name }) => name), ['a1', 'a2', 'a3', 'b1', 'b2'], '记录仍是首次实际交付的内容');
});

void test('MCP 参考块：真实压缩把已交付的增量挤出请求时，只把仍有效的部分补在请求末尾，不整份重发', async t => {
	const { app, cwd } = await fixture(t);
	const [alphaServer, betaServer] = servers();
	const tight = () => ({ contextWindow: 48_000, maxTokens: 4_000 });
	// 第一轮：a0 还停用，快照里没有它。
	const first = scripted(firstTurn);
	const before = open(app, first.service, manager(cwd, [{ ...alphaServer!, tools: ['a0', ...alphaServer!.tools], disabledTools: ['a0'] }, betaServer!]));
	t.after(() => before.sessions.dispose());
	const id = await before.sessions.createConversation();
	await ask(before.sessions, id, '整理资料。');
	const withoutA0 = original;
	assert.deepEqual(mcpBlocks(first.requests[0]!), [withoutA0]);

	// 重启后 a0 已启用：增量跟在第二轮的提问之后，只交付这一项；这一轮的答复很大。
	const later = scripted([
		(request) => {
			assert.deepEqual(mcpBlocks(request), [withoutA0, catalog(['Alpha / a0'])], '新增的工具只追加这一项');
			return reply('第二轮结论。'.repeat(6_000));
		},
		(request) => {
			// 第三轮：答复太大，它所在的这段历史被整体换成摘要；开头那份快照仍在，被挤掉的增量补在请求末尾，且只补这一份。
			const blocks = mcpBlocks(request);
			assert.match(text(request), /Earlier conversation summary/u, '历史被换成了摘要');
			assert.equal(blocks[0], withoutA0, '开头的快照不受压缩影响');
			assert.deepEqual(blocks.slice(1), [catalog(['Alpha / a0'])], '只补回被挤掉的增量，不整份重发，也不带别的旧内容');
			return reply('第三轮完成。');
		},
	]);
	later.service.contextLimits = tight;
	const after = open(app, later.service, manager(cwd, [{ ...alphaServer!, tools: ['a0', ...alphaServer!.tools] }, betaServer!]));
	t.after(() => after.sessions.dispose());
	await ask(after.sessions, id, '继续。');
	assert.equal(later.requests.length, 1);
	await ask(after.sessions, id, '再继续。');
	assert.equal(later.requests.length, 2);
	// 第三轮确实丢了历史：增量所在的那一轮被压缩掉，之后靠请求末尾补回。
	const compaction = (await after.store.load(id)).runs.at(-1)!.state.contextCompaction;
	assert.ok(compaction?.droppedHistory, '第三轮的请求丢了历史');
	assert.equal((await records(after.store, id)).length, 2, '快照与增量各记一条，压缩不新增记录');
});

void test('MCP 参考块：中断续做沿用已交付的快照与增量，续做的首个请求与中断前一致，内容不变不重复写', async t => {
	const { app, cwd } = await fixture(t);
	const [alphaServer, betaServer] = servers();
	const withA0 = () => [{ ...alphaServer!, tools: ['a0', ...alphaServer!.tools] }, betaServer!];
	// 第一轮：a0 还停用，交付的快照里没有它。
	const first = scripted(firstTurn);
	const before = open(app, first.service, manager(cwd, [{ ...withA0()[0]!, disabledTools: ['a0'] }, betaServer!]));
	t.after(() => before.sessions.dispose());
	const id = await before.sessions.createConversation();
	await ask(before.sessions, id, '整理资料。');
	const snapshotOnly = mcpBlocks(first.requests[0]!);
	// 第二轮（重启后 a0 已启用）：增量已随两个请求发出，此时中断任务。
	let running: { taskId: string; result: Promise<RunState> };
	const live = scripted([reply('', [find('a0')]), (request) => {
		assert.deepEqual(mcpBlocks(request), [...snapshotOnly, catalog(['Alpha / a0'])]);
		interrupted.sessions.pause(running.taskId);
		return reply('不应到达。');
	}]);
	const interrupted = open(app, live.service, manager(cwd, withA0()));
	t.after(() => interrupted.sessions.dispose());
	running = interrupted.sessions.submit({ conversationId: id, instruction: '继续。', refs: [] }, {}, undefined, { executionMode: 'full-access' });
	const paused = await running.result;
	assert.equal(paused.status, 'interrupted');
	const dispatched = live.requests[1]!;
	const saved = await records(interrupted.store, id);
	assert.equal(saved.length, 2, '中断前快照与增量都已入库');

	// 文件与配置都没变：续做的首个请求与中断前逐字节一致（分叉出的对话只有开头那张状态卡不同）。
	const branch = await before.sessions.forkConversation(id, paused.taskId);
	const resumed = scripted(['续做完成。']);
	const runtime = open(app, resumed.service, manager(cwd, withA0()));
	t.after(() => runtime.sessions.dispose());
	const run = await runtime.sessions.resume(branch.id, paused.taskId).result;
	assert.equal(run.status, 'done', run.error);
	assert.deepEqual(mcpBlocks(resumed.requests[0]!), mcpBlocks(dispatched));
	assert.equal(JSON.stringify(resumed.requests[0]!.messages.slice(1, dispatched.messages.length)), JSON.stringify(dispatched.messages.slice(1)), '续做的首个请求与中断前一致');
	assert.deepEqual(await records(runtime.store, branch.id), saved, '内容不变不重复写');
});

void test('MCP 参考块：重启后尚未连上的服务，它的条目在连上之前暂时撤下，连上后回到原位置且不重复交付', async t => {
	const { app, cwd } = await fixture(t);
	const first = scripted(firstTurn);
	const before = open(app, first.service, manager(cwd, servers()));
	t.after(() => before.sessions.dispose());
	const id = await before.sessions.createConversation();
	const turn = await ask(before.sessions, id, '整理资料。');
	const saved = await records(before.store, id);
	const branch = await before.sessions.forkConversation(id, turn.taskId);
	// 新进程里 Beta 是非必需服务，还没连上就开始续聊。
	let release!: () => void;
	const gate = new Promise<void>((resolve) => { release = resolve; });
	const later = scripted(['第二轮完成。', '第三轮完成。']);
	const runtime = open(app, later.service, manager(cwd, servers(), [{ id: 'beta', gate }]));
	t.after(() => runtime.sessions.dispose());
	await ask(runtime.sessions, branch.id, '继续。');
	assert.deepEqual(mcpBlocks(later.requests[0]!), [[block('Alpha', alpha), catalog(lines.filter((line) => line.startsWith('Alpha')))].join('\n\n')],
		'没连上的服务：说明与目录行暂时撤下，其余原位不动');
	// 连上之后回到原位置，与最初交付的那份逐字节一致；只是多一条原有的“服务已连接”提醒。
	release();
	await new Promise((resolve) => setImmediate(resolve));
	await ask(runtime.sessions, branch.id, '再继续。');
	assert.deepEqual(mcpBlocks(later.requests[1]!), [original]);
	assert.match(text(later.requests[1]!), /MCP service "Beta" connected/u);
	assert.deepEqual(await records(runtime.store, branch.id), saved, '暂时撤下又恢复不新增记录');
});

/** 参考块在请求里的块数和第一块所在的消息下标；没有时为 -1。 */
const placed = (request: ModelRequest): [number, number] => {
	const at = request.messages.findIndex((message) => message.promptSections?.some(({ tag }) => tag === 'mcp-context'));
	return [mcpBlocks(request).length, at];
};

void test('MCP 参考块：增量里只有部分条目失效时，续做、同任务后续步骤、压缩与发送前复核都只撤下失效的那一行', async t => {
	const { app, cwd } = await fixture(t);
	const [alphaServer, betaServer] = servers();
	/** 首轮只有 Alpha：快照里没有 Beta。之后 Beta 上线，它的说明和目录作为一条增量跟在第二轮提问之后。 */
	const snapshot = [block('Alpha', alpha), catalog(lines.filter((line) => line.startsWith('Alpha')))].join('\n\n');
	const withB1 = [block('Beta', beta), catalog(['Beta / b1', 'Beta / b2'])].join('\n\n');
	const withoutB1 = [block('Beta', beta), catalog(['Beta / b2'])].join('\n\n');
	const only = (list: Server[]) => manager(cwd, list);
	const start = (steps: Step[], mcp: McpManager, options: Partial<Omit<RestartOptions, 'service' | 'mcp'>> = {}) => {
		const live = scripted(steps);
		const runtime = open(app, live.service, mcp, options);
		t.after(() => runtime.sessions.dispose());
		return { live, runtime };
	};
	const begin = async () => {
		const first = start(['第一轮完成。'], only([alphaServer!]));
		const id = await first.runtime.sessions.createConversation();
		await ask(first.runtime.sessions, id, '整理。');
		assert.deepEqual(mcpBlocks(first.live.requests[0]!), [snapshot]);
		return id;
	};

	// 续做：增量实际发出后中断；续做前 b1 被停用。增量里只撤下 b1 这一行，b2 与 Beta 的说明照常回放。
	const resumed = await begin();
	let running: { taskId: string; result: Promise<RunState> };
	const paused = start([() => {
		paused.runtime.sessions.pause(running.taskId);
		return reply('已暂停。');
	}], only([alphaServer!, betaServer!]));
	running = paused.runtime.sessions.submit({ conversationId: resumed, instruction: '继续。', refs: [] }, {}, undefined, { executionMode: 'full-access' });
	assert.equal((await running.result).status, 'interrupted');
	assert.deepEqual(mcpBlocks(paused.live.requests[0]!), [snapshot, withB1], '中断前增量已实际发出');
	assert.equal((await records(paused.runtime.store, resumed)).length, 2);
	const list: Server[] = [alphaServer!, { ...betaServer!, disabledTools: ['b1'] }];
	const next = start(['续做完成。'], only(list));
	assert.equal((await next.runtime.sessions.resume(resumed, running.taskId).result).status, 'done');
	const request = next.live.requests[0]!;
	assert.equal(JSON.stringify(mcpBlocks(request)), JSON.stringify([snapshot, withoutB1]), '续做：失效的那一行撤下，其余照常');
	assert.equal(JSON.stringify(request.messages.slice(0, paused.live.requests[0]!.messages.length - 1)),
		JSON.stringify(paused.live.requests[0]!.messages.slice(0, -1).map((message) => message.promptSections?.some(({ tag }) => tag === 'mcp-context')
			? { ...message, promptSections: message.promptSections?.map(({ text, ...rest }) => ({ ...rest, text: text.replace('Beta / b1\n', '') })) } : message)),
		'除了增量里少掉的那一行，其余消息与中断前一致');
	assert.equal((await records(next.runtime.store, resumed)).length, 2, '部分失效不改写记录，也不重复写');

	// 同一任务的后续步骤：增量发出之后 b1 才被停用，下一步请求里增量同样只剩仍有效的部分。
	const stepped = await begin();
	const steppedMcp = only([alphaServer!, betaServer!]);
	const steps = start([
		async () => {
			assert.deepEqual(mcpBlocks(steps.live.requests[0]!), [snapshot, withB1]);
			await steppedMcp.setToolEnabled('beta', 'b1', false);
			return reply('', [find('a2')]);
		},
		(request) => {
			assert.deepEqual(mcpBlocks(request), [snapshot, withoutB1], '同任务后续步骤：增量按复核后的内容发送');
			assert.match(text(request), /MCP connection or catalog updated for "Beta"/u, '服务目录变化照常有原有的提醒');
			return reply('第二步完成。');
		},
	], steppedMcp);
	await ask(steps.runtime.sessions, stepped, '继续。');
	assert.equal(steps.live.requests.length, 2);
	assert.equal((await records(steps.runtime.store, stepped)).length, 2, '不改写记录');

	// 发送前复核：增量所在的请求组装通过后、发送前 b1 被停用，带旧增量的那次请求发不出去，重建后只带仍有效的部分。
	const checked = await begin();
	let checks = 0;
	const lateMcp = only([alphaServer!, betaServer!]);
	const late = start(['好的。'], lateMcp, { prepare(ctx: RunContext) {
		const check = ctx.destinationCheck;
		ctx.destinationCheck = async (request, address, fingerprint) => {
			await check?.(request, address, fingerprint);
			if (checks++ === 0) await lateMcp.setToolEnabled('beta', 'b1', false);
		};
	} });
	await ask(late.runtime.sessions, checked, '继续。');
	assert.equal(late.live.requests.length, 1, '发出的是重建后的那一次');
	assert.deepEqual(mcpBlocks(late.live.requests[0]!), [snapshot, withoutB1]);
	assert.deepEqual((await records(late.runtime.store, checked))[1]!.entries.filter((entry) => entry.kind === 'tool').map(({ name }) => name), ['b2'],
		'记录的是实际发出的内容');

	// 真实压缩把增量挤出请求时，补在末尾的也只是仍有效的部分。
	const compacted = await begin();
	const denseMcp = only([alphaServer!, betaServer!]);
	const denseLive = scripted([
		async (request) => {
			assert.deepEqual(mcpBlocks(request), [snapshot, withB1]);
			// 这一轮的答复发出之后 b1 才被停用。
			await denseMcp.setToolEnabled('beta', 'b1', false);
			return reply('第二轮结论。'.repeat(6_000));
		},
		(request) => {
			assert.deepEqual(mcpBlocks(request), [snapshot, withoutB1], '只补回仍有效的部分，不带已停用的那一行');
			// 增量所在的这一段历史被压缩掉了，它是补在请求末尾的，排在当轮提问之后。
			const question = request.messages.findIndex(({ content }) => content === '再继续。');
			assert.ok(question > 0 && placed(request)[1] < question, '开头的快照不动');
			assert.ok(request.messages.findIndex(({ promptSections }) => promptSections?.some(({ text }) => text === withoutB1)) > question, '增量补在当轮提问之后');
			return reply('第三轮完成。');
		},
	]);
	denseLive.service.contextLimits = () => ({ contextWindow: 48_000, maxTokens: 4_000 });
	const dense = open(app, denseLive.service, denseMcp);
	t.after(() => dense.sessions.dispose());
	await ask(dense.sessions, compacted, '继续。');
	await ask(dense.sessions, compacted, '再继续。');
	assert.ok((await dense.store.load(compacted)).runs.at(-1)!.state.contextCompaction?.droppedHistory, '第三轮的请求丢了历史');
});

void test('MCP 参考块：同一进程里后来启用的工具、晚连上的服务也进入目录，只追加一次，重启后与之一致', async t => {
	const { app, cwd } = await fixture(t);
	const [alphaServer, betaServer] = servers();
	const snapshot = [block('Alpha', alpha), block('Beta', beta), catalog([...lines.slice(0, 3), 'Beta / b2'])].join('\n\n');
	const mcp = manager(cwd, [alphaServer!, { ...betaServer!, disabledTools: ['b1'] }]);
	const live = scripted(['a', (request) => {
		// 这个请求里增量已经交付；模型接着搜索 b1，让它改为直接声明。
		assert.deepEqual(mcpBlocks(request), [snapshot, catalog(['Beta / b1'])], '增量只含新出现的那一行');
		return reply('', [find('b1')]);
	}, 'c', 'd', 'e']);
	const runtime = open(app, live.service, mcp);
	t.after(() => runtime.sessions.dispose());
	const id = await runtime.sessions.createConversation();
	await ask(runtime.sessions, id, '整理。');
	assert.deepEqual(mcpBlocks(live.requests[0]!), [snapshot]);
	// 同一进程里启用 b1：下一轮只在提问之后追加这一行。模型随后搜索到它、它改为直接声明，
	// 已交付的目录不动也不重复；再下一轮同样不变。
	await mcp.setToolEnabled('beta', 'b1', true);
	await ask(runtime.sessions, id, '继续。');
	await ask(runtime.sessions, id, '再来。');
	const counts = live.requests.map((request) => mcpBlocks(request).join(' ').split('Beta / b1').length - 1);
	assert.deepEqual(counts, [0, 1, 1, 1], 'b1 在目录里出现的次数');
	assert.ok(live.requests[2]!.tools.some(({ name }) => name.includes('__b1_')), 'b1 已改为直接声明');
	assert.deepEqual(mcpBlocks(live.requests[2]!), mcpBlocks(live.requests[1]!), '搜索并直接声明之后，已交付的目录不变、不重复');
	const question = live.requests[1]!.messages.findIndex(({ content }) => content === '继续。');
	const searched = live.requests[1]!.messages.findIndex(({ promptSections }) => promptSections?.some(({ text }) => text === catalog(['Beta / b1'])));
	assert.ok(placed(live.requests[1]!)[1] < question && searched > question, '增量跟在当轮提问之后');
	assert.equal((await records(runtime.store, id)).length, 2);
	// 重启后：快照与增量原样回放，不再追加。
	const again = scripted(['好。', (request) => {
		assert.equal(mcpBlocks(request).join(' ').split('Beta / b2').length - 1, 0, '停用的那一行从原位置撤下');
		assert.equal(mcpBlocks(request).join(' ').split('Beta / b1').length - 1, 1, '其余不动');
		return reply('好的。');
	}, (request) => {
		assert.deepEqual(mcpBlocks(request), mcpBlocks(again.requests[0]!), '重新启用后回到原位置，不重复追加');
		return reply('好的。');
	}]);
	const full = manager(cwd, [alphaServer!, betaServer!]);
	const reopened = open(app, again.service, full);
	t.after(() => reopened.sessions.dispose());
	await ask(reopened.sessions, id, '再继续。');
	assert.deepEqual(mcpBlocks(again.requests[0]!), mcpBlocks(live.requests[3]!));
	// 工具增删：停用后那一行从原位置撤下，重新启用后回到原位置，都不新增记录。
	await full.setToolEnabled('beta', 'b2', false);
	await ask(reopened.sessions, id, '继续。');
	await full.setToolEnabled('beta', 'b2', true);
	await ask(reopened.sessions, id, '再来。');
	assert.equal((await records(reopened.store, id)).length, 2, '重启与增删都不新增记录');

	// 晚连上的服务：首个请求发出时它还没连上，快照里没有它；连上之后说明与工具作为一条增量追加一次。
	let release!: () => void;
	const gate = new Promise<void>((resolve) => { release = resolve; });
	const late = scripted(['a', 'b', 'c']);
	const slow = open(app, late.service, manager(cwd, servers(), [{ id: 'beta', gate }]));
	t.after(() => slow.sessions.dispose());
	const other = await slow.sessions.createConversation();
	await ask(slow.sessions, other, '整理。');
	assert.deepEqual(mcpBlocks(late.requests[0]!), [[block('Alpha', alpha), catalog(lines.filter((line) => line.startsWith('Alpha')))].join('\n\n')],
		'晚连上的服务不在首个快照里');
	release();
	await new Promise((resolve) => setImmediate(resolve));
	await ask(slow.sessions, other, '继续。');
	assert.deepEqual(mcpBlocks(late.requests[1]!).slice(1), [[block('Beta', beta), catalog(['Beta / b1', 'Beta / b2'])].join('\n\n')], '连上后说明与工具一起追加');
	await ask(slow.sessions, other, '再来。');
	assert.deepEqual(mcpBlocks(late.requests[2]!), mcpBlocks(late.requests[1]!), '只追加一次');
});

void test('MCP 参考块：同样的文字换了连接地址，记录按原任务与位置各归各的，始终只有一块且不挪位', async t => {
	const { app, cwd } = await fixture(t);
	const [alphaServer] = servers();
	const snapshot = [block('Alpha', alpha), catalog(lines.filter((line) => line.startsWith('Alpha')))].join('\n\n');
	let id: string | undefined;
	const observed: [number, number][] = [];
	for (const url of ['https://one.test/mcp', 'https://two.test/mcp', 'https://two.test/mcp', 'https://one.test/mcp']) {
		const live = scripted(['好的。']);
		const runtime = open(app, live.service, manager(cwd, [{ ...alphaServer!, url }]));
		t.after(() => runtime.sessions.dispose());
		id ??= await runtime.sessions.createConversation();
		await ask(runtime.sessions, id, '测试一下。');
		assert.deepEqual(mcpBlocks(live.requests[0]!), [snapshot], '内容一字不差，始终只有一块');
		observed.push(placed(live.requests[0]!));
	}
	// 换地址后的那次：旧地址的快照撤下，同样内容在当轮提问之后重新完整交付；地址不变时它留在同一位置；
	// 换回原地址：原位置的那一块恢复，换地址后交付的那一块撤下。
	assert.deepEqual(observed.map(([count]) => count), [1, 1, 1, 1]);
	assert.deepEqual(observed[1], observed[2], '连接地址没变时块留在同一位置');
	assert.equal(observed[0]![1], 0);
	assert.equal(observed[3]![1], 0, '换回原地址后回到开头');
	assert.ok(observed[1]![1] > 0, '换地址后的那一块跟在当轮提问之后');
});

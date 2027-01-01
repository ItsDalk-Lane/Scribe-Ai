import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import fs, { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { App } from 'obsidian';
import { createModelService } from '../../communication/providers';
import { createNodeFetch } from '../../communication/nodeFetch';
import { observeOutbound } from '../../communication/outboundLog';
import { createAgentLoop } from '../../runtime/agentLoop';
import { bindAgent } from '../../runtime/createAgent';
import { createModelCoordinator } from '../../runtime/modelCoordinator';
import { createRunState } from '../../runtime/runState';
import { createToolCoordinator } from '../../runtime/toolCoordinator';
import { emptyModelResponse, fixtureToolIntents } from '../../runtime/tests/agentFixture';
import { createToolLayer } from '../../tools';
import { automationDraftTool } from '../../tools/automationDraftTool';
import { createMediaTools } from '../../tools/external/mediaTools';
import { createMcpManager } from '../../tools/external/mcp';
import { normalizeMcpSettings } from '../../tools/external/mcpConfig';
import { createWebSearchService } from '../../tools/external/webTools';
import { normalizeWebSearchSettings } from '../../tools/external/webSearchSettings';
import { subagentRequestTool } from '../../tools/subagentTools';
import { assertBuiltinTool, assertEnglishTool } from '../../tools/tests/toolLanguage';
import type { CredentialStore, ModelRequest, ModelResponse, ModelService, RunObserver, RuntimeLayer, ToolCall, Transport } from '../../types';
import { repeatedOperation } from '../../tools/toolCatalog';
import { createContextBuilder } from '../context/contextBuilder';
import { promptText } from '../context/promptXml';
import { createSkillRegistry } from '../context/skills';
import { buildSystemPrompt } from '../context/systemPrompt';
import { buildWorkspaceSystemPrompt, workspaceToolDescription } from '../context/workspacePrompt';
import { createSessionController } from '../sessionController';
import { queuedModelDestination } from '../settings/modelConnection';
import { normalizeSettings } from '../settings/defaults';
import { createConversationStore } from '../storage/conversationStore';
import { initializeLocalState } from '../storage/localState';
import { testSecretStorage } from './testSecretStorage';

/**
 * 量测真实入口最终发给模型的工具数组，作为后续重构的基线。
 * 装配照搬生产入口（工具层全量注册 → 上下文组装 → 会话执行），只把出站流换成记录替身。
 * 设置 SCRIBE_TOOL_SURFACE=1 打印明细表。
 * 常规首包不超过 20 个独立工具。与上下文预算保持一致，同时限制序列化后的字符数和 UTF-8 字节数。
 */

// 真实目录里的文字模型：能力与上下文窗口都由生产解析入口给出，不手工声明。
const providerId = 'openai';
const model = 'gpt-5.2';

interface Surface {
	chars: number;
	count: number;
	bytes: number;
	names: string[];
}

function surfaceOf(request: ModelRequest): Surface {
	const json = JSON.stringify(request.tools);
	return { count: request.tools.length, chars: json.length, bytes: Buffer.byteLength(json),
		names: request.tools.map(({ name }) => name).sort() };
}

/** 记录替身：收下每次出站请求，按场景给出回复，让本轮正常收尾。 */
function recorder(service: Pick<ModelService, 'modelOrigin'>, decide: (request: ModelRequest) => ModelResponse) {
	const requests: ModelRequest[] = [];
	const stream: ModelService['stream'] = (request) => {
		requests.push(request);
		const response = decide(request);
		const origin = service.modelOrigin?.(request);
		const address = origin ? origin + '/v1/chat/completions' : undefined;
		const confirmed = address ? request.beforeSend?.(address) : undefined;
		return {
			async *[Symbol.asyncIterator]() {
				await confirmed;
				// 真实派发才记下发送地址，侧聊据此沿用主聊已批准的接收方。
				if (address) await request.onTransmission?.(address);
				// 与真实服务一致：请求实际发出后才提交窗口与派发状态。
				if (address) await request.onDispatch?.(address, 0);
				if (response.content) yield { type: 'text_delta', delta: response.content, contentIndex: 0 };
			},
			result: () => Promise.resolve(response),
			cancel() {},
		};
	};
	return { requests, stream };
}

/** 生产装配的等价搭建：全量工具层、真实模型资料、真实技能与本机状态。 */
async function assembly(t: TestContext, stream: ModelService['stream'], configured = false, vaultExtensions: string[] = [], browserEnabled?: boolean,
	ui?: Parameters<typeof buildSystemPrompt>[1]) {
	const root = await realpath(await mkdtemp(join(tmpdir(), 'scribe-tool-surface-')));
	t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
	const cwd = join(root, 'vault');
	const directory = join(root, 'conversations');
	await mkdir(cwd);
	await mkdir(directory);
	const app = {
		...(browserEnabled !== undefined && { internalPlugins: { getEnabledPluginById: () => browserEnabled } }),
		workspace: { getActiveFile: () => null },
		// 桌面端核心搜索插件注册了这个入口，原生搜索工具据此判定可用。
		cli: { handlers: new Map([['search', { handler: () => Promise.resolve('No matches found.') }]]) },
		secretStorage: testSecretStorage(),
		loadLocalStorage: () => null, saveLocalStorage: () => {},
		vault: {
			adapter: { getBasePath: () => cwd, async process(path: string, update: (content: string) => string) {
				const file = join(cwd, path);
				await writeFile(file, update(await readFile(file, 'utf8')));
			} },
			configDir: 'fixture-vault-config',
			getFileByPath: () => null,
			getFiles: () => vaultExtensions.map(extension => ({ extension })),
			create: (path: string, content: string) => writeFile(join(cwd, path), content, { flag: 'wx' }),
		},
	} as unknown as App;
	const settings = normalizeSettings({ providerId, model, providerModels: { [providerId]: [model] } });
	if (configured) {
		// 已关联密钥的搜索服务：搜索工具据此进入工具面。
		settings.webSearch = normalizeWebSearchSettings({ enabled: true, provider: 'tavily', credentialIds: { tavily: 'scribe-search' } });
		app.secretStorage.setSecret('scribe-search', 'fixture-search-key');
	}
	const credentials: CredentialStore = {
		read: async () => undefined, readSecret: async () => undefined, list: async () => [], modify: async (_id, update) => update(undefined), delete: async () => {},
	};
	const transport: Transport = { configure() {}, logs: () => [],
		fetch: () => assert.fail('量测不应发起真实网络请求') };
	const service = createModelService(credentials, transport, {});
	const store = createConversationStore(directory, undefined, directory, undefined, true);
	const clientInfo = { name: 'scribe-ai', version: '0.0.0' };
	const mcp = createMcpManager({ settings: () => settings.mcp ?? normalizeMcpSettings(undefined), commit: async () => {},
		storage: app.secretStorage, cwd, clientInfo, openBrowser: () => {} });
	const webSearch = createWebSearchService(settings, app.secretStorage, cwd, clientInfo);
	const media = createMediaTools({ settings, secrets: app.secretStorage,
		fetcher: createNodeFetch(undefined, { observer: observeOutbound }), conversations: store });
	const tools = createToolLayer(store.shellJobHistory, mcp, directory, webSearch.tools, app, media);
	const context = createContextBuilder(tools.registry, app);
	const models = createModelCoordinator({ ...service, stream }, context);
	const coordinator = createToolCoordinator(app, tools.executor);
	const runtime: RuntimeLayer = { newState: createRunState, createAgent: bindAgent(createAgentLoop(models, coordinator, mcp)),
		models, tools: coordinator };
	const skills = createSkillRegistry(app, settings, async () => {}, { draft: async () => false, install: async () => false }, mcp.isConnected);
	const localState = await initializeLocalState(join(root, 'state.json'), app, [], directory);
	if (configured) {
		const { recipientKey } = await import('../semantic/service');
		const route = queuedModelDestination({ providerId, model }, service.modelConnection);
		store.retrieval = { stamp: () => 1, recipient: recipientKey,
			capture: () => ({ at: Date.now(), recipient: recipientKey(route), chats: 'yes' }),
			canRead: () => true, chats: { search: async () => ({ items: [] }), verify: async () => true, markRecalled() {} },
		} as unknown as NonNullable<typeof store.retrieval>;
	}
	// 辅助请求（摘要、审核、媒体）不在量测范围内，真发出去就当作搭建错误。
	const sessions = createSessionController(app, settings, runtime, store, service.thinkingOptions,
		{ ...service, send: () => assert.fail('量测不应发起辅助模型请求') }, tools.shellJobs, skills, undefined, localState,
		undefined, undefined, ui && (() => ui));
	t.after(() => { sessions.dispose(); mcp.dispose(); });
	return { sessions, store, cwd, registry: tools.registry, settings, localState, destination: queuedModelDestination({ providerId, model }, service.modelConnection) };
}

void test('记忆工具描述符合固定契约，其余内置工具、按需工具和动态生成的参数说明统一使用英文', async t => {
	const { stream } = recorder({ modelOrigin: () => 'https://api.openai.com' }, () => emptyModelResponse(''));
	const { registry } = await assembly(t, stream, true, [], true);
	const draft = automationDraftTool(async () => assert.fail('仅检查定义'), async () => []);
	const all = [...registry.all(), ...draft()];
	for (const name of ['ObsidianSearch', 'BrowserExtract', 'DraftAutomation', 'web_search', 'report_to_parent']) {
		assert.ok(all.some(tool => tool.name === name), name);
	}
	for (const tool of all) {
		assertBuiltinTool(tool);
		const workspace = workspaceToolDescription(tool);
		assertEnglishTool(workspace);
		assert.doesNotMatch(JSON.stringify([workspace.description, workspace.inputSchema]), /\bvault\b/iu, tool.name);
	}
	const report = subagentRequestTool(registry.find('report_to_parent')!, {
		canSpawn: false, canAskParent: true, receiptAudit: true, execute: async () => assert.fail('仅检查定义'),
	}, false);
	assert.match(JSON.stringify(report.inputSchema), /receipt_groups/u);
	assertEnglishTool(report);
});

// 主聊、侧聊和计划都有输入区，界面会提供结构化提问入口；子助手没有。
const asking: RunObserver = { askUser: { available: () => true, request: () => assert.fail('量测不应发起结构化提问') } };

function calls(items: ToolCall[]): ModelResponse {
	return emptyModelResponse('', fixtureToolIntents(items));
}

for (const ui of ['en', 'zh-CN', 'zh-TW'] as const) {
	void test(`真实出站请求按场景选择系统提示，计算转写作只撤下任务提醒（${ui}）`, async t => {
		let parent: string | undefined;
		const { requests, stream } = recorder({ modelOrigin: () => 'https://api.openai.com' }, request => {
			if (request.calculationDelivery) return calls([{ id: 'calc', name: 'run_code', input: {
				source: { path: 'inputs' }, deliver: true,
				code: 'return {groups:{total:data.values.length},ids:data.values.map(r=>r.id).sort()};',
			} }]);
			if (parent && request.sessionId === parent && !request.messages.some(m => m.toolCallId === 'spawn')) {
				return calls([{ id: 'spawn', name: 'spawn_agent', input: { agent_type: 'worker', message: '核对指定资料。' } }]);
			}
			return emptyModelResponse('已完成。');
		});
		const { sessions, cwd } = await assembly(t, stream, false, [], undefined, ui);
		await mkdir(join(cwd, 'inputs'));
		for (const id of ['a', 'b']) await writeFile(join(cwd, 'inputs', id + '.json'), JSON.stringify({ id }));
		const submit = async (instruction: string, conversationId?: string, conversationKind?: 'dialog') => {
			const id = conversationId ?? await sessions.createConversation();
			const before = requests.length;
			const result = await sessions.submit({ conversationId: id, instruction, conversationKind, refs: [] },
				asking, undefined, { executionMode: 'full-access' }).result;
			assert.equal(result.status, 'done', result.error);
			const request = requests[before]!;
			if (request.calculationDelivery) {
				assert.equal(requests.length, before + 1);
				assert.equal(result.messages.at(-1)?.content, '{"groups":{"total":2},"ids":["a","b"]}');
			}
			return request;
		};
		const plain = await submit('请简述工作流要点。');
		const focusedPrompt = '只读，查找 #资料 各笔记的属性和小节并标注出处。';
		const focused = await submit(focusedPrompt);
		const repeated = await submit(focusedPrompt);
		assert.ok(focused.focusedTools && focused.tools.some(tool => tool.name === 'ObsidianSearch'));
		assert.equal(JSON.stringify(repeated.tools), JSON.stringify(focused.tools));
		const id = await sessions.createConversation();
		const calc = await submit('请分析「inputs」目录的全部数据文件。统计各组条数，返回 {"groups":{名称:数量},"ids":[标识,...]}。只读。仅回复 JSON 对象。', id);
		const write = await submit('请写一首关于春天的诗。', id);
		const analysis = await submit('请分析「inputs」目录的全部数据文件，统计各组条数并整理文字结论。只读。');
		const program = (request: ModelRequest) => request.tools.find(tool => tool.name === 'run_code');
		assert.ok(calc.calculationDelivery && program(calc));
		for (const request of [plain, focused, repeated, calc, write, analysis]) {
			assert.equal(request.system, buildSystemPrompt('chat', ui));
			if (request !== calc) assert.equal(request.calculationDelivery, undefined);
		}
		for (const request of [calc, analysis]) {
			assert.ok(request.focusedTools);
			const reminders = request.messages.filter(m => m.transient).map(promptText).join('\n');
			assert.match(reminders, /Compute once in run_code/u);
			assert.match(reminders, /The host records files, coverage and validation separately/u);
			assert.doesNotMatch(reminders, /\p{Script=Han}/u);
		}
		assert.deepEqual(program(write), program(calc));
		assert.deepEqual(program(analysis), program(calc));
		assert.doesNotMatch(JSON.stringify(write.messages), /Compute once in run_code|Suggested run_code patterns/u);
		const dialog = await submit('请解释什么是幂等性。', undefined, 'dialog');
		assert.equal(dialog.system, buildSystemPrompt('dialog', ui));
		assert.equal(program(dialog), undefined);
		const outside = join(dirname(cwd), 'workspace');
		await mkdir(outside);
		const workspaceId = await sessions.createConversation();
		const { workspace } = await sessions.previewWorkspace!(outside);
		await sessions.changeWorkspace!(workspaceId, workspace);
		const directory = await submit('请说明目录结构。', workspaceId);
		assert.equal(directory.system, buildWorkspaceSystemPrompt(ui));
		assert.doesNotMatch(JSON.stringify(directory.tools), /ObsidianSearch|\bvault\b/iu);
		parent = await sessions.createConversation();
		await submit('请委派一个子助手核对资料。', parent);
		const child = sessions.subagents!.snapshot(parent).agents[0]!;
		assert.equal(requests.find(r => r.sessionId === child.id)?.system, buildSystemPrompt('child', ui));
	});
}

/** 主对话一轮：默认执行模式由界面传入 ask。 */
async function mainRound(t: TestContext, executionMode: 'ask' | 'full-access', configured = false) {
	const { requests, stream } = recorder({ modelOrigin: () => 'https://api.openai.com' }, () => emptyModelResponse('已量测。'));
	const { sessions } = await assembly(t, stream, configured);
	const conversationId = await sessions.createConversation();
	const state = await sessions.submit({ conversationId, instruction: '量测本轮工具面。', refs: [] }, asking, undefined, { executionMode }).result;
	assert.equal(state.status, 'done', state.error);
	assert.equal(requests.length, 1, '主对话一轮只应发出一次请求');
	return requests[0]!;
}

void test('旧聊天检索开启也不会在主聊天暴露旧工具或自动查询原话', async t => {
	const { requests, stream } = recorder({ modelOrigin: () => 'https://api.openai.com' }, () => emptyModelResponse('已核实。'));
	const { sessions, store } = await assembly(t, stream, true);
	let queries = 0;
	store.retrieval!.chats.search = async () => { queries++; throw new Error('retired'); };
	const conversationId = await sessions.createConversation();
	for (const instruction of ['查找我上次的写作偏好。', '继续搜索历史原话。']) {
		const state = await sessions.submit({ conversationId, instruction, refs: [] }, asking, undefined, { executionMode: 'ask' }).result;
		assert.equal(state.status, 'done', state.error);
		assert.ok(!requests.at(-1)!.tools.some(tool => tool.name === 'SearchLocal'));
	}
	assert.equal(queries, 0);
});

void test('过时的模型主动调用旧检索工具也不会读取聊天原话或在请求记录中留下副本', async t => {
	let queries = 0;
	const { requests, stream } = recorder({ modelOrigin: () => 'https://api.openai.com' }, request => {
		if (request.messages.some(m => m.role === 'tool' && m.toolCallId === 'manual-probe')) return emptyModelResponse('已核实。');
		return request.messages.map(promptText).join('\n').includes('主动补查')
			? calls([{ id: 'manual-probe', name: 'SearchLocal', input: { query: '写作偏好', scope: 'chats' } }])
			: emptyModelResponse('已核实。');
	});
	const { sessions, store } = await assembly(t, stream, true);
	const index = store.retrieval!;
	index.chats.search = async () => {
		queries++;
		return { model: 'test', duration: queries, hybrid: true, items: [{ source: 'chats', id: 'other-chat', role: 'user', title: '样本', key: 'id', score: 1,
			cosine: 0.9, hash: 'hash', text: '独立偏好紫杉色-981' }] };
	};
	index.chats.verify = async () => true;

	const automaticId = await sessions.createConversation();
	const automatic = await sessions.submit({ conversationId: automaticId, instruction: '查找我上次的写作偏好。', refs: [] }, asking, undefined, { executionMode: 'ask' }).result;
	assert.equal(automatic.status, 'done', automatic.error);
	assert.equal(queries, 0, '聊天历史启用后也不能每轮自动召回');
	assert.equal(requests.length, 1);
	assert.doesNotMatch(requests[0]!.messages.map(promptText).join('\n'), /独立偏好紫杉色-981/u);

	const manualId = await sessions.createConversation();
	const manual = await sessions.submit({ conversationId: manualId, instruction: '主动补查写作偏好。', refs: [] }, asking, undefined, { executionMode: 'ask' }).result;
	assert.equal(manual.status, 'done', manual.error);
	assert.equal(queries, 0, '过期调用不能绕过 V2');
	assert.equal(requests.length, 3);
	assert.doesNotMatch(requests[1]!.messages.map(promptText).join('\n'), /独立偏好紫杉色-981/u);
	assert.doesNotMatch(requests[2]!.messages.map(promptText).join('\n'), /独立偏好紫杉色-981/u);
	assert.notEqual(requests[2]!.containsLocalEvidence, true);
	assert.doesNotMatch(JSON.stringify((await store.load(automaticId)).runs[0]!.state.messages), /独立偏好紫杉色-981/u);
	assert.doesNotMatch(JSON.stringify(await store.load(manualId)), /独立偏好紫杉色-981/u);
});

const print = process.env.SCRIBE_TOOL_SURFACE === '1';

/** 固定原方案的字符预算，同时保留运行时字节预算。 */
function guard(t: TestContext, label: string, request: ModelRequest, baseline: { count: number; maxChars: number; maxBytes: number }): void {
	const measured = surfaceOf(request);
	if (print) t.diagnostic(`${label} | 工具 ${measured.count} 个 | ${measured.chars} 字符 | ${measured.bytes} 字节 | ${measured.names.join(', ')}`);
	request.tools.forEach(assertEnglishTool);
	assert.equal(measured.count, baseline.count,
		`${label} 工具个数变化：实测 ${measured.count}，基线 ${baseline.count}；清单 ${measured.names.join(', ')}`);
	assert.ok(measured.chars <= baseline.maxChars, label + ' 字符数超出上限 ' + measured.chars + ' > ' + baseline.maxChars);
	assert.ok(measured.bytes <= baseline.maxBytes,
		`${label} 工具序列化字节数超出上限：实测 ${measured.bytes}，上限 ${baseline.maxBytes}`);
}

void test('工具面基线：主对话（ask）', async (t) => {
	guard(t, '主对话 ask', await mainRound(t, 'ask'), { count: 9, maxChars: 5_600, maxBytes: 6_550 });
});

void test('工具面基线：主对话（完全访问）', async (t) => {
	guard(t, '主对话 full-access', await mainRound(t, 'full-access'), { count: 9, maxChars: 5_600, maxBytes: 6_550 });
});

void test('NotebookEdit follows the chat workspace instead of the vault index alone', async (t) => {
	const { requests, stream } = recorder({ modelOrigin: () => 'https://api.openai.com' }, () => emptyModelResponse('已核对。'));
	const vaultExtensions: string[] = [];
	const { sessions, cwd } = await assembly(t, stream, false, vaultExtensions);
	if (!sessions.previewWorkspace) return t.skip('当前平台不支持通用工作区');
	const project = join(dirname(cwd), 'project');
	await mkdir(project);
	await writeFile(join(project, 'lab.ipynb'), '{"cells":[],"metadata":{},"nbformat":4,"nbformat_minor":5}');

	const run = async (conversationId: string) => {
		const state = await sessions.submit({ conversationId, instruction: '检查工具清单。', refs: [] }, asking,
			undefined, { executionMode: 'ask' }).result;
		assert.equal(state.status, 'done', state.error);
		return requests.at(-1)?.tools.some(tool => tool.name === 'NotebookEdit');
	};
	assert.equal(await run(await sessions.createConversation()), false);
	const externalId = await sessions.createConversation();
	const { workspace } = await sessions.previewWorkspace(project);
	await sessions.changeWorkspace!(externalId, workspace);
	assert.equal(await run(externalId), true);
	vaultExtensions.push('ipynb');
	assert.equal(await run(await sessions.createConversation()), true);
});

void test('工具面基线：侧聊', async (t) => {
	// 侧聊冻结主聊历史，但权限按自身执行模式判定，工具面不是只读白名单。
	const { requests, stream } = recorder({ modelOrigin: () => 'https://api.openai.com' }, () => emptyModelResponse('已回答。'));
	const { sessions, store } = await assembly(t, stream);
	const conversationId = await sessions.createConversation();
	const parent = await sessions.submit({ conversationId, instruction: '主聊先跑一轮。', refs: [] }, asking, undefined, { executionMode: 'ask' }).result;
	assert.equal(parent.status, 'done', parent.error);
	const side = sessions.createSideChat((await store.load(conversationId)).runs, { parentId: conversationId, mode: 'ask' });
	const state = await side.submit({ instruction: '侧聊追问一轮。' }, asking).result;
	assert.equal(state.status, 'done', state.error);
	await side.close();
	assert.equal(requests.length, 2, '主聊与侧聊各一次请求');
	const request = requests[1]!;
	const { names } = surfaceOf(request);
	assert.ok(!names.includes('ShellJobOutput'), '没有后台命令的侧聊无需查看输出');
	assert.ok(!names.includes('ShellJobStop'), '没有后台命令的侧聊无需停止工具');
	guard(t, '侧聊', request, { count: 11, maxChars: 6_900, maxBytes: 7_200 });
});

void test('工具面基线：计划模式', async (t) => {
	// 计划模式收紧的是执行许可，数组仍按描述许可展示，只比主聊少了对话工具。
	const { requests, stream } = recorder({ modelOrigin: () => 'https://api.openai.com' }, () => emptyModelResponse('已整理。'));
	const { sessions } = await assembly(t, stream);
	const conversationId = await sessions.createConversation();
	const state = await sessions.submit({ conversationId, instruction: '整理一份计划。', refs: [], intent: 'plan' }, asking).result;
	assert.equal(state.status, 'done', state.error);
	assert.equal(requests.length, 1);
	guard(t, '计划模式', requests[0]!, { count: 8, maxChars: 4_900, maxBytes: 6_000 });
});

void test('工具面基线：子助手（只读探索与可写分工）', async (t) => {
	let conversationId = '';
	const spawned: ToolCall[] = [
		{ id: 'spawn-explorer', name: 'spawn_agent', input: { agent_type: 'explorer', message: '只读核对资料。' } },
		{ id: 'spawn-worker', name: 'spawn_agent', input: { agent_type: 'worker', message: '整理指定资料。' } },
	];
	const { requests, stream } = recorder({ modelOrigin: () => 'https://api.openai.com' }, (request) => {
		if (request.sessionId !== conversationId) return emptyModelResponse('子助手完成。');
		return request.messages.some(({ toolCallId }) => toolCallId === 'spawn-explorer')
			? emptyModelResponse('已分工。') : calls(spawned);
	});
	const { sessions } = await assembly(t, stream);
	conversationId = await sessions.createConversation();
	const state = await sessions.submit({ conversationId, instruction: '派人核对并整理。', refs: [] }, asking, undefined, { executionMode: 'ask' }).result;
	assert.equal(state.status, 'done', state.error);
	const agents = sessions.subagents!.snapshot(conversationId).agents;
	assert.deepEqual(agents.map(({ role }) => role).sort(), ['explorer', 'worker']);
	for (const role of ['explorer', 'worker'] as const) {
		const agent = agents.find((item) => item.role === role)!;
		const request = requests.find((item) => item.sessionId === agent.id);
		assert.ok(request, `没有捕获到 ${role} 子助手的请求`);
		guard(t, `子助手 ${role}`, request, role === 'explorer' ? { count: 7, maxChars: 4_100, maxBytes: 5_200 } : { count: 9, maxChars: 5_700, maxBytes: 6_450 });
	}
});

void test('工具面基线：主对话（已开搜索与本地检索）', async (t) => {
	guard(t, '主对话 ask 完整配置', await mainRound(t, 'ask', true), { count: 10, maxChars: 5_900, maxBytes: 7_000 });
});

/** 从真实会话入口走一遍搜索与调用，防止候选清单只在组装请求时存在。 */
async function channelRound(t: TestContext, intent?: 'plan') {
	let step = 0;
	const { requests, stream } = recorder({ modelOrigin: () => 'https://api.openai.com' }, (request) => {
		if (++step === 1) return calls([{ id: 'find', name: 'search_tools', input: { query: 'ListConversations' } }]);
		if (step === 2) {
			const result = request.messages.find(({ toolCallId }) => toolCallId === 'find');
			if (intent) return calls([{ id: 'use', name: 'call_tool', input: { name: 'ListConversations', arguments: {} } }]);
			const { tools: [route] } = JSON.parse(result?.content ?? '') as { tools: { name: string; direct: boolean }[] };
			assert.deepEqual(route, { name: 'ListConversations', direct: true });
			const tool = request.tools.find(item => item.name === route.name);
			assert.ok(tool);
			assertEnglishTool(tool);
			assert.deepEqual(tool.inputSchema, {
				type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: 50 }, cursor: { type: 'string' }, archived: { type: 'boolean' },
					title_contains: { type: 'string', description: 'Case-insensitive title substring.' },
					test_candidates: { type: 'boolean', description: 'Find test conversations except this one. Omit archived to include both active and archived chats.' }, intent: { type: 'string' } },
				required: ['intent'], additionalProperties: false,
			});
			return calls([{ id: 'use', name: tool.name, input: { limit: 1 } }]);
		}
		return emptyModelResponse('完毕。');
	});
	const { sessions } = await assembly(t, stream);
	const conversationId = await sessions.createConversation();
	const state = await sessions.submit({ conversationId, instruction: '列出本库对话。', refs: [], ...(intent && { intent }) },
		asking, undefined, { executionMode: 'ask' }).result;
	assert.equal(state.status, 'done', state.error);
	return { state, requests };
}

void test('按需通道从真实主聊入口可搜到也可调用', async (t) => {
	const { state } = await channelRound(t);
	const found = state.messages.find(({ toolCallId }) => toolCallId === 'find');
	const used = state.messages.find(({ toolCallId }) => toolCallId === 'use');
	assert.equal(found?.isError, false, found?.content);
	assert.match(found?.content ?? '', /ListConversations/u);
	assert.equal(used?.isError, false, used?.content);
	assert.match(used?.content ?? '', /referenceOnly/u);
});

for (const query of ['对话管理 列出 删除 会话', 'conversation list delete chat threads']) {
	void test(`主聊用实际搜索词一次找到两个对话工具，拒绝删除后保留原记录（${query}）`, async (t) => {
		let conversationId = '';
		let targetId = '';
		let archivedId = '';
		let approvals = 0;
		const { requests, stream } = recorder({ modelOrigin: () => 'https://api.openai.com' }, (request) => {
			if (request.sessionId !== conversationId) return emptyModelResponse('测试记录。');
			const resultFor = (id: string) => request.messages.find(({ toolCallId }) => toolCallId === id);
			if (!resultFor('find')) return calls([{ id: 'find', name: 'search_tools', input: { query } }]);
			const found = JSON.parse(resultFor('find')?.content ?? '') as { tools: ModelRequest['tools'] };
			const [list, remove] = found.tools;
			assert.deepEqual(found.tools.map(({ name }) => name), ['ListConversations', 'DeleteConversation']);
			assert.deepEqual(request.tools.find(item => item.name === remove?.name)?.inputSchema, {
				type: 'object', properties: { conversation_ids: { type: 'array', items: { type: 'string' }, minItems: 1, uniqueItems: true }, intent: { type: 'string' } },
				required: ['conversation_ids', 'intent'], additionalProperties: false,
			});
			if (!resultFor('list')) return calls([{ id: 'list', name: list!.name, input: { test_candidates: true, limit: 50 } }]);
			const result = JSON.parse(resultFor('list')?.content ?? '') as { totalCandidates: number; conversations: { id: string; archived: boolean }[] };
			assert.equal(result.totalCandidates, 2);
			assert.deepEqual(new Map(result.conversations.map(({ id, archived }) => [id, archived])), new Map([[targetId, false], [archivedId, true]]));
			const target = result.conversations.find(({ id }) => id === targetId);
			assert.ok(target);
			if (!resultFor('remove')) {
				return calls([{ id: 'remove', name: remove!.name, input: { conversation_ids: [target.id, archivedId] } }]);
			}
			assert.equal(resultFor('remove')?.isError, true);
			return emptyModelResponse('删除未获批准，已保留测试对话。');
		});
		const { sessions } = await assembly(t, stream);
		const seed = async (instruction: string) => {
			const id = await sessions.createConversation();
			await sessions.submit({ conversationId: id, instruction, refs: [] }, asking).result;
			return id;
		};
		targetId = await seed('【测试】待清理');
		archivedId = await seed('QA_CASE_OLD 已归档');
		await sessions.setConversationArchived(archivedId, true);
		await seed('复盘测试对话管理问题');
		conversationId = await seed('[test] 清理发起方');
		const before = requests.length;
		const state = await sessions.submit({ conversationId, instruction: '给我删除所有的测试对话，先按工具目录查找。', refs: [] }, {
			...asking, approve: async ({ humanRequired, target }) => {
				approvals++;
				assert.equal(humanRequired, undefined);
				assert.ok(target.includes(targetId));
				assert.ok(target.includes(archivedId));
				return false;
			},
		}, undefined, { executionMode: 'ask' }).result;
		assert.equal(state.status, 'done', state.error);
		assert.equal(state.messages.at(-1)?.content, '删除未获批准，已保留测试对话。');
		assert.equal(approvals, 1);
		assert.equal(requests.length - before, 4);
		assert.ok((await sessions.listConversations()).some(({ id }) => id === targetId));
		assert.ok((await sessions.listConversations()).some(({ id }) => id === archivedId));
	});
}

void test('首包交付已选短笔记，追问无需重选即可编辑同一版本', async (t) => {
	let approvals = 0;
	const { requests, stream } = recorder({ modelOrigin: () => 'https://api.openai.com' }, (request) => {
		const text = request.messages.map(promptText).join('\n');
		if (requests.length <= 2) assert.match(text, /<selected-material>\n笔记\.md \(full text attached verbatim\)\n旧标题/u);
		else assert.doesNotMatch(text, /笔记\.md \(full text attached verbatim\)\n旧标题/u);
		if (requests.length === 1) {
			assert.match(request.system ?? '', /When the full current text is attached/iu);
			assert.match(text, /选区\.md \(lines 2–2 attached verbatim\)\n可见段/u);
			assert.doesNotMatch(text, /未授权段|未选择正文|过长正文|配置正文/u);
			return emptyModelResponse('已核对旧标题和可见段。');
		}
		return requests.length === 2
			? calls([{ id: 'edit', name: 'Edit', input: { file_path: '笔记.md', old_string: '旧标题', new_string: '新标题' } }])
			: emptyModelResponse('已编辑。');
	});
	const { sessions, cwd } = await assembly(t, stream);
	await mkdir(join(cwd, 'fixture-vault-config'));
	await Promise.all([
		writeFile(join(cwd, '笔记.md'), '旧标题\n正文'),
		writeFile(join(cwd, '选区.md'), '未授权段\n可见段\n未授权段'),
		writeFile(join(cwd, '未选择.md'), '未选择正文'),
		writeFile(join(cwd, '过长.md'), '过长正文'.repeat(3000)),
		writeFile(join(cwd, 'fixture-vault-config', '配置.md'), '配置正文'),
	]);
	const conversationId = await sessions.createConversation();
	const submit = (instruction: string, refs: import('../../types').NoteRef[]) => sessions.submit({ conversationId, instruction, refs }, {
		...asking, approve: async (approval) => {
			approvals++;
			assert.equal(approval.before, '旧标题\n正文');
			assert.equal(approval.after, '新标题\n正文');
			return true;
		},
	}, undefined, { executionMode: 'ask' }).result;
	const first = await submit('概括本次选中的笔记。', [{ path: '笔记.md' }, { path: '选区.md', lines: [2, 2] },
		{ path: '过长.md' }, { path: 'fixture-vault-config/配置.md' }]);
	assert.equal(first.messages.at(-1)?.content, '已核对旧标题和可见段。');
	assert.equal(requests.length, 1);
	const edited = await submit('改一下那篇笔记的标题。', []);
	assert.equal(edited.status, 'done', edited.error);
	assert.deepEqual(edited.messages.filter(({ role }) => role === 'tool').map(({ toolName, isError }) => [toolName, isError]), [['Edit', false]]);
	assert.equal(approvals, 1);
	assert.equal(await readFile(join(cwd, '笔记.md'), 'utf8'), '新标题\n正文');
});

void test('追问复用请求中实际保留的上一轮完整读取，文件改动后仍须重读', async (t) => {
	let approvals = 0;
	const { requests, stream } = recorder({ modelOrigin: () => 'https://api.openai.com' }, (request) => {
		switch (requests.length) {
			case 1: return calls([{ id: 'read', name: 'Read', input: { file_path: '资料.md' } }]);
			case 2: return emptyModelResponse('已阅读。');
			case 3:
			case 5:
				assert.match(request.messages.find(({ toolCallId }) => toolCallId === 'read')?.content ?? '', /保留的下一行/u);
				return calls([{ id: 'edit-' + requests.length, name: 'Edit', input: { file_path: '资料.md', old_string: '旧词', new_string: '新词' } }]);
			default: return emptyModelResponse('已处理。');
		}
	});
	const { sessions, cwd } = await assembly(t, stream);
	const file = join(cwd, '资料.md');
	await writeFile(file, '旧词\n保留的下一行');
	const conversationId = await sessions.createConversation();
	const submit = (instruction: string) => sessions.submit({ conversationId, instruction, refs: [] },
		{ ...asking, approve: async () => { approvals++; return true; } }, undefined, { executionMode: 'ask' }).result;
	assert.equal((await submit('读完这篇资料。')).status, 'done');
	const edited = await submit('把旧词改成新词。');
	assert.deepEqual(edited.messages.filter(({ role }) => role === 'tool').map(({ toolName, isError }) => [toolName, isError]), [['Edit', false]]);
	assert.equal(await readFile(file, 'utf8'), '新词\n保留的下一行');
	await writeFile(file, '旧词\n用户更新过的下一行');
	const stale = await submit('再确认一下旧词都要改。');
	assert.match(stale.messages.find(({ toolCallId }) => toolCallId === 'edit-5')?.content ?? '', /check the latest contents/u);
	assert.equal(approvals, 1);
	assert.equal(await readFile(file, 'utf8'), '旧词\n用户更新过的下一行');
});

void test('计划模式经真实入口既搜不到也调不了对话工具', async (t) => {
	const { state, requests } = await channelRound(t, 'plan');
	// 只读的发现工具能找计划内能力，不能公开或执行对话工具。
	assert.ok(requests[0]?.tools.some(({ name }) => name === 'search_tools'));
	assert.ok(!requests[0]?.tools.some(({ name }) => name === 'call_tool'));
	assert.doesNotMatch(state.messages.find(({ toolCallId }) => toolCallId === 'find')?.content ?? '', /ListConversations/u);
	assert.equal(state.messages.find(({ toolCallId }) => toolCallId === 'use')?.isError, true);
});


void test('浏览器定义按需返回，关闭核心插件时调用结果进入下一次模型请求', async t => {
	let step = 0;
	const { requests, stream } = recorder({ modelOrigin: () => 'https://api.openai.com' }, request => {
		assert(!request.tools.some(tool => ['BrowserRead', 'BrowserAct', 'BrowserExtract', 'BrowserMerge'].includes(tool.name)));
		switch (++step) {
			case 1: return emptyModelResponse('已整理。');
			case 2: return calls([{ name: 'search_tools', id: 'find', input: { query: '网页浏览器' } }]);
			case 3: {
				const result = request.messages.find(item => item.toolCallId === 'find');
				const found = JSON.parse(result?.content ?? '') as { tools: ModelRequest['tools'] };
				assert.deepEqual(found.tools.map(tool => tool.name).sort(), ['BrowserAct', 'BrowserExtract', 'BrowserMerge', 'BrowserRead']);
				found.tools.forEach(assertEnglishTool);
				assert(found.tools.every(tool => tool.inputSchema.properties));
				return calls([{ name: 'call_tool', id: 'read', input: { name: 'BrowserRead', arguments: {} } }]);
			}
			default: {
				const failure = request.messages.find(item => item.toolCallId === 'read');
				assert(failure?.isError);
				assert.match(failure.content, /Settings → Core plugins → Web viewer/u);
				return emptyModelResponse('请在设置的核心插件中启用网页浏览器，然后重试。');
			}
		}
	});
	const { sessions } = await assembly(t, stream, false, [], false);
	for (const instruction of ['整理这篇笔记。', '接手我的网页标签，筛选结果。']) {
		const conversationId = await sessions.createConversation();
		const state = await sessions.submit({ conversationId, instruction, refs: [] }, asking, undefined, { executionMode: 'ask' }).result;
		assert.equal(state.status, 'done', state.error);
	}
	assert.equal(requests.length, 4);
});

void test('普通任务不常驻低频工具，命中后只加载所需原生定义，新一轮按新任务重新选择', async t => {
	let step = 0;
	const { requests, stream } = recorder({ modelOrigin: () => 'https://api.openai.com' }, request => {
		const names = new Set(request.tools.map(tool => tool.name));
		assert.ok(names.has('search_tools'));
		switch (++step) {
			case 1:
				for (const name of ['TaskCreate', 'Bash', 'BackupFile', 'DeleteFile', 'spawn_agent', 'BrowserAct', 'call_tool']) assert.ok(!names.has(name), name);
				return calls([{ name: 'search_tools', id: 'find', input: { query: '创建待办' } }]);
			case 2: {
				const page = request.messages.find(m => m.toolCallId === 'find');
				assert.ok(page && !page.isError);
				assert.deepEqual((JSON.parse(page.content) as { tools: unknown[] }).tools, [{ name: 'TaskCreate', direct: true }]);
				assert.ok(names.has('TaskCreate') && !names.has('Bash') && !names.has('TaskUpdate'));
				return calls([{ name: 'TaskCreate', id: 'create', input: { subject: '查出处', description: '核对并记录出处' } }]);
			}
			case 3:
				assert.ok(!request.messages.find(m => m.toolCallId === 'create')?.isError);
				assert.ok(names.has('TaskUpdate') && names.has('TaskList'));
				return emptyModelResponse('已登记。');
			default:
				assert.ok(!names.has('TaskCreate'));
				return emptyModelResponse('已核对。');
		}
	});
	const { sessions } = await assembly(t, stream, true, [], true);
	for (const instruction of ['整理资料。', '再读一份文档。']) {
		const conversationId = await sessions.createConversation();
		const state = await sessions.submit({ conversationId, instruction, refs: [] }, asking, undefined, { executionMode: 'full-access' }).result;
		assert.equal(state.status, 'done', state.error);
	}
	assert.equal(requests.length, 4);
});

void test('并行查到的本机能力持续保留，用过的保留，新工具继续可用', async t => {
	const queries = ['TaskCreate TaskList TaskUpdate BackupFile RestoreFile', 'BrowserAct BrowserRead BrowserExtract BrowserMerge Glob', 'Bash run_code'];
	let step = 0;
	const { stream } = recorder({ modelOrigin: () => 'https://api.openai.com' }, request => {
		const names = request.tools.map(tool => tool.name);
		if (++step === 1) {
			assert.ok(names.length <= 20);
			return calls(queries.map((query, i) => ({ id: 'query-' + i, name: 'search_tools', input: { query } })));
		}
		if (step === 2) {
			for (const name of queries.join(' ').split(' ')) assert.ok(names.includes(name), name + ' / ' + names.join());
			return calls([{ name: 'Glob', id: 'use', input: { pattern: '*.md' } }]);
		}
		assert.ok(!request.messages.find(message => message.toolCallId === 'use')?.isError);
		assert.ok(names.includes('Glob') && names.includes('BrowserMerge'), '已声明工具保留：' + names.join());
		return emptyModelResponse('核对完毕。');
	});
	const { sessions } = await assembly(t, stream, true, [], true);
	const state = await sessions.submit({ conversationId: await sessions.createConversation(), instruction: '整理资料。', refs: [] },
		asking, undefined, { executionMode: 'full-access' }).result;
	assert.equal(state.status, 'done', state.error);
	assert.equal(step, 3);
});

void test('明确网页任务首轮直接提供内置浏览器，站点无关，检索精确名不发回其他工具定义', async t => {
	let step = 0;
	const { requests, stream } = recorder({ modelOrigin: () => 'https://api.openai.com' }, request => {
		const names = request.tools.map(tool => tool.name);
		if (++step === 1) {
			assert.ok(names.length <= 20);
			for (const name of ['Glob', 'BrowserRead', 'BrowserAct', 'BrowserExtract', 'BrowserMerge', 'search_tools']) assert.ok(names.includes(name), name);
			assert.ok(!names.includes('Bash') && !names.includes('web_search'));
			assert.doesNotMatch(request.messages.map(promptText).join(''), /<(?:available-skills|available-subagents)>/u);
			return emptyModelResponse('工具可用。');
		}
		if (step === 2) {
			assert.ok(!names.includes('BrowserExtract'));
			return calls([{ name: 'search_tools', id: 'find', input: { query: 'BrowserExtract' } }]);
		}
		if (step === 4) {
			assert.ok(names.includes('BrowserExtract'), '空结果不清除已声明的工具');
			return emptyModelResponse('查询结束。');
		}
		if (step === 5) {
			assert.ok(names.includes('BrowserExtract') && names.includes('BrowserMerge') && names.length <= 20, names.join());
			return emptyModelResponse('按任务选用内置浏览器。');
		}
		const found = request.messages.find(m => m.toolCallId === 'find');
		assert.ok(found && !found.isError);
		const result = JSON.parse(found.content) as { tools: { name: string }[] };
		assert.deepEqual(result.tools, [{ name: 'BrowserExtract', direct: true }]);
		assert.ok(names.includes('BrowserExtract') && !names.includes('call_tool'));
		return calls([{ name: 'search_tools', id: 'missing', input: { query: 'zzzzzzq123459' } }]);
	});
	const { sessions } = await assembly(t, stream, true, [], true);
	for (const instruction of ['把网站 https://example.com/ 上的前五篇活动公告保存到收件箱。不使用终端和外部搜索。', '查看工具清单。',
		'给我把某中文网站上的《测试资料》这本小说的前50章节内容保存到收件箱目录中。']) {
		const conversationId = await sessions.createConversation();
		const state = await sessions.submit({ conversationId, instruction, refs: [] }, asking, undefined, { executionMode: 'ask' }).result;
		assert.equal(state.status, 'done', state.error);
	}
	assert.equal(requests.length, 5);
});

void test('按用途直接选择批量取证、终端、备份与委派，清单尽量保留读写和搜索', async t => {
	const { requests, stream } = recorder({ modelOrigin: () => 'https://api.openai.com' }, () => emptyModelResponse('已检查。'));
	const { sessions } = await assembly(t, stream, true, [], true);
	for (const [instruction, expected] of [
		['按文件夹统计全部笔记的字数。', 'run_code'],
		['请在终端运行测试。', 'Bash'],
		['把现有文档备份一份。', 'BackupFile'],
		['请派人做独立核对。', 'spawn_agent'],
		['进入只读计划模式。', 'EnterPlanMode'],
		['核对上次执行的命令回执和退出码。', 'SearchChatHistory'],
		['请按属性检索笔记。', 'ObsidianSearch'],
	] as const) {
		const conversationId = await sessions.createConversation();
		if (expected === 'SearchChatHistory') {
			const previous = await sessions.submit({ conversationId, instruction: '准备核对。', refs: [] }, asking, undefined, { executionMode: 'full-access' }).result;
			assert.equal(previous.status, 'done', previous.error);
		}
		const state = await sessions.submit({ conversationId, instruction, refs: [] }, asking, undefined, { executionMode: 'full-access' }).result;
		assert.equal(state.status, 'done', state.error);
		const names = requests.at(-1)!.tools.map(t => t.name);
		assert.ok(names.length <= 20 && names.includes(expected) && names.includes('Read') && names.includes('search_tools'), names.join(','));
	}
});

void test('网页任务按需打开命令后保留系统前缀，命令返回非零状态仍能核对，后续查询只追加新工具', async t => {
	let step = 0;
	const { requests, stream } = recorder({ modelOrigin: () => 'https://api.openai.com' }, request => {
		const names = request.tools.map(t => t.name);
		assert.ok(names.length <= 20 && names.includes('BrowserExtract') && names.includes('search_tools'));
		switch (++step) {
			case 1: return calls([{ name: 'search_tools', id: 'find-command', input: { query: 'Bash' } }]);
			case 2:
				assert.ok(names.includes('Bash'));
				return calls([{ name: 'Bash', id: 'exit', input: { command: 'exit 1' } }]);
			case 3:
				assert.ok(names.includes('Bash'));
				return calls([{ name: 'search_tools', id: 'find-read', input: { query: 'Read' } }]);
			default:
				assert.ok(names.includes('Read') && names.includes('Bash'));
				assert.match(request.messages.find(m => m.toolCallId === 'find-command')!.content, /"Bash"/u);
				return emptyModelResponse('已核对可用能力。');
		}
	});
	const { sessions } = await assembly(t, stream, true, [], true);
	const state = await sessions.submit({ conversationId: await sessions.createConversation(), instruction: '查看网站并保存展会通知。', refs: [] },
		asking, undefined, { executionMode: 'full-access' }).result;
	assert.equal(state.status, 'done', state.error);
	assert.equal(requests.length, 4);
	assert.equal(new Set(requests.map(r => r.system)).size, 1);
	assert.deepEqual(requests[1]!.tools, requests[2]!.tools);
});

void test('中英文用途查询连续切换，前两位命中后下轮可用，旧候选持续保留', async t => {
	let seed = true;
	const cases = [
		['用终端运行命令', 'Bash'], ['extract paragraphs from a browser page', 'BrowserExtract'],
		['利用 DOM 分段抓取网页正文', 'BrowserExtract'], ['合并校验浏览器导出文本', 'BrowserMerge'],
		['批量读取笔记', 'run_code'], ['批量读取笔记原文', 'ReadFiles'], ['跨笔记做汇总统计', 'run_code'],
		['批量修改多个文件', 'BatchFiles'], ['批量新建待办', 'BatchTasks'], ['归档所有对话', 'ArchiveConversations'],
		['统计全部对话标题', 'run_code'], ['后台运行两分钟', 'Bash'],
		['make a backup copy of this file', 'BackupFile'], ['从备份恢复文件', 'RestoreFile'],
		['search chat history', 'SearchChatHistory'], ['新增待办', 'TaskCreate'],
		['create a task', 'TaskCreate'], ['按属性和标签检索笔记', 'ObsidianSearch'],
		['固定结构化输出 JSON schema', 'set_response_schema'], ['向用户提问并澄清需求', 'AskUserQuestion'],
		['搜索历史聊天记录', 'SearchChatHistory'], ['查询联网搜索', 'web_search'],
		['查命令回执和退出码', 'SearchChatHistory'], ['previous command receipt', 'SearchChatHistory'],
		['create directory folder mkdir 新建目录', 'Bash'], ['创建文件夹', 'Bash'],
		['读取文件 文本 预览', 'Read'], ['预览文件内容', 'Read'],
		['搜索公开网页', 'web_search'], ['匹配行', 'Grep'], ['多选', 'AskUserQuestion'],
		['可见元素', 'BrowserExtract'], ['合并暂存', 'BrowserMerge'], ['固定结构', 'set_response_schema'],
	] as const;
	let index = 0;
	const { stream } = recorder({ modelOrigin: () => 'https://api.openai.com' }, request => {
		if (seed) return emptyModelResponse('首轮记录。');
		const available = request.tools.map(tool => tool.name);
		if (index) {
			const [query, expected] = cases[index - 1]!;
			const result = request.messages.find(m => m.toolCallId === 'find-' + index);
			const detail = query + ' → ' + (result?.content.slice(0, 180) ?? '');
			assert.ok(result && result.content.startsWith('{'), detail);
			const page = JSON.parse(result.content) as { tools: {name: string}[] };
			assert.ok(page.tools.slice(0, 2).some(tool => tool.name === expected), detail);
			if (/mkdir|创建文件夹/u.test(query)) assert.ok(!page.tools.some(tool => ['TaskCreate', 'Write'].includes(tool.name)), detail);
			assert.ok(available.includes(expected), detail + ' / ' + available.join(','));
			if (index === 2) assert.ok(available.includes('Bash'));
		}
		const entry = cases[index++];
		return entry ? calls([{ name: 'search_tools', id: 'find-' + index, input: { query: entry[0] } }]) : emptyModelResponse('已检查。');
	});
	const { sessions } = await assembly(t, stream, true, [], true);
	const conversationId = await sessions.createConversation();
	await sessions.submit({ conversationId, instruction: '准备一轮可搜索的历史。', refs: [] }, asking).result;
	seed = false;
	const state = await sessions.submit({ conversationId, instruction: '核对本轮能力。', refs: [] },
		asking, undefined, { executionMode: 'full-access' }).result;
	assert.equal(state.status, 'done', state.error);
	assert.equal(index, cases.length + 1);
});

void test('标题检索仅返回命中过的对话，翻页不得混用过滤条件', async t => {
	let active = false;
	let step = 0;
	const { stream } = recorder({ modelOrigin: () => 'https://api.openai.com' }, request => {
		if (!active) return emptyModelResponse('样本。');
		const names = request.tools.map(tool => tool.name);
		assert.ok(names.includes('ListConversations') && names.length <= 20);
		const first = request.messages.find(m => m.toolCallId === 'first');
		if (++step === 1) return calls([{ id: 'first', name: 'ListConversations', input: { title_contains: 'sCrIbE', limit: 1 } }]);
		assert.ok(first && !first.isError);
		const page = JSON.parse(first.content) as { conversations: {title: string}[]; nextCursor: string };
		assert.ok(page.nextCursor);
		assert.equal(page.conversations.length, 1);
		assert.match(page.conversations[0]!.title, /scribe/iu);
		if (step === 2) return calls([{ id: 'second', name: 'ListConversations', input: { title_contains: 'scribe', cursor: page.nextCursor } },
			{ id: 'invalid', name: 'ListConversations', input: { title_contains: '无关', cursor: page.nextCursor } }]);
		const second = request.messages.find(m => m.toolCallId === 'second');
		assert.ok(second && !second.isError);
		assert.doesNotMatch(second.content, /无关|nextCursor/u);
		assert.match(second.content, /scribe/iu);
		assert.ok(request.messages.find(m => m.toolCallId === 'invalid')?.isError);
		return emptyModelResponse('核实。');
	});
	const { sessions } = await assembly(t, stream);
	for (const instruction of ['Scribe 白天', '无关主题', 'scribe 夜间']) {
		await sessions.submit({ conversationId: await sessions.createConversation(), instruction, refs: [] }, asking).result;
	}
	active = true;
	const state = await sessions.submit({ conversationId: await sessions.createConversation(), instruction: '查找其他对话的标题。', refs: [] },
		asking, undefined, { executionMode: 'ask' }).result;
	assert.equal(state.status, 'done', state.error);
	assert.equal(step, 3);
});

void test('回查已有命令回执优先提供历史，重新执行仍可使用终端，网页与文件夹混合任务保留目录检索', async t => {
	const { requests, stream } = recorder({ modelOrigin: () => 'https://api.openai.com' }, () => emptyModelResponse('已核对。'));
	const { sessions } = await assembly(t, stream, true, [], true);
	const conversationId = await sessions.createConversation();
	for (const [instruction, expected, absent] of [
		['准备核对。', ['Read'], ['SearchChatHistory']],
		['核对上次执行的命令回执和退出码。', ['SearchChatHistory'], ['Bash']],
		['Check the previous command receipt.', ['SearchChatHistory'], ['Bash']],
		['查上次的命令回执，再重新执行命令。', ['SearchChatHistory', 'Bash'], []],
		['从网页提取资料，检查输出文件夹，按文件名汇总统计并编写脚本。', ['BrowserExtract', 'Glob'], []],
	] as const) {
		const state = await sessions.submit({ conversationId, instruction, refs: [] }, asking, undefined, { executionMode: 'full-access' }).result;
		assert.equal(state.status, 'done', state.error);
		const names = requests.at(-1)!.tools.map(tool => tool.name);
		assert.ok(names.length <= 20 && expected.every(name => names.includes(name)) && absent.every(name => !names.includes(name)), instruction + names.join());
	}
});

void test('并列否定不提升终端，正向任务和同轮用户原话完整保留，明确停用工具时清单为空', async t => {
	const { requests, stream } = recorder({ modelOrigin: () => 'https://api.openai.com' }, () => emptyModelResponse('已核对。'));
	const { sessions } = await assembly(t, stream, true, [], true);
	for (const [instruction, count, expected] of [
		['只读核对 #项目 的属性值和行号，只交付表格。不要联网或执行终端命令。', 3, 'ObsidianSearch'],
		['请用内置浏览器打开 https://example.test/ 提取正文，不使用终端和外部搜索。', 5, 'BrowserExtract'],
		['Make a backup copy without running scripts or using the terminal.', 11, 'BackupFile'],
		['不要使用浏览器，请在终端执行测试。', 11, 'Bash'],
		['请不要调用任何工具，直接回答。', 0, ''],
		['Please do not use any tools. Summarize this paragraph.', 0, ''],
	] as const) {
		const state = await sessions.submit({ conversationId: await sessions.createConversation(), instruction, refs: [] },
			asking, undefined, { executionMode: 'full-access' }).result;
		assert.equal(state.status, 'done', state.error);
		const sent = requests.at(-1)!;
		assert.ok(sent.messages.map(promptText).join('').includes(instruction), instruction);
		const names = sent.tools.map(t => t.name);
		assert.equal(names.length, count, names.join());
		if (expected) assert.ok(names.includes(expected), instruction);
		if (expected !== 'Bash') assert.ok(!names.includes('Bash'), instruction);
	}
});

void test('按需对话操作在审批后复核权限，部分完成保留真实编号和下一步', async t => {
	for (const fault of ['revoked', 'rename', 'workspace', 'mode', 'none']) {
		let peer = '', phase: 'idle' | 'discover' | 'change' | 'done' = 'idle', approved = false, branch = '';
		const fork = fault === 'workspace' || fault === 'mode';
		const toolName = fork ? 'ForkConversation' : 'UpdateConversation';
		const { requests, stream } = recorder({ modelOrigin: () => 'https://api.openai.com' }, (request) => {
			if (phase === 'idle' || phase === 'done') return emptyModelResponse('结束');
			if (phase === 'discover' && !request.tools.some(item => item.name === toolName)) {
				phase = 'change';
				return calls([{ id: 'find-conv', name: 'search_tools', input: { query: toolName } }]);
			}
			phase = 'done';
			return calls([{ id: 'change', name: toolName, input: fork ? { conversation_id: peer } : { conversation_id: peer, archived: true, title: 'after' } }]);
		});
		const { sessions, store, settings, localState } = await assembly(t, stream, true);
		peer = await sessions.createConversation();
		await sessions.submit({ conversationId: peer, instruction: '测试', refs: [] }, asking, undefined, { executionMode: 'ask' }).result;
		await sessions.renameConversation(peer, 'before');
		const conversationId = await sessions.createConversation();
		const list = store.list.bind(store);
		store.list = async (...args) => {
			const rows = await list(...args);
			if (fault === 'revoked' && approved && args[0] === peer) {
				settings.modelOverrides = { [providerId]: { [model]: { capabilities: { tools: false } } } };
			}
			return rows;
		};
		if (fault === 'rename') store.rename = async () => { throw new Error('rename fault'); };
		if (fork) {
			const create = store.fork.bind(store);
			store.fork = async (...args) => {
				const result = await create(...args);
				assert.equal(branch, '');
				branch = result.id;
				return result;
			};
			const save = store.saveWorkspace!.bind(store);
			store.saveWorkspace = async (...args) => {
				if (fault === 'workspace' && args[0] === branch) throw new Error('workspace fault');
				return save(...args);
			};
			const mode = localState.saveExecutionMode.bind(localState);
			localState.saveExecutionMode = async (...args) => {
				if (fault === 'mode' && args[1] === branch) throw new Error('mode fault');
				return mode(...args);
			};
		}
		phase = 'discover';
		const state = await sessions.submit({ conversationId, instruction: '测试', refs: [] },
			{ ...asking, approve: async () => { approved = true; return true; } }, undefined, { executionMode: 'ask' }).result;
		assert.ok(approved);
		const row = (await list(peer)).find(item => item.id === peer)!;
		assert.equal(row.title, fault === 'none' ? 'after' : 'before');
		assert.equal(Boolean(row.archived), fault === 'rename' || fault === 'none');
		if (fault === 'revoked') { assert.equal(state.status, 'failed'); continue; }
		const receipt = requests.at(-1)!.messages.find(message => message.role === 'tool' && message.toolCallId === 'change');
		assert.ok(receipt && receipt.role === 'tool');
		assert.equal(receipt.isError, fault !== 'none');
		if (fork) assert.ok(branch && (await list(branch)).some(item => item.id === branch));
		assert.ok(JSON.stringify(receipt.content).includes(fork ? branch : peer));
		const saved = (await store.load(conversationId)).runs.at(-1)!.state.messages.find(message => message.role === 'tool' && message.toolCallId === 'change');
		assert.ok(saved?.role === 'tool' && saved.execution?.progress?.kind === 'conversation');
		assert.equal(saved.execution.progress.pending, fault === 'none' ? undefined : fault);
	}
});

void test('审批后核对列表时撤销工具权限，批量删除、新建和投递均不得改变目标', async t => {
	for (const name of ['DeleteConversation', 'CreateConversation', 'SendConversationMessage']) {
		let phase: 'idle' | 'discover' | 'change' | 'done' = 'idle', hit = false, approved = false, peer = '';
		let discoveredStep = false;
		const instruction = name === 'DeleteConversation' ? '删除指定对话' : '向目标对话发送消息 hello';
		const { requests, stream } = recorder({ modelOrigin: () => 'https://api.openai.com' }, (request) => {
			if (phase === 'idle' || phase === 'done') return emptyModelResponse('结束');
			if (phase === 'discover' && !request.tools.some(item => item.name === name)) {
				phase = 'change';
				discoveredStep = true;
				return calls([{ id: 'find-conv', name: 'search_tools', input: { query: name } }]);
			}
			phase = 'done';
			const args = name === 'DeleteConversation' ? { conversation_ids: [peer] } : name === 'CreateConversation'
				? { message: 'hello', title: 'created' } : { message: 'hello', authorization: instruction, conversation_id: peer };
			return calls([{ id: 'change', name, input: args }]);
		});
		const { sessions, store, settings } = await assembly(t, stream, true);
		peer = await sessions.createConversation();
		await sessions.submit({ conversationId: peer, instruction: '测试', refs: [] }, asking, undefined, { executionMode: 'ask' }).result;
		const conversationId = await sessions.createConversation();
		const list = store.list.bind(store);
		store.list = async (...args) => {
			const rows = await list(...args);
			if (approved && !hit) {
				settings.modelOverrides = { [providerId]: { [model]: { capabilities: { tools: false } } } };
				hit = true;
			}
			return rows;
		};
		phase = 'discover';
		const state = await sessions.submit({ conversationId, instruction, refs: [] }, { ...asking,
			approve: async () => { approved = true; return true; } }, undefined, { executionMode: 'ask' }).result;
		assert.ok(hit, name);
		assert.equal(state.status, 'failed');
		assert.equal(requests.length, discoveredStep ? 3 : 2);
		assert.deepEqual((await list()).map(row => row.id).sort(), [peer, conversationId].sort());
		assert.equal((await store.load(peer)).runs.length, 1);
	}
});

void test('真实投递和分叉按主记录区分撤权、清理、已写入及无法核实，进度随消息与审计恢复', async t => {
	for (const fault of ['revoke', 'stat', 'stat-persistent', 'partial', 'close', 'unknown', 'fork-clean', 'fork-dirty']) {
		const fork = fault.startsWith('fork');
		const toolName = fork ? 'ForkConversation' : 'CreateConversation';
		let peer = '', phase: 'idle' | 'discover' | 'publish' | 'done' = 'idle', approved = false, discoveredStep = false;
		const { requests, stream } = recorder({ modelOrigin: () => 'https://api.openai.com' }, (request) => {
			if (phase === 'idle' || phase === 'done') return emptyModelResponse('结束');
			if (phase === 'discover' && !request.tools.some(item => item.name === toolName)) {
				phase = 'publish';
				discoveredStep = true;
				return calls([{ id: 'find-conv', name: 'search_tools', input: { query: toolName } }]);
			}
			phase = 'done';
			return calls([{ id: 'publish', name: toolName, input: fork ? { conversation_id: peer } : { title: 'created', message: 'hello' } }]);
		});
		const { sessions, store, settings, cwd } = await assembly(t, stream, true);
		const directory = join(dirname(cwd), 'conversations');
		peer = await sessions.createConversation();
		await sessions.submit({ conversationId: peer, instruction: '原对话', refs: [] }, asking).result;
		const id = await sessions.createConversation();
		const newLog = (path: string) => approved && path.startsWith(directory + sep) && path.endsWith('.jsonl')
			&& !path.includes(peer) && !path.includes(id);
		let file = '', hit = false, removed = false;
		const { open, unlink, rename } = fs;
		const move = t.mock.method(fs, 'rename', async (...args: Parameters<typeof rename>) => {
			await rename(...args);
			if (fork && newLog(String(args[1]))) file = String(args[1]);
		});
		const cleanup = t.mock.method(fs, 'unlink', async (...args: Parameters<typeof unlink>) => {
			if (fork && file && args[0] === file) {
				removed = true;
				if (fault === 'fork-dirty') throw new Error('cleanup');
			}
			return unlink(...args);
		});
		const hook = t.mock.method(fs, 'open', async (...args: Parameters<typeof open>) => {
			const path = String(args[0]);
			if (file === path && ((fork && !hit) || fault === 'unknown')) {
				hit = true;
				throw new Error('readback');
			}
			const handle = await open(...args);
			if (!fork && !file && newLog(path)) {
				file = path;
				if (fault.startsWith('stat')) {
					t.mock.method(handle, 'stat', async () => { hit = true; throw new Error('stat'); }, fault === 'stat' ? { times: 1 } : {});
				} else if (fault === 'partial') {
					const append = handle.appendFile.bind(handle);
					handle.appendFile = async () => { hit = true; await append('{"type":'); throw new Error('partial'); };
				} else if (fault === 'revoke') {
					assert.equal((await handle.stat()).size, 0);
					settings.modelOverrides = { [providerId]: { [model]: { capabilities: { tools: false } } } };
					hit = true;
				} else {
					const close = handle.close.bind(handle);
					handle.close = async () => { await close(); hit = true; throw new Error('close'); };
				}
			}
			return handle;
		});
		const ends: unknown[] = [];
		const append = store.append.bind(store);
		store.append = async (target, entries, ...rest) => {
			for (const row of entries) if (row.type === 'audit' && row.audit.kind === 'tool' && row.audit.phase === 'end' && row.audit.callId === 'publish') {
				ends.push([row.audit.ok, row.audit.code, row.audit.progress]);
			}
			return append(target, entries, ...rest);
		};
		try {
			phase = 'discover';
			await sessions.submit({ conversationId: id, instruction: '创建对话', refs: [] },
				{ ...asking, approve: async () => { approved = true; return true; } }, undefined, { executionMode: 'ask' }).result;
		} finally {
			hook.mock.restore();
			cleanup.mock.restore();
			move.mock.restore();
		}
		assert.ok(hit && file, fault);
		assert.equal(removed, fork);
		const reopened = createConversationStore(directory, undefined, directory, undefined, true);
		const added = (await reopened.list()).filter(row => row.id !== peer && row.id !== id);
		const saved = (await reopened.load(id)).runs.at(-1)!.state.messages.find(message => message.role === 'tool' && message.toolCallId === 'publish');
		assert.ok(saved?.isError);
		if (fault === 'revoke' || fault === 'stat' || fault === 'fork-clean') {
			assert.equal(added.length, 0);
			await assert.rejects(fs.stat(file), { code: 'ENOENT' });
			assert.equal(saved.execution?.progress, undefined);
			if (fault === 'revoke') assert.equal(requests.length, discoveredStep ? 3 : 2);
			continue;
		}
		const incomplete = fault === 'stat-persistent' || fault === 'partial';
		const target = dirname(file).split(sep).at(-1)!;
		if (incomplete) {
			assert.equal(added.length, 0);
			assert.equal((await reopened.load(target)).emptySaved, undefined);
			assert.equal((await fs.stat(file)).size, fault === 'partial' ? 8 : 0);
		} else assert.deepEqual(added.map(row => row.id), [target]);
		const unknown = incomplete || fault === 'unknown';
		const progress = { kind: 'publication', operation: fork ? 'fork' : 'create', id: target, status: unknown ? 'unknown' : 'present' };
		assert.deepEqual(saved.execution?.progress, progress);
		assert.deepEqual(ends, [[false, unknown ? 'conversation-outcome-unknown' : 'conversation-partial', progress]]);
		assert.ok(saved.content.includes(target));
		assert.match(saved.content, /do not repeat/u);
		assert.equal(requests.at(-1)?.messages.find(message => message.role === 'tool' && message.toolCallId === 'publish')?.content, saved.content);
	}
});

/** 仅替换模型流，批次仍经过会话、调度、授权、落盘、下轮请求和历史重载。 */
async function runSeries(t: TestContext, instruction: string, steps: [string, unknown][],
	setup?: (env: Awaited<ReturnType<typeof assembly>>) => Promise<void>, approve?: RunObserver['approve'], expectedFailure?: RegExp) {
	let index = 0;
	const { stream, requests } = recorder({ modelOrigin: () => 'https://api.openai.com' }, () => {
		const step = steps[index++];
		return step ? calls([{ id: 'step-' + index, name: step[0], input: step[1] }]) : emptyModelResponse('已核对。');
	});
	const env = await assembly(t, stream);
	await setup?.(env);
	const conversationId = await env.sessions.createConversation();
	const state = await env.sessions.submit({ conversationId, instruction, refs: [] }, { ...asking, approve },
		undefined, { executionMode: approve ? 'ask' : 'full-access' }).result;
	assert.equal(state.status, expectedFailure ? 'failed' : 'done', state.error);
	if (expectedFailure) assert.match(state.error ?? '', expectedFailure);
	const saved = await env.store.load(conversationId);
	const receipts = saved.runs.at(-1)!.state.messages.filter(m => m.role === 'tool');
	assert.equal(receipts.length, steps.length);
	assert.ok(requests.every(req => req.tools.length <= 20));
	return { ...env, requests, receipts };
}

void test('run_code 声明参数保持稳定，复核提示随证据回执进入尾部', async t => {
	const { requests, receipts } = await runSeries(t, '统计文件夹中所有笔记的数量，并核对第一行。', [
		['run_code', { code: 'return await tools.IntegerStats({pattern:"*.txt",field:"size"});' }],
		['run_code', { code: 'const [r]=await tools.ReadMany(["a.txt"]); return {result:1,citations:[{source:r.source,line:1}]};' }],
		['run_code', { verify: 'PTC-1' }],
	], async ({ cwd }) => writeFile(join(cwd, 'a.txt'), 'size 12'));
	for (const receipt of receipts) assert.equal(receipt.isError, false, receipt.content);
	const inputs = requests.map(r => r.tools.find(x => x.name === 'run_code')!.inputSchema);
	for (const input of inputs) assert.deepEqual(input, inputs[0]);
	assert.match(JSON.stringify(inputs[0]!.properties), /"verify"/u);
	assert.match(JSON.stringify(inputs[0]!.properties), /"source"/u);
	assert.match(JSON.stringify(requests[2]!.messages), /re-verify cited lines/u);
	assert.match(receipts[2]!.content, /"verified":true/u);
});

void test('批量归档和恢复分别只交付一个回执，脚本在一次调用中读完跨页元数据', async t => {
	const amount = process.env.SCRIBE_LARGE_BATCH === '1' ? 366 : 51;
	const code = 'let n=0; for await(const p of tools.ConversationPages({archived:true})) n+=p.conversations.length; return {result:n};';
	const { store, requests, receipts, registry } = await runSeries(t, '归档所有其他对话，统计全部归档对话数量，再取消所有对话的归档。', [
		['ArchiveConversations', { archived: true, all: true }],
		['run_code', { code }],
		['ArchiveConversations', { archived: false, all: true }],
	], async ({ store }) => {
		for (let i = 0; i < amount; i++) await store.createEmpty('sample-' + i, '样本' + i);
	});
	for (const tool of registry.all()) if (!tool.mcp) assert.ok(repeatedOperation(tool.name), tool.name);
	assert.equal(requests.length, 4);
	for (const name of ['ArchiveConversations', 'run_code']) assert.ok(surfaceOf(requests[0]!).names.includes(name));
	for (const receipt of receipts) assert.equal(receipt.isError, false, receipt.content);
	for (const i of [0, 2]) {
		const result = JSON.parse(receipts[i]!.content) as { changed: number; targeted: number; excludedCurrent: number; verified: boolean };
		assert.deepEqual([result.targeted, result.changed, result.excludedCurrent, result.verified], [amount, amount, 1, true]);
		assert.ok(receipts[i]!.content.length < 300);
	}
	const stats = JSON.parse(receipts[1]!.content) as { result: number; toolCalls: number };
	assert.deepEqual([stats.result, stats.toolCalls], [amount, Math.ceil(amount / 50)]);
	assert.equal((await store.list()).filter(row => row.archived).length, 0);
});

void test('批量归档限定快照，审批时更名的目标和新匹配项都不能跟随提交', async t => {
	let key = '';
	let round = 0;
	const { stream } = recorder({ modelOrigin: () => 'https://api.openai.com' }, request => {
		if (++round === 1) return calls([{ name: 'ListConversations', id: 'list', input: { title_contains: '归类', limit: 1 } }]);
		if (round === 2) {
			const page = JSON.parse(request.messages.find(m => m.toolCallId === 'list')!.content) as { selection: string };
			key = page.selection;
			return calls([{ name: 'ArchiveConversations', id: 'set', input: { archived: true, selection: key } }]);
		}
		return emptyModelResponse('已核对。');
	});
	const { store, sessions } = await assembly(t, stream);
	await store.createEmpty('one', '归类 1');
	await store.createEmpty('two', '归类 2');
	let approvals = 0;
	const state = await sessions.submit({ conversationId: await sessions.createConversation(), instruction: '归档标题含归类的对话。', refs: [] },
		{ ...asking, approve: async () => {
			approvals++;
			await sessions.renameConversation('two', '保留');
			await store.createEmpty('three', '归类 3');
			return true;
		} }, undefined, { executionMode: 'ask' }).result;
	assert.equal(state.status, 'done', state.error);
	assert.ok(key);
	assert.equal(approvals, 1);
	const receipt = state.messages.find(m => m.toolCallId === 'set')!;
	assert.equal(receipt.isError, true);
	assert.match(receipt.content, /"changed":1,"failed":1/);
	assert.match(receipt.content, /"verified":false/);
	assert.deepEqual((await store.list()).filter(r => r.archived).map(r => r.id), ['one']);
});

void test('批量归档拒绝无范围、隐式全库、空标题、混合范围和不完整的显式名单', async t => {
	const scopes = [{}, { all: false }, { title_contains: ' ' }, { all: true, conversation_ids: ['one'] }, { conversation_ids: ['one', 'missing'] }];
	const { receipts, store } = await runSeries(t, '归档其他对话。', scopes.map(scope =>
		['ArchiveConversations', { archived: true, ...scope }]), async ({ store }) => store.createEmpty('one', '保留'));
	for (const receipt of receipts) assert.ok(receipt.isError, receipt.content);
	assert.ok(!(await store.list()).some(row => row.archived));
});

void test('批量交付多文件原文后才允许编辑，失败时保留已完成项且不跳过失败项继续', async t => {
	const paths = ['a.md', 'b.md', 'c.md'];
	const input = { operation: 'Edit', items: paths.map(file_path => ({ file_path })), common: { old_string: 'before', new_string: 'after' } };
	const { cwd, requests, receipts } = await runSeries(t, '批量修改三篇笔记。', [
		['BatchFiles', input], ['ReadFiles', { paths }], ['BatchFiles', input],
	], async ({ cwd }) => {
		for (const path of paths) await writeFile(join(cwd, path), path === 'b.md' ? 'other' : 'before');
	});
	for (const name of ['ReadFiles', 'BatchFiles']) assert.ok(surfaceOf(requests[0]!).names.includes(name));
	assert.deepEqual(receipts.map(r => r.isError), [true, false, true]);
	assert.match(receipts[0]!.content, /"completed":0/);
	assert.equal(receipts[1]!.fileReads?.length, 3);
	assert.match(receipts[2]!.content, /"completed":1,"total":3,"stoppedAt":2/);
	assert.deepEqual(await Promise.all(paths.map(path => readFile(join(cwd, path), 'utf8'))), ['after', 'other', 'before']);
});

void test('批量新建的审批逐项生效，拒绝后不写入后续文件', async t => {
	let approvals = 0;
	const items = ['a.md', 'b.md', 'c.md'].map(file_path => ({ file_path }));
	const { cwd, receipts } = await runSeries(t, '批量创建三篇笔记。', [
		['BatchFiles', { operation: 'Write', items, common: { content: 'hello' } }],
	], undefined, async () => ++approvals === 1);
	assert.equal(approvals, 2, receipts[0]!.content);
	assert.ok(receipts[0]!.isError);
	assert.equal(await readFile(join(cwd, 'a.md'), 'utf8'), 'hello');
	for (const name of ['b.md', 'c.md']) await assert.rejects(readFile(join(cwd, name)), { code: 'ENOENT' });
});

void test('批量待办先校验全部结构，按序返回编号，脚本只读汇总', async t => {
	const common = { description: '检查记录' };
	const items = [{ subject: '甲' }, { subject: '乙' }];
	const { receipts, requests } = await runSeries(t, '批量创建多个待办，更新并统计全部待办。', [
		['BatchTasks', { operation: 'TaskCreate', common, items: [items[0], { unexpected: 'bad' }] }],
		['BatchTasks', { operation: 'TaskCreate', common, items }],
		['BatchTasks', { operation: 'TaskUpdate', common: { description: '复核记录' }, items: [{ taskId: '1' }, { taskId: '2' }] }],
		['run_code', { code: 'return {result:(await tools.TaskList({})).tasks.length};' }],
	]);
	assert.ok(surfaceOf(requests[0]!).names.includes('BatchTasks'));
	assert.ok(receipts[0]!.isError);
	for (const i of [1, 2]) assert.match(receipts[i]!.content, /"receipts":\["1","2"\]/);
	assert.match(receipts[3]!.content, /"result":2/);
});

void test('批量备份、删除与按原路径恢复保留两份不同文件，普通权限不允许备份', async t => {
	const paths = ['x.md', 'y.md'];
	const items = paths.map(file_path => ({ file_path }));
	const setup = async ({ cwd }: { cwd: string }) => {
		for (const path of paths) await writeFile(join(cwd, path), path);
	};
	const backup = { operation: 'BackupFile', items };
	const denied = await runSeries(t, '批量备份多篇笔记', [['BatchFiles', backup]], setup, async () => true);
	assert.equal(denied.receipts[0]!.isError, true);
	let step = 0;
	const { stream } = recorder({ modelOrigin: () => 'https://api.openai.com' }, request => {
		switch (++step) {
			case 1: return calls([{ name: 'BatchFiles', id: 'backup', input: backup }]);
			case 2: return calls([{ name: 'ReadFiles', id: 'read', input: { paths } }]);
			case 3: return calls([{ name: 'BatchFiles', id: 'delete', input: { operation: 'DeleteFile', items } }]);
			case 4: {
				const res = request.messages.find(m => m.toolCallId === 'backup')!;
				const backups = (JSON.parse(res.content) as { receipts: string[] }).receipts.map(s => (JSON.parse(s) as { backup: string }).backup);
				return calls([{ name: 'BatchFiles', id: 'restore', input: { operation: 'RestoreFile',
					items: items.map((row, i) => ({ ...row, backup_path: backups[i] })) } }]);
			}
			default: return emptyModelResponse('已完成。');
		}
	});
	const { sessions, cwd } = await assembly(t, stream);
	await setup({ cwd });
	const state = await sessions.submit({ conversationId: await sessions.createConversation(), refs: [],
		instruction: '批量备份、删除并恢复多篇笔记。' }, asking, undefined, { executionMode: 'full-access' }).result;
	assert.equal(state.status, 'done', state.error);
	const receipts = state.messages.filter(m => m.role === 'tool');
	assert.equal(receipts.length, 4);
	for (const row of receipts) assert.equal(row.isError, false, row.content);
	for (const path of paths) assert.equal(await readFile(join(cwd, path), 'utf8'), path);
});

void test('第二项审批时插话能保留已完成的第一项并停止后续写入', async t => {
	let step = 0;
	const items = ['a.md', 'b.md', 'c.md'].map(file_path => ({ file_path, content: file_path }));
	const { stream } = recorder({ modelOrigin: () => 'https://api.openai.com' }, () => ++step === 1
		? calls([{ name: 'BatchFiles', id: 'batch', input: { operation: 'Write', items } }]) : emptyModelResponse('已停止。'));
	const { sessions, store, cwd, destination } = await assembly(t, stream);
	const conversationId = await sessions.createConversation();
	const correction = { id: 'stop', destination, request: { conversationId, instruction: '停止后续写入', refs: [] } };
	await store.enqueue(conversationId, correction);
	let approvals = 0;
	let delivery: Promise<void> | undefined;
	const run = sessions.submit({ conversationId, instruction: '批量创建三篇笔记。', refs: [] }, { ...asking,
		approve: async () => {
			if (++approvals === 2) delivery = sessions.steer(run.taskId, correction);
			return true;
		},
	}, undefined, { executionMode: 'ask' });
	const state = await run.result;
	await delivery;
	assert.equal(state.status, 'done', state.error);
	assert.equal(approvals, 2);
	assert.ok(state.messages.some(m => m.id === 'steer:stop'));
	assert.equal(await readFile(join(cwd, 'a.md'), 'utf8'), 'a.md');
	for (const name of ['b.md', 'c.md']) await assert.rejects(readFile(join(cwd, name)), { code: 'ENOENT' });
});

void test('翻页沿用首次匹配的集合，已归档目标不挤掉下一页，跨轮选区失效', async t => {
	let round = 0;
	let cursor = '', selection = '', firstId = '';
	const { stream } = recorder({ modelOrigin: () => 'https://api.openai.com' }, request => {
		switch (++round) {
			case 1: return calls([{ id: 'first', name: 'ListConversations', input: { title_contains: '组', limit: 1 } }]);
			case 2: {
				const page = JSON.parse(request.messages.find(m => m.toolCallId === 'first')!.content) as {
					selection: string; nextCursor: string; conversations: { id: string }[];
				};
				cursor = page.nextCursor;
				selection = page.selection;
				firstId = page.conversations[0]!.id;
				return calls([{ id: 'change', name: 'ArchiveConversations', input: { conversation_ids: [firstId], archived: true } }]);
			}
			case 3: return calls([{ id: 'next', name: 'ListConversations', input: { title_contains: '组', cursor } }]);
			case 5: return calls([{ id: 'again', name: 'ArchiveConversations', input: { selection, archived: true } }]);
			default: return emptyModelResponse('核对结束。');
		}
	});
	const { sessions, store } = await assembly(t, stream);
	for (const id of ['one', 'two', 'three']) await store.createEmpty(id, '组 ' + id);
	const conversationId = await sessions.createConversation();
	const submit = () => sessions.submit({ conversationId, refs: [], instruction: '归档标题匹配的对话。' },
		asking, undefined, { executionMode: 'full-access' }).result;
	const state = await submit();
	assert.equal(state.status, 'done', state.error);
	const page = JSON.parse(state.messages.find(m => m.toolCallId === 'next')!.content) as { total: number; conversations: { id: string }[] };
	assert.equal(page.total, 3);
	assert.deepEqual(new Set([firstId, ...page.conversations.map(r => r.id)]), new Set(['one', 'two', 'three']));
	const next = await submit();
	assert.match(next.messages.find(m => m.toolCallId === 'again')!.content, /expired/);
	assert.deepEqual((await store.list()).filter(r => r.archived).map(r => r.id), [firstId]);
});

void test('程序化统计提前退出不能报告完整，脚本看不到写入和对话正文入口', async t => {
	const { receipts } = await runSeries(t, '用 run_code 统计全部对话。', [
		['run_code', { code: 'for await(const p of tools.ConversationPages()) return {result:p.conversations.length};' }],
		['run_code', { code: 'return {result:["Write","ReadConversation","ArchiveConversations","BatchTasks","BatchFiles"].filter(name=>name in tools)};' }],
	], async ({ store }) => {
		for (let i = 0; i < 51; i++) await store.createEmpty('case-' + i, '样本 ' + i);
	});
	assert.equal(receipts[0]!.isError, true);
	assert.match(receipts[0]!.content, /Incomplete conversation listing/);
	assert.match(receipts[1]!.content, /"result":\[\]/);
});

void test('连续三次读取后调度器主动提供只读程序，误用转发后保留正确入口', async t => {
	const { receipts, requests } = await runSeries(t, '核对这组资料里的金额。', [
		['Read', { file_path: 'a.md' }], ['Read', { file_path: 'b.md' }], ['Read', { file_path: 'c.md' }],
		['call_tool', { name: 'run_code', arguments: { code: 'return 123;' } }],
		['run_code', { code: 'return {result:123};' }],
	], async ({ cwd }) => {
		for (const name of ['a.md', 'b.md', 'c.md']) await writeFile(join(cwd, name), '待核对');
	});
	assert.ok(!surfaceOf(requests[0]!).names.includes('run_code'));
	assert.ok(surfaceOf(requests[3]!).names.includes('run_code'));
	assert.ok(requests[3]!.messages.some(m => promptText(m).includes('remaining read-only collection')));
	assert.match(receipts[3]!.content, /Call run_code directly/);
	assert.ok(surfaceOf(requests[4]!).names.includes('run_code'));
	assert.match(receipts[4]!.content, /"result":123/);
});

void test('整批重复请求相同归档状态不会重复提交，零目标也能核验', async t => {
	const { receipts } = await runSeries(t, '批量归档标题符合条件的对话。', [
		['ArchiveConversations', { title_contains: '未命中', archived: true }],
		['ArchiveConversations', { title_contains: '样本', archived: true }],
		['ArchiveConversations', { title_contains: '样本', archived: true }],
	], ({ store }) => store.createEmpty('one', '样本'));
	const states = receipts.map(m => {
		const result = JSON.parse(m.content) as { changed: number; alreadySet: number; verified: boolean };
		return [result.changed, result.alreadySet, result.verified];
	});
	assert.deepEqual(states, [[0, 0, true], [1, 0, true], [0, 1, true]]);
});

void test('批量归档跳过有排队消息的会话，任务范围内其他目标仍提交并核验', async t => {
	const { receipts, store } = await runSeries(t, '归档所有其他对话。', [['ArchiveConversations', { all: true, archived: true }]],
		async ({ store }) => {
			await store.createEmpty('idle', '可归档');
			await store.createEmpty('pending', '有排队消息');
			await store.enqueue('pending', { id: 'queued', request: { conversationId: 'pending', instruction: '稍后执行', refs: [] } });
		});
	const receipt = receipts[0]!;
	assert.ok(receipt.isError);
	assert.match(receipt.content, /"changed":1,"failed":1/);
	assert.match(receipt.content, /"unverifiedIds":\["pending"\]/);
	assert.deepEqual((await store.list()).filter(row => row.archived).map(row => row.id), ['idle']);
});

void test('第一项归档成功后撤回工具权限，后面两项不再执行且保留已提交编号', async t => {
	let firstId = '';
	const { receipts, store } = await runSeries(t, '归档所有其他对话。', [['ArchiveConversations', { all: true, archived: true }]],
		async ({ store, settings }) => {
			for (const id of ['one', 'two', 'three']) await store.createEmpty(id, id);
			const save = store.setArchived.bind(store);
			store.setArchived = async (...args) => {
				await save(...args);
				firstId = args[0];
				settings.modelOverrides = { [providerId]: { [model]: { capabilities: { tools: false } } } };
			};
		}, undefined, /运行期间模型连接设置已变更/u);
	const receipt = receipts[0]!;
	assert.ok(receipt.isError, receipt.content);
	assert.match(receipt.content, /Confirmed 1\/3/);
	assert.deepEqual(receipt.execution?.progress, { kind: 'archive', archived: true, ids: [firstId], failed: [], total: 3 });
	assert.deepEqual((await store.list()).filter(row => row.archived).map(row => row.id), [firstId]);
});

void test('批量编辑遵循用户在审批中改写的最终正文，并保留原文核对结果', async t => {
	const paths = ['x.md', 'y.md'];
	const { cwd, receipts, requests } = await runSeries(t, '批量编辑两篇笔记。', [
		['ReadFiles', { paths }],
		['BatchFiles', { operation: 'Edit', common: { old_string: '原文', new_string: '草稿' }, items: paths.map(file_path => ({ file_path })) }],
	], async ({ cwd }) => {
		for (const path of paths) await writeFile(join(cwd, path), '原文');
	}, async preview => preview.target.endsWith('x.md') ? { allow: true, editedContent: '审批正文' } : true);
	assert.equal(receipts[1]!.isError, false, receipts[1]!.content);
	assert.match(requests[2]!.messages.find(m => m.toolCallId === 'step-2')!.content, /审批正文/);
	assert.match(receipts[1]!.content, /"verified":true/);
	assert.deepEqual(await Promise.all(paths.map(path => readFile(join(cwd, path), 'utf8'))), ['审批正文', '草稿']);
});

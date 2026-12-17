import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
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
import { createMediaTools } from '../../tools/external/mediaTools';
import { createMcpManager } from '../../tools/external/mcp';
import { normalizeMcpSettings } from '../../tools/external/mcpConfig';
import { createWebSearchService } from '../../tools/external/webTools';
import { normalizeWebSearchSettings } from '../../tools/external/webSearchSettings';
import type { CredentialStore, ModelRequest, ModelResponse, ModelService, RunObserver, RuntimeLayer, ToolCall, Transport } from '../../types';
import { createContextBuilder } from '../context/contextBuilder';
import { promptText } from '../context/promptXml';
import { createSkillRegistry } from '../context/skills';
import { createSessionController } from '../sessionController';
import { normalizeSettings } from '../settings/defaults';
import { createConversationStore } from '../storage/conversationStore';
import { initializeLocalState } from '../storage/localState';
import { testSecretStorage } from './testSecretStorage';

/**
 * 量测真实入口最终发给模型的工具数组，作为后续重构的基线。
 * 装配照搬生产入口（工具层全量注册 → 上下文组装 → 会话执行），只把出站流换成记录替身。
 * 设置 SCRIBE_TOOL_SURFACE=1 打印明细表。
 * 常规首包不超过 10 个独立工具，逐场景限制序列化字符数。指定服务直出和已激活的能力单独验证。
 */

// 真实目录里的文字模型：能力与上下文窗口都由生产解析入口给出，不手工声明。
const providerId = 'openai';
const model = 'gpt-5.2';

interface Surface {
	count: number;
	chars: number;
	names: string[];
}

function surfaceOf(request: ModelRequest): Surface {
	return { count: request.tools.length, chars: JSON.stringify(request.tools).length,
		names: request.tools.map(({ name }) => name).sort() };
}

/** 记录替身：收下每次出站请求，按场景给出回复，让本轮正常收尾。 */
function recorder(service: Pick<ModelService, 'modelOrigin'>, decide: (request: ModelRequest) => ModelResponse) {
	const requests: ModelRequest[] = [];
	const stream: ModelService['stream'] = (request) => {
		requests.push(request);
		const response = decide(request);
		const origin = service.modelOrigin?.(request);
		const address = origin ? origin + '/chat/completions' : undefined;
		const confirmed = address ? request.beforeSend?.(address) : undefined;
		return {
			async *[Symbol.asyncIterator]() {
				await confirmed;
				// 真实派发才记下发送地址，侧聊据此沿用主聊已批准的接收方。
				if (address) await request.onTransmission?.(address);
				if (response.content) yield { type: 'text_delta', delta: response.content, contentIndex: 0 };
			},
			result: () => Promise.resolve(response),
			cancel() {},
		};
	};
	return { requests, stream };
}

/** 生产装配的等价搭建：全量工具层、真实模型资料、真实技能与本机状态。 */
async function assembly(t: TestContext, stream: ModelService['stream'], configured = false, vaultExtensions: string[] = [], browserEnabled?: boolean) {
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
	if (configured) await localState.saveMemoryEnabled(true);
	// 辅助请求（摘要、审核、媒体）不在量测范围内，真发出去就当作搭建错误。
	const sessions = createSessionController(app, settings, runtime, store, service.thinkingOptions,
		{ ...service, send: () => assert.fail('量测不应发起辅助模型请求') }, tools.shellJobs, skills, undefined, localState);
	t.after(() => { sessions.dispose(); mcp.dispose(); });
	return { sessions, store, cwd };
}

// 主聊、侧聊和计划都有输入区，界面会提供结构化提问入口；子助手没有。
const asking: RunObserver = { askUser: { available: () => true, request: () => assert.fail('量测不应发起结构化提问') } };

function calls(items: ToolCall[]): ModelResponse {
	return emptyModelResponse('', fixtureToolIntents(items));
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

const print = process.env.SCRIBE_TOOL_SURFACE === '1';

/** 断言个数与字符数上限，失败信息带上场景与实测数字；开关打开时用测试诊断输出明细。 */
function guard(t: TestContext, label: string, request: ModelRequest, baseline: { count: number; maxChars: number }): void {
	const measured = surfaceOf(request);
	if (print) t.diagnostic(`${label} | 工具 ${measured.count} 个 | ${measured.chars} 字符 | ${measured.names.join(', ')}`);
	assert.equal(measured.count, baseline.count,
		`${label} 工具个数变化：实测 ${measured.count}，基线 ${baseline.count}；清单 ${measured.names.join(', ')}`);
	assert.ok(measured.chars <= baseline.maxChars,
		`${label} 工具序列化字符数超出上限：实测 ${measured.chars}，上限 ${baseline.maxChars}`);
}

void test('工具面基线：主对话（ask）', async (t) => {
	guard(t, '主对话 ask', await mainRound(t, 'ask'), { count: 9, maxChars: 5_600 });
});

void test('工具面基线：主对话（完全访问）', async (t) => {
	guard(t, '主对话 full-access', await mainRound(t, 'full-access'), { count: 9, maxChars: 5_600 });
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
	guard(t, '侧聊', request, { count: 10, maxChars: 6_000 });
});

void test('工具面基线：计划模式', async (t) => {
	// 计划模式收紧的是执行许可，数组仍按描述许可展示，只比主聊少了对话工具。
	const { requests, stream } = recorder({ modelOrigin: () => 'https://api.openai.com' }, () => emptyModelResponse('已整理。'));
	const { sessions } = await assembly(t, stream);
	const conversationId = await sessions.createConversation();
	const state = await sessions.submit({ conversationId, instruction: '整理一份计划。', refs: [], intent: 'plan' }, asking).result;
	assert.equal(state.status, 'done', state.error);
	assert.equal(requests.length, 1);
	guard(t, '计划模式', requests[0]!, { count: 8, maxChars: 4_900 });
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
		guard(t, `子助手 ${role}`, request, role === 'explorer' ? { count: 7, maxChars: 4_100 } : { count: 9, maxChars: 5_700 });
	}
});

void test('工具面基线：主对话（已开搜索与长期记忆）', async (t) => {
	guard(t, '主对话 ask 完整配置', await mainRound(t, 'ask', true), { count: 10, maxChars: 5_900 });
});

/** 从真实会话入口走一遍搜索与调用，防止候选清单只在组装请求时存在。 */
async function channelRound(t: TestContext, intent?: 'plan') {
	let step = 0;
	const { requests, stream } = recorder({ modelOrigin: () => 'https://api.openai.com' }, (request) => {
		if (++step === 1) return calls([{ id: 'find', name: 'search_tools', input: { query: 'ListConversations' } }]);
		if (step === 2) {
			const result = request.messages.find(({ toolCallId }) => toolCallId === 'find');
			if (intent) return calls([{ id: 'use', name: 'call_tool', input: { name: 'ListConversations', arguments: {} } }]);
			const { tools: [tool] } = JSON.parse(result?.content ?? '') as { tools: ModelRequest['tools'] };
			assert.ok(tool);
			assert.deepEqual(tool.inputSchema, {
				type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: 50 }, cursor: { type: 'string' }, archived: { type: 'boolean' },
					title_contains: { type: 'string', description: '只筛选标题包含指定文字的对话，忽略大小写。' },
					test_candidates: { type: 'boolean', description: '筛选测试对话候选，排除当前对话。省略 archived 时覆盖未归档和已归档。' } },
				required: [], additionalProperties: false,
			});
			return calls([{ id: 'use', name: 'call_tool', input: { name: tool.name, arguments: { limit: 1 } } }]);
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
			assert.deepEqual(remove?.inputSchema, {
				type: 'object', properties: { conversation_ids: { type: 'array', items: { type: 'string' }, minItems: 1, uniqueItems: true } },
				required: ['conversation_ids'], additionalProperties: false,
			});
			if (!resultFor('list')) return calls([{ id: 'list', name: 'call_tool', input: { name: list?.name, arguments: { test_candidates: true, limit: 50 } } }]);
			const result = JSON.parse(resultFor('list')?.content ?? '') as { totalCandidates: number; conversations: { id: string; archived: boolean }[] };
			assert.equal(result.totalCandidates, 2);
			assert.deepEqual(new Map(result.conversations.map(({ id, archived }) => [id, archived])), new Map([[targetId, false], [archivedId, true]]));
			const target = result.conversations.find(({ id }) => id === targetId);
			assert.ok(target);
			if (!resultFor('remove')) {
				return calls([{ id: 'remove', name: 'call_tool', input: { name: remove?.name, arguments: { conversation_ids: [target.id, archivedId] } } }]);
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
		if (requests.length <= 2) assert.match(text, /<selected-material>\n笔记\.md（已附完整原文）\n旧标题/u);
		else assert.doesNotMatch(text, /笔记\.md（已附完整原文）\n旧标题/u);
		if (requests.length === 1) {
			assert.match(request.system ?? '', /已附完整原文时，可据此发起局部编辑/u);
			assert.match(text, /选区\.md（已附第 2–2 行原文）\n可见段/u);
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
	assert.match(stale.messages.find(({ toolCallId }) => toolCallId === 'edit-5')?.content ?? '', /读取其最新内容/u);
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
				assert(found.tools.every(tool => tool.inputSchema.properties));
				return calls([{ name: 'call_tool', id: 'read', input: { name: 'BrowserRead', arguments: {} } }]);
			}
			default: {
				const failure = request.messages.find(item => item.toolCallId === 'read');
				assert(failure?.isError);
				assert.match(failure.content, /设置 → 核心插件 → 网页浏览器/u);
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

void test('并行查到的本机能力只在紧接的请求一起展开，用过的保留，闲置候选退回预算', async t => {
	const queries = ['TaskCreate TaskList TaskUpdate BackupFile RestoreFile', 'BrowserAct BrowserRead BrowserExtract BrowserMerge Glob', 'Bash run_code'];
	let step = 0;
	const { stream } = recorder({ modelOrigin: () => 'https://api.openai.com' }, request => {
		const names = request.tools.map(tool => tool.name);
		if (++step === 1) {
			assert.ok(names.length <= 10);
			return calls(queries.map((query, i) => ({ id: 'query-' + i, name: 'search_tools', input: { query } })));
		}
		if (step === 2) {
			for (const name of queries.join(' ').split(' ')) assert.ok(names.includes(name), name + ' / ' + names.join());
			return calls([{ name: 'Glob', id: 'use', input: { pattern: '*.md' } }]);
		}
		assert.ok(!request.messages.find(message => message.toolCallId === 'use')?.isError);
		assert.ok(names.length <= 10 && names.includes('Glob') && !names.includes('BrowserMerge'), names.join());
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
			assert.ok(names.length <= 10);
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
			assert.ok(!names.includes('BrowserExtract'), '空结果仍保留上一个查询的候选');
			return emptyModelResponse('查询结束。');
		}
		if (step === 5) {
			assert.ok(names.includes('BrowserExtract') && names.includes('BrowserMerge') && names.length <= 10, names.join());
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
		['请记住我的写作偏好。', 'MemorySave'],
	] as const) {
		const conversationId = await sessions.createConversation();
		const state = await sessions.submit({ conversationId, instruction, refs: [] }, asking, undefined, { executionMode: 'full-access' }).result;
		assert.equal(state.status, 'done', state.error);
		const names = requests.at(-1)!.tools.map(t => t.name);
		assert.ok(names.length <= 10 && names.includes(expected) && names.includes('Read') && names.includes('search_tools'), names.join(','));
	}
});

void test('网页任务按需打开命令后保留系统前缀，命令返回非零状态仍能核对，下一次查询让位给新工具', async t => {
	let step = 0;
	const { requests, stream } = recorder({ modelOrigin: () => 'https://api.openai.com' }, request => {
		const names = request.tools.map(t => t.name);
		assert.ok(names.length <= 10 && names.includes('BrowserExtract') && names.includes('search_tools'));
		switch (++step) {
			case 1: return calls([{ name: 'search_tools', id: 'find-command', input: { query: 'Bash' } }]);
			case 2:
				assert.ok(names.includes('Bash'));
				return calls([{ name: 'Bash', id: 'exit', input: { command: 'exit 1' } }]);
			case 3:
				assert.ok(names.includes('Bash'));
				return calls([{ name: 'search_tools', id: 'find-read', input: { query: 'Read' } }]);
			default:
				assert.ok(names.includes('Read') && !names.includes('Bash'));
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

void test('中英文用途查询连续切换，前两位命中后下轮可用，旧候选不逐轮累积', async t => {
	let seed = true;
	const cases = [
		['用终端运行命令', 'Bash'], ['extract paragraphs from a browser page', 'BrowserExtract'],
		['利用 DOM 分段抓取网页正文', 'BrowserExtract'], ['合并校验浏览器导出文本', 'BrowserMerge'],
		['批量读取笔记', 'run_code'], ['跨笔记做汇总统计', 'run_code'],
		['make a backup copy of this file', 'BackupFile'], ['从备份恢复文件', 'RestoreFile'],
		['把写作偏好保存到长期记忆', 'MemorySave'], ['新增待办', 'TaskCreate'],
		['create a task', 'TaskCreate'], ['按属性和标签检索笔记', 'ObsidianSearch'],
		['固定结构化输出 JSON schema', 'set_response_schema'], ['向用户提问并澄清需求', 'AskUserQuestion'],
		['搜索历史聊天记录', 'SearchChatHistory'], ['查询联网搜索', 'web_search'],
		['查命令回执和退出码', 'SearchChatHistory'], ['previous command receipt', 'SearchChatHistory'],
		['create directory folder mkdir 新建目录', 'Bash'], ['创建文件夹', 'Bash'],
		['读取文件 文本 预览', 'Read'], ['预览文件内容', 'Read'],
	] as const;
	let index = 0;
	const { stream } = recorder({ modelOrigin: () => 'https://api.openai.com' }, request => {
		if (seed) return emptyModelResponse('首轮记录。');
		const available = request.tools.map(tool => tool.name);
		assert.ok(available.length <= 10, available.join(','));
		if (index) {
			const [query, expected] = cases[index - 1]!;
			const result = request.messages.find(m => m.toolCallId === 'find-' + index);
			const detail = query + ' → ' + (result?.content.slice(0, 180) ?? '');
			assert.ok(result && result.content.startsWith('{'), detail);
			const page = JSON.parse(result.content) as { tools: {name: string}[] };
			assert.ok(page.tools.slice(0, 2).some(tool => tool.name === expected), detail);
			if (/mkdir|创建文件夹/u.test(query)) assert.ok(!page.tools.some(tool => ['TaskCreate', 'Write'].includes(tool.name)), detail);
			assert.ok(available.includes(expected), detail + ' / ' + available.join(','));
			if (index === 2) assert.ok(!available.includes('Bash'));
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
		assert.ok(names.includes('ListConversations') && names.length <= 10);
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
		assert.ok(names.length <= 10 && expected.every(name => names.includes(name)) && absent.every(name => !names.includes(name)), instruction + names.join());
	}
});

void test('并列否定不提升终端，正向任务和同轮用户原话完整保留，明确停用工具时清单为空', async t => {
	const { requests, stream } = recorder({ modelOrigin: () => 'https://api.openai.com' }, () => emptyModelResponse('已核对。'));
	const { sessions } = await assembly(t, stream, true, [], true);
	for (const [instruction, count, expected] of [
		['只读核对 #项目 的属性值和行号，只交付表格。不要联网或执行终端命令。', 3, 'ObsidianSearch'],
		['请用内置浏览器打开 https://example.test/ 提取正文，不使用终端和外部搜索。', 5, 'BrowserExtract'],
		['Make a backup copy without running scripts or using the terminal.', 10, 'BackupFile'],
		['不要使用浏览器，请在终端执行测试。', 10, 'Bash'],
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

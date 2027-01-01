import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { App } from 'obsidian';
import { knowledgeUiAccess } from '../../interaction/knowledgeToolUi';
import { createPermissionPolicy } from '../policies/permissions';
import { createModelService } from '../../communication/providers';
import { createNodeFetch } from '../../communication/nodeFetch';
import { observeOutbound } from '../../communication/outboundLog';
import { captureRequest } from '../../communication/requestSnapshot';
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
import { createContextBuilder } from '../context/contextBuilder';
import { createSkillRegistry } from '../context/skills';
import { createKnowledgeHost } from '../knowledgeHost';
import { knowledgeDocumentAllowed } from '../knowledge';
import type { KnowledgeLookupRecord } from '../knowledge/chatRun';
import { normalizeKnowledgeRetrievalSettings, type KnowledgeRetrievalSettings } from '../knowledgeSettings';
import { createKnowledgeRun } from '../knowledge/chatRun';
import { createSessionController } from '../sessionController';
import { normalizeSettings } from '../settings/defaults';
import { createConversationStore } from '../storage/conversationStore';
import { initializeLocalState } from '../storage/localState';
import {
	EMBED_MODEL,
	EXTRACT_MODEL,
	FakeKnowledgeGateway,
	FakeVault,
	TEST_DEVICE_ID,
} from '../knowledge/tests/serviceHelpers';
import type { EmbeddingService } from '../semantic/backend';
import type {
	CredentialStore,
	ModelRequest,
	ModelRequestSnapshot,
	ModelResponse,
	ModelService,
	RunContext,
	RunObserver,
	RuntimeLayer,
	ToolCall,
	Transport,
} from '../../types';
import { testSecretStorage } from './testSecretStorage';
import { createTask } from '../taskManager';

const providerId = 'openai';
const model = 'gpt-5.2';
const LIMITS = { concurrency: 1, requestsPerMinute: 600, monthlyTokens: 5_000_000 };
const QUESTION = '紫杉知识是什么';
const SENTINEL = '验收暗号紫杉-731';
const FILE = 'docs/知识.md';
const FILE_TEXT = '# 资料\n\n' + QUESTION + '：' + SENTINEL + '。\n\n结尾无关内容。';

const asking: RunObserver = { askUser: { available: () => true, request: () => assert.fail('测试不应发起结构化提问') } };

function calls(items: ToolCall[]): ModelResponse {
	return emptyModelResponse('', fixtureToolIntents(items));
}

function recorder(origin: () => string, decide: (request: ModelRequest, index: number) => ModelResponse, hooks: {
	beforeTransmit?: (request: ModelRequest, index: number) => Promise<void> | void;
} = {}) {
	const requests: ModelRequest[] = [];
	const transmitted: ModelRequest[] = [];
	const stream: ModelService['stream'] = (request) => {
		const index = requests.length;
		requests.push(request);
		const response = decide(request, index);
		const address = origin() + '/v1/chat/completions';
		return {
			async *[Symbol.asyncIterator]() {
				await hooks.beforeTransmit?.(request, index);
				await request.beforeSend?.(address);
				await request.onDispatch?.(address, 0);
				await request.onTransmission?.(address);
				if (request.requestCapture) {
					await captureRequest(request.requestCapture, {
						method: 'POST', address, baseUrl: origin(), api: 'openai', providerId: request.providerId, model: request.model,
						headers: { 'content-type': 'application/json' }, body: JSON.stringify(request.messages), source: 'wire',
					});
				}
				transmitted.push(request);
				if (response.content) yield { type: 'text_delta', delta: response.content, contentIndex: 0 };
			},
			result: () => Promise.resolve(response),
			cancel() {},
		};
	};
	return { requests, transmitted, stream };
}

async function fixture(t: TestContext, stream: ModelService['stream'], options: {
	files?: Record<string, string>;
	enable?: boolean;
	retrieval?: Partial<KnowledgeRetrievalSettings>;
} = {}) {
	const root = await realpath(await mkdtemp(join(tmpdir(), 'scribe-knowledge-chat-')));
	const cwd = join(root, 'vault');
	const directory = join(root, 'conversations');
	await mkdir(cwd);
	await mkdir(directory);
	for (const [path, content] of Object.entries(options.files ?? {})) {
		await mkdir(dirname(join(cwd, path)), { recursive: true });
		await writeFile(join(cwd, path), content);
	}
	const app = {
		workspace: { getActiveFile: () => null },
		cli: { handlers: new Map([['search', { handler: () => Promise.resolve('No matches found.') }]]) },
		secretStorage: testSecretStorage(),
		loadLocalStorage: () => null,
		saveLocalStorage: () => {},
		vault: {
			adapter: {
				getBasePath: () => cwd,
				async process(path: string, update: (content: string) => string) {
					const file = join(cwd, path);
					await writeFile(file, update(await readFile(file, 'utf8')));
				},
			},
			configDir: 'fixture-vault-config',
			getFileByPath: () => null,
			getFiles: () => [],
			create: (path: string, content: string) => writeFile(join(cwd, path), content, { flag: 'wx' }),
		},
	} as unknown as App;
	const settings = normalizeSettings({ providerId, model, providerModels: { [providerId]: [model] } });
	settings.knowledge = normalizeKnowledgeRetrievalSettings({ ...settings.knowledge, ...options.retrieval });
	const credentials: CredentialStore = {
		read: async () => undefined, readSecret: async () => undefined, list: async () => [],
		modify: async (_id, update) => update(undefined), delete: async () => {},
	};
	const transport: Transport = { configure() {}, logs: () => [], fetch: () => assert.fail('测试不应发起真实网络请求') };
	const service = createModelService(credentials, transport, {});
	const gateway = new FakeKnowledgeGateway();
	const vault = new FakeVault();
	const host = createKnowledgeHost({
		vaultRoot: cwd, vault, settings, models: service, embeddings: {} as EmbeddingService,
		configDir: app.vault.configDir, deviceId: TEST_DEVICE_ID, pluginDataDir: '.scribe-ai',
		gateway, debounceMs: 0, sleep: async () => {},
	});
	t.after(() => host.dispose());
	await host.start();
	if (options.enable !== false) {
		const review = await host.prepareReview({
			extractionModel: EXTRACT_MODEL, deepModel: null, embeddingModel: EMBED_MODEL, limits: LIMITS,
		}, { enable: true });
		await host.confirmReview(review.token);
		await host.requireService().flush();
	}
	const store = createConversationStore(directory, undefined, directory, undefined, true);
	const snapshots: ModelRequestSnapshot[] = [];
	const append = store.append.bind(store);
	store.append = async (id, entries, consumption) => {
		for (const entry of entries) if (entry.type === 'request') snapshots.push(entry.snapshot);
		return append(id, entries, consumption);
	};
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
	const runtime: RuntimeLayer = {
		newState: createRunState, createAgent: bindAgent(createAgentLoop(models, coordinator, mcp)),
		models, tools: coordinator,
	};
	const skills = createSkillRegistry(app, settings, async () => {}, { draft: async () => false, install: async () => false }, mcp.isConnected);
	const localState = await initializeLocalState(join(root, 'state.json'), app, [], directory);
	const sessions = createSessionController(app, settings, runtime, store, service.thinkingOptions,
		{ ...service, send: () => assert.fail('测试不应发起辅助模型请求') }, tools.shellJobs, skills, undefined, localState,
		undefined, undefined, undefined, host);
	t.after(() => { sessions.dispose(); mcp.dispose(); });
	t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
	return { root, cwd, app, settings, host, gateway, vault, store, snapshots, sessions };
}

function recordOf(message: { content: string } | undefined): KnowledgeLookupRecord {
	assert.ok(message, '缺少知识库工具结果');
	return JSON.parse(message.content) as KnowledgeLookupRecord;
}

void test('显式 /knowledge 在首次模型请求前强制检索一次，模型请求含原文，会话保存不留副本而请求轨迹保留完整请求，下一轮按版本与授权复核后安全回放', async t => {
	const { requests, transmitted, stream } = recorder(() => 'https://api.openai.com', request =>
		emptyModelResponse(request.messages.some((message) => message.toolName === 'KnowledgeLookup') ? '根据知识库，答案是验收暗号。' : '未检索。'));
	const env = await fixture(t, stream, { files: { [FILE]: FILE_TEXT }, retrieval: { allowModelSearch: false } });
	const searchSpy = t.mock.method(env.host, 'search');
	const conversationId = await env.sessions.createConversation();
	const state = await env.sessions.submit({
		conversationId, instruction: QUESTION, refs: [], knowledgeLookup: { query: QUESTION },
	}, asking, undefined, { executionMode: 'ask' }).result;
	assert.equal(state.status, 'done', state.error);
	assert.equal(searchSpy.mock.callCount(), 1, '显式命令只能自动执行一次');
	assert.equal(requests.length, 1, '检索发生在第一份模型请求之前');
	assert.equal(transmitted.length, 1);
	const request = requests[0]!;
	assert.equal(request.containsLocalEvidence, true);
	assert.ok(!request.tools.some((tool) => tool.name === 'KnowledgeLookup'), '关闭模型自主检索时不提供该工具');
	assert.match(request.messages.map((message) => message.content).join('\n'), new RegExp(QUESTION, 'u'));
	assert.ok(request.messages.some((message) => message.role === 'user' && message.content === QUESTION));
	const assistant = request.messages.find((message) => message.role === 'assistant' && message.toolCalls?.length);
	const call = assistant?.toolCalls?.[0];
	assert.equal(call?.name, 'KnowledgeLookup');
	assert.match(call?.id ?? '', /^knowledge-command:/u);
	const tool = request.messages.find((message) => message.toolCallId === call?.id);
	assert.equal(tool?.role, 'tool');
	assert.equal(tool?.toolName, 'KnowledgeLookup');
	assert.match(tool?.content ?? '', new RegExp(SENTINEL, 'u'));
	assert.match(tool?.content ?? '', /docs\/知识\.md/u);
	const direct = requests[0]!.messages.find((message) => message.toolCallId === call?.id);
	assert.ok(direct);
	const saved = await env.store.load(conversationId);
	const savedMessages = saved.runs[0]!.state.messages;
	const savedTool = savedMessages.find((message) => message.role === 'tool' && message.toolName === 'KnowledgeLookup');
	assert.ok(savedTool);
	assert.doesNotMatch(savedTool.content, new RegExp(SENTINEL, 'u'));
	assert.doesNotMatch(JSON.stringify(savedMessages), new RegExp(SENTINEL, 'u'));
	assert.equal(saved.runs[0]!.request.knowledgeLookup?.query, QUESTION);
	assert.ok(env.snapshots.length >= 1);
	assert.ok(env.snapshots.some(snapshot => new RegExp(SENTINEL, 'u')
		.test(JSON.stringify({ body: snapshot.body, bodyText: snapshot.bodyText }))), '请求轨迹保留完整请求');
	const next = await env.sessions.submit({ conversationId, instruction: '继续说明。', refs: [] },
		asking, undefined, { executionMode: 'ask' }).result;
	assert.equal(next.status, 'done', next.error);
	assert.equal(requests.length, 2);
	assert.match(JSON.stringify(requests[1]!.messages), new RegExp(SENTINEL, 'u'), '下一轮按原回执与版本复核后安全回放原文');
	assert.equal(requests[1]!.containsLocalEvidence, true);
	assert.doesNotMatch(JSON.stringify((await env.store.load(conversationId)).runs[0]!.state.messages), new RegExp(SENTINEL, 'u'), '会话记录仍不保存原文副本');
});

void test('显式知识库命令的短句不会被本地应答快捷回复吞掉', async t => {
	const { requests, stream } = recorder(() => 'https://api.openai.com', () => emptyModelResponse('已记录。'));
	const env = await fixture(t, stream, { files: { [FILE]: FILE_TEXT }, retrieval: { allowModelSearch: false } });
	const searchSpy = t.mock.method(env.host, 'search');
	const id = await env.sessions.createConversation();
	const instruction = '留存记录，只回复“已记”。';
	const state = await env.sessions.submit({ conversationId: id, instruction, refs: [], knowledgeLookup: { query: instruction } },
		asking, undefined, { executionMode: 'ask' }).result;
	assert.equal(state.status, 'done', state.error);
	assert.equal(searchSpy.mock.callCount(), 1);
	assert.equal(requests.length, 1);
	const request = requests[0]!;
	assert.ok(request.messages.some((message) => message.role === 'assistant' && message.toolCalls?.some((call) => call.name === 'KnowledgeLookup')));
	assert.ok(!request.messages.some((message) => message.role === 'assistant' && !message.toolCalls?.length && message.content === '已记'));
});

void test('模型复用本地知识库命令的原始调用编号也不能继承本地执行授权', async t => {
	const { stream, requests } = recorder(() => 'https://api.openai.com', (request, index) => {
		if (index) return emptyModelResponse('已按首次结果回答。');
		const command = request.messages.flatMap(m => m.toolCalls ?? []).find(call => call.name === 'KnowledgeLookup');
		assert.ok(command);
		assert.ok(!request.tools.some(tool => tool.name === command.name));
		return calls([{ id: command.id, name: command.name, input: { query: '其他资料' } }]);
	});
	const env = await fixture(t, stream, { files: { [FILE]: FILE_TEXT }, retrieval: { allowModelSearch: false } });
	const search = t.mock.method(env.host, 'search');
	const conversationId = await env.sessions.createConversation();
	const result = await env.sessions.submit({ conversationId, instruction: QUESTION, refs: [], knowledgeLookup: { query: QUESTION } },
		asking, undefined, { executionMode: 'ask' }).result;
	assert.equal(result.status, 'done', result.error);
	assert.equal(requests.length, 2);
	assert.equal(search.mock.callCount(), 1);
	const receipts = result.messages.filter(m => m.role === 'tool' && m.toolName === 'KnowledgeLookup');
	assert.equal(receipts.length, 2);
	assert.equal(receipts[0]?.toolCallId, receipts[1]?.toolCallId);
	assert.equal(receipts[0]?.isError, false);
	assert.equal(receipts[1]?.skipped, true);
	assert.equal(receipts[1]?.isError, true);
});

void test('模型自主调用使用设置默认模式与数量，显式 deep 强制深度；关闭开关后直接和间接调用均被拒绝', async t => {
	let mode: 'auto' | 'deep' | 'blocked' = 'auto';
	let step = 0;
	const respond = (request: ModelRequest): ModelResponse => {
		const current = step++;
		if (mode === 'auto') {
			if (current === 0) {
				assert.ok(request.tools.some((tool) => tool.name === 'KnowledgeLookup'), '开启开关且授权时按任务提供工具');
				return calls([{ id: 'auto', name: 'KnowledgeLookup', input: { query: '紫杉知识' } }]);
			}
			const result = request.messages.find((message) => message.toolCallId === 'auto');
			assert.equal(result?.isError, false, result?.content);
			assert.match(result?.content ?? '', new RegExp(SENTINEL, 'u'));
			return emptyModelResponse('已根据知识库回答。');
		}
		if (mode === 'deep') {
			assert.match(request.messages.find((message) => message.role === 'tool')?.content ?? '', new RegExp(SENTINEL, 'u'));
			return emptyModelResponse('深度检索完成。');
		}
		if (current === 0) {
			assert.ok(!request.tools.some((tool) => tool.name === 'KnowledgeLookup'), '关闭开关后不展示知识库工具');
			return calls([{ id: 'forged', name: 'KnowledgeLookup', input: { query: '紫杉知识' } }]);
		}
		if (current === 1) {
			const forged = request.messages.find((message) => message.toolCallId === 'forged');
			assert.equal(forged?.isError, true);
			assert.match(forged?.content ?? '', /authorized|unavailable/iu);
			return calls([{ id: 'find', name: 'search_tools', input: { query: '知识库' } }]);
		}
		if (current === 2) {
			const foundText = request.messages.find((message) => message.toolCallId === 'find')?.content ?? '';
			assert.doesNotMatch(foundText, /KnowledgeLookup/u);
			return emptyModelResponse('已说明无法检索。');
		}
		return emptyModelResponse('完成。');
	};
	const { requests, stream } = recorder(() => 'https://api.openai.com', respond);
	const env = await fixture(t, stream, {
		files: { [FILE]: FILE_TEXT },
		retrieval: { allowModelSearch: true, defaultMode: 'fast', resultLimit: 3 },
	});
	const searchSpy = t.mock.method(env.host, 'search');

	mode = 'auto';
	step = 0;
	const conversationId = await env.sessions.createConversation();
	const autoBefore = requests.length;
	const state = await env.sessions.submit({ conversationId, instruction: '请查知识库里的紫杉知识。', refs: [] },
		asking, undefined, { executionMode: 'ask' }).result;
	assert.equal(state.status, 'done', state.error);
	assert.equal(requests.length - autoBefore, 2);
	assert.equal(searchSpy.mock.callCount(), 1);
	const firstCall = (searchSpy.mock.calls[0]!.arguments as unknown[])[0] as { mode?: string; limit?: number };
	assert.equal(firstCall.mode, 'fast');
	assert.equal(firstCall.limit, 3);
	const toolResult = requests.at(-1)!.messages.find((message) => message.toolCallId === 'auto');
	const saved = await env.store.load(conversationId);
	const savedTool = saved.runs[0]!.state.messages.find((message) => message.role === 'tool' && message.toolName === 'KnowledgeLookup');
	assert.ok(savedTool);
	const record = recordOf(savedTool);
	assert.equal(record.mode, 'fast');
	assert.equal(record.limit, 3);
	assert.equal(record.status, 'ok');
	assert.ok(record.hitCount >= 1 && record.fileCount >= 1);
	assert.ok(record.receipt && record.stages.length > 0);
	assert.doesNotMatch(JSON.stringify(savedTool), new RegExp(SENTINEL, 'u'));
	assert.match(toolResult?.content ?? '', new RegExp(SENTINEL, 'u'));
	assert.equal(requests.at(-1)!.containsLocalEvidence, true);

	mode = 'deep';
	step = 0;
	const deepId = await env.sessions.createConversation();
	const deepBefore = requests.length;
	const deep = await env.sessions.submit({
		conversationId: deepId, instruction: QUESTION, refs: [], knowledgeLookup: { query: QUESTION, mode: 'deep' },
	}, asking, undefined, { executionMode: 'ask' }).result;
	assert.equal(deep.status, 'done', deep.error);
	assert.equal(requests.length - deepBefore, 1);
	const deepCall = (searchSpy.mock.calls.at(-1)!.arguments as unknown[])[0] as { mode?: string; limit?: number };
	assert.equal(deepCall.mode, 'deep');
	assert.equal(deepCall.limit, 3);
	const deepRecord = recordOf((await env.store.load(deepId)).runs[0]!.state.messages.find((message) => message.role === 'tool' && message.toolName === 'KnowledgeLookup'));
	assert.equal(deepRecord.mode, 'deep');

	env.settings.knowledge = normalizeKnowledgeRetrievalSettings({ ...env.settings.knowledge, allowModelSearch: false });
	mode = 'blocked';
	step = 0;
	const blockedId = await env.sessions.createConversation();
	const blocked = await env.sessions.submit({ conversationId: blockedId, instruction: '请查知识库里的紫杉知识。', refs: [] },
		asking, undefined, { executionMode: 'ask' }).result;
	assert.equal(blocked.status, 'done', blocked.error);
	assert.equal(searchSpy.mock.callCount(), 2, '关闭开关后不得新增检索');
});

void test('显式命令在普通对话无附件也可检索，本轮行限制覆盖历史整篇附件且主任务同样排除', async t => {
	const { requests, transmitted, stream } = recorder(() => 'https://api.openai.com', () => emptyModelResponse('已回答。'));
	const env = await fixture(t, stream, { files: { [FILE]: FILE_TEXT }, retrieval: { allowModelSearch: false } });
	const searchSpy = t.mock.method(env.host, 'search');
	const dialogId = await env.sessions.createConversation();
	const ok = await env.sessions.submit({
		conversationId: dialogId, conversationKind: 'dialog', instruction: QUESTION, refs: [{ path: FILE }],
		knowledgeLookup: { query: QUESTION },
	}, asking, undefined, { executionMode: 'ask' }).result;
	assert.equal(ok.status, 'done', ok.error);
	assert.equal(searchSpy.mock.callCount(), 1);
	assert.match(requests.at(-1)!.messages.find((message) => message.toolName === 'KnowledgeLookup')?.content ?? '', new RegExp(SENTINEL, 'u'));
	const saved = await env.store.load(dialogId);
	assert.equal(saved.runs[0]!.request.conversationKind, 'dialog');

	// 普通对话没有附件时也能检索已授权的知识库文档。
	const emptyId = await env.sessions.createConversation();
	const noRefs = await env.sessions.submit({
		conversationId: emptyId, conversationKind: 'dialog', instruction: QUESTION, refs: [],
		knowledgeLookup: { query: QUESTION },
	}, asking, undefined, { executionMode: 'ask' }).result;
	assert.equal(noRefs.status, 'done', noRefs.error);
	const noRefsRecord = recordOf(noRefs.messages.find((message) => message.role === 'tool' && message.toolName === 'KnowledgeLookup'));
	assert.equal(noRefsRecord.status, 'ok');
	assert.ok(noRefsRecord.hitCount >= 1);
	assert.match(transmitted.at(-1)!.messages.find((message) => message.role === 'tool')?.content ?? '', new RegExp(SENTINEL, 'u'));

	// 主任务没有附件时同样可检索已授权文档。
	const mainId = await env.sessions.createConversation();
	const main = await env.sessions.submit({
		conversationId: mainId, instruction: QUESTION, refs: [],
		knowledgeLookup: { query: QUESTION },
	}, asking, undefined, { executionMode: 'ask' }).result;
	assert.equal(main.status, 'done', main.error);
	assert.equal(recordOf(main.messages.find((message) => message.role === 'tool' && message.toolName === 'KnowledgeLookup')).status, 'ok');

	// 上一轮整篇附件的授权不能覆盖本轮明确的行区间：整个文件不得命中。
	const limitedId = dialogId;
	const limited = await env.sessions.submit({
		conversationId: limitedId, conversationKind: 'dialog', instruction: QUESTION, refs: [{ path: FILE, lines: [1, 1] }],
		knowledgeLookup: { query: QUESTION },
	}, asking, undefined, { executionMode: 'ask' }).result;
	assert.equal(limited.status, 'done', limited.error);
	const limitedRecord = recordOf(limited.messages.find((message) => message.role === 'tool' && message.toolName === 'KnowledgeLookup'));
	assert.equal(limitedRecord.status, 'no-hit');
	assert.equal(limitedRecord.reason, 'no-authorized-documents');
	assert.doesNotMatch(JSON.stringify(transmitted.at(-1)!.messages), new RegExp(SENTINEL, 'u'));

	// 主聊天里对同一文件的带行区间引用同样不能扩大为整篇读取。
	const mainLimitedId = await env.sessions.createConversation();
	const mainLimited = await env.sessions.submit({
		conversationId: mainLimitedId, instruction: QUESTION, refs: [{ path: FILE, lines: [1, 1] }],
		knowledgeLookup: { query: QUESTION },
	}, asking, undefined, { executionMode: 'ask' }).result;
	assert.equal(mainLimited.status, 'done', mainLimited.error);
	const mainLimitedRecord = recordOf(mainLimited.messages.find((message) => message.role === 'tool' && message.toolName === 'KnowledgeLookup'));
	assert.equal(mainLimitedRecord.status, 'no-hit');
	assert.equal(mainLimitedRecord.reason, 'no-authorized-documents');
	assert.doesNotMatch(JSON.stringify(requests.at(-1)!.messages), new RegExp(SENTINEL, 'u'));
});

void test('普通对话模式允许模型在授权范围内自主调用知识库工具', async t => {
	let step = 0;
	const { requests, stream } = recorder(() => 'https://api.openai.com', (request) => {
		if (step++ === 0) {
			assert.ok(request.tools.some((tool) => tool.name === 'KnowledgeLookup'));
			return calls([{ id: 'dialog-tool', name: 'KnowledgeLookup', input: { query: '紫杉知识' } }]);
		}
		const result = request.messages.find((message) => message.toolCallId === 'dialog-tool');
		assert.equal(result?.isError, false, result?.content);
		assert.equal(request.containsLocalEvidence, true);
		assert.match(result?.content ?? '', new RegExp(SENTINEL, 'u'));
		return emptyModelResponse('普通对话已回答。');
	});
	const env = await fixture(t, stream, { files: { [FILE]: FILE_TEXT }, retrieval: { allowModelSearch: true } });
	const searchSpy = t.mock.method(env.host, 'search');
	const id = await env.sessions.createConversation();
	const state = await env.sessions.submit({
		conversationId: id, conversationKind: 'dialog', instruction: '请查知识库里的紫杉知识。', refs: [],
	}, asking, undefined, { executionMode: 'ask' }).result;
	assert.equal(state.status, 'done', state.error);
	assert.equal(searchSpy.mock.callCount(), 1);
	assert.equal(requests.length, 2);
	const saved = await env.store.load(id);
	assert.doesNotMatch(JSON.stringify(saved.runs[0]!.state.messages), new RegExp(SENTINEL, 'u'));
});

void test('发送前撤权或原文改动会撤销展开原文且不重复检索', async t => {
	for (const fault of ['disable', 'modify', 'modify-silent', 'remove-silent', 'symlink-silent'] as const) {
		let env: Awaited<ReturnType<typeof fixture>> | undefined;
		let invalidated = false;
		const { requests, transmitted, stream } = recorder(() => 'https://api.openai.com', request =>
			request.messages.some((message) => message.toolCallId === 'k')
				? emptyModelResponse('已根据当前授权回答。')
				: calls([{ id: 'k', name: 'KnowledgeLookup', input: { query: '紫杉知识' } }]), {
			beforeTransmit: async (request) => {
				if (invalidated || !env || !request.messages.some((message) => message.toolCallId === 'k')) return;
				invalidated = true;
				if (fault === 'disable') await env.host.disable();
				else if (fault === 'remove-silent') {
					await rm(join(env.cwd, FILE));
				} else if (fault === 'symlink-silent') {
					const outside = join(env.root, 'outside.md');
					await writeFile(outside, '# 外部\n\n' + SENTINEL);
					await rm(join(env.cwd, FILE));
					await symlink(outside, join(env.cwd, FILE));
				} else {
					await writeFile(join(env.cwd, FILE), '# 资料\n\n内容已经修改紫杉-999。');
					// modify-silent 故意不触发文件事件，验证发送前复核对照真实文件。
					if (fault === 'modify') env.host.requireService().handleFileEvent({ type: 'modify', path: FILE });
				}
			},
		});
		env = await fixture(t, stream, { files: { [FILE]: FILE_TEXT }, retrieval: { allowModelSearch: true } });
		const searchSpy = t.mock.method(env.host, 'search');
		const cid = await env.sessions.createConversation();
		const state = await env.sessions.submit({ conversationId: cid, instruction: '请查知识库里的紫杉知识。', refs: [] },
			asking, undefined, { executionMode: 'ask' }).result;
		assert.equal(state.status, 'done', fault + ':' + state.error);
		assert.equal(searchSpy.mock.callCount(), 1, 'search ' + fault);
		assert.ok(requests.length >= 2, 'requests ' + fault + ':' + requests.length);
		assert.ok(transmitted.length >= 1, 'transmitted ' + fault + ':' + transmitted.length);
		for (const request of transmitted) {
			assert.doesNotMatch(JSON.stringify(request.messages), new RegExp(SENTINEL, 'u'), 'text ' + fault);
			assert.notEqual(request.containsLocalEvidence, true, 'evidence ' + fault);
		}
		const saved = await env.store.load(cid);
		assert.doesNotMatch(JSON.stringify(saved.runs[0]!.state.messages), new RegExp(SENTINEL, 'u'), 'saved ' + fault);
	}
});

void test('服务关闭、未授权与无命中都以可见且差异化的工具消息反馈，不回退旧笔记或联网', async t => {
	let env: Awaited<ReturnType<typeof fixture>> | undefined;
	const { requests, stream } = recorder(() => 'https://api.openai.com', request => {
		const tool = request.messages.find((message) => message.role === 'tool' && message.toolName === 'KnowledgeLookup');
		assert.ok(tool, '每轮都应保留可见工具结果');
		const record = recordOf(tool);
		if (record.reason === 'disabled') return emptyModelResponse('知识库未启用，无法查询。');
		if (record.reason === 'unauthorized') return emptyModelResponse('知识库未授权，无法查询。');
		if (record.reason === 'no-matches') return emptyModelResponse('知识库没有找到相关内容。');
		return emptyModelResponse('完成。');
	});
	// 关闭的服务
	env = await fixture(t, stream, { files: { [FILE]: FILE_TEXT }, enable: false });
	await env.host.applyConfig({ extractionModel: EXTRACT_MODEL, embeddingModel: EMBED_MODEL, limits: LIMITS });
	const disabledId = await env.sessions.createConversation();
	const disabled = await env.sessions.submit({ conversationId: disabledId, instruction: QUESTION, refs: [], knowledgeLookup: { query: QUESTION } },
		asking, undefined, { executionMode: 'ask' }).result;
	assert.equal(disabled.status, 'done', disabled.error);
	const disabledRecord = recordOf(disabled.messages.find((message) => message.role === 'tool'));
	assert.equal(disabledRecord.status, 'not-ready');
	assert.equal(disabledRecord.reason, 'disabled');
	assert.equal(env.gateway.embedCalls.length + env.gateway.completeCalls.length, 0);
	assert.ok(!requests.at(-1)!.messages.some((message) => message.role === 'assistant' && message.toolCalls?.some((call) => call.name === 'SearchLocal')));
	assert.ok(!requests.at(-1)!.tools.some((tool) => tool.name === 'web_search' || tool.name === 'SearchLocal'));

	// 未授权
	const authEnv = await fixture(t, stream, { files: { [FILE]: FILE_TEXT } });
	await authEnv.host.requireService().revokeAuthorization();
	const authId = await authEnv.sessions.createConversation();
	const unauthorized = await authEnv.sessions.submit({ conversationId: authId, instruction: QUESTION, refs: [], knowledgeLookup: { query: QUESTION } },
		asking, undefined, { executionMode: 'ask' }).result;
	assert.equal(unauthorized.status, 'done', unauthorized.error);
	const unauthorizedRecord = recordOf(unauthorized.messages.find((message) => message.role === 'tool'));
	assert.equal(unauthorizedRecord.status, 'not-ready');
	assert.equal(unauthorizedRecord.reason, 'unauthorized');

	// 无命中
	const noHitEnv = await fixture(t, stream, { files: { [FILE]: FILE_TEXT } });
	const noHitId = await noHitEnv.sessions.createConversation();
	const emptyQuestion = '完全不存在的词语雾港玖';
	const noHit = await noHitEnv.sessions.submit({ conversationId: noHitId, instruction: emptyQuestion, refs: [],
		knowledgeLookup: { query: emptyQuestion } }, asking, undefined, { executionMode: 'ask' }).result;
	assert.equal(noHit.status, 'done', noHit.error);
	const noHitRecord = recordOf(noHit.messages.find((message) => message.role === 'tool'));
	assert.equal(noHitRecord.status, 'no-hit');
	assert.equal(noHitRecord.reason, 'no-matches');
	assert.doesNotMatch(JSON.stringify(noHit.messages), new RegExp(SENTINEL, 'u'));
});

void test('本地知识库运行时区分建库中、无可用文档、空库、异常与未授权，并校验发送前版本', async () => {
	const settings = normalizeKnowledgeRetrievalSettings({ allowModelSearch: true, defaultMode: 'fast', resultLimit: 5 });
	const task = createTask({ conversationId: 'c', instruction: QUESTION, refs: [{ path: FILE }] });
	const ctx = {
		task, cwd: '/vault', vaultRoot: '/vault', signal: new AbortController().signal,
		permissions: { canRead: () => true, canWrite: () => false, canCallTool: () => true, canSendOutbound: () => true },
	} as unknown as RunContext;
	const status = (overrides: Record<string, unknown>) => ({
		ready: true, enabled: true, paused: false, authorization: 'valid', pending: 0, active: 0,
		progress: { processed: 1, skipped: 0, failed: 0, active: 0, pending: 0, total: 1 },
		stats: { documents: 1, chunks: 2 }, scope: { scope: { kind: 'vault' } },
		...overrides,
	});
	const baseHost = (overrides: Partial<Record<'snapshot' | 'getStatus' | 'config' | 'search' | 'listFiles' | 'readReceipt' | 'retrievalSignature' | 'getRetrievalSettings', unknown>> = {}) => ({
		getRetrievalSettings: () => settings,
		snapshot: () => ({ availability: 'ready', status: status({}) }),
		getStatus: () => status({}),
		config: () => ({ enabled: true, scope: { kind: 'vault' } }),
		search: async () => ({ status: 'no-hit', mode: 'fast', hits: [], receipt: null, durationMs: 1, stages: [], degraded: [], generation: 1, indexing: { pending: 0, building: false } }),
		listFiles: () => [],
		readReceipt: () => ({ status: 'failed', items: [], durationMs: 0 }),
		retrievalSignature: () => 'sig',
		...overrides,
	});
	const lookupWith = async (host: ReturnType<typeof baseHost>) => createKnowledgeRun(host as never, ctx, 'fixture-vault-config')
		.lookup({ query: QUESTION }, 'manual');
	const loading = await lookupWith(baseHost({ snapshot: () => ({ availability: 'loading' }) }));
	assert.equal(loading.status, 'not-ready');
	assert.equal(loading.reason, 'building');
	const disabled = await lookupWith(baseHost({ snapshot: () => ({ availability: 'ready', status: status({ enabled: false }) }), getStatus: () => status({ enabled: false }) }));
	assert.equal(disabled.reason, 'disabled');
	const unauthorized = await lookupWith(baseHost({
		snapshot: () => ({ availability: 'ready', status: status({ authorization: 'missing' }) }),
		getStatus: () => status({ authorization: 'missing' }),
	}));
	assert.equal(unauthorized.reason, 'unauthorized');
	const building = await lookupWith(baseHost({
		snapshot: () => ({ availability: 'ready', status: status({ ready: false }) }),
		getStatus: () => status({ ready: false }),
	}));
	assert.equal(building.reason, 'building');
	const initialBuild = await lookupWith(baseHost({
		snapshot: () => ({ availability: 'ready', status: status({ stats: { documents: 0, chunks: 0 }, pending: 2 }) }),
		getStatus: () => status({ stats: { documents: 0, chunks: 0 }, pending: 2 }),
		listFiles: () => [],
	}));
	assert.equal(initialBuild.reason, 'building');
	const failedSearch = await lookupWith(baseHost({ search: async () => { throw new Error('boom'); } }));
	assert.equal(failedSearch.status, 'failed');
	assert.equal(failedSearch.reason, 'exception');
	const empty = await lookupWith(baseHost());
	assert.equal(empty.status, 'no-hit');
	assert.equal(empty.reason, 'empty');
	const blockedCtx = { ...ctx, task: createTask({ conversationId: 'c', instruction: QUESTION, refs: [{ path: FILE, lines: [1, 1] }] }) };
	const inaccessible = await createKnowledgeRun(baseHost({
		listFiles: () => [{ path: FILE }],
		search: async (options: { access?: { canRead?: (path: string) => boolean } }) => {
			assert.equal(options.access?.canRead?.(FILE), false);
			return { status: 'no-hit', mode: 'fast', hits: [], receipt: null, durationMs: 1, stages: [{ name: 'index-snapshot', durationMs: 0, candidates: 0 }], degraded: [], generation: 1, indexing: { pending: 0, building: false } };
		},
	}) as never, blockedCtx, 'fixture-vault-config').lookup({ query: QUESTION }, 'manual');
	assert.equal(inaccessible.reason, 'no-authorized-documents');
	const noMatch = await lookupWith(baseHost({
		listFiles: () => [{ path: FILE }],
		search: async () => ({ status: 'no-hit', mode: 'fast', hits: [], receipt: { version: 1, at: 1, mode: 'fast', query: QUESTION, generation: 1, items: [] }, durationMs: 1, stages: [], degraded: [], generation: 1, indexing: { pending: 0, building: false } }),
	}));
	assert.equal(noMatch.reason, 'no-matches');

	// 发送前版本校验：原文一旦变化，valid 立即失败。
	let changed = false;
	let verified = true;
	const host = baseHost({
		search: async () => ({ status: 'ok', mode: 'fast', hits: [{
			documentPath: FILE, chunkIndex: 0, contentHash: 'h', documentVersion: 'v', documentContentFingerprint: 'f',
			documentKind: 'markdown', documentTitle: '知识', headingPath: [], locator: { path: FILE, lineStart: 3 },
			text: SENTINEL, score: 1, scores: {}, knowledgePoints: [], entities: [], matchSources: ['keyword'],
		}], receipt: { version: 1, at: 1, mode: 'fast', query: QUESTION, generation: 1, items: [{ documentPath: FILE, chunkIndex: 0, contentHash: 'h', documentVersion: 'v', knowledgePointKeys: [] }] }, durationMs: 1, stages: [{ name: 'keyword-recall', durationMs: 0 }], degraded: [], generation: 1, indexing: { pending: 0, building: false } }),
		readReceipt: () => ({ status: verified ? 'ok' : 'no-hit', durationMs: 0, items: [{ documentPath: FILE, chunkIndex: 0, contentHash: 'h', documentVersion: changed ? 'v2' : 'v', state: verified ? 'verified' : 'changed', ...(verified ? { hit: { documentPath: FILE, documentTitle: '知识', documentKind: 'markdown', chunkIndex: 0, contentHash: 'h', documentVersion: changed ? 'v2' : 'v', documentContentFingerprint: 'f', locator: { path: FILE, lineStart: 3 }, headingPath: [], text: SENTINEL, score: 1, scores: {}, knowledgePoints: [], entities: [], matchSources: [] } } : {}) }] }),
		retrievalSignature: () => changed ? 'sig2' : 'sig',
	});
	const run = createKnowledgeRun(host as never, ctx, 'fixture-vault-config');
	const record = await run.lookup({ query: QUESTION }, 'manual');
	assert.equal(record.status, 'ok');
	const message = { role: 'tool' as const, content: JSON.stringify(record), toolCallId: 'k', toolName: 'KnowledgeLookup' };
	const projection = run.project([message], 50_000);
	assert.equal(projection.hasEvidence, true);
	assert.match(projection.messages[0]!.content, new RegExp(SENTINEL, 'u'));
	assert.equal(projection.valid(), true);
	changed = true;
	assert.equal(projection.valid(), false);
	verified = false;
	const after = run.project([message], 50_000);
	assert.equal(after.hasEvidence, false);
	assert.doesNotMatch(after.messages[0]!.content, new RegExp(SENTINEL, 'u'));
});

void test('队列与编辑保留并同步知识库命令标记，验证不匹配的请求会被拒绝', async t => {
	const { stream } = recorder(() => 'https://api.openai.com', () => emptyModelResponse('x'));
	const env = await fixture(t, stream, { files: { [FILE]: FILE_TEXT }, enable: false });
	const id = await env.sessions.createConversation();
	const request = {
		conversationId: id, instruction: QUESTION, refs: [], knowledgeLookup: { query: QUESTION, mode: 'deep' as const },
	};
	await env.store.enqueue(id, { id: 'queued-1', request });
	const queued = (await env.store.getQueued(id)).find((row) => row.id === 'queued-1');
	assert.deepEqual(queued?.request.knowledgeLookup, { query: QUESTION, mode: 'deep' });
	await env.store.editQueued(id, 'queued-1', '新的问题');
	const reopened = createConversationStore(join(env.root, 'conversations'), undefined, join(env.root, 'conversations'), undefined, true);
	const edited = (await reopened.getQueued(id)).find((row) => row.id === 'queued-1');
	assert.equal(edited?.request.instruction, '新的问题');
	assert.equal(edited?.request.knowledgeLookup?.query, '新的问题');
	assert.equal(edited?.request.knowledgeLookup?.mode, 'deep');
	await assert.rejects(() => reopened.enqueue(id, {
		id: 'queued-2',
		request: { conversationId: id, instruction: '另一个问题', refs: [], knowledgeLookup: { query: QUESTION } },
	}), /record|记录|format|格式|无效/iu);
});

void test('恢复已中断的显式知识库任务不会重复执行检索', async t => {
	let env: Awaited<ReturnType<typeof fixture>> | undefined;
	let taskId = '';
	let paused = false;
	const { requests, stream } = recorder(() => 'https://api.openai.com', (request, index) => {
		if (index === 0 && !paused) {
			paused = true;
			env?.sessions.pause(taskId);
			return emptyModelResponse('被打断。');
		}
		return emptyModelResponse('继续完成。');
	});
	env = await fixture(t, stream, { files: { [FILE]: FILE_TEXT }, retrieval: { allowModelSearch: true } });
	const searchSpy = t.mock.method(env.host, 'search');
	const conversationId = await env.sessions.createConversation();
	const run = env.sessions.submit({ conversationId, instruction: QUESTION, refs: [], knowledgeLookup: { query: QUESTION } },
		asking, undefined, { executionMode: 'ask' });
	taskId = run.taskId;
	const interrupted = await run.result;
	assert.equal(interrupted.status, 'interrupted', interrupted.error);
	assert.equal(searchSpy.mock.callCount(), 1);
	const resumed = await env.sessions.resume(conversationId, taskId, { ...asking, confirmResume: async () => true }, { executionMode: 'ask' }).result;
	assert.equal(resumed.status, 'done', resumed.error);
	assert.equal(searchSpy.mock.callCount(), 1, '恢复后不得重复执行命令检索');
	const callsWithPrefix = resumed.messages.filter((message) => message.role === 'assistant'
		&& message.toolCalls?.some((call) => call.id.startsWith('knowledge-command:')));
	assert.equal(callsWithPrefix.length, 1);
	assert.ok(requests.length >= 2);
});

void test('工具消息卡片展示统计、实时核验原文并可打开来源，旧结果失效后只显示提示', async t => {
	const { stream } = recorder(() => 'https://api.openai.com', () => emptyModelResponse('无。'));
	const env = await fixture(t, stream, { files: { [FILE]: FILE_TEXT } });
	const searchSpy = t.mock.method(env.host, 'search');
	const record = await env.host.search({ query: QUESTION, mode: 'fast', limit: 5 });
	assert.equal(record.status, 'ok');
	assert.ok(record.receipt);
	const verified = env.host.readReceipt(record.receipt, { access: { canRead: (path) => path === FILE } });
	assert.equal(verified.status, 'ok');
	assert.ok(verified.items[0]?.hit?.text.includes(SENTINEL));
	assert.ok(record.receipt && !JSON.stringify(record.receipt).includes(SENTINEL));
	assert.equal(searchSpy.mock.callCount(), 1);
	// 修改原文后旧回执不再提供原文
	await writeFile(join(env.cwd, FILE), '# 资料\n\n已更新的知识内容。');
	env.host.requireService().handleFileEvent({ type: 'modify', path: FILE });
	const stale = env.host.readReceipt(record.receipt, { access: { canRead: (path) => path === FILE } });
	await env.host.requireService().flush();
	assert.equal(stale.items[0]?.state, 'changed');
	assert.equal(stale.items[0]?.hit, undefined);
});

void test('知识库运行时排除侧聊、子代理、自动化、审查、目标与计划等不具备授权的场景', async () => {
	const settings = normalizeKnowledgeRetrievalSettings({ allowModelSearch: true, defaultMode: 'fast', resultLimit: 5 });
	const host = {
		getRetrievalSettings: () => settings,
		snapshot: () => ({ availability: 'ready' as const, status: {
			ready: true, enabled: true, paused: false, authorization: 'valid', pending: 0, active: 0,
			progress: { processed: 1, skipped: 0, failed: 0, active: 0, pending: 0, total: 1 },
			stats: { documents: 1, chunks: 1 }, scope: { scope: { kind: 'vault' } },
		} }),
		getStatus: () => ({
			ready: true, enabled: true, paused: false, authorization: 'valid', pending: 0, active: 0,
			progress: { processed: 1, skipped: 0, failed: 0, active: 0, pending: 0, total: 1 },
			stats: { documents: 1, chunks: 1 }, scope: { scope: { kind: 'vault' } },
		}),
		config: () => ({ enabled: true, scope: { kind: 'vault' } }),
		search: async () => { throw new Error('不应检索'); },
		listFiles: () => [],
		readReceipt: () => ({ status: 'failed', items: [], durationMs: 0 }),
		retrievalSignature: () => 'sig',
	} as never;
	const baseTask = () => createTask({ conversationId: 'c', instruction: QUESTION, refs: [] });
	const baseCtx = (): RunContext => ({
		task: baseTask(), cwd: '/vault', vaultRoot: '/vault', signal: new AbortController().signal,
		permissions: { canRead: () => true, canWrite: () => false, canCallTool: () => true, canSendOutbound: () => true },
	} as unknown as RunContext);
	const variants: ((ctx: RunContext) => void)[] = [
		(ctx) => { ctx.sideChat = true; },
		(ctx) => { ctx.subagentId = 'child'; },
		(ctx) => { ctx.delegatedRun = true; },
		(ctx) => { ctx.isolatedAgent = true; },
		(ctx) => { ctx.hookToolBudget = 2; },
		(ctx) => { ctx.task.request.automation = true; },
		(ctx) => { ctx.task.request.goalRound = true; },
		(ctx) => { ctx.task.request.intent = 'review'; },
		(ctx) => { ctx.task.request.intent = 'plan'; },
		(ctx) => { ctx.task.request.subagentNotice = { id: 'n', agentId: 'a', kind: 'result' }; },
		(ctx) => { ctx.task.request.conversationSource = { conversationId: 'other', title: 'other' }; },
		(ctx) => { ctx.task.request.target = { kind: 'agent', id: 'reviewer', label: 'reviewer' }; },
		(ctx) => { ctx.goalCommand = { id: 'goal', name: 'Bash', input: { command: 'echo' } }; },
	];
	for (const mutate of variants) {
		const ctx = baseCtx();
		mutate(ctx);
		const run = createKnowledgeRun(host, ctx, 'fixture-config');
		assert.equal(run.modelAvailable(), false);
		const record = await run.lookup({ query: QUESTION }, 'manual');
		assert.equal(record.status, 'failed');
		assert.equal(record.reason, 'not-authorized');
	}
	const main = createKnowledgeRun(host, baseCtx(), 'fixture-config');
	assert.equal(main.modelAvailable(), true);
});

void test('普通对话无附件可检索 Markdown 与 TXT，行限制排除单个文件且通用 Read 仍拒读', async t => {
	const TXT = 'docs/说明.txt';
	const TXT_SENTINEL = '验收暗号紫杉-732';
	const TXT_TEXT = QUESTION + '：' + TXT_SENTINEL + '。';
	let phase: 'knowledge' | 'read' = 'knowledge';
	const { requests, transmitted, stream } = recorder(() => 'https://api.openai.com', (request) => {
		if (phase === 'read') {
			if (!request.messages.some((message) => message.toolCallId === 'read')) {
				return calls([{ id: 'read', name: 'Read', input: { file_path: FILE } }]);
			}
			const read = request.messages.find((message) => message.toolCallId === 'read');
			assert.equal(read?.isError, true, read?.content);
			assert.doesNotMatch(read?.content ?? '', new RegExp(SENTINEL, 'u'));
			return emptyModelResponse('无法直接读取。');
		}
		return emptyModelResponse('已看。');
	});
	const env = await fixture(t, stream, {
		files: { [FILE]: FILE_TEXT, [TXT]: TXT_TEXT },
		retrieval: { allowModelSearch: false },
	});
	const searchSpy = t.mock.method(env.host, 'search');
	const id = await env.sessions.createConversation();
	const state = await env.sessions.submit({
		conversationId: id, conversationKind: 'dialog', instruction: QUESTION, refs: [],
		knowledgeLookup: { query: QUESTION },
	}, asking, undefined, { executionMode: 'ask' }).result;
	assert.equal(state.status, 'done', state.error);
	const record = recordOf(state.messages.find((message) => message.role === 'tool' && message.toolName === 'KnowledgeLookup'));
	assert.equal(record.status, 'ok');
	assert.ok(record.hitCount >= 2 && record.fileCount >= 2, JSON.stringify(record));
	const delivered = requests.at(-1)!.messages.find((message) => message.role === 'tool')?.content ?? '';
	assert.match(delivered, new RegExp(SENTINEL, 'u'));
	assert.match(delivered, new RegExp(TXT_SENTINEL, 'u'));
	assert.match(delivered, /docs\/知识\.md/u);
	assert.match(delivered, /docs\/说明\.txt/u);

	// 行区间只排除对应文件，其他已授权文档仍可检索。
	const limitedId = await env.sessions.createConversation();
	const limited = await env.sessions.submit({
		conversationId: limitedId, conversationKind: 'dialog', instruction: QUESTION,
		refs: [{ path: FILE, lines: [1, 1] }], knowledgeLookup: { query: QUESTION },
	}, asking, undefined, { executionMode: 'ask' }).result;
	assert.equal(limited.status, 'done', limited.error);
	const limitedRecord = recordOf(limited.messages.find((message) => message.role === 'tool' && message.toolName === 'KnowledgeLookup'));
	assert.equal(limitedRecord.status, 'ok');
	assert.equal(limitedRecord.fileCount, 1);
	const limitedDelivered = requests.at(-1)!.messages.find((message) => message.role === 'tool')?.content ?? '';
	assert.match(limitedDelivered, new RegExp(TXT_SENTINEL, 'u'));
	assert.doesNotMatch(limitedDelivered, new RegExp(SENTINEL, 'u'));

	// 普通对话直接调用 Read 读取非附件笔记仍被拒绝。
	phase = 'read';
	const transmittedBeforeRead = transmitted.length;
	const readId = await env.sessions.createConversation();
	const readState = await env.sessions.submit({
		conversationId: readId, conversationKind: 'dialog', instruction: '读取这份资料。', refs: [],
	}, asking, undefined, { executionMode: 'ask' }).result;
	assert.equal(readState.status, 'done', readState.error);
	for (const request of transmitted.slice(transmittedBeforeRead)) {
		assert.doesNotMatch(JSON.stringify(request.messages), new RegExp(SENTINEL, 'u'), 'Read 不应带出文件正文');
	}
	assert.equal(searchSpy.mock.callCount(), 2);

	// 专用权限策略独立于 Read 权限，覆盖五类公开格式并排除受保护目录与行限制。
	const policy = await createPermissionPolicy(env.cwd, env.app.vault.configDir, [], () => true, undefined, false, undefined, undefined, true);
	assert.equal(policy.canRead(join(env.cwd, FILE)), false);
	for (const extension of ['md', 'markdown', 'txt', 'pdf', 'docx', 'xlsx']) {
		assert.equal(policy.canRetrieveKnowledge?.(join(env.cwd, 'docs/sample.' + extension)), true, extension);
	}
	assert.equal(policy.canRetrieveKnowledge?.(join(env.cwd, '.scribe-ai/private.md')), false);
	assert.equal(policy.canRetrieveKnowledge?.(join(env.cwd, 'fixture-vault-config/app.md')), false);
	assert.equal(policy.canRetrieveKnowledge?.(join(env.cwd, '../outside.md')), false);
	const linePolicy = await createPermissionPolicy(env.cwd, env.app.vault.configDir, [{ path: FILE, lines: [1, 1] }],
		() => true, undefined, false, undefined, undefined, true);
	assert.equal(linePolicy.canRetrieveKnowledge?.(join(env.cwd, FILE)), false);
	assert.equal(linePolicy.canRetrieveKnowledge?.(join(env.cwd, TXT)), true);
});

void test('显式命令只强制检索一次，并隐藏拒绝模型的同名或按需发现调用直到下一轮', async t => {
	let mode: 'first' | 'next' = 'first';
	let step = 0;
	let taskId = '';
	const respond = (request: ModelRequest): ModelResponse => {
		const current = step++;
		if (mode === 'first') {
			if (current === 0) {
				assert.ok(!request.tools.some((tool) => tool.name === 'KnowledgeLookup'), '显式命令轮不展示知识库工具');
				assert.match(request.messages.find((message) => message.toolName === 'KnowledgeLookup')?.content ?? '', new RegExp(SENTINEL, 'u'));
				return calls([{ id: 'repeat-1', name: 'KnowledgeLookup', input: { query: '紫杉知识' } }]);
			}
			if (current === 1) {
				const repeat = request.messages.find((message) => message.toolCallId === 'repeat-1');
				assert.equal(repeat?.isError, true);
				assert.match(repeat?.content ?? '', /authorized|unavailable/iu);
				assert.ok(!request.tools.some((tool) => tool.name === 'KnowledgeLookup'));
				return calls([{ id: 'find', name: 'search_tools', input: { query: 'KnowledgeLookup' } }]);
			}
			if (current === 2) {
				const found = request.messages.find((message) => message.toolCallId === 'find')?.content ?? '';
				assert.doesNotMatch(found, /KnowledgeLookup/u);
				return calls([{ id: `knowledge-command:${taskId}-forged`, name: 'KnowledgeLookup', input: { query: '紫杉知识' } }]);
			}
			if (current === 3) {
				const forged = request.messages.find((message) => message.toolCallId === `knowledge-command:${taskId}-forged`);
				assert.equal(forged?.isError, true);
				return emptyModelResponse('已根据检索结果回答。');
			}
			return emptyModelResponse('完成。');
		}
		if (current === 0) {
			assert.ok(request.tools.some((tool) => tool.name === 'KnowledgeLookup'), '新轮次恢复自主开关后重新展示');
			return calls([{ id: 'auto-next', name: 'KnowledgeLookup', input: { query: '紫杉知识' } }]);
		}
		const result = request.messages.find((message) => message.toolCallId === 'auto-next');
		assert.equal(result?.isError, false, result?.content);
		assert.match(result?.content ?? '', new RegExp(SENTINEL, 'u'));
		assert.equal(request.containsLocalEvidence, true);
		return emptyModelResponse('自主检索完成。');
	};
	const { requests, transmitted, stream } = recorder(() => 'https://api.openai.com', respond);
	const env = await fixture(t, stream, { files: { [FILE]: FILE_TEXT }, retrieval: { allowModelSearch: true } });
	const searchSpy = t.mock.method(env.host, 'search');
	const conversationId = await env.sessions.createConversation();
	const run = env.sessions.submit({ conversationId, instruction: QUESTION, refs: [], knowledgeLookup: { query: QUESTION } },
		asking, undefined, { executionMode: 'ask' });
	taskId = run.taskId;
	const state = await run.result;
	assert.equal(state.status, 'done', state.error);
	assert.equal(searchSpy.mock.callCount(), 1, '显式命令轮只检索一次');
	const forced = state.messages.filter((message) => message.role === 'assistant'
		&& message.toolCalls?.some((call) => call.id === 'knowledge-command:' + taskId));
	assert.equal(forced.length, 1);
	for (const request of transmitted) {
		assert.ok(!request.tools.some((tool) => tool.name === 'KnowledgeLookup'), '整个显式命令轮都隐藏知识库工具');
	}
	mode = 'next';
	step = 0;
	const next = await env.sessions.submit({ conversationId, instruction: '再查一下紫杉知识。', refs: [] },
		asking, undefined, { executionMode: 'ask' }).result;
	assert.equal(next.status, 'done', next.error);
	assert.equal(searchSpy.mock.callCount(), 2);
	assert.match(requests.at(-1)!.messages.find((message) => message.toolCallId === 'auto-next')?.content ?? '', new RegExp(SENTINEL, 'u'));
	assert.equal(requests.at(-1)!.containsLocalEvidence, true);
});

void test('普通对话历史整篇附件后无附件命令仍可检索，工具卡片与调用端核验一致', async t => {
	const { requests, transmitted, stream } = recorder(() => 'https://api.openai.com', () => emptyModelResponse('已看。'));
	const env = await fixture(t, stream, { files: { [FILE]: FILE_TEXT }, retrieval: { allowModelSearch: false } });
	const conversationId = await env.sessions.createConversation();
	const first = await env.sessions.submit({
		conversationId, conversationKind: 'dialog', instruction: '先看资料。', refs: [{ path: FILE }],
	}, asking, undefined, { executionMode: 'ask' }).result;
	assert.equal(first.status, 'done', first.error);
	const second = await env.sessions.submit({
		conversationId, conversationKind: 'dialog', instruction: QUESTION, refs: [],
		knowledgeLookup: { query: QUESTION },
	}, asking, undefined, { executionMode: 'ask' }).result;
	assert.equal(second.status, 'done', second.error);
	const secondTool = second.messages.find((message) => message.role === 'tool' && message.toolName === 'KnowledgeLookup');
	const record = recordOf(secondTool);
	assert.equal(record.status, 'ok');
	assert.ok(record.receipt);
	assert.match(transmitted.at(-1)!.messages.find((message) => message.role === 'tool')?.content ?? '', new RegExp(SENTINEL, 'u'));
	const saved = await env.store.load(conversationId);
	assert.equal(saved.runs.length, 2);
	const savedTool = saved.runs[1]!.state.messages.find((message) => message.role === 'tool' && message.toolName === 'KnowledgeLookup');
	const savedRecord = recordOf(savedTool);
	assert.equal(savedRecord.status, 'ok');
	const access = knowledgeUiAccess(env.app, { conversationKind: 'dialog', refs: [], workspace: undefined });
	assert.equal(access.canRead?.(FILE), true, '非附件命中在工具卡片侧也应获准');
	const card = env.host.readReceipt(savedRecord.receipt, { access });
	assert.equal(card.status, 'ok');
	assert.equal(card.items[0]?.state, 'verified');
	assert.match(card.items[0]?.hit?.text ?? '', new RegExp(SENTINEL, 'u'));
	const restricted = knowledgeUiAccess(env.app, {
		conversationKind: 'dialog', refs: [{ path: FILE, lines: [1, 1] }], workspace: undefined,
	});
	assert.equal(restricted.canRead?.(FILE), false);
	assert.equal(requests.at(-1)!.containsLocalEvidence, true);
});

void test('模型自主检索在排队等待期间关闭开关会丢弃结果且不再外发原文', async t => {
	let allow = true;
	const { requests, transmitted, stream } = recorder(() => 'https://api.openai.com', (request, index) => {
		if (index === 0) return calls([{ id: 'auto', name: 'KnowledgeLookup', input: { query: '紫杉知识' } }]);
		const tool = request.messages.find((message) => message.toolCallId === 'auto');
		assert.equal(tool?.isError, false, tool?.content);
		const record = recordOf(tool);
		assert.equal(record.status, 'failed');
		assert.equal(record.reason, 'not-authorized');
		assert.doesNotMatch(tool?.content ?? '', new RegExp(SENTINEL, 'u'));
		return emptyModelResponse('无法自动检索。');
	});
	const env = await fixture(t, stream, { files: { [FILE]: FILE_TEXT }, retrieval: { allowModelSearch: true } });
	const original = env.host.getRetrievalSettings.bind(env.host);
	env.host.getRetrievalSettings = () => ({ ...original(), allowModelSearch: allow });
	env.gateway.onEmbed = () => { allow = false; };
	const searchSpy = t.mock.method(env.host, 'search');
	const id = await env.sessions.createConversation();
	const state = await env.sessions.submit({ conversationId: id, instruction: '请查知识库里的紫杉知识。', refs: [] },
		asking, undefined, { executionMode: 'ask' }).result;
	assert.equal(state.status, 'done', state.error);
	assert.equal(searchSpy.mock.callCount(), 1);
	assert.ok(requests.length >= 2);
	for (const request of transmitted) {
		assert.doesNotMatch(JSON.stringify(request.messages), new RegExp(SENTINEL, 'u'));
	}
});

void test('模型自主回执在实际发送前关闭开关会重建请求撤下原文', async t => {
	let allow = true;
	let env: Awaited<ReturnType<typeof fixture>> | undefined;
	const { requests, transmitted, stream } = recorder(() => 'https://api.openai.com', (request, index) =>
		index === 0 ? calls([{ id: 'auto', name: 'KnowledgeLookup', input: { query: '紫杉知识' } }])
			: emptyModelResponse(request.messages.some((message) => message.toolCallId === 'auto') ? '已处理。' : '完成。'), {
		beforeTransmit: (_request, index) => { if (index === 1) allow = false; },
	});
	env = await fixture(t, stream, { files: { [FILE]: FILE_TEXT }, retrieval: { allowModelSearch: true } });
	const original = env.host.getRetrievalSettings.bind(env.host);
	env.host.getRetrievalSettings = () => ({ ...original(), allowModelSearch: allow });
	const searchSpy = t.mock.method(env.host, 'search');
	const id = await env.sessions.createConversation();
	const state = await env.sessions.submit({ conversationId: id, instruction: '请查知识库里的紫杉知识。', refs: [] },
		asking, undefined, { executionMode: 'ask' }).result;
	assert.equal(state.status, 'done', state.error);
	assert.equal(searchSpy.mock.callCount(), 1);
	assert.ok(requests.length >= 3, '发送前复核失败后应重建请求');
	assert.ok(transmitted.length >= 2);
	assert.ok(transmitted[0]!.tools.some((tool) => tool.name === 'KnowledgeLookup'));
	const last = transmitted.at(-1)!;
	assert.ok(!last.tools.some((tool) => tool.name === 'KnowledgeLookup'));
	assert.notEqual(last.containsLocalEvidence, true);
	for (const request of transmitted) {
		assert.doesNotMatch(JSON.stringify(request.messages), new RegExp(SENTINEL, 'u'));
	}
});

void test('已有保存的自主回执在暂停后关闭开关再恢复不再外发原文，手动命令照常', async t => {
	let env: Awaited<ReturnType<typeof fixture>> | undefined;
	let taskId = '';
	let paused = false;
	const { requests, transmitted, stream } = recorder(() => 'https://api.openai.com', (request, index) => {
		if (index === 0 && !paused) return calls([{ id: 'auto', name: 'KnowledgeLookup', input: { query: '紫杉知识' } }]);
		if (paused) return emptyModelResponse('恢复完成。');
		return emptyModelResponse('手动完成。');
	});
	env = await fixture(t, stream, { files: { [FILE]: FILE_TEXT }, retrieval: { allowModelSearch: true } });
	const searchSpy = t.mock.method(env.host, 'search');
	const conversationId = await env.sessions.createConversation();
	const observer: RunObserver = {
		...asking,
		onEvent: (event) => {
			if (event.type === 'tool-end' && event.call.name === 'KnowledgeLookup' && !paused) {
				paused = true;
				env.sessions.pause(taskId);
			}
		},
	};
	const run = env.sessions.submit({ conversationId, instruction: '请查知识库里的紫杉知识。', refs: [] },
		observer, undefined, { executionMode: 'ask' });
	taskId = run.taskId;
	const interrupted = await run.result;
	assert.equal(interrupted.status, 'interrupted', interrupted.error);
	assert.equal(searchSpy.mock.callCount(), 1);
	const savedBefore = await env.store.load(conversationId);
	const autoRecord = recordOf(savedBefore.runs[0]!.state.messages.find((message) => message.role === 'tool' && message.toolName === 'KnowledgeLookup'));
	assert.equal(autoRecord.origin, 'model');
	assert.equal(autoRecord.status, 'ok');
	assert.doesNotMatch(JSON.stringify(savedBefore.runs[0]!.state.messages), new RegExp(SENTINEL, 'u'));
	env.settings.knowledge = normalizeKnowledgeRetrievalSettings({ ...env.settings.knowledge, allowModelSearch: false });
	const transmittedBefore = transmitted.length;
	const requestsBefore = requests.length;
	const resumed = await env.sessions.resume(conversationId, taskId,
		{ ...asking, confirmResume: async () => true }, { executionMode: 'ask' }).result;
	assert.equal(resumed.status, 'done', resumed.error);
	assert.equal(searchSpy.mock.callCount(), 1, '恢复不得重新检索');
	assert.ok(requests.length > requestsBefore);
	for (const request of transmitted.slice(transmittedBefore)) {
		assert.doesNotMatch(JSON.stringify(request.messages), new RegExp(SENTINEL, 'u'));
		assert.notEqual(request.containsLocalEvidence, true);
	}
	const savedAfter = await env.store.load(conversationId);
	assert.doesNotMatch(JSON.stringify(savedAfter.runs[0]!.state.messages), new RegExp(SENTINEL, 'u'));
	const manual = await env.sessions.submit({
		conversationId, instruction: QUESTION, refs: [], knowledgeLookup: { query: QUESTION },
	}, asking, undefined, { executionMode: 'ask' }).result;
	assert.equal(manual.status, 'done', manual.error);
	assert.equal(searchSpy.mock.callCount(), 2, '手动命令不受自主开关影响');
	assert.match(JSON.stringify(requests.at(-1)!.messages), new RegExp(SENTINEL, 'u'));
});

void test('绝对路径、./、规范别名与真实路径引用都安全归一，md/TXT 的显式行限制覆盖对话/Agent 显式与自主调用及卡片', async t => {
	const TXT = 'docs/说明.txt';
	const TXT_SENTINEL = '验收暗号紫杉-732';
	const TXT_TEXT = QUESTION + '：' + TXT_SENTINEL + '。\n\n结尾无关内容。';
	let phase: 'explicit' | 'auto' = 'explicit';
	const { transmitted, stream } = recorder(() => 'https://api.openai.com', (request) => {
		if (phase === 'auto' && !request.messages.some((message) => message.toolCallId === 'k')) {
			return calls([{ id: 'k', name: 'KnowledgeLookup', input: { query: QUESTION } }]);
		}
		return emptyModelResponse('已完成。');
	});
	const env = await fixture(t, stream, {
		files: { [FILE]: FILE_TEXT, [TXT]: TXT_TEXT },
		retrieval: { allowModelSearch: true },
	});
	await symlink(join(env.cwd, FILE), join(env.cwd, 'docs/别名.md'));
	await symlink(join(env.cwd, TXT), join(env.cwd, 'docs/别名.txt'));
	const outside = join(env.root, 'outside.md');
	await writeFile(outside, '# 外部\n\n' + SENTINEL);
	await symlink(outside, join(env.cwd, 'docs/外链.md'));
	const cases = [
		{ rel: FILE, other: TXT, sentinel: SENTINEL, otherSentinel: TXT_SENTINEL, link: 'docs/别名.md' },
		{ rel: TXT, other: FILE, sentinel: TXT_SENTINEL, otherSentinel: SENTINEL, link: 'docs/别名.txt' },
	] as const;

	// 卡片与知识库专用权限对全部别名一致（含 POSIX 下的反斜杠写法）：受行限制文件拒绝，另一格式仍可读取。
	for (const item of cases) {
		const aliases = [
			join(env.cwd, item.rel), './' + item.rel, item.rel.replace('/', '//'), item.rel.replace('/', '/./'),
			item.rel.replace('/', '/子目录/../'), item.rel.replace(/\//g, '\\'), item.link,
		];
		for (const alias of aliases) {
			const refs = [{ kind: 'file' as const, path: alias, lines: [1, 1] as [number, number] }];
			const ui = knowledgeUiAccess(env.app, { conversationKind: 'dialog', refs });
			assert.equal(ui.canRead?.(item.rel), false, 'card ' + alias);
			assert.equal(ui.canRead?.(item.other), true, 'card other ' + alias);
			const policy = await createPermissionPolicy(env.cwd, env.app.vault.configDir, refs,
				() => true, undefined, false, undefined, undefined, true);
			assert.equal(policy.canRetrieveKnowledge?.(join(env.cwd, item.rel)), false, 'policy ' + alias);
			assert.equal(policy.canRetrieveKnowledge?.(join(env.cwd, item.other)), true, 'policy other ' + alias);
		}
	}
	// 库根本身是符号链接时，真实路径引用/候选也能统一映射回规范相对路径。
	const aliasRoot = join(env.root, 'vault-link');
	await symlink(env.cwd, aliasRoot);
	const realFile = await realpath(join(env.cwd, FILE));
	const realOther = await realpath(join(env.cwd, TXT));
	const linkedRefs = { root: aliasRoot, referenceRoot: aliasRoot, currentRefs: [{ path: realFile, lines: [1, 1] as [number, number] }] };
	assert.equal(knowledgeDocumentAllowed(linkedRefs, realOther), true);
	assert.equal(knowledgeDocumentAllowed(linkedRefs, FILE), false);
	assert.equal(knowledgeDocumentAllowed(linkedRefs, realFile), false);
	const linkedRefsArray = [{ kind: 'file' as const, path: realFile, lines: [1, 1] as [number, number] }];
	const linkedPolicy = await createPermissionPolicy(aliasRoot, env.app.vault.configDir, linkedRefsArray,
		() => true, undefined, false, undefined, undefined, true);
	assert.equal(linkedPolicy.canRetrieveKnowledge?.(realFile), false);
	assert.equal(linkedPolicy.canRetrieveKnowledge?.(realOther), true);
	const linkedUi = knowledgeUiAccess({
		vault: { adapter: { getBasePath: () => aliasRoot }, configDir: env.app.vault.configDir },
	} as unknown as App, { conversationKind: 'dialog', refs: linkedRefsArray });
	assert.equal(linkedUi.canRead?.(FILE), false);
	assert.equal(linkedUi.canRead?.(TXT), true);
	// 不在库内或指向库外的路径不授予任何读取权限。
	const baseAccess = knowledgeUiAccess(env.app, { conversationKind: undefined, refs: [] });
	assert.equal(baseAccess.canRead?.('../outside.md'), false);
	assert.equal(baseAccess.canRead?.(outside), false);
	assert.equal(baseAccess.canRead?.('docs/外链.md'), false);
	assert.equal(knowledgeUiAccess(env.app, {
		conversationKind: undefined, refs: [{ path: 'docs/外链.md', lines: [1, 1] }],
	}).canRead?.(FILE), true);

	// 运行时的显式命令与模型自主调用：普通对话与 Agent 都遵守同一行限制。
	for (const item of cases) {
		for (const channel of ['dialog-explicit', 'agent-explicit', 'dialog-auto', 'agent-auto'] as const) {
			const auto = channel.endsWith('auto');
			phase = auto ? 'auto' : 'explicit';
			for (const alias of [join(env.cwd, item.rel), './' + item.rel, item.rel.replace(/\//g, '\\'), item.link]) {
				const before = transmitted.length;
				const conversationId = await env.sessions.createConversation();
				const request = {
					conversationId,
					...(channel.startsWith('dialog') ? { conversationKind: 'dialog' as const } : {}),
					instruction: auto ? '请查知识库里的紫杉知识。' : QUESTION,
					refs: [{ kind: 'file' as const, path: alias, lines: [1, 1] as [number, number] }],
					...(auto ? {} : { knowledgeLookup: { query: QUESTION } }),
				};
				const state = await env.sessions.submit(request, asking, undefined, { executionMode: 'ask' }).result;
				assert.equal(state.status, 'done', channel + ' ' + alias + ': ' + state.error);
				const sent = transmitted.slice(before);
				assert.ok(sent.length >= 1, channel + ' ' + alias);
				const body = JSON.stringify(sent.map((request) => request.messages));
				assert.doesNotMatch(body, new RegExp(item.sentinel, 'u'), channel + ' ' + alias);
				assert.match(body, new RegExp(item.otherSentinel, 'u'), channel + ' ' + alias);
				const record = recordOf(state.messages.find((message) => message.role === 'tool' && message.toolName === 'KnowledgeLookup'));
				assert.equal(record.status, 'ok', channel + ' ' + alias);
				assert.equal(record.fileCount, 1, channel + ' ' + alias);
			}
		}
	}

	// 目录引用不能覆盖或扩大本轮显式行限制。
	phase = 'explicit';
	const folderCid = await env.sessions.createConversation();
	const folderState = await env.sessions.submit({
		conversationId: folderCid, instruction: QUESTION,
		refs: [{ kind: 'file', path: join(env.cwd, FILE), lines: [1, 1] }, { kind: 'folder', path: 'docs' }],
		knowledgeLookup: { query: QUESTION },
	}, asking, undefined, { executionMode: 'ask' }).result;
	assert.equal(folderState.status, 'done', folderState.error);
	const folderRecord = recordOf(folderState.messages.find((message) => message.role === 'tool' && message.toolName === 'KnowledgeLookup'));
	assert.equal(folderRecord.fileCount, 1);
	const folderBody = JSON.stringify(transmitted.at(-1)!.messages);
	assert.doesNotMatch(folderBody, new RegExp(SENTINEL, 'u'));
	assert.match(folderBody, new RegExp(TXT_SENTINEL, 'u'));
	assert.equal(knowledgeUiAccess(env.app, {
		conversationKind: undefined, refs: [{ path: FILE, lines: [1, 1] }, { kind: 'folder', path: 'docs' }],
	}).canRead?.(FILE), false);

	// 普通对话历史轮次的显式行限制继续生效，另一格式文档仍可检索。
	for (const item of cases) {
		const conversationId = await env.sessions.createConversation();
		const first = await env.sessions.submit({
			conversationId, conversationKind: 'dialog', instruction: '刚才的材料',
			refs: [{ kind: 'file', path: item.link, lines: [1, 1] }],
		}, asking, undefined, { executionMode: 'ask' }).result;
		assert.equal(first.status, 'done', first.error);
		phase = 'explicit';
		const before = transmitted.length;
		const second = await env.sessions.submit({
			conversationId, conversationKind: 'dialog', instruction: QUESTION, refs: [],
			knowledgeLookup: { query: QUESTION },
		}, asking, undefined, { executionMode: 'ask' }).result;
		assert.equal(second.status, 'done', second.error);
		const body = JSON.stringify(transmitted.slice(before).map((request) => request.messages));
		assert.doesNotMatch(body, new RegExp(item.sentinel, 'u'), 'history ' + item.rel);
		assert.match(body, new RegExp(item.otherSentinel, 'u'), 'history ' + item.rel);
		const record = recordOf(second.messages.find((message) => message.role === 'tool' && message.toolName === 'KnowledgeLookup'));
		assert.equal(record.fileCount, 1);
	}
});

void test('发送前等长改写并恢复 mtime 且没有文件事件时，回执与原文立即失效且不泄漏新原文', async t => {
	let env: Awaited<ReturnType<typeof fixture>> | undefined;
	let changed = false;
	const { requests, transmitted, stream } = recorder(() => 'https://api.openai.com', () => emptyModelResponse('已处理。'), {
		beforeTransmit: async (request) => {
			if (changed || !env || !JSON.stringify(request.messages).includes(SENTINEL)) return;
			changed = true;
			const absolute = join(env.cwd, FILE);
			const before = await stat(absolute);
			await writeFile(absolute, FILE_TEXT.replace('731', '741'));
			await utimes(absolute, before.atimeMs / 1000, before.mtimeMs / 1000);
			const after = await stat(absolute);
			assert.ok(Math.abs(after.mtimeMs - before.mtimeMs) <= 0.01, 'mtime 已恢复');
		},
	});
	env = await fixture(t, stream, { files: { [FILE]: FILE_TEXT }, retrieval: { allowModelSearch: false } });
	const conversationId = await env.sessions.createConversation();
	const state = await env.sessions.submit({
		conversationId, instruction: QUESTION, refs: [], knowledgeLookup: { query: QUESTION },
	}, asking, undefined, { executionMode: 'ask' }).result;
	assert.equal(state.status, 'done', state.error);
	assert.ok(changed);
	assert.ok(requests.length >= 2, '发送前复核失效后应重建请求');
	assert.ok(transmitted.length >= 1);
	for (const request of transmitted) {
		const body = JSON.stringify(request.messages);
		assert.doesNotMatch(body, new RegExp(SENTINEL, 'u'));
		assert.doesNotMatch(body, /验收暗号紫杉-741/u);
		assert.notEqual(request.containsLocalEvidence, true);
	}
	assert.doesNotMatch(JSON.stringify(state.messages), new RegExp(SENTINEL, 'u'));
	const saved = await env.store.load(conversationId);
	assert.doesNotMatch(JSON.stringify(saved.runs[0]!.state.messages), new RegExp(SENTINEL, 'u'));
	const record = recordOf(state.messages.find((message) => message.role === 'tool' && message.toolName === 'KnowledgeLookup'));
	const reread = env.host.readReceipt(record.receipt);
	assert.notEqual(reread.items[0]?.state, 'verified');
});

void test('知识库历史回执按实际交付凭据绑定接收方：换模型后省略原文，同接收方仍可复核回放', async t => {
	const { requests, stream } = recorder(() => 'https://api.openai.com', () => emptyModelResponse('ok'));
	const env = await fixture(t, stream, { files: { [FILE]: FILE_TEXT }, retrieval: { allowModelSearch: false } });
	const conversationId = await env.sessions.createConversation();
	const first = await env.sessions.submit({
		conversationId, instruction: QUESTION, refs: [], knowledgeLookup: { query: QUESTION },
	}, asking, undefined, { executionMode: 'ask' }).result;
	assert.equal(first.status, 'done', first.error);
	assert.ok(JSON.stringify(requests[0]!.messages).includes(SENTINEL));
	assert.equal(requests[0]!.containsLocalEvidence, true);
	const saved = await env.store.load(conversationId);
	const knowledge = saved.runs[0]!.deliveries?.find((delivery) => delivery.kind === 'knowledge');
	assert.ok(knowledge && knowledge.kind === 'knowledge' && knowledge.items.length === 1, '首次实际交付应记录知识库凭据');
	assert.equal(knowledge.items[0]!.messageIndex, 2);
	assert.match(knowledge.items[0]!.receiptHash, /[a-f0-9]{64}/u);

	// 同接收方、同工作区、版本与权限未变：原范围安全回放。
	const same = await env.sessions.submit({ conversationId, instruction: '继续说明。', refs: [] },
		asking, undefined, { executionMode: 'ask' }).result;
	assert.equal(same.status, 'done', same.error);
	assert.match(JSON.stringify(requests[1]!.messages), new RegExp(SENTINEL, 'u'));
	assert.equal(requests[1]!.containsLocalEvidence, true);

	// 换模型接收方：旧交付凭据不匹配，历史知识库原文必须省略且不带本地证据标记。
	env.settings.providerModels.openai = [model, 'gpt-4.1'];
	const next = await env.sessions.submit({ conversationId, instruction: '继续说明。', refs: [] },
		asking, undefined, { executionMode: 'ask', model: { providerId: 'openai', model: 'gpt-4.1' } }).result;
	assert.equal(next.status, 'done', next.error);
	assert.equal(requests[2]!.model, 'gpt-4.1');
	assert.ok(!JSON.stringify(requests[2]!.messages).includes(SENTINEL));
	assert.notEqual(requests[2]!.containsLocalEvidence, true);
});

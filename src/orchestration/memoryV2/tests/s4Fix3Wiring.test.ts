import '../../../ui/tests/domWindow';
import assert from 'node:assert/strict';
import { readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { App } from 'obsidian';
import type {
	CredentialStore, ModelRequest, ModelResponse, ModelStream, RunObserver, RuntimeLayer, ScribeSettings, ToolApproval, ToolDefinition, ToolRegistry, Transport,
} from '../../../types';
import { createContextBuilder } from '../../context/contextBuilder';
import { createSessionController } from '../../sessionController';
import { normalizeSettings } from '../../settings/defaults';
import { createConversationStore } from '../../storage/conversationStore';
import { createToolRegistry } from '../../../tools';
import { createToolExecutor } from '../../../tools/executor';
import { createMemoryTools } from '../../../tools/memoryTools';
import { readTools } from '../../../tools/readTools';
import { deferredTools } from '../../../tools/deferredTools';
import { conversationTools } from '../../../tools/conversationTools';
import { chatTaskTools } from '../../../tools/chatTaskTools';
import { emptyModelResponse, fakeStream, fixture } from '../../../runtime/tests/agentFixture';
import { createAgentLoop } from '../../../runtime/agentLoop';
import { bindAgent } from '../../../runtime/createAgent';
import { createModelCoordinator } from '../../../runtime/modelCoordinator';
import { createRunState } from '../../../runtime/runState';
import { createToolCoordinator } from '../../../runtime/toolCoordinator';
import { conversationStore, makeService, seedConversation } from './fixtures';
import { createMemoryV2Service, type MemoryV2Service } from '../service';
import type { MemoryV2Context } from '../types';
import { mockModalHost } from '../../../interaction/tests/modalHost';
import { createProvider, type Api, type Model, type Provider } from '@earendil-works/pi-ai';
import * as anthropicMessages from '@earendil-works/pi-ai/api/anthropic-messages';
import { createModelService } from '../../../communication/providers';

const ADDRESS = 'https://model.test/v1/chat';
const MAIN_RECIPIENT = { providerId: 'provider-fixture', model: 'model-fixture', protocol: 'openai-completions', baseUrl: 'https://model.example/v1', fingerprint: 'fp-fixture' };
const DEEP_RECIPIENT = { providerId: 'deep-fixture', model: 'deep-model', protocol: 'anthropic-messages', baseUrl: 'https://deep.example/v1', fingerprint: 'fp-deep-fixture' };

type Step = string | ModelResponse | ((request: ModelRequest, index: number) => ModelResponse | Promise<ModelResponse>);

function openHost(t: TestContext, app: App, cwd: string, memory: MemoryV2Service, store: ReturnType<typeof createConversationStore>, steps: Step[], options: {
	registry?: ToolRegistry;
	modules?: Parameters<typeof createToolRegistry>[0];
	settings?: (settings: ScribeSettings) => void;
	onApprove?: (approval: ToolApproval) => boolean | Promise<boolean>;
	settingsObject?: ScribeSettings;
} = {}) {
	const settings = options.settingsObject ?? normalizeSettings(null);
	if (!options.settingsObject) {
		settings.providerId = 'test-provider'; settings.model = 'test-model';
		settings.memoryV2 = { runtime: 'v2' }; settings.memory = { enabled: false };
		options.settings?.(settings);
	}
	const registry = options.registry ?? createToolRegistry(options.modules ?? [readTools, createMemoryTools(() => 'v2')]);
	const requests: ModelRequest[] = [];
	const queue = [...steps];
	const stream = (request: ModelRequest): ModelStream => {
		const response = Promise.resolve().then(async () => {
			await request.beforeSend?.(ADDRESS);
			await request.onTransmission?.(ADDRESS);
			await request.onDispatch?.(ADDRESS, 0);
			requests.push(request);
			const step = queue.shift();
			if (step === undefined) throw new Error('意外的模型请求');
			return typeof step === 'string' ? emptyModelResponse(step)
				: typeof step === 'function' ? await step(request, requests.length - 1) : step;
		});
		return { async *[Symbol.asyncIterator]() { yield* fakeStream(await response, request.signal); }, result: () => response, cancel() {} };
	};
	const coordinator = createModelCoordinator({
		stream, tracksDispatch: true as const,
		contextLimits: () => ({ contextWindow: 128_000, maxTokens: 8_192 }),
	}, createContextBuilder(registry, app));
	const tools = createToolCoordinator(app, createToolExecutor(registry));
	const runtime: RuntimeLayer = { newState: createRunState, tools, models: coordinator, createAgent: bindAgent(createAgentLoop(coordinator, tools)) };
	const models = {
		...coordinator,
		modelConnection: (providerId: string, model: string) => ({ api: 'openai-completions', baseUrl: 'https://model.test/v1', providerId, model, source: 'configured' as const }),
	} as never;
	const sessions = createSessionController(app, settings, runtime, store, undefined, models, undefined, undefined,
		undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, memory);
	t.after(() => { sessions.dispose(); });
	const observer: RunObserver = {
		approve: async (approval) => { return options.onApprove ? await options.onApprove(approval) : true; },
	};
	return { settings, requests, sessions, registry, observer };
}

async function vaultFixture(t: TestContext, suffix: string) {
	const f = await fixture(t);
	await writeFile(join(f.cwd, 'note.md'), '# 笔记\n第一行\n');
	const store = createConversationStore(join(f.cwd, 'transcripts-' + suffix));
	const service = makeService(t, f.cwd, { ownerContext: '', deviceBinding: '', conversations: store });
	await service.updateLibrarySettings({ actor: '' }, { masterEnabled: true, residentEnabled: false, recallEnabled: false });
	return { app: f.app, cwd: f.cwd, store, service };
}

async function scanFiles(dir: string, needle: string): Promise<string[]> {
	const hits: string[] = [];
	async function walk(current: string) {
		let entries;
		try { entries = await readdir(current, { withFileTypes: true }); } catch { return; }
		for (const entry of entries) {
			const path = join(current, entry.name);
			if (entry.isDirectory()) { await walk(path); continue; }
			try { const text = await readFile(path, 'utf8'); if (text.includes(needle)) hits.push(path.slice(dir.length)); } catch { /* skip */ }
		}
	}
	await walk(dir);
	return hits;
}

function extraTool(name: string, executed: string[]): ToolDefinition {
	return {
		name, description: `${name} read only fixture`,
		inputSchema: { type: 'object', properties: {}, additionalProperties: false } as const,
		isReadOnly: true, effects: [],
		prepare: () => ({ independent: true as const, run: () => { executed.push(name); return 'ok'; } }),
	};
}

void test('S4-FIX3-3a：中性输入下未声明的共享待办工具不得执行，合法发现后仍可创建', async t => {
	const vault = await vaultFixture(t, 'fix3-task-create');
	const host = openHost(t, vault.app, vault.cwd, vault.service, vault.store, [
		(request: ModelRequest) => {
			assert.equal(request.tools.some(tool => tool.name === 'TaskCreate'), false, '首请求不得声明 TaskCreate');
			return emptyModelResponse('', [{ id: 'create-undeclared', name: 'TaskCreate', input: { subject: '虚构待办-FIX3-未声明', description: '不应创建' } }]);
		},
		(request: ModelRequest) => {
			const result = request.messages.find(message => message.toolCallId === 'create-undeclared');
			assert.ok(result);
			assert.equal(result.isError, true, '未声明 TaskCreate 必须被拒绝');
			assert.match(result.content, /not (?:offered|authorized)|unavailable/iu);
			return emptyModelResponse('完成。');
		},
	], {
		modules: [
			readTools,
			chatTaskTools,
			createMemoryTools(() => 'v2'),
			deferredTools(() => host.registry.all()),
		],
	});
	const id = await host.sessions.createConversation();
	const result = await host.sessions.submit({ conversationId: id, instruction: '整理一下', refs: [] }, host.observer, undefined, { executionMode: 'full-access' }).result;
	assert.equal(result.status, 'done', result.error);
	const batches = await vault.store.chatTasks.list(id);
	const tasks = batches.flatMap(batch => batch.tasks);
	assert.equal(tasks.some(task => task.subject.includes('虚构待办-FIX3-未声明')), false, '未声明调用不得实际创建待办');

	// 中性输入先通过合法搜索发现 TaskCreate 后，再声明并执行。
	const discover = openHost(t, vault.app, vault.cwd, vault.service, vault.store, [
		() => emptyModelResponse('', [{ id: 'find-task', name: 'search_tools', input: { query: 'TaskCreate' } }]),
		(request: ModelRequest) => {
			const page = request.messages.find(message => message.toolCallId === 'find-task');
			assert.ok(page && !page.isError, page?.content);
			assert.ok(request.tools.some(tool => tool.name === 'TaskCreate'), '合法发现后必须声明 TaskCreate');
			return emptyModelResponse('', [{ id: 'create-discovered', name: 'TaskCreate', input: { subject: '虚构待办-FIX3-已发现', description: '允许创建' } }]);
		},
		(request: ModelRequest) => {
			const result = request.messages.find(message => message.toolCallId === 'create-discovered');
			assert.ok(result && !result.isError, result?.content);
			return emptyModelResponse('已登记。');
		},
	], {
		modules: [
			readTools,
			chatTaskTools,
			createMemoryTools(() => 'v2'),
			deferredTools(() => discover.registry.all()),
		],
	});
	const discoverId = await discover.sessions.createConversation();
	const discoverResult = await discover.sessions.submit({ conversationId: discoverId, instruction: '整理一下', refs: [] }, discover.observer, undefined, { executionMode: 'full-access' }).result;
	assert.equal(discoverResult.status, 'done', discoverResult.error);
	const discoveredTasks = (await vault.store.chatTasks.list(discoverId)).flatMap(batch => batch.tasks);
	assert.equal(discoveredTasks.some(task => task.subject.includes('虚构待办-FIX3-已发现')), true, '合法发现后应可创建待办');
});

void test('S4-FIX3-3b：35 个工具只搜索 Extra1 后，未声明的 ListConversations 不得经 call_tool 执行', async t => {
	const vault = await vaultFixture(t, 'fix3-channel-target');
	const executed: string[] = [];
	const extraTools = Array.from({ length: 35 }, (_, index) => extraTool(`Extra${index}`, executed));
	let registry!: ToolRegistry;
	registry = createToolRegistry([
		readTools,
		conversationTools,
		() => extraTools,
		createMemoryTools(() => 'v2'),
		deferredTools(() => registry.all()),
	]);
	const host = openHost(t, vault.app, vault.cwd, vault.service, vault.store, [
		() => emptyModelResponse('', [{ id: 'search-extra1', name: 'search_tools', input: { query: 'Extra1' } }]),
		(request: ModelRequest) => {
			const page = request.messages.find(message => message.toolCallId === 'search-extra1');
			assert.ok(page && !page.isError, page?.content);
			const parsed = JSON.parse(page.content) as { tools: { name: string }[] };
			assert.deepEqual(parsed.tools.map(tool => tool.name), ['Extra1'], '搜索回执只能包含 Extra1');
			assert.equal(request.tools.some(tool => tool.name === 'ListConversations'), false, '下一请求不得声明 ListConversations');
			assert.equal(request.toolExecutionAllowList?.includes('ListConversations') ?? false, false, '允许集合不得包含未发现 ListConversations');
			return emptyModelResponse('', [{ id: 'call-list-undeclared', name: 'call_tool', input: { name: 'ListConversations', arguments: {} } }]);
		},
		(request: ModelRequest) => {
			const result = request.messages.find(message => message.toolCallId === 'call-list-undeclared');
			assert.ok(result);
			assert.equal(result.isError, true, `未发现集合查询工具必须拒绝：${result.content}`);
			assert.match(result.content, /not (?:offered|authorized|available)|unavailable|undiscovered/iu);
			assert.equal(executed.includes('ListConversations'), false, 'ListConversations 不得实际执行');
			return emptyModelResponse('完成。');
		},
	], { registry });
	const id = await host.sessions.createConversation();
	const result = await host.sessions.submit({ conversationId: id, instruction: '只搜索 Extra1 并检查能力。', refs: [] }, host.observer, undefined, { executionMode: 'full-access' }).result;
	assert.equal(result.status, 'done', result.error);
});

void test('S4-FIX3-8b：真实会话中非对象与嵌套敏感记忆参数不进入会话文件与关闭记忆后的历史', async t => {
	const vault = await vaultFixture(t, 'fix3-sanitize');
	const uniqueArray = '虚构敏感查询数组-FIX3-SESSION-11AA';
	const uniqueWriteString = '虚构敏感写入字符串-FIX3-SESSION-22BB';
	const uniqueWriteArray = '虚构敏感写入数组-FIX3-SESSION-33CC';
	const uniqueIndirect = '虚构敏感间接查询-FIX3-SESSION-44DD';
	const host = openHost(t, vault.app, vault.cwd, vault.service, vault.store, [
		emptyModelResponse('', [
			{ id: 'bad-query-array', name: 'SearchMemory', input: [uniqueArray] },
			{ id: 'bad-write-string', name: 'WriteMemory', input: uniqueWriteString },
			{ id: 'bad-write-array', name: 'WriteMemory', input: [uniqueWriteArray] },
			{ id: 'bad-call-string', name: 'call_tool', input: { name: 'SearchMemory', arguments: uniqueIndirect } },
		]),
		emptyModelResponse('完成。'),
	]);
	const id = await host.sessions.createConversation();
	const result = await host.sessions.submit({ conversationId: id, instruction: '查询并记录规则', refs: [] }, host.observer, undefined, { executionMode: 'full-access' }).result;
	assert.equal(result.status, 'done', result.error);
	const transcriptDir = join(vault.cwd, 'transcripts-fix3-sanitize');
	for (const text of [uniqueArray, uniqueWriteString, uniqueWriteArray, uniqueIndirect]) {
		assert.deepEqual(await scanFiles(transcriptDir, text), [], `隔离会话文件不得残留 ${text}`);
	}
	const snapshot = await vault.store.load(id);
	for (const text of [uniqueArray, uniqueWriteString, uniqueWriteArray, uniqueIndirect]) {
		assert.equal(JSON.stringify(snapshot).includes(text), false, `会话快照不得残留 ${text}`);
	}
	await vault.service.updateLibrarySettings({ actor: '' }, { masterEnabled: false });
	const nextHost = openHost(t, vault.app, vault.cwd, vault.service, vault.store, [
		(request: ModelRequest) => {
			const history = JSON.stringify(request.messages);
			for (const text of [uniqueArray, uniqueWriteString, uniqueWriteArray, uniqueIndirect]) {
				assert.equal(history.includes(text), false, `关闭记忆后的历史请求不得携带 ${text}`);
			}
			return emptyModelResponse('继续。');
		},
	]);
	const next = await nextHost.sessions.submit({ conversationId: id, instruction: '继续聊', refs: [] }, nextHost.observer, undefined, { executionMode: 'full-access' }).result;
	assert.equal(next.status, 'done', next.error);
});


void test('S4-FIX3-4c：真实会话中途关闭原文许可后，来源查询与深度发送均不再外发原文', async t => {
	const f = await fixture(t);
	const vault = await realpath(f.cwd);
	const store = conversationStore(vault);
	const uniqueOriginal = '虚构原文许可实时复核-FIX3-LIVE-9X';
	const { id: sourceConversation, taskId: sourceTask } = await seedConversation(vault, {
		id: 'conv-fix3-live-source',
		taskId: 'task-fix3-live-source',
		instruction: uniqueOriginal,
		messages: [{ role: 'user', content: uniqueOriginal }, { role: 'assistant', content: '完成。' }],
	});
	let deepCalls = 0;
	let deepEvidence = -1;
	let deepSawOriginal = false;
	const service = makeService(t, vault, {
		ownerContext: '', deviceBinding: '', conversations: store,
		authorizeSource: () => ({ allowed: true }),
		deep: {
			resolveReceiver: () => DEEP_RECIPIENT,
			send: async request => {
				deepCalls += 1;
				const raw = request.messages[0]!.content;
				deepSawOriginal = deepSawOriginal || raw.includes(uniqueOriginal);
				const payload = JSON.parse(raw.slice(raw.indexOf('\n') + 1)) as { evidence: unknown[]; items: unknown[] };
				deepEvidence = payload.evidence.length;
				assert.ok(payload.items.length >= 1, '深度请求仍可发送获准卡片');
				await request.beforeSend?.('https://deep.example/v1/messages');
				await request.onTransmission?.('https://deep.example/v1/messages');
				await request.onDispatch?.('https://deep.example/v1/messages', 0);
				return { content: JSON.stringify({ selected: [], facts: [], inferences: [], gaps: ['无'], advice: '' }), toolCalls: [], stopReason: 'end', raw: {} } as never;
			},
		},
	});
	await service.updateLibrarySettings({ actor: '' }, { masterEnabled: true, deepEnabled: true, deepAuthorized: true, residentEnabled: false, recallEnabled: true });
	const admin: MemoryV2Context = {
		actor: '', entry: 'agent', workspace: { mode: 'vault', path: vault }, conversationId: sourceConversation,
		taskId: sourceTask, targetVersion: 'tv-fix3-live-source', recipient: MAIN_RECIPIENT,
	};
	const source = await service.createSource(admin, { kind: 'message', conversationId: sourceConversation, taskId: sourceTask, ordinal: 0 });
	const record = await service.createRecord(admin, {
		summary: '周报来源规则：依据原文摘录 FIX3-LIVE-CARD。', kind: 'episode', scopeType: 'workspace', sourceIds: [source.id],
	});
	const ref = record.record.sourceIds[0]!;
	const host = openHost(t, f.app, vault, service, store, [
		() => {
			// 提交时允许原文；首次模型返回前用户关闭主请求和深度原文许可，本地来源读取资格仍保留。
			host.settings.memoryV2 = { runtime: 'v2' };
			return emptyModelResponse('', [
				{ id: 'src-live', name: 'SearchMemory', input: { mode: 'source', id: record.record.id, ref } },
				{ id: 'deep-live', name: 'SearchMemory', input: { mode: 'deep', query: '周报来源规则 FIX3-LIVE-CARD' } },
			]);
		},
		(request: ModelRequest) => {
			const sourceResult = request.messages.find(message => message.toolCallId === 'src-live');
			assert.ok(sourceResult);
			assert.equal(JSON.stringify(sourceResult.content).includes(uniqueOriginal), false, '来源查询回执不得再带原文');
			assert.notEqual((JSON.parse(sourceResult.content) as { status: string }).status, 'ok');
			const deepResult = request.messages.find(message => message.toolCallId === 'deep-live');
			assert.ok(deepResult);
			assert.equal(JSON.stringify(request.messages).includes(uniqueOriginal), false, '下一次主请求历史不得包含原文');
			return emptyModelResponse('完成。');
		},
	], {
		settings: current => {
			current.memoryV2 = {
				runtime: 'v2', originalTextAuthorized: true,
				deep: { model: { providerId: DEEP_RECIPIENT.providerId, model: DEEP_RECIPIENT.model }, originalTextAuthorized: true },
			} as never;
		},
	});
	const id = await host.sessions.createConversation();
	const result = await host.sessions.submit({ conversationId: id, instruction: '核对原文许可 FIX3-LIVE-CARD。', refs: [] }, host.observer, undefined, { executionMode: 'full-access' }).result;
	assert.equal(result.status, 'done', result.error);
	assert.equal(deepCalls, 1, '深度查询应执行一次');
	assert.equal(deepEvidence, 0, '关闭当前深度原文许可后证据数组为空');
	assert.equal(deepSawOriginal, false, '深度请求不得携带原文');
});

void test('S4-FIX3-4b：真实服务装配在关闭当前原文许可后不得放行来源摘录', async t => {
	mockModalHost(t);
	const f = await fixture(t);
	const realRoot = await realpath(f.cwd);
	const adapter = f.app.vault.adapter as unknown as { getBasePath: () => string };
	adapter.getBasePath = () => realRoot;
	const { createServices } = await import('../../../services');
	const manifest = { id: 'scribe-ai', name: 'Scribe', version: '1.2.5', minAppVersion: '1.0.0' } as never;
	const settings = normalizeSettings(null);
	settings.providerId = 'provider-fixture';
	settings.model = 'model-fixture';
	settings.memory = { enabled: false };
	settings.memoryV2 = { runtime: 'v2', originalTextAuthorized: true } as never;
	const localState = {
		memoryScope: 'device-fixture',
		signWorkspace: () => '', workspaceReceipt: () => undefined, workspaceRecord: undefined,
		retrievalPreferences: () => undefined, saveRetrievalPreferences: async () => {},
		signAutomation: () => '', isCommandApproved: () => false, directoryRulesTrusted: () => false, workspaceGroups: () => [],
	} as never;
	const uniqueOriginal = '虚构原文唯一摘录-FIX3-SRV-7Q';
	const { id: conversationId, taskId } = await seedConversation(realRoot, {
		id: 'conv-fix3-srv-source',
		instruction: uniqueOriginal,
		messages: [
			{ role: 'user', content: uniqueOriginal },
			{ role: 'assistant', content: '完成。' },
		],
	});
	const seededStore = conversationStore(realRoot);
	const services = createServices(f.app, settings, manifest, seededStore, localState,
		join(realRoot, 'cache-fix3-srv-source'), async () => {}, {} as never, async () => {}, async () => {});
	try {
		const memory = services.memoryV2;
		assert.ok(memory);
		await memory.updateLibrarySettings({ actor: 'device-fixture' }, { masterEnabled: true, residentEnabled: false, recallEnabled: false });
		const workspace = { mode: 'vault' as const, path: realRoot };
		const ctx: MemoryV2Context = {
			actor: 'device-fixture', entry: 'agent', workspace, conversationId, taskId, targetVersion: 'tv-fix3-srv-source', recipient: MAIN_RECIPIENT,
		};
		const source = await memory.createSource(ctx, { kind: 'message', conversationId, taskId });
		const record = await memory.createRecord(ctx, {
			summary: '周报来源规则：依据原文摘录。', kind: 'episode', scopeType: 'workspace', sourceIds: [source.id],
		});
		const grant = await memory.captureGrant({ actor: 'device-fixture' }, {
			request: { conversationId, instruction: '核对原文', refs: [] }, entry: 'agent', capturedBy: 'submit',
			recipient: MAIN_RECIPIENT, workspace, taskId, targetVersion: 'tv-fix3-srv-source', originalTextAuthorized: true,
		});
		const detail = await memory.search(ctx, { mode: 'detail', id: record.record.id }, { grant, instruction: '核对原文' });
		assert.equal(detail.status, 'ok', JSON.stringify(detail));
		const ref = detail.items[0]!.refs[0]!;
		const allowed = await memory.search(ctx, { mode: 'source', id: record.record.id, ref }, { grant, instruction: '核对原文' });
		assert.equal(allowed.status, 'ok', JSON.stringify(allowed));
		assert.ok(allowed.excerpt?.text.includes(uniqueOriginal));
		// 用户关闭主请求原文许可，但本地来源读取能力保持可用。
		settings.memoryV2 = { runtime: 'v2' } as never;
		const denied = await memory.search(ctx, { mode: 'source', id: record.record.id, ref }, { grant, instruction: '核对原文' });
		assert.notEqual(denied.status, 'ok', JSON.stringify(denied));
		assert.equal(denied.excerpt, null, '关闭当前原文许可后不得返回原文摘录');
		assert.equal(JSON.stringify(denied).includes(uniqueOriginal), false);
		// 中途重新打开当前许可不能扩大原先未授予的授权。
		const ungranted = await memory.captureGrant({ actor: 'device-fixture' }, {
			request: { conversationId, instruction: '核对原文', refs: [] }, entry: 'agent', capturedBy: 'submit',
			recipient: MAIN_RECIPIENT, workspace, taskId, targetVersion: 'tv-fix3-srv-source',
		});
		settings.memoryV2 = { runtime: 'v2', originalTextAuthorized: true } as never;
		const expanded = await memory.search(ctx, { mode: 'source', id: record.record.id, ref }, { grant: ungranted, instruction: '核对原文' });
		assert.notEqual(expanded.status, 'ok', JSON.stringify(expanded));
		assert.equal(expanded.excerpt, null);
	} finally {
		await services.memoryV2?.dispose();
		services.retrieval.dispose();
	}
});

for (const route of ['original', 'fork', 'side', 'child', 'unsigned-fork', 'unsigned-side', 'unsigned-child'] as const) void test(
	route === 'original' ? 'S4-FIX3-9：真实签名协议转换中混合记忆批次整批省略且普通正文与结果保留'
	: 'S7 M12/M15/M17 混合批次的实际协议与普通材料 ' + route, async t => {
	const signed = !route.startsWith('unsigned-');
	const child = route.endsWith('child');
	const f = await fixture(t);
	const uniqueQuery = '虚构签名批次敏感查询-FIX3-SIGNED-1Z';
	const ordinaryText = '普通正文保留-FIX3-SIGNED-2Q';
	const ordinaryResult = '普通读取结果保留-FIX3-SIGNED-3R';
	const directory = join(f.cwd, 'transcripts-fix3-signed');
	const initial = createConversationStore(directory);
	const signedAssistant: import('../../../types').Message = {
		role: 'assistant', content: ordinaryText,
		toolCalls: [
			{ id: 'signed-mem', name: 'SearchMemory', input: { mode: 'fast', query: uniqueQuery } },
			{ id: 'signed-read', name: 'Read', input: { file_path: 'note.md' } },
		],
		rawAssistant: {
			version: 1, protocol: 'anthropic-messages', provider: 'fixture-main', model: 'claude-fixture', timestamp: 1, stopReason: 'tool-calls',
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			content: [
				{ type: 'thinking', thinking: '推理', thinkingSignature: 'sig-signed-batch' },
				{ type: 'toolCall', id: 'signed-mem', name: 'SearchMemory', input: { mode: 'fast', query: uniqueQuery }, thoughtSignature: 'sig-mem' },
				{ type: 'toolCall', id: 'signed-read', name: 'Read', input: { file_path: 'note.md' }, thoughtSignature: 'sig-read' },
			],
		},
	};
	if (!signed) delete signedAssistant.rawAssistant;
	await initial.append('conv-fix3-signed', [
		{ type: 'start', task: { id: 'signed-task', status: 'pending', createdAt: 1, updatedAt: 1, request: { conversationId: 'conv-fix3-signed', instruction: '旧签名批次', refs: [], workspace: { mode: 'vault', path: f.cwd } } }, model: { providerId: 'fixture-main', model: 'claude-fixture' } },
		{ type: 'messages', taskId: 'signed-task', messages: [
			{ role: 'user', content: '旧签名批次' },
			signedAssistant,
			{ role: 'tool', toolCallId: 'signed-mem', toolName: 'SearchMemory', content: '{"status":"stale","items":[],"analysis":null,"excerpt":null,"job":null,"gaps":[],"truncated":false,"detail":null}', isError: false },
			{ role: 'tool', toolCallId: 'signed-read', toolName: 'Read', content: ordinaryResult, isError: false },
			{ role: 'assistant', content: '完成。' },
		] },
		{ type: 'finish', taskId: 'signed-task', status: 'done', turn: 1, finishedAt: 2 },
	]);
	const parent = 'conv-fix3-signed';
	const conversationId = route.endsWith('fork') ? (await initial.fork(parent, 'signed-task')).id : parent;
	// 通过新的存储实例从文件读取，避免误用分叉时的内存对象。
	const store = createConversationStore(directory);
	const memory = createMemoryV2Service({ vaultRoot: f.cwd, ownerContext: '', deviceBinding: '', conversations: store });
	t.after(() => memory.dispose().catch(() => undefined));
	await memory.updateLibrarySettings({ actor: '' }, { masterEnabled: true });
	const credentials: CredentialStore = {
		read: async () => ({ type: 'api_key', key: 'fixture-key' }), readSecret: async () => ({ type: 'api_key', key: 'fixture-key' }),
		list: async () => [], modify: async () => undefined, delete: async () => {},
	};
	const model: Model<Api> = {
		id: 'claude-fixture', name: 'claude-fixture', provider: 'fixture-main', api: 'anthropic-messages',
		baseUrl: 'https://main.fixture.invalid/v1', reasoning: false, input: ['text'],
		cost: { input: 2, output: 8, cacheRead: 0.2, cacheWrite: 0 }, contextWindow: 128_000, maxTokens: 4096,
	};
	const provider: Provider = createProvider({
		id: 'fixture-main', name: 'fixture-main', baseUrl: 'https://main.fixture.invalid/v1',
		auth: { apiKey: { name: 'Key', resolve: async () => ({ auth: { apiKey: 'sk-fixture-key' } }) } },
		models: [model], api: { 'anthropic-messages': anthropicMessages },
	});
	const bodies: Record<string, unknown>[] = [];
	const sse = (text: string): Response => {
		const events = [
			{ type: 'message_start', message: { id: 'msg_fixture', type: 'message', role: 'assistant', model: 'claude-fixture', content: [],
				stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } },
			{ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
			{ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
			{ type: 'content_block_stop', index: 0 },
			{ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 2 } },
			{ type: 'message_stop' },
		];
		return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), {
			status: 200, headers: { 'content-type': 'text/event-stream' },
		});
	};
	const transport: Transport = {
		fetch: async (_input, init) => {
			const raw = typeof init?.body === 'string' ? init.body : '';
			if (raw) bodies.push(JSON.parse(raw) as Record<string, unknown>);
			return sse('继续完成。');
		},
		configure() {}, logs: () => [],
	};
	const settings = normalizeSettings({ providerId: 'fixture-main', model: 'claude-fixture', providerModels: { 'fixture-main': ['claude-fixture'] } });
	settings.memoryV2 = { runtime: 'v2' };
	settings.memory = { enabled: false };
	const models = createModelService(credentials, transport, { additionalProviders: [provider], runtimeInstanceId: 's4-fix3-signed' });
	const { subagentTools } = await import('../../../tools/subagentTools');
	const registry = createToolRegistry([readTools, createMemoryTools(() => 'v2'), ...(child ? [subagentTools] : [])]);
	// 委派组仅由主任务脚本发起一次全历史委派，只有真正的子任务走下方受测协议。
	let spawned = false;
	const runner = child ? { ...models, stream(request: ModelRequest) {
		if (request.sessionId !== parent) return models.stream(request);
		if (spawned) return fakeStream(emptyModelResponse('已分派。'), request.signal);
		spawned = true;
		return fakeStream(emptyModelResponse('', [{ id: 'spawn-test', name: 'spawn_agent',
			input: { message: '请独立复查海棠编号。', fork_turns: 'all' } }]), request.signal);
	} } : models;
	const coordinator = createModelCoordinator(runner, createContextBuilder(registry, f.app));
	const tools = createToolCoordinator(f.app, createToolExecutor(registry));
	const runtime: RuntimeLayer = { newState: createRunState, tools, models: coordinator, createAgent: bindAgent(createAgentLoop(coordinator, tools)) };
	const sessions = createSessionController(f.app, settings, runtime, store, undefined, models, undefined, undefined,
		undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, memory);
	t.after(() => { sessions.dispose(); });
	const result = route.endsWith('side')
		? await sessions.createSideChat((await store.load(parent)).runs, { parentId: parent, mode: 'ask' }).submit(
			{ instruction: '继续核对' }, { confirmResume: async ({ address }) => new URL(address).hostname === 'main.fixture.invalid' }).result
		: await sessions.submit({ conversationId, instruction: '继续核对', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(result.status, 'done', result.error);
	if (child) {
		const { setTimeout: delay } = await import('node:timers/promises');
		const agents = sessions.subagents;
		assert.ok(agents);
		const idle = () => !sessions.activity.activeRun(parent)
			&& !agents.snapshot(parent).agents.some(agent => agent.queued || agent.status === 'running' || agent.status === 'awaiting-approval');
		for (let i = 0; i < 300 && !idle(); i++) await delay(20);
		assert.ok(idle());
		assert.equal(agents.snapshot(parent).agents.length, 1);
	}
	assert.ok(bodies.length > 0);
	const body = JSON.stringify(bodies);
	if (child) assert.ok(body.includes('请独立复查海棠编号'));
	assert.equal(body.includes(uniqueQuery), false, '签名协议实际请求不得包含记忆查询原文');
	assert.equal(body.includes('signed-mem'), false, '含记忆调用的签名工具批次必须整批省略');
	if (signed) assert.equal(body.includes('signed-read'), false, '签名批次的普通工具调用不得只删一端');
	else if (route === 'unsigned-side') {
		// 侧聊将父消息作为参考文本，普通调用及其回执仍须能相互对应。
		const material = bodies.flatMap(b => (b.messages as { content: string }[]).map(message => message.content)).join('\n');
		assert.match(material, /"id":"signed-read"/u);
		assert.match(material, /"toolCallId":"signed-read"/u);
	} else {
		assert.match(body, /"id":"signed-read"/u);
		assert.match(body, /"tool_use_id":"signed-read"/u);
	}
	assert.equal(body.includes(ordinaryText), true, '普通助手正文必须保留');
	assert.equal(body.includes(ordinaryResult), true, '普通工具结果必须作为参考内容保留');
});

void test('S4-FIX3-10：同一任务暂停并重启恢复时仍按原引用还原工具回执', async t => {
	const f = await fixture(t);
	const cwd = await realpath(f.cwd);
	const store = createConversationStore(join(cwd, 'transcripts-fix3-resume'));
	const service = makeService(t, cwd, { ownerContext: '', deviceBinding: '', conversations: store });
	await service.updateLibrarySettings({ actor: '' }, { masterEnabled: true, residentEnabled: false, recallEnabled: false });
	const admin: MemoryV2Context = { actor: '', entry: 'agent', workspace: { mode: 'vault', path: cwd }, conversationId: 'setup', taskId: 'setup', targetVersion: 'tv', recipient: MAIN_RECIPIENT };
	const unique = '同任务恢复唯一卡片-FIX3-RESUME-5T';
	await service.createRecord(admin, { summary: `周报规则：${unique}`, scopeType: 'personal', confirmations: { scopeExpansion: true } });
	let taskId = '';
	const first = openHost(t, f.app, cwd, service, store, [
		emptyModelResponse('', [{ id: 'resume-search', name: 'SearchMemory', input: { query: '周报规则' } }]),
		(request: ModelRequest) => {
			const receipt = request.messages.find(message => message.toolCallId === 'resume-search');
			assert.ok(receipt);
			const parsed = JSON.parse(receipt.content) as { status: string; items: { text: string }[] };
			assert.equal(parsed.status, 'ok', receipt.content);
			assert.ok(parsed.items.some(item => item.text.includes(unique)));
			first.sessions.pause(taskId);
			return emptyModelResponse('暂停前。');
		},
	]);
	const id = await first.sessions.createConversation();
	const submitted = first.sessions.submit({ conversationId: id, instruction: '查询周报规则', refs: [] }, first.observer, undefined, { executionMode: 'full-access' });
	taskId = submitted.taskId;
	const interrupted = await submitted.result;
	assert.equal(interrupted.status, 'interrupted', interrupted.error);
	first.sessions.dispose();
	const reopenedStore = createConversationStore(join(cwd, 'transcripts-fix3-resume'));
	const reopened = makeService(t, cwd, { ownerContext: '', deviceBinding: '', conversations: reopenedStore });
	await reopened.updateLibrarySettings({ actor: '' }, { masterEnabled: true, residentEnabled: false, recallEnabled: false });
	const second = openHost(t, f.app, cwd, reopened, reopenedStore, [
		(request: ModelRequest) => {
			const receipt = request.messages.find(message => message.toolCallId === 'resume-search');
			assert.ok(receipt);
			const parsed = JSON.parse(receipt.content) as { status: string; items: { text: string }[] };
			assert.equal(parsed.status, 'ok', `同任务恢复必须还原回执：${receipt.content}`);
			assert.ok(parsed.items.some(item => item.text.includes(unique)));
			assert.equal(JSON.stringify(request.messages).includes('<!--scribe-memory-v2:'), false);
			return emptyModelResponse('恢复完成。');
		},
	]);
	const resumed = await second.sessions.resume(id, taskId, {}, { executionMode: 'full-access' }).result;
	assert.equal(resumed.status, 'done', resumed.error);
});

for(const denied of [true,false]) for (const form of ['direct', 'unnamed', 'mismatch', 'indirect', 'alias']) {
void test('S7 M16/M17 无令牌的旧查询和写入恢复保持配对且拒绝重送 '+denied+' '+form,async t=>{
	const call = (id:string,name:string) => form === 'indirect' ? { id,name:'call_tool',input:{name,arguments:{}} }
		: {id,name:form==='alias' ? (id==='r1'?'MemorySearch':'MemorySave') : name,input:{}};
	const label = (name:string) => form==='unnamed'||form==='alias' ? undefined
		: form==='mismatch' ? 'Read' : form==='indirect' ? 'call_tool' : name;
	const f=await fixture(t);
	const cwd=await realpath(f.cwd);
	const dir=join(cwd,'old-receipt');
	const initial=createConversationStore(dir);
	const conversationId='old-receipt',taskId='paused';
	await initial.append(conversationId,[
		{type:'start',task:{id:taskId,status:'pending',createdAt:1,updatedAt:1,request:{conversationId,
			instruction:'继续处理普通文件',refs:[],workspace:{mode:'vault',path:cwd},memoryV2Disabled:denied?true:undefined}},
		model:{providerId:'test-provider',model:'test-model'}},
		{type:'messages',taskId,messages:[
			{role:'user',content:'继续处理普通文件'},
			{role:'assistant',content:'',toolCalls:[call('r1','SearchMemory'),call('r2','WriteMemory'),
				{id:'r3',name:'Read',input:{path:'note.md'}}]},
			{role:'tool',toolCallId:'r1',toolName:label('SearchMemory'),content:'历史正文-ONLY-R1'},
			{role:'tool',toolCallId:'r2',toolName:label('WriteMemory'),content:'历史正文-ONLY-R2'},
			{role:'tool',toolCallId:'r3',toolName:'Read',content:'普通文件结果'},
		]},
	]);
	const reopened=createConversationStore(dir);
	const svc=makeService(t,cwd,{ownerContext:'',deviceBinding:'',conversations:reopened});
	await svc.updateLibrarySettings({actor:''},{masterEnabled:true});
	const host=openHost(t,f.app,cwd,svc,reopened,['已处理。','继续处理。']);
	const resumed=await host.sessions.resume(conversationId,taskId,{}, {executionMode:'full-access'}).result;
	assert.equal(resumed.status,'done',resumed.error);
	assert.equal(host.requests.length,1);
	const req=host.requests[0]!;
	assert.doesNotMatch(JSON.stringify(req.messages),/历史正文-ONLY/u);
	assert.match(JSON.stringify(req.messages),/普通文件结果/u);
	for(const id of ['r1','r2']){
		const replies=req.messages.filter(m=>m.toolCallId===id);
		assert.equal(replies.length,1);
		assert.equal((JSON.parse(replies[0]!.content) as {status:string}).status,'stale');
		assert.ok(req.messages.some(m=>m.toolCalls?.some(call=>call.id===id)));
	}
	assert.equal(req.containsMemoryEvidence,true);
	assert.equal(req.containsLocalEvidence,true);
	const saved=(await reopened.load(conversationId)).runs[0]!;
	if(denied)assert.equal(saved.request.memoryV2Disabled,true);
	const next=await host.sessions.submit({conversationId,instruction:'继续处理',refs:[],memoryV2Disabled:true},host.observer,
		undefined,{executionMode:'full-access'}).result;
	assert.equal(next.status,'done',next.error);
	const history=host.requests[1]!;
	assert.doesNotMatch(JSON.stringify(history.messages),/历史正文-ONLY/u);
	assert.match(JSON.stringify(history.messages),/普通文件结果/u);
	if(history.messages.some(m=>m.toolCallId==='r1')){
		assert.equal(history.containsMemoryEvidence,true);
		assert.equal(history.containsLocalEvidence,true);
	}
});
}

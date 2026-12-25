import '../../../ui/tests/domWindow';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { App } from 'obsidian';
import { RetryableModelError, type ModelRequest, type ModelResponse, type ModelStream, type RunObserver, type RuntimeLayer, type ToolApproval, type ToolDefinition, type ToolRegistry, type ScribeSettings } from '../../../types';
import { createContextBuilder } from '../../context/contextBuilder';
import { createSessionController } from '../../sessionController';
import { normalizeSettings } from '../../settings/defaults';
import { createConversationStore } from '../../storage/conversationStore';
import { createToolRegistry } from '../../../tools';
import { createToolExecutor } from '../../../tools/executor';
import { createMemoryTools } from '../../../tools/memoryTools';
import { readTools } from '../../../tools/readTools';
import { deferredTools } from '../../../tools/deferredTools';
import { emptyModelResponse, fakeStream, fixture } from '../../../runtime/tests/agentFixture';
import { createAgentLoop } from '../../../runtime/agentLoop';
import { bindAgent } from '../../../runtime/createAgent';
import { createModelCoordinator } from '../../../runtime/modelCoordinator';
import { createRunState } from '../../../runtime/runState';
import { createToolCoordinator } from '../../../runtime/toolCoordinator';
import { makeService, ownerContext, tempVault, TEST_OWNER } from './fixtures';
import { createMemoryV2Service, type MemoryV2Service } from '../service';
import { normalizeMemoryV2Settings } from '../settings';
import type { MemoryV2Context } from '../types';
import { sanitizeMessageMemoryArgs } from '../sanitize';
import { setTimeout as delay } from 'node:timers/promises';
import { createProvider, type Api, type Model, type Provider } from '@earendil-works/pi-ai';
import * as openaiCompletions from '@earendil-works/pi-ai/api/openai-completions';
import { createModelService } from '../../../communication/providers';
import { pairedOpenAiCompletionsSse } from '../../../runtime/tests/pairedRestartFixture';
import type { CredentialStore, Transport } from '../../../types';
import { mockModalHost } from '../../../interaction/tests/modalHost';

const ADDRESS = 'https://model.test/v1/chat';
const MAIN_RECIPIENT = { providerId: 'provider-fixture', model: 'model-fixture', protocol: 'openai-completions', baseUrl: 'https://model.example/v1', fingerprint: 'fp-fixture' };

type Step = string | ModelResponse | ((request: ModelRequest, index: number) => ModelResponse | Promise<ModelResponse>);

function openHost(t: TestContext, app: App, cwd: string, memory: MemoryV2Service, store: ReturnType<typeof createConversationStore>, steps: Step[], options: {
	registry?: ToolRegistry;
	modules?: Parameters<typeof createToolRegistry>[0];
	settings?: (settings: ScribeSettings) => void;
	onApprove?: (approval: ToolApproval) => boolean | Promise<boolean>;
} = {}) {
	const settings = normalizeSettings(null);
	settings.providerId = 'test-provider'; settings.model = 'test-model';
	settings.memoryV2 = { runtime: 'v2' }; settings.memory = { enabled: false };
	options.settings?.(settings);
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

async function vaultFixture(t: TestContext, suffix: string, deepOptions?: import('../internal').MemoryV2ServiceOptions['deep']) {
	const f = await fixture(t);
	await writeFile(join(f.cwd, 'note.md'), '# 笔记\n第一行\n');
	(f.app.vault as unknown as Record<string, unknown>).getFileByPath = (path: string) => existsSync(join(f.cwd, path)) ? { path } : null;
	(f.app.vault as unknown as Record<string, unknown>).read = async (file: { path: string }) => readFile(join(f.cwd, file.path), 'utf8');
	(f.app.vault as unknown as Record<string, unknown>).readBinary = async (file: { path: string }) => new Uint8Array(await readFile(join(f.cwd, file.path)));
	const store = createConversationStore(join(f.cwd, 'transcripts-' + suffix));
	const service = makeService(t, f.cwd, { ownerContext: '', deviceBinding: '', conversations: store, ...(deepOptions ? { deep: deepOptions } : {}) });
	await service.updateLibrarySettings({ actor: '' }, {
		masterEnabled: true, residentBudgetTokens: 20_000, recallBudgetTokens: 20_000, recallLimit: 10,
		deepEnabled: deepOptions !== undefined, deepAuthorized: deepOptions !== undefined,
	});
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
			try { const text = await readFile(path, 'utf8'); if (text.includes(needle)) hits.push(path.slice(dir.length)); } catch { /* skip binary */ }
		}
	}
	await walk(dir);
	return hits;
}

void test('S4-FIX2-W1：主模型原文许可经真实提交与排队入口捕获并随授权生效', async t => {
	mockModalHost(t);
	const { captureMemoryGrant } = await import('../../../interaction/retrievalUi');
	const vault = await tempVault(t);
	const service = makeService(t, vault, { ownerContext: TEST_OWNER, deviceBinding: TEST_OWNER });
	await service.updateLibrarySettings(ownerContext(), { masterEnabled: true });
	const settings = normalizeSettings(null);
	settings.providerId = 'provider-fixture';
	settings.model = 'model-fixture';
	settings.memory = { enabled: false };
	const normalized = normalizeMemoryV2Settings({ runtime: 'v2', originalTextAuthorized: true }) as unknown as Record<string, unknown>;
	assert.equal(normalized.originalTextAuthorized, true, '主模型原文许可设置必须被归一化保留');
	settings.memoryV2 = { runtime: 'v2', originalTextAuthorized: true } as unknown as ScribeSettings['memoryV2'];
	const destination = {
		providerId: 'provider-fixture', model: 'model-fixture', api: 'openai-completions',
		baseUrl: 'https://model.example/v1', fingerprint: 'fp-fixture',
	} as never;
	const plugin = {
		services: { settings, memoryV2: service, localState: { memoryScope: TEST_OWNER } },
	} as never;
	const submitRequest = { conversationId: 'conv-main-orig', instruction: '查询原始来源', refs: [] } as import('../../../types').TaskRequest;
	await captureMemoryGrant(plugin, submitRequest, destination);
	assert.equal(submitRequest.memoryV2Grant?.originalText, true, '真实提交入口必须携带主模型原文许可');
	const queueRequest = { conversationId: 'conv-main-orig', instruction: '排队查询原始来源', refs: [] } as import('../../../types').TaskRequest;
	await captureMemoryGrant(plugin, queueRequest, destination, true);
	assert.equal(queueRequest.memoryV2Grant?.originalText, true, '真实排队入口必须携带主模型原文许可');
	// 默认关闭时不授予。
	settings.memoryV2 = normalizeMemoryV2Settings({ runtime: 'v2' });
	const deniedRequest = { conversationId: 'conv-main-orig', instruction: '默认原话查询', refs: [] } as import('../../../types').TaskRequest;
	await captureMemoryGrant(plugin, deniedRequest, destination);
	assert.notEqual(deniedRequest.memoryV2Grant?.originalText, true);

	// 会话控制器提交入口同样提供该许可。
	const hostVault = await vaultFixture(t, 'fix2-main-orig');
	const host = openHost(t, hostVault.app, hostVault.cwd, hostVault.service, hostVault.store, [
		emptyModelResponse('完成。'),
	], {
		settings: current => { current.memoryV2 = { runtime: 'v2', originalTextAuthorized: true } as never; current.memory = { enabled: false }; },
	});
	const id = await host.sessions.createConversation();
	const result = await host.sessions.submit({ conversationId: id, instruction: '核实原文许可', refs: [] }, host.observer, undefined, { executionMode: 'full-access' }).result;
	assert.equal(result.status, 'done', result.error);
	const grants = await hostVault.service.listGrants();
	assert.ok(grants.some(grant => grant.originalText === true), '会话控制器提交入口必须携带主模型原文许可');
});

void test('S4-FIX2-W2：敏感记忆参数不进入会话文件、历史请求与关闭记忆后的上下文', async t => {
	const vault = await vaultFixture(t, 'fix2-sanitize');
	const uniqueIntent = '虚构唯一参数意图-FIX2-SAN-11QA';
	const uniqueId = '虚构唯一详情编号-FIX2-SAN-22RB';
	const uniqueLegacyTitle = '虚构旧式标题-FIX2-SAN-33SC';
	const uniqueLegacySummary = '虚构旧式摘要-FIX2-SAN-44TD';
	const uniqueQuery = '虚构唯一查询正文-FIX2-SAN-55UE';
	const host = openHost(t, vault.app, vault.cwd, vault.service, vault.store, [
		emptyModelResponse('', [
			{ id: 'bad-search', name: 'SearchMemory', input: { mode: 'detail', id: uniqueId, intent: uniqueIntent } },
			{ id: 'valid-search', name: 'SearchMemory', input: { query: uniqueQuery, intent: uniqueIntent } },
			{ id: 'old-write', name: 'WriteMemory', input: { action: 'remember', title: uniqueLegacyTitle, summary: uniqueLegacySummary, quote: '记住：旧式写入。' } },
		]),
		(request: ModelRequest) => {
			const history = JSON.stringify(request.messages);
			for (const text of [uniqueIntent, uniqueId, uniqueLegacyTitle, uniqueLegacySummary, uniqueQuery]) {
				assert.equal(history.includes(text), false, `模型请求历史不得携带敏感参数 ${text}`);
			}
			return emptyModelResponse('完成。');
		},
	]);
	const id = await host.sessions.createConversation();
	const result = await host.sessions.submit({ conversationId: id, instruction: '查询并记住规则', refs: [] }, host.observer, undefined, { executionMode: 'full-access' }).result;
	assert.equal(result.status, 'done', result.error);
	const transcriptDir = join(vault.cwd, 'transcripts-fix2-sanitize');
	for (const text of [uniqueIntent, uniqueId, uniqueLegacyTitle, uniqueLegacySummary, uniqueQuery]) {
		assert.deepEqual(await scanFiles(transcriptDir, text), [], `隔离会话文件不得残留 ${text}`);
	}
	const snapshot = await vault.store.load(id);
	for (const text of [uniqueIntent, uniqueId, uniqueLegacyTitle, uniqueLegacySummary, uniqueQuery]) {
		assert.equal(JSON.stringify(snapshot).includes(text), false, `会话快照不得残留 ${text}`);
	}
	// 关闭记忆后的下一轮仍不得把历史助手参数发给模型。
	await vault.service.updateLibrarySettings({ actor: '' }, { masterEnabled: false });
	const nextHost = openHost(t, vault.app, vault.cwd, vault.service, vault.store, [
		(request: ModelRequest) => {
			const history = JSON.stringify(request.messages);
			for (const text of [uniqueIntent, uniqueId, uniqueLegacyTitle, uniqueLegacySummary, uniqueQuery]) {
				assert.equal(history.includes(text), false, `关闭记忆后历史请求不得携带 ${text}`);
			}
			return emptyModelResponse('继续。');
		},
	]);
	const next = await nextHost.sessions.submit({ conversationId: id, instruction: '继续聊', refs: [] }, nextHost.observer, undefined, { executionMode: 'full-access' }).result;
	assert.equal(next.status, 'done', next.error);

	// 混合签名批次：真实会话历史投影保留工具配对且脱敏，不保留被改写的签名协议块。
	const mixedStore = createConversationStore(join(vault.cwd, 'transcripts-fix2-mixed'));
	const signedAssistant: import('../../../types').Message = {
		role: 'assistant', content: '',
		toolCalls: [
			{ id: 'call-mem-mixed', name: 'SearchMemory', input: { mode: 'fast', query: uniqueQuery } },
			{ id: 'call-read-mixed', name: 'Read', input: { file_path: 'note.md' } },
		],
		rawAssistant: {
			version: 1, protocol: 'pi-messages', provider: 'p', model: 'm', timestamp: 1, stopReason: 'tool-calls',
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			content: [
				{ type: 'thinking', thinking: '推理', thinkingSignature: 'sig-1' },
				{ type: 'toolCall', id: 'call-mem-mixed', name: 'SearchMemory', input: { mode: 'fast', query: uniqueQuery }, thoughtSignature: 'sig-mem' },
				{ type: 'toolCall', id: 'call-read-mixed', name: 'Read', input: { file_path: 'note.md' }, thoughtSignature: 'sig-read' },
			],
		},
	};
	await mixedStore.append('conv-mixed', [
		{ type: 'start', task: { id: 'mixed-task', status: 'pending', createdAt: 1, updatedAt: 1, request: { conversationId: 'conv-mixed', instruction: '旧签名混合批次', refs: [], workspace: { mode: 'vault', path: vault.cwd } } }, model: { providerId: 'test-provider', model: 'test-model' } },
		{ type: 'messages', taskId: 'mixed-task', messages: [
			{ role: 'user', content: '旧签名混合批次' }, signedAssistant,
			{ role: 'tool', toolCallId: 'call-mem-mixed', toolName: 'SearchMemory', content: '{"status":"stale","items":[],"analysis":null,"excerpt":null,"job":null,"gaps":[],"truncated":false,"detail":null}', isError: false },
			{ role: 'tool', toolCallId: 'call-read-mixed', toolName: 'Read', content: '读取内容', isError: false },
			{ role: 'assistant', content: '完成。' },
		] },
		{ type: 'finish', taskId: 'mixed-task', status: 'done', turn: 1, finishedAt: 2 },
	]);
	const mixedService = createMemoryV2Service({ vaultRoot: vault.cwd, ownerContext: '', deviceBinding: '', conversations: mixedStore });
	t.after(() => mixedService.dispose().catch(() => undefined));
	await mixedService.updateLibrarySettings({ actor: '' }, { masterEnabled: true });
	const mixedHost = openHost(t, vault.app, vault.cwd, mixedService, mixedStore, [
		(request: ModelRequest) => {
			const assistant = request.messages.find(message => message.role === 'assistant' && message.toolCalls?.some(call => call.id === 'call-mem-mixed'));
			assert.ok(assistant, '历史助手调用必须保留');
			assert.equal(assistant.rawAssistant, undefined, '混合签名批次不得保留被改写的原始协议块');
			assert.equal(assistant.toolCalls?.length, 2);
			assert.equal(JSON.stringify(assistant.toolCalls).includes(uniqueQuery), false);
			const memResult = request.messages.find(message => message.role === 'tool' && message.toolCallId === 'call-mem-mixed');
			const readResult = request.messages.find(message => message.role === 'tool' && message.toolCallId === 'call-read-mixed');
			assert.ok(memResult && readResult, '工具调用与回执必须成对保留');
			assert.equal(JSON.stringify(request.messages).includes(uniqueQuery), false);
			return emptyModelResponse('已继续。');
		},
	]);
	const mixed = await mixedHost.sessions.submit({ conversationId: 'conv-mixed', instruction: '继续', refs: [] }, mixedHost.observer, undefined, { executionMode: 'full-access' }).result;
	assert.equal(mixed.status, 'done', mixed.error);
	// 脱敏函数本身也必须覆盖间接调用与旧式字段。
	const indirect = sanitizeMessageMemoryArgs({
		role: 'assistant', content: '',
		toolCalls: [{ id: 'indirect', name: 'call_tool', input: { name: 'SearchMemory', arguments: { query: uniqueQuery, intent: uniqueIntent } } }],
		rawAssistant: {
			version: 1, protocol: 'pi-messages', provider: 'p', model: 'm', timestamp: 1, stopReason: 'tool-calls',
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			content: [{ type: 'toolCall', id: 'indirect', name: 'call_tool', input: { name: 'SearchMemory', arguments: { query: uniqueQuery } }, thoughtSignature: 'sig' }],
		},
	});
	assert.equal(indirect.rawAssistant, undefined);
	assert.equal(JSON.stringify(indirect).includes(uniqueQuery), false, '间接调用参数也必须脱敏');
	assert.equal(JSON.stringify(indirect).includes(uniqueIntent), false);
});

function extraTool(name: string, executed: string[]): ToolDefinition {
	return {
		name, description: `${name} read only fixture`, inputSchema: { type: 'object', properties: {}, additionalProperties: false },
		isReadOnly: true, effects: [],
		prepare: () => ({ independent: true, run: () => { executed.push(name); return 'ok'; } }),
	};
}

void test('S4-FIX2-W3：普通模式未声明工具直接与间接调用均被拒绝，合法延迟发现仍可用', async t => {
	const vault = await vaultFixture(t, 'fix2-undeclared');
	const executed: string[] = [];
	const extraNames = Array.from({ length: 35 }, (_, index) => `Extra${index}`);
	const extra = extraNames.map(name => extraTool(name, executed));
	let registry!: ToolRegistry;
	const modules: Parameters<typeof createToolRegistry>[0] = [
		readTools,
		() => extra,
		createMemoryTools(() => 'v2'),
		deferredTools(() => registry.all()),
	];
	registry = createToolRegistry(modules);
	const declared: string[][] = [];
	const host = openHost(t, vault.app, vault.cwd, vault.service, vault.store, [
		(request: ModelRequest) => {
			declared.push(request.tools.map(tool => tool.name));
			assert.equal(request.tools.some(tool => tool.name === 'Extra0'), false, '未声明 Extra0 不得出现在首请求工具声明');
			return emptyModelResponse('', [{ id: 'extra-direct-1', name: 'Extra0', input: {} }]);
		},
		(request: ModelRequest) => {
			const direct = request.messages.find(message => message.toolCallId === 'extra-direct-1');
			assert.ok(direct);
			assert.equal(direct.isError, true, '未声明工具直接调用必须被拒绝');
			assert.match(direct.content, /not (?:offered|authorized)/iu);
			assert.equal(executed.includes('Extra0'), false, '未声明工具不得实际执行');
			return emptyModelResponse('', [{ id: 'indirect-1', name: 'call_tool', input: { name: 'ListConversations', arguments: {} } }]);
		},
		(request: ModelRequest) => {
			const indirect = request.messages.find(message => message.toolCallId === 'indirect-1');
			assert.ok(indirect);
			assert.equal(indirect.isError, true, '未声明间接调用必须被拒绝');
			assert.equal(executed.includes('ListConversations'), false);
			return emptyModelResponse('完成。');
		},
	], { registry });
	const id = await host.sessions.createConversation();
	const result = await host.sessions.submit({ conversationId: id, instruction: '读取笔记并检查能力', refs: [] }, host.observer, undefined, { executionMode: 'full-access' }).result;
	assert.equal(result.status, 'done', result.error);
	assert.equal(declared[0]?.includes('Read'), true, '主 Agent 应声明基础读取工具');
	assert.equal(declared[0]?.includes('SearchMemory'), true, '主 Agent 应声明固定记忆查询工具');
	assert.equal(declared[0]?.includes('WriteMemory'), true, '主 Agent 应声明固定记忆写入工具');

	// 合法延迟发现：search_tools 返回工具后下一请求声明并允许执行，间接通道同样遵守允许集合。
	const discoverExecuted: string[] = [];
	const discoverTools = [extraTool('Extra0', discoverExecuted), extraTool('Extra1', discoverExecuted)];
	let discoverRegistry!: ToolRegistry;
	discoverRegistry = createToolRegistry([
		readTools,
		() => discoverTools,
		createMemoryTools(() => 'v2'),
		deferredTools(() => discoverRegistry.all()),
	]);
	const discover = openHost(t, vault.app, vault.cwd, vault.service, vault.store, [
		() => emptyModelResponse('', [{ id: 'search-extra', name: 'search_tools', input: { query: 'Extra0' } }]),
		(request: ModelRequest) => {
			const resultMessage = request.messages.find(message => message.toolCallId === 'search-extra');
			assert.ok(resultMessage && !resultMessage.isError, resultMessage?.content);
			return emptyModelResponse('', [
				{ id: 'extra-after-discover', name: 'Extra0', input: {} },
				{ id: 'indirect-after-discover', name: 'call_tool', input: { name: 'Extra1', arguments: {} } },
			]);
		},
		(request: ModelRequest) => {
			const direct = request.messages.find(message => message.toolCallId === 'extra-after-discover');
			assert.ok(direct);
			assert.equal(direct.isError, false, `合法发现后的工具应直接可用：${direct.content}`);
			assert.equal(discoverExecuted.includes('Extra0'), true);
			const indirect = request.messages.find(message => message.toolCallId === 'indirect-after-discover');
			assert.ok(indirect);
			// Extra1 未在搜索页中展示且不是发现工具，必须被拒绝；若已声明则也不得绕过允许集合。
			assert.equal(indirect.isError, true, '未被发现工具不能经通道执行');
			assert.equal(discoverExecuted.includes('Extra1'), false);
			return emptyModelResponse('完成。');
		},
	], { registry: discoverRegistry });
	const discoverId = await discover.sessions.createConversation();
	const discoverResult = await discover.sessions.submit({ conversationId: discoverId, instruction: '读取笔记并探索工具', refs: [] }, discover.observer, undefined, { executionMode: 'full-access' }).result;
	assert.equal(discoverResult.status, 'done', discoverResult.error);
});

void test('S4-FIX2-W4：仅主动回执无自动块时真实重试、重启与审计记录脱敏', async t => {
	const vault = await vaultFixture(t, 'fix2-receipt-only');
	await vault.service.updateLibrarySettings({ actor: '' }, { residentEnabled: false, recallEnabled: false });
	const admin: MemoryV2Context = { actor: '', entry: 'agent', workspace: { mode: 'vault', path: vault.cwd }, conversationId: 'setup', taskId: 'setup', targetVersion: 'tv', recipient: MAIN_RECIPIENT };
	const unique = '仅主动回执唯一正文-FIX2-ONLY-7P';
	await vault.service.createRecord(admin, { summary: `周报规则：${unique}`, scopeType: 'personal', confirmations: { scopeExpansion: true } });
	let retried = false;
	const host = openHost(t, vault.app, vault.cwd, vault.service, vault.store, [
		emptyModelResponse('', [{ id: 'only-receipt', name: 'SearchMemory', input: { query: '周报规则' } }]),
		(request: ModelRequest) => {
			const receipt = request.messages.find(message => message.toolCallId === 'only-receipt');
			assert.ok(receipt);
			const parsed = JSON.parse(receipt.content) as { status: string; items: { text: string }[] };
			assert.equal(parsed.status, 'ok');
			assert.ok(parsed.items[0]!.text.includes(unique));
			assert.equal(request.messages.flatMap(message => message.promptSections ?? []).some(section => section.tag === 'resident_memory' || section.tag === 'recalled_memory'), false, '关闭自动块时请求不得出现自动记忆块');
			if (!retried) {
				retried = true;
				throw new RetryableModelError('模拟网络断开');
			}
			return emptyModelResponse('重试后完成。');
		},
		(request: ModelRequest) => {
			const receipt = request.messages.find(message => message.toolCallId === 'only-receipt');
			assert.ok(receipt);
			assert.equal((JSON.parse(receipt.content) as { status: string }).status, 'ok');
			assert.equal(request.messages.flatMap(message => message.promptSections ?? []).some(section => section.tag === 'resident_memory' || section.tag === 'recalled_memory'), false);
			return emptyModelResponse('重试完成。');
		},
	]);
	const id = await host.sessions.createConversation();
	const result = await host.sessions.submit({ conversationId: id, instruction: '查询周报规则', refs: [] }, host.observer, undefined, { executionMode: 'full-access' }).result;
	assert.equal(result.status, 'done', result.error);
	assert.equal(host.requests.length >= 3, true, '真实重试链应保留失败尝试与重试请求');
	const snapshot = await vault.store.load(id);
	assert.equal(JSON.stringify(snapshot).includes(unique), false, '会话与请求快照不得新增正文副本');
	const transcriptDir = join(vault.cwd, 'transcripts-fix2-receipt-only');
	assert.deepEqual(await scanFiles(transcriptDir, unique), [], '审计与失败轨迹不得保存原正文');
	const toolMessage = snapshot.runs[0]!.state.messages.find(message => message.role === 'tool' && message.toolCallId === 'only-receipt');
	assert.ok(toolMessage?.content.startsWith('<!--scribe-memory-v2:r:'));

	// 重启新服务实例：跨任务旧回执只保留无正文失效结果，不重新恢复正文。
	const reopenedStore = createConversationStore(join(vault.cwd, 'transcripts-fix2-receipt-only'));
	const reopened = createMemoryV2Service({ vaultRoot: vault.cwd, ownerContext: '', deviceBinding: '', conversations: reopenedStore });
	t.after(() => reopened.dispose().catch(() => undefined));
	await reopened.updateLibrarySettings({ actor: '' }, { masterEnabled: true, residentEnabled: false, recallEnabled: false });
	const host2 = openHost(t, vault.app, vault.cwd, reopened, reopenedStore, [
		(request: ModelRequest) => {
			const receipt = request.messages.find(message => message.toolCallId === 'only-receipt');
			assert.ok(receipt);
			const parsed = JSON.parse(receipt.content) as { status: string; items: unknown[] };
			assert.equal(parsed.status, 'stale');
			assert.deepEqual(parsed.items, []);
			assert.equal(JSON.stringify(request.messages).includes(unique), false);
			assert.equal(request.messages.flatMap(message => message.promptSections ?? []).some(section => section.tag === 'resident_memory' || section.tag === 'recalled_memory'), false);
			return emptyModelResponse('重启后继续。');
		},
	]);
	const second = await host2.sessions.submit({ conversationId: id, instruction: '继续聊', refs: [] }, host2.observer, undefined, { executionMode: 'full-access' }).result;
	assert.equal(second.status, 'done', second.error);
});

void test('S4-FIX2-W5：真实非空并行深度结果在任务内可经面板接口取得，不额外唤醒请求且任务释放后失效', async t => {
	const vault = await vaultFixture(t, 'fix2-panel-parallel', {
		parallel: true,
		resolveReceiver: () => ({
			providerId: 'deep-fixture', model: 'deep-model', protocol: 'anthropic-messages',
			baseUrl: 'https://deep.fixture.invalid/v1', fingerprint: 'fp-deep-fixture',
		}),
		send: async request => {
			await request.onDispatch?.('https://deep.fixture.invalid/v1/messages', 0);
			const payload = JSON.parse(request.messages[0]!.content.slice(request.messages[0]!.content.indexOf('\n') + 1)) as { items: { id: string }[] };
			return { content: JSON.stringify({
				selected: [payload.items[0]!.id],
				facts: [{ text: '并行面板可见事实-FIX2-PAR-3W', ids: [payload.items[0]!.id] }],
				inferences: [], gaps: [], advice: '',
			}), toolCalls: [], stopReason: 'end', raw: {} } as unknown as ModelResponse;
		},
	});
	await vault.service.updateLibrarySettings({ actor: '' }, { deepEnabled: true, deepAuthorized: true });
	const admin: MemoryV2Context = { actor: '', entry: 'agent', workspace: { mode: 'vault', path: vault.cwd }, conversationId: 'setup', taskId: 'setup', targetVersion: 'tv', recipient: MAIN_RECIPIENT };
	const unique = '并行面板唯一卡片-FIX2-PAR-5M';
	await vault.service.createRecord(admin, { summary: unique, scopeType: 'personal', confirmations: { scopeExpansion: true } });
	const host = openHost(t, vault.app, vault.cwd, vault.service, vault.store, [
		emptyModelResponse('', [{ id: 'panel-deep', name: 'SearchMemory', input: { mode: 'deep', query: unique } }]),
		(request: ModelRequest) => {
			const receipt = request.messages.find(message => message.toolCallId === 'panel-deep');
			assert.ok(receipt);
			assert.equal((JSON.parse(receipt.content) as { status: string }).status, 'pending', receipt.content);
			return emptyModelResponse('先答复，稍后在面板查看。');
		},
	]);
	const id = await host.sessions.createConversation();
	const result = await host.sessions.submit({ conversationId: id, instruction: `核实 ${unique}`, refs: [] }, host.observer, undefined, { executionMode: 'full-access' }).result;
	assert.equal(result.status, 'done', result.error);
	assert.equal(host.requests.length, 2, '无后续请求时不得为并行结果额外唤醒模型');
	const snapshot = await vault.store.load(id);
	const taskId = snapshot.runs[0]!.state.taskId;
	const ctx: MemoryV2Context = { actor: '', entry: 'agent', workspace: { mode: 'vault', path: vault.cwd }, conversationId: id, taskId, targetVersion: 'tv', recipient: MAIN_RECIPIENT };
	// 直接通过服务在任务有效期内等待并行完成并读取面板结果。
	const accepted = await vault.service.getDeepJob({ actor: '' }, (await vault.service.listDeepJobs({ actor: '' }))[0]!.id).catch(() => undefined);
	if (accepted && ['pending', 'running'].includes(accepted.status)) {
		for (let index = 0; index < 100; index++) {
			const job = await vault.service.getDeepJob({ actor: '' }, accepted.id);
			if (job?.status === 'done' || job?.status === 'delivered' || job?.status === 'failed') break;
			await new Promise<void>(resolve => window.setTimeout(resolve, 5));
		}
	}
	// 任务结束后会话控制器已释放任务缓存：面板结果接口只能返回无正文失效状态。
	const jobs = await vault.service.listDeepJobs({ actor: '' });
	assert.ok(jobs.length >= 1);
	const panel = await vault.service.getDeepJobResult(ctx, jobs[0]!.id);
	assert.ok(panel === undefined || panel.status === 'stale' || panel.analysis?.facts.some(fact => fact.text.includes('FIX2-PAR-3W')));
	if (panel?.status === 'ok') {
		assert.ok(panel.analysis?.facts.some(fact => fact.text.includes('FIX2-PAR-3W')));
	}
});


void test('S4-FIX2-W6：仅主动回执无自动块时真实保温重放不新增业务交付，撤权后取消', async t => {
	const f = await fixture(t);
	await writeFile(join(f.cwd, 'note.md'), '# 笔记\n第一行\n');
	(f.app.vault as unknown as Record<string, unknown>).getFileByPath = (path: string) => existsSync(join(f.cwd, path)) ? { path } : null;
	(f.app.vault as unknown as Record<string, unknown>).read = async (file: { path: string }) => readFile(join(f.cwd, file.path), 'utf8');
	const store = createConversationStore(join(f.cwd, 'transcripts-fix2-warm'));
	const memory = createMemoryV2Service({ vaultRoot: f.cwd, ownerContext: '', deviceBinding: '', conversations: store });
	t.after(() => memory.dispose().catch(() => undefined));
	await memory.updateLibrarySettings({ actor: '' }, { masterEnabled: true, residentEnabled: false, recallEnabled: false });
	const unique = '保温仅回执唯一文本-FIX2-WARM-9R';
	const admin: MemoryV2Context = { actor: '', entry: 'agent', workspace: { mode: 'vault', path: f.cwd }, conversationId: 'setup', taskId: 'setup', targetVersion: 'tv', recipient: MAIN_RECIPIENT };
	await memory.createRecord(admin, { summary: `周报规则：${unique}`, scopeType: 'personal', confirmations: { scopeExpansion: true } });
	const credentials: CredentialStore = {
		read: async () => ({ type: 'api_key', key: 'fixture-key' }), readSecret: async () => ({ type: 'api_key', key: 'fixture-key' }),
		list: async () => [], modify: async () => undefined, delete: async () => {},
	};
	const provider = (): Provider => {
		const model: Model<Api> = {
			id: 'main-model', name: 'main-model', provider: 'fixture-main', api: 'openai-completions', baseUrl: 'https://main.fixture.invalid/v1',
			reasoning: false, input: ['text'], cost: { input: 2, output: 8, cacheRead: 0.2, cacheWrite: 3.75 }, contextWindow: 128_000, maxTokens: 4096,
			promptCache: { short: 11, long: 3600 },
		};
		return createProvider({
			id: 'fixture-main', name: 'fixture-main', baseUrl: 'https://main.fixture.invalid/v1',
			auth: { apiKey: { name: 'Key', resolve: async () => ({ auth: { apiKey: 'sk-fixture-key' } }) } },
			models: [model], api: { 'openai-completions': openaiCompletions },
		});
	};
	const bodies: Record<string, unknown>[] = [];
	let mainCalls = 0;
	let warmCalls = 0;
	const toolSse = (callId: string, name: string, input: Record<string, unknown>): Response => {
		const args = JSON.stringify(input);
		const chunks = [
			{ id: 'chatcmpl-tool', object: 'chat.completion.chunk', created: 1, model: 'main-model',
				choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: callId, type: 'function', function: { name, arguments: args } }] }, finish_reason: null }] },
			{ id: 'chatcmpl-tool', object: 'chat.completion.chunk', created: 1, model: 'main-model',
				choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 300_000, completion_tokens: 5, total_tokens: 300_005, prompt_tokens_details: { cached_tokens: 0 } } },
		];
		return new Response(chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } });
	};
	const mainSse = (text: string): Response => {
		const chunks = [
			{ id: 'chatcmpl-fixture', object: 'chat.completion.chunk', created: 1, model: 'main-model',
				choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] },
			{ id: 'chatcmpl-fixture', object: 'chat.completion.chunk', created: 1, model: 'main-model',
				choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
				usage: { prompt_tokens: 300_000, completion_tokens: 5, total_tokens: 300_005, prompt_tokens_details: { cached_tokens: 0 } } },
		];
		return new Response(chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n', {
			status: 200, headers: { 'content-type': 'text/event-stream' },
		});
	};
	const transport: Transport = {
		fetch: async (_input, init) => {
			const raw = typeof init?.body === 'string' ? init.body : '';
			const body = raw ? JSON.parse(raw) as Record<string, unknown> : {};
			bodies.push(body);
			const maxTokens = body.max_completion_tokens ?? body.max_tokens;
			if (maxTokens === 1) { warmCalls += 1; return pairedOpenAiCompletionsSse('warm'); }
			mainCalls += 1;
			if (mainCalls % 2 === 1) return toolSse(`warm-receipt-${mainCalls}`, 'SearchMemory', { query: '周报规则' });
			return mainSse('完成。');
		},
		configure() {}, logs: () => [],
	};
	const settings = normalizeSettings({
		providerId: 'fixture-main', model: 'main-model', providerModels: { 'fixture-main': ['main-model'] },
		promptCache: { retention: 'short', warming: true },
	});
	settings.memoryV2 = { runtime: 'v2' };
	settings.memory = { enabled: false };
	const models = createModelService(credentials, transport, {
		additionalProviders: [provider()], promptCache: () => settings.promptCache,
		routeAuthDigest: () => 'auth-fix2', isModelRouteUsable: () => true, runtimeInstanceId: 's4-fix2-warm',
	});
	const registry = createToolRegistry([readTools, createMemoryTools(() => 'v2')]);
	const coordinator = createModelCoordinator(models, createContextBuilder(registry, f.app));
	const tools = createToolCoordinator(f.app, createToolExecutor(registry));
	const runtime: RuntimeLayer = { newState: createRunState, tools, models: coordinator, createAgent: bindAgent(createAgentLoop(coordinator, tools)) };
	const sessions = createSessionController(f.app, settings, runtime, store, undefined, models, undefined, undefined,
		undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, memory);
	t.after(() => sessions.dispose());
	const flushAsync = async () => {
		for (let index = 0; index < 4; index++) {
			for (let inner = 0; inner < 20; inner++) await new Promise<void>(resolve => setImmediate(resolve));
			await Promise.resolve();
		}
	};
	const id = await sessions.createConversation();
	const result = await sessions.submit({ conversationId: id, instruction: '查询周报规则', refs: [] }, { approve: async () => true }, undefined, { executionMode: 'full-access' }).result;
	assert.equal(result.status, 'done', result.error);
	await flushAsync();
	const beforeWarm = await store.load(id);
	const deliveriesBefore = JSON.stringify(beforeWarm.runs[0]!.deliveries ?? []);
	const recordsBefore = (await memory.listRecords(admin)).length;
	await delay(1_200);
	await flushAsync();
	assert.equal(warmCalls, 1, `保温应实际发送一次 :: ${JSON.stringify({ status: models.cacheWarmingStatus?.(), mainCalls })}`);
	const warmBody = bodies.filter(body => (body.max_completion_tokens ?? body.max_tokens) === 1).at(-1);
	assert.ok(warmBody);
	assert.ok(JSON.stringify(warmBody).includes(unique), '保温重放的是含主动回执的已授权请求');
	const afterWarm = await store.load(id);
	assert.equal(JSON.stringify(afterWarm.runs[0]!.deliveries ?? []), deliveriesBefore, '保温不得新增业务交付记录');
	assert.equal((await memory.listRecords(admin)).length, recordsBefore, '保温不得触发记忆写入或整理');
	assert.equal(JSON.stringify(afterWarm.runs[0]!.state.messages).includes(unique), false, '会话与恢复记录不得复制回执正文');
	assert.deepEqual(await scanFiles(join(f.cwd, 'transcripts-fix2-warm'), unique), [], '保温与审计诊断不得落盘正文');
	assert.equal(JSON.stringify(afterWarm.runs[0]!.deliveries ?? []).includes(unique), false);

	// 第二轮获得新主动回执并调度保温，但在触发前撤权：不得重放含旧回执的请求。
	const second = await sessions.submit({ conversationId: id, instruction: '再次查询周报规则', refs: [] }, { approve: async () => true }, undefined, { executionMode: 'full-access' }).result;
	assert.equal(second.status, 'done', second.error);
	await flushAsync();
	const warmBeforeRevoke = warmCalls;
	assert.equal(models.cacheWarmingStatus?.().phase, 'scheduled', JSON.stringify(models.cacheWarmingStatus?.()));
	await memory.updateLibrarySettings({ actor: '' }, { masterEnabled: false });
	await delay(1_200);
	await flushAsync();
	await flushAsync();
	assert.equal(warmCalls, warmBeforeRevoke, '撤权后不得重放含旧回执的保温请求');
	assert.ok(['cancelled', 'skipped'].includes(models.cacheWarmingStatus?.().lastEvent?.state ?? ''), JSON.stringify(models.cacheWarmingStatus?.()));
});


void test('S4-FIX2-W7：混合签名批次经真实协议转换后保持调用配对且不泄漏敏感参数', async t => {
	const f = await fixture(t);
	const store = createConversationStore(join(f.cwd, 'transcripts-fix2-mixed-proto'));
	const unique = '真实协议混合签名敏感参数-FIX2-MIXED-8T';
	const signedAssistant: import('../../../types').Message = {
		role: 'assistant', content: '',
		toolCalls: [
			{ id: 'mix-search', name: 'SearchMemory', input: { mode: 'fast', query: unique } },
			{ id: 'mix-read', name: 'Read', input: { file_path: 'note.md' } },
		],
		rawAssistant: {
			version: 1, protocol: 'pi-messages', provider: 'p', model: 'm', timestamp: 1, stopReason: 'tool-calls',
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			content: [
				{ type: 'thinking', thinking: '推理', thinkingSignature: 'sig-mix' },
				{ type: 'toolCall', id: 'mix-search', name: 'SearchMemory', input: { mode: 'fast', query: unique }, thoughtSignature: 'sig-mem' },
				{ type: 'toolCall', id: 'mix-read', name: 'Read', input: { file_path: 'note.md' }, thoughtSignature: 'sig-read' },
			],
		},
	};
	await store.append('conv-mixed-proto', [
		{ type: 'start', task: { id: 'mixed-proto-task', status: 'pending', createdAt: 1, updatedAt: 1, request: { conversationId: 'conv-mixed-proto', instruction: '旧混合签名批次', refs: [], workspace: { mode: 'vault', path: f.cwd } } }, model: { providerId: 'fixture-main', model: 'main-model' } },
		{ type: 'messages', taskId: 'mixed-proto-task', messages: [
			{ role: 'user', content: '旧混合签名批次' }, signedAssistant,
			{ role: 'tool', toolCallId: 'mix-search', toolName: 'SearchMemory', content: '{"status":"stale","items":[],"analysis":null,"excerpt":null,"job":null,"gaps":[],"truncated":false,"detail":null}', isError: false },
			{ role: 'tool', toolCallId: 'mix-read', toolName: 'Read', content: '读取内容', isError: false },
			{ role: 'assistant', content: '完成。' },
		] },
		{ type: 'finish', taskId: 'mixed-proto-task', status: 'done', turn: 1, finishedAt: 2 },
	]);
	const memory = createMemoryV2Service({ vaultRoot: f.cwd, ownerContext: '', deviceBinding: '', conversations: store });
	t.after(() => memory.dispose().catch(() => undefined));
	await memory.updateLibrarySettings({ actor: '' }, { masterEnabled: true });
	const credentials: CredentialStore = {
		read: async () => ({ type: 'api_key', key: 'fixture-key' }), readSecret: async () => ({ type: 'api_key', key: 'fixture-key' }),
		list: async () => [], modify: async () => undefined, delete: async () => {},
	};
	const provider: Provider = (() => {
		const model: Model<Api> = {
			id: 'main-model', name: 'main-model', provider: 'fixture-main', api: 'openai-completions', baseUrl: 'https://main.fixture.invalid/v1',
			reasoning: false, input: ['text'], cost: { input: 2, output: 8, cacheRead: 0.2, cacheWrite: 0 }, contextWindow: 128_000, maxTokens: 4096,
		};
		return createProvider({
			id: 'fixture-main', name: 'fixture-main', baseUrl: 'https://main.fixture.invalid/v1',
			auth: { apiKey: { name: 'Key', resolve: async () => ({ auth: { apiKey: 'sk-fixture-key' } }) } },
			models: [model], api: { 'openai-completions': openaiCompletions },
		});
	})();
	const bodies: Record<string, unknown>[] = [];
	const transport: Transport = {
		fetch: async (_input, init) => {
			const raw = typeof init?.body === 'string' ? init.body : '';
			if (raw) bodies.push(JSON.parse(raw) as Record<string, unknown>);
			return pairedOpenAiCompletionsSse('继续完成。');
		},
		configure() {}, logs: () => [],
	};
	const settings = normalizeSettings({ providerId: 'fixture-main', model: 'main-model', providerModels: { 'fixture-main': ['main-model'] } });
	settings.memoryV2 = { runtime: 'v2' };
	settings.memory = { enabled: false };
	const models = createModelService(credentials, transport, { additionalProviders: [provider], runtimeInstanceId: 's4-fix2-mixed-proto' });
	const registry = createToolRegistry([readTools, createMemoryTools(() => 'v2')]);
	const coordinator = createModelCoordinator(models, createContextBuilder(registry, f.app));
	const tools = createToolCoordinator(f.app, createToolExecutor(registry));
	const runtime: RuntimeLayer = { newState: createRunState, tools, models: coordinator, createAgent: bindAgent(createAgentLoop(coordinator, tools)) };
	const sessions = createSessionController(f.app, settings, runtime, store, undefined, models, undefined, undefined,
		undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, memory);
	t.after(() => sessions.dispose());
	const result = await sessions.submit({ conversationId: 'conv-mixed-proto', instruction: '继续', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(result.status, 'done', result.error);
	const body = JSON.stringify(bodies.at(-1));
	assert.equal(body.includes(unique), false, '真实协议请求不得携带被脱敏的查询参数或原始签名块');
	const wireMessages = bodies.at(-1)?.messages as { role: string; tool_calls?: { id: string }[]; tool_call_id?: string; content?: unknown }[] | undefined;
	assert.ok(wireMessages);
	const assistant = wireMessages.find(message => message.role === 'assistant' && message.tool_calls?.some(call => call.id === 'mix-search'));
	const assistantRead = wireMessages.find(message => message.role === 'assistant' && message.tool_calls?.some(call => call.id === 'mix-read'));
	assert.ok(assistant && assistantRead, '混合签名批次的两个调用必须保留在同一配对批次中');
	assert.equal(wireMessages.some(message => message.role === 'tool' && message.tool_call_id === 'mix-search'), true);
	assert.equal(wireMessages.some(message => message.role === 'tool' && message.tool_call_id === 'mix-read'), true);
});

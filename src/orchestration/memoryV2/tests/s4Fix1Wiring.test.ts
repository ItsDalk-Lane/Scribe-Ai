import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { App } from 'obsidian';
import type { ModelRequest, ModelResponse, ModelStream, RunObserver, RuntimeLayer, ToolApproval, ToolContext, ToolDefinition } from '../../../types';
import { createContextBuilder } from '../../context/contextBuilder';
import { createSessionController } from '../../sessionController';
import { normalizeSettings } from '../../settings/defaults';
import { createConversationStore } from '../../storage/conversationStore';
import { createTask } from '../../taskManager';
import { createToolRegistry } from '../../../tools';
import { createToolExecutor } from '../../../tools/executor';
import { createMemoryTools } from '../../../tools/memoryTools';
import { searchMemoryV2 } from '../../../tools/memoryV2Tools';
import { readTools } from '../../../tools/readTools';
import { deferredTools } from '../../../tools/deferredTools';
import { createRequestToolScope } from '../../../tools/toolScope';
import { planToolWindow, toolDeclarationHardLimit } from '../../../tools/toolWindow';
import { emptyModelResponse, fakeStream, fixture } from '../../../runtime/tests/agentFixture';
import { createAgentLoop } from '../../../runtime/agentLoop';
import { bindAgent } from '../../../runtime/createAgent';
import { createModelCoordinator } from '../../../runtime/modelCoordinator';
import { createRunState } from '../../../runtime/runState';
import { createToolCoordinator } from '../../../runtime/toolCoordinator';
import { makeService } from './fixtures';
import { createMemoryV2Service, type MemoryV2Service } from '../service';
import type { MemoryV2Context } from '../types';
import { validateSearchResultShape } from '../toolContract';
import { sanitizeMessageMemoryArgs } from '../sanitize';
import { createRunSummarizer } from '../../context/runSummary';
import { createReadDelivery } from '../../../runtime/readDelivery';
import type { SavedMemoryV2Receipt, SavedMemoryV2ReceiptsDelivery } from '../toolReceipts';
import { createProvider, type Api, type Model, type Provider } from '@earendil-works/pi-ai';
import * as openaiCompletions from '@earendil-works/pi-ai/api/openai-completions';
import { createModelService } from '../../../communication/providers';
import { pairedOpenAiCompletionsSse } from '../../../runtime/tests/pairedRestartFixture';
import type { CredentialStore, Transport } from '../../../types';

const ADDRESS = 'https://model.test/v1/chat';
const MAIN_RECIPIENT = { providerId: 'provider-fixture', model: 'model-fixture', protocol: 'openai-completions', baseUrl: 'https://model.example/v1', fingerprint: 'fp-fixture' };
const DEEP_RECEIVER = {
	providerId: 'deep-fixture', model: 'deep-model', protocol: 'anthropic-messages',
	baseUrl: 'https://deep.fixture.invalid/v1', fingerprint: 'fp-deep-fixture',
};

type Step = string | ModelResponse | ((request: ModelRequest, index: number) => ModelResponse | Promise<ModelResponse>);

function openHost(t: TestContext, app: App, cwd: string, memory: MemoryV2Service, store: ReturnType<typeof createConversationStore>, steps: Step[], options: {
	approvals?: ToolApproval[];
	contextLimits?: () => { contextWindow: number; maxTokens: number };
	modules?: Parameters<typeof createToolRegistry>[0];
	onApprove?: (approval: ToolApproval) => boolean | Promise<boolean>;
	failBeforeDispatch?: number;
} = {}) {
	const settings = normalizeSettings(null);
	settings.providerId = 'test-provider'; settings.model = 'test-model';
	settings.memoryV2 = { runtime: 'v2' }; settings.memory = { enabled: false };
	const registry = createToolRegistry(options.modules ?? [readTools, createMemoryTools(() => 'v2')]);
	const requests: ModelRequest[] = [];
	const queue = [...steps];
	let attempts = 0;
	const stream = (request: ModelRequest): ModelStream => {
		const response = Promise.resolve().then(async () => {
			const attempt = attempts++;
			await request.beforeSend?.(ADDRESS);
			if (options.failBeforeDispatch === attempt) throw new Error('模拟发送前失败');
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
		contextLimits: options.contextLimits ?? (() => ({ contextWindow: 128_000, maxTokens: 8_192 })),
	}, createContextBuilder(registry, app));
	const tools = createToolCoordinator(app, createToolExecutor(registry));
	const runtime: RuntimeLayer = { newState: createRunState, tools, models: coordinator, createAgent: bindAgent(createAgentLoop(coordinator, tools)) };
	const models = {
		...coordinator,
		modelConnection: (providerId: string, model: string) => ({ api: 'openai-completions', baseUrl: 'https://model.test/v1', providerId, model, source: 'configured' as const }),
	} as never;
	const sessions = createSessionController(app, settings, runtime, store, undefined, models, undefined, undefined,
		undefined, undefined, undefined, undefined, undefined, undefined, undefined, memory);
	t.after(() => { sessions.dispose(); });
	const observer: RunObserver = {
		approve: async (approval) => {
			options.approvals?.push(approval);
			return options.onApprove ? await options.onApprove(approval) : true;
		},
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
	await service.updateLibrarySettings({ actor: '' }, { masterEnabled: true, deepEnabled: deepOptions !== undefined, deepAuthorized: deepOptions !== undefined, residentBudgetTokens: 20_000, recallBudgetTokens: 20_000, recallLimit: 10 });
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

function deepResponse(content: string): ModelResponse {
	return { content, toolCalls: [], stopReason: 'end', raw: {} as never };
}

void test('S4-FIX1-W1：真实工具执行器的深度外发权限、审批材料与发送地址核对', async t => {
	const f = await fixture(t);
	const store = createConversationStore(join(f.cwd, 'transcripts-fix1-w1'));
	let deepCalls = 0;
	const deepOptions = {
		resolveReceiver: () => DEEP_RECEIVER,
		limits: { taskLimit: 5, dailyLimit: 10, monthlyLimit: 10 },
		send: async (request: ModelRequest) => {
			deepCalls += 1;
			await request.beforeSend?.('https://deep.fixture.invalid/v1/messages');
			await request.onDispatch?.('https://deep.fixture.invalid/v1/messages', 0);
			return deepResponse(JSON.stringify({ selected: [], facts: [], inferences: [], gaps: ['无'], advice: '' }));
		},
	};
	const service = makeService(t, f.cwd, { ownerContext: '', deviceBinding: '', conversations: store, deep: deepOptions });
	await service.updateLibrarySettings({ actor: '' }, { masterEnabled: true, deepEnabled: true, deepAuthorized: true });
	const unique = '虚构查询唯一文本-FIX1-DEEP-TOOL-77Q';
	const task = createTask({ conversationId: 'conv-tool', instruction: '核实外发周报规则', refs: [], workspace: { mode: 'vault', path: f.cwd } });
	const memCtx: MemoryV2Context = {
		actor: '', entry: 'agent', workspace: { mode: 'vault', path: f.cwd }, conversationId: 'conv-tool', taskId: task.id,
		targetVersion: 'tv-tool', recipient: MAIN_RECIPIENT,
	};
	await service.createRecord(memCtx, { summary: `外发周报只列风险 ${unique}`, scopeType: 'personal', confirmations: { scopeExpansion: true } });
	const grant = await service.captureGrant({ actor: '' }, {
		request: { conversationId: 'conv-tool', instruction: '核实外发周报规则', refs: [] }, entry: 'agent', capturedBy: 'submit',
		recipient: MAIN_RECIPIENT, workspace: memCtx.workspace!, taskId: task.id, targetVersion: 'tv-tool', deepAuthorized: true, deepRecipient: DEEP_RECEIVER,
	});
	task.request.memoryV2Grant = grant;
	const registry = createToolRegistry([() => [searchMemoryV2]]);
	const executor = createToolExecutor(registry);
	const makeCtx = (canSend: () => boolean, onApprove?: () => Promise<boolean> | boolean) => {
		const approvals: ToolApproval[] = [];
		const records: import('../../../types').ApprovalRecord[] = [];
		const audits: import('../../../types').ConversationAudit[] = [];
		const ctx: ToolContext = {
			app: f.app, cwd: f.cwd, signal: new AbortController().signal, task,
			permissions: { canRead: () => true, canWrite: () => false, canCallTool: () => true, canSendOutbound: canSend },
			memoryV2: { service, context: memCtx },
			memoryV2Access: { query: true, write: true, deep: true, entry: 'agent', userTexts: ['核实外发周报规则'], steeringTexts: [], resultBudgetTokens: 4_000 },
			readFiles: new Map(), readDelivery: createReadDelivery(),
			approve: async approval => { approvals.push(approval); return onApprove ? await onApprove() : true; },
			recordApproval: async row => { records.push(row); }, recordAudit: async row => { audits.push(row); },
		};
		return { ctx, approvals, records, audits };
	};
	const call = { id: 'deep-call-1', name: 'SearchMemory', input: { mode: 'deep', query: unique } };
	// 1) 外发权限起初为假：不审批、不调用深度模型。
	const deniedCtx = makeCtx(() => false);
	const deniedResult = await executor.execute(call, deniedCtx.ctx);
	assert.equal(deniedCtx.approvals.length, 0);
	assert.equal(deepCalls, 0);
	assert.equal((JSON.parse(deniedResult.content) as { status: string }).status, 'denied');
	// 2) 审批时权限变为假：运行阶段拒绝，不调用模型。
	let allowDuringApproval = true;
	const changedCtx = makeCtx(() => allowDuringApproval, () => { allowDuringApproval = false; return true; });
	const changedResult = await executor.execute(call, changedCtx.ctx);
	assert.equal(deepCalls, 0);
	assert.equal((JSON.parse(changedResult.content) as { status: string }).status, 'denied');
	// 3) 正常审批：展示接收地址、材料类别、费用与限额；审批记录和工具审计不含查询原文。
	const normalCtx = makeCtx(() => true);
	const normalResult = await executor.execute(call, normalCtx.ctx);
	assert.equal(deepCalls, 1, normalResult.content);
	assert.equal(normalCtx.approvals.length, 1);
	const approval = normalCtx.approvals[0]!;
	assert.equal(approval.kind, 'memory-deep');
	assert.match(approval.target ?? '', /deep\.fixture\.invalid\/v1/u);
	assert.match(approval.reason ?? '', /记忆卡片/u);
	assert.match(approval.reason ?? '', /未获原文转交许可/u);
	assert.match(approval.reason ?? '', /Token/u);
	assert.match(approval.reason ?? '', /每日/u);
	assert.match(approval.after ?? '', /材料：/u);
	assert.equal(JSON.stringify(approval).includes(unique), false, '审批展示不得包含查询原文');
	assert.equal(JSON.stringify(normalCtx.records).includes(unique), false, '审批记录不得保存查询原文');
	assert.equal(JSON.stringify(normalCtx.audits).includes(unique), false, '工具审计不得保存查询原文');
	// 4) 审批期间新增卡片：材料摘要变化，必须拒绝且不调用模型。
	const mutateCtx = makeCtx(() => true, async () => {
		await service.createRecord(memCtx, { summary: `新增卡片 ${unique}`, scopeType: 'personal', confirmations: { scopeExpansion: true } });
		return true;
	});
	const mutated = await executor.execute({ ...call, id: 'deep-call-2' }, mutateCtx.ctx);
	assert.equal(deepCalls, 1, '审批期间新加卡片未经重新确认不得外发');
	assert.equal((JSON.parse(mutated.content) as { status: string }).status, 'stale');
	// 5) 审批期间接收方指纹变化：摘要绑定接收方，拒绝发送。
	let receiver = { ...DEEP_RECEIVER };
	const switchable = makeService(t, f.cwd, {
		ownerContext: '', deviceBinding: '', conversations: store,
		deep: { ...deepOptions, resolveReceiver: () => receiver },
	});
	t.after(() => switchable.dispose().catch(() => undefined));
	await switchable.updateLibrarySettings({ actor: '' }, { masterEnabled: true, deepEnabled: true, deepAuthorized: true });
	const task2 = createTask({ conversationId: 'conv-tool', instruction: '核实', refs: [], workspace: { mode: 'vault', path: f.cwd } });
	const memCtx2: MemoryV2Context = { ...memCtx, taskId: task2.id, targetVersion: 'tv-tool2' };
	await switchable.createRecord(memCtx2, { summary: `外发周报只列风险 ${unique}`, scopeType: 'personal', confirmations: { scopeExpansion: true } });
	const grant2 = await switchable.captureGrant({ actor: '' }, {
		request: { conversationId: 'conv-tool', instruction: '核实', refs: [] }, entry: 'agent', capturedBy: 'submit',
		recipient: MAIN_RECIPIENT, workspace: memCtx2.workspace!, taskId: task2.id, targetVersion: 'tv-tool2', deepAuthorized: true, deepRecipient: DEEP_RECEIVER,
	});
	task2.request.memoryV2Grant = grant2;
	const switchCtx = makeCtx(() => true, () => { receiver = { ...DEEP_RECEIVER, fingerprint: 'fp-changed' }; return true; });
	switchCtx.ctx.task = task2; switchCtx.ctx.memoryV2 = { service: switchable, context: memCtx2 };
	const beforeSwitchCalls = deepCalls;
	const switchResult = await executor.execute({ ...call, id: 'deep-call-3' }, switchCtx.ctx);
	assert.equal(deepCalls, beforeSwitchCalls, '接收方变化不得沿用旧审批');
	assert.ok(['stale', 'denied', 'unavailable'].includes((JSON.parse(switchResult.content) as { status: string }).status));
	// 6) 真实 OpenAI 适配器：授权 /v1 的连接地址换成 /v1-other 不得派发。
	const credentials: CredentialStore = {
		read: async () => ({ type: 'api_key', key: 'fixture-key' }),
		readSecret: async () => ({ type: 'api_key', key: 'fixture-key' }),
		list: async () => [], modify: async () => undefined, delete: async () => {},
	};
	let fetchCalls = 0;
	const providerModel = (providerId: string, modelId: string, baseUrl: string): Provider => {
		const model: Model<Api> = {
			id: modelId, name: modelId, provider: providerId, api: 'openai-completions', baseUrl,
			reasoning: false, input: ['text'], cost: { input: 2, output: 8, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000, maxTokens: 4096,
		};
		return createProvider({
			id: providerId, name: providerId, baseUrl,
			auth: { apiKey: { name: 'Key', resolve: async () => ({ auth: { apiKey: 'sk-fixture-key' } }) } },
			models: [model], api: { 'openai-completions': openaiCompletions },
		});
	};
	const transport: Transport = {
		fetch: async () => { fetchCalls += 1; return pairedOpenAiCompletionsSse('{}'); },
		configure() {}, logs: () => [],
	};
	const protocolProvider = providerModel('fixture-deep', 'deep-model', 'https://deep.fixture.invalid/v1-other');
	const models = createModelService(credentials, transport, { additionalProviders: [protocolProvider], runtimeInstanceId: 'fix1-path' });
	const protocolMem = createMemoryV2Service({
		vaultRoot: f.cwd, ownerContext: '', deviceBinding: '', conversations: store,
		deep: {
			resolveReceiver: () => ({ providerId: 'fixture-deep', model: 'deep-model', protocol: 'openai-completions', baseUrl: 'https://deep.fixture.invalid/v1', fingerprint: 'fp-path' }),
			send: (request, onUsage) => models.send(request, onUsage),
		},
	});
	t.after(() => protocolMem.dispose().catch(() => undefined));
	await protocolMem.updateLibrarySettings({ actor: '' }, { masterEnabled: true, deepEnabled: true, deepAuthorized: true });
	const pathTask = createTask({ conversationId: 'conv-path', instruction: '核实', refs: [], workspace: { mode: 'vault', path: f.cwd } });
	const pathCtx: MemoryV2Context = { actor: '', entry: 'agent', workspace: { mode: 'vault', path: f.cwd }, conversationId: 'conv-path', taskId: pathTask.id, targetVersion: 'tv-path', recipient: MAIN_RECIPIENT };
	await protocolMem.createRecord(pathCtx, { summary: '外发周报只列风险。', scopeType: 'personal', confirmations: { scopeExpansion: true } });
	const pathGrant = await protocolMem.captureGrant({ actor: '' }, {
		request: { conversationId: 'conv-path', instruction: '核实', refs: [] }, entry: 'agent', capturedBy: 'submit',
		recipient: MAIN_RECIPIENT, workspace: pathCtx.workspace!, taskId: pathTask.id, targetVersion: 'tv-path',
		deepAuthorized: true, deepRecipient: { providerId: 'fixture-deep', model: 'deep-model', protocol: 'openai-completions', baseUrl: 'https://deep.fixture.invalid/v1', fingerprint: 'fp-path' },
	});
	const pathResult = await protocolMem.search(pathCtx, { mode: 'deep', query: '外发周报' }, { grant: pathGrant, instruction: '核实' });
	assert.ok(['stale', 'unavailable', 'denied'].includes(pathResult.status));
	assert.equal(fetchCalls, 0, '/v1-other 不是已授权的 /v1 路径，不得派发');
});

void test('S4-FIX1-W2：同步深度不重复进尾块、不标并行交付；并行结果只交付一次且 pending 不变 stale', async t => {
	// 同步深度：回执与尾块不重复，任务不得标记并行已交付。
	const syncVault = await vaultFixture(t, 'fix1-sync', {
		resolveReceiver: () => DEEP_RECEIVER,
		send: async request => {
			await request.onDispatch?.('https://deep.fixture.invalid/v1/messages', 0);
			const payload = JSON.parse(request.messages[0]!.content.slice(request.messages[0]!.content.indexOf('\n') + 1)) as { items: { id: string }[] };
			return deepResponse(JSON.stringify({ selected: [payload.items[0]!.id], facts: [{ text: '同步依据', ids: [payload.items[0]!.id] }], inferences: [], gaps: [], advice: '' }));
		},
	});
	await syncVault.service.updateLibrarySettings({ actor: '' }, { deepEnabled: true, deepAuthorized: true });
	const admin: MemoryV2Context = { actor: '', entry: 'agent', workspace: { mode: 'vault', path: syncVault.cwd }, conversationId: 'setup', taskId: 'setup', targetVersion: 'tv', recipient: MAIN_RECIPIENT };
	const syncUnique = '归档核验唯一卡片 FIX1-SYNC-91KZ';
	await syncVault.service.createRecord(admin, { summary: syncUnique, scopeType: 'personal', confirmations: { scopeExpansion: true } });
	const syncHost = openHost(t, syncVault.app, syncVault.cwd, syncVault.service, syncVault.store, [
		emptyModelResponse('', [{ id: 'deep-sync-1', name: 'SearchMemory', input: { mode: 'deep', query: syncUnique } }]),
		(request: ModelRequest) => {
			const receipt = request.messages.find(message => message.toolCallId === 'deep-sync-1');
			assert.ok(receipt);
			const parsed = JSON.parse(receipt.content) as { status: string; items: { text: string }[] };
			assert.equal(parsed.status, 'ok');
			assert.ok(parsed.items[0]!.text.includes(syncUnique));
			const recalled = request.messages.flatMap(message => message.promptSections ?? []).filter(section => section.tag === 'recalled_memory');
			assert.equal(recalled.some(section => section.text.includes(syncUnique)), false, '同步结果不得同时出现在动态块');
			return emptyModelResponse('', [{ id: 'read-1', name: 'Read', input: { file_path: 'note.md' } }]);
		},
		(request: ModelRequest) => {
			const read1 = request.messages.find(message => message.toolCallId === 'read-1'); assert.equal(read1?.isError, false, `第一次读取应正常：${read1?.content}`);
			const recalled = request.messages.flatMap(message => message.promptSections ?? []).filter(section => section.tag === 'recalled_memory');
			assert.equal(recalled.some(section => section.text.includes(syncUnique)), false, '第二次读取尾块不得出现同步卡片');
			return emptyModelResponse('', [{ id: 'read-2', name: 'Read', input: { file_path: 'note.md' } }]);
		},
		(request: ModelRequest) => {
			const read2 = request.messages.find(message => message.toolCallId === 'read-2'); assert.equal(read2?.isError, false, `第二次读取应正常：${read2?.content}`);
			const recalled = request.messages.flatMap(message => message.promptSections ?? []).filter(section => section.tag === 'recalled_memory');
			assert.equal(recalled.some(section => section.text.includes(syncUnique)), false, '第三次读取尾块不得出现同步卡片');
			return emptyModelResponse('同步完成。');
		},
	]);
	const syncId = await syncHost.sessions.createConversation();
	const syncResult = await syncHost.sessions.submit({ conversationId: syncId, instruction: '继续处理', refs: [] }, syncHost.observer, undefined, { executionMode: 'full-access' }).result;
	assert.equal(syncResult.status, 'done', syncResult.error);
	const jobs = await syncVault.service.listDeepJobs(admin);
	assert.equal(jobs.length, 1);
	assert.equal(jobs[0]!.status, 'done', '同步任务不得被标记为并行已交付');
	assert.equal(jobs[0]!.deliveredAt, undefined);

	// 并行深度：同一卡片只在下一已有请求尾块出现一次，后续普通往返不继承，pending 回执不变 stale。
	const parVault = await vaultFixture(t, 'fix1-par', {
		parallel: true,
		resolveReceiver: () => DEEP_RECEIVER,
		send: async request => {
			await request.onDispatch?.('https://deep.fixture.invalid/v1/messages', 0);
			const payload = JSON.parse(request.messages[0]!.content.slice(request.messages[0]!.content.indexOf('\n') + 1)) as { items: { id: string }[] };
			return deepResponse(JSON.stringify({ selected: [payload.items[0]!.id], facts: [{ text: '并行依据', ids: [payload.items[0]!.id] }], inferences: [], gaps: [], advice: '' }));
		},
	});
	await parVault.service.updateLibrarySettings({ actor: '' }, { deepEnabled: true, deepAuthorized: true });
	const parAdmin: MemoryV2Context = { ...admin, workspace: { mode: 'vault', path: parVault.cwd } };
	const parUnique = '归档核验并行卡片 FIX1-PAR-42MN';
	await parVault.service.createRecord(parAdmin, { summary: parUnique, scopeType: 'personal', confirmations: { scopeExpansion: true } });
	let recalledSeen = 0;
	const parHost = openHost(t, parVault.app, parVault.cwd, parVault.service, parVault.store, [
		emptyModelResponse('', [{ id: 'deep-par-1', name: 'SearchMemory', input: { mode: 'deep', query: parUnique } }]),
		(request: ModelRequest) => {
			const receipt = request.messages.find(message => message.toolCallId === 'deep-par-1');
			assert.ok(receipt);
			assert.equal((JSON.parse(receipt.content) as { status: string }).status, 'pending');
			const recalled = request.messages.flatMap(message => message.promptSections ?? []).filter(section => section.tag === 'recalled_memory');
			if (recalled.some(section => section.text.includes(parUnique))) recalledSeen += 1;
			return emptyModelResponse('', [{ id: 'par-read-1', name: 'Read', input: { file_path: 'note.md' } }]);
		},
		(request: ModelRequest) => {
			const receipt = request.messages.find(message => message.toolCallId === 'deep-par-1');
			assert.ok(receipt);
			assert.equal((JSON.parse(receipt.content) as { status: string }).status, 'pending', '已交付的并行受理回执不得变为 stale');
			const recalled = request.messages.flatMap(message => message.promptSections ?? []).filter(section => section.tag === 'recalled_memory');
			if (recalled.some(section => section.text.includes(parUnique))) recalledSeen += 1;
			return emptyModelResponse('', [{ id: 'par-read-2', name: 'Read', input: { file_path: 'note.md' } }]);
		},
		(request: ModelRequest) => {
			const receipt = request.messages.find(message => message.toolCallId === 'deep-par-1');
			assert.ok(receipt);
			const parsed = JSON.parse(receipt.content) as { status: string; items: unknown[] };
			assert.equal(parsed.status, 'pending');
			assert.deepEqual(parsed.items, []);
			const recalled = request.messages.flatMap(message => message.promptSections ?? []).filter(section => section.tag === 'recalled_memory');
			const hasUnique = recalled.some(section => section.text.includes(parUnique));
			if (hasUnique) recalledSeen += 1;
			assert.equal(hasUnique, false, '下一次普通往返不得继承并行深度增量');
			return emptyModelResponse('并行完成。');
		},
	]);
	const parId = await parHost.sessions.createConversation();
	const parResult = await parHost.sessions.submit({ conversationId: parId, instruction: '继续处理', refs: [] }, parHost.observer, undefined, { executionMode: 'full-access' }).result;
	assert.equal(parResult.status, 'done', parResult.error);
	assert.ok(recalledSeen <= 1, `同一并行卡片最多交付一次，实际 ${recalledSeen}`);
	const parJobs = await parVault.service.listDeepJobs(parAdmin);
	assert.equal(parJobs.length, 1);
	assert.equal(parJobs[0]!.status, 'delivered');
});

void test('S4-FIX1-W3：敏感工具参数不进入会话、审计、审批与撤权后历史，摘要排除写入回执', async t => {
	const vault = await vaultFixture(t, 'fix1-sanitize', {
		resolveReceiver: () => DEEP_RECEIVER,
		send: async request => {
			await request.onDispatch?.('https://deep.fixture.invalid/v1/messages', 0);
			return deepResponse(JSON.stringify({ selected: [], facts: [], inferences: [], gaps: ['无'], advice: '' }));
		},
	});
	await vault.service.updateLibrarySettings({ actor: '' }, { deepEnabled: true, deepAuthorized: true });
	const admin: MemoryV2Context = { actor: '', entry: 'agent', workspace: { mode: 'vault', path: vault.cwd }, conversationId: 'setup', taskId: 'setup', targetVersion: 'tv', recipient: MAIN_RECIPIENT };
	const unique = '唯一敏感工具参数文本-FIX1-SAN-63TW';
	await vault.service.createRecord(admin, { summary: `周报规则：${unique}`, scopeType: 'personal', confirmations: { scopeExpansion: true } });
	const approvals: ToolApproval[] = [];
	const host = openHost(t, vault.app, vault.cwd, vault.service, vault.store, [
		emptyModelResponse('', [
			{ id: 'deep-san-1', name: 'SearchMemory', input: { mode: 'deep', query: unique } },
			{ id: 'write-san-1', name: 'WriteMemory', input: { action: 'remember', quote: unique, text: unique } },
		]),
		(request: ModelRequest) => {
			for (const id of ['deep-san-1', 'write-san-1']) assert.ok(request.messages.find(message => message.toolCallId === id));
			return emptyModelResponse('完成。');
		},
	], { approvals, onApprove: async () => { await new Promise(resolve => window.setTimeout(resolve, 10)); return true; } });
	const id = await host.sessions.createConversation();
	const result = await host.sessions.submit({ conversationId: id, instruction: '查询并记住规则', refs: [] }, host.observer, undefined, { executionMode: 'full-access' }).result;
	assert.equal(result.status, 'done', result.error);
	assert.equal(approvals.length, 1);
	assert.equal(JSON.stringify(approvals).includes(unique), false, '审批展示不得含查询原文');
	const snapshot = await vault.store.load(id);
	assert.equal(JSON.stringify(snapshot).includes(unique), false, '会话记录、工具审计与审批记录不得保存原文');
	const transcriptDir = join(vault.cwd, 'transcripts-fix1-sanitize');
	assert.deepEqual(await scanFiles(transcriptDir, unique), [], '隔离会话文件不得残留敏感参数');
	// 关闭记忆后的下一轮仍不得把助手工具调用参数原文发给模型。
	await vault.service.updateLibrarySettings({ actor: '' }, { masterEnabled: false });
	const nextHost = openHost(t, vault.app, vault.cwd, vault.service, vault.store, [
		(request: ModelRequest) => {
			assert.equal(JSON.stringify(request.messages).includes(unique), false, '关闭记忆后历史消息不得携带旧工具参数原文');
			return emptyModelResponse('继续。');
		},
	]);
	const next = await nextHost.sessions.submit({ conversationId: id, instruction: '继续聊', refs: [] }, nextHost.observer, undefined, { executionMode: 'full-access' }).result;
	assert.equal(next.status, 'done', next.error);
	// 混合签名批次：整批协议块被丢弃，调用参数脱敏且配对保持；普通调用参数不变。
	const signedAssistant: import('../../../types').Message = {
		role: 'assistant', content: '',
		toolCalls: [
			{ id: 'call-mem', name: 'SearchMemory', input: { mode: 'fast', query: unique } },
			{ id: 'call-read', name: 'Read', input: { file_path: 'note.md' } },
		],
		rawAssistant: {
			version: 1, protocol: 'pi-messages', provider: 'p', model: 'm', timestamp: 1, stopReason: 'tool-calls',
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			content: [
				{ type: 'thinking', thinking: '推理', thinkingSignature: 'sig-1' },
				{ type: 'toolCall', id: 'call-mem', name: 'SearchMemory', input: { mode: 'fast', query: unique }, thoughtSignature: 'sig-mem' },
				{ type: 'toolCall', id: 'call-read', name: 'Read', input: { file_path: 'note.md' }, thoughtSignature: 'sig-read' },
			],
		},
	};
	const sanitized = sanitizeMessageMemoryArgs(signedAssistant);
	assert.equal(sanitized.rawAssistant, undefined, '含签名混合批次不得保留被改写的原始协议块');
	assert.equal(sanitized.toolCalls?.length, 2, '工具调用配对必须完整保留');
	assert.equal(JSON.stringify(sanitized).includes(unique), false);
	assert.deepEqual(sanitized.toolCalls?.[1]?.input, { file_path: 'note.md' }, '非记忆工具参数保持原样');
	// 压缩摘要排除写入回执。
	const summaryCtx = {
		task: { id: 't', request: { instruction: '整理记录' }, status: 'running' } as never,
		signal: new AbortController().signal,
		taskContext: {},
	} as unknown as Parameters<typeof createRunSummarizer>[0];
	let savedText = '';
	const compact = createRunSummarizer(summaryCtx, async summary => { savedText = summary.text; });
	const messages: import('../../../types').Message[] = [
		{ role: 'user', content: '整理记录' },
		{ role: 'assistant', content: '', toolCalls: [{ id: 'w1', name: 'WriteMemory', input: { action: 'remember', quote: unique, text: unique } }] },
		{ role: 'tool', toolCallId: 'w1', toolName: 'WriteMemory', content: `<!--scribe-memory-v2:w:${'w_'.padStart(26, 'a')}-->`, isError: false },
		{ role: 'assistant', content: '完成' },
	];
	await compact.summarize(messages, 4, 2000);
	assert.equal(savedText.includes('WriteMemory'), false);
	assert.equal(savedText.includes('scribe-memory-v2'), false);
	assert.equal(savedText.includes(unique), false);
});

void test('S4-FIX1-W4：小窗口真实组装按完整证据组裁减回执并保存实际交付引用', async t => {
	for (const contextWindow of [12288, 16384]) {
		const vault = await vaultFixture(t, `fix1-window-${contextWindow}`);
		const admin: MemoryV2Context = { actor: '', entry: 'agent', workspace: { mode: 'vault', path: vault.cwd }, conversationId: 'setup', taskId: 'setup', targetVersion: 'tv', recipient: MAIN_RECIPIENT };
		for (let index = 0; index < 20; index++) {
			const tail = '风险清单核对项'.repeat(30);
			const summary = `批量窗口规则${String(index).padStart(2, '0')}：${tail}`.slice(0, 215);
			await vault.service.createRecord(admin, { summary, scopeType: 'personal', confirmations: { scopeExpansion: true } });
		}
		let captured: { ids: string[]; parsedStatus: string } | undefined;
		const host = openHost(t, vault.app, vault.cwd, vault.service, vault.store, [
			emptyModelResponse('', [{ id: 'window-search', name: 'SearchMemory', input: { query: '批量窗口规则', limit: 20 } }]),
			(request: ModelRequest) => {
				const receipt = request.messages.find(message => message.toolCallId === 'window-search');
				assert.ok(receipt, `contextWindow=${contextWindow} 回执必须存在`);
				let parsed: unknown;
				try { parsed = JSON.parse(receipt.content); } catch { assert.fail('小窗口回执必须是合法 JSON，不能截成省略文字'); }
				assert.equal(validateSearchResultShape(parsed), true, '小窗口回执必须通过完整结果校验');
				const result = parsed as { status: string; items: { id: string }[]; truncated: boolean };
				assert.equal(result.status, 'ok');
				captured = { ids: result.items.map(item => item.id), parsedStatus: result.status };
				assert.ok(result.items.length >= 1 && result.items.length <= 20);
				assert.equal(receipt.content.includes('tool output shortened'), false);
				assert.equal(result.truncated, result.items.length < 20);
				const sentJson = JSON.stringify(request);
				const keptTexts = new Set(result.items.map(item => (item as { text?: string }).text ?? ''));
				for (let index = 0; index < 20; index++) {
					const tail = '风险清单核对项'.repeat(30);
					const summary = `批量窗口规则${String(index).padStart(2, '0')}：${tail}`.slice(0, 215);
					if (!keptTexts.has(summary)) assert.equal(sentJson.includes(summary), false, '请求不得携带被裁掉的卡片全文');
				}
				return emptyModelResponse('窗口完成。');
			},
		], { contextLimits: () => ({ contextWindow, maxTokens: 1024 }), modules: [createMemoryTools(() => 'v2')] });
		const id = await host.sessions.createConversation();
		const result = await host.sessions.submit({ conversationId: id, instruction: '整理批量窗口规则', refs: [] }, host.observer, undefined, { executionMode: 'full-access' }).result;
		assert.equal(result.status, 'done', `contextWindow=${contextWindow}: ${result.error}`);
		const snapshot = await vault.store.load(id);
		const deliveries = (snapshot.runs[0]!.deliveries ?? []).filter((item): item is SavedMemoryV2ReceiptsDelivery => item.kind === 'memory-v2-receipts');
		assert.ok(deliveries.length >= 1);
		const receipts = deliveries.flatMap(part => part.receipts).filter(receipt => receipt.tool === 'SearchMemory');
		assert.equal(receipts.length, 1);
		const descriptor = receipts[0] as Extract<SavedMemoryV2Receipt, { tool: 'SearchMemory' }>;
		assert.ok(descriptor.items.length >= 1 && descriptor.items.length <= 20);
		assert.equal(captured?.parsedStatus, 'ok');
		assert.deepEqual(descriptor.items.map(item => item.alias), captured?.ids, '保存的交付引用必须与最终实际发出的卡片一致');
		// 再次请求读取时保存的引用与实际发出的卡片一致。
		const reopenedStore = createConversationStore(join(vault.cwd, `transcripts-fix1-window-${contextWindow}`));
		const reopened = createMemoryV2Service({ vaultRoot: vault.cwd, ownerContext: '', deviceBinding: '', conversations: reopenedStore });
		t.after(() => reopened.dispose().catch(() => undefined));
		const host2 = openHost(t, vault.app, vault.cwd, reopened, reopenedStore, [
			(request: ModelRequest) => {
				const receipt = request.messages.find(message => message.toolCallId === 'window-search');
				if (!receipt) {
					assert.equal(contextWindow,12288,'较大窗口应保留失效回执');
					assert.ok(!request.messages.some(m=>m.toolCalls?.some(call=>call.id==='window-search')),'不能只留下孤立调用');
				} else {
					const parsed = JSON.parse(receipt.content) as {status:string};
					assert.equal(parsed.status,'stale');
				}
				return emptyModelResponse('继续。');
			},
		], { contextLimits: () => ({ contextWindow, maxTokens: 1024 }), modules: [createMemoryTools(() => 'v2')] });
		const next = await host2.sessions.submit({ conversationId: id, instruction: '继续', refs: [] }, host2.observer, undefined, { executionMode: 'full-access' }).result;
		assert.equal(next.status, 'done', next.error);
		assert.ok(captured);
	}
});

void test('S4-FIX1-W5：工具硬上限优先保留控制与固定工具，超出按优先级裁减；不可用与未声明调用均拒绝', async t => {
	const protectedNames = ['SubmitPlan', 'ReportGoal', 'SearchMemory', 'WriteMemory'];
	const specs = [
		...protectedNames.map(name => ({ name, description: name, inputSchema: { type: 'object', properties: {}, additionalProperties: false } })),
		...Array.from({ length: 140 }, (_, index) => ({
			name: `Extra${index}`, description: `extra ${index}`, inputSchema: { type: 'object', properties: {}, additionalProperties: false },
		})),
	];
	const candidates = new Map(specs.map(spec => [spec.name, { spec }]));
	const names = specs.map(spec => spec.name);
	const plan = planToolWindow({
		mode: 'flat', surface: 'default', reset: true, softLimit: 200,
		initialNames: names, keepNames: names, alwaysNames: protectedNames, requiredNames: protectedNames,
		protectedNames, turnAnchor: 'start', discoveries: [], candidates,
	});
	assert.equal(toolDeclarationHardLimit, 128);
	assert.equal(plan.requestTools.length, 128);
	assert.equal(plan.active.length, 128);
	assert.equal(plan.unavailable, undefined);
	for (const name of protectedNames) assert.ok(plan.requestTools.some(tool => tool.name === name), `控制工具 ${name} 必须优先保留`);
	const keptNames = new Set(plan.requestTools.map(tool => tool.name));
	const dropped = specs.filter(spec => !keptNames.has(spec.name)).map(spec => spec.name);
	assert.equal(dropped.length, specs.length - 128);
	assert.equal(dropped.some(name => protectedNames.includes(name)), false, '控制工具不得被裁掉');
	// 必要控制工具本身超过硬上限：明确不可用，不声明任何工具。
	const tooManyProtected = planToolWindow({
		mode: 'flat', surface: 'default', reset: true, softLimit: 200,
		initialNames: names, keepNames: names, alwaysNames: protectedNames, requiredNames: protectedNames,
		protectedNames: names, turnAnchor: 'start', discoveries: [], candidates,
	});
	assert.equal(tooManyProtected.unavailable, true);
	assert.deepEqual(tooManyProtected.requestTools, []);
	assert.deepEqual(tooManyProtected.active, []);
	// 非聚焦模式下未声明的直接调用也被拒绝。
	const vault = await vaultFixture(t, 'fix1-undeclared');
	const host = openHost(t, vault.app, vault.cwd, vault.service, vault.store, [
		emptyModelResponse('', [{ id: 'ghost-1', name: 'GhostTool', input: { x: 1 } }]),
		(request: ModelRequest) => {
			const ghost = request.messages.find(message => message.toolCallId === 'ghost-1');
			assert.ok(ghost);
			assert.equal(ghost.isError, true);
			assert.match(ghost.content, /not offered in the current request/u);
			return emptyModelResponse('完成。');
		},
	]);
	const id = await host.sessions.createConversation();
	const result = await host.sessions.submit({ conversationId: id, instruction: '整理一下', refs: [] }, host.observer, undefined, { executionMode: 'full-access' }).result;
	assert.equal(result.status, 'done', result.error);
	// 被硬上限裁掉的工具在执行前复核中被拒绝（直接与经按需通道的间接调用）。
	const tool = (name: string): ToolDefinition => ({ name, description: name, inputSchema: { type: 'object', properties: {}, additionalProperties: false }, isReadOnly: true, effects: [], prepare: () => ({ run: () => 'ok' }) });
	let directRegistry!: ReturnType<typeof createToolRegistry>;
	directRegistry = createToolRegistry([() => [tool('Alpha'), tool('ListConversations')], deferredTools(() => directRegistry.all())]);
	const directExecutor = createToolExecutor(directRegistry);
	const directCtx: ToolContext = {
		app: vault.app, cwd: vault.cwd, signal: new AbortController().signal, task: createTask({ conversationId: 'conv-allow', instruction: '检查', refs: [] }),
		permissions: { canRead: () => true, canWrite: () => true, canCallTool: () => true, canSendOutbound: () => true },
		readFiles: new Map(), readDelivery: createReadDelivery(), toolScope: createRequestToolScope({ direct: ['call_tool', 'Alpha'] }),
		conversationTools: { allows: () => true, prepare: () => ({ independent: true, run: () => 'ok' }) },
	};
	assert.equal((await directExecutor.execute({ id: 'a', name: 'Alpha', input: {} }, directCtx)).isError, false);
	const directRejected = await directExecutor.execute({ id: 'b', name: 'ListConversations', input: {} }, directCtx);
	assert.equal(directRejected.isError, true);
	assert.match(directRejected.content, /not offered in the current request/u);
	const indirectRejected = await directExecutor.execute({ id: 'c', name: 'call_tool', input: { name: 'ListConversations', arguments: {}, intent: '检查' } }, directCtx);
	assert.equal(indirectRejected.isError, true);
	assert.match(indirectRejected.content, /not offered in the current request/u);
});

void test('S4-FIX1-W6：未发出与无后续请求时不标记并行交付；关闭自动块时只保留主动回执', async t => {
	// 无后续请求：只发两次模型请求，并行结果不额外唤醒模型，也不标记已交付。
	const noNext = await vaultFixture(t, 'fix1-no-next', {
		parallel: true,
		resolveReceiver: () => DEEP_RECEIVER,
		send: async request => {
			await request.onDispatch?.('https://deep.fixture.invalid/v1/messages', 0);
			return deepResponse(JSON.stringify({ selected: [], facts: [], inferences: [], gaps: ['无'], advice: '' }));
		},
	});
	await noNext.service.updateLibrarySettings({ actor: '' }, { deepEnabled: true, deepAuthorized: true });
	const adminVault = { actor: '', entry: 'agent' as const, workspace: { mode: 'vault' as const, path: noNext.cwd }, conversationId: 'setup', taskId: 'setup', targetVersion: 'tv', recipient: MAIN_RECIPIENT };
	const uniqueA = '无后续并行唯一卡片 FIX1-NONEXT-10Q';
	await noNext.service.createRecord(adminVault, { summary: uniqueA, scopeType: 'personal', confirmations: { scopeExpansion: true } });
	const noNextHost = openHost(t, noNext.app, noNext.cwd, noNext.service, noNext.store, [
		emptyModelResponse('', [{ id: 'non-deep', name: 'SearchMemory', input: { mode: 'deep', query: uniqueA } }]),
		emptyModelResponse('直接回答。'),
	]);
	const noNextId = await noNextHost.sessions.createConversation();
	const noNextResult = await noNextHost.sessions.submit({ conversationId: noNextId, instruction: '继续处理', refs: [] }, noNextHost.observer, undefined, { executionMode: 'full-access' }).result;
	assert.equal(noNextResult.status, 'done', noNextResult.error);
	assert.equal(noNextHost.requests.length, 2, '无后续请求不得为并行结果额外发模型请求');
	const noNextJobs = await noNext.service.listDeepJobs(adminVault);
	assert.equal(noNextJobs.length, 1);
	assert.equal(noNextJobs[0]!.deliveredAt, undefined, '没有实际后续请求时不能标记已交付');
	// 请求未真实发出：不执行派发效果，不标记并行交付。
	const failed = await vaultFixture(t, 'fix1-unsent', {
		parallel: true,
		resolveReceiver: () => DEEP_RECEIVER,
		send: async request => {
			await request.onDispatch?.('https://deep.fixture.invalid/v1/messages', 0);
			const payload = JSON.parse(request.messages[0]!.content.slice(request.messages[0]!.content.indexOf('\n') + 1)) as { items: { id: string }[] };
			return deepResponse(JSON.stringify({ selected: [payload.items[0]!.id], facts: [{ text: '依据', ids: [payload.items[0]!.id] }], inferences: [], gaps: [], advice: '' }));
		},
	});
	await failed.service.updateLibrarySettings({ actor: '' }, { deepEnabled: true, deepAuthorized: true });
	const adminFailed = { ...adminVault, workspace: { mode: 'vault' as const, path: failed.cwd } };
	const uniqueB = '未发出并行唯一卡片 FIX1-UNSENT-28W';
	await failed.service.createRecord(adminFailed, { summary: uniqueB, scopeType: 'personal', confirmations: { scopeExpansion: true } });
	const failedHost = openHost(t, failed.app, failed.cwd, failed.service, failed.store, [
		emptyModelResponse('', [{ id: 'unsent-deep', name: 'SearchMemory', input: { mode: 'deep', query: uniqueB } }]),
		emptyModelResponse('不会到达。'),
	], { failBeforeDispatch: 1 });
	const failedId = await failedHost.sessions.createConversation();
	const failedResult = await failedHost.sessions.submit({ conversationId: failedId, instruction: '继续处理', refs: [] }, failedHost.observer, undefined, { executionMode: 'full-access' }).result;
	assert.equal(failedResult.status, 'failed');
	const failedJobs = await failed.service.listDeepJobs(adminFailed);
	assert.equal(failedJobs[0]!.deliveredAt, undefined, '请求未发出不得标记并行已交付');
	// 关闭自动块时仅主动查询回执可用，请求无自动记忆块且会话无正文副本。
	const closed = await vaultFixture(t, 'fix1-receipt-only');
	await closed.service.updateLibrarySettings({ actor: '' }, { residentEnabled: false, recallEnabled: false });
	const adminClosed = { ...adminVault, workspace: { mode: 'vault' as const, path: closed.cwd } };
	const uniqueC = '仅回执唯一文本 FIX1-RECEIPT-ONLY-61Z';
	await closed.service.createRecord(adminClosed, { summary: uniqueC, scopeType: 'personal', confirmations: { scopeExpansion: true } });
	const closedHost = openHost(t, closed.app, closed.cwd, closed.service, closed.store, [
		emptyModelResponse('', [{ id: 'receipt-only-1', name: 'SearchMemory', input: { query: uniqueC } }]),
		(request) => {
			const tool = request.messages.find(message => message.toolCallId === 'receipt-only-1');
			assert.ok(tool);
			const parsed = JSON.parse(tool.content) as { status: string; items: { text: string }[] };
			assert.equal(parsed.status, 'ok');
			assert.ok(parsed.items[0]!.text.includes(uniqueC));
			assert.equal(request.messages.flatMap(message => message.promptSections ?? []).some(section => section.tag === 'resident_memory' || section.tag === 'recalled_memory'), false);
			assert.equal(request.messages.some(message => message.residentMemory), false);
			return emptyModelResponse('完成。');
		},
	]);
	const closedId = await closedHost.sessions.createConversation();
	const closedResult = await closedHost.sessions.submit({ conversationId: closedId, instruction: '查询规则', refs: [] }, closedHost.observer, undefined, { executionMode: 'full-access' }).result;
	assert.equal(closedResult.status, 'done', closedResult.error);
	const snapshot = await closed.store.load(closedId);
	assert.equal(JSON.stringify(snapshot).includes(uniqueC), false, '会话只保留回执引用');
});

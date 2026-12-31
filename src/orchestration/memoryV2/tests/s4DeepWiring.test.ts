import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { App } from 'obsidian';
import type { ModelRequest, ModelResponse, ModelStream, RuntimeLayer } from '../../../types';
import { createContextBuilder } from '../../context/contextBuilder';
import { createSessionController } from '../../sessionController';
import { normalizeSettings } from '../../settings/defaults';
import { createConversationStore } from '../../storage/conversationStore';
import { createToolRegistry } from '../../../tools';
import { createToolExecutor } from '../../../tools/executor';
import { createMemoryTools } from '../../../tools/memoryTools';
import { readTools } from '../../../tools/readTools';
import { emptyModelResponse, fakeStream, fixture } from '../../../runtime/tests/agentFixture';
import { createAgentLoop } from '../../../runtime/agentLoop';
import { bindAgent } from '../../../runtime/createAgent';
import { createModelCoordinator } from '../../../runtime/modelCoordinator';
import { createRunState } from '../../../runtime/runState';
import { createToolCoordinator } from '../../../runtime/toolCoordinator';
import { makeService } from './fixtures';
import { createMemoryV2Service, type MemoryV2Service } from '../service';
import type { MemoryV2Context } from '../types';
import type { RunObserver, ToolApproval } from '../../../types';
import { DEEP_SYSTEM_PROMPT } from '../toolContract';
import type { MemoryV2RecipientBinding } from '../types';

const ADDRESS = 'https://model.test/v1/chat';
const MAIN_RECIPIENT = { providerId: 'provider-fixture', model: 'model-fixture', protocol: 'openai-completions', baseUrl: 'https://model.example/v1', fingerprint: 'fp-fixture' };
const DEEP_RECEIVER: MemoryV2RecipientBinding = {
	providerId: 'deep-fixture', model: 'deep-model', protocol: 'anthropic-messages',
	baseUrl: 'https://deep.fixture.invalid/v1', fingerprint: 'fp-deep-fixture',
};

type Step = string | ModelResponse | ((request: ModelRequest) => ModelResponse | Promise<ModelResponse>);

function openHost(t: TestContext, app: App, cwd: string, memory: MemoryV2Service, store: ReturnType<typeof createConversationStore>,
	steps: Step[], approvals: { approve: ToolApproval[] }) {
	const settings = normalizeSettings(null);
	settings.providerId = 'test-provider';
	settings.model = 'test-model';
	settings.memoryV2 = { runtime: 'v2' };
	settings.memory = { enabled: false };
	const registry = createToolRegistry([readTools, createMemoryTools(() => 'v2')]);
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
				: typeof step === 'function' ? step(request) : step;
		});
		return {
			async *[Symbol.asyncIterator]() { yield* fakeStream(await response, request.signal); },
			result: () => response,
			cancel() {},
		};
	};
	const coordinator = createModelCoordinator({
		stream, tracksDispatch: true as const,
		contextLimits: () => ({ contextWindow: 128_000, maxTokens: 8_192 }),
	}, createContextBuilder(registry, app));
	const tools = createToolCoordinator(app, createToolExecutor(registry));
	const runtime: RuntimeLayer = { newState: createRunState, tools, models: coordinator, createAgent: bindAgent(createAgentLoop(coordinator, tools)) };
	const models = {
		...coordinator,
		modelConnection: (providerId: string, model: string) => ({
			api: 'openai-completions', baseUrl: 'https://model.test/v1', providerId, model, source: 'configured' as const,
		}),
	} as never;
	const sessions = createSessionController(app, settings, runtime, store, undefined, models, undefined, undefined,
		undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, memory);
	t.after(() => { sessions.dispose(); });
	const observer: RunObserver = {
		approve: async (approval) => { approvals.approve.push(approval); return true; },
	};
	return { requests, sessions, observer };
}

void test('S4-DEEP-WIRING 1：真实查询工具深度模式经独立审批与固定两段请求；回执正文不落会话，重启后安全变为失效回执', async t => {
	const f = await fixture(t);
	await writeFile(join(f.cwd, 'note.md'), '# 笔记\n第一行\n');
	(f.app.vault as unknown as Record<string, unknown>).getFileByPath = (path: string) => existsSync(join(f.cwd, path)) ? { path } : null;
	(f.app.vault as unknown as Record<string, unknown>).read = async (file: { path: string }) => readFile(join(f.cwd, file.path), 'utf8');
	const store = createConversationStore(join(f.cwd, 'transcripts-deep-wire'));
	const deepCalls: ModelRequest[] = [];
	const deepOptions = {
		resolveReceiver: () => DEEP_RECEIVER,
		send: async (request: ModelRequest): Promise<ModelResponse> => {
			deepCalls.push(request);
			await request.onDispatch?.('https://deep.fixture.invalid/v1/messages', 0);
			const payload = JSON.parse(request.messages[0]!.content.slice(request.messages[0]!.content.indexOf('\n') + 1)) as { items: { id: string; text: string }[] };
			return {
				content: JSON.stringify({
					selected: [payload.items[0]!.id],
					facts: [{ text: '外发周报只列风险。', ids: [payload.items[0]!.id] }],
					inferences: [], gaps: [], advice: '外发版本只保留风险。',
				}),
				toolCalls: [], stopReason: 'end', raw: {} as never,
			};
		},
	};
	const service = makeService(t, f.cwd, { ownerContext: '', deviceBinding: '', conversations: store, deep: deepOptions });
	await service.updateLibrarySettings({ actor: '' }, {
		masterEnabled: true, deepEnabled: true, deepAuthorized: true, residentBudgetTokens: 20_000, recallBudgetTokens: 20_000, recallLimit: 10,
	});
	const unique = '虚构深度记录唯一文本-S4-DEEP-88QX';
	const admin: MemoryV2Context = {
		actor: '', entry: 'agent', workspace: { mode: 'vault', path: f.cwd }, conversationId: 'setup', taskId: 'setup',
		targetVersion: 'tv-setup', recipient: MAIN_RECIPIENT,
	};
	await service.createRecord(admin, { summary: `外发周报只列风险：${unique}`, eventDate: '2026-06-08', scopeType: 'personal', confirmations: { scopeExpansion: true } });
	const approvals: { approve: ToolApproval[] } = { approve: [] };
	const host = openHost(t, f.app, f.cwd, service, store, [
		emptyModelResponse('', [{ id: 'deep-1', name: 'SearchMemory', input: { mode: 'deep', query: '外发周报只列风险' } }]),
		(request) => {
			const tool = request.messages.find(message => message.toolCallId === 'deep-1');
			assert.ok(tool);
			const parsed = JSON.parse(tool.content) as { status: string; items: { text: string; origin: string }[]; analysis: { facts: { text: string }[] } | null };
			assert.equal(parsed.status, 'ok');
			assert.equal(parsed.items[0]?.origin, '记忆');
			assert.ok(request.system?.includes('本轮不能跨会话查原话'));
			assert.ok(parsed.items[0].text.includes(unique));
			assert.equal(parsed.analysis?.facts[0]?.text, '外发周报只列风险。');
			assert.equal(request.containsMemoryEvidence, true);
			assert.equal(request.containsLocalEvidence, true);
			return emptyModelResponse('深度完成。');
		},
	], approvals);
	const id = await host.sessions.createConversation();
	const result = await host.sessions.submit({ conversationId: id, instruction: '核实外发周报规则', refs: [] }, host.observer, undefined, { executionMode: 'full-access' }).result;
	assert.equal(result.status, 'done', result.error);
	assert.equal(approvals.approve.length, 1, '深度模式必须有单独网络与费用审批');
	const approval = approvals.approve[0]!;
	assert.equal(approval.kind, 'memory-deep');
	assert.equal(approval.humanRequired, true);
	assert.match(approval.target ?? '', /deep-fixture/u);
	assert.equal(deepCalls.length, 1, '只调用一次独立深度模型');
	const deepRequest = deepCalls[0]!;
	assert.equal(deepRequest.system, DEEP_SYSTEM_PROMPT);
	assert.equal(deepRequest.maxTokens, 1500);
	assert.equal(deepRequest.temperature, 0);
	assert.deepEqual(deepRequest.tools, []);
	assert.equal(deepRequest.usageKind, 'memory-deep');
	const snapshot = await store.load(id);
	assert.equal(JSON.stringify(snapshot).includes(unique), false, '会话记录不得保存深度回执正文或分析');
	assert.ok(snapshot.runs[0]!.state.messages.some(message => message.role === 'tool' && message.toolCallId === 'deep-1' && message.content.startsWith('<!--scribe-memory-v2:r:')));
	// 真实重启（新服务实例、新会话控制器）：深度分析不在内存，按引用保持工具配对并返回无正文失效回执。
	const reopenedStore = createConversationStore(join(f.cwd, 'transcripts-deep-wire'));
	const reopened = createMemoryV2Service({ vaultRoot: f.cwd, ownerContext: '', deviceBinding: '', conversations: reopenedStore, deep: deepOptions });
	t.after(() => reopened.dispose().catch(() => undefined));
	const approvals2: { approve: ToolApproval[] } = { approve: [] };
	const host2 = openHost(t, f.app, f.cwd, reopened, reopenedStore, [
		(request) => {
			const tool = request.messages.find(message => message.toolCallId === 'deep-1');
			assert.ok(tool, '重启后仍须保留调用与回执配对');
			const parsed = JSON.parse(tool.content) as { status: string; items: unknown[] };
			assert.equal(parsed.status, 'stale');
			assert.deepEqual(parsed.items, []);
			assert.equal(tool.content.includes(unique), false);
			assert.equal(tool.content.includes('<!--scribe-memory-v2:'), false);
			return emptyModelResponse('继续。');
		},
	], approvals2);
	const second = await host2.sessions.submit({ conversationId: id, instruction: '继续聊', refs: [] }, host2.observer, undefined, { executionMode: 'full-access' }).result;
	assert.equal(second.status, 'done', second.error);
});

void test('S4-DEEP-WIRING 2：深度审批取消不调用模型；关闭尾块后并行深度改为同步回执', async t => {
	const f = await fixture(t);
	await writeFile(join(f.cwd, 'note.md'), '# 笔记\n第一行\n');
	(f.app.vault as unknown as Record<string, unknown>).getFileByPath = (path: string) => existsSync(join(f.cwd, path)) ? { path } : null;
	(f.app.vault as unknown as Record<string, unknown>).read = async (file: { path: string }) => readFile(join(f.cwd, file.path), 'utf8');
	const store = createConversationStore(join(f.cwd, 'transcripts-deep-cancel'));
	let deepCalls = 0;
	const service = makeService(t, f.cwd, {
		ownerContext: '', deviceBinding: '', conversations: store,
		deep: {
			resolveReceiver: () => DEEP_RECEIVER,
			parallel: true,
			send: async (request) => {
				deepCalls += 1;
				await request.onDispatch?.('https://deep.fixture.invalid/v1/messages', 0);
				const payload = JSON.parse(request.messages[0]!.content.slice(request.messages[0]!.content.indexOf('\n') + 1)) as { items: { id: string }[] };
				return { content: JSON.stringify({ selected: [payload.items[0]!.id], facts: [], inferences: [], gaps: [], advice: '' }), toolCalls: [], stopReason: 'end', raw: {} as never };
			},
		},
	});
	await service.updateLibrarySettings({ actor: '' }, { masterEnabled: true, deepEnabled: true, deepAuthorized: true });
	const admin: MemoryV2Context = { actor: '', entry: 'agent', workspace: { mode: 'vault', path: f.cwd }, conversationId: 'setup', taskId: 'setup', targetVersion: 'tv', recipient: MAIN_RECIPIENT };
	await service.createRecord(admin, { summary: '外发周报只列风险。', scopeType: 'personal', confirmations: { scopeExpansion: true } });
	// 审批被拒绝：返回框架拒绝，不发出深度模型请求。
	const settings = normalizeSettings(null);
	settings.providerId = 'test-provider'; settings.model = 'test-model'; settings.memoryV2 = { runtime: 'v2' }; settings.memory = { enabled: false };
	const registry = createToolRegistry([readTools, createMemoryTools(() => 'v2')]);
	const requests: ModelRequest[] = [];
	const queue: Step[] = [
		emptyModelResponse('', [{ id: 'deep-denied', name: 'SearchMemory', input: { mode: 'deep', query: '外发周报' } }]),
		(request) => {
			const tool = request.messages.find(message => message.toolCallId === 'deep-denied');
			assert.equal(tool?.isError, true, '审批拒绝必须返回拒绝回执且不能伪装为空命中');
			return emptyModelResponse('已取消。');
		},
	];
	const stream = (request: ModelRequest): ModelStream => {
		const response = Promise.resolve().then(async () => {
			await request.beforeSend?.(ADDRESS);
			await request.onDispatch?.(ADDRESS, 0);
			requests.push(request);
			const step = queue.shift();
			if (step === undefined) throw new Error('意外的模型请求');
			return typeof step === 'string' ? emptyModelResponse(step) : typeof step === 'function' ? step(request) : step;
		});
		return { async *[Symbol.asyncIterator]() { yield* fakeStream(await response, request.signal); }, result: () => response, cancel() {} };
	};
	const coordinator = createModelCoordinator({ stream, tracksDispatch: true as const, contextLimits: () => ({ contextWindow: 128_000, maxTokens: 8_192 }) }, createContextBuilder(registry, f.app));
	const tools = createToolCoordinator(f.app, createToolExecutor(registry));
	const runtime: RuntimeLayer = { newState: createRunState, tools, models: coordinator, createAgent: bindAgent(createAgentLoop(coordinator, tools)) };
	const models = { ...coordinator, modelConnection: (providerId: string, model: string) => ({ api: 'openai-completions', baseUrl: 'https://model.test/v1', providerId, model, source: 'configured' as const }) } as never;
	const sessions = createSessionController(f.app, settings, runtime, store, undefined, models, undefined, undefined,
		undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, service);
	t.after(() => sessions.dispose());
	const id = await sessions.createConversation();
	const deniedResult = await sessions.submit({ conversationId: id, instruction: '核实外发周报规则', refs: [] }, { approve: async () => false }, undefined, { executionMode: 'full-access' }).result;
	assert.equal(deniedResult.status, 'done', deniedResult.error);
	assert.equal(deepCalls, 0, '审批拒绝后不得调用深度模型');
	// 关闭快速召回尾块：即使配置并行也改走同步工具回执。
	await service.updateLibrarySettings({ actor: '' }, { recallEnabled: false });
	const host = openHost(t, f.app, f.cwd, service, store, [
		emptyModelResponse('', [{ id: 'deep-sync', name: 'SearchMemory', input: { mode: 'deep', query: '外发周报' } }]),
		(request) => {
			const tool = request.messages.find(message => message.toolCallId === 'deep-sync');
			const parsed = JSON.parse(tool!.content) as { status: string; items: unknown[] };
			assert.equal(parsed.status, 'ok', '关闭尾块后主动深度必须同步返回普通回执');
			assert.equal(parsed.items.length, 1);
			const recall = request.messages.flatMap(message => message.promptSections ?? []).filter(section => section.tag === 'recalled_memory');
			assert.equal(recall.length, 0);
			return emptyModelResponse('完成。');
		},
	], { approve: [] });
	const id2 = await host.sessions.createConversation();
	const syncResult = await host.sessions.submit({ conversationId: id2, instruction: '核实外发周报规则', refs: [] }, host.observer, undefined, { executionMode: 'full-access' }).result;
	assert.equal(syncResult.status, 'done', syncResult.error);
	assert.equal(deepCalls, 1);
});
void test('S4-DEEP-WIRING 3：并行深度结果只在下一次已有请求动态块交付一次，且不超出动态条数', async t => {
	const f = await fixture(t);
	await writeFile(join(f.cwd, 'note.md'), '# 笔记\n第一行\n');
	(f.app.vault as unknown as Record<string, unknown>).getFileByPath = (path: string) => existsSync(join(f.cwd, path)) ? { path } : null;
	(f.app.vault as unknown as Record<string, unknown>).read = async (file: { path: string }) => readFile(join(f.cwd, file.path), 'utf8');
	const store = createConversationStore(join(f.cwd, 'transcripts-deep-parallel'));
	const service = makeService(t, f.cwd, {
		ownerContext: '', deviceBinding: '', conversations: store,
		deep: {
			resolveReceiver: () => DEEP_RECEIVER,
			parallel: true,
			send: async (request) => {
				await request.onDispatch?.('https://deep.fixture.invalid/v1/messages', 0);
				const payload = JSON.parse(request.messages[0]!.content.slice(request.messages[0]!.content.indexOf('\n') + 1)) as { items: { id: string }[] };
				return { content: JSON.stringify({ selected: [payload.items[0]!.id], facts: [{ text: '分析结论不应进尾块', ids: [payload.items[0]!.id] }], inferences: [], gaps: [], advice: '建议' }), toolCalls: [], stopReason: 'end', raw: {} as never };
			},
		},
	});
	await service.updateLibrarySettings({ actor: '' }, { masterEnabled: true, deepEnabled: true, deepAuthorized: true, recallLimit: 10 });
	const admin: MemoryV2Context = { actor: '', entry: 'agent', workspace: { mode: 'vault', path: f.cwd }, conversationId: 'setup', taskId: 'setup', targetVersion: 'tv', recipient: MAIN_RECIPIENT };
	const unique = '外发周报只列风险 S4-PARALLEL-TAIL-62RT';
	await service.createRecord(admin, { summary: unique, scopeType: 'personal', confirmations: { scopeExpansion: true } });
	const approvals: { approve: ToolApproval[] } = { approve: [] };
	const host = openHost(t, f.app, f.cwd, service, store, [
		emptyModelResponse('', [{ id: 'deep-par', name: 'SearchMemory', input: { mode: 'deep', query: unique } }]),
		(request) => {
			const recall = request.messages.flatMap(message => message.promptSections ?? []).filter(section => section.tag === 'recalled_memory');
			assert.equal(recall.length, 1, '只存在一个动态块');
			assert.ok(recall[0]!.text.includes(unique), '并行结果在下一已有请求的尾块交付');
			assert.equal(recall[0]!.text.includes('分析结论不应进尾块'), false, '深度分析与建议不进入尾块');
			const tool = request.messages.find(message => message.toolCallId === 'deep-par');
			const parsed = JSON.parse(tool!.content) as { status: string; job: string | null };
			assert.equal(parsed.status, 'pending');
			assert.ok(parsed.job);
			return emptyModelResponse('完成。');
		},
	], approvals);
	const id = await host.sessions.createConversation();
	const result = await host.sessions.submit({ conversationId: id, instruction: '请分析当前问题', refs: [] }, host.observer, undefined, { executionMode: 'full-access' }).result;
	assert.equal(result.status, 'done', result.error);
	assert.equal(approvals.approve.length, 1);
	const jobs = await service.listDeepJobs(admin);
	assert.equal(jobs[0]?.status, 'delivered', '实际派发后才标记一次交付');
	assert.equal(JSON.stringify(store).includes('分析结论不应进尾块'), false);

	// 动态条数已满：超出的并行结果不挤掉已有选择，保留在任务面板。
	for (const step of ['准备','交付']) {
		await service.createRecord(admin, {summary:'项目甲当前进度：'+step+'阶段',scopeType:'personal',confirmations:{scopeExpansion:true}});
	}
	const other = '项目甲当前进度 S4-PARALLEL-FULL-19ZX';
	await service.createRecord(admin, { summary: other, scopeType: 'personal', confirmations: { scopeExpansion: true } });
	const host2 = openHost(t, f.app, f.cwd, service, store, [
		emptyModelResponse('', [{ id: 'deep-full', name: 'SearchMemory', input: { mode: 'deep', query: unique } }]),
		(request) => {
			const recall = request.messages.flatMap(message => message.promptSections ?? []).filter(section => section.tag === 'recalled_memory');
			const text = recall.map(section => section.text).join('\n');
			assert.equal(recall.length, 1);
			assert.ok(text.includes(other), '保留原有动态选择');
			assert.equal((JSON.parse(text) as {items:unknown[]}).items.length,3);
			assert.equal(text.includes(unique), false, '动态条数已满时不挤掉已有条目，也不重复');
			return emptyModelResponse('完成。');
		},
	], approvals);
	const id2 = await host2.sessions.createConversation();
	const result2 = await host2.sessions.submit({ conversationId: id2, instruction: '查看项目甲当前进度', refs: [] }, host2.observer, undefined, { executionMode: 'full-access' }).result;
	assert.equal(result2.status, 'done', result2.error);
	const jobs2 = await service.listDeepJobs(admin);
	assert.ok(jobs2.some(job => job.status === 'done' && job.deliveredAt === undefined), '无剩余条数的结果仍在任务面板等待，不伪装已交付');
});

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { App } from 'obsidian';
import type { ModelRequest, ModelResponse, ModelStream, RuntimeLayer, ScribeSettings, ToolModule } from '../../../types';
import { createContextBuilder } from '../../context/contextBuilder';
import { createSessionController } from '../../sessionController';
import { normalizeSettings } from '../../settings/defaults';
import { createConversationStore } from '../../storage/conversationStore';
import { createToolRegistry } from '../../../tools';
import { createToolExecutor } from '../../../tools/executor';
import { createMemoryTools } from '../../../tools/memoryTools';
import { readTools } from '../../../tools/readTools';
import { deferredTools } from '../../../tools/deferredTools';
import { sceneTools } from '../../../tools/toolVisibility';
import { emptyModelResponse, fakeStream, fixture } from '../../../runtime/tests/agentFixture';
import { createAgentLoop } from '../../../runtime/agentLoop';
import { bindAgent } from '../../../runtime/createAgent';
import { createModelCoordinator } from '../../../runtime/modelCoordinator';
import { createRunState } from '../../../runtime/runState';
import { createToolCoordinator } from '../../../runtime/toolCoordinator';
import { makeService } from './fixtures';
import type { MemoryV2Service } from '../service';
import { SEARCH_TOOL_DESCRIPTION, WRITE_TOOL_DESCRIPTION } from '../toolContract';
import type { MemoryV2SearchResult, MemoryV2WritePreview, MemoryV2WriteResult } from '../toolTypes';
import type { RunObserver, ToolDefinition } from '../../../types';

const ADDRESS = 'https://model.test/v1/chat';

type Step = string | ModelResponse | ((request: ModelRequest, index: number) => ModelResponse | Promise<ModelResponse>);

export interface S4HostOptions {
	steps: Step[];
	settings?: (settings: ScribeSettings) => void;
	modules?: ToolModule[];
	transport?: import('../../../tools/toolWindow').ToolTransport;
	onPreview?: (preview: MemoryV2WritePreview, actions: { confirm(): Promise<MemoryV2WriteResult>; cancel(): Promise<MemoryV2WriteResult> }) => void;
}

export function openS4Host(t: TestContext, app: App, cwd: string, memory: MemoryV2Service, store: ReturnType<typeof createConversationStore>, options: S4HostOptions) {
	const settings = normalizeSettings(null);
	settings.providerId = 'test-provider';
	settings.model = 'test-model';
	settings.memoryV2 = { runtime: 'v2' };
	settings.memory = { enabled: false };
	options.settings?.(settings);
	let registry!: ReturnType<typeof createToolRegistry>;
	registry = createToolRegistry(options.modules ?? [readTools, createMemoryTools(() => 'v2')]);
	const requests: ModelRequest[] = [];
	const steps = [...options.steps];
	const stream = (request: ModelRequest): ModelStream => {
		const response = Promise.resolve().then(async () => {
			await request.beforeSend?.(ADDRESS);
			await request.onTransmission?.(ADDRESS);
			await request.onDispatch?.(ADDRESS, 0);
			requests.push(request);
			const step = steps.shift();
			if (step === undefined) throw new Error('意外的模型请求');
			return typeof step === 'string' ? emptyModelResponse(step)
				: typeof step === 'function' ? step(request, requests.length - 1) : step;
		});
		return {
			async *[Symbol.asyncIterator]() { yield* fakeStream(await response, request.signal); },
			result: () => response,
			cancel() {},
		};
	};
	const coordinator = createModelCoordinator({
		stream, tracksDispatch: true as const,
		...(options.transport ? { toolTransport: () => options.transport! } : {}),
		contextLimits: () => ({ contextWindow: 128_000, maxTokens: 8_192 }),
	}, createContextBuilder(registry, app));
	const tools = createToolCoordinator(app, createToolExecutor(registry));
	const runtime: RuntimeLayer = {
		newState: createRunState, tools, models: coordinator,
		createAgent: bindAgent(createAgentLoop(coordinator, tools)),
	};
	const models = {
		...coordinator,
		modelConnection: (providerId: string, model: string) => ({
			api: 'openai-completions', baseUrl: 'https://model.test/v1', providerId, model, source: 'configured' as const,
		}),
	} as never;
	const sessions = createSessionController(app, settings, runtime, store, undefined, models, undefined, undefined,
		undefined, undefined, undefined, undefined, undefined, undefined, undefined, memory);
	t.after(() => { sessions.dispose(); });
	return { settings, requests, sessions, registry };
}

async function openVault(t: TestContext, suffix: string, deep?: Parameters<typeof makeService>[2]) {
	const f = await fixture(t);
	await writeFile(join(f.cwd, 'note.md'), '# 笔记\n第一行\n');
	(f.app.vault as unknown as Record<string, unknown>).getFileByPath = (path: string) => existsSync(join(f.cwd, path)) ? { path } : null;
	(f.app.vault as unknown as Record<string, unknown>).read = async (file: { path: string }) => readFile(join(f.cwd, file.path), 'utf8');
	const store = createConversationStore(join(f.cwd, 'transcripts-' + suffix));
	const service = makeService(t, f.cwd, { ownerContext: '', deviceBinding: '', conversations: store, ...(deep ?? {}) });
	await service.updateLibrarySettings({ actor: '' }, { masterEnabled: true, residentBudgetTokens: 20_000, recallBudgetTokens: 20_000, recallLimit: 10 });
	return { app: f.app, cwd: f.cwd, store, service };
}

function observerWith(extra: Partial<RunObserver> = {}): RunObserver {
	return { approve: extra.approve ?? (async () => true), ...extra };
}

void test('V2 真实主会话用统一的记忆工具查其他会话原话，下一轮只保存引用', async t => {
	const { app, cwd, store, service } = await openVault(t, 'originals', { authorizeSource: () => ({ allowed: true }) });
	await service.updateLibrarySettings({ actor: '' }, { historyEnabled: true });
	const unique = '墨松项目采用湖蓝色 S4-HISTORY-7824';
	const host = openS4Host(t, app, cwd, service, store, {
		settings(settings) { settings.memoryV2!.originalTextAuthorized = true; },
		steps: ['已收到。', request => {
			assert.ok(!request.tools.some(tool => tool.name === 'SearchLocal'));
			assert.ok(request.system?.includes('用 history 加关键词'));
			assert.ok(request.system?.includes('本轮不请求 deep'));
			assert.ok(!JSON.stringify(request.messages).includes(unique));
			return emptyModelResponse('', [{ id: 'original-1', name: 'SearchMemory', input: { mode: 'history', query: '墨松' } }]);
		}, '已查。'],
	});
	for (const instruction of [unique, '查找墨松项目的聊天原话。']) {
		const conversationId = await host.sessions.createConversation();
		const result = await host.sessions.submit({ conversationId, instruction, refs: [] }, observerWith(), undefined, { executionMode: 'full-access' }).result;
		assert.equal(result.status, 'done', result.error);
		if (instruction !== unique) {
			const snapshot = await store.load(conversationId);
			const tool = host.requests[2]?.messages.find(message => message.toolCallId === 'original-1');
			assert.ok(tool);
			assert.ok(tool.content.includes(unique), tool.content);
			const receipt = JSON.parse(tool.content) as MemoryV2SearchResult;
			assert.equal(receipt.items[0]?.origin, '用户原话');
			assert.ok(snapshot.runs[0]!.state.messages.some(m => m.role === 'tool' && m.content.startsWith('<!--scribe-memory-v2:r:')));
			assert.ok(!JSON.stringify(snapshot).includes(unique));
		}
	}
	assert.equal(host.requests.length, 3);
});

void test('S4-WIRING 1：主 Agent 首轮固定声明两项工具；标记正文只进请求不进会话，重启后按引用恢复', async t => {
	const { app, cwd, store, service } = await openVault(t, 'fixed');
	const unique = '虚构周报规则唯一文本-S4-FIXED-71KP';
	await service.createRecord({ actor: '', entry: 'agent', workspace: { mode: 'vault', path: cwd }, conversationId: 'setup', taskId: 'setup', targetVersion: 'tv' },
		{ summary: `周报先列风险：${unique}`, scopeType: 'personal', confirmations: { scopeExpansion: true } });
	const host = openS4Host(t, app, cwd, service, store, {
		steps: [
			(request) => {
				const names = request.tools.map(tool => tool.name);
				assert.ok(names.includes('SearchMemory') && names.includes('WriteMemory'), '首轮必须固定提供两项记忆工具');
				assert.equal('toolScope' in request, false, '内部工具范围及记忆授权原文不能跟随请求传给模型适配器');
				assert.equal('memoryV2Access' in request, false);
				assert.equal(request.tools.find(tool => tool.name === 'SearchMemory')?.description, SEARCH_TOOL_DESCRIPTION);
				assert.equal(request.tools.find(tool => tool.name === 'WriteMemory')?.description, WRITE_TOOL_DESCRIPTION);
				return emptyModelResponse('', [{ id: 'search-1', name: 'SearchMemory', input: { query: '周报' } }]);
			},
			(request) => {
				const tool = request.messages.find(message => message.role === 'tool' && message.toolCallId === 'search-1');
				assert.equal('toolScope' in request, false, '带记忆回执的下一轮也只交付已授权材料');
				assert.ok(tool, '第二次请求必须保留工具回执配对');
				const parsed = JSON.parse(tool.content) as { status: string; items: { text: string; origin: string }[] };
				assert.equal(parsed.status, 'ok');
				assert.ok(parsed.items.some(item => item.text.includes(unique)));
				assert.ok(parsed.items.every(item => item.origin === '记忆'));
				assert.equal(tool.content.startsWith('<!--scribe-memory-v2:'), false, '模型不能看到恢复占位符');
				return emptyModelResponse('已查。');
			},
		],
	});
	const id = await host.sessions.createConversation();
	const result = await host.sessions.submit({ conversationId: id, instruction: '查询记忆中的周报规则', refs: [] }, observerWith(), undefined, { executionMode: 'full-access' }).result;
	assert.equal(result.status, 'done', result.error);
	const snapshot = await store.load(id);
	const savedTool = snapshot.runs[0]!.state.messages.find(message => message.role === 'tool' && message.toolCallId === 'search-1');
	assert.ok(savedTool?.content.startsWith('<!--scribe-memory-v2:r:'), '会话只保存引用标记');
	assert.equal(JSON.stringify(snapshot).includes(unique), false, '会话存储不得出现记忆正文');
	assert.ok(snapshot.runs[0]!.deliveries?.some(delivery => delivery.kind === 'memory-v2-receipts'), '交付记录保存引用与版本');
	assert.equal(JSON.stringify(snapshot.runs[0]!.deliveries).includes(unique), false);
	// 重启：同会话下一任务仍固定声明两项工具，并按引用恢复历史回执。
	const restarted = openS4Host(t, app, cwd, service, store, {
		steps: [
			(request) => {
				const names = request.tools.map(tool => tool.name);
				assert.ok(names.includes('SearchMemory') && names.includes('WriteMemory'));
				const restored = request.messages.find(message => message.role === 'tool' && message.toolCallId === 'search-1');
				assert.ok(restored);
				const parsed = JSON.parse(restored.content) as { status: string; items: unknown[] };
				assert.equal(parsed.status, 'stale', '跨任务历史回执不得恢复正文');
				assert.deepEqual(parsed.items, []);
				assert.equal(restored.content.includes(unique), false);
				assert.equal(restored.content.includes('<!--scribe-memory-v2:'), false);
				return emptyModelResponse('继续。');
			},
		],
	});
	const second = await restarted.sessions.submit({ conversationId: id, instruction: '继续刚才的话题', refs: [] }, observerWith(), undefined, { executionMode: 'full-access' }).result;
	assert.equal(second.status, 'done', second.error);
});

void test('S4-WIRING 2：权限矩阵限制普通对话与计划的工具声明，侧聊与子代理只声明查询；原生延迟与满窗口仍保留固定工具', async t => {
	const { app, cwd, store, service } = await openVault(t, 'matrix');
	// 场景可见性矩阵：普通对话仅写；侧聊与子代理的只读访问只声明查询；计划、审查与自动化无记忆工具。
	const dummy: ToolDefinition = {
		name: 'Dummy', description: 'dummy', inputSchema: { type: 'object', properties: {}, additionalProperties: false },
		isReadOnly: true, effects: [], prepare: () => ({ run: () => 'ok' }),
	};
	const tools = createMemoryTools(() => 'v2')();
	const all = [...tools, dummy];
	const baseScene = {
		task: { id: 't', status: 'draft', createdAt: 1, updatedAt: 1, request: { conversationId: 'c', instruction: 'x', refs: [] } },
		permissions: { canCallTool: () => true },
	} as unknown as Parameters<typeof sceneTools>[1];
	const namesFor = (extra: Record<string, unknown>) => sceneTools(all, { ...baseScene, ...(extra as object) }).map(tool => tool.name);
	const access = (query: boolean, write: boolean) => ({ query, write, deep: false, entry: 'agent' as const, userTexts: [], steeringTexts: [] });
	assert.deepEqual(namesFor({ memoryV2: {}, memoryV2Access: access(true, true) }).filter(name => name.includes('Memory')), ['SearchMemory', 'WriteMemory']);
	assert.deepEqual(namesFor({ memoryV2: {}, memoryV2Access: access(false, true) }).filter(name => name.includes('Memory')), ['WriteMemory']);
	assert.deepEqual(namesFor({ memoryV2: {}, memoryV2Access: access(true, false), sideChat: true }).filter(name => name.includes('Memory')), ['SearchMemory']);
	assert.deepEqual(namesFor({ memoryV2: {}, memoryV2Access: access(true, false), subagentId: 'sub' }).filter(name => name.includes('Memory')), ['SearchMemory']);
	assert.deepEqual(namesFor({ memoryV2: {}, memoryV2Access: access(true, true), subagentId: 'sub' }).filter(name => name.includes('Memory')), ['SearchMemory', 'WriteMemory'], '入口策略在授权阶段收窄写入，场景层不重复拦截');
	// 真实普通对话与计划模式声明。
	const dialogHost = openS4Host(t, app, cwd, service, store, {
		steps: [(request) => {
			const names = request.tools.map(tool => tool.name);
			assert.ok(names.includes('WriteMemory'));
			assert.equal(names.includes('SearchMemory'), false, '普通对话不声明长期查询工具');
			return emptyModelResponse('对话完成。');
		}],
	});
	const dialogId = await dialogHost.sessions.createConversation();
	const dialog = await dialogHost.sessions.submit({ conversationId: dialogId, instruction: '普通问题', refs: [], conversationKind: 'dialog' }, observerWith(), undefined, { executionMode: 'full-access' }).result;
	assert.equal(dialog.status, 'done', dialog.error);
	const planHost = openS4Host(t, app, cwd, service, store, {
		steps: [(request) => {
			const names = request.tools.map(tool => tool.name);
			assert.equal(names.includes('SearchMemory') || names.includes('WriteMemory'), false, '计划模式不声明记忆工具');
			return emptyModelResponse('计划完成。');
		}],
	});
	const planId = await planHost.sessions.createConversation();
	const plan = await planHost.sessions.submit({ conversationId: planId, instruction: '制定计划', intent: 'plan', refs: [] }, observerWith(), undefined, { executionMode: 'full-access' }).result;
	assert.equal(plan.status, 'done', plan.error);
	// 原生延迟工具模式首轮仍固定声明两项记忆工具。
	let deferredHost: ReturnType<typeof openS4Host>;
	deferredHost = openS4Host(t, app, cwd, service, store, {
		transport: 'native-deferred',
		modules: [readTools, createMemoryTools(() => 'v2'), () => [dummy], deferredTools(() => deferredHost.registry.all())],
		steps: [(request) => {
			const names = request.tools.map(tool => tool.name);
			assert.ok(names.includes('SearchMemory') && names.includes('WriteMemory'), '原生延迟搜索不得要求先搜索固定工具');
			return emptyModelResponse('完成。');
		}],
	});
	const deferredId = await deferredHost.sessions.createConversation();
	const deferred = await deferredHost.sessions.submit({ conversationId: deferredId, instruction: '查询并整理', refs: [] }, observerWith(), undefined, { executionMode: 'full-access' }).result;
	assert.equal(deferred.status, 'done', deferred.error);
	// 工具窗口已满：固定工具仍保留，不因推荐列表达上限被裁掉。
	const many: ToolDefinition[] = Array.from({ length: 26 }, (_, index) => ({
		name: `Extra${index}`, description: 'extra', inputSchema: { type: 'object', properties: {}, additionalProperties: false },
		isReadOnly: true, effects: [], prepare: () => ({ run: () => 'ok' }),
	}));
	const fullHost = openS4Host(t, app, cwd, service, store, {
		modules: [readTools, createMemoryTools(() => 'v2'), () => many],
		steps: [(request) => {
			const names = request.tools.map(tool => tool.name);
			assert.ok(names.includes('SearchMemory') && names.includes('WriteMemory'), '满窗口仍保留固定工具');
			return emptyModelResponse('完成。');
		}],
	});
	const fullId = await fullHost.sessions.createConversation();
	const full = await fullHost.sessions.submit({ conversationId: fullId, instruction: '读取文件并整理', refs: [] }, observerWith(), undefined, { executionMode: 'full-access' }).result;
	assert.equal(full.status, 'done', full.error);
});

void test('S4-WIRING 3：写入工具真实链路先预览再确认；旧写入参数被拒绝；宿主界面可取消', async t => {
	const { app, cwd, store, service } = await openVault(t, 'write');
	const previews: { preview: MemoryV2WritePreview; confirm(): Promise<MemoryV2WriteResult>; cancel(): Promise<MemoryV2WriteResult> }[] = [];
	const host = openS4Host(t, app, cwd, service, store, {
		steps: [
			emptyModelResponse('', [
				{ id: 'write-old', name: 'WriteMemory', input: { action: 'remember', quote: '记住：旧参数', category: 'preference', title: '旧', summary: '旧参数写入' } },
				{ id: 'write-pin', name: 'WriteMemory', input: { action: 'remember', quote: '记住并设为常驻：发布前先跑测试。', text: '发布前先跑测试。', pin: true } },
			]),
			(request) => {
				const old = request.messages.find(message => message.toolCallId === 'write-old');
				assert.equal(old?.isError, true, '旧写入参数必须被框架拒绝');
				const pin = request.messages.find(message => message.toolCallId === 'write-pin');
				const parsed = JSON.parse(pin!.content) as { status: string };
				assert.equal(parsed.status, 'preview');
				return emptyModelResponse('等待确认。');
			},
		],
	});
	const observer = observerWith({
		memoryWritePreview: (preview, actions) => {
			if (actions) previews.push({ preview, ...actions });
		},
	});
	const id = await host.sessions.createConversation();
	const result = await host.sessions.submit({ conversationId: id, instruction: '记住：旧参数 记住并设为常驻：发布前先跑测试。', refs: [] }, observer, undefined, { executionMode: 'full-access' }).result;
	assert.equal(result.status, 'done', result.error);
	const ctx = { actor: '', entry: 'agent' as const, workspace: { mode: 'vault' as const, path: cwd }, conversationId: id, taskId: result.taskId, targetVersion: 'tv-any' };
	assert.equal(previews.length, 1, '常驻写入必须触发宿主可取消预览');
	assert.equal((await service.listRecords(ctx, {})).length, 0, '确认前不得落库');
	assert.equal(previews[0]!.preview.status, 'preview');
	// 先在宿主界面取消：待办失效且仍不落库。
	const cancelled = await previews[0]!.cancel();
	assert.equal(cancelled.status, 'cancelled');
	assert.equal((await service.listRecords(ctx, {})).length, 0);
	// 另一个会话再次请求常驻：确认后只落一次，模型侧回执始终保持预览语义。
	const confirmHost = openS4Host(t, app, cwd, service, store, {
		steps: [
			emptyModelResponse('', [{ id: 'write-pin-2', name: 'WriteMemory', input: { action: 'remember', quote: '记住并设为常驻：发布前先跑测试。', text: '发布前先跑测试。', pin: true } }]),
			emptyModelResponse('等待确认。'),
		],
	});
	const id2 = await confirmHost.sessions.createConversation();
	const observer2 = observerWith({ memoryWritePreview: (preview, actions) => { if (actions) previews.push({ preview, ...actions }); } });
	const result2 = await confirmHost.sessions.submit({ conversationId: id2, instruction: '记住并设为常驻：发布前先跑测试。', refs: [] }, observer2, undefined, { executionMode: 'full-access' }).result;
	assert.equal(result2.status, 'done', result2.error);
	assert.equal(previews.length, 2);
	const confirmed = await previews[1]!.confirm();
	assert.equal(confirmed.status, 'applied');
	const records = await service.listRecords({ ...ctx, conversationId: id2, taskId: result2.taskId }, {});
	assert.equal(records.length, 1);
	assert.equal(records[0]!.pinned, true);
	assert.equal(JSON.stringify(previews[1]!.preview).includes('保存成功'), false);
});

void test('记忆查询缺参时明确指出所需参数，不回显输入或代为选择检索方式', () => {
	const search = createMemoryTools(() => 'v2')().find(tool => tool.name === 'SearchMemory')!;
	for (const [mode, hint] of [['history', '原话关键词'], ['timeline', '只查记忆'], ['relation', '只查记忆'], ['deep', '对象和问题']] as const) {
		assert.throws(() => search.prepare({ mode, limit: 10, after: '2002-03-04' }, {} as never), (error: unknown) =>
			error instanceof Error && error.message.includes(hint) && error.message.includes('query') && !error.message.includes('2002-03-04'));
	}
	assert.equal(search.classify?.({ mode: 'timeline', id: 'M1' }, {} as never)?.parallel, true);
	assert.equal(search.classify?.({ mode: 'history', query: '项目' }, {} as never)?.parallel, true);
	assert.equal(search.classify?.({ mode: 'deep', query: '项目变更' }, {} as never)?.parallel, false);
});

void test('S4-WIRING 4：固定工具清单的真实场景不随命中结果变化；场景字段受限入口保持关闭', () => {
	const tools = createMemoryTools(() => 'v2')();
	const expected = tools.map(tool => tool.name);
	assert.deepEqual(expected, ['SearchChatHistory', 'SearchMemory', 'WriteMemory']);
	const search = tools.find(tool => tool.name === 'SearchMemory')!;
	assert.equal(search.description, SEARCH_TOOL_DESCRIPTION);
	assert.equal(search.isVisible?.({ task: { request: { conversationId: 'c', instruction: 'x', refs: [] } }, memoryV2Access: { query: true, write: true, deep: false, entry: 'agent', userTexts: [], steeringTexts: [] } } as never), true);
	assert.equal(search.isVisible?.({ task: { request: { conversationId: 'c', instruction: 'x', refs: [] } }, memoryV2: {}, memoryV2Access: { query: false, write: false, deep: false, entry: 'plan', userTexts: [], steeringTexts: [] } } as never), false);
});

import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { App } from 'obsidian';
import type { ConversationStore, ModelRequest, ModelResponse, ModelService, RuntimeLayer, ScribeSettings, ToolModule } from '../../../types';
import { createAgentLoop } from '../../../runtime/agentLoop';
import { bindAgent } from '../../../runtime/createAgent';
import { createModelCoordinator } from '../../../runtime/modelCoordinator';
import { createRunState } from '../../../runtime/runState';
import { createToolCoordinator } from '../../../runtime/toolCoordinator';
import { emptyModelResponse, fakeStream, fixture } from '../../../runtime/tests/agentFixture';
import { createContextBuilder, taskMessage } from '../../context/contextBuilder';
import { approvedPlanRequest } from '../../../interaction/chatPlan';
import { createReadDelivery } from '../../../runtime/readDelivery';
import { memoryRecipientBinding } from '../grant';
import { extractRealUserMessages } from '../retrospectiveInput';
import { createToolRegistry } from '../../../tools';
import { createToolExecutor } from '../../../tools/executor';
import { memoryTools } from '../../../tools/memoryTools';
import { createSessionController } from '../../sessionController';
import { normalizeSettings } from '../../settings/defaults';
import { createConversationStore } from '../../storage/conversationStore';
import { createConversationSourceRef } from '../sources';
import { openMemoryStore } from '../store';
import { normalizeMemoryRetrospectiveSettings, normalizeMemorySettings } from '../settings';
import { createLongTermMemoryService, type LongTermMemoryService } from '../runtime';
import { performExplicitMemoryWrite, analyzeUserMemoryInstruction, type ExplicitMemoryWriteRequest } from '../writes';
import { memoryDrive, source, undoLast } from './helpers';

function modelStream(requests: ModelRequest[], respond: (request: ModelRequest) => ModelResponse): ModelService['stream'] {
	return (request) => {
		requests.push(request);
		const response = Promise.resolve().then(async () => {
			await request.beforeSend?.('https://model.test/chat');
			return respond(request);
		});
		return {
			async *[Symbol.asyncIterator]() { yield* fakeStream(await response, request.signal); },
			result: () => response,
			cancel() {},
		};
	};
}

async function sessionHarness(t: TestContext, options: {
	stream: ModelService['stream']; memory?: LongTermMemoryService; modules?: ToolModule[]; settings?: ScribeSettings;
	root?: { app: App; cwd: string; store: ConversationStore };
}) {
	const { app, cwd } = options.root ?? await fixture(t);
	const store = options.root?.store ?? createConversationStore(join(cwd, 'transcripts'));
	const settings = options.settings ?? normalizeSettings({ providerId: 'p', model: 'm' });
	if (!options.settings) settings.memory = { enabled: true };
	const registry = createToolRegistry(options.modules ?? []);
	const coordinator = createModelCoordinator({
		stream: options.stream,
		contextLimits: () => ({ contextWindow: 128_000, maxTokens: 8_192 }),
	}, createContextBuilder(registry));
	const executor = createToolCoordinator(app, createToolExecutor(registry));
	const runtime: RuntimeLayer = {
		newState: createRunState,
		createAgent: bindAgent(createAgentLoop(coordinator, executor)),
		models: coordinator,
		tools: executor,
	};
	const sessionModels = {
		modelCapabilities: () => ({ tools: true }),
		modelType: () => 'text' as const,
		send: async (request: ModelRequest) => options.stream(request).result(),
	};
	const sessions = createSessionController(app, settings, runtime, store, undefined, sessionModels as unknown as NonNullable<Parameters<typeof createSessionController>[5]>,
		undefined, undefined, undefined, undefined, undefined, undefined, undefined, options.memory);
	t.after(() => sessions.dispose());
	return { app, cwd, store, settings, sessions };
}

void test('复盘设置默认关闭且未授权，非法值回落并保留旧设置形状', () => {
	const defaults = normalizeMemoryRetrospectiveSettings(undefined);
	assert.deepEqual(defaults, {
		enabled: false, authorized: false, model: null, paused: false, dailyLimit: 12, monthlyLimit: 120, maxInputBytes: 12_000,
	});
	const normalized = normalizeMemoryRetrospectiveSettings({
		enabled: true, authorized: true, model: { providerId: ' p ', model: ' m ' }, paused: 'yes',
		dailyLimit: 0, monthlyLimit: -2, maxInputBytes: 10,
	});
	assert.equal(normalized.enabled, true);
	assert.equal(normalized.authorized, true);
	assert.deepEqual(normalized.model, { providerId: 'p', model: 'm' });
	assert.equal(normalized.paused, false);
	assert.equal(normalized.dailyLimit, 1);
	assert.equal(normalized.monthlyLimit, 1);
	assert.equal(normalized.maxInputBytes, 64);
	assert.equal(normalizeMemoryRetrospectiveSettings({ enabled: false, authorized: true }).authorized, false);
	assert.equal(normalizeMemoryRetrospectiveSettings({ enabled: true, model: { providerId: '', model: 'm' } }).model, null);
	assert.deepEqual(normalizeMemorySettings({ enabled: true }), { enabled: true });
	const settings = normalizeMemorySettings({ enabled: true, retrospective: { enabled: true, authorized: true, dailyLimit: 5 } });
	assert.equal(settings.retrospective?.enabled, true);
	assert.equal(settings.retrospective?.authorized, true);
	assert.equal(settings.retrospective?.dailyLimit, 5);
});

void test('显式记忆操作：记住、临时/不确定待确认、冲突待确认、更正、停用、忘记与撤销', async () => {
	const host = memoryDrive();
	const store = await openMemoryStore({ drive: host.drive, journal: host.journal, workspacePath: '/工作区/甲' });
	const write = (instruction: string, input: Omit<ExplicitMemoryWriteRequest, 'instruction' | 'store'>) =>
		performExplicitMemoryWrite({ ...input, instruction, store });
	const sourceRef = source('explicit-a');
	const created = await write('记住：以后我的偏好是湖蓝色', {
		action: 'remember', category: 'preference', title: '偏好：湖蓝色', summary: '湖蓝色', quote: '以后我的偏好是湖蓝色', source: sourceRef,
	});
	assert.equal(created.status, 'active');
	assert.ok(created.entry);
	const raw = host.files.get(created.entry.path)!;
	assert.match(raw, /偏好：湖蓝色/u);
	assert.doesNotMatch(raw, /记住：以后我的偏好是湖蓝色/u, '不能把用户原话重复持久化到记忆文件');
	// 同一来源的重复请求幂等。
	const duplicate = await write('记住：以后我的偏好是湖蓝色', {
		action: 'remember', category: 'preference', title: '偏好：湖蓝色', summary: '湖蓝色', source: sourceRef,
	});
	assert.equal(duplicate.duplicate, true);
	assert.equal(duplicate.id, created.entry.id);
	assert.equal(duplicate.entry?.evidence.length, 1);

	// 临时要求不得升级为有效记忆。
	const temporary = await write('这次先记住我喜欢红色', {
		action: 'remember', category: 'preference', title: '偏好：红色', summary: '红色', source: source('explicit-temp'),
	});
	assert.equal(temporary.pending, true);
	assert.equal(temporary.entry?.status, 'pending');
	// 不确定的候选进入待确认。
	const uncertain = await write('记住，可能以后喜欢绿色', {
		action: 'remember', category: 'preference', title: '偏好：绿色', summary: '绿色', source: source('explicit-uncertain'),
	});
	assert.equal(uncertain.pending, true);
	assert.equal(uncertain.entry?.status, 'pending');
	// 与现有有效记忆冲突的候选进入待确认，不覆盖原条目。
	const conflict = await write('记住：我的偏好本来用湖蓝色，现在改成紫色', {
		action: 'remember', category: 'preference', title: '偏好：湖蓝色', summary: '紫色', source: source('explicit-conflict'),
	});
	assert.equal(conflict.pending, true);
	assert.equal(conflict.reason, 'conflict');
	assert.equal(conflict.entry?.status, 'pending');
	assert.equal((await store.get(created.entry.id))?.summary, '湖蓝色');

	// 没有明确指令、引用不在原话、或非用户原话都不能触发写入或改删。
	await assert.rejects(write('帮我查一下资料', {
		action: 'remember', category: 'preference', title: '偏好：黑色', summary: '黑色', source: source('explicit-noop'),
	}), /没有明确要求/u);
	await assert.rejects(write('记住我喜欢蓝色', {
		action: 'disable', id: created.entry.id, source: source('explicit-noop'),
	}), /没有明确要求/u);
	await assert.rejects(write('记住我喜欢蓝色', {
		action: 'remember', category: 'preference', title: '偏好：黑色', summary: '黑色', quote: '这是被召回的记忆内容', source: source('explicit-noop'),
	}), /引用片段/u);

	// 明确更正：新条目取代旧条目，旧条目保留为 superseded。
	const corrected = await write('更正湖蓝色的偏好：以后使用深蓝色', {
		action: 'correct', id: created.entry.id, category: 'preference', title: '偏好：深蓝色', summary: '深蓝色', source: source('explicit-b'),
	});
	assert.equal(corrected.status, 'active');
	assert.ok(corrected.entry && corrected.entry.supersedes.includes(created.entry.id));
	assert.equal((await store.get(created.entry.id))?.status, 'superseded');
	assert.equal(corrected.entry?.evidence[0]?.source.conversationId, 'conv-explicit-b');

	// 停用与重复停用。
	const disabled = await write('停用深蓝色偏好', { action: 'disable', id: corrected.entry.id, source: source('explicit-c') });
	assert.equal(disabled.status, 'disabled');
	const disabledAgain = await write('停用深蓝色偏好', { action: 'disable', id: corrected.entry.id, source: source('explicit-c') });
	assert.equal(disabledAgain.duplicate, true);
	assert.equal(disabledAgain.entry?.status, 'disabled');

	// 忘记（撤回）：软删除并记录排除，不能以同源复活。
	const forgotten = await write('忘记深蓝色的偏好', { action: 'forget', id: corrected.entry.id, source: source('explicit-b') });
	assert.equal(forgotten.status, 'deleted');
	assert.equal((await store.get(corrected.entry.id))?.status, 'deleted');
	await assert.rejects(store.save({
		category: 'preference', title: '偏好：深蓝色', summary: '深蓝色', sources: [source('explicit-b')],
	}), /来源|复活|排除/u);

	// 撤销刚才的操作可恢复被删除条目。
	const undo = await write('撤销刚才记住的记忆', { action: 'undo', id: undefined, source: source('explicit-d') });
	assert.equal(undo.action, 'undo');
	// 被恢复后被取代状态仍然保留，但记录仍存在，不是已删除。
	assert.notEqual((await store.get(corrected.entry.id))?.status, 'deleted');

	// 明确取代支持多个旧条目。
	const a = await write('记住项目决定：包管理器先用 npm', {
		action: 'remember', category: 'decision', title: '项目决定：包管理器', summary: '使用 npm', source: source('explicit-e'),
	});
	const superseded = await write('取代包管理器的旧项目决定：改用 pnpm', {
		action: 'supersede', replaces: [a.entry!.id], category: 'decision', title: '项目决定：pnpm', summary: '使用 pnpm', source: source('explicit-f'),
	});
	assert.equal(superseded.status, 'active');
	assert.equal((await store.get(a.entry!.id))?.status, 'superseded');
});

void test('运行时显式操作只读取已提交记录中的真实用户指令与稳定来源', async (t) => {
	const directory = await (await import('./helpers')).tempVault(t);
	const conversations = createConversationStore(directory);
	const instruction = '记住：以后项目都用 pnpm';
	await conversations.append('conv-runtime', [
		{
			type: 'start',
			task: {
				id: 'task-runtime', request: { conversationId: 'conv-runtime', instruction, refs: [] }, status: 'pending',
				createdAt: 10, updatedAt: 10,
			},
			model: { providerId: 'p', model: 'm' },
		},
		{ type: 'messages', taskId: 'task-runtime', messages: [{ role: 'user', content: instruction }, { role: 'assistant', content: '好的' }] },
	]);
	const host = memoryDrive();
	const service = createLongTermMemoryService({
		vaultRoot: directory, drive: host.drive, journal: host.journal, enabled: () => true, conversationStore: conversations,
	});
	const run = service.createRun({ workspacePath: '/工作区/甲', conversationId: 'conv-runtime', taskId: 'task-runtime' });
	const result = await run.explicit({
		action: 'remember', category: 'decision', title: '项目决定：pnpm', summary: '项目统一使用 pnpm', quote: '以后项目都用 pnpm',
	});
	assert.equal(result.status, 'active');
	assert.ok(result.entry?.evidence[0]?.source.branch?.startsWith('task-'));
	// 已提交记录中的指令没有停用要求，伪造指令参数也无效。
	await assert.rejects(run.explicit({ action: 'disable', id: result.entry!.id }), /没有明确要求/u);
	// 来源被排除或不可读时拒绝写入。
	const denied = createLongTermMemoryService({
		vaultRoot: directory, drive: host.drive, journal: host.journal, enabled: () => true, conversationStore: conversations,
		authorizeSource: async () => ({ allowed: false, permanent: false, reason: 'excluded' }),
	});
	const deniedRun = denied.createRun({ workspacePath: '/工作区/甲', conversationId: 'conv-runtime', taskId: 'task-runtime' });
	await assert.rejects(deniedRun.explicit({ action: 'remember', category: 'preference', title: '偏好', summary: '被排除来源' }), /未授权/u);
});

void test('主 Agent 工具链在明确用户请求下写入偏好与项目决定，普通对话也可保存，未授权时隐藏', async (t) => {
	const { app, cwd } = await fixture(t);
	const host = memoryDrive();
	const store = createConversationStore(join(cwd, 'transcripts'));
	const service = createLongTermMemoryService({ vaultRoot: cwd, drive: host.drive, journal: host.journal, enabled: () => true, conversationStore: store });
	const requests: ModelRequest[] = [];
	const stream = modelStream(requests, (request) => {
		const tool = request.messages.find(message => message.role === 'tool' && message.toolName === 'WriteMemory');
		if (tool) return emptyModelResponse('已处理并记录。');
		return emptyModelResponse('', [{
			id: 'mem-write', name: 'WriteMemory',
			input: { action: 'remember', category: 'decision', title: '项目决定：pnpm', summary: '项目统一使用 pnpm', quote: '以后项目都用 pnpm' },
		}]);
	});
	const harness = await sessionHarness(t, { stream, memory: service, modules: [memoryTools], root: { app, cwd, store } });
	const conversationId = await harness.sessions.createConversation();
	const state = await harness.sessions.submit({
		conversationId, instruction: '记住：以后项目都用 pnpm', refs: [],
	}, {}, undefined, { executionMode: 'ask' }).result;
	assert.equal(state.status, 'done', state.error);
	assert.equal(requests.length, 2);
	assert.ok(requests[0]!.tools.some(tool => tool.name === 'WriteMemory'), '主聊天明确获授权时可见 WriteMemory');
	const entries = await (await service.storeFor(cwd)).list({ statuses: ['active'] });
	assert.equal(entries.length, 1);
	assert.equal(entries[0]?.category, 'decision');
	assert.equal(entries[0]?.summary, '项目统一使用 pnpm');
	const toolMessage = requests[1]!.messages.find(message => message.role === 'tool' && message.toolCallId === 'mem-write');
	assert.ok(toolMessage && toolMessage.role === 'tool');
	assert.equal(toolMessage.isError, false);
	assert.match(toolMessage.content, /"status":"active"/u);
	const receipt = JSON.parse(toolMessage.content) as { operationId?: unknown; versions?: Record<string, number> };
	assert.equal(typeof receipt.operationId, 'string');
	assert.equal(receipt.versions?.[entries[0].id], entries[0].version, '写入回执可用于精确版本撤销');
	assert.doesNotMatch(toolMessage.content, /项目决定：pnpm|项目统一使用 pnpm/u, '工具回执不重复携带标题与摘要副本');
	// 普通 dialog 对话同样可以保存明确请求。
	const dialogRequests: ModelRequest[] = [];
	const dialogStream = modelStream(dialogRequests, (request) => {
		const tool = request.messages.find(message => message.role === 'tool' && message.toolName === 'WriteMemory');
		if (tool) return emptyModelResponse('已记下。');
		return emptyModelResponse('', [{
			id: 'dialog-mem', name: 'WriteMemory',
			input: { action: 'remember', category: 'preference', title: '偏好：简洁', summary: '回答保持简洁', quote: '记住我的偏好是简洁回答' },
		}]);
	});
	const dialogHarness = await sessionHarness(t, { stream: dialogStream, memory: service, modules: [memoryTools], root: { app, cwd, store } });
	const dialogId = await dialogHarness.sessions.createConversation();
	const dialogState = await dialogHarness.sessions.submit({
		conversationId: dialogId, conversationKind: 'dialog', instruction: '记住我的偏好是简洁回答', refs: [],
	}, {}, undefined, { executionMode: 'ask' }).result;
	assert.equal(dialogState.status, 'done', dialogState.error);
	assert.ok((await (await service.storeFor(cwd)).list({ statuses: ['active'], categories: ['preference'] })).some(entry => entry.title === '偏好：简洁'));

	// 关闭长期记忆后工具不可见、不可执行。
	const offSettings = normalizeSettings({ providerId: 'p', model: 'm' });
	offSettings.memory = { enabled: false };
	const offRequests: ModelRequest[] = [];
	const offStream = modelStream(offRequests, (request) => {
		if (request.messages.some(message => message.role === 'tool' && message.toolCallId === 'off-write')) return emptyModelResponse('未执行。');
		return emptyModelResponse('', [{ id: 'off-write', name: 'WriteMemory', input: { action: 'remember', category: 'preference', title: '偏好', summary: '不应写入' } }]);
	});
	const offHarness = await sessionHarness(t, { stream: offStream, memory: service, modules: [memoryTools], settings: offSettings, root: { app, cwd, store } });
	const offId = await offHarness.sessions.createConversation();
	const offState = await offHarness.sessions.submit({ conversationId: offId, instruction: '记住：我的偏好是红色', refs: [] }, {}, undefined, { executionMode: 'ask' }).result;
	assert.equal(offState.status, 'done', offState.error);
	assert.ok(!offRequests[0]!.tools.some(tool => tool.name === 'WriteMemory'));
	assert.ok(!(await (await service.storeFor(cwd)).list()).some(entry => entry.title === '偏好'));
});

void test('来源版本稳定：显式消息来源不随同一任务后续消息追加而变化', async (t) => {
	const directory = await (await import('./helpers')).tempVault(t);
	const conversations = createConversationStore(directory);
	const instruction = '记住：我的偏好是湖蓝色';
	await conversations.append('conv-stable', [
		{
			type: 'start',
			task: { id: 'task-stable', request: { conversationId: 'conv-stable', instruction, refs: [] }, status: 'pending', createdAt: 1, updatedAt: 1 },
			model: { providerId: 'p', model: 'm' },
		},
		{ type: 'messages', taskId: 'task-stable', messages: [{ role: 'user', content: instruction }] },
	]);
	const before = await createConversationSourceRef(conversations, { conversationId: 'conv-stable', taskId: 'task-stable', kind: 'message' });
	await conversations.append('conv-stable', [
		{ type: 'messages', taskId: 'task-stable', messages: [{ role: 'assistant', content: '收到', toolCalls: [{ id: 'x', name: 'Read', input: { file_path: 'a.md' } }] }] },
	]);
	const after = await createConversationSourceRef(conversations, { conversationId: 'conv-stable', taskId: 'task-stable', kind: 'message' });
	assert.equal(before.sourceVersion, after.sourceVersion);
	assert.equal(before.branch, after.branch);
});

void test('显式指令解析拒绝否定、引用与非记忆目标，双重否定按记住处理', () => {
	assert.equal(analyzeUserMemoryInstruction('不要记住我的偏好').operations.has('remember'), false);
	assert.equal(analyzeUserMemoryInstruction('请不要记住项目以后使用 pnpm').operations.has('remember'), false);
	assert.equal(analyzeUserMemoryInstruction('请翻译「删除记忆」').operations.has('forget'), false);
	assert.equal(analyzeUserMemoryInstruction('请翻译‘记住以后用德语’').operations.has('remember'), false);
	assert.equal(analyzeUserMemoryInstruction('这次临时禁用排序功能').operations.has('disable'), false);
	assert.equal(analyzeUserMemoryInstruction('停用打印机').operations.has('disable'), false);
	assert.equal(analyzeUserMemoryInstruction('撤销刚才的排版').operations.has('undo'), false);
	assert.equal(analyzeUserMemoryInstruction('撤销刚才的排版').operations.has('forget'), false);
	const doubleNegative = analyzeUserMemoryInstruction('不要忘记我喜欢深色');
	assert.equal(doubleNegative.operations.has('remember'), true);
	assert.equal(doubleNegative.operations.has('forget'), false);
	const withdraw = analyzeUserMemoryInstruction('撤销刚才记住的记忆');
	assert.equal(withdraw.operations.has('undo'), true);
	assert.equal(withdraw.operations.has('remember'), false);
});

void test('显式写入拒绝夹带无关内容、错误目标与伪删除，并支持双重否定、整组撤销与冲突待确认', async () => {
	const host = memoryDrive();
	const store = await openMemoryStore({ drive: host.drive, journal: host.journal, workspacePath: '/工作区/甲' });
	const write = (instruction: string, input: Omit<ExplicitMemoryWriteRequest, 'instruction' | 'store'>) =>
		performExplicitMemoryWrite({ ...input, instruction, store });

	// 否定和引用不能触发写入。
	await assert.rejects(write('请不要记住项目以后使用 pnpm', {
		action: 'remember', category: 'decision', title: '项目决定：pnpm', summary: '使用 pnpm', source: source('s-deny'),
	}), /没有明确要求|不一致/u);
	await assert.rejects(write('请翻译‘记住以后用德语’', {
		action: 'remember', category: 'decision', title: '德语规则', summary: '用德语', source: source('s-quote'),
	}), /没有明确要求|不一致/u);
	// 借原话夹带无关内容必须拒绝。
	await assert.rejects(write('记住统一使用 pnpm', {
		action: 'remember', category: 'decision', title: '发布流程', summary: '每次直接发布线上', source: source('s-fabricated'),
	}), /不一致|无关/u);
	const good = await write('记住统一使用 pnpm', {
		action: 'remember', category: 'decision', title: '项目决定：pnpm', summary: '统一使用 pnpm', source: source('s-good'),
	});
	assert.equal(good.status, 'active');

	// 双重否定是记住而非忘记。
	const dark = await write('不要忘记我喜欢深色', {
		action: 'remember', category: 'preference', title: '偏好：深色', summary: '喜欢深色', quote: '我喜欢深色', source: source('s-dark'),
	});
	assert.equal(dark.status, 'active');

	// 目标不匹配不能停用或忘记其他记忆。
	const database = await write('记住：数据库迁移前先备份', {
		action: 'remember', category: 'decision', title: '数据库迁移策略', summary: '迁移前先备份', source: source('s-db'),
	});
	assert.equal(database.status, 'active');
	await assert.rejects(write('停用打印机', { action: 'disable', id: database.entry!.id, source: source('s-printer') }), /没有明确要求|没有指向/u);
	// 撤销不能当删除，也不能靠旧的 purge 字段彻底清除。
	await assert.rejects(write('撤销刚才的排版', { action: 'forget', id: database.entry!.id, source: source('s-layout') }), /没有明确要求|没有指向/u);
	const forgetInput = { action: 'forget' as const, id: dark.entry!.id, source: source('s-dark'), purge: true } as unknown as Omit<ExplicitMemoryWriteRequest, 'instruction' | 'store'>;
	const forgotten = await write('忘记深色的偏好', forgetInput);
	assert.equal(forgotten.status, 'deleted');
	const softDeleted = await store.get(dark.entry!.id);
	assert.equal(softDeleted?.status, 'deleted', '普通写入只能软删除，不能彻底清除');
	assert.ok(host.files.has(dark.entry!.path));

	// 更正为已有待确认候选：低把握先判定，旧有效条目不被打成 superseded，候选保留来源。
	const pendingCandidate = await write('这次临时记住：数据库偏好使用 SQLite', {
		action: 'remember', category: 'preference', title: '数据库偏好', summary: '使用 SQLite', source: source('s-sqlite-candidate'),
	});
	assert.equal(pendingCandidate.entry?.status, 'pending');
	const oldActive = await write('记住：旧数据库偏好使用 MySQL', {
		action: 'remember', category: 'preference', title: '旧数据库偏好', summary: '使用 MySQL', source: source('s-old-active'),
	});
	assert.equal(oldActive.entry?.status, 'active');
	const correction = await write('更正旧数据库偏好：数据库偏好使用 SQLite', {
		action: 'correct', id: oldActive.entry.id, category: 'preference', title: '数据库偏好', summary: '使用 SQLite', source: source('s-correct'),
	});
	assert.equal(correction.pending, true);
	assert.equal(correction.reason, 'existing-pending');
	assert.equal((await store.get(oldActive.entry.id))?.status, 'active', '旧有效条目不得被 pending 候选取代');
	const pendingAfter = await store.get(pendingCandidate.entry.id);
	assert.equal(pendingAfter?.status, 'pending');
	assert.ok(pendingAfter?.evidence.some(item => item.source.conversationId === 'conv-s-correct'), '待确认候选保留更正来源');

	// 正常更正采用整组原子操作：单次撤销恢复旧版本并删除新版本，保留来源。
	const yarn = await write('更正旧数据库偏好：数据库偏好使用 yarn', {
		action: 'correct', id: oldActive.entry.id, category: 'preference', title: '数据库偏好', summary: '使用 yarn', source: source('s-yarn'),
	});
	assert.equal(yarn.status, 'active');
	assert.equal((await store.get(oldActive.entry.id))?.status, 'superseded');
	await undoLast(store);
	const restoredOld = await store.get(oldActive.entry.id);
	const removedNew = await store.get(yarn.entry!.id);
	assert.equal(restoredOld?.status, 'active');
	assert.ok(restoredOld?.evidence.some(item => item.source.conversationId === 'conv-s-old-active'), '旧来源保留');
	assert.equal(removedNew, undefined, '整组撤销后新版本不残留');
});


void test('运行时显式操作跟随最新用户插话与授权，不把批准计划当作用户原话', async (t) => {
	const directory = await (await import('./helpers')).tempVault(t);
	const conversations = createConversationStore(directory);
	const taskId = 'task-steer';
	const initial = '记住：以后项目用 pnpm';
	await conversations.append('conv-steer', [
		{ type: 'start', task: { id: taskId, request: { conversationId: 'conv-steer', instruction: initial, refs: [] }, status: 'pending', createdAt: 1, updatedAt: 1 },
			model: { providerId: 'p', model: 'm' } },
		{ type: 'messages', taskId, messages: [
			{ role: 'user', content: initial },
			{ role: 'user', id: 'steer:1', content: '不要记住这条偏好', steerAt: 10,
				taskPrompt: { instruction: '不要记住这条偏好'.length, references: 0, quotes: 0 } },
		] },
	]);
	const host = memoryDrive();
	const service = createLongTermMemoryService({ vaultRoot: directory, drive: host.drive, journal: host.journal, enabled: () => true, conversationStore: conversations });
	const run = service.createRun({ workspacePath: '/工作区/甲', conversationId: 'conv-steer', taskId });
	await assert.rejects(run.explicit({ action: 'remember', category: 'decision', title: '项目决定：pnpm', summary: '使用 pnpm', quote: '以后项目用 pnpm' }), /没有明确要求/u);

	await conversations.append('conv-steer', [
		{ type: 'messages', taskId, messages: [
			{ role: 'user', id: 'steer:2', content: '记住：以后项目用 yarn', steerAt: 20,
				taskPrompt: { instruction: '记住：以后项目用 yarn'.length, references: 0, quotes: 0 } },
		] },
	]);
	const saved = await run.explicit({ action: 'remember', category: 'decision', title: '项目决定：yarn', summary: '使用 yarn', quote: '以后项目用 yarn' });
	assert.equal(saved.status, 'active');
	assert.equal(saved.entry?.evidence[0]?.source.messageId, 'steer:2', '来源绑定最新一条插话的稳定定位');
	await assert.rejects(run.explicit({ action: 'disable', id: saved.entry.id }), /没有明确要求/u);

	// 未授权插话不能写入记忆。
	await conversations.append('conv-steer', [
		{ type: 'messages', taskId, messages: [
			{ role: 'user', id: 'steer:3', content: '更正：以后项目用 deno', steerAt: 30,
				memoryGrant: { allowed: false, recipient: 'test' },
				taskPrompt: { instruction: '更正：以后项目用 deno'.length, references: 0, quotes: 0 } },
		] },
	]);
	await assert.rejects(run.explicit({ action: 'correct', id: saved.entry.id, title: '项目决定：deno', summary: '使用 deno', quote: '以后项目用 deno' }), /未授权/u);

	// 批准计划追加在 instruction 中的模型正文不算用户原话。
	const planRequest = approvedPlanRequest({
		request: { conversationId: 'conv-plan', instruction: '整理资料', refs: [] },
		taskId: 'plan-1', title: '计划', criteria: ['完成'], revision: 'rev', markdown: '# 计划\n- 记住：以后项目用 bun',
	});
	const planSnapshot = {
		id: 'conv-plan',
		runs: [{
			request: planRequest, model: { providerId: 'p', model: 'm' },
			state: { taskId: 'task-plan', status: 'done', createdAt: 1, messages: [taskMessage(planRequest)] },
		}],
	};
	const planService = createLongTermMemoryService({
		vaultRoot: directory, drive: host.drive, journal: host.journal, enabled: () => true,
		conversationStore: { load: async (id: string) => { if (id !== 'conv-plan') throw new Error('missing'); return planSnapshot; } },
	});
	const planRun = planService.createRun({ workspacePath: '/工作区/甲', conversationId: 'conv-plan', taskId: 'task-plan' });
	await assert.rejects(planRun.explicit({ action: 'remember', category: 'decision', title: '项目决定：bun', summary: '使用 bun' }), /没有明确要求/u);
	const real = extractRealUserMessages(planSnapshot.runs[0]!);
	assert.equal(real.length, 1);
	assert.equal(real[0]?.text, '整理资料');
	assert.doesNotMatch(real[0]?.text ?? '', /bun|记住/u);
});

void test('未授权 memoryGrant.allowed=false 的插话不注入记忆且隐藏记忆工具', async () => {
	const host = memoryDrive();
	const service = createLongTermMemoryService({ vaultRoot: '/vault', drive: host.drive, journal: host.journal, enabled: () => true });
	const store = await service.storeFor('/vault');
	await store.save({ category: 'preference', title: '偏好：湖蓝色', summary: '湖蓝色' });
	const run = service.createRun({ workspacePath: '/vault', conversationId: 'conv-grant', taskId: 'task-grant' });
	const model = { providerId: 'test', model: 'model-a' };
	const recipient = memoryRecipientBinding({ providerId: model.providerId, model: model.model });
	const request = { conversationId: 'conv-grant', instruction: '普通主聊问题', refs: [], workspace: { mode: 'vault' as const, path: '/vault' },
		memoryGrant: { allowed: true, recipient } };
	const task = { id: 'task-grant', status: 'running' as const, createdAt: 0, updatedAt: 0, request };
	const steering = { ...taskMessage({ ...request, instruction: '补充问题', memoryGrant: { allowed: false, recipient: 'other' } }), id: 'steer:1', steerAt: Date.now() };
	const registry = createToolRegistry([memoryTools]);
	const builder = createContextBuilder(registry);
	const ctx = {
		cwd: '/vault', vaultRoot: '/vault', model, task,
		observer: {},
		permissions: { canRead: () => false, canWrite: () => false, canCallTool: () => true, canSendOutbound: () => true },
		signal: new AbortController().signal,
		readFiles: new Map(), readDelivery: createReadDelivery(), memory: run,
	} as unknown as Parameters<ReturnType<typeof createContextBuilder>['build']>[0];
	const built = await builder.build(ctx, [taskMessage(request), steering], 100_000);
	const rendered = built.messages.map(message => message.content + JSON.stringify(message.promptSections ?? [])).join('\n');
	assert.doesNotMatch(rendered, /湖蓝色/u);
	assert.equal(ctx.memoryAuthorized, false);
	assert.equal(built.tools.some(tool => tool.name === 'WriteMemory' || tool.name === 'SearchMemory'), false);
	run.dispose();

	// 授权正常的插话仍可使用记忆。
	const run2 = service.createRun({ workspacePath: '/vault', conversationId: 'conv-grant', taskId: 'task-grant-2' });
	const task2 = { ...task, id: 'task-grant-2' };
	const steeringOk = { ...taskMessage({ ...request, instruction: '补充问题', memoryGrant: { allowed: true, recipient } }), id: 'steer:2', steerAt: Date.now() };
	const ctx2 = { ...ctx, task: task2, memory: run2 } as typeof ctx;
	const built2 = await builder.build(ctx2, [taskMessage(request), steeringOk], 100_000);
	assert.match(built2.messages.map(message => message.content + JSON.stringify(message.promptSections ?? [])).join('\n'), /湖蓝色/u);
	assert.equal(ctx2.memoryAuthorized, true);
	run2.dispose();
});

void test('目标核对、否定与不确定约束同时限制改删撤销，内容严格锚定并跟随后续取消', async (t) => {
	const host = memoryDrive();
	const store = await openMemoryStore({ drive: host.drive, journal: host.journal, workspacePath: '/工作区/甲' });
	const write = (instruction: string, input: Omit<ExplicitMemoryWriteRequest, 'instruction' | 'store'>) =>
		performExplicitMemoryWrite({ ...input, instruction, store });

	const database = await write('记住：数据库迁移前先备份', {
		action: 'remember', category: 'decision', title: '数据库迁移策略', summary: '迁移前先备份', source: source('b1-db'),
	});
	assert.equal(database.status, 'active');
	const language = await write('记住：以后回答语言使用简体中文', {
		action: 'remember', category: 'decision', title: '回答语言：简体中文', summary: '使用简体中文回答', source: source('b1-lang'),
	});
	assert.equal(language.status, 'active');

	// 仅出现“我的”、类别名或“项目决定”不能指向其他条目。
	await assert.rejects(write('停用回答语言的项目决定', {
		action: 'disable', id: database.entry!.id, source: source('b1-wrong-disable'),
	}), /没有明确要求|没有指向|没有找到|不一致/u);
	assert.equal((await store.get(database.entry!.id))?.status, 'active');
	await assert.rejects(write('删除我的蓝色偏好', {
		action: 'forget', id: database.entry!.id, source: source('b1-wrong-forget'),
	}), /没有明确要求|没有指向|没有找到|不一致/u);
	assert.equal((await store.get(database.entry!.id))?.status, 'active');

	// 不确定或临时的停用/删除/撤销不能直接生效。
	const log = await write('记住：日志记录保留三十天', {
		action: 'remember', category: 'decision', title: '日志记录保留三十天', summary: '保留三十天', source: source('b1-log'),
	});
	assert.equal(log.status, 'active');
	await assert.rejects(write('也许应该删除这条日志记忆', {
		action: 'forget', id: log.entry!.id, source: source('b1-uncertain-forget'),
	}), /不确定|临时/u);
	await assert.rejects(write('也许应该停用这条日志记忆', {
		action: 'disable', id: log.entry!.id, source: source('b1-uncertain-disable'),
	}), /不确定|临时/u);
	await assert.rejects(write('也许应该撤销刚才记住的记忆', {
		action: 'undo', source: source('b1-uncertain-undo'),
	}), /不确定|临时/u);
	await assert.rejects(write('撤销关于打印机的记忆', {
		action: 'undo', source: source('b1-wrong-undo'),
	}), /没有指向|没有明确要求/u);
	assert.equal((await store.get(log.entry!.id))?.status, 'active', '不确定或错误目标不能改动记忆');
	assert.equal((await store.get(language.entry!.id))?.status, 'active');

	// 带礼貌词的否定记住、引述翻译和不同值/相反语义都不能生效。
	await assert.rejects(write('请不要帮我记住以后用中文', {
		action: 'remember', category: 'preference', title: '回答语言：中文', summary: '以后用中文', source: source('b1-neg'),
	}), /没有明确要求|不一致/u);
	await assert.rejects(write('翻译“以后统一使用德语”', {
		action: 'remember', category: 'decision', title: '语言：德语', summary: '统一使用德语', source: source('b1-translate'),
	}), /没有明确要求|不一致/u);
	await assert.rejects(write('记住以后项目统一使用 pnpm', {
		action: 'remember', category: 'decision', title: '项目决定：yarn', summary: '以后项目统一使用 yarn', source: source('b1-yarn'),
	}), /不一致/u);
	await assert.rejects(write('记住数据库迁移必须先备份', {
		action: 'remember', category: 'decision', title: '数据库迁移不备份', summary: '数据库迁移不备份', source: source('b1-negate'),
	}), /不一致/u);

	// 明确且精确的正常指令仍然直记或执行。
	const direct = await write('记住以后项目统一使用 pnpm', {
		action: 'remember', category: 'decision', title: '项目决定：pnpm', summary: '统一使用 pnpm', source: source('b1-direct'),
	});
	assert.equal(direct.status, 'active');
	const disabled = await write('停用回答语言的项目决定', { action: 'disable', id: language.entry!.id, source: source('b1-disable') });
	assert.equal(disabled.status, 'disabled');

	// 后续插话“别记住这项决定”取消前句；显式写入读取最新片段后拒绝。
	const directory = await (await import('./helpers')).tempVault(t);
	const conversations = createConversationStore(directory);
	const taskId = 'task-cancel';
	const initial = '记住：以后项目用 pnpm';
	await conversations.append('conv-cancel', [
		{ type: 'start', task: { id: taskId, request: { conversationId: 'conv-cancel', instruction: initial, refs: [] }, status: 'pending', createdAt: 1, updatedAt: 1 },
			model: { providerId: 'p', model: 'm' } },
		{ type: 'messages', taskId, messages: [
			{ role: 'user', content: initial },
			{ role: 'user', id: 'steer:cancel', content: '别记住这项决定', steerAt: 10,
				taskPrompt: { instruction: '别记住这项决定'.length, references: 0, quotes: 0 } },
		] },
	]);
	const service = createLongTermMemoryService({ vaultRoot: directory, drive: host.drive, journal: host.journal, enabled: () => true, conversationStore: conversations });
	const run = service.createRun({ workspacePath: '/工作区/甲', conversationId: 'conv-cancel', taskId });
	await assert.rejects(run.explicit({ action: 'remember', category: 'decision', title: '项目决定：pnpm', summary: '使用 pnpm', quote: '以后项目用 pnpm' }), /没有明确要求|取消|不一致/u);
});

void test('整组原子取代与撤销：复用已有有效目标或新建版本都只需一次撤销', async () => {
	const host = memoryDrive();
	const store = await openMemoryStore({ drive: host.drive, journal: host.journal, workspacePath: '/工作区/甲' });
	const write = (instruction: string, input: Omit<ExplicitMemoryWriteRequest, 'instruction' | 'store'>) =>
		performExplicitMemoryWrite({ ...input, instruction, store });

	const a = await write('记住：数据库迁移以后统一使用 npm', {
		action: 'remember', category: 'decision', title: '数据库迁移：npm', summary: '迁移使用 npm', source: source('g-a'),
	});
	const b = await write('记住：前端构建以后统一使用 yarn', {
		action: 'remember', category: 'decision', title: '前端构建：yarn', summary: '构建使用 yarn', source: source('g-b'),
	});
	const c = await write('记住：发布流程以后统一使用 pnpm', {
		action: 'remember', category: 'decision', title: '发布流程：pnpm', summary: '发布使用 pnpm', source: source('g-c'),
	});
	assert.equal(a.status, 'active');
	assert.equal(b.status, 'active');
	assert.equal(c.status, 'active');

	// A、B 取代成已经存在的有效 C：来源追加与两条取代关系必须共用一条撤销记录。
	const beforeC = await store.get(c.entry!.id);
	assert.equal(beforeC?.evidence.length, 1);
	const reused = await write('更正数据库迁移和前端构建以及发布流程：以后统一使用 pnpm', {
		action: 'supersede', replaces: [a.entry!.id, b.entry!.id], category: 'decision',
		title: '发布流程：pnpm', summary: '发布使用 pnpm', source: source('g-reuse'),
	});
	assert.equal(reused.status, 'active');
	assert.equal(reused.id, c.entry!.id);
	assert.equal((await store.get(a.entry!.id))?.status, 'superseded');
	assert.equal((await store.get(b.entry!.id))?.status, 'superseded');
	const afterC = await store.get(c.entry!.id);
	assert.ok(afterC?.supersedes.includes(a.entry!.id) && afterC.supersedes.includes(b.entry!.id));
	assert.equal(afterC?.evidence.length, 2);
	await undoLast(store);
	assert.equal((await store.get(a.entry!.id))?.status, 'active', '一次撤销必须恢复 A');
	assert.equal((await store.get(b.entry!.id))?.status, 'active', '一次撤销必须恢复 B');
	const restoredC = await store.get(c.entry!.id);
	assert.equal(restoredC?.status, 'active');
	assert.equal(restoredC?.evidence.length, 1, '复用目标不得残留新增证据');
	assert.equal(restoredC?.supersedes.includes(a.entry!.id), false);

	// 新建版本取代 A、B 同样一次撤销恢复全部旧条目并移除新版本。
	const fresh = await write('更正数据库迁移和前端构建决定：以后统一使用 bun', {
		action: 'supersede', replaces: [a.entry!.id, b.entry!.id], category: 'decision',
		title: '项目决定：bun', summary: '统一使用 bun', source: source('g-bun'),
	});
	assert.equal(fresh.status, 'active');
	assert.equal((await store.get(a.entry!.id))?.status, 'superseded');
	assert.equal((await store.get(b.entry!.id))?.status, 'superseded');
	await undoLast(store);
	assert.equal((await store.get(a.entry!.id))?.status, 'active');
	assert.equal((await store.get(b.entry!.id))?.status, 'active');
	assert.equal(await store.get(fresh.entry!.id), undefined);
});

void test('完整拉丁词与数字核对：npm 不能命中 pnpm，小数值不能命中大数值', async () => {
	const host = memoryDrive();
	const store = await openMemoryStore({ drive: host.drive, journal: host.journal, workspacePath: '/工作区/甲' });
	const write = (instruction: string, input: Omit<ExplicitMemoryWriteRequest, 'instruction' | 'store'>) =>
		performExplicitMemoryWrite({ ...input, instruction, store });

	const pnpm = await write('记住：以后项目统一使用 pnpm', {
		action: 'remember', category: 'decision', title: '项目决定：pnpm', summary: '统一使用 pnpm', source: source('v-pnpm'),
	});
	assert.equal(pnpm.status, 'active');
	await assert.rejects(write('记住：以后项目统一使用 pnpm', {
		action: 'remember', category: 'decision', title: '项目决定：npm', summary: '统一使用 npm', source: source('v-npm'),
	}), /不一致/u);
	await assert.rejects(write('记住：以后项目统一使用 pnpm', {
		action: 'remember', category: 'decision', title: '项目决定：pnpm', summary: '统一使用 npm', source: source('v-npm2'),
	}), /不一致/u);

	const retries = await write('记住：重试次数为 12', {
		action: 'remember', category: 'decision', title: '重试次数为12', summary: '重试次数为12', source: source('v-retry'),
	});
	assert.equal(retries.status, 'active');
	await assert.rejects(write('记住：重试次数为 12', {
		action: 'remember', category: 'decision', title: '重试次数为2', summary: '重试次数为2', source: source('v-retry2'),
	}), /不一致/u);

	const version = await write('记住：接口版本为 1.2.3', {
		action: 'remember', category: 'decision', title: '接口版本为1.2.3', summary: '接口版本为1.2.3', source: source('v-version'),
	});
	assert.equal(version.status, 'active');
	await assert.rejects(write('记住：接口版本为 1.2.3', {
		action: 'remember', category: 'decision', title: '接口版本为1.2', summary: '接口版本为1.2', source: source('v-version2'),
	}), /不一致/u);

	const size = await write('记住：上传限制为 2.5 GB', {
		action: 'remember', category: 'decision', title: '上传限制为2.5GB', summary: '上传限制为2.5GB', source: source('v-size'),
	});
	assert.equal(size.status, 'active');
	await assert.rejects(write('记住：上传限制为 2.5 GB', {
		action: 'remember', category: 'decision', title: '上传限制为2.5', summary: '上传限制为2.5', source: source('v-size2'),
	}), /不一致/u);
	await assert.rejects(write('记住：上传限制为 2.5 GB', {
		action: 'remember', category: 'decision', title: '上传限制为25GB', summary: '上传限制为25GB', source: source('v-size3'),
	}), /不一致/u);

	const large = await write('记住：缓存上限为 1,000 MB', {
		action: 'remember', category: 'decision', title: '缓存上限为1000MB', summary: '缓存上限为1000MB', source: source('v-large'),
	});
	assert.equal(large.status, 'active');
	await assert.rejects(write('记住：缓存上限为 1,000 MB', {
		action: 'remember', category: 'decision', title: '缓存上限为100MB', summary: '缓存上限为100MB', source: source('v-large2'),
	}), /不一致/u);
});

void test('改删目标唯一性：同主题不同对象、冲突值和不能唯一定位都拒绝，明确 ID 仍可用', async () => {
	const host = memoryDrive();
	const store = await openMemoryStore({ drive: host.drive, journal: host.journal, workspacePath: '/工作区/甲' });
	const write = (instruction: string, input: Omit<ExplicitMemoryWriteRequest, 'instruction' | 'store'>) =>
		performExplicitMemoryWrite({ ...input, instruction, store });

	const dark = await write('记住：我的偏好是深色主题', {
		action: 'remember', category: 'preference', title: '偏好：深色主题', summary: '深色主题', source: source('t-dark'),
	});
	assert.equal(dark.status, 'active');
	await assert.rejects(write('删除我的浅色主题偏好', {
		action: 'forget', id: dark.entry!.id, source: source('t-light'),
	}), /没有指向|不能唯一/u);
	assert.equal((await store.get(dark.entry!.id))?.status, 'active');

	const database = await write('记住：数据库迁移前要备份', {
		action: 'remember', category: 'decision', title: '数据库迁移前要备份', summary: '数据库迁移前要备份', source: source('t-db'),
	});
	assert.equal(database.status, 'active');
	await assert.rejects(write('停用数据库加密的项目决定', {
		action: 'disable', id: database.entry!.id, source: source('t-encrypt'),
	}), /没有指向|不能唯一/u);
	assert.equal((await store.get(database.entry!.id))?.status, 'active');

	// 两条有效条目共享前缀对象时，剩余对象不能唯一定位，必须拒绝。
	const daily = await store.save({
		category: 'decision', status: 'active', title: '数据库备份：每日', summary: '每天备份数据库', sources: [source('t-daily')],
	});
	const weekly = await store.save({
		category: 'decision', status: 'active', title: '数据库备份：每周', summary: '每周备份数据库', sources: [source('t-weekly')],
	});
	await assert.rejects(write('停用数据库备份决定', {
		action: 'disable', id: daily.id, source: source('t-ambiguous'),
	}), /不能唯一/u);
	assert.equal((await store.get(daily.id))?.status, 'active');
	// 明确写出 ID 时仍可唯一定位。
	const byId = await write(`停用记忆 ${daily.id}`, { action: 'disable', id: daily.id, source: source('t-id') });
	assert.equal(byId.status, 'disabled');
	assert.equal((await store.get(weekly.id))?.status, 'active');

	// 明确值冲突不能只因共享对象前缀就放行。
	const npmBackup = await write('记住：数据库备份使用 npm', {
		action: 'remember', category: 'decision', title: '数据库备份：npm', summary: '数据库备份使用 npm', source: source('t-npm'),
	});
	assert.equal(npmBackup.status, 'active');
	await assert.rejects(write('删除数据库备份 pnpm 决定', {
		action: 'forget', id: npmBackup.entry!.id, source: source('t-pnpm'),
	}), /没有指向|不能唯一|没有明确要求/u);
	assert.equal((await store.get(npmBackup.entry!.id))?.status, 'active');
});

void test('无对象撤销只指最近一次记忆操作，点名目标仍核对且忽略模型旧 ID', async () => {
	const host = memoryDrive();
	const store = await openMemoryStore({ drive: host.drive, journal: host.journal, workspacePath: '/工作区/甲' });
	const write = (instruction: string, input: Omit<ExplicitMemoryWriteRequest, 'instruction' | 'store'>) =>
		performExplicitMemoryWrite({ ...input, instruction, store });

	const blue = await write('记住：我的偏好是蓝色', {
		action: 'remember', category: 'preference', title: '偏好：蓝色', summary: '蓝色', source: source('u-blue'),
	});
	const green = await write('记住：我的偏好是绿色', {
		action: 'remember', category: 'preference', title: '偏好：绿色', summary: '绿色', source: source('u-green'),
	});
	assert.ok(blue.entry && green.entry);

	await assert.rejects(write('撤销刚才的排版', { action: 'undo', source: source('u-layout') }), /没有明确要求/u);
	await assert.rejects(write('撤销关于打印机的记忆', { action: 'undo', source: source('u-printer') }), /没有指向|没有明确要求/u);
	assert.equal((await store.get(green.entry.id))?.status, 'active');

	// 模型即使传旧操作 ID，也只能撤销真正的最近一次操作。
	await write('撤销刚才的记忆操作', { action: 'undo', id: 'old-operation-id', source: source('u-latest1') });
	assert.equal(await store.get(green.entry.id), undefined);
	assert.equal((await store.get(blue.entry.id))?.status, 'active');

	const yellow = await write('记住：我的偏好是黄色', {
		action: 'remember', category: 'preference', title: '偏好：黄色', summary: '黄色', source: source('u-yellow'),
	});
	await write('撤销上一条记忆操作', { action: 'undo', source: source('u-latest2') });
	assert.equal(await store.get(yellow.entry!.id), undefined);
	assert.equal((await store.get(blue.entry.id))?.status, 'active');

	await write('撤销刚才的记忆', { action: 'undo', source: source('u-latest3') });
	assert.equal(await store.get(blue.entry.id), undefined);

	// 点名具体目标仍核对，并只撤销最近一次匹配的操作。
	const blue2 = await write('记住：我的偏好是蓝色', {
		action: 'remember', category: 'preference', title: '偏好：蓝色', summary: '蓝色', source: source('u-blue2'),
	});
	const red = await write('记住：我的偏好是红色', {
		action: 'remember', category: 'preference', title: '偏好：红色', summary: '红色', source: source('u-red'),
	});
	assert.ok(blue2.entry && red.entry);
	await assert.rejects(write('撤销刚才的绿色偏好记忆', { action: 'undo', source: source('u-wrong-target') }), /没有指向/u);
	assert.equal((await store.get(red.entry.id))?.status, 'active');
	const undone = await write('撤销刚才的红色偏好记忆', { action: 'undo', source: source('u-target') });
	assert.equal(undone.action, 'undo');
	assert.equal(await store.get(red.entry.id), undefined);
	assert.equal((await store.get(blue2.entry.id))?.status, 'active');
});

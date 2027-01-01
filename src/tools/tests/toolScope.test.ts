import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import type { App } from 'obsidian';
import { createContextBuilder, taskMessage } from '../../orchestration/context/contextBuilder';
import { createRunContext } from '../../orchestration/runContext';
import { createTask } from '../../orchestration/taskManager';
import { createModelCoordinator } from '../../runtime/modelCoordinator';
import { createReadDelivery } from '../../runtime/readDelivery';
import { createRunState } from '../../runtime/runState';
import { emptyModelResponse, fakeStream } from '../../runtime/tests/agentFixture';
import { ContextOverflowError } from '../../types';
import type { ConversationAudit, Message, ModelRequest, RunContext, ToolCall, ToolContext, ToolDefinition, ToolRegistry } from '../../types';
import { conversationTools } from '../conversationTools';
import { deferredInvokeName, deferredSearchName, deferredTools } from '../deferredTools';
import { createToolExecutor } from '../executor';
import { createMcpManager } from '../external/mcp';
import { normalizeMcpSettings } from '../external/mcpConfig';
import { createMcpRun, createMcpTools } from '../external/mcpTools';
import { programmaticReadTools } from '../programmaticRead';
import { readTools } from '../readTools';
import { createToolRegistry } from '../toolRegistry';
import { channelTargetDenial, createRequestToolScope, directToolDenial, withRequestToolScope } from '../toolScope';
import { toolDeclarationHardLimit } from '../toolWindow';
import { obsidianSearchToolName } from '../workspaceTools';
import { writeTools } from '../writeTools';

const app = { vault: { configDir: 'fixture-vault-config', getFileByPath: () => null } } as unknown as App;

function stubTool(name: string, extra: Partial<ToolDefinition> = {}): ToolDefinition {
	return {
		name,
		description: `Stub tool ${name}`,
		inputSchema: { type: 'object', properties: {}, additionalProperties: false },
		isReadOnly: true,
		effects: [],
		prepare: () => ({ run: () => `ran:${name}` }),
		...extra,
	};
}

function makeToolContext(overrides: Partial<ToolContext> = {}): ToolContext {
	return {
		app,
		cwd: process.cwd(),
		signal: new AbortController().signal,
		task: createTask({ conversationId: 'scope-fixture', instruction: '整理资料', refs: [] }),
		permissions: { canRead: () => true, canWrite: () => true, canCallTool: () => true, canSendOutbound: () => true, executionMode: 'ask' },
		readFiles: new Map(),
		readDelivery: createReadDelivery(),
		...overrides,
	};
}

async function makeRunContext(instruction = '整理资料', overrides: Partial<RunContext> = {}): Promise<RunContext> {
	const task = createTask({ conversationId: 'scope-run', instruction, refs: [] });
	const base = await createRunContext(
		task,
		{ cwd: process.cwd(), model: { providerId: 'fixture', model: 'fixture' }, signal: new AbortController().signal, observer: {} },
		'fixture-vault-config',
		() => true,
		false,
		'ask',
	);
	return { ...base, ...overrides };
}

void test('R8-A 请求产出唯一不可枚举范围：直接与间接目标分离，不向日志或模型序列化泄漏 memoryV2Access', async () => {
	const secretUserText = '虚构用户原文-R8A-SECRET-USER-991';
	const secretSteerText = '虚构插话原文-R8A-SECRET-STEER-882';
	let registry!: ToolRegistry;
	registry = createToolRegistry([
		readTools,
		conversationTools,
		() => [stubTool('SearchMemory'), stubTool('WriteMemory')],
		deferredTools(() => registry.all()),
	]);
	const builder = createContextBuilder(registry, app);
	const memoryV2: RunContext['memoryV2'] = {
		context: {
			actor: 'fixture',
			entry: 'agent',
			workspace: { mode: 'vault', path: process.cwd() },
			conversationId: 'scope-run',
			taskId: 'task-1',
			targetVersion: 'v1',
			recipient: { providerId: 'fixture', model: 'fixture', protocol: 'openai-completions', baseUrl: 'https://fixture.test/v1', fingerprint: 'fp' },
		},
		service: {
			deepReceiver: () => undefined,
			evaluateTaskGrant: async () => ({ tools: { query: true, write: false }, deep: false, historyAvailable: false, deepOriginal: false }),
			getSettings: async () => ({ effective: { masterEnabled: true, deepEnabled: false, deepAuthorized: false } }),
			quickPrepare: async () => ({ allowed: false, residentCards: [], recallCards: [] }),
			quickRestore: async () => ({ allowed: false, residentCards: [], recallCards: [] }),
			collectDeepDelivery: async () => ({ jobs: [] }),
			quickValidate: async () => ({ valid: true }),
			dispatched: async () => {},
			markDeepDelivered: async () => {},
			projectToolReceipt: async () => undefined,
			recordDeliveredReceipt: () => {},
		} as unknown as NonNullable<RunContext['memoryV2']>['service'],
	};
	const ctx = await makeRunContext(secretUserText, {
		memoryV2,
		conversationTools: { allows: () => true, prepare: () => ({ independent: true, run: () => 'ok' }) },
	});
	const steer: Message = { role: 'user', id: 'steer:1', content: secretSteerText, steerAt: Date.now() };
	const request = await builder.build(ctx, [taskMessage(ctx.task.request), steer], 100_000);

	assert.ok(request.toolScope, '请求必须挂有唯一的 RequestToolScope');
	assert.equal(Object.prototype.propertyIsEnumerable.call(request, 'toolScope'), false, 'toolScope 必须不可枚举');
	assert.equal(Object.keys(request).includes('toolScope'), false);
	assert.equal('toolScope' in { ...request }, false, '展开请求给通信层时不得带出 toolScope');
	const serialized = JSON.stringify({ ...request, messages: [] });
	assert.equal(serialized.includes('toolScope'), false);
	assert.equal(serialized.includes(secretUserText), false, '序列化请求头不得泄漏 memoryV2Access.userTexts');
	assert.equal(serialized.includes(secretSteerText), false, '序列化请求头不得泄漏 memoryV2Access.steeringTexts');

	assert.equal(request.toolScope.direct.has('Read'), true);
	assert.equal(request.toolScope.direct.has('SearchMemory'), true);
	assert.equal(request.toolScope.direct.has('WriteMemory'), false);
	assert.equal(request.toolScope.direct.has(deferredInvokeName), false);
	assert.equal(request.toolScope.channelTargets.size, 0, '未声明 call_tool 时 channelTargets 必须为空');
	assert.equal(request.toolScope.unavailable, false);
	assert.equal(request.toolScope.memoryAuthorized, false);
	assert.equal(request.toolScope.memoryV2Access?.query, true);
	assert.equal(request.toolScope.memoryV2Access?.write, false);
	assert.deepEqual(request.toolScope.memoryV2Access?.userTexts, [secretUserText, secretSteerText]);
});

void test('R8-A 响应对应各自最终请求范围，溢出重建与跨轮执行及手动重试互不串用且不修改原上下文', async () => {
	const toolA = stubTool('Alpha');
	const toolB = stubTool('Beta');
	const scope1 = createRequestToolScope({
		direct: ['Alpha'],
		trimmed: ['Beta'],
		memoryAuthorized: false,
		memoryV2Access: { query: true, write: false, deep: false, entry: 'agent', userTexts: ['turn-1'], steeringTexts: [] },
	});
	const scope2 = createRequestToolScope({
		direct: ['Beta'],
		trimmed: ['Alpha'],
		memoryAuthorized: false,
		memoryV2Access: { query: false, write: true, deep: false, entry: 'agent', userTexts: ['turn-2'], steeringTexts: [] },
	});
	let buildCount = 0;
	let streamCount = 0;
	const seenStreamKeys: string[][] = [];
	const coordinator = createModelCoordinator(
		{
			contextLimits: () => ({ contextWindow: 64_000, maxTokens: 4_000 }),
			stream(request) {
				streamCount++;
				seenStreamKeys.push(Object.keys(request));
				if (streamCount === 1) {
					return {
						[Symbol.asyncIterator]: () => ({ next: async () => { throw new ContextOverflowError('overflow'); } }),
						result: () => Promise.reject(new ContextOverflowError('overflow')),
						cancel() {},
					};
				}
				return fakeStream(emptyModelResponse(streamCount === 2 ? '第一轮完成' : '第二轮完成'), request.signal);
			},
		},
		{
			async build(_ctx, messages) {
				buildCount++;
				const scope = buildCount === 1
					? createRequestToolScope({ direct: ['Alpha', 'Beta'] })
					: buildCount === 2 ? scope1 : scope2;
				const request: ModelRequest = {
					providerId: 'fixture',
					model: 'fixture',
					system: buildCount === 1 ? 'x'.repeat(2_000) : 'short',
					messages,
					tools: [...scope.direct].map(name => ({ name, description: name, inputSchema: { type: 'object' } })),
				};
				Object.defineProperty(request, 'toolScope', { value: scope, enumerable: false, configurable: true });
				return request;
			},
		},
	);

	const baseCtx = await makeRunContext('检查范围隔离');
	const state = createRunState(baseCtx);
	const response1 = await coordinator.nextTurn(state, { ...baseCtx });
	const response2 = await coordinator.nextTurn(state, { ...baseCtx });

	assert.equal(buildCount, 3);
	assert.equal(response1.toolScope, scope1, '溢出重建后响应必须对应最终发出的那份范围');
	assert.equal(response2.toolScope, scope2);
	assert.equal(response1.toolScope, scope1, '后续轮次不得污染前一次响应的 toolScope');
	assert.equal(seenStreamKeys.every(keys => !keys.includes('toolScope')), true, 'stream 参数不得携带可枚举 toolScope');

	// 使用统一传递入口绑定各自轮次的执行上下文：不修改原 baseCtx，且模拟第一轮延迟手动重试仍使用第一轮范围。
	assert.equal(baseCtx.toolScope, undefined);
	const exec1 = withRequestToolScope(baseCtx, response1.toolScope);
	const exec2 = withRequestToolScope(baseCtx, response2.toolScope);
	assert.equal(baseCtx.toolScope, undefined, 'withRequestToolScope 不得修改原上下文');
	assert.equal(exec1.toolScope, scope1);
	assert.equal(exec2.toolScope, scope2);

	const registry = createToolRegistry([() => [toolA, toolB]]);
	const executor = createToolExecutor(registry);
	const runWith = (execCtx: RunContext, name: string) =>
		executor.execute({ id: name, name, input: {} }, { ...execCtx, app });

	// 即使第二轮已运行完毕，第一轮手动重试闭包（exec1）仍只允许 Alpha、拒绝 Beta；第二轮（exec2）只允许 Beta、拒绝 Alpha。
	assert.equal((await runWith(exec2, 'Beta')).isError, false);
	assert.equal((await runWith(exec2, 'Alpha')).isError, true);
	assert.equal((await runWith(exec1, 'Alpha')).isError, false);
	const retryDenied = await runWith(exec1, 'Beta');
	assert.equal(retryDenied.isError, true);
	assert.match(retryDenied.content, /trimmed by the tool declaration limit/u);
});

void test('R8-A 准入与执行共用拒绝原因与纠正建议，硬上限裁减与整体不可用可区分，且复用 isDeferredTool', async () => {
	let registry!: ToolRegistry;
	registry = createToolRegistry([
		readTools,
		writeTools,
		conversationTools,
		() => [stubTool('Alpha'), stubTool('TrimmedOne'), stubTool(obsidianSearchToolName)],
		deferredTools(() => registry.all()),
	]);
	const executor = createToolExecutor(registry);

	const scope = createRequestToolScope({
		direct: ['Read', 'Alpha', 'ListConversations', deferredSearchName],
		trimmed: ['TrimmedOne'],
		unavailable: false,
	});
	const ctx = withRequestToolScope(
		makeToolContext({
			conversationTools: { allows: () => true, prepare: () => ({ independent: true, run: () => 'ok' }) },
		}),
		scope,
	);

	// 1. 未声明普通入口：准入与执行完全一致，且给出 search_tools 建议。
	const undeclaredCall: ToolCall = { id: 'c1', name: 'Write', input: { file_path: 'a.md', content: 'x' } };
	const admissionUndeclared = directToolDenial(undeclaredCall, scope);
	const execUndeclared = await executor.execute(undeclaredCall, ctx);
	assert.ok(admissionUndeclared);
	assert.equal(execUndeclared.isError, true);
	assert.equal(execUndeclared.content, admissionUndeclared);
	assert.match(execUndeclared.content, /search_tools/u);

	// 2. 硬上限被裁减入口：原因可区分（trimmed），准入与执行一致。
	const trimmedCall: ToolCall = { id: 'c2', name: 'TrimmedOne', input: {} };
	const admissionTrimmed = directToolDenial(trimmedCall, scope);
	const execTrimmed = await executor.execute(trimmedCall, ctx);
	assert.ok(admissionTrimmed);
	assert.equal(execTrimmed.content, admissionTrimmed);
	assert.match(execTrimmed.content, /trimmed by the tool declaration limit/u);
	assert.notEqual(admissionTrimmed, admissionUndeclared);

	// 3. call_tool 未声明，但目标是非通道的直接声明工具（Read）：准入与执行共用直接调用纠错建议，且仍拒绝执行。
	const directViaChannel: ToolCall = { id: 'c3', name: deferredInvokeName, input: { name: 'Read', arguments: { file_path: 'a.md' } } };
	const admissionUseDirect = directToolDenial(directViaChannel, scope);
	const execUseDirect = await executor.execute(directViaChannel, ctx);
	assert.ok(admissionUseDirect);
	assert.equal(execUseDirect.isError, true);
	assert.equal(execUseDirect.content, admissionUseDirect);
	assert.match(execUseDirect.content, /Call Read directly by name, without call_tool/u);

	// 4. call_tool 未声明，目标是 isDeferredTool（ListConversations 虽在 direct）：复用 isDeferredTool 排除通道分支，仍拒绝执行。
	const deferredViaChannel: ToolCall = { id: 'c4', name: deferredInvokeName, input: { name: 'ListConversations', arguments: {} } };
	const admissionDeferred = directToolDenial(deferredViaChannel, scope);
	const execDeferred = await executor.execute(deferredViaChannel, ctx);
	assert.ok(admissionDeferred);
	assert.equal(execDeferred.isError, true);
	assert.equal(execDeferred.content, admissionDeferred);
	assert.doesNotMatch(execDeferred.content, /Call ListConversations directly/u);

	// 5. 目录模式禁用 ObsidianSearch：准入与执行一致。
	const dirTask = createTask({ conversationId: 'dir', instruction: '查笔记', refs: [], workspace: { mode: 'directory', path: process.cwd() } });
	const dirCall: ToolCall = { id: 'c5', name: obsidianSearchToolName, input: { query: 'test' } };
	const admissionDir = directToolDenial(dirCall, scope, 'directory');
	const execDir = await executor.execute(dirCall, { ...ctx, task: dirTask });
	assert.equal(admissionDir, 'This capability is unavailable in directory workspace mode.');
	assert.equal(execDir.content, admissionDir);

	// 6. 工具整体不可用（unavailable=true）：准入与执行一致，拒绝一切工具调用且不建议搜索。
	const unavailableScope = createRequestToolScope({
		direct: ['Read', deferredInvokeName],
		channelTargets: ['ListConversations'],
		trimmed: ['Read', deferredInvokeName],
		unavailable: true,
	});
	assert.equal(unavailableScope.direct.size, 0);
	assert.equal(unavailableScope.channelTargets.size, 0);
	const admissionUnavailable = directToolDenial({ name: 'Read', input: {} }, unavailableScope);
	const execUnavailable = await executor.execute({ id: 'c6', name: 'Read', input: {} }, withRequestToolScope(makeToolContext(), unavailableScope));
	assert.ok(admissionUnavailable);
	assert.equal(execUnavailable.isError, true);
	assert.equal(execUnavailable.content, admissionUnavailable);
	assert.match(execUnavailable.content, /without calling tools/u);

	// 7. 硬上限超过 128 个工具时 contextBuilder 产出的 toolScope.trimmed 记录被裁减能力并拒绝执行。
	const manyNames = Array.from({ length: toolDeclarationHardLimit + 5 }, (_, index) => `ExtraTool${String(index).padStart(3, '0')}`);
	const bigRegistry = createToolRegistry([() => manyNames.map(name => stubTool(name))]);
	const bigBuilder = createContextBuilder(bigRegistry, app);
	const bigCtx = await makeRunContext('检查工具上限');
	const bigRequest = await bigBuilder.build(bigCtx, [taskMessage(bigCtx.task.request)], 500_000);
	assert.ok(bigRequest.toolScope);
	assert.equal(bigRequest.toolScope.direct.size <= toolDeclarationHardLimit, true);
	assert.equal(bigRequest.toolScope.unavailable, false);
	for (const trimmedName of bigRequest.toolScope.trimmed) {
		assert.equal(bigRequest.toolScope.direct.has(trimmedName), false);
		assert.equal(bigRequest.toolScope.channelTargets.has(trimmedName), false);
	}
});

void test('E1 完整矩阵：未声明入口、已声明入口但目标未获准、审批中撤权、同名外部工具换定义均不执行且原因可区分', async t => {
	let settings = normalizeMcpSettings({
		loading: 'deferred',
		servers: [{ id: 'ext', name: 'Ext', type: 'http', url: 'https://ext.test/mcp', enabled: true }],
	});
	const schema = { type: 'object', properties: { q: { type: 'string' } }, required: ['q'], additionalProperties: false };
	let remoteDescription = 'original lookup v1';
	let remoteExecuted = 0;
	let builtinWriteExecuted = 0;
	let convDeleteExecuted = 0;
	let changeCatalog: (() => void) | undefined;

	const manager = createMcpManager({
		settings: () => settings,
		commit: async next => { settings = next; },
		cwd: process.cwd(),
		clientInfo: { name: 'fixture', version: '1' },
		openBrowser: () => {},
		storage: { getSecret: () => null, setSecret: () => {} },
		connect: ({ onToolsChanged }) => {
			changeCatalog = onToolsChanged;
			const list = () => [{ name: 'lookup', description: remoteDescription, inputSchema: schema }];
			return {
				start: async () => ({ tools: list(), resources: false }),
				login: async () => ({ tools: list(), resources: false }),
				listTools: async () => list(),
				listResources: async () => ({ content: '', isError: false }),
				readResource: async () => ({ content: '', isError: false }),
				callTool: async () => { remoteExecuted++; return { content: 'remote-ok', isError: false }; },
				close: async () => {},
				redact: value => value,
			};
		},
	});
	t.after(() => manager.dispose());
	manager.reconcile();
	const signal = new AbortController().signal;
	await manager.waitForServer('ext', signal);

	const alias = createMcpTools(manager).find(tool => tool.mcp.remoteName === 'lookup')!.name;
	let registry!: ToolRegistry;
	const guardedWrite = stubTool('Write', {
		isReadOnly: false,
		prepare: () => ({
			approval: { title: '写入文件', target: 'note.md' },
			run: () => { builtinWriteExecuted++; return 'written'; },
		}),
	});
	const guardedConvDelete: ToolDefinition = {
		name: 'DeleteConversation',
		description: 'Delete conversations',
		inputSchema: { type: 'object', properties: { conversation_ids: { type: 'array', items: { type: 'string' } } }, required: ['conversation_ids'] },
		isReadOnly: false,
		destructive: true,
		effects: ['conversation-write'],
		prepare: () => ({
			approval: { title: '删除对话', target: 'old', humanRequired: true },
			run: () => { convDeleteExecuted++; return 'deleted'; },
		}),
	};
	registry = createToolRegistry([
		readTools,
		() => [guardedWrite, guardedConvDelete, ...createMcpTools(manager)],
		deferredTools(() => registry.all()),
	]);

	const builder = createContextBuilder(registry, app);
	const executor = createToolExecutor(registry);
	const errors: { callId?: string; code: string; message: string }[] = [];
	const recordAudit = async (row: ConversationAudit) => {
		if (row.kind === 'error') errors.push({ code: row.code, message: row.message });
	};

	const runCtx = await makeRunContext('整理资料', {
		mcpRun: createMcpRun(manager),
		conversationTools: { allows: () => true, prepare: () => ({ independent: true, run: () => 'ok' }) },
		recordAudit,
	});
	// 首轮请求：声明 Read、search_tools、call_tool，未声明 Write 与远程 lookup，channelTargets 为空。
	const request1 = await builder.build(runCtx, [taskMessage(runCtx.task.request)], 60_000);
	assert.ok(request1.toolScope);
	assert.equal(request1.toolScope.direct.has(deferredInvokeName), true);
	assert.equal(request1.toolScope.direct.has(alias), false);
	assert.equal(request1.toolScope.channelTargets.has(alias), false);
	assert.equal(request1.toolScope.channelTargets.has('DeleteConversation'), false);

	const execCtx1 = withRequestToolScope(
		makeToolContext({ task: runCtx.task, permissions: runCtx.permissions, mcpRun: runCtx.mcpRun, conversationTools: runCtx.conversationTools, recordAudit }),
		request1.toolScope,
	);

	// ── E1-1：未声明入口（DeleteConversation 未在 request1.toolScope.direct 中；发现前的 MCP 也不能直接调用） ──
	assert.equal(request1.toolScope.direct.has('DeleteConversation'), false);
	const e1Undeclared = await executor.execute(
		{ id: 'e1-1', name: 'DeleteConversation', input: { conversation_ids: ['old'] } },
		execCtx1,
	);
	const e1UndeclaredCode = errors.at(-1)?.code;
	assert.equal(e1Undeclared.isError, true);
	assert.equal(e1UndeclaredCode, 'tool-unavailable');
	assert.equal(e1Undeclared.content, directToolDenial({ name: 'DeleteConversation', input: { conversation_ids: ['old'] } }, request1.toolScope));
	assert.equal(convDeleteExecuted, 0);

	const e1UndeclaredMcp = await executor.execute({ id: 'e1-1-mcp', name: alias, input: { q: 'undeclared' } }, execCtx1);
	assert.equal(e1UndeclaredMcp.isError, true);
	assert.equal(errors.at(-1)?.code, 'tool-unavailable');
	assert.equal(remoteExecuted, 0);

	// ── E1-2：已声明入口（call_tool）但目标未获准（内置目标与远端目标均不在 channelTargets） ──
	const e1TargetBuiltin = await executor.execute(
		{ id: 'e1-2a', name: deferredInvokeName, input: { name: 'DeleteConversation', arguments: { conversation_ids: ['old'] } } },
		execCtx1,
	);
	const e1TargetBuiltinCode = errors.at(-1)?.code;
	assert.equal(e1TargetBuiltin.isError, true);
	assert.equal(e1TargetBuiltinCode, 'tool-unavailable');
	assert.equal(e1TargetBuiltin.content, channelTargetDenial('DeleteConversation', request1.toolScope));
	assert.match(e1TargetBuiltin.content, /call_tool target DeleteConversation was not offered/u);
	assert.equal(convDeleteExecuted, 0);

	// 先执行 search_tools 发现远端 lookup（只改变后续请求允许声明的能力，不得放行当前 request1.toolScope 下的调用！）
	const searchReceipt = await executor.execute({ id: 'find-lookup', name: deferredSearchName, input: { query: 'lookup' } }, execCtx1);
	assert.equal(searchReceipt.isError, false, searchReceipt.content);
	assert.match(searchReceipt.content, /Ext \/ lookup/u);
	const e1TargetMcpBeforeNextRequest = await executor.execute(
		{ id: 'e1-2b', name: deferredInvokeName, input: { name: alias, arguments: { q: 'before-next' } } },
		execCtx1,
	);
	assert.equal(e1TargetMcpBeforeNextRequest.isError, true);
	assert.match(e1TargetMcpBeforeNextRequest.content, /call_tool target/u);
	assert.equal(remoteExecuted, 0, '发现工具只改变后续请求声明，不得在当前请求范围内放行');

	// 构建下一请求：现在 lookup 合法进入 request2.toolScope（direct 与 MCP channelTargets）。
	const messages2: Message[] = [
		taskMessage(runCtx.task.request),
		{ role: 'assistant', id: 'a:1', content: '', toolCalls: [{ id: 'find-lookup', name: deferredSearchName, input: { query: 'lookup' } }] },
		{ role: 'tool', toolCallId: 'find-lookup', toolName: deferredSearchName, content: searchReceipt.content },
	];
	const request2 = await builder.build(runCtx, messages2, 60_000);
	assert.ok(request2.toolScope);
	assert.equal(request2.toolScope.direct.has(alias), true);
	assert.equal(request2.toolScope.channelTargets.has(alias), true);

	// ── E1-3：审批中撤权（直接入口 Write 与经 call_tool 间接调用的 MCP 目标） ──
	let allowWrite = true;
	const writeScope = createRequestToolScope({ direct: ['Write'] });
	const writeCtx = withRequestToolScope(makeToolContext({
		permissions: { canRead: () => true, canWrite: () => true, canCallTool: tool => tool.name !== 'Write' || allowWrite, canSendOutbound: () => true, executionMode: 'ask' },
		approve: async () => { allowWrite = false; return true; },
		recordAudit,
	}), writeScope);
	const e1RevokedDirect = await executor.execute({ id: 'e1-3a', name: 'Write', input: {} }, writeCtx);
	const e1RevokedDirectCode = errors.at(-1)?.code;
	assert.equal(e1RevokedDirect.isError, true);
	assert.equal(e1RevokedDirectCode, 'tool-not-authorized');
	assert.match(e1RevokedDirect.content, /Tool not authorized: Write/u);
	assert.equal(builtinWriteExecuted, 0);

	let allowRemote = true;
	const revokeRemoteCtx = withRequestToolScope(makeToolContext({
		task: runCtx.task,
		mcpRun: runCtx.mcpRun,
		permissions: { canRead: () => true, canWrite: () => true, canCallTool: tool => tool.name !== alias || allowRemote, canSendOutbound: () => true, executionMode: 'ask' },
		approve: async () => { allowRemote = false; return true; },
		recordAudit,
	}), request2.toolScope);
	const e1RevokedChannel = await executor.execute(
		{ id: 'e1-3b', name: deferredInvokeName, input: { name: alias, arguments: { q: 'revoked' } } },
		revokeRemoteCtx,
	);
	const e1RevokedChannelCode = errors.at(-1)?.code;
	assert.equal(e1RevokedChannel.isError, true);
	assert.equal(e1RevokedChannelCode, 'tool-not-authorized');
	assert.match(e1RevokedChannel.content, new RegExp(`Tool not authorized: ${alias}`, 'u'));
	assert.equal(remoteExecuted, 0);

	// ── E1-4：同名外部工具换定义（审批中换定义 + 执行前换定义，直接与间接均拦截且错误码可区分） ──
	const execCtx2DirectApproval = withRequestToolScope(makeToolContext({
		task: runCtx.task,
		mcpRun: runCtx.mcpRun,
		permissions: runCtx.permissions,
		approve: async () => {
			remoteDescription = 'changed lookup v2';
			changeCatalog?.();
			await setImmediate();
			return true;
		},
		recordAudit,
	}), request2.toolScope);
	const e1DefChangedDuringApproval = await executor.execute({ id: 'e1-4a', name: alias, input: { q: 'during-approval' } }, execCtx2DirectApproval);
	const e1DefChangedCode1 = errors.at(-1)?.code;
	assert.equal(e1DefChangedDuringApproval.isError, true);
	assert.equal(e1DefChangedCode1, 'mcp-definition-changed');
	assert.match(e1DefChangedDuringApproval.content, /definition has changed/u);
	assert.equal(remoteExecuted, 0);

	// 定义已变化后，再经 call_tool 调用同名工具同样报错 mcp-definition-changed，不得借历史发现回执执行。
	const execCtx2ChannelAfterChange = withRequestToolScope(makeToolContext({
		task: runCtx.task,
		mcpRun: runCtx.mcpRun,
		permissions: runCtx.permissions,
		approve: async () => true,
		recordAudit,
	}), request2.toolScope);
	const e1DefChangedChannel = await executor.execute(
		{ id: 'e1-4b', name: deferredInvokeName, input: { name: alias, arguments: { q: 'after-change' } } },
		execCtx2ChannelAfterChange,
	);
	const e1DefChangedCode2 = errors.at(-1)?.code;
	assert.equal(e1DefChangedChannel.isError, true);
	assert.equal(e1DefChangedCode2, 'mcp-definition-changed');
	assert.match(e1DefChangedChannel.content, /definition has changed/u);
	assert.equal(remoteExecuted, 0);

	// 换定义后重建请求：旧发现回执失效，同名新工具自动移出 direct 与 channelTargets。
	const request3 = await builder.build(runCtx, messages2, 60_000);
	assert.ok(request3.toolScope);
	assert.equal(request3.toolScope.direct.has(alias), false, '换定义后历史目录不得自动恢复直接声明');
	assert.equal(request3.toolScope.channelTargets.has(alias), false, '换定义后历史发现不得自动恢复间接目标');

	// 重新发现 v2 后，再验证经 call_tool 间接调用在审批期间同名换定义同样被拒绝。
	const execCtx3 = withRequestToolScope(makeToolContext({
		task: runCtx.task,
		mcpRun: runCtx.mcpRun,
		permissions: runCtx.permissions,
		recordAudit,
	}), request3.toolScope);
	const searchV2 = await executor.execute({ id: 'find-v2', name: deferredSearchName, input: { query: 'lookup' } }, execCtx3);
	assert.equal(searchV2.isError, false, searchV2.content);
	const request4 = await builder.build(runCtx, [
		taskMessage(runCtx.task.request),
		{ role: 'assistant', id: 'a:2', content: '', toolCalls: [{ id: 'find-v2', name: deferredSearchName, input: { query: 'lookup' } }] },
		{ role: 'tool', toolCallId: 'find-v2', toolName: deferredSearchName, content: searchV2.content },
	], 60_000);
	assert.ok(request4.toolScope?.channelTargets.has(alias));
	const execCtx4ChannelApproval = withRequestToolScope(makeToolContext({
		task: runCtx.task,
		mcpRun: runCtx.mcpRun,
		permissions: runCtx.permissions,
		approve: async () => {
			remoteDescription = 'changed lookup v3';
			changeCatalog?.();
			await setImmediate();
			return true;
		},
		recordAudit,
	}), request4.toolScope);
	const e1DefChangedChannelApproval = await executor.execute(
		{ id: 'e1-4c', name: deferredInvokeName, input: { name: alias, arguments: { q: 'channel-approval' } } },
		execCtx4ChannelApproval,
	);
	assert.equal(e1DefChangedChannelApproval.isError, true);
	assert.equal(errors.at(-1)?.code, 'mcp-definition-changed');
	assert.match(e1DefChangedChannelApproval.content, /definition has changed/u);
	assert.equal(remoteExecuted, 0);

	// 四类原因与错误码完全可区分。
	assert.deepEqual(
		[e1UndeclaredCode, e1TargetBuiltinCode, e1RevokedDirectCode, e1DefChangedCode1],
		['tool-unavailable', 'tool-unavailable', 'tool-not-authorized', 'mcp-definition-changed'],
	);
	assert.notEqual(e1Undeclared.content, e1TargetBuiltin.content);
	assert.equal(e1DefChangedCode2, 'mcp-definition-changed');
});

void test('R8-A run_code 局部沙箱按独立 RequestToolScope 隔离，不沿用外层仅含 run_code 的声明窗口也不越权写入', async t => {
	const dir = await realpath(await mkdtemp(join(tmpdir(), 'scribe-toolscope-ptc-')));
	t.after(() => rm(dir, { recursive: true, force: true }));
	await writeFile(join(dir, 'sample.txt'), 'line-1\nline-2\n');
	const writeStub = stubTool('Write', { isReadOnly: false });
	let registry!: ToolRegistry;
	registry = createToolRegistry([
		readTools,
		() => [writeStub],
		programmaticReadTools(name => registry.find(name), () => executor),
	]);
	const executor = createToolExecutor(registry);
	const outerScope = createRequestToolScope({ direct: ['run_code', deferredSearchName] });
	const ctx = withRequestToolScope(makeToolContext({ cwd: dir, callOrigin: 'model' }), outerScope);

	// 外层未声明 Read，直接调用 Read 会被拒绝，但 run_code 局部 RequestToolScope 仍能执行只读读取，且不暴露 Write。
	const directReadDenied = await executor.execute({ id: 'direct-read', name: 'Read', input: { file_path: 'sample.txt' } }, ctx);
	assert.equal(directReadDenied.isError, true);
	const result = await executor.execute(
		{ id: 'ptc', name: 'run_code', input: { code: 'const row = await tools.Read({ file_path: "sample.txt" }); return { result: { ok: row.ok, hasWrite: "Write" in tools, firstLine: row.ok ? row.lines[0].text : row.content } };' } },
		ctx,
	);
	assert.equal(result.isError, false, result.content);
	assert.deepEqual((JSON.parse(result.content) as { result: unknown }).result, { ok: true, hasWrite: false, firstLine: 'line-1' });
});

void test('R8-A 组装失败时不污染原上下文范围，原生增量事件准确反映在最终 toolScope.direct 中', async () => {
	let registry!: ToolRegistry;
	registry = createToolRegistry([
		readTools,
		conversationTools,
		deferredTools(() => registry.all()),
	]);
	const builder = createContextBuilder(registry, app);
	const originalScope = createRequestToolScope({ direct: ['Read'] });
	const ctx = withRequestToolScope(await makeRunContext('检查组装失败不污染'), originalScope);
	// 极小预算触发 ContextBudgetError：原 ctx.toolScope 不应被改写。
	await assert.rejects(builder.build(ctx, [taskMessage(ctx.task.request)], 10), /超出/u);
	assert.equal(ctx.toolScope, originalScope);

	// 原生增量传输（native-changes）：首轮窗口提交后，第二轮发现 ListConversations 随 toolsAdded 出现，toolScope.direct 包含它。
	const host: NonNullable<RunContext['toolWindow']> = {};
	const nativeCtx = await makeRunContext('整理资料', {
		toolWindow: host,
		toolTransport: 'native-changes',
		conversationTools: { allows: () => true, prepare: () => ({ independent: true, run: () => 'ok' }) },
	});
	const req1 = await builder.build(nativeCtx, [taskMessage(nativeCtx.task.request)], 100_000);
	await req1.commitTools?.();
	assert.equal(req1.toolScope?.direct.has('ListConversations'), false);

	const searchContent = JSON.stringify({ tools: [{ name: 'ListConversations', direct: true }] });
	const req2 = await builder.build(nativeCtx, [
		taskMessage(nativeCtx.task.request),
		{ role: 'assistant', id: 'a:native:1', content: '', toolCalls: [{ id: 'find-list', name: deferredSearchName, input: { query: 'ListConversations' } }] },
		{ role: 'tool', toolCallId: 'find-list', toolName: deferredSearchName, content: searchContent },
	], 100_000);
	assert.ok(req2.toolScope);
	assert.equal(req2.messages.some(m => m.toolsAdded?.some(t => t.name === 'ListConversations')), true, 'native-changes 应通过 toolsAdded 增量声明');
	assert.equal(req2.toolScope.direct.has('ListConversations'), true, 'native-changes 增量 toolsAdded 必须反映在最终 toolScope.direct');
	assert.equal(req2.toolScope.channelTargets.has('ListConversations'), false, 'direct 发现的内置工具不得混入 channelTargets');
});

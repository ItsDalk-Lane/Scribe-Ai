// S1 第一阶段：在实际旧实现上实测两个工作区与四类会话的基线行为。
// 全部使用虚构数据，只写入本次隔离的工作目录内部，并把脱敏摘要写到证据文件。
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { App } from 'obsidian';
import { createConversationStore } from '../../src/orchestration/storage/conversationStore';
import { initializeLocalState } from '../../src/orchestration/storage/localState';
import { testSecretStorage } from '../../src/orchestration/tests/testSecretStorage';
import { createLongTermMemoryService } from '../../src/orchestration/memory/runtime';
import { createConversationSourceRef } from '../../src/orchestration/memory/sources';
import { memoryWorkspacePath } from '../../src/orchestration/memory/runtime';
import { normalizeMemoryConsolidationSettings, normalizeMemorySettings } from '../../src/orchestration/memory/settings';
import { retrospectiveRunEligibility } from '../../src/orchestration/memory/retrospectiveInput';
import { freezeMemoryGrant, markMemoryGrantDenied, memoryGrantWasDenied } from '../../src/orchestration/memory/grant';
import { workspaceScope } from '../../src/orchestration/memory/paths';
import { workspaceVersion } from '../../src/orchestration/workspace';
import { normalizeSettings } from '../../src/orchestration/settings/defaults';
import { createSessionController } from '../../src/orchestration/sessionController';
import { createContextBuilder } from '../../src/orchestration/context/contextBuilder';
import { createModelCoordinator } from '../../src/runtime/modelCoordinator';
import { createToolCoordinator } from '../../src/runtime/toolCoordinator';
import { createToolExecutor } from '../../src/tools/executor';
import { createToolRegistry } from '../../src/tools';
import { memoryTools } from '../../src/tools/memoryTools';
import { reportToParentTool, subagentTools } from '../../src/tools/subagentTools';
import { readTools } from '../../src/tools/readTools';
import { searchTools } from '../../src/tools/searchTools';
import { writeTools } from '../../src/tools/writeTools';
import { backupTools } from '../../src/tools/backupTools';
import { chatTaskTools } from '../../src/tools/chatTaskTools';
import { bindAgent } from '../../src/runtime/createAgent';
import { createAgentLoop } from '../../src/runtime/agentLoop';
import { createRunState } from '../../src/runtime/runState';
import { emptyModelResponse } from '../../src/runtime/tests/agentFixture';
import type { ModelRequest, ModelResponse, ModelService, ModelStream, RuntimeLayer } from '../../src/types';

const REPO = process.cwd();
const evidencePath = resolve(process.argv[2] ?? join(REPO, 'docs/agent-memory-v2/s1-impl/evidence/old-implementation-baseline.json'));
const workRoot = resolve(process.argv[3] ?? join(REPO, 'docs/agent-memory-v2/s1-impl/.work'));
const CREATED = 1767225600000;
const MODEL = { providerId: 'test-provider', model: 'baseline-model' };
const GLOBAL_IDS = ['fixture-pref-global'];
const ALPHA_IDS = ['fixture-dec-alpha', 'fixture-exp-alpha'];
const BETA_IDS = ['fixture-dec-beta', 'fixture-exp-beta'];
const FIXTURE_IDS = [...GLOBAL_IDS, ...ALPHA_IDS, ...BETA_IDS];

const hasFixtureId = (text: string) => FIXTURE_IDS.filter((id) => text.includes(id));

function streamFrom(responder: (request: ModelRequest, index: number) => ModelResponse) {
	const requests: ModelRequest[] = [];
	const service: Pick<ModelService, 'stream' | 'contextLimits' | 'tracksDispatch'> = {
		tracksDispatch: true,
		contextLimits: () => ({ contextWindow: 128_000, maxTokens: 8192 }),
		stream(request: ModelRequest): ModelStream {
			const response = Promise.resolve().then(async () => {
				await request.beforeSend?.('https://fixture.test/chat');
				await request.onDispatch?.('https://fixture.test/chat', 0);
				requests.push(request);
				return responder(request, requests.length);
			});
			return {
				async *[Symbol.asyncIterator]() {
					const value = await response;
					request.signal.throwIfAborted();
					yield { type: 'text_delta', delta: value.content, contentIndex: 0 };
				},
				result: () => response,
				cancel() {},
			};
		},
	};
	return { service, requests };
}

function testApp(cwd: string) {
	const secrets = testSecretStorage();
	const app = {
		secretStorage: secrets,
		workspace: { getActiveFile: () => null },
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
			getAbstractFileByPath: () => null,
			getMarkdownFiles: () => [],
			create: async () => {},
			process: async () => {},
		},
	} as unknown as App;
	return { app, secrets };
}

async function seedVault(root: string) {
	const vault = join(root, 'vault');
	const alpha = await realpath(join(root, 'workspace-alpha'));
	const beta = await realpath(join(root, 'workspace-beta'));
	await mkdir(join(vault, '.scribe-ai', 'conversations'), { recursive: true });
	const store = createConversationStore(join(vault, '.scribe-ai', 'conversations'), undefined, undefined, undefined, true);
	for (const item of [
		{ id: 'fixture-source-alpha', taskId: 'task-source-alpha', instruction: '虚构来源会话 Alpha：蓝色便签导出核对。' },
		{ id: 'fixture-source-beta', taskId: 'task-source-beta', instruction: '虚构来源会话 Beta：绿色便签导出核对。' },
	]) {
		await store.createEmpty(item.id, item.instruction.slice(0, 20));
		await store.append(item.id, [
			{ type: 'start', task: { id: item.taskId, request: { conversationId: item.id, instruction: item.instruction, refs: [] }, status: 'pending', createdAt: CREATED, updatedAt: CREATED }, model: MODEL },
			{ type: 'messages', taskId: item.taskId, messages: [{ role: 'user', content: item.instruction }, { role: 'assistant', content: '虚构来源回复。' }] },
			{ type: 'finish', taskId: item.taskId, status: 'done', turn: 1, finishedAt: CREATED + 1000 },
		]);
	}
	const sourceAlpha = await createConversationSourceRef(store, { conversationId: 'fixture-source-alpha', kind: 'task', taskId: 'task-source-alpha' });
	const sourceBeta = await createConversationSourceRef(store, { conversationId: 'fixture-source-beta', kind: 'task', taskId: 'task-source-beta' });
	const service = createLongTermMemoryService({ vaultRoot: vault, enabled: () => true, conversationStore: store, now: () => CREATED });
	const alphaStore = await service.storeFor(alpha);
	const betaStore = await service.storeFor(beta);
	await alphaStore.save({ id: 'fixture-pref-global', category: 'preference', title: '虚构偏好：周报先写结论', summary: '虚构测试偏好：周报开头先写一句结论。', createdAt: CREATED, updatedAt: CREATED });
	await alphaStore.save({ id: 'fixture-dec-alpha', category: 'decision', title: '虚构决定：Alpha 使用蓝色便签', summary: '虚构测试决定：Alpha 工作区的归档便签统一为蓝色。', conditions: ['仅限虚构 Alpha 工作区'], sources: [sourceAlpha], createdAt: CREATED + 10, updatedAt: CREATED + 10 });
	await betaStore.save({ id: 'fixture-dec-beta', category: 'decision', title: '虚构决定：Beta 使用绿色便签', summary: '虚构测试决定：Beta 工作区的归档便签统一为绿色。', conditions: ['仅限虚构 Beta 工作区'], sources: [sourceBeta], createdAt: CREATED + 20, updatedAt: CREATED + 20 });
	await alphaStore.save({ id: 'fixture-exp-alpha', category: 'experience', title: '虚构经验：蓝色便签导出核对流程', summary: '先备份，再导出，最后逐项核对。', conditions: ['虚拟导出核对任务'], experience: { success: '先备份再导出并核对', steps: ['备份', '导出', '逐项核对'] }, result: '虚构核对通过', verification: '虚构测试已核对结果', sources: [sourceAlpha], createdAt: CREATED + 30, updatedAt: CREATED + 30 });
	await betaStore.save({ id: 'fixture-exp-beta', category: 'experience', title: '虚构经验：绿色便签导出核对流程', summary: '先登记，再导出，最后复核。', conditions: ['虚拟导出核对任务'], experience: { success: '先登记再导出并复核', steps: ['登记', '导出', '复核'] }, result: '虚构核对通过', verification: '虚构测试已核对结果', sources: [sourceBeta], createdAt: CREATED + 40, updatedAt: CREATED + 40 });
	service.dispose();
	return { vault, alpha, beta };
}

async function assignWorkspace(store: ReturnType<typeof createConversationStore>, localState: Awaited<ReturnType<typeof initializeLocalState>>, conversationId: string, workspacePath: string) {
	const base = { mode: 'directory' as const, path: workspacePath, device: localState.memoryScope };
	const version = workspaceVersion((payload) => localState.signWorkspace(payload), base);
	const workspace = { ...base, version };
	await store.saveWorkspace(conversationId, { workspace }, async () => async () => {}, () => {});
	return workspace;
}

async function openHarness(vault: string, responder: (request: ModelRequest, index: number) => ModelResponse) {
	const { app, secrets } = testApp(vault);
	const store = createConversationStore(join(vault, '.scribe-ai', 'conversations'), undefined, undefined, undefined, true);
	const localState = await initializeLocalState(join(vault, '.scribe-ai', 'state.json'),
		{ secretStorage: secrets, loadLocalStorage: () => null, saveLocalStorage: () => {} } as never, [], join(vault, '.scribe-ai', 'conversations'));
	const settings = normalizeSettings({ ...MODEL });
	settings.memory = { enabled: true };
	let registry: ReturnType<typeof createToolRegistry>;
	registry = createToolRegistry([memoryTools, subagentTools, readTools, searchTools, writeTools, backupTools, chatTaskTools]);
	const { service, requests } = streamFrom(responder);
	const models = createModelCoordinator({ ...service }, createContextBuilder(registry));
	const tools = createToolCoordinator(app, createToolExecutor(registry));
	const runtime: RuntimeLayer = { newState: createRunState, createAgent: bindAgent(createAgentLoop(models, tools)), models, tools };
	const memory = createLongTermMemoryService({ vaultRoot: vault, enabled: () => settings.memory?.enabled === true, conversationStore: store });
	const sessions = createSessionController(app, settings, runtime, store, undefined, undefined, undefined, undefined, undefined,
		localState, undefined, undefined, undefined, memory);
	return {
		app, store, localState, settings, memory, sessions, requests,
		async close() {
			sessions.dispose();
			memory.dispose();
			await new Promise((resolveWait) => setTimeout(resolveWait, 60));
		},
	};
}

function analyzeRequest(request: ModelRequest) {
	const sectionsText = (message: ModelRequest['messages'][number]) =>
		[message.content, ...(message.promptSections ?? []).flatMap((section) => [section.text, ...(section.nested ?? []).map((child) => child.text)])].join('\n');
	const messageInfo = request.messages.map((message, index) => ({
		index,
		role: message.role,
		residentMemory: message.residentMemory === true,
		transient: message.transient === true,
		tags: (message.promptSections ?? []).map((section) => section.tag),
		nested: (message.promptSections ?? []).flatMap((section) => (section.nested ?? []).map((child) => child.tag)),
		fixtureIds: [...new Set(hasFixtureId(sectionsText(message)))],
	}));
	const allText = request.messages.map(sectionsText).join('\n');
	const toolNames = (request.tools ?? []).map((tool) => tool.name);
	return {
		toolCount: toolNames.length,
		toolNames,
		hasSearchMemory: toolNames.includes('SearchMemory'),
		hasWriteMemory: toolNames.includes('WriteMemory'),
		residentBlocks: messageInfo.filter((item) => item.residentMemory || item.tags.includes('memory-index')),
		tailMemoryBlocks: messageInfo.filter((item) => item.nested.includes('memories')),
		messageCount: request.messages.length,
		fixtureIdsInRequest: [...new Set(hasFixtureId(allText))],
		systemMentionsLongTermMemory: /long-term memory/iu.test(request.system ?? ''),
	};
}

async function scenarioMain(vault: string, workspacePath: string, label: string) {
	const harness = await openHarness(vault, () => emptyModelResponse('虚构基线回复。'));
	try {
		const id = await harness.sessions.createConversation();
		await assignWorkspace(harness.store, harness.localState, id, workspacePath);
		const result = await harness.sessions.submit({ conversationId: id, instruction: '请按当前工作区的虚构颜色偏好回答。', refs: [] }).result;
		const request = harness.requests.find((item) => item.sessionId === id) ?? harness.requests.at(-1);
		assert.ok(request);
		const saved = await harness.store.load(id);
		const savedText = JSON.stringify(saved.runs.map((run) => run.state.messages));
		return {
			entry: '主 Agent 常规任务',
			workspace: label,
			runStatus: result.status,
			analyzedRequest: analyzeRequest(request),
			savedTranscriptContainsFixtureMemory: hasFixtureId(savedText).length > 0,
		};
	} finally { await harness.close(); }
}

async function scenarioDialog(vault: string, workspacePath: string, label: string) {
	const harness = await openHarness(vault, () => emptyModelResponse('虚构基线回复。'));
	try {
		const id = await harness.sessions.createConversation();
		await assignWorkspace(harness.store, harness.localState, id, workspacePath);
		const result = await harness.sessions.submit({ conversationId: id, conversationKind: 'dialog', instruction: '这是虚构普通对话问题，请参考当前可用记忆回答。', refs: [] }).result;
		const request = harness.requests.find((item) => item.sessionId === id) ?? harness.requests.at(-1);
		assert.ok(request);
		return {
			entry: '普通对话（含笔记对话）',
			workspace: label,
			runStatus: result.status,
			analyzedRequest: analyzeRequest(request),
		};
	} finally { await harness.close(); }
}

async function scenarioSide(vault: string, workspacePath: string, label: string) {
	let sideId = '';
	const harness = await openHarness(vault, (request) => {
		if (sideId && request.sessionId === sideId) return emptyModelResponse('虚构侧聊回复。');
		return emptyModelResponse('虚构主聊回复。');
	});
	try {
		const parentId = await harness.sessions.createConversation();
		await assignWorkspace(harness.store, harness.localState, parentId, workspacePath);
		const parentResult = await harness.sessions.submit({ conversationId: parentId, instruction: '请按当前工作区的虚构颜色偏好回答。', refs: [] }).result;
		assert.equal(parentResult.status, 'done', parentResult.error);
		const snapshot = await harness.store.load(parentId);
		const side = harness.sessions.createSideChat(snapshot.runs, { parentId, mode: 'ask', model: MODEL });
		sideId = side.id;
		try {
			const sideResult = await side.submit({ instruction: '虚构侧聊问题：刚才用了哪些虚构记忆？', refs: [], model: MODEL }).result;
			const sideRequest = harness.requests.find((item) => item.sessionId === sideId);
			assert.ok(sideRequest, '应捕获侧聊请求');
			const sideText = sideRequest.messages.map((message) => [message.content, ...(message.promptSections ?? []).map((section) => section.text)].join('\n')).join('\n');
			return {
				entry: '侧聊',
				workspace: label,
				runStatus: sideResult.status,
				parentRunStatus: parentResult.status,
				analyzedRequest: analyzeRequest(sideRequest),
				inheritsParentFixtureMemory: hasFixtureId(sideText).length > 0,
			};
		} finally {
			await side.close();
		}
	} finally { await harness.close(); }
}

async function scenarioSubagent(vault: string, workspacePath: string, label: string) {
	let parentId = '';
	let childCaptured!: () => void;
	const childReady = new Promise<void>((resolveWait) => { childCaptured = resolveWait; });
	let childSessionId = '';
	const harness = await openHarness(vault, (request) => {
		if (!parentId || request.sessionId === parentId) {
			const spawned = request.messages.some((message) => message.role === 'tool' && message.toolName === 'spawn_agent');
			if (!spawned) {
				return emptyModelResponse('', [{ id: 'spawn-baseline', name: 'spawn_agent', input: { agent_type: 'explorer', message: '虚构子代理任务：只读核对蓝色便签线索。' } }]);
			}
			return emptyModelResponse('主任务已派发虚构子代理。');
		}
		childSessionId = request.sessionId ?? '';
		childCaptured();
		const reported = request.messages.some((message) => message.role === 'tool' && message.toolName === reportToParentTool);
		if (!reported) {
			return emptyModelResponse('', [{ id: 'report-baseline', name: reportToParentTool, input: { action: 'report', message: '虚构子代理结果：线索已核对。' } }]);
		}
		return emptyModelResponse('虚构子代理汇报完成。');
	});
	try {
		parentId = await harness.sessions.createConversation();
		await assignWorkspace(harness.store, harness.localState, parentId, workspacePath);
		const parentRun = harness.sessions.submit({ conversationId: parentId, instruction: '请派一个虚构子代理核对线索。', refs: [] });
		const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new Error('等待子代理请求超时。')), 8000));
		await Promise.race([childReady, timeout]);
		const childRequest = harness.requests.find((item) => item.sessionId !== parentId);
		assert.ok(childRequest, '应捕获子代理请求');
		const childText = childRequest.messages.map((message) => [message.content, ...(message.promptSections ?? []).map((section) => section.text)].join('\n')).join('\n');
		// 结束父任务和子任务的异步运行，避免遗留后台任务；超时不阻塞整体基线。
		await Promise.race([parentRun.result.catch(() => undefined), new Promise((resolveWait) => setTimeout(resolveWait, 1500))]);
		await harness.sessions.subagents?.stop(parentId).catch(() => undefined);
		return {
			entry: '子代理',
			workspace: label,
			childSessionIdLength: childSessionId.length,
			analyzedRequest: analyzeRequest(childRequest),
			inheritsParentFixtureMemory: hasFixtureId(childText).length > 0,
		};
	} finally { await harness.close(); }
}

async function memoryBaseline(vault: string, alpha: string, beta: string) {
	const store = createConversationStore(join(vault, '.scribe-ai', 'conversations'), undefined, undefined, undefined, true);
	const service = createLongTermMemoryService({ vaultRoot: vault, enabled: () => true, conversationStore: store, authorizeSource: () => ({ allowed: true }) });
	const alphaRun = service.createRun({ workspacePath: alpha, conversationId: 'baseline-conv-alpha', taskId: 'baseline-task-alpha' });
	const betaRun = service.createRun({ workspacePath: beta, conversationId: 'baseline-conv-beta', taskId: 'baseline-task-beta' });
	const alphaResident = await alphaRun.resident();
	const betaResident = await betaRun.resident();
	const alphaRecall = await alphaRun.recall({ key: 'task:baseline-task-alpha:initial', query: '虚构经验 蓝色便签 导出核对', conversationId: 'baseline-conv-alpha', modelKey: 'fixture' });
	const betaRecall = await betaRun.recall({ key: 'task:baseline-task-beta:initial', query: '虚构经验 绿色便签 导出核对', conversationId: 'baseline-conv-beta', modelKey: 'fixture' });
	const alphaToken = await alphaRun.lookup('虚构决定 蓝色便签');
	const alphaProjection = await alphaRun.project([{ role: 'tool', toolName: 'SearchMemory', toolCallId: 'call-alpha', content: alphaToken }], 20_000);
	const alphaList = await (await service.storeFor(alpha)).list();
	const betaList = await (await service.storeFor(beta)).list();
	const alphaStore = await service.storeFor(alpha);
	let workspacePreferenceRejected = false;
	let workspacePreferenceError = '';
	try {
		await alphaStore.save({ category: 'preference', scope: { kind: 'workspace', workspaceId: workspaceScope(alpha).workspaceId }, title: '虚构工作区偏好', summary: '不应被旧实现接受。' });
	} catch (error) {
		workspacePreferenceRejected = true;
		workspacePreferenceError = (error as { code?: string }).code ?? 'error';
	}
	let globalDecisionRejected = false;
	let globalDecisionError = '';
	try {
		await alphaStore.save({ category: 'decision', scope: { kind: 'global' }, title: '虚构全局决定', summary: '不应被旧实现接受。' });
	} catch (error) {
		globalDecisionRejected = true;
		globalDecisionError = (error as { code?: string }).code ?? 'error';
	}
	service.dispose();

	const alphaText = alphaResident.text ?? '';
	const betaText = betaResident.text ?? '';
	assert.deepEqual(alphaResident.refs.map((ref) => ref.id).sort(), ['fixture-dec-alpha', 'fixture-pref-global']);
	assert.deepEqual(betaResident.refs.map((ref) => ref.id).sort(), ['fixture-dec-beta', 'fixture-pref-global']);
	assert.doesNotMatch(alphaText, /Beta|绿色便签/u);
	assert.doesNotMatch(betaText, /Alpha|蓝色便签/u);
	assert.deepEqual(alphaRecall.map((item) => item.entry.id), ['fixture-exp-alpha']);
	assert.deepEqual(betaRecall.map((item) => item.entry.id), ['fixture-exp-beta']);
	assert.match(alphaProjection.messages[0]?.content ?? '', /蓝色便签|fixture-dec-alpha/u);
	assert.doesNotMatch(alphaProjection.messages[0]?.content ?? '', /绿色便签|fixture-dec-beta/u);

	return {
		workspaceIsolation: {
			alphaResidentIds: alphaResident.refs.map((ref) => ref.id).sort(),
			betaResidentIds: betaResident.refs.map((ref) => ref.id).sort(),
			alphaRecallIds: alphaRecall.map((item) => item.entry.id),
			betaRecallIds: betaRecall.map((item) => item.entry.id),
			alphaListIds: alphaList.map((entry) => entry.id).sort(),
			betaListIds: betaList.map((entry) => entry.id).sort(),
			alphaRequestHasBeta: /Beta|绿色便签/u.test(alphaText),
			betaRequestHasAlpha: /Alpha|蓝色便签/u.test(betaText),
			alphaProjectionHasBeta: /绿色便签/u.test(alphaProjection.messages[0]?.content ?? ''),
			workspaceScopedPreferenceRejected: { rejected: workspacePreferenceRejected, code: workspacePreferenceError },
			globalDecisionRejected: { rejected: globalDecisionRejected, code: globalDecisionError },
		},
		settingsDefaults: {
			recall: normalizeMemorySettings(null).recall ?? normalizeMemorySettings({ recall: {} }).recall,
			consolidation: normalizeMemoryConsolidationSettings(null),
		},
		fallbackPath: (() => {
			const cwd = join(vault, 'cwd-fallback');
			const vaultRoot = join(vault, 'vault-fallback');
			const toVault = memoryWorkspacePath({ task: { request: {} }, cwd, vaultRoot });
			const toCwd = memoryWorkspacePath({ task: { request: {} }, cwd });
			return { missingWorkspaceFallsBackToVaultRoot: toVault === vaultRoot, missingWorkspaceFallsBackToCwd: toCwd === cwd };
		})(),
		learningGate: (() => {
			const base = { conversationId: 'gate-conv', instruction: '虚构任务指令', refs: [], memoryGrant: { allowed: true, recipient: 'fixture' } };
			const run = (request: Record<string, unknown>, status: string) => ({ request, model: MODEL, state: { taskId: 'task-gate', status, messages: [] } });
			const dialogDone = retrospectiveRunEligibility(run({ ...base, conversationKind: 'dialog' }, 'done'), { selection: 'auto' });
			const dialogFileDone = retrospectiveRunEligibility(run({ ...base, conversationKind: 'dialog' }, 'file-changes-done'), { selection: 'auto' });
			const mainDone = retrospectiveRunEligibility(run(base, 'done'), { selection: 'auto' });
			const mainFileDone = retrospectiveRunEligibility(run(base, 'file-changes-done'), { selection: 'auto' });
			const noGrantAuto = retrospectiveRunEligibility(run({ conversationId: 'gate-conv', instruction: '虚构任务指令', refs: [], conversationKind: 'dialog' }, 'done'), { selection: 'auto' });
			const noGrantHistory = retrospectiveRunEligibility(run({ conversationId: 'gate-conv', instruction: '虚构任务指令', refs: [], conversationKind: 'dialog' }, 'done'), { selection: 'history' });
			const explicitDeniedAuto = retrospectiveRunEligibility(run({ ...base, memoryGrant: { allowed: false, recipient: 'fixture' }, conversationKind: 'dialog' }, 'done'), { selection: 'auto' });
			const explicitDeniedHistory = retrospectiveRunEligibility(run({ ...base, memoryGrant: { allowed: false, recipient: 'fixture' }, conversationKind: 'dialog' }, 'done'), { selection: 'history' });
			const planRun = retrospectiveRunEligibility(run({ ...base, intent: 'plan' }, 'done'), { selection: 'auto' });
			const request = { conversationId: 'gate-conv', instruction: '虚构任务指令', refs: [] };
			markMemoryGrantDenied(request as never);
			const serialized = JSON.parse(JSON.stringify(request));
			const denied = memoryGrantWasDenied(request as never);
			const afterRoundTrip = memoryGrantWasDenied(serialized as never);
			const grantWhenDisabled = freezeMemoryGrant({ memory: { enabled: false }, providerId: 'p', model: 'm' }, request as never);
			return {
				dialogDoneEligible: dialogDone.eligible,
				dialogFileChangesDoneEligible: dialogFileDone.eligible,
				mainDoneEligible: mainDone.eligible,
				mainFileChangesDoneEligible: mainFileDone.eligible,
				missingGrantAuto: noGrantAuto,
				missingGrantHistory: noGrantHistory,
				explicitDeniedAuto: explicitDeniedAuto,
				explicitDeniedHistory: explicitDeniedHistory,
				planExcluded: planRun,
				denialFlag: { inMemory: denied, afterJsonRoundTrip: afterRoundTrip, serializedRequestHasGrant: 'memoryGrant' in serialized },
				freezeWhenDisabled: grantWhenDisabled,
			};
		})(),
	};
}

async function main() {
	await mkdir(workRoot, { recursive: true });
	await mkdir(resolve(evidencePath, '..'), { recursive: true });
	const root = await realpath(await mkdtemp(join(workRoot, 'baseline-')));
	try {
		await mkdir(join(root, 'workspace-alpha'), { recursive: true });
		await mkdir(join(root, 'workspace-beta'), { recursive: true });
		const { vault, alpha, beta } = await seedVault(root);
		const memory = await memoryBaseline(vault, alpha, beta);
		const sessions = {
			mainAlpha: await scenarioMain(vault, alpha, 'Alpha'),
			mainBeta: await scenarioMain(vault, beta, 'Beta'),
			dialogAlpha: await scenarioDialog(vault, alpha, 'Alpha'),
			dialogBeta: await scenarioDialog(vault, beta, 'Beta'),
			sideAlpha: await scenarioSide(vault, alpha, 'Alpha'),
			sideBeta: await scenarioSide(vault, beta, 'Beta'),
			subagentAlpha: await scenarioSubagent(vault, alpha, 'Alpha'),
			subagentBeta: await scenarioSubagent(vault, beta, 'Beta'),
		};
		const evidence = {
			generatedBy: 'scripts/memory-v2-s1/baseline.ts',
			fictionalDataOnly: true,
			note: '本文件只记录旧实现基线事实，不代表 V2 验收通过。',
			memory,
			sessions,
		};
		await writeFile(evidencePath, JSON.stringify(evidence, null, 2) + '\n');
		console.log(JSON.stringify({
			ok: true,
			memoryIsolation: memory.workspaceIsolation,
			dialogLearningEligible: memory.learningGate.dialogDoneEligible,
			sessions: Object.fromEntries(Object.entries(sessions).map(([key, value]) => [key, {
				status: value.runStatus,
				searchMemory: value.analyzedRequest.hasSearchMemory,
				writeMemory: value.analyzedRequest.hasWriteMemory,
				residentBlocks: value.analyzedRequest.residentBlocks.length,
				tailBlocks: value.analyzedRequest.tailMemoryBlocks.length,
			}])),
			evidence: evidencePath.slice(REPO.length + 1),
		}, null, 2));
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}

main().catch((error) => {
	console.error(error);
	process.exitCode = 1;
});

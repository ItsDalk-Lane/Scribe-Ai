import { Buffer } from 'node:buffer';
import { mkdtemp, readFile, readdir, realpath, rm } from 'node:fs/promises';
import { brotliDecompressSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import type { App } from 'obsidian';
import type {
	ConversationEntry, ConversationStore, Message, ModelRequest, ModelResponse, ScribeServices, StreamBatch,
} from '../../types';
import { normalizeSettings } from '../../orchestration/settings/defaults';
import { normalizeMemoryRecallSettings, normalizeMemoryRetrospectiveSettings, normalizeMemorySettings, type MemoryRetrospectiveSettings } from '../../orchestration/memory/settings';
import { createConversationStore } from '../../orchestration/storage/conversationStore';
import { createLongTermMemoryService, type LongTermMemoryService } from '../../orchestration/memory/runtime';
import { createMemoryConsolidationService, type MemoryConsolidationService } from '../../orchestration/memory/consolidation';
import { createMemoryConsolidationStateStore } from '../../orchestration/memory/consolidationState';
import { createMemoryRetrospectiveService, type MemoryRetrospectiveService, type RetrospectiveModels } from '../../orchestration/memory/retrospective';
import { createMemoryRetrospectiveStateStore } from '../../orchestration/memory/retrospectiveState';
import { type MemorySkillPort } from '../../orchestration/memory/skillPort';
import { memoryDrive } from '../../orchestration/memory/tests/helpers';
import { emptyModelResponse } from '../../runtime/tests/agentFixture';
import type { MemoryHost } from '../memory/memoryCommon';

export const STAGE5_CANDIDATE = {
	kind: 'experience',
	title: '修复测试失败前先定位失败用例',
	summary: '先运行失败测试定位原因，再修改实现并重新运行。',
	tags: ['测试'],
	conditions: ['出现测试失败时'],
	success: '先运行失败用例定位，再修复并重跑测试',
	steps: ['运行失败用例', '修复实现', '重新运行测试'],
	failures: ['跳过测试直接改实现'],
	result: '全部测试通过',
	verification: '命令输出显示 9 tests passed',
	verificationRefs: ['V1'],
};

export function jsonCandidates(candidates: unknown[]): ModelResponse {
	return emptyModelResponse(JSON.stringify({ candidates }));
}

export function fakeRetroModels(handler: (request: ModelRequest, call: number) => ModelResponse | Promise<ModelResponse>): RetrospectiveModels & { requests: ModelRequest[] } {
	const requests: ModelRequest[] = [];
	const models: RetrospectiveModels & { requests: ModelRequest[] } = {
		requests,
		async send(request) {
			requests.push(request);
			await request.beforeSend?.('https://p.example/v1/chat/completions');
			return handler(request, requests.length);
		},
		modelConnection: () => ({ api: 'openai-completions', baseUrl: 'https://p.example/v1', source: 'configured' as const }),
		modelType: () => 'text',
	};
	return models;
}

export function verifiedTaskMessages(instruction: string): Message[] {
	return [
		{ role: 'user', content: instruction },
		{ role: 'assistant', content: '', toolCalls: [{ id: 'call-test', name: 'Bash', input: { command: 'npm test' } }] },
		{ role: 'tool', toolCallId: 'call-test', toolName: 'Bash', content: '9 tests passed', isError: false, shellStatus: 'success' },
		{ role: 'assistant', content: '已完成修复，测试通过。' },
	];
}

function startEntry(id: string, taskId: string, instruction: string, workspacePath: string): Extract<ConversationEntry, { type: 'start' }> {
	return {
		type: 'start',
		task: {
			id: taskId, status: 'pending', createdAt: 1, updatedAt: 1,
			request: { conversationId: id, instruction, refs: [], workspace: { mode: 'vault', path: workspacePath } },
		},
		model: { providerId: 'p', model: 'm' },
	};
}

function requestEntry(taskId: string, requestId: string, payload: unknown): Extract<ConversationEntry, { type: 'request' }> {
	return {
		type: 'request', taskId,
		snapshot: {
			taskId, requestId, attempt: 0, send: 0, providerId: 'p', model: 'm', at: 2,
			api: 'test', baseUrl: 'https://example.invalid', address: 'https://example.invalid/api', method: 'POST',
			headers: {}, source: 'wire', body: payload, bodyBytes: Buffer.byteLength(JSON.stringify(payload)),
		},
	};
}

function streamEntry(taskId: string, requestId: string, text: string, outcome?: 'ok'): Extract<ConversationEntry, { type: 'stream' }> {
	const batch: StreamBatch = {
		requestId, attempt: 0, send: 0, at: 10,
		deltas: text ? [{ kind: 'text', contentIndex: 0, dt: 1, text }] : [],
		...(outcome ? { end: { at: 12, outcome } } : {}),
	};
	return { type: 'stream', taskId, batch };
}

const sharedSystem = '共享系统正文🧩 保留 "引号" 与路径\\ 和空格。'.repeat(160);

/** 真实 ConversationStore：共享正文、流式增量与 Brotli 归档后仍能通过 load 还原完整任务。 */
export async function createSharedCompressedFixture(t: TestContext, root: string) {
	const directory = join(root, '.scribe-ai', 'conversations');
	const store = createConversationStore(directory, undefined, undefined, undefined, true);
	const id = 'conv-compressed';
	const taskId = 'task-old';
	const instruction = '修复测试并验证';
	const answer = '已完成修复，测试通过。';
	const payload = { system: sharedSystem, messages: [{ role: 'user', content: '<user-request>\n' + instruction + '\n</user-request>' }] };
	await store.append(id, [
		startEntry(id, taskId, instruction, root),
		{ type: 'messages', taskId, messages: verifiedTaskMessages(instruction) },
		requestEntry(taskId, 'assistant:old:1', payload),
		{ type: 'audit', taskId, audit: { kind: 'prompt-sources', requestId: 'assistant:old:1', at: 2,
			sections: [{ tag: 'system-reminder', text: sharedSystem }] } },
		streamEntry(taskId, 'assistant:old:1', answer.slice(0, 4)),
		streamEntry(taskId, 'assistant:old:1', answer.slice(4), 'ok'),
		{ type: 'finish', taskId, status: 'done', turn: 1, finishedAt: 20 },
	]);
	const next = { ...payload, messages: [...payload.messages, { role: 'assistant', content: answer }, { role: 'user', content: '继续' }] };
	await store.append(id, [
		startEntry(id, 'task-follow', '继续', root),
		requestEntry('task-follow', 'assistant:follow:1', next),
		{ type: 'finish', taskId: 'task-follow', status: 'done', turn: 1, finishedAt: 30 },
	]);
	const future = Date.now() + 3 * 86_400_000;
	await store.archiveInactive(1, future);
	const files = await readdir(join(directory, id));
	const archive = files.find(name => name.endsWith('.jsonl.br'));
	const archivePath = archive ? join(directory, id, archive) : undefined;
	const sharedEncoded = archivePath ? brotliDecompressSync(await readFile(archivePath)).toString('utf8').includes('"type":"shared"') : false;
	const reopened = createConversationStore(directory, undefined, undefined, undefined, true);
	const snapshot = await reopened.load(id);
	t.after(() => rm(directory, { recursive: true, force: true }).catch(() => undefined));
	return { store: reopened, id, taskId, instruction, archive: archivePath, snapshot, sharedEncoded };
}

export interface Stage5Harness {
	root: string;
	host: MemoryHost;
	services: ScribeServices;
	app: App;
	settings: ScribeServices['settings'];
	memory: LongTermMemoryService;
	conversations: ConversationStore;
	consolidation: MemoryConsolidationService;
	retrospective: MemoryRetrospectiveService;
	models: ReturnType<typeof fakeRetroModels>;
	retroSettings: MemoryRetrospectiveSettings;
	drive: ReturnType<typeof memoryDrive>;
	openedFiles: unknown[];
	skillReviewCalls: string[];
	allowSkillSave: { value: boolean };
}

export function memoryTestHost(root: string, services: Partial<ScribeServices>, openedFiles: unknown[] = []) {
	const app = {
		vault: {
			adapter: { getBasePath: () => root },
			configDir: '.test-config',
			getFiles: () => [],
			getFileByPath: (path: string) => ({ path, extension: path.split('.').at(-1) ?? 'md' }),
			getAbstractFileByPath: (path: string) => ({ path, extension: path.split('.').at(-1) ?? 'md' }),
			getMarkdownFiles: () => [],
		},
		workspace: { getLeaf: () => ({ openFile: async (file: unknown) => { openedFiles.push(file); } }) },
		modalHost: document.body.createDiv(),
		keymap: { pushScope() {}, popScope() {} },
		scope: { register() {} },
	} as unknown as App;
	const host = {
		app,
		services: services as ScribeServices,
		openLinkedConversation: () => undefined,
		openOriginalSearchSettings: async () => undefined,
	} as MemoryHost;
	return { app, host };
}

export async function createStage5Harness(t: TestContext, options: {
	skillsPort?: MemorySkillPort;
	retroHandler?: (request: ModelRequest, call: number) => ModelResponse | Promise<ModelResponse>;
	retroSettings?: Partial<MemoryRetrospectiveSettings>;
} = {}): Promise<Stage5Harness> {
	const root = await realpath(await mkdtemp(join(tmpdir(), 'scribe-stage5-')));
	t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }).catch(() => undefined));
	const conversations = createConversationStore(join(root, '.scribe-ai', 'conversations'), undefined, undefined, undefined, true);
	const settings = normalizeSettings(null);
	settings.providerModels = { p: ['m', 'm2'], q: ['m2'] };
	settings.communication.providerNames = { p: 'Provider P', q: 'Provider Q' };
	const retroSettings = normalizeMemoryRetrospectiveSettings({
		enabled: true, authorized: true, dailyLimit: 10, monthlyLimit: 100, maxInputBytes: 2_000,
		...options.retroSettings,
	});
	settings.memory = normalizeMemorySettings({
		enabled: true, root: 'Scribe 记忆',
		recall: { budgetTokens: 1_600, limit: 3 },
		retrospective: retroSettings,
		consolidation: { enabled: true, skillsEnabled: true },
	});
	const drive = memoryDrive();
	const memory = createLongTermMemoryService({
		vaultRoot: root, drive: drive.drive, journal: drive.journal, enabled: () => true,
		conversationStore: conversations,
		memoryRoot: () => settings.memory?.root ?? 'Scribe 记忆',
		recallSettings: () => normalizeMemoryRecallSettings(settings.memory?.recall),
	});
	const consolidation = createMemoryConsolidationService({
		vaultRoot: root, memory, conversationStore: conversations, state: createMemoryConsolidationStateStore(),
		enabled: () => settings.memory?.enabled === true,
		skillsEnabled: () => settings.memory?.consolidation?.skillsEnabled !== false,
		memoryRoot: () => settings.memory?.root ?? 'Scribe 记忆',
		...(options.skillsPort ? { skills: options.skillsPort } : {}),
	});
	const models = fakeRetroModels(options.retroHandler ?? (() => jsonCandidates([STAGE5_CANDIDATE])));
	const retrospective = createMemoryRetrospectiveService({
		vaultRoot: root, memory, conversationStore: conversations,
		masterEnabled: () => settings.memory?.enabled === true,
		settings: () => settings.memory?.retrospective,
		models,
		isModelAvailable: () => true,
		memoryRoot: () => settings.memory?.root ?? 'Scribe 记忆',
		receiverIdentity: () => 'stage5-receiver',
		state: createMemoryRetrospectiveStateStore(),
		now: () => Date.now(),
	});
	t.after(() => { retrospective.dispose(); consolidation.dispose(); memory.dispose(); });
	const usageLedger = {
		load: async () => [{ at: Date.now(), providerId: 'p', model: 'm', kind: 'memory-retro' as const, total: 120, cost: 0.001 }],
		subscribe: () => () => {},
	};
	const openedFiles: unknown[] = [];
	const skillReviewCalls: string[] = [];
	const allowSkillSave = { value: true };
	const services = {
		app: undefined,
		settings,
		longTermMemory: memory,
		memoryConsolidation: consolidation,
		memoryRetrospective: retrospective,
		orchestration: { conversations },
		retrieval: {
			subscribe: () => () => {},
			manage: async () => undefined,
			authorizeMemorySource: async () => ({ allowed: true, permanent: false }),
		},
		memory: {
			status: { busy: 0 }, config: { enabled: false, archived: false },
			memories: async function* () { /* empty */ },
		},
		localState: { memoryScope: 'device-scope' },
		usageLedger,
		communication: { models: {
			modelType: () => 'text',
			modelConnection: (providerId: string) => ({ api: 'openai-completions', baseUrl: providerId === 'q' ? 'https://q.example/v1?secret=hidden' : 'https://p.example/v1', source: 'configured' }),
		} },
	} as unknown as ScribeServices;
	const { app, host } = memoryTestHost(root, services, openedFiles);
	(services as { app?: App }).app = app;
	return {
		root, host, services, app, settings, memory, conversations, consolidation, retrospective,
		models, retroSettings, drive, openedFiles, skillReviewCalls, allowSkillSave,
	};
}
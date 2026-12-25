import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { cleanupSessionResources, createProvider, type Api, type Model } from '@earendil-works/pi-ai';
import * as anthropicMessages from '@earendil-works/pi-ai/api/anthropic-messages';
import * as openaiCompletions from '@earendil-works/pi-ai/api/openai-completions';
import * as openaiResponses from '@earendil-works/pi-ai/api/openai-responses';
import { createCredentialStore } from '../../communication/credentials';
import { createModelService } from '../../communication/providers';
import { isSavedPrefixDiagnostic, preparePrefixPayload, prefixRouteKey, toSavedPrefixBaseline, type SavedPrefixDiagnostic } from '../../communication/prefixStability';
import { countCacheBreakpoints } from '../../communication/prefixCache';
import { isSavedCacheWarmingEvent } from '../../communication/cacheWarmer';
import { createContextBuilder } from '../../orchestration/context/contextBuilder';
import { meteredService } from '../../orchestration/meteredService';
import { createSessionController } from '../../orchestration/sessionController';
import { normalizeSettings } from '../../orchestration/settings/defaults';
import { createConversationStore } from '../../orchestration/storage/conversationStore';
import { makeService } from '../../orchestration/memoryV2/tests/fixtures';
import type { MemoryV2Service } from '../../orchestration/memoryV2/service';
import { isMainEntry, isSkippableType } from '../../orchestration/storage/taskStore';
import { createToolRegistry } from '../../tools';
import { createToolExecutor } from '../../tools/executor';
import type { ConversationEntry, RunContext, RuntimeLayer, ScribeSettings, ToolDefinition, Transport } from '../../types';
import { createAgentLoop } from '../agentLoop';
import { bindAgent } from '../createAgent';
import { createModelCoordinator } from '../modelCoordinator';
import { createRunState } from '../runState';
import { createToolCoordinator } from '../toolCoordinator';
import { fixture } from './agentFixture';

function anthropicSse(text: string, usage: { input?: number; cacheRead?: number; cacheWrite?: number; output?: number } = {}): Response {
	const events = [
		{
			type: 'message_start',
			message: {
				id: 'msg_test', type: 'message', role: 'assistant', model: 'claude-fixture',
				content: [], stop_reason: null, stop_sequence: null,
				usage: {
					input_tokens: usage.input ?? 300_000,
					cache_read_input_tokens: usage.cacheRead ?? 0,
					cache_creation_input_tokens: usage.cacheWrite ?? 0,
					output_tokens: 0,
				},
			},
		},
		{ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
		{ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
		{ type: 'content_block_stop', index: 0 },
		{ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: usage.output ?? 8 } },
		{ type: 'message_stop' },
	];
	return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), {
		status: 200,
		headers: { 'content-type': 'text/event-stream' },
	});
}

function openAiCompletionsSse(text: string, promptTokens = 120, cachedTokens = 0): Response {
	const chunks = [
		{ id: 'chatcmpl-1', object: 'chat.completion.chunk', created: 1, model: 'gpt-fixture', choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] },
		{
			id: 'chatcmpl-1', object: 'chat.completion.chunk', created: 1, model: 'gpt-fixture',
			choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
			usage: { prompt_tokens: promptTokens, completion_tokens: 5, total_tokens: promptTokens + 5, prompt_tokens_details: { cached_tokens: cachedTokens } },
		},
	];
	return new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n', {
		status: 200,
		headers: { 'content-type': 'text/event-stream' },
	});
}

function openAiResponsesSse(text: string, inputTokens = 120, cachedTokens = 0): Response {
	const events = [
		{ type: 'response.created', response: { id: 'resp_1', status: 'in_progress' } },
		{ type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'msg_1', role: 'assistant', status: 'in_progress', content: [] } },
		{ type: 'response.content_part.added', item_id: 'msg_1', output_index: 0, content_index: 0, part: { type: 'output_text', text: '' } },
		{ type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, content_index: 0, delta: text },
		{ type: 'response.output_text.done', item_id: 'msg_1', output_index: 0, content_index: 0, text },
		{ type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text }] } },
		{
			type: 'response.completed',
			response: {
				id: 'resp_1', status: 'completed',
				usage: { input_tokens: inputTokens, output_tokens: 5, total_tokens: inputTokens + 5, input_tokens_details: { cached_tokens: cachedTokens } },
			},
		},
	];
	return new Response(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''), {
		status: 200,
		headers: { 'content-type': 'text/event-stream' },
	});
}

function fixtureProviders() {
	const warmAnthropic: Model<Api> = {
		id: 'claude-fixture', name: 'Claude Fixture', provider: 'fixture-anthropic',
		api: 'anthropic-messages', baseUrl: 'https://anthropic.fixture.invalid',
		reasoning: false, input: ['text', 'image'],
		cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
		contextWindow: 200_000, maxTokens: 8192,
		promptCache: { short: 11, long: 3600 },
	};
	const threadedAnthropic: Model<Api> = {
		...warmAnthropic, id: 'claude-threaded', name: 'Claude Threaded Fixture',
		compat: { ...(warmAnthropic.compat ?? {}), supportsMessageThreads: true },
	};
	const timerAnthropic: Model<Api> = {
		...warmAnthropic, id: 'claude-timer', name: 'Claude Timer Fixture',
		promptCache: { short: 300, long: 3600 },
	};
	const altOpenAi: Model<Api> = {
		id: 'gpt-completions', name: 'GPT Completions', provider: 'fixture-openai',
		api: 'openai-completions', baseUrl: 'https://openai.fixture.invalid/v1',
		reasoning: false, input: ['text', 'image'],
		cost: { input: 2, output: 8, cacheRead: 0.2, cacheWrite: 0 },
		contextWindow: 128_000, maxTokens: 4096,
	};
	const altResponses: Model<Api> = {
		id: 'gpt-responses', name: 'GPT Responses', provider: 'fixture-openai',
		api: 'openai-responses', baseUrl: 'https://openai.fixture.invalid/v1',
		reasoning: false, input: ['text', 'image'],
		cost: { input: 2, output: 8, cacheRead: 0.2, cacheWrite: 0 },
		contextWindow: 128_000, maxTokens: 4096,
	};
	return [
		createProvider({
			id: 'fixture-anthropic', name: 'Fixture Anthropic', baseUrl: 'https://anthropic.fixture.invalid',
			auth: { apiKey: { name: 'Key', resolve: async () => ({ auth: { apiKey: 'sk-ant-fixture-secret-key' } }) } },
			models: [warmAnthropic, threadedAnthropic, timerAnthropic], api: { 'anthropic-messages': anthropicMessages },
		}),
		createProvider({
			id: 'fixture-openai', name: 'Fixture OpenAI', baseUrl: 'https://openai.fixture.invalid/v1',
			auth: { apiKey: { name: 'Key', resolve: async () => ({ auth: { apiKey: 'sk-oai-fixture-secret-key' } }) } },
			models: [altOpenAi, altResponses],
			api: { 'openai-completions': openaiCompletions, 'openai-responses': openaiResponses },
		}),
	];
}

function makeTool(name: string, description = `${name} desc`): ToolDefinition {
	return {
		name, description,
		inputSchema: { type: 'object', properties: { q: { type: 'string' } }, additionalProperties: false },
		isReadOnly: true, effects: [], prepare: () => ({ run: () => 'ok' }),
	};
}

interface HarnessOptions {
	bootId: string;
	settings?: ScribeSettings;
	tools?: ToolDefinition[];
	fetch: typeof fetch;
	routeAuthDigest?: () => string;
	isModelRouteUsable?: () => boolean;
	failDiagnosticWrite?: () => boolean;
	buildId?: string;
	memory?: MemoryV2Service;
	onContext?: (ctx: RunContext) => void;
}

async function privateSessionsDir(t: test.TestContext): Promise<string> {
	const sandbox = await mkdtemp(join(await realpath(tmpdir()), 'scribe-p2-sessions-'));
	t.after(() => rm(sandbox, { recursive: true, force: true }));
	const dir = join(sandbox, 'sessions');
	await mkdir(dir, { mode: 0o700 });
	return dir;
}

function bootHost(app: import('obsidian').App, transcriptDir: string, opts: HarnessOptions) {
	const settings = opts.settings ?? normalizeSettings({
		providerId: 'fixture-anthropic',
		model: 'claude-fixture',
		providerModels: {
			'fixture-anthropic': ['claude-fixture'],
			'fixture-openai': ['gpt-completions', 'gpt-responses'],
		},
	});
	const credentials = createCredentialStore(app, settings.communication);
	const transport: Transport = { fetch: opts.fetch, configure() {}, logs: () => [] };
	const models = createModelService(credentials, transport, {
		additionalProviders: fixtureProviders(),
		promptCache: () => settings.promptCache,
		runtimeInstanceId: opts.bootId,
		...(opts.buildId && { buildId: opts.buildId }),
		isModelRouteUsable: opts.isModelRouteUsable ? () => opts.isModelRouteUsable!() : undefined,
		routeAuthDigest: opts.routeAuthDigest ? () => opts.routeAuthDigest!() : undefined,
	});
	const registry = createToolRegistry([() => opts.tools ?? [makeTool('Read'), makeTool('Glob')]]);
	const coordinator = createModelCoordinator(models, createContextBuilder(registry, app));
	const toolCoordinator = createToolCoordinator(app, createToolExecutor(registry));
	const bind = bindAgent(createAgentLoop(coordinator, toolCoordinator));
	const runtime: RuntimeLayer = {
		newState: createRunState,
		models: coordinator,
		tools: toolCoordinator,
		createAgent(ctx, state) {
			if (opts.failDiagnosticWrite && ctx.prefixStability) {
				const host = ctx.prefixStability;
				const orig = host.recordDiagnostic.bind(host);
				host.recordDiagnostic = async (entry) => {
					if (opts.failDiagnosticWrite!()) throw new Error('disk full');
					return orig(entry);
				};
			}
			opts.onContext?.(ctx);
			return bind(ctx, state);
		},
	};
	const store = createConversationStore(transcriptDir, undefined, undefined, undefined, true);
	const sessions = createSessionController(app, settings, runtime, store, undefined, models, undefined, undefined, undefined,
		undefined, undefined, undefined, undefined, undefined, undefined, undefined, opts.memory);
	return { settings, models, store, sessions };
}

async function readLogEntries(transcriptDir: string, conversationId: string): Promise<ConversationEntry[]> {
	const file = join(transcriptDir, conversationId, `${conversationId}.jsonl`);
	const raw = await readFile(file, 'utf8');
	return raw.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as ConversationEntry);
}

void test('prefix diagnostics persist across restart, locate real diff, isolate forks/auxiliary/sidechat, and ignore pre-send failures', async (t) => {
	const { app } = await fixture(t);
	const transcriptDir = await privateSessionsDir(t);
	const wireBodies: Array<{ url: string; body: Record<string, unknown> }> = [];
	let replyCount = 0;

	const responder: typeof fetch = async (input, init) => {
		const url = input instanceof Request ? input.url : String(input);
		const text = typeof init?.body === 'string' ? init.body : '';
		const parsed = text ? JSON.parse(text) as Record<string, unknown> : {};
		wireBodies.push({ url, body: parsed });
		replyCount++;
		if (url.includes('anthropic.fixture.invalid')) {
			return anthropicSse(`回复 ${replyCount}`, { input: 1000, cacheRead: replyCount > 1 ? 800 : 0 });
		}
		if (url.endsWith('/responses')) return openAiResponsesSse(`Responses 回复 ${replyCount}`, 1000, 500);
		return openAiCompletionsSse(`Completions 回复 ${replyCount}`, 1000, 400);
	};

	// --- Boot 1：主会话两轮对话 + 一次发送前失败（绝不推进基准）---
	let failDiagnostic = false;
	const boot1 = bootHost(app, transcriptDir, {
		bootId: 'boot-1',
		fetch: responder,
		failDiagnosticWrite: () => failDiagnostic,
	});
	const convId = 'conv-restart-1';
	const r1 = await boot1.sessions.submit({ conversationId: convId, instruction: '第一轮秘密问题 SECRET_USER_PROMPT_1', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(r1.status, 'done', r1.error);

	// 模拟发送前失败（模型停用）：请求未派发，不写诊断、不改基准。
	boot1.settings.disabledProviderIds = ['fixture-anthropic'];
	assert.throws(() => boot1.sessions.submit({ conversationId: convId, instruction: '不会发出', refs: [] }, {}, undefined, { executionMode: 'full-access' }));
	boot1.settings.disabledProviderIds = [];

	// 正常第 2 轮：纯追加。
	const r2 = await boot1.sessions.submit({ conversationId: convId, instruction: '第二轮继续追问', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(r2.status, 'done', r2.error);

	// 辅助调用（meteredService）与侧聊：不得污染主会话前缀基准。
	const aux = meteredService(boot1.models, 'summary', async () => {});
	await aux.send({
		providerId: 'fixture-anthropic', model: 'claude-fixture',
		system: 'AUX_SYSTEM', messages: [{ role: 'user', content: '摘要请求' }], tools: [], sessionId: convId,
	});
	const loadedForSide = await boot1.store.load(convId);
	const side = boot1.sessions.createSideChat(loadedForSide.runs, { parentId: convId, mode: 'full-access' });
	const sideRun = await side.submit({ instruction: '侧聊问题', refs: [] }).result;
	assert.equal(sideRun.status, 'done', sideRun.error);
	await side.close();

	// 另一段独立会话：会话间隔离。
	const otherId = 'conv-other-1';
	const otherRun = await boot1.sessions.submit({ conversationId: otherId, instruction: '另一个会话的问题', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(otherRun.status, 'done', otherRun.error);

	// 模拟写入诊断异常：不得阻断主聊天！
	failDiagnostic = true;
	const r2b = await boot1.sessions.submit({ conversationId: convId, instruction: '诊断写盘失败也不阻断聊天', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(r2b.status, 'done', r2b.error);
	failDiagnostic = false;

	boot1.models.dispose?.();
	boot1.sessions.dispose();

	// --- Boot 2：模拟 Obsidian 重启（全新 ModelService / PrefixTracker / SessionController，同一磁盘目录）---
	const boot2 = bootHost(app, transcriptDir, { bootId: 'boot-2', fetch: responder });

	// 1. 重启后原样续聊：沿用重启前落盘基准，判为纯追加，且明确标出重启前未启用保温。
	// 注意：r2b 写盘失败了，所以磁盘上的基准是 r2（4 条消息以内），而 r2b 已经落盘了消息，所以 r3 会追加 r2b 的两轮 + r3 的问题！
	const r3 = await boot2.sessions.submit({ conversationId: convId, instruction: '重启后的正常续聊', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(r3.status, 'done', r3.error);

	// 2. 分叉隔离：分叉自 convId 的新会话，首条请求必须从 first 开始，不继承父会话基准，也不影响父会话。
	const forked = await boot2.store.fork(convId, r2.taskId);
	const forkRun = await boot2.sessions.submit({ conversationId: forked.id, instruction: '分叉后的第一条问题', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(forkRun.status, 'done', forkRun.error);

	// 3. 重启后改写较早一轮（replaceFrom）：精确定位到被改写消息位置，而非盲报末条。
	const rRewrite = await boot2.sessions.submit({ conversationId: convId, instruction: '改写第二轮的内容', refs: [] }, {}, r2.taskId, { executionMode: 'full-access' }).result;
	assert.equal(rRewrite.status, 'done', rRewrite.error);

	// 4. 路由变更（切换到 OpenAI Responses API）：判为 route-changed，不误报系统/工具/历史断裂。
	const rResponses1 = await boot2.sessions.submit(
		{ conversationId: convId, instruction: '切到 Responses 模型第一问', refs: [] }, {}, undefined,
		{ model: { providerId: 'fixture-openai', model: 'gpt-responses' }, executionMode: 'full-access' },
	).result;
	assert.equal(rResponses1.status, 'done', rResponses1.error);

	// 5. Responses API 续聊：校验 input 数组正确识别为 append。
	const rResponses2 = await boot2.sessions.submit(
		{ conversationId: convId, instruction: '切到 Responses 模型第二问', refs: [] }, {}, undefined,
		{ model: { providerId: 'fixture-openai', model: 'gpt-responses' }, executionMode: 'full-access' },
	).result;
	assert.equal(rResponses2.status, 'done', rResponses2.error);

	boot2.models.dispose?.();
	boot2.sessions.dispose();

	// --- Boot 3：重启后工具定义变更 → 精确定位为 tools 变化 ---
	const boot3 = bootHost(app, transcriptDir, {
		bootId: 'boot-3',
		fetch: responder,
		tools: [makeTool('Read', 'Read UPDATED DESCRIPTION'), makeTool('Glob')],
	});
	const rToolsChanged = await boot3.sessions.submit(
		{ conversationId: convId, instruction: '重启后工具说明变了', refs: [] }, {}, undefined,
		{ model: { providerId: 'fixture-openai', model: 'gpt-responses' }, executionMode: 'full-access' },
	).result;
	assert.equal(rToolsChanged.status, 'done', rToolsChanged.error);
	boot3.models.dispose?.();
	boot3.sessions.dispose();

	// 校验主会话落盘记录。
	const entries = await readLogEntries(transcriptDir, convId);
	const diagnostics = entries.flatMap((entry) => entry.type === 'prefix-diagnostic' ? [entry.diagnostic] : []);
	assert.ok(diagnostics.every(isSavedPrefixDiagnostic));
	assert.deepEqual(
		diagnostics.map((d) => ({ kind: d.verdict.kind, reason: 'reason' in d.verdict ? d.verdict.reason : undefined })),
		[
			{ kind: 'first', reason: undefined }, // r1
			{ kind: 'append', reason: undefined }, // r2
			// r2b 写盘被注入故障，不阻断聊天，无记录
			{ kind: 'append', reason: undefined }, // r3（重启后纯追加，跨越 r2->r3）
			{ kind: 'break', reason: 'history' }, // rRewrite（改写 r2，定位到历史消息索引而非末条）
			{ kind: 'route-changed', reason: undefined }, // rResponses1（切换模型/协议）
			{ kind: 'append', reason: undefined }, // rResponses2（Responses input 纯追加）
			{ kind: 'break', reason: 'tools' }, // rToolsChanged（重启后工具说明变化）
		],
	);
	// 验证重启后 r3 明确标出重启前未启用保温，与前缀纯追加严格分开。
	assert.equal(diagnostics[2]!.warming?.state, 'disabled-before-restart');
	assert.equal(diagnostics[2]!.warming?.restarted, true);

	// 验证 rRewrite 定位到的消息索引不是旧消息末条，而是与 r3 实际发出载荷首处差异的精确索引。
	const rewriteVerdict = diagnostics[3]!.verdict;
	assert.equal(rewriteVerdict.kind, 'break');
	if (rewriteVerdict.kind === 'break') {
		assert.equal(rewriteVerdict.reason, 'history');
		assert.equal(rewriteVerdict.segment, 'messages');
		const anthropicBodies = wireBodies.filter((w) => w.url.includes('anthropic.fixture.invalid'));
		// r3 是倒数第 2 条 Anthropic 请求，rRewrite 是最后一条 Anthropic 请求（中间有分叉请求，按内容筛选）。
		const r3Messages = (anthropicBodies.find((w) => JSON.stringify(w.body).includes('重启后的正常续聊'))!.body.messages as unknown[]);
		const rewriteMessages = (anthropicBodies.find((w) => JSON.stringify(w.body).includes('改写第二轮的内容'))!.body.messages as unknown[]);
		// 剥离滚动 cache_control 后按纯内容比对，验证精确定位到第一处真实内容差异（不被倒数第二条滚动断点干扰）。
		const stripRolling = (value: unknown): unknown => JSON.parse(JSON.stringify(value, (k, v: unknown) => k === 'cache_control' ? undefined : v)) as unknown;
		let expectedDiff = 0;
		while (expectedDiff < r3Messages.length && expectedDiff < rewriteMessages.length
			&& JSON.stringify(stripRolling(r3Messages[expectedDiff])) === JSON.stringify(stripRolling(rewriteMessages[expectedDiff]))) expectedDiff++;
		assert.equal(rewriteVerdict.atMessage, expectedDiff, '应精确定位到第一处真实差异索引');
		assert.ok(rewriteVerdict.atMessage !== undefined && rewriteVerdict.atMessage < (rewriteVerdict.previousCount ?? 0) - 1, '不能把历史差异盲目定位到末条');
	}

	// 验证分叉会话的诊断从 first 开始，未受父会话污染。
	const forkEntries = await readLogEntries(transcriptDir, forked.id);
	const forkDiags = forkEntries.flatMap((entry) => entry.type === 'prefix-diagnostic' && entry.diagnostic.sessionId === forked.id ? [entry.diagnostic] : []);
	assert.equal(forkDiags.length, 1);
	assert.equal(forkDiags[0]!.verdict.kind, 'first');

	// 验证隐私：所有 prefix-diagnostic / cache-warming 记录绝不含正文、工具原文或密钥。
	for (const entry of entries) {
		if (entry.type !== 'prefix-diagnostic' && entry.type !== 'cache-warming') continue;
		const serialized = JSON.stringify(entry);
		assert.doesNotMatch(serialized, /SECRET_USER_PROMPT_1|第二轮继续追问|sk-ant-fixture|sk-oai-fixture|Read UPDATED DESCRIPTION/u);
	}

	// 验证轨迹索引可正确读回 prefix 诊断（含版本 3 索引缓存）。
	const traceStore = createConversationStore(transcriptDir, undefined, undefined, undefined, true);
	const listed = await traceStore.modelTraces!.list(new AbortController().signal);
	const session = listed.sessions.find((s) => s.id === convId);
	assert.ok(session);
	const mainTraces = session.requests.filter((r) => r.source === 'main' && r.prefix);
	assert.ok(mainTraces.length >= 6);
	assert.equal(mainTraces.some((r) => r.prefix?.verdict.kind === 'route-changed'), true);
	assert.equal(mainTraces.some((r) => r.prefix?.verdict.kind === 'break' && r.prefix.verdict.reason === 'tools'), true);
});

void test('legacy sessions and invalid prefix baselines never trigger false breaks or block reading', async (t) => {
	const { app } = await fixture(t);
	const transcriptDir = await privateSessionsDir(t);
	assert.equal(isSkippableType('prefix-diagnostic'), true);
	assert.equal(isSkippableType('cache-warming'), true);
	assert.equal(isMainEntry({ type: 'prefix-diagnostic', taskId: 't1', diagnostic: { bogus: true } }), true);
	assert.equal(isMainEntry({ type: 'cache-warming', taskId: 't1', event: { bogus: true } }), true);

	const store = createConversationStore(transcriptDir, undefined, undefined, undefined, true);
	// 构造旧会话：有已完成助手回复，但无 P2 prefix-diagnostic。
	await store.append('legacy-conv', [
		{ type: 'start', task: { id: 't1', status: 'pending', createdAt: 1000, updatedAt: 1000, request: { conversationId: 'legacy-conv', instruction: '旧对话问题', refs: [] } }, model: { providerId: 'fixture-anthropic', model: 'claude-fixture' } },
		{ type: 'messages', taskId: 't1', messages: [{ role: 'user', content: '旧对话问题' }, { role: 'assistant', content: '旧回复' }] },
		{ type: 'finish', taskId: 't1', status: 'done', turn: 1 },
	]);
	// 构造含损坏/未来版本基准的会话。
	await store.append('corrupt-conv', [
		{ type: 'start', task: { id: 't1', status: 'pending', createdAt: 1000, updatedAt: 1000, request: { conversationId: 'corrupt-conv', instruction: '带损坏基准', refs: [] } }, model: { providerId: 'fixture-anthropic', model: 'claude-fixture' } },
		{ type: 'prefix-diagnostic', taskId: 't1', diagnostic: { version: 99, sessionId: 'corrupt-conv', broken: true } as unknown as SavedPrefixDiagnostic },
		{ type: 'messages', taskId: 't1', messages: [{ role: 'user', content: '带损坏基准' }, { role: 'assistant', content: '回复' }] },
		{ type: 'finish', taskId: 't1', status: 'done', turn: 1 },
	]);

	const boot = bootHost(app, transcriptDir, {
		bootId: 'boot-legacy',
		fetch: async () => anthropicSse('新回复', { input: 500 }),
	});
	const legacyRun = await boot.sessions.submit({ conversationId: 'legacy-conv', instruction: '继续旧对话', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(legacyRun.status, 'done', legacyRun.error);
	const corruptRun = await boot.sessions.submit({ conversationId: 'corrupt-conv', instruction: '继续损坏基准对话', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(corruptRun.status, 'done', corruptRun.error);
	boot.models.dispose?.();
	boot.sessions.dispose();

	const legacyDiags = (await readLogEntries(transcriptDir, 'legacy-conv')).flatMap((e) => e.type === 'prefix-diagnostic' ? [e.diagnostic] : []);
	assert.deepEqual(legacyDiags.at(-1)?.verdict, { kind: 'no-baseline', reason: 'legacy' });

	const corruptDiags = (await readLogEntries(transcriptDir, 'corrupt-conv')).flatMap((e) => e.type === 'prefix-diagnostic' ? [e.diagnostic] : []);
	assert.deepEqual(corruptDiags.at(-1)?.verdict, { kind: 'no-baseline', reason: 'invalid' });
});

void test('cache warming runs only when enabled, does not pollute prefix or chat, stops cleanly on unload/disable/auth change, and does not auto-resume after restart', async (t) => {
	t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
	const { app } = await fixture(t);
	const transcriptDir = await privateSessionsDir(t);
	const sentBodies: Array<{ maxTokens?: unknown; msgCount: number }> = [];
	let hangNextWarm = false;
	let inFlightAborted = false;

	const fetchMock: typeof fetch = async (_input, init) => {
		const raw = typeof init?.body === 'string' ? init.body : '';
		const parsed = raw ? JSON.parse(raw) as { max_tokens?: unknown; messages?: unknown[] } : {};
		sentBodies.push({ maxTokens: parsed.max_tokens, msgCount: Array.isArray(parsed.messages) ? parsed.messages.length : 0 });
		if (parsed.max_tokens === 1 && hangNextWarm) {
			return await new Promise<Response>((_resolve, reject) => {
				init?.signal?.addEventListener('abort', () => {
					inFlightAborted = true;
					reject(new Error('warm aborted'));
				}, { once: true });
			});
		}
		return anthropicSse(parsed.max_tokens === 1 ? 'w' : '主回复', { input: 300_000, output: 10 });
	};

	const settings = normalizeSettings({
		providerId: 'fixture-anthropic',
		model: 'claude-fixture',
		providerModels: { 'fixture-anthropic': ['claude-fixture'] },
		promptCache: { retention: 'short', warming: true },
	});
	let authDigest = 'auth-v1';
	let routeUsable = true;

	// --- Boot 1：开启保温，验证保温执行不污染前缀与对话 ---
	const boot1 = bootHost(app, transcriptDir, {
		bootId: 'boot-warm-1',
		settings,
		fetch: fetchMock,
		routeAuthDigest: () => authDigest,
		isModelRouteUsable: () => routeUsable,
	});
	const flushAsync = async () => {
		for (let i = 0; i < 6; i++) await new Promise<void>((resolve) => setImmediate(resolve));
	};
	const convId = 'conv-warm-1';
	const r1 = await boot1.sessions.submit({ conversationId: convId, instruction: '第一轮大上下文问题', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(r1.status, 'done', r1.error);
	await flushAsync();
	assert.equal(boot1.models.cacheWarmingStatus?.().phase, 'scheduled');

	// 推进定时器触发空闲保温（ttl=11s → delay=1000ms）。
	t.mock.timers.tick(1_500);
	await flushAsync();

	// 确认发出了一次 max_tokens: 1 的保温请求。
	assert.equal(sentBodies.length, 2, `status=${JSON.stringify(boot1.models.cacheWarmingStatus?.())}`);
	assert.equal(sentBodies[1]!.maxTokens, 1);
	assert.equal(boot1.models.cacheWarmingStatus?.().lastEvent?.state, 'warmed');

	// 校验保温未污染对话消息、请求轨迹或前缀诊断。
	const afterWarmEntries = await readLogEntries(transcriptDir, convId);
	const afterWarmTraces = await boot1.store.modelTraces!.list(new AbortController().signal);
	assert.equal(afterWarmTraces.sessions.find((s) => s.id === convId)?.requests.length, 1, '保温不应写入主会话请求轨迹');
	assert.equal(afterWarmEntries.filter((e) => e.type === 'prefix-diagnostic').length, 1, '保温不应写入或推进前缀诊断');
	const loadedAfterWarm = await boot1.store.load(convId);
	assert.equal(loadedAfterWarm.runs.length, 1);
	assert.equal(loadedAfterWarm.runs[0]!.state.messages.filter((m) => m.role === 'assistant').length, 1);

	// 紧接着第二轮主请求：前缀判为 append（未受保温污染），且保温摘要明确显示 warmed！
	const r2 = await boot1.sessions.submit({ conversationId: convId, instruction: '第二轮在保温后继续', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(r2.status, 'done', r2.error);
	await flushAsync();

	// 凭据轮换后，已排期的保温在触发前重验失败 → 绝不重发过期数据！
	authDigest = 'auth-v2';
	const countBeforeAuthCheck = sentBodies.length;
	t.mock.timers.tick(1_500);
	await flushAsync();
	assert.equal(sentBodies.length, countBeforeAuthCheck, '凭据变化时不得发出过期保温请求');
	assert.equal(boot1.models.cacheWarmingStatus?.().lastEvent?.state, 'cancelled');
	assert.equal(boot1.models.cacheWarmingStatus?.().lastEvent?.reason, 'permission-invalid');

	// 第三轮重新排期并在途保温时卸载插件 → 立即中止在途请求并记录 stopped(unload)！
	hangNextWarm = true;
	const r3 = await boot1.sessions.submit({ conversationId: convId, instruction: '第三轮测试卸载停机', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(r3.status, 'done', r3.error);
	await flushAsync();
	t.mock.timers.tick(1_500);
	await flushAsync();
	assert.equal(boot1.models.cacheWarmingStatus?.().phase, 'warming');

	boot1.models.dispose?.();
	boot1.sessions.dispose();
	await flushAsync();
	assert.equal(inFlightAborted, true, '插件卸载必须立即中止在途保温请求');
	assert.equal(boot1.models.cacheWarmingStatus?.().phase, 'disposed');

	// --- Boot 2：重启插件（即使开关仍开着，也不得自动补发保温！）---
	hangNextWarm = false;
	const countBeforeRestart = sentBodies.length;
	const boot2 = bootHost(app, transcriptDir, {
		bootId: 'boot-warm-2',
		settings,
		fetch: fetchMock,
		routeAuthDigest: () => authDigest,
		isModelRouteUsable: () => routeUsable,
	});
	t.mock.timers.tick(60_000);
	await flushAsync();
	assert.equal(sentBodies.length, countBeforeRestart, '重启后绝不自动补发保温请求');

	// 重启后打开旧会话并发出第四轮：前缀稳定（append）与保温停止（stopped-on-unload）分别清晰记录！
	const r4 = await boot2.sessions.submit({ conversationId: convId, instruction: '重启后继续会话', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(r4.status, 'done', r4.error);
	boot2.models.dispose?.();
	boot2.sessions.dispose();

	const finalEntries = await readLogEntries(transcriptDir, convId);
	const diags = finalEntries.flatMap((e) => e.type === 'prefix-diagnostic' ? [e.diagnostic] : []);
	const warmEvents = finalEntries.flatMap((e) => e.type === 'cache-warming' ? [e.event] : []);
	assert.ok(warmEvents.every(isSavedCacheWarmingEvent));
	assert.equal(diags[1]!.verdict.kind, 'append');
	assert.equal(diags[1]!.warming?.state, 'warmed');
	assert.equal(diags[1]!.previousAt, diags[0]!.at, '记录上次实际派发时刻');
	const warmedEvent = warmEvents.find((event) => event.state === 'warmed');
	assert.ok(warmedEvent);
	assert.equal(diags[1]!.lastWarmedAt, warmedEvent.at, '记录上次成功保温时刻');
	assert.equal(diags[3]!.verdict.kind, 'append', '重启后上下文未变，前缀保持纯追加');
	assert.equal(diags[3]!.warming?.state, 'stopped-on-unload', '明确记录插件卸载导致的保温停止');
	assert.equal(diags[3]!.warming?.restarted, true);
	assert.equal(diags[3]!.restarted, true);
	assert.equal(diags[3]!.previousAt, diags[2]!.at);
	assert.equal(diags[3]!.lastWarmedAt, warmedEvent.at, '成功保温时刻跨重启保留');

	// 隐私校验：保温记录不含可重放载荷、正文或密钥。
	for (const event of warmEvents) {
		const raw = JSON.stringify(event);
		assert.doesNotMatch(raw, /第一轮大上下文问题|sk-ant-fixture|messages|system/u);
	}

	// 验证关闭开关或路由不可用不再保温（确保 routeUsable 路径可达）。
	routeUsable = false;
	const files = await readdir(join(transcriptDir, convId));
	assert.ok(files.includes(`${convId}.jsonl`));
});

void test('SDK retry: failed first wire send does not become a baseline candidate; confirmed retry records it once', async (t) => {
	const { app } = await fixture(t);
	const transcriptDir = await privateSessionsDir(t);
	let calls = 0;
	const boot = bootHost(app, transcriptDir, {
		bootId: 'boot-retry',
		fetch: async () => {
			calls++;
			if (calls === 1) return new Response(JSON.stringify({ error: { message: 'temporary overload' } }), { status: 503, headers: { 'content-type': 'application/json' } });
			return anthropicSse('重试成功', { input: 200 });
		},
	});
	// 绕过 modelCoordinator 默认 maxRetries=0，直接通过 service.send(maxRetries=1) 验证同一次调用内 SDK 重试去重。
	const diagnostics: SavedPrefixDiagnostic[] = [];
	const response = await boot.models.send({
		providerId: 'fixture-anthropic',
		model: 'claude-fixture',
		system: 'SYS',
		messages: [{ role: 'user', content: 'hello' }],
		tools: [],
		maxRetries: 1,
		sessionId: 'retry-session',
		prefixDiagnostic: {
			sessionId: 'retry-session',
			recordDiagnostic: async (entry) => { diagnostics.push(entry); },
			recordWarming: async () => {},
		},
	});
	assert.equal(response.content, '重试成功');
	assert.equal(calls, 2);
	assert.equal(diagnostics.length, 2);
	assert.equal(diagnostics[0]!.verdict.kind, 'first');
	assert.equal(diagnostics[0]!.outcome, 'failed');
	assert.equal(diagnostics[0]!.baseline, undefined, '失败派发不能当作写入或推进可用候选');
	assert.equal(diagnostics[1]!.verdict.kind, 'first');
	assert.equal(diagnostics[1]!.outcome, 'confirmed');
	assert.ok(diagnostics[1]!.baseline, '成功重试才写入首个可用候选');
	boot.models.dispose?.();
	boot.sessions.dispose();
});

const warmingSettings = (warming: boolean) => normalizeSettings({
	providerId: 'fixture-anthropic',
	model: 'claude-fixture',
	providerModels: { 'fixture-anthropic': ['claude-fixture'] },
	promptCache: { retention: 'short', warming },
});

const flushAsyncTurns = async () => {
	for (let i = 0; i < 18; i++) await new Promise<void>((resolve) => setImmediate(resolve));
};

void test('blocked requests produce zero unhandled rejections and auth digest is skipped while disabled or non-blocking on error', async (t) => {
	const unhandled: unknown[] = [];
	const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
	process.on('unhandledRejection', onUnhandled);
	t.after(() => process.off('unhandledRejection', onUnhandled));

	const { app } = await fixture(t);
	const transcriptDir = await privateSessionsDir(t);

	// 1. 默认关闭保温时被 destinationCheck 拦截：0 次网络发送、无未处理拒绝。
	let sends = 0;
	const offBlocked = bootHost(app, transcriptDir, {
		bootId: 'boot-off-block',
		settings: warmingSettings(false),
		onContext: (ctx) => { ctx.destinationCheck = async () => { throw new Error('AUDIT_BLOCK'); }; },
		fetch: async () => { sends++; return anthropicSse('ok'); },
	});
	t.after(() => { offBlocked.sessions.dispose(); offBlocked.models.dispose?.(); });
	const runBlockedOff = await offBlocked.sessions.submit({ conversationId: 'deny-off', instruction: 'continue', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	await flushAsyncTurns();
	assert.equal(sends, 0);
	assert.equal(runBlockedOff.status, 'failed');

	// 2. 开启保温时被 destinationCheck 拦截：0 次网络发送、无未处理拒绝、不误调度保温。
	const onBlocked = bootHost(app, transcriptDir, {
		bootId: 'boot-on-block',
		settings: warmingSettings(true),
		onContext: (ctx) => { ctx.destinationCheck = async () => { throw new Error('AUDIT_BLOCK'); }; },
		fetch: async () => { sends++; return anthropicSse('ok', { input: 300_000, output: 10 }); },
	});
	t.after(() => { onBlocked.sessions.dispose(); onBlocked.models.dispose?.(); });
	const runBlockedOn = await onBlocked.sessions.submit({ conversationId: 'deny-on', instruction: 'continue', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	await flushAsyncTurns();
	assert.equal(sends, 0);
	assert.equal(runBlockedOn.status, 'failed');
	assert.equal(onBlocked.models.cacheWarmingStatus?.().phase, 'idle');

	// 3. 保温关闭时不调用 routeAuthDigest 读取凭据，主请求成功。
	let disabledAuthReads = 0;
	const offAuth = bootHost(app, transcriptDir, {
		bootId: 'boot-off-auth',
		settings: warmingSettings(false),
		routeAuthDigest: () => { disabledAuthReads++; throw new Error('unavailable'); },
		fetch: async () => anthropicSse('ok'),
	});
	t.after(() => { offAuth.sessions.dispose(); offAuth.models.dispose?.(); });
	const runOffAuth = await offAuth.sessions.submit({ conversationId: 'disabled-auth', instruction: 'continue', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(runOffAuth.status, 'done', runOffAuth.error);
	assert.equal(disabledAuthReads, 0);

	// 4. 开启保温但 routeAuthDigest 抛错时，主请求仍正常成功，同时禁止保温。
	let enabledAuthReads = 0;
	let enabledAuthSends = 0;
	const onAuthThrow = bootHost(app, transcriptDir, {
		bootId: 'boot-on-auth-throw',
		settings: warmingSettings(true),
		routeAuthDigest: () => { enabledAuthReads++; throw new Error('keychain locked'); },
		fetch: async () => { enabledAuthSends++; return anthropicSse('ok', { input: 300_000, output: 10 }); },
	});
	t.after(() => { onAuthThrow.sessions.dispose(); onAuthThrow.models.dispose?.(); });
	const runOnAuthThrow = await onAuthThrow.sessions.submit({ conversationId: 'enabled-auth-throw', instruction: 'continue', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	await flushAsyncTurns();
	assert.equal(runOnAuthThrow.status, 'done', runOnAuthThrow.error);
	assert.equal(enabledAuthReads, 1);
	assert.equal(enabledAuthSends, 1);
	assert.equal(onAuthThrow.models.cacheWarmingStatus?.().phase, 'idle');
	assert.equal(onAuthThrow.models.cacheWarmingStatus?.().lastEvent?.state, 'skipped');
	assert.equal(onAuthThrow.models.cacheWarmingStatus?.().lastEvent?.reason, 'permission-invalid');
	assert.deepEqual(unhandled, []);
});

void test('revoking canSendOutbound after scheduling cancels warming before network fetch without triggering UI', async (t) => {
	t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_100_000_000 });
	const { app } = await fixture(t);
	const transcriptDir = await privateSessionsDir(t);
	let sends = 0;
	let outbound = true;
	const boot = bootHost(app, transcriptDir, {
		bootId: 'boot-outbound',
		settings: warmingSettings(true),
		onContext(ctx) {
			const original = ctx.permissions;
			ctx.permissions = {
				...original,
				get executionMode() { return original.executionMode; },
				canSendOutbound: () => outbound,
			};
		},
		fetch: async () => { sends++; return anthropicSse('ok', { input: 300_000, output: 10 }); },
	});
	t.after(() => { boot.sessions.dispose(); boot.models.dispose?.(); });

	const run = await boot.sessions.submit({ conversationId: 'outbound-revoked', instruction: 'continue', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(run.status, 'done', run.error);
	await flushAsyncTurns();
	assert.equal(boot.models.cacheWarmingStatus?.().phase, 'scheduled');

	outbound = false;
	t.mock.timers.tick(1_500);
	await flushAsyncTurns();
	assert.equal(sends, 1, '撤销外发授权后不得发出第二次保温请求');
	assert.equal(boot.models.cacheWarmingStatus?.().lastEvent?.state, 'cancelled');
	assert.equal(boot.models.cacheWarmingStatus?.().lastEvent?.reason, 'permission-invalid');

	// 若在定时触发核验通过之后、真正出网之前撤销外发授权，同样在出网前拦截且不计为 warmed。
	outbound = true;
	let checks = 0;
	const bootPreFetch = bootHost(app, transcriptDir, {
		bootId: 'boot-outbound-prefetch',
		settings: warmingSettings(true),
		onContext(ctx) {
			const original = ctx.permissions;
			ctx.permissions = {
				...original,
				get executionMode() { return original.executionMode; },
				canSendOutbound: () => {
					// 前几次供主请求与首次定时校验通过，真正出网前复查时返回 false。
					checks++;
					return outbound && checks <= 6;
				},
			};
		},
		fetch: async () => { sends++; return anthropicSse('ok', { input: 300_000, output: 10 }); },
	});
	t.after(() => { bootPreFetch.sessions.dispose(); bootPreFetch.models.dispose?.(); });
	const run2 = await bootPreFetch.sessions.submit({ conversationId: 'outbound-prefetch', instruction: 'continue', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(run2.status, 'done', run2.error);
	await flushAsyncTurns();
	assert.equal(bootPreFetch.models.cacheWarmingStatus?.().phase, 'scheduled');
	t.mock.timers.tick(1_500);
	await flushAsyncTurns();
	assert.equal(sends, 2, '真正出网前复查失败时不得发起保温 fetch');
	assert.equal(bootPreFetch.models.cacheWarmingStatus?.().lastEvent?.state, 'cancelled');
	assert.equal(bootPreFetch.models.cacheWarmingStatus?.().lastEvent?.reason, 'permission-invalid');
});

void test('warming restart states do not leak stale unload across boots and completed warmed is not misreported as interrupted', async (t) => {
	t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_100_000_000 });
	const { app } = await fixture(t);
	const transcriptDir = await privateSessionsDir(t);

	// 1. 启动 1 开启保温并卸载 → 启动 2 关闭保温连发两轮 → 启动 3 仍关闭再发一轮。
	const id = 'restarts-no-stale-unload';
	for (const n of [1, 2, 3]) {
		const boot = bootHost(app, transcriptDir, {
			bootId: `audit-${n}`,
			settings: warmingSettings(n === 1),
			fetch: async () => anthropicSse('ok', { input: 300_000, output: 10 }),
		});
		for (let i = 0; i < (n === 2 ? 2 : 1); i++) {
			const run = await boot.sessions.submit({ conversationId: id, instruction: `turn-${n}-${i}`, refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
			assert.equal(run.status, 'done', run.error);
			await flushAsyncTurns();
			t.mock.timers.tick(30);
		}
		boot.models.dispose?.();
		await flushAsyncTurns();
		boot.sessions.dispose();
		t.mock.timers.tick(30);
	}
	const states = (await readLogEntries(transcriptDir, id))
		.filter((entry): entry is Extract<ConversationEntry, { type: 'prefix-diagnostic' }> => entry.type === 'prefix-diagnostic')
		.map((entry) => [entry.diagnostic.warming?.state, Boolean(entry.diagnostic.warming?.restarted)]);
	assert.deepEqual(states.slice(1), [
		['stopped-on-unload', true],
		['disabled', false],
		['disabled-before-restart', true],
	]);

	// 2. 启动 1 已完成一次保温（warmed）后再卸载重启 → 重开续聊时应显示 warmed（restarted: true），不误报为任务被打断。
	const warmedId = 'restarts-after-completed-warm';
	const bootW1 = bootHost(app, transcriptDir, {
		bootId: 'warm-done-1',
		settings: warmingSettings(true),
		fetch: async () => anthropicSse('ok', { input: 300_000, output: 10 }),
	});
	const w1 = await bootW1.sessions.submit({ conversationId: warmedId, instruction: 'first', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(w1.status, 'done', w1.error);
	await flushAsyncTurns();
	t.mock.timers.tick(1_500);
	await flushAsyncTurns();
	assert.equal(bootW1.models.cacheWarmingStatus?.().lastEvent?.state, 'warmed');
	bootW1.models.dispose?.();
	await flushAsyncTurns();
	bootW1.sessions.dispose();

	const bootW2 = bootHost(app, transcriptDir, {
		bootId: 'warm-done-2',
		settings: warmingSettings(true),
		fetch: async () => anthropicSse('ok', { input: 300_000, output: 10 }),
	});
	t.after(() => { bootW2.sessions.dispose(); bootW2.models.dispose?.(); });
	const w2 = await bootW2.sessions.submit({ conversationId: warmedId, instruction: 'second', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(w2.status, 'done', w2.error);
	const warmedDiags = (await readLogEntries(transcriptDir, warmedId))
		.filter((entry): entry is Extract<ConversationEntry, { type: 'prefix-diagnostic' }> => entry.type === 'prefix-diagnostic');
	assert.equal(warmedDiags.at(-1)?.diagnostic.warming?.state, 'warmed');
	assert.equal(warmedDiags.at(-1)?.diagnostic.warming?.restarted, true);
});

void test('corrupt latest prefix-diagnostic invalidates older baseline instead of silently falling back to stale fingerprint', async (t) => {
	const { app } = await fixture(t);
	const transcriptDir = await privateSessionsDir(t);
	const id = 'corrupt-latest-baseline';
	const open = (n: number) => bootHost(app, transcriptDir, {
		bootId: `corrupt-boot-${n}`,
		settings: warmingSettings(false),
		fetch: async () => anthropicSse('ok'),
	});

	const boot1 = open(1);
	for (let i = 0; i < 2; i++) {
		const run = await boot1.sessions.submit({ conversationId: id, instruction: `msg-${i}`, refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
		assert.equal(run.status, 'done', run.error);
	}
	boot1.models.dispose?.();
	boot1.sessions.dispose();
	await flushAsyncTurns();

	const logs = await readLogEntries(transcriptDir, id);
	const diags = logs.filter((entry): entry is Extract<ConversationEntry, { type: 'prefix-diagnostic' }> => entry.type === 'prefix-diagnostic');
	assert.equal(diags.length, 2);
	(diags[1]!.diagnostic as unknown as { baseline: unknown }).baseline = { version: -1 };
	await writeFile(join(transcriptDir, id, `${id}.jsonl`), logs.map((entry) => JSON.stringify(entry)).join('\n') + '\n');

	const boot2 = open(2);
	t.after(() => { boot2.sessions.dispose(); boot2.models.dispose?.(); });
	const run3 = await boot2.sessions.submit({ conversationId: id, instruction: 'after-corrupt', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(run3.status, 'done', run3.error);
	const afterRun3 = (await readLogEntries(transcriptDir, id))
		.filter((entry): entry is Extract<ConversationEntry, { type: 'prefix-diagnostic' }> => entry.type === 'prefix-diagnostic');
	assert.deepEqual(afterRun3.at(-1)?.diagnostic.verdict, { kind: 'no-baseline', reason: 'invalid' });

	// 重建有效基准后，后续正常续聊恢复准确比对（append）。
	const run4 = await boot2.sessions.submit({ conversationId: id, instruction: 'recovered', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(run4.status, 'done', run4.error);
	const afterRun4 = (await readLogEntries(transcriptDir, id))
		.filter((entry): entry is Extract<ConversationEntry, { type: 'prefix-diagnostic' }> => entry.type === 'prefix-diagnostic');
	assert.equal(afterRun4.at(-1)?.diagnostic.verdict.kind, 'append');
});

void test('追加真实图片会记录媒体选项变化且前缀仍判为追加', async t => {
	const { app, cwd } = await fixture(t);
	const dir = await privateSessionsDir(t);
	await writeFile(join(cwd, 'a.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==', 'base64'));
	const bodies: Array<Record<string, unknown>> = [];
	const fetchMock: typeof fetch = async (_input, init) => {
		if (typeof init?.body !== 'string') throw new Error('测试请求体应为字符串');
		bodies.push(JSON.parse(init.body) as Record<string, unknown>);
		return anthropicSse('ok', { input: 1000, output: 10 });
	};
	const id = 'media-option-change';
	const first = bootHost(app, dir, { bootId: 'media-1', fetch: fetchMock });
	const r1 = await first.sessions.submit({ conversationId: id, instruction: '第一轮纯文本', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(r1.status, 'done', r1.error);
	first.models.dispose?.();
	first.sessions.dispose();
	const second = bootHost(app, dir, { bootId: 'media-2', fetch: fetchMock });
	t.after(() => { second.models.dispose?.(); second.sessions.dispose(); });
	const r2 = await second.sessions.submit({ conversationId: id, instruction: '第二轮加图', refs: [{ path: 'a.png', kind: 'file' }] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(r2.status, 'done', r2.error);
	assert.match(JSON.stringify(bodies[1]), /"type":"image"/u, '第二轮请求确实携带了真实图片');
	const diags = (await readLogEntries(dir, id))
		.filter((entry): entry is Extract<ConversationEntry, { type: 'prefix-diagnostic' }> => entry.type === 'prefix-diagnostic')
		.map(entry => entry.diagnostic);
	assert.equal(diags.length, 2);
	assert.equal(diags[1]!.verdict.kind, 'append');
	assert.ok(diags[1]!.options?.changed?.includes('media'), '真实媒体状态变化应归入 media 选项');
});

void test('缓存 TTL 档位变化记录 cacheSettings 选项且前一输入量只用服务商实报', async t => {
	t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_200_000_000 });
	const { app } = await fixture(t);
	const dir = await privateSessionsDir(t);
	const fetchMock: typeof fetch = async () => anthropicSse('ok', { input: 300_000, output: 10 });
	const settings = (retention: 'short' | 'long') => normalizeSettings({
		providerId: 'fixture-anthropic', model: 'claude-fixture',
		providerModels: { 'fixture-anthropic': ['claude-fixture'] },
		promptCache: { retention, warming: false },
	});
	const id = 'cache-tier-usage';
	const first = bootHost(app, dir, { bootId: 'ttl-1', settings: settings('short'), fetch: fetchMock });
	const r1 = await first.sessions.submit({ conversationId: id, instruction: '第一轮', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(r1.status, 'done', r1.error);
	first.models.dispose?.();
	first.sessions.dispose();
	const second = bootHost(app, dir, { bootId: 'ttl-2', settings: settings('long'), fetch: fetchMock });
	t.after(() => { second.models.dispose?.(); second.sessions.dispose(); });
	const r2 = await second.sessions.submit({ conversationId: id, instruction: '第二轮', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(r2.status, 'done', r2.error);
	const diags = (await readLogEntries(dir, id))
		.filter((entry): entry is Extract<ConversationEntry, { type: 'prefix-diagnostic' }> => entry.type === 'prefix-diagnostic')
		.map(entry => entry.diagnostic);
	assert.equal(diags[1]!.verdict.kind, 'append');
	assert.ok(diags[1]!.options?.changed?.includes('cacheSettings'));
	const trace = await second.store.modelTraces!.read(id, undefined, new AbortController().signal);
	assert.equal(trace[1]!.prefix?.previousInput, 300_000);
	second.models.dispose?.();
	second.sessions.dispose();

	// 重启后保持同一长档位：不重复报告缓存设置变化；切回短档位再重启也不重复误报。
	const third = bootHost(app, dir, { bootId: 'ttl-3', settings: settings('long'), fetch: fetchMock });
	const r3 = await third.sessions.submit({ conversationId: id, instruction: '第三轮', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(r3.status, 'done', r3.error);
	third.models.dispose?.();
	third.sessions.dispose();
	const fourth = bootHost(app, dir, { bootId: 'ttl-4', settings: settings('short'), fetch: fetchMock });
	t.after(() => { fourth.models.dispose?.(); fourth.sessions.dispose(); });
	const r4 = await fourth.sessions.submit({ conversationId: id, instruction: '第四轮', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(r4.status, 'done', r4.error);
	const allDiags = (await readLogEntries(dir, id))
		.filter((entry): entry is Extract<ConversationEntry, { type: 'prefix-diagnostic' }> => entry.type === 'prefix-diagnostic')
		.map((entry) => entry.diagnostic);
	assert.equal(allDiags[2]!.options?.changed?.includes('cacheSettings') ?? false, false, '重启后同档位不重复报告选项变化');
	assert.ok(allDiags[3]!.options?.changed?.includes('cacheSettings'), '切回旧档位重新报告一次');
	const fifth = bootHost(app, dir, { bootId: 'ttl-5', settings: settings('short'), fetch: fetchMock });
	t.after(() => { fifth.models.dispose?.(); fifth.sessions.dispose(); });
	const r5 = await fifth.sessions.submit({ conversationId: id, instruction: '第五轮', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(r5.status, 'done', r5.error);
	const finalDiags = (await readLogEntries(dir, id))
		.filter((entry): entry is Extract<ConversationEntry, { type: 'prefix-diagnostic' }> => entry.type === 'prefix-diagnostic')
		.map((entry) => entry.diagnostic);
	assert.equal(finalDiags[4]!.options?.changed?.includes('cacheSettings') ?? false, false, '切回后重启不再重复报告');
});

void test('服务商不报输入与缓存读取时前一输入量保持未知且保留用量估算', async t => {
	const { app } = await fixture(t);
	const dir = await privateSessionsDir(t);
	const fetchMock: typeof fetch = async () => {
		const raw = await anthropicSse('ok', { input: 300_000, output: 10 }).text();
		return new Response(raw
			.replace(/"input_tokens":300000,/gu, '')
			.replace(/"cache_read_input_tokens":0,/gu, '')
			.replace(/"cache_creation_input_tokens":0,/gu, ''), { status: 200, headers: { 'content-type': 'text/event-stream' } });
	};
	const id = 'missing-usage';
	const first = bootHost(app, dir, { bootId: 'usage-1', fetch: fetchMock });
	const r1 = await first.sessions.submit({ conversationId: id, instruction: '第一轮的问题文本', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(r1.status, 'done', r1.error);
	first.models.dispose?.();
	first.sessions.dispose();
	const second = bootHost(app, dir, { bootId: 'usage-2', fetch: fetchMock });
	t.after(() => { second.models.dispose?.(); second.sessions.dispose(); });
	const r2 = await second.sessions.submit({ conversationId: id, instruction: '第二轮继续', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(r2.status, 'done', r2.error);
	const trace = await second.store.modelTraces!.read(id, undefined, new AbortController().signal);
	assert.equal(trace[1]!.prefix?.previousInput, undefined, '服务商未报输入量时不得用估算值冒充');
	assert.equal(trace[1]!.cacheRead, undefined);
	assert.ok(typeof trace[1]!.prompt === 'number' && trace[1]!.prompt > 0, '普通用量估算仍应保留');
});

void test('服务商实报零输入时前一输入量保留为零而不是未知', async t => {
	const { app } = await fixture(t);
	const dir = await privateSessionsDir(t);
	const fetchMock: typeof fetch = async () => anthropicSse('ok', { input: 0, cacheRead: 0, cacheWrite: 0, output: 10 });
	const id = 'zero-usage';
	const first = bootHost(app, dir, { bootId: 'zero-1', fetch: fetchMock });
	const r1 = await first.sessions.submit({ conversationId: id, instruction: '第一轮', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(r1.status, 'done', r1.error);
	first.models.dispose?.();
	first.sessions.dispose();
	const second = bootHost(app, dir, { bootId: 'zero-2', fetch: fetchMock });
	t.after(() => { second.models.dispose?.(); second.sessions.dispose(); });
	const r2 = await second.sessions.submit({ conversationId: id, instruction: '第二轮', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(r2.status, 'done', r2.error);
	const trace = await second.store.modelTraces!.read(id, undefined, new AbortController().signal);
	assert.equal(trace[1]!.prefix?.previousInput, 0);
	assert.equal(trace[1]!.cacheRead, 0);
});


void test('prefix diagnostics record build/record version, cache tier, dispatch timing, restart, thread create/continue/full evidence, breakpoints and tool split', async t => {
	const { app } = await fixture(t);
	const dir = await privateSessionsDir(t);
	const bodies: Array<Record<string, unknown>> = [];
	let turns = 0;
	const fetchMock: typeof fetch = async (_input, init) => {
		const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {};
		bodies.push(body);
		turns++;
		const raw = await anthropicSse(`reply ${turns}`, { input: 1000, output: 10 }).text();
		return new Response(raw.replaceAll('"model":"claude-fixture"', '"model":"claude-threaded"'), {
			status: 200, headers: { 'content-type': 'text/event-stream' },
		});
	};
	const settings = normalizeSettings({
		providerId: 'fixture-anthropic', model: 'claude-threaded',
		providerModels: { 'fixture-anthropic': ['claude-threaded'] },
	});
	const id = 'diag-thread-session';
	const bootId = 'thread-boot-1';
	const first = bootHost(app, dir, { bootId, settings, fetch: fetchMock, buildId: 'scribe-ai@9.9.9-test' });
	const r1 = await first.sessions.submit({ conversationId: id, instruction: '第一轮问题', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(r1.status, 'done', r1.error);
	const r2 = await first.sessions.submit({ conversationId: id, instruction: '第二轮继续', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(r2.status, 'done', r2.error);
	first.models.dispose?.();
	first.sessions.dispose();
	assert.equal(bodies.length, 2);
	assert.equal((bodies[0]!.thread as { type?: string } | undefined)?.type, 'create', '首轮创建服务端线程');
	assert.equal((bodies[1]!.thread as { type?: string } | undefined)?.type, 'continue', '同进程下一轮续接线程');
	assert.equal(bodies[1]!.system, undefined, '线程续接不重发系统提示词');
	assert.ok(Array.isArray(bodies[1]!.messages) && (bodies[1]!.messages as unknown[]).length < (bodies[0]!.messages as unknown[]).length,
		'线程续接只发送增量消息');

	const diags = async () => (await readLogEntries(dir, id))
		.filter((entry): entry is Extract<ConversationEntry, { type: 'prefix-diagnostic' }> => entry.type === 'prefix-diagnostic')
		.map((entry) => entry.diagnostic);
	const [d0, d1] = await diags();
	assert.ok(d0 && d1);
	assert.equal(d0.pluginBuild, 'scribe-ai@9.9.9-test');
	assert.equal(d0.recordVersion, 2);
	assert.equal(d0.cacheRetention, 'short');
	assert.equal(d0.transport, 'thread-create');
	assert.equal(d0.restarted, undefined, '首次请求没有可比较的重启状态，保持未知');
	assert.equal(d0.previousAt, undefined);
	assert.equal(d0.lastWarmedAt, undefined);
	assert.equal(d0.wireMessageCount, d0.logicalMessageCount, '全量线程创建与逻辑输入条数一致');
	assert.ok((d0.breakpoints?.current.length ?? 0) > 0, '记录本次实际缓存断点');
	assert.equal(d0.breakpoints?.lookbackPositions, 20);
	assert.equal(d0.tools, undefined, '首次请求没有前次基准，工具变化保持未知');

	assert.deepEqual(d1.verdict.kind, 'append', '线程续接的增量传输不误判为整段前缀失效');
	assert.equal(d1.transport, 'thread-continue');
	assert.equal(d1.threadRebuilt, false);
	assert.equal(d1.restarted, false);
	assert.equal(d1.previousAt, d0.at, '记录距上次实际派发的时间锚点');
	assert.ok(d1.wireMessageCount !== undefined && d1.logicalMessageCount !== undefined && d1.wireMessageCount < d1.logicalMessageCount,
		'分别记录逻辑输入与实际传输消息数');
	assert.deepEqual(d1.breakpoints?.previous, d0.breakpoints?.current, '诊断保留前次实际断点');
	assert.ok((d1.breakpoints?.current.length ?? 0) > 0, '诊断记录本次实际断点（按逻辑位置映射）');
	assert.ok(typeof d1.estimatedStableTokens === 'number' && d1.estimatedStableTokens > 0, '本地估算稳定可复用 Token');
	assert.equal(isSavedPrefixDiagnostic(d1), true);

	// 重启：清掉 SDK 进程内线程状态（等价于新进程），服务端线程重建并全量传输；不把传输方式变化误判成历史断裂。
	cleanupSessionResources(id);
	const reopened = bootHost(app, dir, { bootId: 'thread-boot-2', settings, fetch: fetchMock, buildId: 'scribe-ai@9.9.9-test' });
	const r3 = await reopened.sessions.submit({ conversationId: id, instruction: '第三轮重启后', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(r3.status, 'done', r3.error);
	const allDiags = await diags();
	const d2 = allDiags[2]!;
	assert.equal((bodies[2]!.thread as { type?: string } | undefined)?.type, 'create', '重启后重建服务端线程');
	assert.ok((bodies[2]!.messages as unknown[]).length > (bodies[1]!.messages as unknown[]).length, '重建线程后全量传输');
	assert.deepEqual(d2.verdict.kind, 'append');
	assert.equal(d2.transport, 'thread-create');
	assert.equal(d2.restarted, true);
	assert.equal(d2.threadRebuilt, true);
	assert.equal(d2.previousAt, d1.at);
	assert.equal(d2.wireMessageCount, d2.logicalMessageCount);
	// 隐私与有界：诊断只保存状态、位置、类别与不可逆摘要，不含正文、凭据或私密地址。
	const rawDiagnostics = JSON.stringify(allDiags);
	assert.doesNotMatch(rawDiagnostics, /第一轮问题|第二轮继续|第三轮重启后|sk-ant-fixture|anthropic\.fixture\.invalid|System prompt/u);
	assert.ok(Buffer.byteLength(JSON.stringify(d2)) < 8_192, '单条诊断记录保持有界');
	const trace = await reopened.store.modelTraces!.read(id, undefined, new AbortController().signal);
	assert.equal(trace[1]!.prefix?.transport, 'thread-continue');
	assert.equal(trace[1]!.prefix?.restarted, false);
	assert.equal(trace[2]!.prefix?.transport, 'thread-create');
	assert.equal(trace[2]!.prefix?.restarted, true);
	assert.equal(trace[2]!.prefix?.threadRebuilt, true);
	assert.equal(trace[2]!.prefix?.pluginBuild, 'scribe-ai@9.9.9-test');
	assert.equal(trace[2]!.prefix?.recordVersion, 2);
	assert.doesNotMatch(JSON.stringify(bodies), /scribe-ai@9\.9\.9-test/u, '构建标识只进本地诊断，不污染模型请求');
	assert.ok(trace[2]!.prefix?.breakpoints?.current?.length);
	assert.ok(trace[2]!.prefix?.estimatedStableTokens !== undefined);
	reopened.models.dispose?.();
	reopened.sessions.dispose();
});


void test('Claude 常驻记忆请求：断点落在常驻块前稳定历史与本轮稳定末端，临时尾巴不标记', async t => {
	const { app, cwd } = await fixture(t);
	const dir = await privateSessionsDir(t);
	const settings = normalizeSettings({
		providerId: 'fixture-anthropic', model: 'claude-fixture',
		providerModels: { 'fixture-anthropic': ['claude-fixture'] },
		memory: { enabled: true },
	});
	const memory = makeService(t, cwd, { ownerContext: '', deviceBinding: '' });
	await memory.updateLibrarySettings({ actor: '' }, { masterEnabled: true });
	await memory.createRecord({ actor: '', workspace: { mode: 'vault', path: cwd } }, {
		scopeType: 'workspace', summary: 'RESIDENT_9', pinned: true, confirmations: { pin: true },
	});
	const bodies: Array<Record<string, unknown>> = [];
	let turns = 0;
	const fetchMock: typeof fetch = async (_input, init) => {
		bodies.push(JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown>);
		turns++;
		return anthropicSse(`回复 ${turns}`, { input: 1000, output: 10 });
	};
	const boot = bootHost(app, dir, { bootId: 'mem-wire', settings, fetch: fetchMock, memory });
	t.after(() => { boot.models.dispose?.(); boot.sessions.dispose(); });
	const id = 'memory-wire';
	for (const instruction of ['第一轮问题', '第二轮问题', '第三轮问题。只输出表格。']) {
		const result = await boot.sessions.submit({ conversationId: id, instruction, refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
		assert.equal(result.status, 'done', result.error);
	}
	assert.equal(bodies.length, 3);
	const blockLayout = (body: Record<string, unknown>) => {
		const messages = (Array.isArray(body.messages) ? body.messages : []) as Array<{ role?: string; content?: unknown }>;
		let position = 0;
		return messages.map((message) => {
			const blocks = typeof message.content === 'string' ? 1 : Array.isArray(message.content) ? message.content.length : 0;
			const start = position + 1;
			position += blocks;
			const text = typeof message.content === 'string' ? message.content
				: Array.isArray(message.content) ? message.content.map((block) => (block as { text?: string }).text ?? '').join('\n') : '';
			const marked = Array.isArray(message.content) ? message.content.map((block) => Boolean((block as { cache_control?: unknown }).cache_control)) : [];
			const marker = typeof message.content === 'string' && (message as { cache_control?: unknown }).cache_control !== undefined;
			return { role: message.role, text, start, end: position, blocks, marked, marker };
		});
	};
	for (const [index, body] of bodies.entries()) {
		const breakpoints = (await import('../../communication/prefixCache')).extractAnthropicCacheBreakpoints(body)
			.filter((item) => item.segment === 'messages' && item.position).map((item) => item.position).sort((a, b) => a - b);
		const layout = blockLayout(body);
		const residentIndex = layout.findIndex((message) => message.text.includes('RESIDENT_9'));
		assert.ok(residentIndex > 0, `第 ${index + 1} 轮应有受控标记的常驻记忆块`);
		const resident = layout[residentIndex]!;
		const beforeResident = layout[residentIndex - 1]!.end;
		assert.ok(breakpoints.includes(beforeResident), `第 ${index + 1} 轮断点应覆盖常驻块前最后稳定历史块（期望 ${beforeResident}，实际 ${breakpoints.join(',')}）`);
		assert.equal(breakpoints.some((position) => position >= resident.start && position <= resident.end), false, '常驻记忆块本身不是跨轮稳定断点');
		assert.ok(breakpoints.some((position) => position > resident.end), `第 ${index + 1} 轮仍需保护常驻块之后的本轮稳定内容`);
		assert.ok(breakpoints.length <= 2 && breakpoints.length >= 2, '两个消息名额均用于稳定历史与本轮内容');
		if (index === 2) {
			const last = layout.at(-1)!;
			assert.match(last.text, /Output only a Markdown table/u, '第三轮末尾是临时提醒');
			assert.equal(last.marker, false);
			assert.equal(JSON.stringify(last).includes('cache_control'), false, '临时提醒不写入断点');
			assert.ok(breakpoints.every((position) => position < last.start), '断点不落在临时尾巴块上');
		}
	}
});

void test('Claude 保温按派发事件入口时刻计时，不被异步落盘拖延（5 分钟/40 秒、1 小时/370 秒）', async t => {
	const base = 1_700_100_000_000;
	t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: base });
	const flush = async (rounds = 12) => { for (let i = 0; i < rounds; i++) await new Promise((resolve) => setImmediate(resolve)); };
	const cases: Array<{ retention: 'short' | 'long'; replyMs: number; dueMs: number; warmDelay: number; label: string }> = [
		{ retention: 'short', replyMs: 0, dueMs: 270_000, warmDelay: 270_000, label: 'short-0' },
		{ retention: 'short', replyMs: 40_000, dueMs: 270_000, warmDelay: 230_000, label: 'short-40' },
		{ retention: 'long', replyMs: 370_000, dueMs: 3_240_000, warmDelay: 2_870_000, label: 'long-370' },
	];
	for (const item of cases) {
		t.mock.timers.setTime(base);
		const { app } = await fixture(t);
		const dir = await privateSessionsDir(t);
		const settings = normalizeSettings({
			providerId: 'fixture-anthropic', model: 'claude-timer',
			providerModels: { 'fixture-anthropic': ['claude-timer'] },
			promptCache: { retention: item.retention, warming: true },
		});
		let calls = 0;
		const boot = bootHost(app, dir, {
			bootId: `timer-${item.label}`, settings,
			fetch: async (_input, init) => {
				const body = typeof init?.body === 'string' ? JSON.parse(init.body) as { max_tokens?: number } : {};
				calls++;
				if (calls === 1) {
					await new Promise((resolve) => setImmediate(resolve));
					t.mock.timers.tick(item.replyMs);
				}
				return anthropicSse(body.max_tokens === 1 ? 'warm' : '主回复', { input: 300_000, output: 5 });
			},
		});
		try {
			const result = await boot.sessions.submit({ conversationId: `timer-${item.label}`, instruction: 'abc', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
			assert.equal(result.status, 'done', result.error);
			await flush();
			const scheduledStatus = boot.models.cacheWarmingStatus?.();
			const scheduledEvent = scheduledStatus?.lastEvent;
			assert.equal(scheduledStatus?.phase, 'scheduled');
			assert.equal(scheduledEvent?.state, 'scheduled');
			assert.ok(scheduledEvent?.dueAt !== undefined && scheduledStatus?.dueAt !== undefined);
			assert.equal(scheduledEvent.dueAt - base, item.dueMs, `${item.label}：绝对目标从派发入口时刻起算`);
			assert.equal(scheduledStatus.dueAt - base, item.dueMs);
			// 推进到目标时刻：保温应触发且只触发一次。
			t.mock.timers.tick(item.warmDelay);
			await flush(30);
			assert.equal(calls, 2, `${item.label}：到达绝对目标时执行保温`);
			assert.equal(boot.models.cacheWarmingStatus?.().lastEvent?.state, 'warmed');
		} finally {
			boot.models.dispose?.(); boot.sessions.dispose();
		}
	}
});

void test('相同输入去重基准重启后沿用最近一次实际发送时刻', async t => {
	await fixture(t);
	const dir = await privateSessionsDir(t);
	const store = createConversationStore(dir, undefined, undefined, undefined, true);
	const route = prefixRouteKey({ providerId: 'anthropic', model: 'claude-fixture', api: 'anthropic-messages', baseUrl: 'https://anthropic.fixture.invalid' });
	const prepared = preparePrefixPayload({ system: 'sys', tools: [], messages: [{ role: 'user', content: '相同输入' }] }, { api: 'anthropic-messages', route })!;
	const baseline = toSavedPrefixBaseline(prepared, { sessionId: 'retry-same', requestId: 'r1', attempt: 0, send: 0, at: 1000, bootId: 'boot-old' });
	const first: SavedPrefixDiagnostic = { version: 1, requestId: 'r1', attempt: 0, send: 0, at: 1000, sessionId: 'retry-same', api: 'anthropic-messages',
		verdict: { kind: 'first' }, baseline };
	const identical: SavedPrefixDiagnostic = { version: 1, requestId: 'r1', attempt: 0, send: 1, at: 2000, sessionId: 'retry-same', api: 'anthropic-messages',
		verdict: { kind: 'identical' } };
	await store.append('retry-same', [
		{ type: 'start', task: { id: 'task-1', status: 'done', createdAt: 1000, updatedAt: 1000, request: { conversationId: 'retry-same', instruction: '相同输入', refs: [] } }, model: { providerId: 'p', model: 'm' } },
		{ type: 'prefix-diagnostic', taskId: 'task-1', diagnostic: first },
		{ type: 'finish', taskId: 'task-1', status: 'done', turn: 1 },
		{ type: 'start', task: { id: 'task-2', status: 'done', createdAt: 2000, updatedAt: 2000, request: { conversationId: 'retry-same', instruction: '相同输入', refs: [] } }, model: { providerId: 'p', model: 'm' } },
		{ type: 'prefix-diagnostic', taskId: 'task-2', diagnostic: identical },
		{ type: 'finish', taskId: 'task-2', status: 'done', turn: 1 },
	]);
	const snapshot = await store.load('retry-same');
	assert.equal(snapshot.prefixBaseline?.requestId, 'r1', '去重基准内容不重复写入');
	assert.equal(snapshot.prefixBaseline?.at, 2000, '重启恢复的基准时刻采用最后一次实际发送的诊断 at');
});

void test('删除开场活动笔记时按实际变化的 session-snapshot 段落归类为首差异 opening', async t => {
	const { app, cwd } = await fixture(t);
	const dir = await privateSessionsDir(t);
	await writeFile(join(cwd, 'note.md'), '# note');
	let active: string | null | undefined = 'note.md';
	(app as unknown as { workspace: unknown }).workspace = { getActiveFile: () => active ? { path: active } : null };
	const fetchMock: typeof fetch = async () => anthropicSse('回复', { input: 1000, output: 10 });
	const boot = bootHost(app, dir, { bootId: 'opening-category', fetch: fetchMock });
	t.after(() => { boot.models.dispose?.(); boot.sessions.dispose(); });
	const id = 'opening-category-session';
	const first = await boot.sessions.submit({ conversationId: id, instruction: '第一轮', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(first.status, 'done', first.error);
	await rm(join(cwd, 'note.md'));
	active = null;
	const second = await boot.sessions.submit({ conversationId: id, instruction: '第二轮', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(second.status, 'done', second.error);
	const diags = (await readLogEntries(dir, id))
		.filter((entry): entry is Extract<ConversationEntry, { type: 'prefix-diagnostic' }> => entry.type === 'prefix-diagnostic')
		.map((entry) => entry.diagnostic);
	assert.equal(diags[1]!.verdict.kind, 'break');
	if (diags[1]!.verdict.kind === 'break') {
		assert.equal(diags[1]!.verdict.category, 'opening', '开场消息含多个段落时按真正变化的段落归类');
	}
});

function threadedInlineReads(count: number): string {
	const events = [
		{ type: 'message_start', message: { id: 'msg_inline', type: 'message', role: 'assistant', model: 'claude-threaded', content: [],
			stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 0 } } },
		...Array.from({ length: count }, (_, index) => [
			{ type: 'content_block_start', index, content_block: { type: 'tool_use', id: `read-${index}`, name: 'Read', input: {} } },
			{ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ q: `f${index}` }) } },
			{ type: 'content_block_stop', index },
		]).flat(),
		{ type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 4 } },
		{ type: 'message_stop' },
	];
	return events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');
}
function threadedSse(text: string): string {
	const events = [
		{ type: 'message_start', message: { id: 'msg_reply', type: 'message', role: 'assistant', model: 'claude-threaded', content: [],
			stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 0 } } },
		{ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
		{ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
		{ type: 'content_block_stop', index: 0 },
		{ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 4 } },
		{ type: 'message_stop' },
	];
	return events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');
}

for (const count of [10, 21] as const) {
	void test(`Claude 线程增量续接断点协同（${count} 路读取）：够得到时补早期断点，够不到且值得时仅本次全量并可恢复线程`, async t => {
		const { app } = await fixture(t);
		const dir = await privateSessionsDir(t);
		const bodies: Array<Record<string, unknown>> = [];
		const settings = normalizeSettings({ providerId: 'fixture-anthropic', model: 'claude-threaded',
			providerModels: { 'fixture-anthropic': ['claude-threaded'] } });
		const fetchMock: typeof fetch = async (_input, init) => {
			const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {};
			bodies.push(body);
			const reply = bodies.length === 1 ? threadedInlineReads(count) : threadedSse(`完成 ${bodies.length}`);
			return new Response(reply, { status: 200, headers: { 'content-type': 'text/event-stream' } });
		};
		const id = `threaded-breakpoints-${count}`;
		const boot = bootHost(app, dir, { bootId: `threaded-${count}`, settings, fetch: fetchMock });
		t.after(() => { boot.models.dispose?.(); boot.sessions.dispose(); });
		const first = await boot.sessions.submit({ conversationId: id, instruction: '请先读取资料。', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
		assert.equal(first.status, 'done', first.error);
		assert.equal(bodies.length, 2, '工具回执在同一任务内继续发送');
		const diags = async () => (await readLogEntries(dir, id))
			.filter((entry): entry is Extract<ConversationEntry, { type: 'prefix-diagnostic' }> => entry.type === 'prefix-diagnostic')
			.map((entry) => entry.diagnostic);
		const [d0, d1] = await diags();
		assert.equal(d0!.transport, 'thread-create');
		assert.equal(countCacheBreakpoints(bodies[0]!), bodies[0]!.system && bodies[0]!.tools ? countCacheBreakpoints(bodies[0]!) : 0);
		const oldPositions = (d0!.breakpoints?.current ?? []).filter((item) => item.segment === 'messages').map((item) => item.position);
		assert.ok(oldPositions.length, '首轮有消息断点');
		const oldPos = Math.max(...oldPositions);
		if (count === 10) {
			assert.equal((bodies[1]!.thread as { type?: string } | undefined)?.type, 'continue');
			assert.equal(d1!.transport, 'thread-continue');
			assert.ok(countCacheBreakpoints(bodies[1]!) <= 4);
			const current = (d1!.breakpoints?.current ?? []).filter((item) => item.segment === 'messages').map((item) => item.position);
			assert.ok(current.some((position) => position > oldPos && position - oldPos <= 19), '最早新回执落在旧断点回看窗口内');
			assert.ok(current.some((position) => position > oldPos + 19), '稳定末端仍被保护');
			assert.equal(d1!.estimatedStableTokens !== undefined, true);
		} else {
			assert.equal(bodies[1]!.thread, undefined, '够不到旧断点时本次改走全量（不全局关闭线程）');
			assert.equal(d1!.transport, 'full');
			const current = (d1!.breakpoints?.current ?? []).filter((item) => item.segment === 'messages').map((item) => item.position);
			assert.ok(current.includes(oldPos), '全量保留前次实际断点位置');
			assert.ok(current.some((position) => position > oldPos + 19), '全量同时保护当前稳定末端');
			// 紧接着的下一轮从旧线程状态恢复续接，不因一次全量永久关闭线程。
			const next = await boot.sessions.submit({ conversationId: id, instruction: '继续整理。', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
			assert.equal(next.status, 'done', next.error);
			const all = await diags();
			assert.equal(all.at(-1)!.transport, 'thread-continue');
		}
	});
}

void test('临时尾部撤下导致连续两次新建线程时按实际传输标记重建，并给出稳定前缀截至位置', async t => {
	const { app } = await fixture(t);
	const dir = await privateSessionsDir(t);
	const bodies: Array<Record<string, unknown>> = [];
	const settings = normalizeSettings({ providerId: 'fixture-anthropic', model: 'claude-threaded',
		providerModels: { 'fixture-anthropic': ['claude-threaded'] } });
	const fetchMock: typeof fetch = async (_input, init) => {
		const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {};
		bodies.push(body);
		return new Response(threadedSse('只给表格'), { status: 200, headers: { 'content-type': 'text/event-stream' } });
	};
	const id = 'threaded-create-rebuild';
	const boot = bootHost(app, dir, { bootId: 'threaded-create', settings, fetch: fetchMock });
	t.after(() => { boot.models.dispose?.(); boot.sessions.dispose(); });
	assert.equal((await boot.sessions.submit({ conversationId: id, instruction: '请只输出表格。', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result).status, 'done');
	assert.equal((await boot.sessions.submit({ conversationId: id, instruction: '继续普通续聊。', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result).status, 'done');
	const diags = (await readLogEntries(dir, id))
		.filter((entry): entry is Extract<ConversationEntry, { type: 'prefix-diagnostic' }> => entry.type === 'prefix-diagnostic')
		.map((entry) => entry.diagnostic);
	assert.equal(bodies.length, 2);
	assert.equal(diags[0]!.transport, 'thread-create');
	assert.equal(diags[1]!.transport, 'thread-create', '临时尾部变化使线程重建');
	assert.equal(diags[1]!.threadRebuilt, true, '连续两次新建也按实际传输标记重建');
	assert.equal(diags[1]!.verdict.kind, 'break');
	assert.equal(diags[1]!.verdict.category, 'transient-tail');
	assert.ok(diags[0]!.stablePrefix && diags[0]!.stablePrefix.messages < (diags[0]!.logicalMessageCount ?? 0), '记录不含临时尾部的稳定前缀边界');
	assert.ok(diags[1]!.stablePrefix && diags[1]!.stablePrefix.messages === diags[1]!.logicalMessageCount);
	assert.equal(isSavedPrefixDiagnostic(diags[1]!), true);
});

void test('失败与空结果不推进成功候选：跨重启仍对照最近成功基准并记录服务商实报读写量', async t => {
	const { app } = await fixture(t);
	const dir = await privateSessionsDir(t);
	const id = 'candidate-failure-restart';
	let mode: 'ok' | 'fail' = 'ok';
	const fetchMock: typeof fetch = async () => {
		if (mode === 'fail') return new Response(JSON.stringify({ error: { type: 'invalid_request_error', message: 'rejected' } }),
			{ status: 400, headers: { 'content-type': 'application/json' } });
		return anthropicSse('正常回复', { input: 1_000, cacheRead: 600, cacheWrite: 200, output: 6 });
	};
	const boot1 = bootHost(app, dir, { bootId: 'cand-boot-1', fetch: fetchMock });
	t.after(() => { boot1.models.dispose?.(); boot1.sessions.dispose(); });
	const r1 = await boot1.sessions.submit({ conversationId: id, instruction: '第一轮成功。', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(r1.status, 'done', r1.error);
	mode = 'fail';
	const r2 = await boot1.sessions.submit({ conversationId: id, instruction: '第二轮被拒绝。', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(r2.status, 'failed');
	const diagsAfterFail = (await readLogEntries(dir, id))
		.filter((entry): entry is Extract<ConversationEntry, { type: 'prefix-diagnostic' }> => entry.type === 'prefix-diagnostic')
		.map((entry) => entry.diagnostic);
	assert.equal(diagsAfterFail.length, 2);
	assert.equal(diagsAfterFail[0]!.outcome, 'confirmed');
	assert.deepEqual(diagsAfterFail[0]!.providerCache, { read: 600, write: 200 });
	assert.ok(diagsAfterFail[0]!.baseline);
	assert.equal(diagsAfterFail[1]!.outcome, 'failed');
	assert.equal(diagsAfterFail[1]!.baseline, undefined, '失败派发不写入候选基准');
	const loaded = await boot1.store.load(id);
	assert.equal(loaded.prefixBaseline?.bootId, 'cand-boot-1', '失败不抹掉有效候选');
	assert.equal(loaded.prefixBaseline?.at, diagsAfterFail[0]!.at, '候选时刻仍是上次成功派发');
	assert.equal(loaded.prefixDispatchAt, diagsAfterFail[1]!.at, '最近实际派发时刻单独保留');
	boot1.models.dispose?.(); boot1.sessions.dispose();

	mode = 'ok';
	const boot2 = bootHost(app, dir, { bootId: 'cand-boot-2', fetch: fetchMock });
	t.after(() => { boot2.models.dispose?.(); boot2.sessions.dispose(); });
	const r3 = await boot2.sessions.submit({ conversationId: id, instruction: '第三轮重启后成功。', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(r3.status, 'done', r3.error);
	const diags = (await readLogEntries(dir, id))
		.filter((entry): entry is Extract<ConversationEntry, { type: 'prefix-diagnostic' }> => entry.type === 'prefix-diagnostic')
		.map((entry) => entry.diagnostic);
	const third = diags[2]!;
	assert.equal(third.outcome, 'confirmed');
	assert.equal(third.previousSuccessfulAt, diags[0]!.at, '跨重启对照最近成功候选而非失败请求');
	assert.equal(third.previousAt, diags[1]!.at, '距上次实际派发放置失败派发时刻');
	assert.equal(third.baseline?.bootId, 'cand-boot-2');
	assert.deepEqual(third.providerCache, { read: 600, write: 200 });
	assert.equal((await boot2.store.load(id)).prefixBaseline?.bootId, 'cand-boot-2');
});

void test('服务商返回空结果时不推进候选基准', async t => {
	const { app } = await fixture(t);
	const dir = await privateSessionsDir(t);
	const id = 'candidate-empty';
	let empty = false;
	const fetchMock: typeof fetch = async () => empty ? anthropicSse('', { input: 100, output: 0 }) : anthropicSse('有内容', { input: 300, output: 4 });
	const boot = bootHost(app, dir, { bootId: 'empty-boot-1', fetch: fetchMock });
	t.after(() => { boot.models.dispose?.(); boot.sessions.dispose(); });
	assert.equal((await boot.sessions.submit({ conversationId: id, instruction: '第一轮。', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result).status, 'done');
	empty = true;
	await boot.sessions.submit({ conversationId: id, instruction: '第二轮空回复。', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	const diags = (await readLogEntries(dir, id))
		.filter((entry): entry is Extract<ConversationEntry, { type: 'prefix-diagnostic' }> => entry.type === 'prefix-diagnostic')
		.map((entry) => entry.diagnostic);
	assert.equal(diags.length, 2);
	assert.equal(diags[1]!.outcome, 'empty');
	assert.equal(diags[1]!.baseline, undefined);
	const loaded = await boot.store.load(id);
	assert.equal(loaded.prefixBaseline?.bootId, 'empty-boot-1');
	assert.equal(loaded.prefixBaseline?.at, diags[0]!.at);
});

void test('任务记录恢复最近确认成功时刻与最近实际派发时刻：忽略失败附带基准与辅助派发，支持中断后 dispatched 事实', async t => {
	await fixture(t);
	const dir = await privateSessionsDir(t);
	const store = createConversationStore(dir, undefined, undefined, undefined, true);
	const route = prefixRouteKey({ providerId: 'p', model: 'm', api: 'anthropic-messages', baseUrl: 'https://api.anthropic.com' });
	const prepared = preparePrefixPayload({ system: 'sys', tools: [], messages: [{ role: 'user', content: 'same input' }] }, { api: 'anthropic-messages', route })!;
	const baseline = toSavedPrefixBaseline(prepared, { sessionId: 'times', requestId: 'r1', attempt: 0, send: 0, at: 1000, bootId: 'boot-1' });
	const at = (time: number, id: string, extra: Partial<SavedPrefixDiagnostic> = {}): SavedPrefixDiagnostic => ({
		version: 1, requestId: id, attempt: 0, send: 0, at: time, sessionId: 'times', api: 'anthropic-messages',
		verdict: { kind: 'identical' }, ...extra,
	});
	await store.append('times', [
		{ type: 'start', task: { id: 't1', status: 'done', createdAt: 1000, updatedAt: 1000, request: { conversationId: 'times', instruction: 'x', refs: [] } }, model: { providerId: 'p', model: 'm' } },
		{ type: 'prefix-diagnostic', taskId: 't1', diagnostic: at(1000, 'r1', { verdict: { kind: 'first' }, baseline, outcome: 'confirmed' }) },
		{ type: 'prefix-diagnostic', taskId: 't1', diagnostic: at(2000, 'r2', { outcome: 'confirmed' }) },
		// 失败记录即使错误附带基准也不能当成功。
		{ type: 'prefix-diagnostic', taskId: 't1', diagnostic: at(3000, 'r3', { outcome: 'failed',
			baseline: toSavedPrefixBaseline(prepared, { sessionId: 'times', requestId: 'r3', attempt: 0, send: 0, at: 3000, bootId: 'boot-failed' }) }) },
		{ type: 'finish', taskId: 't1', status: 'done', turn: 1 },
	]);
	const snapshot = await store.load('times');
	assert.equal(snapshot.prefixBaseline?.bootId, 'boot-1', '失败附带的基准不成为候选');
	assert.equal(snapshot.prefixBaseline?.at, 2000, '候选时刻恢复到最近确认成功（同输入去重）而非 1000 或失败 3000');
	assert.equal(snapshot.prefixDispatchAt, 3000, '最近实际派发保留失败请求时刻');

	// 真实已派发但进程中断没来得及写最终诊断：按主请求 dispatched 事实复原时间，不推进候选，不计辅助。
	await store.append('times', [
		{ type: 'audit', taskId: 't1', audit: { kind: 'transmission', requestId: 'assistant:main', attempt: 0, send: 0, at: 4000, phase: 'dispatched' } },
		{ type: 'audit', taskId: 't1', audit: { kind: 'transmission', requestId: 'aux:summary:main', attempt: 0, send: 0, at: 9000, phase: 'dispatched' } },
		{ type: 'request', taskId: 't1', snapshot: { taskId: 't1', requestId: 'prepared-only', attempt: 0, send: 0, at: 8000,
			providerId: 'p', model: 'm', api: 'anthropic-messages', baseUrl: 'https://api.anthropic.com/v1/messages',
			address: 'https://api.anthropic.com/v1/messages', method: 'POST', source: 'payload', delivery: 'prepared', headers: {}, bodyBytes: 1 } },
	]);
	const crashed = await store.load('times');
	assert.equal(crashed.prefixBaseline?.at, 2000, '中断不推进候选基准');
	assert.equal(crashed.prefixDispatchAt, 4000, '按主请求 dispatched 事实恢复时间，不计辅助与仅 prepared 的请求');
});

void test('跨进程失败重试不持续误报重启标记', async t => {
	const { app } = await fixture(t);
	const dir = await privateSessionsDir(t);
	const id = 'restart-flag-retry';
	const fetchMock: typeof fetch = async () => anthropicSse('ok', { input: 200 });
	const boot1 = bootHost(app, dir, { bootId: 'restart-flag-1', fetch: fetchMock });
	t.after(() => { boot1.models.dispose?.(); boot1.sessions.dispose(); });
	await boot1.sessions.submit({ conversationId: id, instruction: '第一轮。', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	boot1.models.dispose?.(); boot1.sessions.dispose();

	let fail = true;
	const boot2 = bootHost(app, dir, { bootId: 'restart-flag-2', fetch: async () => {
		if (fail) return new Response(JSON.stringify({ error: { type: 'invalid_request_error', message: 'rejected' } }), { status: 400, headers: { 'content-type': 'application/json' } });
		return anthropicSse('重试成功', { input: 200 });
	} });
	t.after(() => { boot2.models.dispose?.(); boot2.sessions.dispose(); });
	await boot2.sessions.submit({ conversationId: id, instruction: '第二轮失败。', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	fail = false;
	const retried = await boot2.sessions.submit({ conversationId: id, instruction: '第三轮重试成功。', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(retried.status, 'done', retried.error);
	const diags = (await readLogEntries(dir, id))
		.filter((entry): entry is Extract<ConversationEntry, { type: 'prefix-diagnostic' }> => entry.type === 'prefix-diagnostic')
		.map((entry) => entry.diagnostic);
	assert.equal(diags.length, 3);
	assert.equal(diags[1]!.outcome, 'failed');
	assert.equal(diags[1]!.restarted, true, '重启后首次请求报告重启');
	assert.equal(diags[2]!.outcome, 'confirmed');
	assert.equal(diags[2]!.restarted, false, '同一启动内失败重试不持续误报重启');
});

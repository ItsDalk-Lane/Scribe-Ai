import '../../../ui/tests/domWindow';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createProvider, type Api, type Model, type Provider } from '@earendil-works/pi-ai';
import * as anthropicMessages from '@earendil-works/pi-ai/api/anthropic-messages';
import * as openaiCompletions from '@earendil-works/pi-ai/api/openai-completions';
import type { App } from 'obsidian';
import type {
	CredentialStore, ModelRequest, ModelResponse, ModelStream, RuntimeLayer, ScribeSettings, ToolDefinition, ToolRegistry, Transport,
} from '../../../types';
import { recordAuxiliaryStream } from '../../../communication/auxiliaryStreamAudit';
import { meteredService } from '../../meteredService';
import { targetVersionOf } from '../scope';
import { createModelService } from '../../../communication/providers';
import { createContextBuilder } from '../../context/contextBuilder';
import { createSessionController } from '../../sessionController';
import { normalizeSettings } from '../../settings/defaults';
import { createConversationStore } from '../../storage/conversationStore';
import { createToolRegistry } from '../../../tools';
import { createToolExecutor } from '../../../tools/executor';
import { createMemoryTools } from '../../../tools/memoryTools';
import { readTools } from '../../../tools/readTools';
import { writeTools } from '../../../tools/writeTools';
import { searchTools } from '../../../tools/searchTools';
import { deferredTools } from '../../../tools/deferredTools';
import { conversationTools } from '../../../tools/conversationTools';
import { browserTools } from '../../../tools/external/browserTools';
import { chatTaskTools } from '../../../tools/chatTaskTools';
import { planTools } from '../../../tools/planTools';
import { emptyModelResponse, fakeStream, fixture } from '../../../runtime/tests/agentFixture';
import { pairedOpenAiCompletionsSse } from '../../../runtime/tests/pairedRestartFixture';
import { createAgentLoop } from '../../../runtime/agentLoop';
import { bindAgent } from '../../../runtime/createAgent';
import { createModelCoordinator } from '../../../runtime/modelCoordinator';
import { createRunState } from '../../../runtime/runState';
import { createToolCoordinator } from '../../../runtime/toolCoordinator';
import { createMemoryV2Service, type MemoryV2Service } from '../service';
import type { MemoryV2Context } from '../types';
import type { MemoryV2WritePreview, MemoryV2WriteResult } from '../toolTypes';

const CREDENTIALS: CredentialStore = {
	read: async () => ({ type: 'api_key', key: 'fixture-key' }),
	readSecret: async () => ({ type: 'api_key', key: 'fixture-key' }),
	list: async () => [], modify: async () => undefined, delete: async () => {},
};

const MAIN_RECIPIENT = {
	providerId: 'fixture-anthropic', model: 'claude-fixture', protocol: 'anthropic-messages',
	baseUrl: 'https://anthropic.fixture.invalid/v1', fingerprint: 'fp-anth',
};

function anthropicTextSse(text: string, usage: { input?: number; output?: number } = {}): Response {
	const events = [
		{ type: 'message_start', message: { id: 'msg_fixture', type: 'message', role: 'assistant', model: 'claude-fixture', content: [],
			stop_reason: null, stop_sequence: null, usage: { input_tokens: usage.input ?? 300_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 } } },
		{ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
		{ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
		{ type: 'content_block_stop', index: 0 },
		{ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: usage.output ?? 8 } },
		{ type: 'message_stop' },
	];
	return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), {
		status: 200, headers: { 'content-type': 'text/event-stream' },
	});
}

function anthropicToolSse(calls: { id: string; name: string; input: Record<string, unknown> }[], signed = false): Response {
	const events: (Record<string, unknown> & { type: string })[] = [
		{ type: 'message_start', message: { id: 'msg_fixture_tool', type: 'message', role: 'assistant', model: 'claude-fixture', content: [],
			stop_reason: null, stop_sequence: null, usage: { input_tokens: 300_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 } } },
	];
	if (signed) events.push(
		{ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
		{ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '本地模拟的思考块' } },
		{ type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'fixture-only-signature' } },
		{ type: 'content_block_stop', index: 0 },
	);
	calls.forEach((call, offset) => {
		const index = offset + Number(signed);
		events.push(
			{ type: 'content_block_start', index, content_block: { type: 'tool_use', id: call.id, name: call.name, input: {} } },
			{ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(call.input) } },
			{ type: 'content_block_stop', index },
		);
	});
	events.push(
		{ type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 12 } },
		{ type: 'message_stop' },
	);
	return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), {
		status: 200, headers: { 'content-type': 'text/event-stream' },
	});
}

function makeAnthropicProvider(options: { shortTtl?: number } = {}): Provider {
	const model: Model<Api> = {
		id: 'claude-fixture', name: 'claude-fixture', provider: 'fixture-anthropic', api: 'anthropic-messages',
		baseUrl: 'https://anthropic.fixture.invalid/v1', reasoning: false, input: ['text'],
		cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
		contextWindow: 200_000, maxTokens: 4096,
		...(options.shortTtl ? { promptCache: { short: options.shortTtl, long: 3600 } } : {}),
	};
	return createProvider({
		id: 'fixture-anthropic', name: 'fixture-anthropic', baseUrl: 'https://anthropic.fixture.invalid/v1',
		auth: { apiKey: { name: 'Key', resolve: async () => ({ auth: { apiKey: 'sk-fixture-key' } }) } },
		models: [model], api: { 'anthropic-messages': anthropicMessages },
	});
}

function makeOpenAiProvider(): Provider {
	const model: Model<Api> = {
		id: 'gpt-fixture', name: 'gpt-fixture', provider: 'fixture-openai', api: 'openai-completions',
		baseUrl: 'https://openai.fixture.invalid/v1', reasoning: false, input: ['text'],
		cost: { input: 2, output: 8, cacheRead: 0.2, cacheWrite: 0 },
		contextWindow: 128_000, maxTokens: 4096,
	};
	return createProvider({
		id: 'fixture-openai', name: 'fixture-openai', baseUrl: 'https://openai.fixture.invalid/v1',
		auth: { apiKey: { name: 'Key', resolve: async () => ({ auth: { apiKey: 'sk-fixture-key' } }) } },
		models: [model], api: { 'openai-completions': openaiCompletions },
	});
}

function wireBlocks(body: Record<string, unknown>): { toolUse: { id: string; name: string; input: unknown }[]; toolResult: { tool_use_id: string; content: string }[] } {
	const messages = (body.messages as { role: string; content: unknown }[] | undefined) ?? [];
	const toolUse: { id: string; name: string; input: unknown }[] = [];
	const toolResult: { tool_use_id: string; content: string }[] = [];
	for (const message of messages) {
		if (!Array.isArray(message.content)) continue;
		for (const block of message.content as Record<string, unknown>[]) {
			if (block.type === 'tool_use') {
				assert.ok(typeof block.id === 'string' && typeof block.name === 'string');
				toolUse.push({ id: block.id, name: block.name, input: block.input });
			}
			if (block.type === 'tool_result') {
				const content = typeof block.content === 'string'
					? block.content
					: Array.isArray(block.content)
						? (block.content as { text?: string }[]).map(part => part.text ?? '').join('')
						: JSON.stringify(block.content);
				assert.ok(typeof block.tool_use_id === 'string');
				toolResult.push({ tool_use_id: block.tool_use_id, content });
			}
		}
	}
	return { toolUse, toolResult };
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

function openAnthropicSession(t: TestContext, app: App, cwd: string, memory: MemoryV2Service, store: ReturnType<typeof createConversationStore>,
	handler: (body: Record<string, unknown>, callIndex: number) => Response | Promise<Response>,
	options: {
		modules?: Parameters<typeof createToolRegistry>[0];
		registry?: ToolRegistry;
		incremental?: boolean;
		warming?: boolean;
		shortTtl?: number;
		now?: () => number;
		bootId?: string;
		isBrowserEnabled?: () => boolean;
		settings?: (s: ScribeSettings) => void;
	} = {}) {
	const bodies: Record<string, unknown>[] = [];
	const transport: Transport = {
		fetch: async (_input, init) => {
			const raw = typeof init?.body === 'string' ? init.body : '';
			const parsed = raw ? JSON.parse(raw) as Record<string, unknown> : {};
			bodies.push(parsed);
			return await handler(parsed, bodies.length - 1);
		},
		configure() {}, logs: () => [],
	};
	const settings = normalizeSettings({
		providerId: 'fixture-anthropic', model: 'claude-fixture',
		providerModels: { 'fixture-anthropic': ['claude-fixture'] },
	});
	settings.memoryV2 = { runtime: 'v2' };
	settings.memory = { enabled: false };
	// 自定义接收方默认关闭原生增量。此用例走内置协议配置，传输仍完全由上方本地适配器接管。
	if (options.incremental) {
		settings.providerId = 'anthropic';
		settings.model = 'claude-opus-4-8';
		settings.providerModels = { anthropic: ['claude-opus-4-8'] };
	}
	if (options.warming) settings.promptCache = { retention: 'short', warming: true };
	options.settings?.(settings);
	const models = createModelService(CREDENTIALS, transport, {
		additionalProviders: [makeAnthropicProvider({ shortTtl: options.shortTtl })],
		promptCache: () => settings.promptCache,
		...(options.warming && { routeAuthDigest: () => 'auth-fix4', isModelRouteUsable: () => true }),
		runtimeInstanceId: options.bootId ?? 'fix4-anth',
		...(options.now ? { now: options.now } : {}),
	});
	const registry = options.registry ?? createToolRegistry(options.modules ?? [readTools, createMemoryTools(() => 'v2')]);
	const coordinator = createModelCoordinator(models, createContextBuilder(registry, app, options.isBrowserEnabled));
	const tools = createToolCoordinator(app, createToolExecutor(registry));
	const runtime: RuntimeLayer = { newState: createRunState, tools, models: coordinator, createAgent: bindAgent(createAgentLoop(coordinator, tools)) };
	const sessions = createSessionController(app, settings, runtime, store, undefined, models, undefined, undefined,
		undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, memory);
	t.after(() => { sessions.dispose(); models.dispose?.(); });
	return { bodies, models, sessions, settings, registry };
}

void test('S4-FIX4-1a：关闭两个自动块后，真实 Anthropic Messages 适配器单次合法查询与合法写入必须正常交付调用编号与原生 JSON 回执', async t => {
	const f = await fixture(t);
	const cwd = await realpath(f.cwd);
	await writeFile(join(cwd, 'note.md'), '# 笔记\n内容\n');
	const store = createConversationStore(join(cwd, 'transcripts-fix4-1a'));
	const memory = createMemoryV2Service({ vaultRoot: cwd, ownerContext: '', deviceBinding: '', conversations: store });
	t.after(() => memory.dispose().catch(() => undefined));
	await memory.updateLibrarySettings({ actor: '' }, { masterEnabled: true, residentEnabled: false, recallEnabled: false });
	const uniqueSearch = '虚构Anthropic单次查询唯一文本-FIX4-1A-Q9';
	const admin: MemoryV2Context = { actor: '', entry: 'agent', workspace: { mode: 'vault', path: cwd }, conversationId: 'setup', taskId: 'setup', targetVersion: 'tv', recipient: MAIN_RECIPIENT };
	await memory.createRecord(admin, { summary: `周报规则：${uniqueSearch}`, scopeType: 'workspace' });

	// 1) 单次合法查询。
	const queryHost = openAnthropicSession(t, f.app, cwd, memory, store, (_body, index) => {
		if (index === 0) return anthropicToolSse([{ id: 'toolu_fix4_search', name: 'SearchMemory', input: { query: '周报规则' } }]);
		return anthropicTextSse('查询完成。');
	});
	const queryConv = await queryHost.sessions.createConversation();
	const queryRes = await queryHost.sessions.submit({ conversationId: queryConv, instruction: '查询周报规则', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(queryRes.status, 'done', queryRes.error);
	assert.equal(queryHost.bodies.length, 2);
	const querySecond = wireBlocks(queryHost.bodies[1]!);
	assert.ok(querySecond.toolUse.some(block => block.id === 'toolu_fix4_search' && block.name === 'SearchMemory'),
		`第二次 Anthropic 协议请求必须保留调用编号：${JSON.stringify(queryHost.bodies[1])}`);
	const searchReceipt = querySecond.toolResult.find(block => block.tool_use_id === 'toolu_fix4_search');
	assert.ok(searchReceipt, `第二次 Anthropic 协议请求必须保留配对工具回执：${JSON.stringify(queryHost.bodies[1])}`);
	const parsedSearch = JSON.parse(searchReceipt.content) as { status: string; items: { text: string }[] };
	assert.equal(parsedSearch.status, 'ok', searchReceipt.content);
	assert.ok(parsedSearch.items.some(item => item.text.includes(uniqueSearch)), searchReceipt.content);
	assert.equal(JSON.stringify(queryHost.bodies[1]).includes('This historical item must be re-queried'), false);
	const querySnap = await store.load(queryConv);
	assert.equal(JSON.stringify(querySnap).includes(uniqueSearch), false, '会话记录不得保存记忆正文');
	assert.ok(querySnap.runs[0]!.deliveries?.some(d => d.kind === 'memory-v2-receipts' && JSON.stringify(d).includes('toolu_fix4_search')));

	// 2) 单次合法写入。
	const writeInstruction = '记住：Anthropic 写入回执必须成对交付。';
	const writeHost = openAnthropicSession(t, f.app, cwd, memory, store, (_body, index) => {
		if (index === 0) {
			return anthropicToolSse([{
				id: 'toolu_fix4_write', name: 'WriteMemory',
				input: { action: 'remember', quote: writeInstruction, text: 'Anthropic 写入回执必须成对交付。', scope: 'workspace' },
			}]);
		}
		return anthropicTextSse('已记录。');
	});
	const writeConv = await writeHost.sessions.createConversation();
	const writeRes = await writeHost.sessions.submit({ conversationId: writeConv, instruction: writeInstruction, refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(writeRes.status, 'done', writeRes.error);
	assert.equal(writeHost.bodies.length, 2);
	const writeSecond = wireBlocks(writeHost.bodies[1]!);
	assert.ok(writeSecond.toolUse.some(block => block.id === 'toolu_fix4_write' && block.name === 'WriteMemory'),
		`写入第二次 Anthropic 请求必须保留调用编号：${JSON.stringify(writeHost.bodies[1])}`);
	const writeReceipt = writeSecond.toolResult.find(block => block.tool_use_id === 'toolu_fix4_write');
	assert.ok(writeReceipt, `写入第二次 Anthropic 请求必须保留配对回执：${JSON.stringify(writeHost.bodies[1])}`);
	const parsedWrite = JSON.parse(writeReceipt.content) as { status: string; id: string | null; v: number | null; undo: string | null };
	assert.equal(parsedWrite.status, 'applied', writeReceipt.content);
	assert.ok(parsedWrite.id && parsedWrite.v === 1 && parsedWrite.undo);
	const writeSnap = await store.load(writeConv);
	assert.ok(writeSnap.runs[0]!.deliveries?.some(d => d.kind === 'memory-v2-receipts' && JSON.stringify(d).includes('toolu_fix4_write')));

	// 3) 当前任务无签名混合批次（SearchMemory + Read）：两条调用与原生回执均须成对保留。
	const mixHost = openAnthropicSession(t, f.app, cwd, memory, store, (_body, index) => {
		if (index === 0) {
			return anthropicToolSse([
				{ id: 'toolu_fix4_mix_mem', name: 'SearchMemory', input: { query: '周报规则' } },
				{ id: 'toolu_fix4_mix_read', name: 'Read', input: { file_path: 'note.md' } },
			]);
		}
		return anthropicTextSse('混合批次完成。');
	});
	const mixConv = await mixHost.sessions.createConversation();
	const mixRes = await mixHost.sessions.submit({ conversationId: mixConv, instruction: '同时查记忆并读 note.md', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(mixRes.status, 'done', mixRes.error);
	assert.equal(mixHost.bodies.length, 2);
	assert.ok((await store.load(mixConv)).runs[0]!.deliveries?.some(d => d.kind === 'memory-v2-receipts' && JSON.stringify(d).includes('toolu_fix4_mix_mem')));
	const mixSecond = wireBlocks(mixHost.bodies[1]!);
	assert.ok(mixSecond.toolUse.some(block => block.id === 'toolu_fix4_mix_mem' && block.name === 'SearchMemory'));
	assert.ok(mixSecond.toolUse.some(block => block.id === 'toolu_fix4_mix_read' && block.name === 'Read'));
	const mixMemReceipt = mixSecond.toolResult.find(block => block.tool_use_id === 'toolu_fix4_mix_mem');
	const mixReadReceipt = mixSecond.toolResult.find(block => block.tool_use_id === 'toolu_fix4_mix_read');
	assert.ok(mixMemReceipt && mixReadReceipt, `当前任务混合批次必须保留两条配对回执：${JSON.stringify(mixHost.bodies[1])}`);
	assert.equal((JSON.parse(mixMemReceipt.content) as { status: string }).status, 'ok');
	assert.ok(mixReadReceipt.content.includes('笔记'));
});

void test('S4-FIX4-1b：真实 Anthropic Messages 协议下重试、同任务暂停重启恢复与保温均保留合法回执，历史混合签名批次整批省略', async t => {
	const f = await fixture(t);
	const cwd = await realpath(f.cwd);
	await writeFile(join(cwd, 'note.md'), '# 笔记\n内容\n');
	const store = createConversationStore(join(cwd, 'transcripts-fix4-1b'));
	const memory = createMemoryV2Service({ vaultRoot: cwd, ownerContext: '', deviceBinding: '', conversations: store });
	t.after(() => memory.dispose().catch(() => undefined));
	await memory.updateLibrarySettings({ actor: '' }, { masterEnabled: true, residentEnabled: false, recallEnabled: false });
	const unique = '虚构Anthropic重试恢复唯一文本-FIX4-1B-R7';
	const admin: MemoryV2Context = { actor: '', entry: 'agent', workspace: { mode: 'vault', path: cwd }, conversationId: 'setup', taskId: 'setup', targetVersion: 'tv', recipient: MAIN_RECIPIENT };
	await memory.createRecord(admin, { summary: `周报重试规则：${unique}`, scopeType: 'workspace' });

	// 1) 重试：第二次请求首次返回 500，SDK 重试后仍交付同一合法工具调用与原生 JSON 回执。
	let retryTriggered = false;
	const retryHost = openAnthropicSession(t, f.app, cwd, memory, store, (_body, index) => {
		if (index === 0) return anthropicToolSse([{ id: 'toolu_retry_1', name: 'SearchMemory', input: { query: '周报重试规则' } }]);
		if (!retryTriggered) {
			retryTriggered = true;
			return new Response(JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'temporary overload' } }), {
				status: 500, headers: { 'content-type': 'application/json' },
			});
		}
		return anthropicTextSse('重试完成。');
	});
	const retryConv = await retryHost.sessions.createConversation();
	const retryRes = await retryHost.sessions.submit({ conversationId: retryConv, instruction: '查询周报重试规则', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(retryRes.status, 'done', retryRes.error);
	assert.equal(retryHost.bodies.length, 3, '应有首次尝试与重试传输');
	for (const attemptBody of retryHost.bodies.slice(1)) {
		const blocks = wireBlocks(attemptBody);
		const found = blocks.toolResult.find(b => b.tool_use_id === 'toolu_retry_1');
		assert.ok(found, '每次重试传输均应携带合法工具回执');
		assert.equal((JSON.parse(found.content) as { status: string }).status, 'ok');
	}

	const retryDeliveries = (await store.load(retryConv)).runs[0]!.deliveries?.filter(d => d.kind === 'memory-v2-receipts');
	assert.equal(retryDeliveries?.length, 1, '同一回执的网络重试不重复登记业务交付');
	assert.ok(JSON.stringify(retryDeliveries).includes('toolu_retry_1'));
	assert.ok(!JSON.stringify(retryDeliveries).includes(unique));

	// 2) 同任务暂停 + 重启 + 恢复：恢复后在 Anthropic Messages 协议下仍按原引用还原原生 JSON 回执。
	const resumeStore = createConversationStore(join(cwd, 'transcripts-fix4-1b-resume'));
	const resumeMem = createMemoryV2Service({ vaultRoot: cwd, ownerContext: '', deviceBinding: '', conversations: resumeStore });
	t.after(() => resumeMem.dispose().catch(() => undefined));
	await resumeMem.updateLibrarySettings({ actor: '' }, { masterEnabled: true, residentEnabled: false, recallEnabled: false });
	await resumeMem.createRecord(admin, { summary: `周报恢复规则：${unique}`, scopeType: 'workspace' });
	let pauseTaskId = '';
	const beforePause = openAnthropicSession(t, f.app, cwd, resumeMem, resumeStore, (_body, index) => {
		if (index === 0) return anthropicToolSse([{ id: 'toolu_resume_1', name: 'SearchMemory', input: { query: '周报恢复规则' } }]);
		beforePause.sessions.pause(pauseTaskId);
		return anthropicTextSse('暂停前。');
	});
	const resumeConv = await beforePause.sessions.createConversation();
	const submitted = beforePause.sessions.submit({ conversationId: resumeConv, instruction: '查询周报恢复规则', refs: [] }, {}, undefined, { executionMode: 'full-access' });
	pauseTaskId = submitted.taskId;
	const paused = await submitted.result;
	assert.equal(paused.status, 'interrupted', paused.error);
	beforePause.sessions.dispose();

	const reopenedStore = createConversationStore(join(cwd, 'transcripts-fix4-1b-resume'));
	const reopenedMem = createMemoryV2Service({ vaultRoot: cwd, ownerContext: '', deviceBinding: '', conversations: reopenedStore });
	t.after(() => reopenedMem.dispose().catch(() => undefined));
	await reopenedMem.updateLibrarySettings({ actor: '' }, { masterEnabled: true, residentEnabled: false, recallEnabled: false });
	const afterResume = openAnthropicSession(t, f.app, cwd, reopenedMem, reopenedStore, () => anthropicTextSse('恢复完成。'), { bootId: 'fix4-anth-reopen' });
	const resumed = await afterResume.sessions.resume(resumeConv, pauseTaskId, {}, { executionMode: 'full-access' }).result;
	assert.equal(resumed.status, 'done', resumed.error);
	assert.equal(afterResume.bodies.length, 1);
	const resumedBlocks = wireBlocks(afterResume.bodies[0]!);
	const resumedReceipt = resumedBlocks.toolResult.find(b => b.tool_use_id === 'toolu_resume_1');
	assert.ok(resumedReceipt, `重启恢复后的 Anthropic 请求必须携带配对回执：${JSON.stringify(afterResume.bodies[0])}`);
	assert.ok(resumedBlocks.toolUse.some(block => block.id === 'toolu_resume_1'));
	const resumeDeliveries = (await reopenedStore.load(resumeConv)).runs[0]!.deliveries?.filter(d => d.kind === 'memory-v2-receipts');
	assert.equal(resumeDeliveries?.length, 1);
	assert.ok(JSON.stringify(resumeDeliveries).includes('toolu_resume_1'));
	const parsedResumed = JSON.parse(resumedReceipt.content) as { status: string; items: { text: string }[] };
	assert.equal(parsedResumed.status, 'ok');
	assert.ok(parsedResumed.items.some(item => item.text.includes(unique)));
	assert.equal(JSON.stringify(afterResume.bodies[0]).includes('<!--scribe-memory-v2:'), false);

	// 3) 历史混合签名批次整批省略，普通正文与普通工具结果保留。
	const mixedStore = createConversationStore(join(cwd, 'transcripts-fix4-1b-mixed'));
	const uniqueSecretQuery = '虚构签名混合查询-FIX4-MIX-1Q';
	const ordinaryText = '普通助手正文保留-FIX4-MIX-2W';
	const ordinaryRead = '普通读取结果保留-FIX4-MIX-3E';
	await mixedStore.append('conv-fix4-mixed', [
		{ type: 'start', task: { id: 'mixed-hist', status: 'pending', createdAt: 1, updatedAt: 1, request: { conversationId: 'conv-fix4-mixed', instruction: '旧混合任务', refs: [], workspace: { mode: 'vault', path: cwd } } }, model: { providerId: 'fixture-anthropic', model: 'claude-fixture' } },
		{ type: 'messages', taskId: 'mixed-hist', messages: [
			{ role: 'user', content: '旧混合任务' },
			{
				role: 'assistant', content: ordinaryText,
				toolCalls: [
					{ id: 'hist-signed-mem', name: 'SearchMemory', input: { mode: 'fast', query: uniqueSecretQuery } },
					{ id: 'hist-signed-read', name: 'Read', input: { file_path: 'note.md' } },
					{ id: 'hist-signed-browser', name: 'call_tool', input: { name: 'BrowserRead', arguments: {} } },
				],
				rawAssistant: {
					version: 1, protocol: 'anthropic-messages', provider: 'fixture-anthropic', model: 'claude-fixture', timestamp: 1, stopReason: 'tool-calls',
					usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
					content: [
						{ type: 'thinking', thinking: '推理', thinkingSignature: 'sig-hist-think' },
						{ type: 'toolCall', id: 'hist-signed-mem', name: 'SearchMemory', input: { mode: 'fast', query: uniqueSecretQuery }, thoughtSignature: 'sig-hist-mem' },
						{ type: 'toolCall', id: 'hist-signed-read', name: 'Read', input: { file_path: 'note.md' }, thoughtSignature: 'sig-hist-read' },
						{ type: 'toolCall', id: 'hist-signed-browser', name: 'call_tool', input: { name: 'BrowserRead', arguments: {} }, thoughtSignature: 'sig-hist-browser' },
					],
				},
			},
			{ role: 'tool', toolCallId: 'hist-signed-mem', toolName: 'SearchMemory', content: '{"status":"stale","items":[],"analysis":null,"excerpt":null,"job":null,"gaps":[],"truncated":false,"detail":null}', isError: false },
			{ role: 'tool', toolCallId: 'hist-signed-read', toolName: 'Read', content: ordinaryRead, isError: false },
			{ role: 'tool', toolCallId: 'hist-signed-browser', toolName: 'call_tool', content: '普通间接读取结果-FIX4-1B', isError: false },
			{ role: 'assistant', content: '完成。' },
		] },
		{ type: 'finish', taskId: 'mixed-hist', status: 'done', turn: 1, finishedAt: 2 },
	]);
	const mixedMem = createMemoryV2Service({ vaultRoot: cwd, ownerContext: '', deviceBinding: '', conversations: mixedStore });
	t.after(() => mixedMem.dispose().catch(() => undefined));
	await mixedMem.updateLibrarySettings({ actor: '' }, { masterEnabled: true, residentEnabled: false, recallEnabled: false });
	const mixedHost = openAnthropicSession(t, f.app, cwd, mixedMem, mixedStore, () => anthropicTextSse('继续。'));
	const mixedRes = await mixedHost.sessions.submit({ conversationId: 'conv-fix4-mixed', instruction: '继续核对', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(mixedRes.status, 'done', mixedRes.error);
	const mixedWire = JSON.stringify(mixedHost.bodies[0]);
	assert.equal(mixedWire.includes(uniqueSecretQuery), false);
	assert.equal(mixedWire.includes('hist-signed-mem'), false);
	assert.equal(mixedWire.includes('hist-signed-read'), false);
	assert.equal(mixedWire.includes(ordinaryText), true);
	assert.equal(mixedWire.includes(ordinaryRead), true);
	assert.ok(!mixedWire.includes('hist-signed-browser'));
	assert.ok(mixedWire.includes('普通间接读取结果-FIX4-1B'), '历史签名混合批次必须保留已核实的普通间接工具结果');

	// 4) 保温：关闭两个自动块后，真实 Anthropic Messages 合法查询轮次结束后保温不得触发额外业务交付。
	const warmStore = createConversationStore(join(cwd, 'transcripts-fix4-1b-warm'));
	const warmMem = createMemoryV2Service({ vaultRoot: cwd, ownerContext: '', deviceBinding: '', conversations: warmStore });
	t.after(() => warmMem.dispose().catch(() => undefined));
	await warmMem.updateLibrarySettings({ actor: '' }, { masterEnabled: true, residentEnabled: false, recallEnabled: false });
	await warmMem.createRecord(admin, { summary: `周报保温规则：${unique}`, scopeType: 'workspace' });
	const warmHost = openAnthropicSession(t, f.app, cwd, warmMem, warmStore, (_body, index) => {
		if (index === 0) return anthropicToolSse([{ id: 'toolu_warm_1', name: 'SearchMemory', input: { query: '周报保温规则' } }]);
		return anthropicTextSse('保温轮完成。');
	}, { warming: true, shortTtl: 11, bootId: 'fix4-anth-warm' });
	const warmConv = await warmHost.sessions.createConversation();
	const warmRes = await warmHost.sessions.submit({ conversationId: warmConv, instruction: '查询周报保温规则', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(warmRes.status, 'done', warmRes.error);
	assert.equal(warmHost.bodies.length, 2);
	const warmSecond = wireBlocks(warmHost.bodies[1]!);
	assert.ok(warmSecond.toolResult.some(b => b.tool_use_id === 'toolu_warm_1' && (JSON.parse(b.content) as { status: string }).status === 'ok'));
	const beforeWarmDeliveries = (await warmStore.load(warmConv)).runs[0]!.deliveries?.filter(d => d.kind === 'memory-v2-receipts').length ?? 0;
	assert.equal(beforeWarmDeliveries, 1);
	for (let i = 0; i < 100 && warmHost.bodies.length === 2; i++) await delay(30);
	assert.equal(warmHost.bodies.length, 3, JSON.stringify(warmHost.models.cacheWarmingStatus?.()));
	const warmAttempt = warmHost.bodies[2]!;
	assert.equal(warmAttempt.max_tokens, 1);
	const warmBlocks = wireBlocks(warmAttempt);
	assert.ok(warmBlocks.toolUse.some(b => b.id === 'toolu_warm_1'));
	assert.ok(warmBlocks.toolResult.some(b => b.tool_use_id === 'toolu_warm_1' && b.content.includes(unique)));
	// 撤权关闭总开关后，任何挂起保温不得继续发出新的记忆回执请求或新增业务交付。
	await warmMem.updateLibrarySettings({ actor: '' }, { masterEnabled: false });
	assert.equal(typeof warmHost.models.cancelCacheWarming, 'function');
	warmHost.models.cancelCacheWarming!('permission-invalid', warmConv);
	await delay(30);
	const afterWarmDeliveries = (await warmStore.load(warmConv)).runs[0]!.deliveries?.filter(d => d.kind === 'memory-v2-receipts').length ?? 0;
	assert.equal(afterWarmDeliveries, beforeWarmDeliveries, '保温不得追加业务交付记录');
});

void test('S4-FIX4-3b：真实会话取得常驻写入预览后取消任务，确认原预览回调不得生效；正常完成后仍有效的预览照常生效', async t => {
	const f = await fixture(t);
	const cwd = await realpath(f.cwd);
	await writeFile(join(cwd, 'note.md'), '# 笔记\n内容\n');
	const store = createConversationStore(join(cwd, 'transcripts-fix4-3b'));
	const memory = createMemoryV2Service({ vaultRoot: cwd, ownerContext: '', deviceBinding: '', conversations: store });
	t.after(() => memory.dispose().catch(() => undefined));
	await memory.updateLibrarySettings({ actor: '' }, { masterEnabled: true, residentEnabled: false, recallEnabled: false });
	const admin: MemoryV2Context = { actor: '', entry: 'agent', workspace: { mode: 'vault', path: cwd }, conversationId: 'check', taskId: 'check', targetVersion: 'tv' };

	// 1) 取消原任务后，已打开预览回调与重开恢复均不得落库。
	const captured: { preview: MemoryV2WritePreview; confirm(): Promise<MemoryV2WriteResult>; cancel(): Promise<MemoryV2WriteResult> }[] = [];
	const instruction = '记住并设为常驻：真实会话取消任务后不得写入条目。';
	let releaseSecondTurn!: () => void;
	let reachedSecondTurn!: () => void;
	const secondTurnReached = new Promise<void>(resolve => { reachedSecondTurn = resolve; });
	const registry = createToolRegistry([readTools, createMemoryTools(() => 'v2')]);
	let step = 0;
	const stream = (request: ModelRequest): ModelStream => {
		const response = Promise.resolve().then(async () => {
			await request.beforeSend?.('https://model.test/v1/chat');
			await request.onTransmission?.('https://model.test/v1/chat');
			await request.onDispatch?.('https://model.test/v1/chat', 0);
			if (step++ === 0) {
				return emptyModelResponse('', [{
					id: 'pin-cancel-call', name: 'WriteMemory',
					input: { action: 'remember', quote: instruction, text: '真实会话取消任务后不得写入条目。', pin: true },
				}]);
			}
			reachedSecondTurn();
			await new Promise<void>((resolve, reject) => {
				releaseSecondTurn = resolve;
				request.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
			});
			return emptyModelResponse('不应到达。');
		});
		return { async *[Symbol.asyncIterator]() { yield* fakeStream(await response, request.signal); }, result: () => response, cancel() {} };
	};
	const settings = normalizeSettings(null);
	settings.providerId = 'test-provider'; settings.model = 'test-model';
	settings.memoryV2 = { runtime: 'v2' }; settings.memory = { enabled: false };
	const coordinator = createModelCoordinator({ stream, tracksDispatch: true as const, contextLimits: () => ({ contextWindow: 128_000, maxTokens: 8_192 }) }, createContextBuilder(registry, f.app));
	const tools = createToolCoordinator(f.app, createToolExecutor(registry));
	const runtime: RuntimeLayer = { newState: createRunState, tools, models: coordinator, createAgent: bindAgent(createAgentLoop(coordinator, tools)) };
	const models = { ...coordinator, modelConnection: (providerId: string, model: string) => ({ api: 'openai-completions', baseUrl: 'https://model.test/v1', providerId, model, source: 'configured' as const }) } as never;
	const sessions = createSessionController(f.app, settings, runtime, store, undefined, models, undefined, undefined,
		undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, memory);
	t.after(() => { releaseSecondTurn?.(); sessions.dispose(); });

	const convId = await sessions.createConversation();
	const run = sessions.submit({ conversationId: convId, instruction, refs: [] }, {
		memoryWritePreview: (preview, actions) => { if (actions) captured.push({ preview, ...actions }); },
	}, undefined, { executionMode: 'full-access' });
	await secondTurnReached;
	assert.equal(captured.length, 1, '取消前应已打开常驻写入预览');
	await sessions.cancel(run.taskId);
	const cancelledState = await run.result;
	assert.equal(cancelledState.status, 'cancelled', JSON.stringify(cancelledState));

	const lateConfirm = await captured[0]!.confirm();
	assert.equal(lateConfirm.status, 'cancelled', `任务取消后调用原预览确认回调不得返回 applied：${JSON.stringify(lateConfirm)}`);
	assert.equal((await memory.listRecords(admin, {})).length, 0, '数据库不得新增记录');

	const reopenedMem = createMemoryV2Service({ vaultRoot: cwd, ownerContext: '', deviceBinding: '', conversations: store });
	t.after(() => reopenedMem.dispose().catch(() => undefined));
	const originalRequest = (await store.load(convId)).runs[0]!.request;
	const bound = { ...admin, conversationId: convId, taskId: run.taskId, targetVersion: targetVersionOf(originalRequest) };
	const reopenedConfirm = await reopenedMem.confirmWrite(bound, captured[0]!.preview.id);
	assert.equal(reopenedConfirm.status, 'cancelled', JSON.stringify(reopenedConfirm));
	assert.notEqual(reopenedConfirm.status, 'applied', `重开恢复后原预览仍不得生效：${JSON.stringify(reopenedConfirm)}`);
	assert.equal((await reopenedMem.listRecords(admin, {})).length, 0);

	// 2) 正常完成后，仍有效的预览按原规则可以确认生效。
	const normalCaptured: { preview: MemoryV2WritePreview; confirm(): Promise<MemoryV2WriteResult> }[] = [];
	const normalInstruction = '记住并设为常驻：正常完成后仍可确认条目。';
	let normalStep = 0;
	const normalStream = (request: ModelRequest): ModelStream => {
		const response = Promise.resolve().then(async () => {
			await request.beforeSend?.('https://model.test/v1/chat');
			await request.onTransmission?.('https://model.test/v1/chat');
			await request.onDispatch?.('https://model.test/v1/chat', 0);
			if (normalStep++ === 0) {
				return emptyModelResponse('', [{
					id: 'pin-ok-call', name: 'WriteMemory',
					input: { action: 'remember', quote: normalInstruction, text: '正常完成后仍可确认条目。', pin: true },
				}]);
			}
			return emptyModelResponse('已打开预览等待确认。');
		});
		return { async *[Symbol.asyncIterator]() { yield* fakeStream(await response, request.signal); }, result: () => response, cancel() {} };
	};
	const normalCoordinator = createModelCoordinator({ stream: normalStream, tracksDispatch: true as const, contextLimits: () => ({ contextWindow: 128_000, maxTokens: 8_192 }) }, createContextBuilder(registry, f.app));
	const normalRuntime: RuntimeLayer = { newState: createRunState, tools, models: normalCoordinator, createAgent: bindAgent(createAgentLoop(normalCoordinator, tools)) };
	const normalSessions = createSessionController(f.app, settings, normalRuntime, store, undefined, models, undefined, undefined,
		undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, memory);
	t.after(() => normalSessions.dispose());
	const normalConv = await normalSessions.createConversation();
	const normalState = await normalSessions.submit({ conversationId: normalConv, instruction: normalInstruction, refs: [] }, {
		memoryWritePreview: (preview, actions) => { if (actions) normalCaptured.push({ preview, confirm: () => actions.confirm() }); },
	}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(normalState.status, 'done', normalState.error);
	assert.equal(normalCaptured.length, 1);
	const confirmed = await normalCaptured[0]!.confirm();
	assert.equal(confirmed.status, 'applied', JSON.stringify(confirmed));
	assert.equal((await memory.listRecords(admin, {})).some(record => record.summary === '正常完成后仍可确认条目。' && record.pinned), true);
});

void test('S4-FIX4-8a：真实会话“列出最近对话”未声明 call_tool 时拒绝经 call_tool 调用，直接调用已声明工具与合法发现通道正例保留', async t => {
	const f = await fixture(t);
	const cwd = await realpath(f.cwd);
	const store = createConversationStore(join(cwd, 'transcripts-fix4-8a'));
	const memory = createMemoryV2Service({ vaultRoot: cwd, ownerContext: '', deviceBinding: '', conversations: store });
	t.after(() => memory.dispose().catch(() => undefined));
	await memory.updateLibrarySettings({ actor: '' }, { masterEnabled: true, residentEnabled: false, recallEnabled: false });

	const disabledBrowserApp = Object.assign({}, f.app, {
		internalPlugins: { plugins: { webviewer: { enabled: false } } },
	}) as App;
	let registry!: ToolRegistry;
	const browser = browserTools(disabledBrowserApp);
	let definitionChanged = false;
	registry = createToolRegistry([
		readTools,
		conversationTools,
		() => browser().map(tool => definitionChanged && tool.name === 'BrowserRead'
			? { ...tool, description: tool.description + ' Changed definition.' } : tool),
		createMemoryTools(() => 'v2'),
		deferredTools(() => registry.all(), () => false),
	]);
	const requests: ModelRequest[] = [];
	let firstRequestAllowedCallTool = false;
	let undeclaredCallResult: { isError?: boolean; content: string } | undefined;
	const steps: ((request: ModelRequest) => ModelResponse)[] = [
		(request) => {
			assert.equal(request.tools.some(tool => tool.name === 'ListConversations'), true, '首请求应直接声明 ListConversations');
			assert.equal(request.tools.some(tool => tool.name === 'call_tool'), false, '首请求不得声明 call_tool');
			firstRequestAllowedCallTool = request.toolExecutionAllowList?.includes('call_tool') ?? false;
			return emptyModelResponse('', [{ id: 'undeclared-entry', name: 'call_tool', input: { name: 'ListConversations', arguments: {} } }]);
		},
		(request) => {
			const rejected = request.messages.find(m => m.toolCallId === 'undeclared-entry');
			assert.ok(rejected);
			undeclaredCallResult = { isError: rejected.isError, content: rejected.content };
			return emptyModelResponse('', [{ id: 'declared-direct', name: 'ListConversations', input: { limit: 10 } }]);
		},
		(request) => {
			const direct = request.messages.find(m => m.toolCallId === 'declared-direct');
			assert.ok(direct);
			assert.equal(direct.isError, false, `已声明的 ListConversations 直接调用应成功：${direct.content}`);
			return emptyModelResponse('', [{ id: 'discover-read-conv', name: 'search_tools', input: { query: 'ReadConversation' } }]);
		},
		(request) => {
			assert.equal(request.tools.some(tool => tool.name === 'ReadConversation'), true, '合法发现直接工具后应直接声明 ReadConversation');
			assert.equal(request.tools.some(tool => tool.name === 'call_tool'), false, '仅发现直接工具不得顺带声明 call_tool');
			return emptyModelResponse('', [{ id: 'direct-read-conv', name: 'ReadConversation', input: { conversation_id: seedId } }]);
		},
		(request) => {
			const directConv = request.messages.find(m => m.toolCallId === 'direct-read-conv');
			assert.ok(directConv);
			assert.equal(directConv.isError, false, `合法发现直接工具后直接调用应成功：${directConv.content}`);
			return emptyModelResponse('', [{ id: 'discover-browser-channel', name: 'search_tools', input: { query: '网页浏览器' } }]);
		},
		(request) => {
			assert.equal(request.tools.some(tool => tool.name === 'call_tool'), true, '合法发现通道工具后应声明 call_tool');
			return emptyModelResponse('', [{ id: 'discovered-channel', name: 'call_tool', input: { name: 'BrowserRead', arguments: {} } }]);
		},
		(request) => {
			const channel = request.messages.find(m => m.toolCallId === 'discovered-channel');
			assert.ok(channel);
			assert.match(channel.content, /Web viewer|Core plugins/iu, `合法发现通道工具后应通过入口与目标双重校验并进入真实工具：${channel.content}`);
			definitionChanged = true;
			return emptyModelResponse('', [{ id: 'list-again', name: 'ListConversations', input: { limit: 10 } }]);
		},
		(request) => {
			const oldSearch = request.messages.find(m => m.toolCallId === 'discover-browser-channel');
			assert.ok(oldSearch, '搜索回执应留在当前上下文');
			const page = oldSearch.content.startsWith('{') ? JSON.parse(oldSearch.content) as { tools: { name: string }[] } : undefined;
			assert.equal(page?.tools.some(tool => tool.name === 'BrowserRead') ?? false, false, '旧定义已经从实际发现结果剔除');
			return emptyModelResponse('', [{ id: 'changed-channel', name: 'call_tool', input: { name: 'BrowserRead', arguments: {} } }]);
		},
		(request) => {
			const rejected = request.messages.find(m => m.toolCallId === 'changed-channel');
			assert.equal(rejected?.isError, true);
			assert.match(rejected.content, /not (?:offered|authorized)|unavailable/iu, '失效回执不能授权同名新定义');
			return emptyModelResponse('完成。');
		},
	];
	const stream = (request: ModelRequest): ModelStream => {
		const response = Promise.resolve().then(async () => {
			await request.beforeSend?.('https://model.test/v1/chat');
			await request.onTransmission?.('https://model.test/v1/chat');
			await request.onDispatch?.('https://model.test/v1/chat', 0);
			requests.push(request);
			const next = steps.shift();
			if (!next) throw new Error('意外请求');
			return next(request);
		});
		return { async *[Symbol.asyncIterator]() { yield* fakeStream(await response, request.signal); }, result: () => response, cancel() {} };
	};
	const settings = normalizeSettings(null);
	settings.providerId = 'test-provider'; settings.model = 'test-model';
	settings.memoryV2 = { runtime: 'v2' }; settings.memory = { enabled: false };
	const coordinator = createModelCoordinator({ stream, tracksDispatch: true as const, contextLimits: () => ({ contextWindow: 128_000, maxTokens: 8_192 }) }, createContextBuilder(registry, disabledBrowserApp, () => false));
	const tools = createToolCoordinator(disabledBrowserApp, createToolExecutor(registry));
	const runtime: RuntimeLayer = { newState: createRunState, tools, models: coordinator, createAgent: bindAgent(createAgentLoop(coordinator, tools)) };
	const models = { ...coordinator, modelConnection: (providerId: string, model: string) => ({ api: 'openai-completions', baseUrl: 'https://model.test/v1', providerId, model, source: 'configured' as const }) } as never;
	const sessions = createSessionController(disabledBrowserApp, settings, runtime, store, undefined, models, undefined, undefined,
		undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, memory);
	t.after(() => sessions.dispose());

	const seedId = await sessions.createConversation();
	await store.createEmpty(seedId, '样本对话');
	const convId = await sessions.createConversation();
	const state = await sessions.submit({ conversationId: convId, instruction: '列出最近对话', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(state.status, 'done', state.error);
	assert.equal(requests.length, 9);
	assert.equal(firstRequestAllowedCallTool, false, '允许集合不得隐式加入未声明的 call_tool');
	assert.equal(undeclaredCallResult?.isError, true, `未声明 call_tool 不得成功返回对话列表：${undeclaredCallResult?.content}`);
	assert.match(undeclaredCallResult?.content ?? '', /not (?:offered|authorized)|unavailable/iu);
});

void test('S4-FIX4-8b：真实会话中旧式 MemorySave 与畸形/嵌套敏感间接调用不留存在会话文件、审计与关闭记忆后的历史请求', async t => {
	const f = await fixture(t);
	const cwd = await realpath(f.cwd);
	const transcriptDir = join(cwd, 'transcripts-fix4-8b');
	const store = createConversationStore(transcriptDir);
	const memory = createMemoryV2Service({ vaultRoot: cwd, ownerContext: '', deviceBinding: '', conversations: store });
	t.after(() => memory.dispose().catch(() => undefined));
	await memory.updateLibrarySettings({ actor: '' }, { masterEnabled: true, residentEnabled: false, recallEnabled: false });

	const secrets = [
		'虚构旧式MemorySave会话正文-FIX4-S1',
		'虚构数组目标名会话敏感-FIX4-S2',
		'虚构带空格记忆名会话敏感-FIX4-S3',
		'虚构间接旧式记忆会话敏感-FIX4-S4',
		'虚构嵌套未知字段会话敏感-FIX4-S5',
		'虚构双层间接空格写入-FIX4-S6',
		'虚构会话内层旧记忆-FIX4-S7',
	] as const;

	const host = openAnthropicSession(t, f.app, cwd, memory, store, (_body, index) => {
		if (index === 0) {
			return anthropicToolSse([
				{ id: 'legacy-save', name: 'MemorySave', input: { summary: secrets[0], title: secrets[0] } },
				{ id: 'arr-target', name: 'call_tool', input: { name: ['SearchMemory', secrets[1]], arguments: { query: secrets[1] } } },
				{ id: 'space-mem', name: 'call_tool', input: { name: ' SearchMemory ', arguments: { query: secrets[2] } } },
				{ id: 'indirect-legacy', name: 'call_tool', input: { name: 'MemorySave', arguments: { summary: secrets[3] } } },
				{ id: 'nested-extra', name: 'call_tool', input: { name: 'ListConversations', arguments: { limit: 1 }, extra: { nested: secrets[4] } } },
				{ id: 'nested-args', name: 'call_tool', input: { name: 'ListConversations', arguments: { limit: 2, extras: [{ name: 'MemorySave', arguments: { summary: secrets[6] } }] } } },
				{ id: 'nested-call', name: 'call_tool', input: { name: 'call_tool', arguments: { name: ' WriteMemory ', arguments: { quote: secrets[5], text: secrets[5] } } } },
			]);
		}
		return anthropicTextSse('已完成。');
	}, { modules: [readTools, conversationTools, createMemoryTools(() => 'v2'), deferredTools(() => host.registry.all())] });

	const convId = await host.sessions.createConversation();
	const res = await host.sessions.submit({ conversationId: convId, instruction: '检查并整理', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(res.status, 'done', res.error);
	for (const secret of secrets) {
		assert.deepEqual(await scanFiles(transcriptDir, secret), [], `隔离会话文件不得残留 ${secret}`);
	}
	const snap = await store.load(convId);
	for (const secret of secrets) {
		assert.equal(JSON.stringify(snap).includes(secret), false, `会话快照不得残留 ${secret}`);
	}

	await memory.updateLibrarySettings({ actor: '' }, { masterEnabled: false });
	const nextHost = openAnthropicSession(t, f.app, cwd, memory, store, () => anthropicTextSse('继续。'));
	const nextRes = await nextHost.sessions.submit({ conversationId: convId, instruction: '继续聊', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(nextRes.status, 'done', nextRes.error);
	const nextWire = JSON.stringify(nextHost.bodies[0]);
	for (const secret of secrets) {
		assert.equal(nextWire.includes(secret), false, `关闭记忆后的下一次实际协议请求不得携带 ${secret}`);
	}
});

void test('S4-FIX4-MATRIX：真实协议适配下入口矩阵、专用清单、满窗口、硬上限、压缩重建与重启组合验证', async t => {
	const f = await fixture(t);
	const cwd = await realpath(f.cwd);
	await writeFile(join(cwd, 'note.md'), '# 笔记\n内容\n');
	(f.app.vault as unknown as Record<string, unknown>).getFileByPath = (path: string) => existsSync(join(cwd, path)) ? { path } : null;
	(f.app.vault as unknown as Record<string, unknown>).read = async (file: { path: string }) => readFile(join(cwd, file.path), 'utf8');
	const store = createConversationStore(join(cwd, 'transcripts-fix4-matrix'));
	const memory = createMemoryV2Service({ vaultRoot: cwd, ownerContext: '', deviceBinding: '', conversations: store });
	t.after(() => memory.dispose().catch(() => undefined));
	await memory.updateLibrarySettings({ actor: '' }, { masterEnabled: true, residentEnabled: true, recallEnabled: true });

	const toolNamesOf = (body: Record<string, unknown>) =>
		((body.tools as { name?: string; function?: { name?: string } }[] | undefined) ?? [])
			.map(tool => tool.name ?? tool.function?.name ?? '');

	// 1) 入口矩阵（主 Agent、普通对话、计划模式、禁用工具）+ 浏览器专用清单。
	const browserApp = Object.assign({}, f.app, { internalPlugins: { plugins: { webviewer: { enabled: true } } } }) as App;
	let matrixRegistry!: ToolRegistry;
	matrixRegistry = createToolRegistry([
		readTools, writeTools, searchTools, planTools,
		browserTools(browserApp),
		createMemoryTools(() => 'v2'),
		deferredTools(() => matrixRegistry.all(), () => true),
	]);
	const matrixHost = openAnthropicSession(t, browserApp, cwd, memory, store, () => anthropicTextSse('收到。'), { registry: matrixRegistry, isBrowserEnabled: () => true });

	const agentId = await matrixHost.sessions.createConversation();
	assert.equal((await matrixHost.sessions.submit({ conversationId: agentId, instruction: '普通整理', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result).status, 'done');
	const agentTools = toolNamesOf(matrixHost.bodies.at(-1)!);
	assert.ok(agentTools.includes('SearchMemory') && agentTools.includes('WriteMemory'), `主 Agent 实际适配清单应含两项固定工具：${agentTools.join(',')}`);

	// 专用清单（浏览器任务）仍保留两项固定记忆工具。
	const browserId = await matrixHost.sessions.createConversation();
	assert.equal((await matrixHost.sessions.submit({
		conversationId: browserId, instruction: '请用内置浏览器打开 https://example.test/ 提取正文，不使用终端和外部搜索。', refs: [],
	}, {}, undefined, { executionMode: 'full-access' }).result).status, 'done');
	const browserList = toolNamesOf(matrixHost.bodies.at(-1)!);
	assert.ok(browserList.includes('BrowserExtract'), browserList.join(','));
	assert.ok(browserList.includes('SearchMemory') && browserList.includes('WriteMemory'), `专用清单实际适配仍须保留固定记忆工具：${browserList.join(',')}`);

	// 禁用工具请求不声明任何工具（包括记忆工具）。
	const disabledId = await matrixHost.sessions.createConversation();
	assert.equal((await matrixHost.sessions.submit({
		conversationId: disabledId, instruction: '请不要调用任何工具，直接回答。', refs: [],
	}, {}, undefined, { executionMode: 'full-access' }).result).status, 'done');
	assert.deepEqual(toolNamesOf(matrixHost.bodies.at(-1)!), [], '禁用工具场景不得声明任何工具');

	// 普通对话仅声明 WriteMemory，不声明 SearchMemory。
	const dialogId = await matrixHost.sessions.createConversation();
	assert.equal((await matrixHost.sessions.submit({
		conversationId: dialogId, instruction: '普通对话问题', refs: [], conversationKind: 'dialog',
	}, {}, undefined, { executionMode: 'full-access' }).result).status, 'done');
	const dialogTools = toolNamesOf(matrixHost.bodies.at(-1)!);
	assert.ok(dialogTools.includes('WriteMemory') && !dialogTools.includes('SearchMemory'), `普通对话仅应声明 WriteMemory：${dialogTools.join(',')}`);

	// 计划模式不声明任何记忆工具。
	const planId = await matrixHost.sessions.createConversation();
	assert.equal((await matrixHost.sessions.submit({
		conversationId: planId, instruction: '制定实施计划', refs: [], intent: 'plan',
	}, {}, undefined, { executionMode: 'full-access' }).result).status, 'done');
	const planToolsList = toolNamesOf(matrixHost.bodies.at(-1)!);
	assert.equal(planToolsList.includes('SearchMemory') || planToolsList.includes('WriteMemory'), false, `计划模式不得声明记忆工具：${planToolsList.join(',')}`);

	// 侧聊不声明任何记忆工具。
	const side = matrixHost.sessions.createSideChat((await store.load(agentId)).runs, { parentId: agentId, mode: 'full-access' });
	assert.equal((await side.submit({ instruction: '侧聊追问' }, {}).result).status, 'done');
	await side.close();
	const sideTools = toolNamesOf(matrixHost.bodies.at(-1)!);
	assert.equal(sideTools.includes('SearchMemory') || sideTools.includes('WriteMemory'), false, `侧聊不得声明记忆工具：${sideTools.join(',')}`);

	// 2) 满窗口（20 个默认上限）经真实发现填满工具窗口后，固定记忆工具仍保留。
	const fill25: ToolDefinition[] = Array.from({ length: 25 }, (_, index) => ({
		name: `WinTool${index}`, description: `WinTool${index} window filler tool`,
		inputSchema: { type: 'object', properties: {}, additionalProperties: false },
		isReadOnly: true, effects: [], prepare: () => ({ independent: true, run: () => 'ok' }),
	}));
	let winRegistry!: ToolRegistry;
	winRegistry = createToolRegistry([readTools, createMemoryTools(() => 'v2'), () => fill25, deferredTools(() => winRegistry.all())]);
	const winHost = openAnthropicSession(t, f.app, cwd, memory, store, (_body, index) => {
		if (index === 0) {
			const initial = toolNamesOf(_body);
			assert.ok(initial.includes('search_tools') && initial.every(name => !name.startsWith('WinTool')));
			const remaining = 20 - initial.length;
			assert.ok(remaining > 10);
			return anthropicToolSse(Array.from({ length: Math.ceil(remaining / 5) }, (_, page) => ({
				id: 'find-win-' + page, name: 'search_tools',
				input: { query: fill25.slice(page * 5, Math.min(remaining, (page + 1) * 5)).map(tool => tool.name).join(' ') },
			})));
		}
		return anthropicTextSse('满窗口验证完成。');
	}, { registry: winRegistry });
	const winConv = await winHost.sessions.createConversation();
	assert.equal((await winHost.sessions.submit({ conversationId: winConv, instruction: '查找窗口填充工具', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result).status, 'done');
	const winNames = toolNamesOf(winHost.bodies.at(-1)!);
	assert.equal(winNames.length, 20, `满窗口发现后不应超出默认窗口上限 20，实测 ${winNames.length}`);
	assert.ok(winNames.filter(name => name.startsWith('WinTool')).length > 10);
	assert.ok(winNames.includes('SearchMemory') && winNames.includes('WriteMemory'), `满窗口后仍须保留两项固定记忆工具：${winNames.join(',')}`);

	// 3) 128 硬上限：固定记忆工具优先保留且最终适配声明不超过 128。
	const extra135: ToolDefinition[] = Array.from({ length: 135 }, (_, index) => ({
		name: `CapTool${index}`, description: `CapTool${index} read fixture`,
		inputSchema: { type: 'object', properties: {}, additionalProperties: false },
		isReadOnly: true, effects: [], prepare: () => ({ independent: true, run: () => 'ok' }),
	}));
	const capRegistry = createToolRegistry([readTools, createMemoryTools(() => 'v2'), () => extra135]);
	const capBodies: Record<string, unknown>[] = [];
	const capTransport: Transport = {
		fetch: async (_input, init) => {
			assert.ok(typeof init?.body === 'string');
			capBodies.push(JSON.parse(init.body) as Record<string, unknown>);
			return pairedOpenAiCompletionsSse('硬上限验证完成。');
		},
		configure() {}, logs: () => [],
	};
	const capSettings = normalizeSettings({
		providerId: 'fixture-openai', model: 'gpt-fixture',
		providerModels: { 'fixture-openai': ['gpt-fixture'] },
	});
	capSettings.memoryV2 = { runtime: 'v2' };
	capSettings.memory = { enabled: false };
	const capModels = createModelService(CREDENTIALS, capTransport, { additionalProviders: [makeOpenAiProvider()], runtimeInstanceId: 'fix4-cap' });
	const capCoordinator = createModelCoordinator(capModels, createContextBuilder(capRegistry, f.app));
	const capToolsCoord = createToolCoordinator(f.app, createToolExecutor(capRegistry));
	const capRuntime: RuntimeLayer = { newState: createRunState, tools: capToolsCoord, models: capCoordinator, createAgent: bindAgent(createAgentLoop(capCoordinator, capToolsCoord)) };
	const capSessions = createSessionController(f.app, capSettings, capRuntime, store, undefined, capModels, undefined, undefined,
		undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, memory);
	t.after(() => { capSessions.dispose(); capModels.dispose?.(); });
	const capConv = await capSessions.createConversation();
	assert.equal((await capSessions.submit({ conversationId: capConv, instruction: '检查超量工具声明', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result).status, 'done');
	const capNames = toolNamesOf(capBodies.at(-1)!);
	assert.equal(capNames.length, 128, `实际适配工具数不得超过硬上限 128，实测 ${capNames.length}`);
	assert.ok(capNames.includes('SearchMemory') && capNames.includes('WriteMemory'), '硬上限裁减后仍须保留两项固定记忆工具');

	// 4) 压缩重建与重启组合：真实手动压缩后重启续聊，实际适配清单仍保留固定记忆工具、仅有一份常驻块且正常交付记忆查询回执。
	const compactStore = createConversationStore(join(cwd, 'transcripts-fix4-compact'));
	const compactMem = createMemoryV2Service({ vaultRoot: cwd, ownerContext: '', deviceBinding: '', conversations: compactStore });
	t.after(() => compactMem.dispose().catch(() => undefined));
	await compactMem.updateLibrarySettings({ actor: '' }, { masterEnabled: true, residentEnabled: true, recallEnabled: true });
	const uniqueResident = '常驻规则压缩重建唯一文本-FIX4-COMP-5M';
	await compactMem.createRecord({ actor: '', entry: 'agent', workspace: { mode: 'vault', path: cwd }, conversationId: 'setup', taskId: 'setup', targetVersion: 'tv', recipient: MAIN_RECIPIENT },
		{ summary: uniqueResident, scopeType: 'workspace', pinned: true, confirmations: { pin: true } });
	const beforeRestart = openAnthropicSession(t, f.app, cwd, compactMem, compactStore, () => anthropicTextSse('第一轮完成。'));
	const compConv = await beforeRestart.sessions.createConversation();
	const firstTurn = await beforeRestart.sessions.submit({ conversationId: compConv, instruction: '开始任务', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(firstTurn.status, 'done');
	await compactStore.saveManualCompaction(compConv, { throughTaskId: firstTurn.taskId, text: '历史摘要：第一轮已完成。' });
	beforeRestart.sessions.dispose();

	const afterStore = createConversationStore(join(cwd, 'transcripts-fix4-compact'));
	const afterMem = createMemoryV2Service({ vaultRoot: cwd, ownerContext: '', deviceBinding: '', conversations: afterStore });
	t.after(() => afterMem.dispose().catch(() => undefined));
	await afterMem.updateLibrarySettings({ actor: '' }, { masterEnabled: true, residentEnabled: true, recallEnabled: true });
	const afterRestart = openAnthropicSession(t, f.app, cwd, afterMem, afterStore, (_body, index) => {
		if (index === 0) return anthropicToolSse([{ id: 'compact-mem-q', name: 'SearchMemory', input: { query: '压缩重建' } }]);
		return anthropicTextSse('重启续聊完成。');
	}, { bootId: 'fix4-compact-after' });
	const secondTurn = await afterRestart.sessions.submit({ conversationId: compConv, instruction: '继续任务', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(secondTurn.status, 'done', secondTurn.error);
	const rebuiltTools = toolNamesOf(afterRestart.bodies[0]!);
	assert.ok(rebuiltTools.includes('SearchMemory') && rebuiltTools.includes('WriteMemory'), `压缩重建并重启后仍须声明两项固定工具：${rebuiltTools.join(',')}`);
	const wireText = JSON.stringify(afterRestart.bodies[0]);
	assert.equal(wireText.split('<resident_memory>').length - 1, 1, '重启压缩后只应出现一份常驻块');
	assert.ok(wireText.includes('历史摘要：第一轮已完成。'));
	const rebuilt = wireBlocks(afterRestart.bodies[1]!);
	assert.ok(rebuilt.toolUse.some(b => b.id === 'compact-mem-q'));
	assert.ok(rebuilt.toolResult.some(b => b.tool_use_id === 'compact-mem-q' && (JSON.parse(b.content) as { status: string }).status === 'ok'));
});

void test('S4-FIX4-1c：实际签名混合响应在当前任务交付两对结果，重开进入历史后整批省略并保留普通读取结果', async t => {
	const f = await fixture(t);
	const cwd = await realpath(f.cwd);
	await writeFile(join(cwd, 'fixture.md'), '保留的独立读取结果-FIX4-1C');
	const path = join(cwd, 'transcripts-fix4-live-mixed');
	const store = createConversationStore(path);
	const service = createMemoryV2Service({ vaultRoot: cwd, ownerContext: '', deviceBinding: '', conversations: store });
	t.after(() => service.dispose());
	await service.updateLibrarySettings({ actor: '' }, { masterEnabled: true, residentEnabled: false, recallEnabled: false });
	const secret = '独立签名混合事实-FIX4-1C';
	await service.createRecord({ actor: '', workspace: { mode: 'vault', path: cwd } }, { summary: '周报规则：' + secret, scopeType: 'workspace' });
	const current = openAnthropicSession(t, f.app, cwd, service, store, (_, index) => index === 0 ? anthropicToolSse([
		{ id: 'signed_current_search', name: 'SearchMemory', input: { query: '周报规则' } },
		{ id: 'signed_current_read', name: 'Read', input: { file_path: 'fixture.md' } },
	], true) : anthropicTextSse('已完成。'));
	const conversationId = await current.sessions.createConversation();
	const run = await current.sessions.submit({ conversationId, instruction: '查周报规则并阅读 fixture.md', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(run.status, 'done', run.error);
	const { toolUse, toolResult } = wireBlocks(current.bodies[1]!);
	assert.deepEqual(toolUse.map(t => t.id), ['signed_current_search', 'signed_current_read']);
	assert.deepEqual(toolResult.map(t => t.tool_use_id), ['signed_current_search', 'signed_current_read']);
	assert.ok(toolResult[0]!.content.includes(secret));
	assert.ok(toolResult[1]!.content.includes('保留的独立读取结果-FIX4-1C'));
	const saved = (await store.load(conversationId)).runs[0]!;
	assert.ok(saved.state.messages.some(m => m.signedMemoryBatch));
	assert.ok(saved.deliveries?.some(d => d.kind === 'memory-v2-receipts' && JSON.stringify(d).includes('signed_current_search')));
	assert.deepEqual(await scanFiles(path, secret), []);
	current.sessions.dispose();
	await service.updateLibrarySettings({ actor: '' }, { masterEnabled: false });
	const history = openAnthropicSession(t, f.app, cwd, service, createConversationStore(path), () => anthropicTextSse('下一轮。'));
	const after = await history.sessions.submit({ conversationId, instruction: '继续', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(after.status, 'done', after.error);
	const body = JSON.stringify(history.bodies[0]);
	assert.ok(body.includes('保留的独立读取结果-FIX4-1C'));
	for (const term of [secret, 'signed_current_search', 'signed_current_read']) assert.ok(!body.includes(term), term);
});

void test('S4-FIX4-8c：辅助模型成功与中断时，工具分片、原始回复与诊断均不保留旧式嵌套记忆内容', async () => {
	const secret = '仅用于虚构诊断回执-FIX4-S8';
	const result = emptyModelResponse('普通回答');
	const call = { id: 'bad', name: 'call_tool', input: { name: 'MemorySave', arguments: { summary: secret } } };
	result.raw.content.push({ type: 'toolCall', ...call });
	result.raw.diagnostics = [{ type: 'test', timestamp: 1, details: { input: call.input } }];
	const audit: unknown[] = [];
	const service = meteredService({ send: async () => result }, 'review', async () => {}, undefined, {
		taskId: 'task-s4aux', record: async () => {}, audit: async value => { audit.push(value); },
	});
	await service.send({ providerId: 'local', model: 'local', system: '', messages: [], tools: [] });
	const stream: ModelStream = {
		async *[Symbol.asyncIterator]() {
			yield { type: 'toolcall_delta', contentIndex: 1, delta: JSON.stringify(call.input) };
			yield { type: 'toolcall_end', contentIndex: 1, call };
			yield { type: 'error', reason: 'error', reply: result.raw };
		}, result: async () => result, cancel() {},
	};
	await recordAuxiliaryStream(stream, { taskId: 'task-s4aux', requestId: 'aux', attempt: 0, record: async () => {},
		audit: async value => { audit.push(value); }, stream: async value => { audit.push(value); } }, Date.now());
	assert.ok(audit.length >= 4);
	assert.ok(JSON.stringify(audit).includes('普通回答'));
	assert.equal(audit.filter(row => JSON.stringify(row).includes(secret)).length, 0);
});

void test('S4-FIX4-8d：原生增量协议只在真实搜索回执之后增加待办声明，初始清单不改写', async t => {
	const f = await fixture(t);
	const cwd = await realpath(f.cwd);
	const store = createConversationStore(join(cwd, 'transcripts-fix4-8d'));
	const memory = createMemoryV2Service({ vaultRoot: cwd, ownerContext: '', deviceBinding: '', conversations: store });
	t.after(() => memory.dispose().catch(() => undefined));
	await memory.updateLibrarySettings({ actor: '' }, { masterEnabled: true, residentEnabled: false, recallEnabled: false });
	let registry!: ToolRegistry;
	registry = createToolRegistry([readTools, chatTaskTools, createMemoryTools(() => 'v2'), deferredTools(() => registry.all(), () => false)]);
	const host = openAnthropicSession(t, f.app, cwd, memory, store, (_body, index) => {
		if (!index) return anthropicToolSse([{ id: 'find-tasks', name: 'search_tools', input: { query: 'TaskCreate' } }]);
		if (index === 1) return anthropicToolSse([{ id: 'new-task', name: 'TaskCreate', input: { subject: '校验周报', description: '校验周报' } }]);
		return anthropicTextSse('完成。');
	}, { registry, incremental: true });
	const conversationId = await host.sessions.createConversation();
	const state = await host.sessions.submit({ conversationId, instruction: '整理一下', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(state.status, 'done', state.error);
	assert.equal(host.bodies.length, 3);
	assert.equal(host.models.toolTransport?.({ providerId: 'anthropic', model: 'claude-opus-4-8' }), 'native-changes');
	for (const body of host.bodies) {
		const initial = (body.tools as { name: string }[]).map(tool => tool.name);
		assert.ok(initial.includes('search_tools') && initial.includes('SearchMemory') && initial.includes('WriteMemory'));
		assert.ok(!initial.includes('TaskCreate'), initial.join(','));
	}
	const blocks = (body: Record<string, unknown>) => (body.messages as { content: unknown }[]).flatMap(message =>
		Array.isArray(message.content) ? message.content as { type: string; tool_use_id?: string; is_error?: boolean }[] : []);
	assert.ok(!blocks(host.bodies[0]!).some(block => block.type === 'tool_addition' && JSON.stringify(block).includes('TaskCreate')));
	const second = blocks(host.bodies[1]!);
	const receipt = second.findIndex(block => block.type === 'tool_result' && block.tool_use_id === 'find-tasks' && !block.is_error);
	const addition = second.findIndex(block => block.type === 'tool_addition' && JSON.stringify(block).includes('TaskCreate'));
	assert.ok(receipt >= 0 && addition > receipt, JSON.stringify(second.map(block => block.type)));
	const created = blocks(host.bodies[2]!).find(block => block.type === 'tool_result' && block.tool_use_id === 'new-task');
	assert.ok(created && !created.is_error && JSON.stringify(created).includes('校验周报'), JSON.stringify(created));
});

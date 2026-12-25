import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { createProvider, type Api, type Model, type Provider } from '@earendil-works/pi-ai';
import { anthropicProvider } from '@earendil-works/pi-ai/providers/anthropic';
import * as anthropicMessages from '@earendil-works/pi-ai/api/anthropic-messages';
import * as openaiCompletions from '@earendil-works/pi-ai/api/openai-completions';
import * as openaiResponses from '@earendil-works/pi-ai/api/openai-responses';
import { createModelService } from '../../communication/providers';
import { createContextBuilder } from '../../orchestration/context/contextBuilder';
import { createSessionController } from '../../orchestration/sessionController';
import { normalizeSettings } from '../../orchestration/settings/defaults';
import { createConversationStore } from '../../orchestration/storage/conversationStore';
import { createMemoryV2Service } from '../../orchestration/memoryV2/service';
import { MAIN_RULE_TEXT } from '../../orchestration/memoryV2/prompt';
import { createToolLayer } from '../../tools';
import { createToolExecutor } from '../../tools/executor';
import type { CredentialStore, RuntimeLayer, Transport } from '../../types';
import { fixture } from './agentFixture';
import { createAgentLoop } from '../agentLoop';
import { bindAgent } from '../createAgent';
import { createModelCoordinator } from '../modelCoordinator';
import { createRunState } from '../runState';
import { createToolCoordinator } from '../toolCoordinator';
import {
	pairedOpenAiCompletionsSse, pairedOpenAiResponsesSse, pairedSse, pairedStrings,
} from './pairedRestartFixture';

const fixtureCredentials: CredentialStore = {
	read: async () => ({ type: 'api_key', key: 'fixture-key' }),
	readSecret: async () => ({ type: 'api_key', key: 'fixture-key' }),
	list: async () => [],
	modify: async () => undefined,
	delete: async () => {},
};

function fixtureOpenAiProvider(): Provider {
	const completionsModel: Model<Api> = {
		id: 'gpt-completions', name: 'GPT Completions', provider: 'fixture-openai',
		api: 'openai-completions', baseUrl: 'https://openai.fixture.invalid/v1',
		reasoning: false, input: ['text', 'image'],
		cost: { input: 2, output: 8, cacheRead: 0.2, cacheWrite: 0 },
		contextWindow: 128_000, maxTokens: 4096,
	};
	const responsesModel: Model<Api> = {
		id: 'gpt-responses', name: 'GPT Responses', provider: 'fixture-openai',
		api: 'openai-responses', baseUrl: 'https://openai.fixture.invalid/v1',
		reasoning: false, input: ['text', 'image'],
		cost: { input: 2, output: 8, cacheRead: 0.2, cacheWrite: 0 },
		contextWindow: 128_000, maxTokens: 4096,
	};
	return createProvider({
		id: 'fixture-openai', name: 'Fixture OpenAI', baseUrl: 'https://openai.fixture.invalid/v1',
		auth: { apiKey: { name: 'Key', resolve: async () => ({ auth: { apiKey: 'sk-oai-fixture-secret-key' } }) } },
		models: [completionsModel, responsesModel],
		api: { 'openai-completions': openaiCompletions, 'openai-responses': openaiResponses },
	});
}

function warmingProvider(): Provider {
	const model: Model<Api> = {
		id: 'claude-warm', name: 'Claude Warm Fixture', provider: 'fixture-warm-anthropic',
		api: 'anthropic-messages', baseUrl: 'https://warm.fixture.invalid',
		reasoning: false, input: ['text', 'image'],
		cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
		contextWindow: 200_000, maxTokens: 8192,
		promptCache: { short: 11, long: 3600 },
	};
	return createProvider({
		id: 'fixture-warm-anthropic', name: 'Fixture Warm Anthropic', baseUrl: 'https://warm.fixture.invalid',
		auth: { apiKey: { name: 'Key', resolve: async () => ({ auth: { apiKey: 'sk-ant-warm-fixture-key' } }) } },
		models: [model],
		api: { 'anthropic-messages': anthropicMessages },
	});
}

function warmingSse(text: string): Response {
	const events = [
		{ type: 'message_start', message: { id: 'msg_warm', type: 'message', role: 'assistant', model: 'claude-warm', content: [], stop_reason: null, stop_sequence: null,
			usage: { input_tokens: 300_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 } } },
		{ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
		{ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
		{ type: 'content_block_stop', index: 0 },
		{ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 8 } },
		{ type: 'message_stop' },
	];
	return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), {
		status: 200, headers: { 'content-type': 'text/event-stream' },
	});
}

function anthropicToolSse(id: string, name: string, input: Record<string, unknown>): string {
	const events = [
		{ type: 'message_start', message: { id: 'msg_fixture_tool', type: 'message', role: 'assistant', model: 'claude', content: [],
			stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } },
		{ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id, name, input: {} } },
		{ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } },
		{ type: 'content_block_stop', index: 0 },
		{ type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 2 } },
		{ type: 'message_stop' },
	];
	return events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');
}

function parseBody(init?: RequestInit): Record<string, unknown> {
	const raw = typeof init?.body === 'string' ? init.body : init?.body instanceof Uint8Array ? Buffer.from(init.body).toString('utf8') : '{}';
	return JSON.parse(raw) as Record<string, unknown>;
}

interface ProtocolHostOptions {
	providerId: string; modelId: string;
	fetch: typeof fetch;
	steps: string[];
	bootId?: string;
	suffix: string;
	warming?: boolean;
	extraProviders?: Provider[];
	routeAuthDigest?: () => string;
	isModelRouteUsable?: () => boolean;
}

async function createProtocolVault(t: test.TestContext, options: ProtocolHostOptions) {
	const { app, cwd } = await fixture(t);
	await writeFile(join(cwd, 'note.md'), '# 模拟笔记\n模拟正文内容\n');
	for (let index = 1; index <= 5; index++) await writeFile(join(cwd, `note-${index}.md`), `# 模拟笔记${index}\n第${index}次读取内容\n`);
	(app.vault as unknown as Record<string, unknown>).getFileByPath = (path: string) => existsSync(join(cwd, path)) ? { path } : null;
	(app.vault as unknown as Record<string, unknown>).read = async (file: { path: string }) => readFile(join(cwd, file.path), 'utf8');
	const transcripts = join(cwd, 'transcripts-' + options.suffix);
	await mkdir(transcripts, { recursive: true });
	const store = createConversationStore(transcripts);
	const memory = createMemoryV2Service({ vaultRoot: cwd, ownerContext: '', deviceBinding: '', conversations: store });
	t.after(() => memory.dispose().catch(() => undefined));
	await memory.updateLibrarySettings({ actor: '' }, { masterEnabled: true, residentBudgetTokens: 20_000, recallBudgetTokens: 20_000, recallLimit: 10 });
	const settings = normalizeSettings({
		providerId: options.providerId, model: options.modelId, providerModels: { [options.providerId]: [options.modelId] },
	});
	settings.memoryV2 = { runtime: 'v2' };
	settings.memory = { enabled: false };
	if (options.warming) settings.promptCache = { retention: 'short', warming: true };
	const transport: Transport = { fetch: options.fetch, configure() {}, logs: () => [] };
	const models = createModelService(fixtureCredentials, transport, {
		additionalProviders: [anthropicProvider(), fixtureOpenAiProvider(), ...(options.extraProviders ?? [])],
		promptCache: () => settings.promptCache,
		runtimeInstanceId: options.bootId ?? 's3-protocol',
		...(options.routeAuthDigest && { routeAuthDigest: () => options.routeAuthDigest!() }),
		...(options.isModelRouteUsable && { isModelRouteUsable: () => options.isModelRouteUsable!() }),
	});
	const { registry } = createToolLayer(undefined, undefined, undefined, undefined, app);
	const coordinator = createModelCoordinator(models, createContextBuilder(registry, app));
	const tools = createToolCoordinator(app, createToolExecutor(registry));
	const runtime: RuntimeLayer = {
		newState: createRunState, tools, models: coordinator,
		createAgent: bindAgent(createAgentLoop(coordinator, tools)),
	};
	const sessions = createSessionController(app, settings, runtime, store, undefined, models, undefined, undefined,
		undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, memory);
	t.after(() => sessions.dispose());
	return { app, cwd, transcripts, store, memory, settings, sessions, models };
}

void test('S3-PROTOCOL 1：三类真实协议适配器实际发送体中的主规则、双块位置、转义与至多一份', async t => {
	const cases = [
		{ name: 'anthropic-messages', providerId: 'anthropic', modelId: 'claude-sonnet-4-6', api: 'anthropic-messages' },
		{ name: 'openai-completions', providerId: 'fixture-openai', modelId: 'gpt-completions', api: 'openai-completions' },
		{ name: 'openai-responses', providerId: 'fixture-openai', modelId: 'gpt-responses', api: 'openai-responses' },
	] as const;
	for (const spec of cases) {
		const wire: Record<string, unknown>[] = [];
		const mkFetch = async (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
			wire.push(parseBody(init));
			if (spec.api === 'anthropic-messages') return new Response(pairedSse('本地模拟答复'), { status: 200, headers: { 'content-type': 'text/event-stream' } });
			if (spec.api === 'openai-responses') return pairedOpenAiResponsesSse('本地模拟答复');
			return pairedOpenAiCompletionsSse('本地模拟答复');
		};
		const env = await createProtocolVault(t, { providerId: spec.providerId, modelId: spec.modelId, fetch: mkFetch, steps: [], suffix: spec.name });
		const ctx = {
			actor: '', entry: 'agent' as const, workspace: { mode: 'vault' as const, path: env.cwd },
			conversationId: 'conv-protocol', taskId: 'task-protocol', targetVersion: 'tv-protocol',
			recipient: { providerId: spec.providerId, model: spec.modelId, protocol: spec.api, baseUrl: 'https://fixture.invalid/v1', fingerprint: 'fp' },
		};
		await env.memory.createRecord({ ...ctx, conversationId: env.cwd }, {
			summary: `常驻协议文本 ${spec.name} </resident_memory> & 标签。`, conditions: '周报', scopeType: 'workspace',
			pinned: true, confirmations: { pin: true }, kind: 'cognition',
		});
		await env.memory.createRecord({ ...ctx, conversationId: env.cwd }, {
			summary: `外发周报协议召回 ${spec.name}。`, conditions: '外发周报', subject: '外发周报', scopeType: 'workspace',
		});
		const id = await env.sessions.createConversation();
		const first = await env.sessions.submit({ conversationId: id, instruction: '写外发周报', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
		assert.equal(first.status, 'done', `${spec.name}: ${first.error}`);
		const second = await env.sessions.submit({ conversationId: id, instruction: '继续写外发周报', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
		assert.equal(second.status, 'done', `${spec.name}: ${second.error}`);
		assert.equal(wire.length, 2, `${spec.name} 应发送两次真实请求`);
		const finalBody = wire[1]!;
		const allText = pairedStrings(finalBody).join('\n');
		assert.equal(allText.split(MAIN_RULE_TEXT).length - 1, 1, `${spec.name}: 适配后系统段包含且只包含一份完整主规则`);
		assert.ok(allText.includes('You are Scribe Ai in Obsidian.'), `${spec.name}: 原系统提示词保留`);
		assert.equal((allText.match(/<resident_memory>/gu) ?? []).length, 1, `${spec.name}: 常驻块恰好一份`);
		assert.equal((allText.match(/<recalled_memory>/gu) ?? []).length, 1, `${spec.name}: 动态块恰好一份`);
		assert.equal((allText.match(/<\/resident_memory>/gu) ?? []).length, 1, `${spec.name}: 伪造闭合标签已转义，不再多出包装`);
		assert.ok(allText.includes('\\u003c/resident_memory\\u003e'), `${spec.name}: 转义保留`);
		const lists = (finalBody.messages ?? finalBody.input) as unknown[];
		assert.ok(Array.isArray(lists) && lists.length >= 4, `${spec.name}: 适配后消息序列存在`);
		const list = lists as { role?: string; content?: unknown; type?: string }[];
		const textOf = (item: unknown) => pairedStrings(item).join('\n');
		const residentAt = list.findIndex(item => textOf(item).includes('<resident_memory>'));
		const taskAt = list.findIndex(item => item.role === 'user' && textOf(item).includes('继续写外发周报'));
		const recallAt = list.findIndex(item => textOf(item).includes('<recalled_memory>'));
		assert.ok(residentAt >= 0 && taskAt > residentAt, `${spec.name}: 常驻在任务消息之前（resident=${residentAt}, task=${taskAt}）`);
		assert.equal(recallAt, list.length - 1, `${spec.name}: 动态块位于适配后消息序列最后`);
		assert.equal(list[residentAt]!.role, 'user', `${spec.name}: 常驻沿用用户角色`);
		assert.equal(list[recallAt]!.role, 'user', `${spec.name}: 动态沿用用户角色`);
		// 上一轮自动块没有进入历史副本：全文只有一份常驻和一份动态。
		const logFiles = (await readdir(env.transcripts, { recursive: true })).filter(name => name.includes(id) && name.endsWith('.jsonl'));
		let rawLog = '';
		for (const file of logFiles) rawLog += await readFile(join(env.transcripts, file), 'utf8');
		assert.equal(rawLog.includes(`常驻协议文本 ${spec.name}`), false, `${spec.name}: 会话记录不得复制记忆正文`);
		assert.equal(rawLog.includes(`外发周报协议召回 ${spec.name}`), false, `${spec.name}: 会话记录不得复制召回正文`);
		const entries = rawLog.trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>);
		const requestEntries = entries.filter(entry => entry.type === 'request');
		assert.ok(requestEntries.length >= 1, `${spec.name}: 真实适配请求记录应落盘`);
		for (const entry of requestEntries) {
			const snapshot = entry.snapshot as Record<string, unknown>;
			assert.equal(snapshot.body, undefined, `${spec.name}: 含记忆材料的请求快照不得保留正文对象`);
			assert.equal(snapshot.bodyBase64, undefined);
			assert.match(typeof snapshot.bodyText === 'string' ? snapshot.bodyText : JSON.stringify(snapshot.bodyText ?? ''), /Request body omitted|no local search excerpts/iu, `${spec.name}: 请求快照应标明正文省略`);
			const json = JSON.stringify(snapshot);
			assert.equal(json.includes('常驻协议文本') || json.includes('外发周报协议召回'), false);
		}
		const auditEntries = entries.filter(entry => entry.type === 'audit' || entry.type === 'failure' || entry.type === 'stream' || entry.type === 'prefix-diagnostic' || entry.type === 'context-delivery');
		for (const entry of auditEntries) {
			const json = JSON.stringify(entry);
			assert.equal(json.includes('常驻协议文本') || json.includes('外发周报协议召回'), false, `${spec.name}: 审计、来源、失败、流、前缀诊断和交付不复制正文`);
		}
	}
});

void test('S3-PROTOCOL 2：Anthropic 真实适配下 5 次工具往返 + 1 次网络重试，选择与块保持稳定且配对合法', async t => {
	let wireCalls = 0;
	let toolRounds = 0;
	const failed = { count: 0 };
	const bodies: Record<string, unknown>[] = [];
	const fetchImpl: typeof fetch = async (_input, init) => {
		const body = parseBody(init);
		bodies.push(body);
		wireCalls += 1;
		if (failed.count === 0) {
			failed.count += 1;
			throw new TypeError('fetch failed (simulated network error)');
		}
		const headers = { 'content-type': 'text/event-stream' };
		if (toolRounds < 5) {
			toolRounds += 1;
			const id = `s3-read-${toolRounds}`;
			return new Response(anthropicToolSse(id, 'Read', { file_path: `note-${toolRounds}.md` }), { status: 200, headers });
		}
		return new Response(pairedSse('工具往返完成。'), { status: 200, headers });
	};
	const env = await createProtocolVault(t, { providerId: 'anthropic', modelId: 'claude-sonnet-4-6', fetch: fetchImpl, steps: [], suffix: 'anthropic-tools' });
	const ctx = {
		actor: '', entry: 'agent' as const, workspace: { mode: 'vault' as const, path: env.cwd },
		conversationId: env.cwd, taskId: 'setup', targetVersion: 'tv-setup',
		recipient: { providerId: 'anthropic', model: 'claude-sonnet-4-6', protocol: 'anthropic-messages', baseUrl: 'https://api.anthropic.com', fingerprint: 'fp' },
	};
	await env.memory.createRecord({ ...ctx }, {
		summary: '常驻工具往返稳定条款 S3-TOOL-PIN：发布前必须检查风险。', conditions: '', scopeType: 'workspace',
		pinned: true, confirmations: { pin: true }, kind: 'cognition',
	});
	await env.memory.createRecord({ ...ctx }, {
		summary: '发布前检查动态工具条款 S3-TOOL-RECALL。', conditions: '', subject: '发布前检查', scopeType: 'workspace',
	});
	const id = await env.sessions.createConversation();
	const run = await env.sessions.submit({ conversationId: id, instruction: '发布前检查风险', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(run.status, 'done', `任务应完成：${run.error ?? ''}`);
	assert.ok(wireCalls >= 7, `应包含 1 次网络失败、5 次工具往返与最终回复，实际请求体 ${wireCalls}`);
	const successful = bodies.slice(1);
	assert.equal(successful.length, 6, '重试后共 5 次工具请求 + 1 次最终回复');
	const blocks = successful.map(body => {
		const texts = pairedStrings(body).join('\n');
		const resident = /<resident_memory>[\s\S]*?<\/resident_memory>/u.exec(texts)?.[0] ?? '';
		const recall = /<recalled_memory>[\s\S]*?<\/recalled_memory>/u.exec(texts)?.[0] ?? '';
		return { resident, recall };
	});
	assert.ok(blocks[0]!.resident.includes('S3-TOOL-PIN'));
	assert.ok(blocks[0]!.recall.includes('S3-TOOL-RECALL'));
	for (const block of blocks) {
		assert.equal(block.resident, blocks[0]!.resident, '5 次工具往返与重试复用同一常驻块，无分数或时间漂移');
		assert.equal(block.recall, blocks[0]!.recall, '同轮动态块复用同一选择');
	}
	// 工具调用与回执在最终适配体中完整配对，工具回执插在动态块之前。
	const finalMessages = (successful.at(-1)!.messages ?? []) as { role?: string; content?: unknown }[];
	const toolUseIds = new Set<string>();
	const toolResultIds = new Set<string>();
	for (const message of finalMessages) {
		if (message.role === 'assistant' && Array.isArray(message.content)) {
			for (const block of message.content as { type?: string; id?: string }[]) if (block.type === 'tool_use' && block.id) toolUseIds.add(block.id);
		}
		if (message.role === 'user' && Array.isArray(message.content)) {
			for (const block of message.content as { type?: string; tool_use_id?: string }[]) {
				if (block.type === 'tool_result' && block.tool_use_id) toolResultIds.add(block.tool_use_id);
			}
		}
	}
	assert.equal(toolUseIds.size, 5, '五个工具调用均被声明');
	assert.deepEqual([...toolUseIds].sort(), [...toolResultIds].sort(), '所有工具调用都有回执，未因插入区块拆散配对');
	const lastMessageText = pairedStrings(finalMessages.at(-1)).join('\n');
	assert.ok(lastMessageText.includes('<recalled_memory>'), '动态块保持在最末尾');
	// 连续请求保留稳定共同前缀：首条常驻与任务消息不变，新工具回执只插入两者与尾块之间。
	const canonicalMessages = (body: Record<string, unknown>): string[] => {
		const strip = (value: unknown): unknown => Array.isArray(value) ? value.map(strip)
			: value && typeof value === 'object' ? Object.fromEntries(Object.entries(value as Record<string, unknown>)
				.filter(([key]) => key !== 'cache_control').map(([key, item]) => [key, strip(item)])) : value;
		return ((body.messages ?? []) as unknown[]).map(message => JSON.stringify(strip(message)));
	};
	let checkedPrefixes = 0;
	for (let index = 1; index < successful.length; index++) {
		const previous = canonicalMessages(successful[index - 1]!);
		const current = canonicalMessages(successful[index]!);
		let shared = 0;
		while (shared < previous.length && shared < current.length && previous[shared] === current[shared]) shared++;
		assert.ok(shared >= 2, `第 ${index + 1} 次请求应保留常驻与任务消息共同前缀，实际 ${shared}`);
		checkedPrefixes++;
	}
	assert.equal(checkedPrefixes, 5, '5 次连续工具往返均保持稳定共同前缀');
	// 交付记录只保存一份同组选择，不因五次工具往返重复累计。
	const loaded = await env.store.load(id);
	const memoryDeliveries = loaded.runs.flatMap(entry => entry.deliveries ?? []).filter(item => item.kind === 'memory-v2');
	assert.equal(new Set(memoryDeliveries.map(item => item.group)).size, 1, '同任务只提交一份相同选择');
	const expectedParts = memoryDeliveries[0] && memoryDeliveries[0].kind === 'memory-v2' ? memoryDeliveries[0].parts : 0;
	assert.equal(memoryDeliveries.length, expectedParts, '工具往返不重复写入交付（各分段仅一次）');
});

void test('S3-PROTOCOL 3：缓存保温派发前复核绑定与来源，撤权即取消且不产生记忆业务操作', async t => {
	t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
	const bodies: Record<string, unknown>[] = [];
	const fetchImpl: typeof fetch = async (_input, init) => {
		const body = parseBody(init);
		bodies.push(body);
		return warmingSse(body.max_tokens === 1 ? 'w' : '主回复');
	};
	let auth = 'auth-v1';
	let usable = true;
	const env = await createProtocolVault(t, {
		providerId: 'fixture-warm-anthropic', modelId: 'claude-warm', fetch: fetchImpl, steps: [], suffix: 'warming',
		warming: true, extraProviders: [warmingProvider()],
		routeAuthDigest: () => auth, isModelRouteUsable: () => usable,
	});
	const ctx = {
		actor: '', entry: 'agent' as const, workspace: { mode: 'vault' as const, path: env.cwd },
		conversationId: env.cwd, taskId: 'setup', targetVersion: 'tv-setup',
		recipient: { providerId: 'fixture-warm-anthropic', model: 'claude-warm', protocol: 'anthropic-messages', baseUrl: 'https://warm.fixture.invalid', fingerprint: 'fp' },
	};
	await env.memory.createRecord({ ...ctx }, {
		summary: '保温常驻文本 S3-WARM-PIN：发布前先列风险。', conditions: '', scopeType: 'workspace',
		pinned: true, confirmations: { pin: true }, kind: 'cognition',
	});
	await env.memory.createRecord({ ...ctx }, {
		summary: '保温动态文本 S3-WARM-RECALL：发布前检查风险。', conditions: '', subject: '发布前检查', scopeType: 'workspace',
	});
	const id = await env.sessions.createConversation();
	const waitFor = async (predicate: () => boolean, limit = 8_000) => {
		for (let i = 0; i < limit; i++) {
			if (predicate()) return true;
			await new Promise<void>(resolve => setImmediate(resolve));
		}
		return predicate();
	};
	const first = await env.sessions.submit({ conversationId: id, instruction: '发布前检查风险', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(first.status, 'done', first.error);
	await waitFor(() => env.models.cacheWarmingStatus?.().phase === 'scheduled');
	assert.equal(env.models.cacheWarmingStatus?.().phase, 'scheduled');
	const deliveriesBeforeWarm = (await env.store.load(id)).runs.flatMap(run => run.deliveries ?? []).filter(item => item.kind === 'memory-v2').length;
	// 正常保温：只重放一次，不新增记忆业务交付或改写选择。
	t.mock.timers.tick(1_500);
	await waitFor(() => bodies.length >= 2 && env.models.cacheWarmingStatus?.().lastEvent?.state === 'warmed');
	assert.equal(bodies.length, 2, `应在空闲后发出一次保温请求，状态=${JSON.stringify(env.models.cacheWarmingStatus?.())}`);
	assert.equal(bodies[1]!.max_tokens, 1);
	assert.equal(env.models.cacheWarmingStatus?.().lastEvent?.state, 'warmed');
	const deliveriesAfterWarm = (await env.store.load(id)).runs.flatMap(run => run.deliveries ?? []).filter(item => item.kind === 'memory-v2').length;
	assert.equal(deliveriesAfterWarm, deliveriesBeforeWarm, '保温不累计业务交付');

	// 第二轮：排期保温后撤销任务授权 → 触发前复核失败，取消保温且不发网络请求。
	const second = await env.sessions.submit({ conversationId: id, instruction: '再次发布前检查', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(second.status, 'done', second.error);
	await waitFor(() => env.models.cacheWarmingStatus?.().phase === 'scheduled');
	assert.equal(env.models.cacheWarmingStatus?.().phase, 'scheduled');
	const deliveriesBeforeCancel = (await env.store.load(id)).runs.flatMap(run => run.deliveries ?? []).filter(item => item.kind === 'memory-v2').length;
	let prepareCalls = 0;
	// eslint-disable-next-line @typescript-eslint/unbound-method -- 保存原方法用于包装计数，稍后以原服务对象为 this 调用
	const originalPrepare = env.memory.quickPrepare;
	env.memory.quickPrepare = async (...args) => { prepareCalls += 1; return originalPrepare.apply(env.memory, args); };
	const beforeCancelSends = bodies.length;
	await env.memory.revokeAll({ actor: '' }, '保温前撤权');
	t.mock.timers.tick(1_500);
	await waitFor(() => env.models.cacheWarmingStatus?.().lastEvent?.state === 'cancelled' || bodies.length > beforeCancelSends);
	assert.equal(bodies.length, beforeCancelSends, '撤权后不得重放旧保温请求');
	assert.equal(env.models.cacheWarmingStatus?.().lastEvent?.state, 'cancelled');
	assert.equal(env.models.cacheWarmingStatus?.().lastEvent?.reason, 'permission-invalid');
	assert.equal(prepareCalls, 0, '保温复核不得重新检索或重建选择');
	const deliveriesAfterCancel = (await env.store.load(id)).runs.flatMap(run => run.deliveries ?? []).filter(item => item.kind === 'memory-v2').length;
	assert.equal(deliveriesAfterCancel, deliveriesBeforeCancel, '取消保温不产生新交付');
	void auth; void usable;
});

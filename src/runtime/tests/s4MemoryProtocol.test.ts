import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createProvider, type Api, type Model, type Provider } from '@earendil-works/pi-ai';
import * as openaiCompletions from '@earendil-works/pi-ai/api/openai-completions';
import { createModelService } from '../../communication/providers';
import { createContextBuilder } from '../../orchestration/context/contextBuilder';
import { createSessionController } from '../../orchestration/sessionController';
import { normalizeSettings } from '../../orchestration/settings/defaults';
import { createConversationStore } from '../../orchestration/storage/conversationStore';
import { openUsageLedger, usageRecord } from '../../orchestration/storage/usageLedger';
import { createMemoryV2Service } from '../../orchestration/memoryV2/service';
import { createMemoryTools } from '../../tools/memoryTools';
import { readTools } from '../../tools/readTools';
import { createToolRegistry } from '../../tools';
import { createToolExecutor } from '../../tools/executor';
import { createAgentLoop } from '../agentLoop';
import { bindAgent } from '../createAgent';
import { createModelCoordinator } from '../modelCoordinator';
import { createRunState } from '../runState';
import { createToolCoordinator } from '../toolCoordinator';
import type { CredentialStore, RuntimeLayer, Transport } from '../../types';
import { fixture } from './agentFixture';
import { pairedOpenAiCompletionsSse } from './pairedRestartFixture';
import { DEEP_SYSTEM_PROMPT } from '../../orchestration/memoryV2/toolContract';

const credentials: CredentialStore = {
	read: async () => ({ type: 'api_key', key: 'fixture-key' }),
	readSecret: async () => ({ type: 'api_key', key: 'fixture-key' }),
	list: async () => [], modify: async () => undefined, delete: async () => {},
};

const DEEP_RECEIVER = {
	providerId: 'fixture-deep', model: 'deep-model', protocol: 'openai-completions',
	baseUrl: 'https://deep.fixture.invalid/v1', fingerprint: 'fp-deep-protocol',
};
const MAIN_RECIPIENT = {
	providerId: 'fixture-main', model: 'main-model', protocol: 'openai-completions',
	baseUrl: 'https://main.fixture.invalid/v1', fingerprint: 'fp-main-protocol',
};

function provider(providerId: string, modelId: string, baseUrl: string, _capture: (body: unknown) => void): Provider {
	const model: Model<Api> = {
		id: modelId, name: modelId, provider: providerId, api: 'openai-completions', baseUrl,
		reasoning: false, input: ['text', 'image'],
		cost: { input: 2, output: 8, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000, maxTokens: 4096,
	};
	return createProvider({
		id: providerId, name: providerId, baseUrl,
		auth: { apiKey: { name: 'Key', resolve: async () => ({ auth: { apiKey: 'sk-fixture-key' } }) } },
		models: [model],
		api: { 'openai-completions': openaiCompletions },
	});
}

function wireBody(init?: RequestInit): Record<string, unknown> {
	const raw = typeof init?.body === 'string' ? init.body : init?.body instanceof Uint8Array ? Buffer.from(init.body).toString('utf8') : '{}';
	return JSON.parse(raw) as Record<string, unknown>;
}

function openAiToolSse(callId: string, name: string, input: Record<string, unknown>): Response {
	const args = JSON.stringify(input);
	const chunks = [
		{ id: 'chatcmpl-tool', object: 'chat.completion.chunk', created: 1, model: 'main-model',
			choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: callId, type: 'function', function: { name, arguments: args } }] }, finish_reason: null }] },
		{ id: 'chatcmpl-tool', object: 'chat.completion.chunk', created: 1, model: 'main-model',
			choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
			usage: { prompt_tokens: 30, completion_tokens: 5, total_tokens: 35 } },
	];
	return new Response(chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n', {
		status: 200, headers: { 'content-type': 'text/event-stream' },
	});
}

void test('S4-PROTOCOL 1：真实 OpenAI 协议主请求携带工具回执 JSON 并脱敏记录；会话只保留引用', async t => {
	const f = await fixture(t);
	await writeFile(join(f.cwd, 'note.md'), '# 笔记\n第一行\n');
	(f.app.vault as unknown as Record<string, unknown>).getFileByPath = (path: string) => existsSync(join(f.cwd, path)) ? { path } : null;
	(f.app.vault as unknown as Record<string, unknown>).read = async (file: { path: string }) => readFile(join(f.cwd, file.path), 'utf8');
	const store = createConversationStore(join(f.cwd, 'transcripts-protocol'));
	const memory = createMemoryV2Service({ vaultRoot: f.cwd, ownerContext: '', deviceBinding: '', conversations: store });
	t.after(() => memory.dispose().catch(() => undefined));
	await memory.updateLibrarySettings({ actor: '' }, { masterEnabled: true, residentBudgetTokens: 20_000, recallBudgetTokens: 20_000, recallLimit: 10 });
	const unique = '虚构协议唯一记忆文本-S4-PROTO-28YW';
	await memory.createRecord({ actor: '', entry: 'agent', workspace: { mode: 'vault', path: f.cwd }, conversationId: 'setup', taskId: 'setup', targetVersion: 'tv', recipient: MAIN_RECIPIENT },
		{ summary: `周报先列风险：${unique}`, scopeType: 'personal', confirmations: { scopeExpansion: true } });
	const bodies: Record<string, unknown>[] = [];
	let mainCalls = 0;
	const mainProvider = provider('fixture-main', 'main-model', 'https://main.fixture.invalid/v1', body => bodies.push(body as Record<string, unknown>));
	const transport: Transport = {
		fetch: async (_input, init) => {
			bodies.push(wireBody(init));
			mainCalls += 1;
			if (mainCalls === 1) return openAiToolSse('proto-search', 'SearchMemory', { query: '周报' });
			return pairedOpenAiCompletionsSse('已根据回执回答。');
		},
		configure() {}, logs: () => [],
	};
	const settings = normalizeSettings({ providerId: 'fixture-main', model: 'main-model', providerModels: { 'fixture-main': ['main-model'] } });
	settings.memoryV2 = { runtime: 'v2' };
	settings.memory = { enabled: false };
	const models = createModelService(credentials, transport, { additionalProviders: [mainProvider], promptCache: () => settings.promptCache, runtimeInstanceId: 's4-proto' });
	const registry = createToolRegistry([readTools, createMemoryTools(() => 'v2')]);
	const coordinator = createModelCoordinator(models, createContextBuilder(registry, f.app));
	const tools = createToolCoordinator(f.app, createToolExecutor(registry));
	const runtime: RuntimeLayer = { newState: createRunState, tools, models: coordinator, createAgent: bindAgent(createAgentLoop(coordinator, tools)) };
	const sessions = createSessionController(f.app, settings, runtime, store, undefined, models, undefined, undefined,
		undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, memory);
	t.after(() => sessions.dispose());
	const id = await sessions.createConversation();
	const result = await sessions.submit({ conversationId: id, instruction: '查询周报规则', refs: [] }, { approve: async () => true }, undefined, { executionMode: 'full-access' }).result;
	assert.equal(result.status, 'done', result.error);
	assert.equal(bodies.length, 2);
	const firstTools = (bodies[0]!.tools as { function?: { name?: string }; name?: string }[] | undefined) ?? [];
	const names = firstTools.map(tool => tool.function?.name ?? tool.name);
	assert.ok(names.includes('SearchMemory') && names.includes('WriteMemory'));
	const secondMessages = bodies[1]!.messages as { role: string; content: unknown; tool_call_id?: string }[];
	const toolMessage = secondMessages.find(message => message.role === 'tool');
	assert.ok(toolMessage, '第二次真实请求应携带工具回执');
	const toolContent = typeof toolMessage.content === 'string' ? toolMessage.content : JSON.stringify(toolMessage.content);
	const parsed = JSON.parse(toolContent) as { status: string; items: { text: string }[] };
	assert.equal(parsed.status, 'ok');
	assert.ok(parsed.items[0]!.text.includes(unique));
	assert.equal(toolContent.includes('<!--scribe-memory-v2:'), false, '真实协议请求不得包含内部占位标记');
	const snapshot = await store.load(id);
	assert.equal(JSON.stringify(snapshot).includes(unique), false, '会话记录与请求快照不得新增正文副本');
	const savedTool = snapshot.runs[0]!.state.messages.find(message => message.role === 'tool' && message.toolCallId === 'proto-search');
	assert.ok(savedTool?.content.startsWith('<!--scribe-memory-v2:r:'));
});

void test('S4-PROTOCOL 2：深度执行器经真实模型服务发送固定两段消息并写入月账本，不落诊断正文', async t => {
	const f = await fixture(t);
	const store = createConversationStore(join(f.cwd, 'transcripts-deep-proto'));
	const ledgerDir = await mkdtemp(join(tmpdir(), 'scribe-s4-ledger-'));
	t.after(() => rm(ledgerDir, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined));
	const ledger = openUsageLedger(ledgerDir);
	const usageEvents: import('../../types').ModelUsageEvent[] = [];
	const deepBodies: Record<string, unknown>[] = [];
	const deepProvider = provider('fixture-deep', 'deep-model', 'https://deep.fixture.invalid/v1', body => deepBodies.push(body as Record<string, unknown>));
	const transport: Transport = {
		fetch: async (_input, init) => {
			deepBodies.push(wireBody(init));
			return pairedOpenAiCompletionsSse(JSON.stringify({
				selected: [], facts: [], inferences: [], gaps: ['缺少直接依据。'], advice: '',
			}));
		},
		configure() {}, logs: () => [],
	};
	const models = createModelService(credentials, transport, {
		additionalProviders: [deepProvider],
		recordUsage: event => { usageEvents.push(event); return ledger.record(usageRecord(event)); },
		runtimeInstanceId: 's4-deep-proto',
	});
	const memory = createMemoryV2Service({
		vaultRoot: f.cwd, ownerContext: '', deviceBinding: '', conversations: store,
		deep: {
			resolveReceiver: () => DEEP_RECEIVER,
			send: (request, onUsage) => models.send(request, onUsage),
		},
	});
	t.after(() => memory.dispose().catch(() => undefined));
	await memory.updateLibrarySettings({ actor: '' }, { masterEnabled: true, deepEnabled: true, deepAuthorized: true });
	const unique = '虚构深度协议唯一文本-S4-DPROTO-55MP';
	const admin = { actor: '', entry: 'agent' as const, workspace: { mode: 'vault' as const, path: f.cwd }, conversationId: 'conv-deep-proto', taskId: 'task-deep-proto', targetVersion: 'tv', recipient: MAIN_RECIPIENT };
	await memory.createRecord(admin, { summary: `外发周报只列风险 ${unique}`, scopeType: 'personal', confirmations: { scopeExpansion: true } });
	const grant = await memory.captureGrant({ actor: '' }, {
		request: { conversationId: admin.conversationId, instruction: '核实外发周报规则', refs: [] }, entry: 'agent', capturedBy: 'submit',
		recipient: MAIN_RECIPIENT, workspace: admin.workspace, taskId: admin.taskId, targetVersion: 'tv',
		deepAuthorized: true, deepRecipient: DEEP_RECEIVER,
	});
	const result = await memory.search(admin, { mode: 'deep', query: '外发周报' }, { grant, instruction: '核实外发周报规则' });
	assert.equal(result.status, 'empty');
	assert.deepEqual(result.gaps, ['缺少直接依据。']);
	assert.equal(deepBodies.length, 1);
	const body = deepBodies[0]!;
	const messages = body.messages as { role: string; content: string }[];
	assert.equal(messages.length, 2);
	assert.equal(messages[0]!.role, 'system');
	assert.equal(messages[1]!.role, 'user');
	assert.equal(messages[0]!.content, DEEP_SYSTEM_PROMPT);
	assert.ok(!messages[1]!.content.includes('"env"'));
	assert.equal(body.temperature, 0);
	assert.equal(body.max_tokens ?? body.max_completion_tokens, 1500);
	for (let index = 0; index < 100 && usageEvents.length === 0; index++) await delay(5);
	assert.equal(usageEvents.length, 1);
	assert.equal(usageEvents[0]!.kind, 'memory-deep');
	assert.equal(usageEvents[0]!.providerId, 'fixture-deep');
	for (let index = 0; index < 100 && (await ledger.load()).length === 0; index++) await delay(5);
	const records = await ledger.load();
	assert.equal(records.length, 1);
	assert.equal(records[0]!.kind, 'memory-deep');
	assert.equal(JSON.stringify(records).includes(unique), false, '月账本不得包含记忆正文');
	// 未知费率或未报告费用不能虚报：该测试模型成本由目录计算，若服务端未报则只保留实际计量字段。
	assert.equal(typeof records[0]!.prompt, 'number');
});

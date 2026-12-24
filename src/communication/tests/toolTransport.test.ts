import assert from 'node:assert/strict';
import test from 'node:test';
import { createProvider } from '@earendil-works/pi-ai';
import * as openAI from '@earendil-works/pi-ai/api/openai-completions';
import { createModelService, toolTransportForModel } from '../providers';
import { applyAnthropicDeferredToolSearch, supportsAnthropicDeferredToolSearch } from '../anthropicToolSearch';
import { countCacheBreakpoints, extractAnthropicCacheBreakpoints } from '../prefixCache';
import type { PrefixDiagnosticHost } from '../../types';
import { prepareResponsesPrompt } from '@earendil-works/pi-ai/api/openai-responses-shared';
import type { Api, Model, TranscriptContext } from '@earendil-works/pi-ai';
import type { CredentialStore, Message, ToolSpec } from '../../types';

const credentials: CredentialStore = {
	read: async () => ({ type: 'api_key', key: 'fixture-key' }),
	readSecret: async () => ({ type: 'api_key', key: 'fixture-key' }),
	list: async () => [], modify: async () => undefined, delete: async () => {},
};

const initialTool: ToolSpec = {
	name: 'Read', description: 'Read a fixture note',
	inputSchema: { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'], additionalProperties: false },
};
const addedTool: ToolSpec = {
	name: 'TaskCreate', description: 'Create a fixture task',
	inputSchema: { type: 'object', properties: { subject: { type: 'string' } }, required: ['subject'], additionalProperties: false },
};
const searchTool: ToolSpec = {
	name: 'search_tools', description: 'Search fixture tools',
	inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'], additionalProperties: false },
};
const listSkillsTool: ToolSpec = {
	name: 'list_skills', description: 'List fixture skills',
	inputSchema: { type: 'object', properties: {}, additionalProperties: false },
};

function toolResultBlock(body: Record<string, unknown>, id: string) {
	const messages = body.messages as Array<{ content?: unknown }> | undefined;
	for (const message of messages ?? []) {
		if (!Array.isArray(message.content)) continue;
		for (const block of message.content as Array<Record<string, unknown>>) {
			if (block.type === 'tool_result' && block.tool_use_id === id) return block;
		}
	}
	return undefined;
}

function searchMessages(content: string, options: { isError?: boolean } = {}): Message[] {
	return [
		{ role: 'user', content: '先找工具。' },
		{ role: 'assistant', content: '', toolCalls: [{ id: 'search-1', name: 'search_tools', input: { query: 'TaskCreate' } }] },
		{ role: 'tool', toolCallId: 'search-1', toolName: 'search_tools', content, ...(options.isError && { isError: true }) },
		{ role: 'user', content: '继续。' },
	];
}

function responsesSse(): string {
	const events = [
		{ type: 'response.created', response: { id: 'resp_fixture' } },
		{ type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'msg_fixture', role: 'assistant', content: [] } },
		{ type: 'response.output_text.delta', output_index: 0, content_index: 0, item_id: 'msg_fixture', delta: 'ok' },
		{ type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'msg_fixture', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'ok' }] } },
		{ type: 'response.completed', response: { id: 'resp_fixture', status: 'completed', output: [{ type: 'message', id: 'msg_fixture', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'ok' }] }], usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } } },
	];
	return events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');
}

function anthropicSse(text: string): string {
	const events = [
		{ type: 'message_start', message: { id: 'msg_fixture', type: 'message', role: 'assistant', model: 'claude', content: [],
			stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } },
		{ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
		{ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
		{ type: 'content_block_stop', index: 0 },
		{ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 2 } },
		{ type: 'message_stop' },
	];
	return events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');
}

function chatSse(text: string): string {
	const chunk = { id: 'chat_fixture', object: 'chat.completion.chunk', created: 1, model: 'fixture',
		choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: 'stop' }] };
	return `data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`;
}

void test('声明方式按最终模型 compat 能力选择，不按服务商名字推断', () => {
	const service = createModelService(credentials, { configure() {}, logs: () => [], fetch: () => Promise.reject(new Error('unused')) },
		{ customProviders: () => [{ id: 'custom', label: 'Custom', baseUrl: 'https://fixture.test/v1',
			protocol: 'openai-completions', models: ['kimi-k3'] }] });
	assert.equal(service.toolTransport?.({ providerId: 'openai', model: 'gpt-5.6-luna' }), 'native-changes');
	assert.equal(service.toolTransport?.({ providerId: 'anthropic', model: 'claude-sonnet-5-5' }), 'native-changes');
	assert.equal(service.toolTransport?.({ providerId: 'moonshotai', model: 'kimi-k3' }), 'native-additions');
	assert.equal(service.toolTransport?.({ providerId: 'fireworks', model: 'accounts/fireworks/models/kimi-k3' }), 'native-additions');
	assert.equal(service.toolTransport?.({ providerId: 'openai', model: 'gpt-5.2' }), 'flat');
	assert.equal(service.toolTransport?.({ providerId: 'openai', model: 'gpt-5.4' }), 'native-additions');
	assert.equal(service.toolTransport?.({ providerId: 'openai', model: 'gpt-5.5' }), 'native-additions');
	// SDK 没有 mid 会把变更折回首部，实际走普通顶层清单。
	assert.equal(service.toolTransport?.({ providerId: 'openai', model: 'gpt-5.4-nano' }), 'flat');
	assert.equal(service.toolTransport?.({ providerId: 'anthropic', model: 'claude-sonnet-4-6' }), 'native-deferred');
	assert.equal(service.toolTransport?.({ providerId: 'anthropic', model: 'claude-haiku-4-5' }), 'native-deferred');
	assert.equal(service.toolTransport?.({ providerId: 'anthropic', model: 'claude-opus-4-8' }), 'native-changes');
	// 自建服务商没有模型 compat，即使型号叫 kimi-k3 也不能假定支持增量声明。
	assert.equal(service.toolTransport?.({ providerId: 'custom', model: 'kimi-k3' }), 'flat');
});

void test('Anthropic 原生工具变更事件写入 transcript，初始声明保持在顶层', async () => {
	let body: Record<string, unknown> = {};
	const service = createModelService(credentials, {
		configure() {}, logs: () => [],
		async fetch(input, init) {
			body = await new Request(input, init).json() as Record<string, unknown>;
			return new Response(anthropicSse('ok'), { headers: { 'content-type': 'text/event-stream' } });
		},
	});
	await service.send({
		providerId: 'anthropic', model: 'claude-sonnet-5-5', system: 'System prompt', tools: [initialTool],
		messages: [
			{ role: 'user', content: 'Do the task.' },
			{ role: 'system', content: '', toolsAdded: [addedTool] },
			{ role: 'assistant', content: 'Working.' },
			{ role: 'user', content: 'Continue.' },
		],
	});
	const tools = body.tools as Array<{ name?: string; type?: string }>;
	assert.equal(tools.some((tool) => tool.name === 'Read'), true);
	assert.equal(tools.some((tool) => tool.name === 'TaskCreate'), false, '新工具不进入固定的顶层声明');
	const messages = JSON.stringify(body.messages);
	assert.match(messages, /"type":"tool_addition"/u);
	assert.match(messages, /TaskCreate/u);
});

void test('Kimi 兼容协议用对话中系统消息携带新增工具定义', async () => {
	let body: Record<string, unknown> = {};
	const service = createModelService(credentials, {
		configure() {}, logs: () => [],
		async fetch(input, init) {
			body = await new Request(input, init).json() as Record<string, unknown>;
			return new Response(chatSse('ok'), { headers: { 'content-type': 'text/event-stream' } });
		},
	});
	await service.send({
		providerId: 'moonshotai', model: 'kimi-k3', system: 'System prompt', tools: [initialTool],
		messages: [
			{ role: 'user', content: 'Do the task.' },
			{ role: 'system', content: '', toolsAdded: [addedTool] },
			{ role: 'assistant', content: 'Working.' },
			{ role: 'user', content: 'Continue.' },
		],
	});
	const tools = body.tools as Array<{ function?: { name?: string } }>;
	assert.equal(tools.some((tool) => tool.function?.name === 'Read'), true);
	assert.equal(tools.some((tool) => tool.function?.name === 'TaskCreate'), false, '新工具不进入顶层首配');
	const messages = body.messages as Array<{ role?: string; tools?: Array<{ function?: { name?: string } }> }>;
	const anchor = messages.find((message) => message.role === 'system' && message.tools?.some((tool) => tool.function?.name === 'TaskCreate'));
	assert.ok(anchor, '应发出携带 tools 的系统消息作为增量声明');
	const anchorIndex = messages.indexOf(anchor);
	const userIndex = messages.findIndex((message) => message.role === 'user');
	assert.ok(anchorIndex > userIndex, '增量声明应位于首次发现后的消息边界');
});

void test('OpenAI Responses 原生附加工具事件按消息边界进入输入，不改顶层声明', async () => {
	let body: Record<string, unknown> = {};
	const events = [
		{ type: 'response.created', response: { id: 'resp_fixture' } },
		{ type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'msg_fixture', role: 'assistant', content: [] } },
		{ type: 'response.output_text.delta', output_index: 0, content_index: 0, item_id: 'msg_fixture', delta: 'ok' },
		{ type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'msg_fixture', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'ok' }] } },
		{ type: 'response.completed', response: { id: 'resp_fixture', status: 'completed', output: [{ type: 'message', id: 'msg_fixture', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'ok' }] }], usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } } },
	];
	const service = createModelService(credentials, {
		configure() {}, logs: () => [],
		async fetch(input, init) {
			body = await new Request(input, init).json() as Record<string, unknown>;
			return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''),
				{ headers: { 'content-type': 'text/event-stream' } });
		},
	});
	await service.send({
		providerId: 'openai', model: 'gpt-5.6-luna', system: 'System prompt', tools: [initialTool],
		messages: [
			{ role: 'user', content: 'Do the task.' },
			{ role: 'system', content: '', toolsAdded: [addedTool] },
			{ role: 'assistant', content: 'Working.' },
			{ role: 'user', content: 'Continue.' },
		],
	});
	assert.equal(body.tools, undefined, 'updated Responses 传输不发送会变化的顶层工具表');
	const input = body.input as Array<Record<string, unknown>>;
	const batches = input.filter((item) => item.type === 'additional_tools');
	const toolNames = (item: Record<string, unknown>) => (item.tools as Array<{ name?: string }>).map((tool) => tool.name);
	assert.deepEqual(toolNames(batches[0]!), ['Read']);
	assert.deepEqual(toolNames(batches[1]!), ['TaskCreate']);
	const addedAt = input.indexOf(batches[1]!);
	const userAt = input.findIndex((item) => item.role === 'user');
	assert.ok(addedAt > userAt, '新增工具事件位于首次发现后的消息边界');
});


void test('Responses supportsToolSearch 单独按增量追加能力分流，并核对实际转换分支', () => {
	const base = {
		id: 'fixture-responses', name: 'Fixture', provider: 'openai', api: 'openai-responses',
		baseUrl: 'https://fixture.test/v1', input: ['text'], reasoning: false,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128_000, maxTokens: 4_096,
	} as Model<Api>;
	const toolSearchOnly = { ...base, compat: { supportsToolSearch: true } };
	assert.equal(toolTransportForModel(toolSearchOnly), 'native-additions');
	assert.equal(toolTransportForModel({ ...base, compat: { supportsAdditionalTools: true } }), 'flat');
	assert.equal(toolTransportForModel({ ...base, compat: { supportsMidConvoSystemMessages: true, supportsAdditionalTools: true } }), 'native-changes');

	const read = { name: 'Read', description: 'Read fixture', parameters: { type: 'object' } };
	const task = { name: 'TaskCreate', description: 'Create fixture task', parameters: { type: 'object' } };
	const context = {
		messages: [
			{ role: 'system', content: 'System prompt', toolsAdded: [read], timestamp: 0 },
			{ role: 'user', content: 'Do the task.', timestamp: 1 },
			{ role: 'system', content: '', toolsAdded: [task], timestamp: 2 },
		],
	} as unknown as TranscriptContext;
	const incremental = prepareResponsesPrompt({ ...base, compat: { supportsToolSearch: true, supportsMidConvoSystemMessages: true } },
		context, new Set(), { supportsToolSearch: true, supportsMidConvoSystemMessages: true, supportsAdditionalTools: false });
	assert.deepEqual(incremental.requestTools.map((tool) => ('name' in tool ? tool.name : undefined)), ['Read']);
	const serialized = JSON.stringify(incremental.input);
	assert.match(serialized, /"type":"tool_search_call"/u);
	assert.match(serialized, /"type":"tool_search_output"/u);
	assert.match(serialized, /TaskCreate/u);

	// 没有 midConvoSystemMessages 时 SDK 会把系统消息折叠到首部，工具状态仍然完整。
	const collapsed = prepareResponsesPrompt(toolSearchOnly, context, new Set(), { supportsToolSearch: true });
	assert.deepEqual(collapsed.requestTools.map((tool) => ('name' in tool ? tool.name : undefined)), ['Read', 'TaskCreate']);
	assert.doesNotMatch(JSON.stringify(collapsed.input), /tool_search_call/u);
});

void test('官方 GPT-5.4/5.5 用补足后的同一兼容能力发出原生工具搜索载荷', async () => {
	const bodies: Array<Record<string, unknown>> = [];
	const service = createModelService(credentials, {
		configure() {}, logs: () => [],
		async fetch(input, init) {
			const request = new Request(input, init);
			bodies.push(await request.json() as Record<string, unknown>);
			return new Response(responsesSse(), { headers: { 'content-type': 'text/event-stream' } });
		},
	});
	for (const model of ['gpt-5.4', 'gpt-5.5']) {
		assert.equal(service.toolTransport?.({ providerId: 'openai', model }), 'native-additions');
		await service.send({
			providerId: 'openai', model, system: 'System prompt', tools: [initialTool],
			messages: [
				{ role: 'user', content: 'Do the task.' },
				{ role: 'system', content: '', toolsAdded: [addedTool] },
				{ role: 'assistant', content: 'Working.' },
				{ role: 'user', content: 'Continue.' },
			],
		});
	}
	assert.equal(service.toolTransport?.({ providerId: 'openai', model: 'gpt-5.2' }), 'flat');
	await service.send({
		providerId: 'openai', model: 'gpt-5.2', system: 'System prompt', tools: [initialTool],
		messages: [
			{ role: 'user', content: 'Do the task.' },
			{ role: 'system', content: '', toolsAdded: [addedTool] },
			{ role: 'assistant', content: 'Working.' },
			{ role: 'user', content: 'Continue.' },
		],
	});
	assert.equal(bodies.length, 3);
	for (const body of bodies.slice(0, 2)) {
		const tools = body.tools as Array<{ name?: string; defer_loading?: boolean }> | undefined;
		assert.deepEqual(tools?.map((tool) => tool.name), ['Read']);
		const input = body.input as Array<{ type?: string; call_id?: string; tools?: Array<{ name?: string; defer_loading?: boolean }> }>;
		assert.equal(input.some((item) => item.type === 'additional_tools'), false);
		const call = input.find((item) => item.type === 'tool_search_call');
		const output = input.find((item) => item.type === 'tool_search_output');
		assert.ok(call && output);
		assert.equal(call.call_id, output.call_id);
		assert.deepEqual(output.tools?.map((tool) => tool.name), ['TaskCreate']);
		assert.equal(output.tools?.[0]?.defer_loading, true);
	}
	const oldBody = bodies[2]!;
	assert.deepEqual((oldBody.tools as Array<{ name?: string }>).map((tool) => tool.name), ['Read', 'TaskCreate']);
	assert.doesNotMatch(JSON.stringify(oldBody), /tool_search_call|tool_search_output|additional_tools/u);
});

void test('改写内置服务商 base URL 后撤销未确认增量能力，仍发送普通独立工具清单', async () => {
	const bodies: Array<{ url: string; body: Record<string, unknown> }> = [];
	const service = createModelService(credentials, {
		configure() {}, logs: () => [],
		async fetch(input, init) {
			const request = new Request(input, init);
			bodies.push({ url: request.url, body: await request.json() as Record<string, unknown> });
			const sse = request.url.includes('/chat/completions') ? chatSse('ok')
				: request.url.includes('/messages') ? anthropicSse('ok') : responsesSse();
			return new Response(sse, { headers: { 'content-type': 'text/event-stream' } });
		},
	}, { baseUrls: () => ({
		openai: 'https://mirror.openai.example/v1',
		anthropic: 'https://mirror.anthropic.example/v1',
		moonshotai: 'https://mirror.moonshot.example/v1',
	}) });
	for (const [providerId, model] of [
		['openai', 'gpt-5.6-luna'], ['openai', 'gpt-5.5'], ['openai', 'gpt-5.4'],
		['anthropic', 'claude-opus-4-8'], ['anthropic', 'claude-sonnet-4-6'], ['moonshotai', 'kimi-k3'],
	] as const) {
		assert.equal(service.toolTransport?.({ providerId, model }), 'flat', `${providerId}/${model}`);
	}
	const discoveryMessages: Message[] = [
		{ role: 'user', content: 'Do the task.' },
		{ role: 'system', content: '', toolsAdded: [addedTool] },
		{ role: 'assistant', content: 'Working.' },
		{ role: 'user', content: 'Continue.' },
	];
	await service.send({ providerId: 'openai', model: 'gpt-5.6-luna', system: 'System prompt', tools: [initialTool], messages: discoveryMessages });
	await service.send({ providerId: 'anthropic', model: 'claude-opus-4-8', system: 'System prompt', tools: [initialTool], messages: discoveryMessages });
	await service.send({ providerId: 'anthropic', model: 'claude-sonnet-4-6', system: 'System prompt',
		tools: [initialTool, addedTool, searchTool],
		messages: searchMessages(JSON.stringify({ tools: [{ name: 'TaskCreate', direct: true }] })),
		toolSearchDeferred: ['TaskCreate'] });
	await service.send({ providerId: 'moonshotai', model: 'kimi-k3', system: 'System prompt', tools: [initialTool], messages: discoveryMessages });
	assert.equal(bodies.length, 4);

	const openaiTools = bodies[0]!.body.tools as Array<{ name?: string }> | undefined;
	assert.deepEqual(openaiTools?.map((tool) => tool.name), ['Read', 'TaskCreate']);
	assert.doesNotMatch(JSON.stringify(bodies[0]!.body), /additional_tools|tool_search_call|tool_search_output/u);

	const opusTools = bodies[1]!.body.tools as Array<{ name?: string; defer_loading?: boolean }> | undefined;
	assert.deepEqual(opusTools?.map((tool) => tool.name), ['Read', 'TaskCreate']);
	assert.equal(opusTools?.some((tool) => tool.defer_loading), false);
	assert.doesNotMatch(JSON.stringify(bodies[1]!.body.messages), /tool_addition|tool_reference|defer_loading/u);

	const sonnetTools = bodies[2]!.body.tools as Array<{ name?: string; defer_loading?: boolean }> | undefined;
	assert.deepEqual(sonnetTools?.map((tool) => tool.name), ['Read', 'TaskCreate', 'search_tools']);
	assert.equal(sonnetTools?.some((tool) => tool.defer_loading), false);
	const sonnetResult = toolResultBlock(bodies[2]!.body, 'search-1');
	assert.ok(sonnetResult);
	assert.doesNotMatch(JSON.stringify(sonnetResult.content), /tool_reference/u);

	const kimiTools = bodies[3]!.body.tools as Array<{ function?: { name?: string } }> | undefined;
	assert.deepEqual(kimiTools?.map((tool) => tool.function?.name), ['Read', 'TaskCreate']);
	const kimiMessages = bodies[3]!.body.messages as Array<{ role?: string; tools?: unknown }>;
	assert.equal(kimiMessages.some((message) => message.role === 'system' && message.tools), false);
});

void test('自建 cloneFrom 服务商保留非工具兼容项但关闭增量工具声明', async () => {
	const bodies: Array<Record<string, unknown>> = [];
	const provider = createProvider({
		id: 'cloned-kimi', name: 'Cloned Kimi', baseUrl: 'https://clone.example/v1',
		auth: { apiKey: { name: 'Clone key', resolve: async ({ credential }) => ({ auth: { apiKey: credential?.key } }) } },
		models: [{
			id: 'kimi-k3', name: 'Kimi K3', provider: 'cloned-kimi', baseUrl: 'https://clone.example/v1',
			api: 'openai-completions', reasoning: false, input: ['text'],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128_000, maxTokens: 4_096,
			compat: {
				supportsStore: true, supportsStrictMode: false, maxTokensField: 'max_tokens',
				thinkingFormat: 'openai', requiresReasoningContentOnAssistantMessages: true,
				supportsMidConvoSystemMessages: true, supportsMidConvoToolAdditions: true,
			},
		}],
		api: openAI,
	});
	const service = createModelService(credentials, {
		configure() {}, logs: () => [],
		async fetch(input, init) {
			const request = new Request(input, init);
			bodies.push(await request.json() as Record<string, unknown>);
			return new Response(chatSse('ok'), { headers: { 'content-type': 'text/event-stream' } });
		},
	}, { additionalProviders: [provider] });
	assert.equal(service.toolTransport?.({ providerId: 'cloned-kimi', model: 'kimi-k3' }), 'flat');
	await service.send({
		providerId: 'cloned-kimi', model: 'kimi-k3', system: 'System prompt', tools: [initialTool], maxTokens: 1234,
		messages: [
			{ role: 'user', content: 'Do the task.' },
			{ role: 'system', content: '', toolsAdded: [addedTool] },
			{ role: 'assistant', content: 'Working.' },
			{ role: 'user', content: 'Continue.' },
		],
	});
	const body = bodies[0]!;
	const tools = body.tools as Array<{ function?: { name?: string } }> | undefined;
	assert.deepEqual(tools?.map((tool) => tool.function?.name), ['Read', 'TaskCreate']);
	assert.equal(body.max_tokens, 1234);
	assert.equal(body.store, false);
	const messages = body.messages as Array<{ role?: string; tools?: unknown }>;
	assert.equal(messages.some((message) => message.role === 'system' && message.tools), false);
});

void test('Claude Sonnet 4.6/Haiku 4.5 将新增搜索命中改为延迟声明并追加工具引用', async () => {
	const bodies: Array<{ model: string; body: Record<string, unknown> }> = [];
	const service = createModelService(credentials, {
		configure() {}, logs: () => [],
		async fetch(input, init) {
			const request = new Request(input, init);
			bodies.push({ model: request.url, body: await request.json() as Record<string, unknown> });
			return new Response(anthropicSse('ok'), { headers: { 'content-type': 'text/event-stream' } });
		},
	});
	for (const model of ['claude-sonnet-4-6', 'claude-haiku-4-5']) {
		await service.send({
			providerId: 'anthropic', model, system: 'System prompt', tools: [initialTool, addedTool, searchTool],
			messages: searchMessages(JSON.stringify({ tools: [{ name: 'TaskCreate', direct: true }], offset: 0, nextOffset: 5 })),
			toolSearchDeferred: ['TaskCreate'],
		});
	}
	assert.equal(bodies.length, 2);
	for (const { body } of bodies) {
		const tools = body.tools as Array<{ name?: string; defer_loading?: boolean }>;
		assert.equal(tools.find((tool) => tool.name === 'TaskCreate')?.defer_loading, true);
		assert.equal(tools.find((tool) => tool.name === 'Read')?.defer_loading, undefined);
		assert.equal(tools.find((tool) => tool.name === 'search_tools')?.defer_loading, undefined);
		const result = toolResultBlock(body, 'search-1');
		assert.ok(result);
		const blocks = result.content as Array<Record<string, unknown>>;
		assert.ok(Array.isArray(blocks));
		assert.match(blocks.filter((block) => block.type === 'text').map((block) => block.text).join('\n'), /"nextOffset":5/u);
		assert.deepEqual(blocks.at(-1), { type: 'tool_reference', tool_name: 'TaskCreate' });
	}
});

void test('旧版 Claude 再次搜索初始工具仍不变，且只引用窗口新增的直接命中', async () => {
	let body: Record<string, unknown> = {};
	const service = createModelService(credentials, {
		configure() {}, logs: () => [],
		async fetch(input, init) {
			body = await new Request(input, init).json() as Record<string, unknown>;
			return new Response(anthropicSse('ok'), { headers: { 'content-type': 'text/event-stream' } });
		},
	});
	const messages: Message[] = [
		{ role: 'user', content: '先找工具。' },
		{ role: 'assistant', content: '', toolCalls: [{ id: 'search-new', name: 'search_tools', input: { query: '任务' } }] },
		{ role: 'tool', toolCallId: 'search-new', toolName: 'search_tools',
			content: JSON.stringify({ tools: [{ name: 'TaskCreate', direct: true }, { name: 'list_skills', direct: false }] }) },
		{ role: 'assistant', content: '', toolCalls: [{ id: 'search-read', name: 'search_tools', input: { query: 'Read' } }] },
		{ role: 'tool', toolCallId: 'search-read', toolName: 'search_tools',
			content: JSON.stringify({ tools: [{ name: 'Read', direct: true }] }) },
		{ role: 'user', content: '继续。' },
	];
	await service.send({
		providerId: 'anthropic', model: 'claude-sonnet-4-6', system: 'System prompt',
		tools: [initialTool, addedTool, listSkillsTool, searchTool], messages,
		toolSearchDeferred: ['TaskCreate', 'list_skills'],
	});
	const tools = body.tools as Array<{ name?: string; defer_loading?: boolean }>;
	assert.equal(tools.find((tool) => tool.name === 'TaskCreate')?.defer_loading, true);
	assert.equal(tools.find((tool) => tool.name === 'Read')?.defer_loading, undefined);
	assert.equal(tools.find((tool) => tool.name === 'list_skills')?.defer_loading, undefined);
	const freshResult = toolResultBlock(body, 'search-new');
	const readResult = toolResultBlock(body, 'search-read');
	assert.ok(freshResult && readResult);
	const freshRefs = (freshResult.content as Array<Record<string, unknown>>).filter((block) => block.type === 'tool_reference');
	assert.deepEqual(freshRefs, [{ type: 'tool_reference', tool_name: 'TaskCreate' }]);
	// 未命中延期名单的回执保持原样（字符串形式没有追加任何引用块）。
	assert.equal(Array.isArray(readResult.content), false);
	assert.doesNotMatch(JSON.stringify(readResult.content), /tool_reference/u);
});

void test('旧版 Claude 延期名单为空时旧搜索回执不会重新延期首批', async () => {
	let body: Record<string, unknown> = {};
	const service = createModelService(credentials, {
		configure() {}, logs: () => [],
		async fetch(input, init) {
			body = await new Request(input, init).json() as Record<string, unknown>;
			return new Response(anthropicSse('ok'), { headers: { 'content-type': 'text/event-stream' } });
		},
	});
	await service.send({
		providerId: 'anthropic', model: 'claude-sonnet-4-6', system: 'System prompt',
		tools: [initialTool, addedTool, searchTool],
		messages: searchMessages(JSON.stringify({ tools: [{ name: 'TaskCreate', direct: true }] })),
		toolSearchDeferred: [],
	});
	const tools = body.tools as Array<{ name?: string; defer_loading?: boolean }>;
	assert.equal(tools.some((tool) => tool.defer_loading), false);
	const result = toolResultBlock(body, 'search-1');
	assert.ok(result);
	assert.doesNotMatch(JSON.stringify(result.content), /tool_reference/u);
});

void test('旧版 Claude 保留回执原文、分页和审批字段，并过滤非直接命中与错误回执', () => {
	const blocks = [
		{ type: 'text', text: JSON.stringify({ tools: [{ name: 'TaskCreate', direct: true }, { name: 'list_skills', direct: false }], offset: 0, nextOffset: 5 }), cache_control: { type: 'ephemeral' } },
		{ type: 'text', text: '分页：下一页 offset=5' },
		{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA==' } },
	];
	const payload = {
		tools: [{ name: 'Read' }, { name: 'TaskCreate' }, { name: 'list_skills' }],
		messages: [
			{ role: 'assistant', content: [{ type: 'tool_use', id: 'search-1', name: 'search_tools', input: {} }] },
			{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'search-1', is_error: false, approval: 'approved', content: blocks }] },
		],
	};
	const applied = applyAnthropicDeferredToolSearch(payload, new Set(['TaskCreate', 'list_skills'])) as typeof payload;
	assert.notEqual(applied, payload);
	const tools = applied.tools as Array<{ name?: string; defer_loading?: boolean }>;
	assert.equal(tools.find((tool) => tool.name === 'TaskCreate')?.defer_loading, true);
	assert.equal(tools.find((tool) => tool.name === 'Read')?.defer_loading, undefined);
	assert.equal(tools.find((tool) => tool.name === 'list_skills')?.defer_loading, undefined);
	const result = toolResultBlock(applied, 'search-1');
	assert.ok(result);
	assert.equal(result.is_error, false);
	assert.equal(result.approval, 'approved');
	const nextBlocks = result.content as Array<Record<string, unknown>>;
	assert.deepEqual(nextBlocks.slice(0, blocks.length), blocks);
	assert.deepEqual(nextBlocks[blocks.length], { type: 'tool_reference', tool_name: 'TaskCreate' });
	assert.equal((payload.tools[1] as { defer_loading?: boolean }).defer_loading, undefined);

	for (const result of [
		{ content: JSON.stringify({ tools: [{ name: 'TaskCreate', direct: false }] }) },
		{ content: JSON.stringify({ tools: [{ name: 'TaskCreate' }] }) },
		{ content: JSON.stringify({ tools: [{ name: 'TaskCreate', direct: true }] }), is_error: true },
	]) {
		const blocked = {
			tools: [{ name: 'Read' }, { name: 'TaskCreate' }],
			messages: [
				{ role: 'assistant', content: [{ type: 'tool_use', id: 'search-1', name: 'search_tools', input: {} }] },
				{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'search-1', ...result }] },
			],
		};
		assert.equal(applyAnthropicDeferredToolSearch(blocked, new Set(['TaskCreate'])), blocked);
	}
	assert.equal(applyAnthropicDeferredToolSearch(payload, new Set()), payload);
});

void test('Claude Opus 4.8 优先使用 SDK 原生工具变更，不叠加延迟搜索标记', async () => {
	let body: Record<string, unknown> = {};
	const service = createModelService(credentials, {
		configure() {}, logs: () => [],
		async fetch(input, init) {
			body = await new Request(input, init).json() as Record<string, unknown>;
			return new Response(anthropicSse('ok'), { headers: { 'content-type': 'text/event-stream' } });
		},
	});
	assert.equal(service.toolTransport?.({ providerId: 'anthropic', model: 'claude-opus-4-8' }), 'native-changes');
	await service.send({
		providerId: 'anthropic', model: 'claude-opus-4-8', system: 'System prompt', tools: [initialTool],
		messages: [
			{ role: 'user', content: 'Do the task.' },
			{ role: 'system', content: '', toolsAdded: [addedTool] },
			{ role: 'assistant', content: 'Working.' },
			{ role: 'user', content: 'Continue.' },
		],
		toolSearchDeferred: ['TaskCreate'],
	});
	const tools = body.tools as Array<{ name?: string; defer_loading?: boolean }>;
	const declared = tools.filter((tool) => tool.name !== '__pi_deferred_placeholder__');
	assert.deepEqual(declared.map((tool) => tool.name), ['Read']);
	assert.equal(declared.some((tool) => tool.defer_loading), false);
	const messages = JSON.stringify(body.messages);
	assert.match(messages, /"type":"tool_addition"/u);
	assert.doesNotMatch(messages, /tool_reference|defer_loading/u);
});

void test('较旧 Claude 型号与自建或跨协议兼容路由不启用延迟搜索', async () => {
	assert.equal(supportsAnthropicDeferredToolSearch('claude-sonnet-4-6', {}), true);
	assert.equal(supportsAnthropicDeferredToolSearch('claude-haiku-4-5-20251001', { supportsStrictTools: true }), true);
	assert.equal(supportsAnthropicDeferredToolSearch('claude-sonnet-4-0', {}), false);
	assert.equal(supportsAnthropicDeferredToolSearch('claude-3-7-sonnet-20250219', {}), false);
	assert.equal(supportsAnthropicDeferredToolSearch('claude-sonnet-4-6', {
		supportsMidConvoSystemMessages: true, supportsMidConvoToolChanges: true,
	}), false);

	let oldBody: Record<string, unknown> = {};
	const oldService = createModelService(credentials, {
		configure() {}, logs: () => [],
		async fetch(input, init) {
			oldBody = await new Request(input, init).json() as Record<string, unknown>;
			return new Response(anthropicSse('ok'), { headers: { 'content-type': 'text/event-stream' } });
		},
	});
	assert.equal(oldService.toolTransport?.({ providerId: 'anthropic', model: 'claude-sonnet-4-0' }), 'flat');
	await oldService.send({
		providerId: 'anthropic', model: 'claude-sonnet-4-0', system: 'System prompt',
		tools: [initialTool, addedTool, searchTool],
		messages: searchMessages(JSON.stringify({ tools: [{ name: 'TaskCreate', direct: true }] })),
		toolSearchDeferred: ['TaskCreate'],
	});
	const oldTools = oldBody.tools as Array<{ name?: string; defer_loading?: boolean }>;
	assert.equal(oldTools.some((tool) => tool.defer_loading), false);
	const oldResult = toolResultBlock(oldBody, 'search-1');
	assert.ok(oldResult);
	assert.doesNotMatch(JSON.stringify(oldResult.content), /tool_reference/u);

	let compatBody: Record<string, unknown> = {};
	const compatService = createModelService(credentials, {
		configure() {}, logs: () => [],
		async fetch(input, init) {
			compatBody = await new Request(input, init).json() as Record<string, unknown>;
			return new Response(anthropicSse('ok'), { headers: { 'content-type': 'text/event-stream' } });
		},
	}, { customProviders: () => [{ id: 'compat-anthropic', label: 'Compat Anthropic',
		baseUrl: 'https://compat.example/v1', protocol: 'anthropic-messages', models: ['claude-sonnet-4-6'] }] });
	assert.equal(compatService.toolTransport?.({ providerId: 'compat-anthropic', model: 'claude-sonnet-4-6' }), 'flat');
	await compatService.send({
		providerId: 'compat-anthropic', model: 'claude-sonnet-4-6', system: 'System prompt',
		tools: [initialTool, addedTool, searchTool],
		messages: searchMessages(JSON.stringify({ tools: [{ name: 'TaskCreate', direct: true }] })),
		toolSearchDeferred: ['TaskCreate'],
	});
	const compatTools = compatBody.tools as Array<{ name?: string; defer_loading?: boolean }>;
	assert.equal(compatTools.some((tool) => tool.defer_loading), false);
	const compatResult = toolResultBlock(compatBody, 'search-1');
	assert.ok(compatResult);
	assert.doesNotMatch(JSON.stringify(compatResult.content), /tool_reference/u);

	const crossService = createModelService(credentials, {
		configure() {}, logs: () => [], fetch: () => Promise.reject(new Error('unused')),
	}, { protocols: () => ({ anthropic: 'openai-completions' }) });
	assert.equal(crossService.toolTransport?.({ providerId: 'anthropic', model: 'claude-sonnet-4-6' }), 'flat');
});

void test('Claude 延迟工具与工具缓存断点冲突：搜索追加、重复搜索、重启、压缩与关闭缓存均保持合法', async () => {
	type ToolBody = { name?: string; defer_loading?: boolean; cache_control?: { type?: string; ttl?: string } };
	const bodies: Array<Record<string, unknown>> = [];
	let retention: 'short' | 'long' | 'none' = 'short';
	const service = () => createModelService(credentials, {
		configure() {}, logs: () => [],
		async fetch(input, init) {
			bodies.push(await new Request(input, init).json() as Record<string, unknown>);
			return new Response(anthropicSse('ok'), { headers: { 'content-type': 'text/event-stream' } });
		},
	}, { promptCache: () => ({ retention }) });
	const tools = [initialTool, searchTool, addedTool, listSkillsTool];
	const firstSearch: Message[] = [
		{ role: 'user', content: '先找工具。' },
		{ role: 'assistant', content: '', toolCalls: [{ id: 'search-1', name: 'search_tools', input: { query: 'TaskCreate list_skills' } }] },
		{ role: 'tool', toolCallId: 'search-1', toolName: 'search_tools',
			content: JSON.stringify({ tools: [{ name: 'TaskCreate', direct: true }, { name: 'list_skills', direct: true }], offset: 0, nextOffset: 5 }) },
	];
	const repeated: Message[] = [
		...firstSearch,
		{ role: 'assistant', content: '', toolCalls: [{ id: 'search-2', name: 'search_tools', input: { query: 'TaskCreate' } }] },
		{ role: 'tool', toolCallId: 'search-2', toolName: 'search_tools', content: JSON.stringify({ tools: [{ name: 'TaskCreate', direct: true }] }) },
		{ role: 'user', content: '继续。' },
	];
	const send = async (target: ReturnType<typeof service>, messages: Message[], deferred: string[] | undefined, model = 'claude-sonnet-4-6') => {
		bodies.length = 0;
		await target.send({ providerId: 'anthropic', model, system: 'System prompt', tools, messages,
			...(deferred !== undefined && { toolSearchDeferred: deferred }) });
		return bodies[0]!;
	};
	const assertLegal = (body: Record<string, unknown>, options: { expectMarker: boolean; ttl?: string }) => {
		const list = body.tools as ToolBody[];
		assert.deepEqual(list.map((tool) => tool.name), ['Read', 'search_tools', 'TaskCreate', 'list_skills'], '工具顺序保持不变');
		for (const tool of list) {
			if (tool.defer_loading === true) assert.equal(tool.cache_control, undefined, '延迟声明不能同时带 cache_control');
		}
		assert.equal(list.find((tool) => tool.name === 'TaskCreate')?.defer_loading, true);
		assert.equal(list.find((tool) => tool.name === 'list_skills')?.defer_loading, true);
		const marker = list.find((tool) => tool.name === 'search_tools')?.cache_control;
		if (options.expectMarker) {
			assert.deepEqual(marker, { type: 'ephemeral', ...(options.ttl && { ttl: options.ttl }) }, '工具断点落在最后一个稳定非延迟工具上并保持档位');
		} else {
			assert.equal(list.some((tool) => tool.cache_control !== undefined), false, '关闭缓存时不产生任何工具缓存标记');
			assert.equal(Array.isArray(body.system) && (body.system as Array<Record<string, unknown>>).some((block) => block.cache_control), false);
			assert.equal(JSON.stringify(body.messages).includes('cache_control'), false);
		}
	};
	// 首次搜索：新增工具在尾，SDK 原本把断点放在最后一个工具（此时是延迟项）。
	const first = await send(service(), firstSearch, ['TaskCreate', 'list_skills']);
	assertLegal(first, { expectMarker: true });
	const firstRefs = (toolResultBlock(first, 'search-1')?.content as Array<Record<string, unknown>>).filter((block) => block.type === 'tool_reference');
	assert.deepEqual(firstRefs, [{ type: 'tool_reference', tool_name: 'TaskCreate' }, { type: 'tool_reference', tool_name: 'list_skills' }]);
	// 重复搜索同一工具：引用不重复，缓存断点仍合法。
	const repeat = await send(service(), repeated, ['TaskCreate', 'list_skills']);
	assertLegal(repeat, { expectMarker: true });
	const repeatRefs = (toolResultBlock(repeat, 'search-1')?.content as Array<Record<string, unknown>>).filter((block) => block.type === 'tool_reference');
	assert.deepEqual(repeatRefs, firstRefs, '重复搜索不重复追加 tool_reference');
	assert.equal(JSON.stringify(toolResultBlock(repeat, 'search-2')?.content).includes('tool_reference'), false);
	// 重启（新服务实例）重新构造请求，仍保持同样形态。
	const restarted = await send(service(), repeated, ['TaskCreate', 'list_skills']);
	assertLegal(restarted, { expectMarker: true });
	assert.equal(JSON.stringify(restarted), JSON.stringify(repeat));
	// 长档位沿用 1 小时 TTL。
	retention = 'long';
	const long = await send(service(), firstSearch, ['TaskCreate', 'list_skills'], 'claude-haiku-4-5');
	assertLegal(long, { expectMarker: true, ttl: '1h' });
	// 压缩后只剩保留的搜索调用与回执：仍按引用设置延迟声明，最后一个常驻工具承接断点，不产生冲突。
	const compacted = await send(service(), [firstSearch[1]!, firstSearch[2]!, { role: 'user', content: '继续。' }], ['TaskCreate', 'list_skills']);
	const compactedTools = compacted.tools as ToolBody[];
	assert.equal(compactedTools.some((tool) => tool.defer_loading === true && tool.cache_control !== undefined), false);
	assert.equal(compactedTools.find((tool) => tool.name === 'TaskCreate')?.defer_loading, true);
	assert.equal(compactedTools.find((tool) => tool.name === 'list_skills')?.defer_loading, true);
	assert.deepEqual(compactedTools.find((tool) => tool.name === 'search_tools')?.cache_control, { type: 'ephemeral', ttl: '1h' });
	// 关闭缓存：只保留延迟声明与引用，不添加任何缓存标记。
	retention = 'none';
	const disabled = await send(service(), firstSearch, ['TaskCreate', 'list_skills']);
	assertLegal(disabled, { expectMarker: false });
	const disabledRefs = (toolResultBlock(disabled, 'search-1')?.content as Array<Record<string, unknown>>).filter((block) => block.type === 'tool_reference');
	assert.deepEqual(disabledRefs, firstRefs);
});


void test('Claude 21 路并行工具调用：实际转换后的内容块距离过大时保留前次断点并保护当前稳定末端', async () => {
	const bodies: Array<Record<string, unknown>> = [];
	const service = createModelService(credentials, {
		configure() {}, logs: () => [],
		async fetch(input, init) {
			bodies.push(await new Request(input, init).json() as Record<string, unknown>);
			return new Response(anthropicSse('ok'), { headers: { 'content-type': 'text/event-stream' } });
		},
	}, { promptCache: () => ({ retention: 'short' }) });
	let latest: import('../prefixStability').SavedPrefixBaseline | undefined;
	const diagnostics: import('../prefixStability').SavedPrefixDiagnostic[] = [];
	const host: PrefixDiagnosticHost = {
		sessionId: 'parallel-21',
		get previousBaseline() { return latest; },
		onBaselineCommitted(baseline) { latest = baseline; },
		recordDiagnostic: async (diagnostic) => { diagnostics.push(diagnostic); if (diagnostic.baseline) latest = diagnostic.baseline; },
		recordWarming: async () => {},
	};
	await service.send({
		providerId: 'anthropic', model: 'claude-sonnet-4-6', system: 'System prompt', tools: [initialTool],
		messages: [{ role: 'user', content: '先读资料。' }], prefixDiagnostic: host,
	});
	assert.equal(diagnostics.length, 1);
	const firstBreakpoints = diagnostics[0]!.baseline?.cacheBreakpoints ?? [];
	const previousMessage = firstBreakpoints.find((item) => item.segment === 'messages');
	assert.ok(previousMessage && previousMessage.position >= 1);

	const calls = Array.from({ length: 21 }, (_, index) => ({
		id: `call-${index}`, name: 'Read', input: { file_path: `${index}.md` },
	}));
	const secondMessages: Message[] = [
		{ role: 'user', content: '先读资料。' },
		{ role: 'assistant', content: '', toolCalls: calls },
		...calls.map((call): Message => ({ role: 'tool', toolCallId: call.id, toolName: 'Read', content: 'ok' })),
	];
	await service.send({
		providerId: 'anthropic', model: 'claude-sonnet-4-6', system: 'System prompt', tools: [initialTool],
		messages: secondMessages, prefixDiagnostic: host,
	});
	assert.equal(bodies.length, 2);
	const second = bodies[1]!;
	const secondBreakpoints = extractAnthropicCacheBreakpoints(second);
	const messagePositions = secondBreakpoints.filter((item) => item.segment === 'messages').map((item) => item.position).sort((a, b) => a - b);
	assert.ok(countCacheBreakpoints(second) <= 4, '保留旧断点与当前末端后仍不超过 4 个断点');
	assert.ok(messagePositions.includes(previousMessage.position), '跨 21 个内容块保留前次可查找的稳定断点位置');
	assert.ok(messagePositions.at(-1)! > previousMessage.position + 19, '当前稳定末端在更后面的块上被保护');
	assert.equal(messagePositions.filter((position) => position === previousMessage.position).length, 1);
	const secondDiagnostic = diagnostics[1]!;
	assert.deepEqual(secondDiagnostic.verdict.kind, 'append');
	assert.ok(secondDiagnostic.breakpoints?.previous?.some((item) => item.segment === 'messages' && item.position === previousMessage.position));
	assert.ok(secondDiagnostic.breakpoints?.current?.some((item) => item.segment === 'messages' && item.position === previousMessage.position));
	assert.equal(secondDiagnostic.breakpoints?.lookbackPositions, 20);
	assert.equal(secondDiagnostic.api, 'anthropic-messages');
});

void test('实际 Claude 搜索新增延迟工具时，前缀诊断保留原始工具变化但不报常驻工具前缀中断', async () => {
	const bodies: Array<Record<string, unknown>> = [];
	const service = createModelService(credentials, {
		configure() {}, logs: () => [],
		async fetch(input, init) {
			bodies.push(await new Request(input, init).json() as Record<string, unknown>);
			return new Response(anthropicSse('ok'), { headers: { 'content-type': 'text/event-stream' } });
		},
	}, { promptCache: () => ({ retention: 'short' }) });
	let latest: import('../prefixStability').SavedPrefixBaseline | undefined;
	const diagnostics: import('../prefixStability').SavedPrefixDiagnostic[] = [];
	const host: PrefixDiagnosticHost = {
		sessionId: 'deferred-tool-diag',
		get previousBaseline() { return latest; },
		onBaselineCommitted(baseline) { latest = baseline; },
		recordDiagnostic: async (diagnostic) => { diagnostics.push(diagnostic); if (diagnostic.baseline) latest = diagnostic.baseline; },
		recordWarming: async () => {},
	};
	await service.send({
		providerId: 'anthropic', model: 'claude-sonnet-4-6', system: 'System prompt',
		tools: [initialTool, searchTool], messages: [{ role: 'user', content: '先找工具。' }], prefixDiagnostic: host,
	});
	await service.send({
		providerId: 'anthropic', model: 'claude-sonnet-4-6', system: 'System prompt',
		tools: [initialTool, searchTool, addedTool],
		messages: searchMessages(JSON.stringify({ tools: [{ name: 'TaskCreate', direct: true }], offset: 0, nextOffset: 5 })),
		toolSearchDeferred: ['TaskCreate'], prefixDiagnostic: host,
	});
	assert.equal(diagnostics.length, 2);
	const second = diagnostics[1]!;
	assert.equal(second.verdict.kind, 'append', '仅新增合法延迟工具不报常驻工具前缀中断');
	assert.equal(second.tools?.changed, true, '原始顶层工具表变化仍被记录');
	assert.equal(second.tools?.residentChanged, false);
	assert.equal(second.tools?.deferredChanged, true);
	assert.equal(second.tools?.deferredAdded, 1);
	assert.equal(second.tools?.referencesChanged, true);
	assert.equal(second.baseline?.residentToolsHash, diagnostics[0]!.baseline?.residentToolsHash);
	assert.ok(second.baseline?.deferredToolCount && second.baseline.toolReferences?.length, '记录延迟工具数量与实际引用位置');
	const tools = bodies[1]!.tools as Array<{ name?: string; defer_loading?: boolean; cache_control?: unknown }>;
	const task = tools.find((tool) => tool.name === 'TaskCreate')!;
	assert.equal(task.defer_loading, true);
	assert.equal(task.cache_control, undefined);
	assert.ok(tools.find((tool) => tool.name === 'search_tools')?.cache_control);
});

void test('真实常驻工具定义变化时不复用前次断点位置（跨 21 块集成反例）', async () => {
	const bodies: Array<Record<string, unknown>> = [];
	const service = createModelService(credentials, {
		configure() {}, logs: () => [],
		async fetch(input, init) {
			bodies.push(await new Request(input, init).json() as Record<string, unknown>);
			return new Response(anthropicSse('ok'), { headers: { 'content-type': 'text/event-stream' } });
		},
	}, { promptCache: () => ({ retention: 'short' }) });
	let latest: import('../prefixStability').SavedPrefixBaseline | undefined;
	const diagnostics: import('../prefixStability').SavedPrefixDiagnostic[] = [];
	const host: PrefixDiagnosticHost = {
		sessionId: 'resident-change',
		get previousBaseline() { return latest; },
		onBaselineCommitted(baseline) { latest = baseline; },
		recordDiagnostic: async (diagnostic) => { diagnostics.push(diagnostic); if (diagnostic.baseline) latest = diagnostic.baseline; },
		recordWarming: async () => {},
	};
	await service.send({
		providerId: 'anthropic', model: 'claude-sonnet-4-6', system: 'System prompt', tools: [initialTool],
		messages: [{ role: 'user', content: '先读资料。' }], prefixDiagnostic: host,
	});
	const previousMessage = diagnostics[0]!.baseline?.cacheBreakpoints?.find((item) => item.segment === 'messages');
	assert.ok(previousMessage);
	const calls = Array.from({ length: 21 }, (_, index) => ({ id: `call-${index}`, name: 'Read', input: { file_path: `${index}.md` } }));
	const secondMessages: Message[] = [
		{ role: 'user', content: '先读资料。' },
		{ role: 'assistant', content: '', toolCalls: calls },
		...calls.map((call): Message => ({ role: 'tool', toolCallId: call.id, toolName: 'Read', content: 'ok' })),
	];
	await service.send({
		providerId: 'anthropic', model: 'claude-sonnet-4-6', system: 'System prompt',
		tools: [{ ...initialTool, description: 'Read fixture tool revised' }],
		messages: secondMessages, prefixDiagnostic: host,
	});
	const positions = extractAnthropicCacheBreakpoints(bodies[1]!).filter((item) => item.segment === 'messages')
		.map((item) => item.position).sort((a, b) => a - b);
	assert.equal(positions.includes(previousMessage.position), false, '常驻工具变化时不得把旧位置当可复用');
	assert.ok(positions.at(-1)! > previousMessage.position + 19);
	assert.equal(diagnostics[1]!.verdict.kind, 'break');
	assert.equal(diagnostics[1]!.tools?.residentChanged, true);
});

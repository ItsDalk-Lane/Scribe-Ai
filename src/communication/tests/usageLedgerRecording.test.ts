import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { meteredService } from '../../orchestration/meteredService';
import { createProductionKnowledgeGateway } from '../../orchestration/knowledge/gateway';
import { openStandaloneTraces } from '../../orchestration/storage/standaloneTraces';
import { usageMonthFile, usageRecord } from '../../orchestration/storage/usageLedger';
import { normalizeSettings } from '../../orchestration/settings/defaults';
import type { EmbeddingService } from '../../orchestration/semantic/backend';
import { tempDir } from '../../orchestration/knowledge/tests/helpers';
import { nodeFetch } from '../nodeFetch';
import { createModelService } from '../providers';
import type { CredentialStore, ModelResponse, ModelService, ModelUsageEvent, Transport } from '../../types';

const credentials: CredentialStore = {
	read: async () => ({ type: 'api_key', key: 'ledger-fixture-not-a-key' }), readSecret: async () => ({ type: 'api_key', key: 'ledger-fixture-not-a-key' }),
	list: async () => [],
	modify: async () => { throw new Error('不应改写凭据'); },
	delete: async () => {},
};
const provider = { id: 'ledger', label: 'Ledger fixture', baseUrl: 'https://fixture.test/v1', protocol: 'openai-completions', models: ['chat'] };
const request = { providerId: 'ledger', model: 'chat', messages: [{ role: 'user' as const, content: '你好' }], tools: [] };

const chunk = (delta: object, finish_reason: string | null, usage?: object) => 'data: ' + JSON.stringify({ id: 'chunk', object: 'chat.completion.chunk',
	model: 'chat', created: 1, choices: [{ index: 0, delta, finish_reason }], ...(usage && { usage }) }) + '\n\n';
/** 服务商实报提示词 100、输出 5、合计 105 的一次完整回复。 */
const complete = () => new Response(chunk({ role: 'assistant', content: '' }, null) + chunk({ content: '好的' }, 'stop', { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 })
	+ 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });

/** 账本写入是请求收尾后异步发出的，等它落到收集器再断言。 */
async function settled(events: ModelUsageEvent[], count: number) {
	for (let i = 0; events.length < count && i < 400; i++) await new Promise<void>((resolve) => setImmediate(resolve));
	assert.equal(events.length, count);
}

function fixture(fetch: Transport['fetch'], events: ModelUsageEvent[]) {
	const transport: Transport = { fetch, configure() {}, logs: () => [] };
	return createModelService(credentials, transport, { customProviders: () => [provider], recordUsage: async (event) => { events.push(event); } });
}

void test('用量账本按实际发送逐次记录：被拒绝外发的请求不记，类别随请求带入', async () => {
	const events: ModelUsageEvent[] = [];
	let sends = 0;
	const service = fixture(async () => { sends++; return complete(); }, events);
	await assert.rejects(service.send({ ...request, beforeSend: async () => { throw new Error('未批准外发'); } }), /未批准外发/u);
	assert.equal(sends, 0);
	await service.send(request);
	await settled(events, 1);
	assert.equal(sends, 1);
	assert.deepEqual(usageRecord(events[0]!), { at: events[0]!.at, providerId: 'ledger', model: 'chat', kind: 'main', prompt: 100, output: 5, total: 105 });
	await service.send({ ...request, usageKind: 'summary' });
	await settled(events, 2);
	assert.equal(events[1]!.kind, 'summary');
});

void test('SDK 重试按实际发送分别记账，失败的那次只留提示词估算', async () => {
	const events: ModelUsageEvent[] = [];
	let sends = 0;
	const service = fixture(async () => (++sends === 1
		? Response.json({ error: { message: 'Busy' } }, { status: 503, headers: { 'retry-after-ms': '1' } }) : complete()), events);
	await service.send({ ...request, maxRetries: 1 });
	await settled(events, 2);
	assert.equal(sends, 2);
	const [failed, retried] = events.map(usageRecord);
	assert.equal(failed?.prompt, undefined);
	assert.ok(failed?.total && failed.total > 0);
	assert.equal(failed.output, undefined);
	assert.deepEqual(retried, { at: events[1]!.at, providerId: 'ledger', model: 'chat', kind: 'main', prompt: 100, output: 5, total: 105 });
});

void test('请求以失败收尾或被取消时，已发出的那一次仍然入账', async () => {
	const events: ModelUsageEvent[] = [];
	const failing = fixture(async () => { throw new Error('连接中断'); }, events);
	await assert.rejects(failing.send({ ...request, maxRetries: 0 }), /连接中断/u);
	await settled(events, 1);
	// 服务商没有回执：只有提示词估算，合计与估算一致。
	assert.deepEqual(usageRecord(events[0]!), { at: events[0]!.at, providerId: 'ledger', model: 'chat', kind: 'main', total: events[0]!.receipt.estimatedUsage?.total });
	assert.ok(events[0]!.receipt.estimatedUsage?.total);

	const cancelled = fixture(async () => complete(), events);
	let dispatched: (() => void) | undefined;
	const sent = new Promise<void>((resolve) => { dispatched = resolve; });
	const stream = cancelled.stream({ ...request, onDispatch: async () => { dispatched?.(); } });
	// 等请求真正发出再取消：无论结果是否已到，这一次发送只能有一条记录。
	await sent;
	stream.cancel();
	await settled(events, 2);
	assert.equal(events[1]!.providerId, 'ledger');
});

void test('旁路请求把目标验收并入审核类别，主聊重试归为主聊天', async () => {
	const seen: string[] = [];
	const inner: Pick<ModelService, 'send' | 'tracksDispatch'> = { tracksDispatch: true,
		send: async (sent) => { seen.push(sent.usageKind ?? 'none'); return { raw: {} } as unknown as ModelResponse; } };
	for (const [kind, expected] of [['goal-review', 'review'], ['main-attempt', 'main'], ['pdf', 'pdf']] as const) {
		await meteredService(inner, kind, async () => {}).send(request);
		assert.equal(seen.at(-1), expected);
	}
});

void test('知识库请求按 knowledge 记入用量，独立轨迹携带脱敏标记', async () => {
	const events: ModelUsageEvent[] = [];
	const traces: {
		kind: string; redactContent?: boolean; system?: string; messages?: ReadonlyArray<{ role: string; content: string }>;
		output?: string; error?: string;
	}[] = [];
	const service = createModelService(credentials, { fetch: async () => complete(), configure() {}, logs: () => [] }, {
		customProviders: () => [provider],
		recordUsage: async (event) => { events.push(event); },
		recordStandaloneTrace: async (trace) => { traces.push(trace); },
	});
	await service.send({
		...request, usageKind: 'knowledge', containsLocalEvidence: true,
		system: '机密原文系统提示', messages: [{ role: 'user', content: '机密原文片段' }],
	});
	await settled(events, 1);
	assert.equal(events[0]!.kind, 'knowledge');
	assert.equal(usageRecord(events[0]!).kind, 'knowledge');
	for (let i = 0; traces.length < 1 && i < 400; i++) await new Promise<void>((resolve) => setImmediate(resolve));
	assert.equal(traces.length, 1);
	assert.equal(traces[0]!.kind, 'knowledge');
	assert.equal(traces[0]!.redactContent, true);
	assert.equal(traces[0]!.system, undefined);
	assert.deepEqual(traces[0]!.messages, []);
	assert.equal(traces[0]!.output, undefined);
	assert.equal(traces[0]!.error, undefined);
});

void test('知识库生产适配的独立轨迹真实落盘后仍不含地址参数与正文', async (t) => {
	const root = await tempDir(t, 'scribe-knowledge-trace-');
	const traceProvider = {
		id: 'trace-fixture', label: 'Trace fixture',
		baseUrl: 'https://fixture.invalid/v1?fixture=URL_METADATA',
		protocol: 'openai-completions', models: ['chat'],
	};
	const settings = normalizeSettings(null);
	settings.providerModels['trace-fixture'] = ['chat'];
	settings.customProviders['trace-fixture'] = traceProvider;
	const traces = openStandaloneTraces(join(root, 'traces'));
	const delivered: Array<{ baseUrl: string; address: string }> = [];
	const pending: Promise<void>[] = [];
	const models = createModelService(credentials, { fetch: async () => complete(), configure() {}, logs: () => [] }, {
		customProviders: () => [traceProvider],
		recordUsage: async () => {},
		recordStandaloneTrace: async (entry) => {
			delivered.push({ baseUrl: entry.baseUrl, address: entry.address });
			pending.push(traces.record(entry));
		},
	});
	const gateway = createProductionKnowledgeGateway({ settings, models, embeddings: {} as EmbeddingService });
	const response = await gateway.complete({
		choice: { providerId: 'trace-fixture', model: 'chat' }, purpose: 'extract',
		system: 'SYNTHETIC-system', user: 'SYNTHETIC-source',
		signal: new AbortController().signal, authorize: () => {}, maxTokens: 128,
	});
	assert.equal(response.content, '好的');
	for (let i = 0; delivered.length < 1 && i < 400; i++) await new Promise<void>((resolve) => setImmediate(resolve));
	assert.equal(delivered.length, 1);
	assert.equal(delivered[0]!.baseUrl, 'https://fixture.invalid/v1');
	assert.equal(delivered[0]!.address, 'https://fixture.invalid/v1/chat/completions');
	assert.doesNotMatch(delivered[0]!.address, /URL_METADATA|[?#]/u);
	await Promise.all(pending);
	const raw = await readFile(join(root, 'traces', usageMonthFile(Date.now())), 'utf8');
	assert.doesNotMatch(raw, /URL_METADATA|SYNTHETIC|fixture=/u);
	assert.match(raw, /"source":"knowledge"/u);
	assert.match(raw, /"baseUrl":"https:\/\/fixture\.invalid\/v1"/u);
});

void test('同源重定向的跳转不另算一次请求', async (t) => {
	let received = 0;
	const server = http.createServer((request, response) => {
		// 同一路径追加查询参数：跳转后的地址仍在配置的接收地址之下。
		if (++received === 1) { response.writeHead(307, { location: (request.url ?? '') + '?final=1' }).end(); return; }
		response.writeHead(200, { 'content-type': 'text/event-stream' });
		response.end('event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","model":"claude-test","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":1,"output_tokens":0}}}\n\n'
			+ 'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n'
			+ 'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"好的"}}\n\n'
			+ 'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n'
			+ 'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":2}}\n\n'
			+ 'event: message_stop\ndata: {"type":"message_stop"}\n\n');
	});
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
	const address = server.address();
	const base = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
	const events: ModelUsageEvent[] = [];
	const service = createModelService(credentials, { fetch: nodeFetch, configure() {}, logs: () => [] },
		{ baseUrls: () => ({ anthropic: `${base}/anthropic` }), recordUsage: async (event) => { events.push(event); } });
	const model = service.providers().find((entry) => entry.id === 'anthropic')?.models[0];
	assert.ok(model);
	const response = await service.send({ providerId: 'anthropic', model: model.id, messages: [{ role: 'user', content: '重定向' }], tools: [] });
	assert.equal(response.content, '好的');
	assert.equal(received, 2);
	await settled(events, 1);
	// 这份回执只报输入数和输出数，没有缓存字段：提示词按输入数计。
	assert.deepEqual(usageRecord(events[0]!), { at: events[0]!.at, providerId: 'anthropic', model: model.id, kind: 'main', prompt: 1, output: 2, total: 3 });
});

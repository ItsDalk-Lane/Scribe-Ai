import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { test } from 'node:test';
import { diagnostics } from '../diagnostics';
import { authorizedArkFetch } from '../arkVisual';
import { createNodeFetch, diagnosticFetch, nodeFetch } from '../nodeFetch';
import { auditedMediaFetch } from '../mediaRequestAudit';
import { captureRequest } from '../requestSnapshot';
import { createModelService } from '../providers';
import type { ConversationAudit, CredentialStore, ModelRequestSnapshot, StreamBatch, Transport } from '../../types';

const transport: Transport = { fetch: nodeFetch, configure: () => {}, logs: () => [] };
const credentials: CredentialStore = {
	read: async () => ({ type: 'api_key', key: 'sk-should-never-be-recorded' }), readSecret: async () => ({ type: 'api_key', key: 'sk-should-never-be-recorded' }),
	list: async () => [],
	modify: async () => { throw new Error('不应改写凭据'); },
	delete: async () => {},
};

let received: { body: string; headers: http.IncomingHttpHeaders; url: string }[] = [];
let redirectNext = false;
let retryNext = false;
const server = http.createServer((request, response) => {
	void (async () => {
		const chunks: Buffer[] = [];
		for await (const chunk of request) chunks.push(Buffer.from(chunk as Buffer));
		received.push({ body: Buffer.concat(chunks).toString('utf8'), headers: request.headers, url: request.url ?? '' });
		if (retryNext) {
			retryNext = false;
			response.writeHead(503, { 'content-type': 'application/json', 'request-id': 'busy-1', 'retry-after-ms': '1' });
			response.end('{"type":"error","error":{"type":"overloaded_error","message":"fixture provider overloaded"}}');
			return;
		}
		if (redirectNext && !(request.url ?? '').includes('final=1')) {
			redirectNext = false;
			response.writeHead(307, { location: `${request.url}?final=1` }).end();
			return;
		}
		response.writeHead(200, { 'content-type': 'text/event-stream', 'x-request-id': 'provider-req-1' });
		response.write('event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","model":"claude-test","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":1,"output_tokens":0}}}\n\n');
		response.write('event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n');
		response.write('event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"好的"}}\n\n');
		response.write('event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n');
		response.write('event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":2}}\n\n');
		response.end('event: message_stop\ndata: {"type":"message_stop"}\n\n');
	})();
});

void test('请求快照与服务端实收正文逐字段一致，且不含凭据', async (t) => {
	received = [];
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	const address = server.address();
	const base = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
	t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));

	const service = createModelService(credentials, transport, { baseUrls: () => ({ anthropic: `${base}/anthropic` }) });
	const model = service.providers().find((provider) => provider.id === 'anthropic')?.models[0];
	assert.ok(model);
	const snapshots: ModelRequestSnapshot[] = [];
	const request = {
		diagnosticOwner: 'chat-main',
		requestCapture: { taskId: 'task', requestId: 'assistant:task:1', attempt: 0, record: async (snapshot: ModelRequestSnapshot) => { snapshots.push(snapshot); } },
		providerId: 'anthropic', model: model.id, system: '固定的系统提示词全文。',
		messages: [{ role: 'user' as const, content: '用户原话' }],
		tools: [{ name: 'Read', description: '读取文件', inputSchema: { type: 'object' as const, properties: { file_path: { type: 'string' } }, required: ['file_path'] } }],
		maxTokens: 512, temperature: 0.2,
	};
	await assert.rejects(service.send({ ...request, beforeSend: async () => { throw new Error('未批准外发'); } }), /未批准外发/u);
	assert.equal(received.length, 0);
	assert.equal(snapshots.length, 0);
	const response = await service.send(request);
	assert.equal(response.content, '好的');
	assert.equal(snapshots.length, 1);
	assert.equal(received.length, 1);
	const snapshot = snapshots[0]!;
	// 落盘的正文必须就是服务端收到的那份字节。
	assert.deepEqual(snapshot.body, JSON.parse(received[0]!.body));
	assert.equal(snapshot.bodyBytes, Buffer.byteLength(received[0]!.body));
	assert.equal(snapshot.source, 'wire');
	assert.equal(snapshot.api, 'anthropic-messages');
	assert.equal(snapshot.providerId, 'anthropic');
	assert.equal(snapshot.model, model.id);
	assert.equal(snapshot.taskId, 'task');
	assert.equal(snapshot.requestId, 'assistant:task:1');
	assert.equal(snapshot.attempt, 0);
	assert.equal(snapshot.send, 0);
	// 地址按服务端实收的完整 URL 对照，包含 SDK 追加的查询参数。
	assert.equal(snapshot.address, `${base}${received[0]!.url}`);
	// 系统提示词、工具定义、消息序列都在快照里，可直接对照。
	const body = snapshot.body as { system: unknown; tools: unknown[]; messages: unknown[]; max_tokens: number };
	assert.match(JSON.stringify(body.system), /固定的系统提示词全文/u);
	// 改写地址后未确认的增量声明能力已关闭，SDK 不再追加占位工具：插件层传 1 个，线上也是 1 个。
	assert.equal(body.tools.length, (JSON.parse(received[0]!.body) as { tools: unknown[] }).tools.length);
	assert.equal(body.tools.length, 1);
	assert.equal((body.tools[0] as { name: string }).name, 'Read');
	assert.match(JSON.stringify(body.messages), /用户原话/u);
	assert.equal(body.max_tokens, 512);
	// 凭据既不出现在头里，也不出现在整条快照的任何位置。
	assert.ok(received[0]!.headers['x-api-key']);
	assert.doesNotMatch(JSON.stringify(snapshot), /sk-should-never-be-recorded/u);
});

void test('诊断归属保留媒体请求在真正发送前的权限复核', async () => {
	let authorized = true;
	const guarded = authorizedArkFetch(diagnosticFetch(async (input, init, confirm?: (target: URL) => Promise<void>) => {
		assert.equal((init as { diagnosticOwner?: string })?.diagnosticOwner, 'chat-media');
		await Promise.resolve();
		authorized = false;
		assert.ok(confirm);
		await confirm(new URL(new Request(input).url));
		assert.fail('撤销授权后不得发送');
	}, 'chat-media'), () => {
		if (!authorized) throw new Error('已撤销媒体授权');
	});
	await assert.rejects(guarded('https://example.invalid/media'), /已撤销媒体授权/u);
});
void test('同域重定向的每一次实际发送都单独留证', async (t) => {
	received = [];
	redirectNext = true;
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	const address = server.address();
	const base = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
	t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));

	const service = createModelService(credentials, transport, { baseUrls: () => ({ anthropic: `${base}/anthropic` }) });
	const model = service.providers().find((provider) => provider.id === 'anthropic')?.models[0];
	assert.ok(model);
	const snapshots: ModelRequestSnapshot[] = [];
	const events: (string | undefined)[] = [];
	diagnostics.useSink((owner) => events.push(owner));
	t.after(() => diagnostics.useSink(undefined));
	await service.send({ providerId: 'anthropic', model: model.id, messages: [{ role: 'user', content: '重定向' }], tools: [],
		diagnosticOwner: 'chat-redirect', requestCapture: { taskId: 'task', requestId: 'assistant:task:1', attempt: 0,
			record: async (snapshot) => { snapshots.push(snapshot); } } });
	assert.ok(events.length >= 3);
	assert.ok(events.every((owner) => owner === 'chat-redirect'));

	assert.equal(received.length, 2);
	assert.equal(snapshots.length, 2);
	assert.deepEqual(snapshots.map((snapshot) => snapshot.send), [0, 1]);
	// 第二条记的是重定向后真正接收的地址，正文与第一条一致。
	assert.equal(snapshots[1]!.address, `${base}${received[1]!.url}`);
	assert.notEqual(snapshots[0]!.address, snapshots[1]!.address);
	assert.deepEqual(snapshots[1]!.body, snapshots[0]!.body);
	assert.equal(snapshots[1]!.requestId, snapshots[0]!.requestId);
});

void test('已声明的二进制即使可解析为 JSON 也按原字节记录，未知类型仍核对编码', async () => {
	const json = Buffer.from('{ "x": 1 }');
	const snapshots: ModelRequestSnapshot[] = [];
	const record = async (type: string, body: unknown) => {
		await captureRequest({
			taskId: 'task', requestId: 'request', attempt: 0, async record(entry) { snapshots.push(entry); },
		}, { method: 'POST', address: 'https://example.invalid', baseUrl: 'https://example.invalid',
			headers: { 'Content-Type': type }, body, providerId: 'local', model: 'local', api: 'fixture', source: 'wire' });
		return snapshots.at(-1)!;
	};
	for (const type of ['multipart/form-data; boundary=test', 'IMAGE/png', 'audio/wav', 'video/mp4', 'application/octet-stream']) {
		const snapshot = await record(type, json);
		assert.equal(snapshot.bodyBase64, json.toString('base64'));
		assert.equal(snapshot.bodyBytes, json.length);
		assert.equal(snapshot.body, undefined);
	}
	const invalid = Buffer.from([0xc0, 0x80]);
	assert.equal((await record('', invalid)).bodyBase64, invalid.toString('base64'));
	const padded = Buffer.concat([invalid, json, invalid]);
	const view = new DataView(padded.buffer, padded.byteOffset + invalid.length, json.length);
	assert.equal((await record('', view)).bodyText, json.toString());
	assert.equal((await record('', '前\ud800后')).bodyText, '前�后');
	for (const value of [Buffer.from('🧪').subarray(0, 3), Buffer.from([0xed, 0xa0, 0x80])]) {
		assert.equal((await record('text/plain', value)).bodyBase64, value.toString('base64'));
	}
	assert.equal((await record('application/json', json)).bodyText, json.toString());
	for (const value of ['纯文本🦊\u2028\u2029\r\n', '前\ud800中\udfff后', '{ "文": "\ud800" }', '{"文":"\\ud800"}', '']) {
		const bytes = Buffer.from(value);
		for (const type of ['text/plain', 'application/json', 'application/octet-stream']) {
			const snapshot = await record(type, value);
			const encoded = await record(type, bytes);
			assert.equal(snapshot.bodyBytes, bytes.length);
			assert.deepEqual(snapshot.body, encoded.body);
			assert.equal(snapshot.bodyText, encoded.bodyText);
			assert.equal(snapshot.bodyBase64, encoded.bodyBase64);
		}
	}
});

void test('请求正文已落盘后取消时留下取消事实，服务端不收请求', async (t) => {
	const local = http.createServer(() => { assert.fail('尚未派发的请求不能到达服务端'); });
	local.listen(0, '127.0.0.1');
	await once(local, 'listening');
	t.after(() => new Promise<void>((resolve) => local.close(() => resolve())));
	const bound = local.address();
	assert.ok(bound && typeof bound === 'object');
	const address = `http://127.0.0.1:${bound.port}`;
	const signal = new AbortController();
	const snapshots: ModelRequestSnapshot[] = [];
	const phases: string[] = [];
	const fetcher = createNodeFetch(() => undefined);
	await assert.rejects(fetcher(address, { method: 'POST', body: '{"messages":[]}', signal: signal.signal }, async () => {}, (request) =>
		captureRequest({
			taskId: 'task', requestId: 'request', attempt: 0,
			async record(snapshot) { snapshots.push(snapshot); signal.abort(); },
			async audit(entry) { if (entry.kind === 'transmission') phases.push(entry.phase); },
		}, { ...request, providerId: 'local', model: 'local', api: 'fixture', baseUrl: address, source: 'wire' })), /abort/iu);
	assert.deepEqual(phases, ['cancelled']);
	assert.equal(snapshots[0]?.delivery, 'prepared');
	assert.ok(local.listening);
});

void test('SDK 失败和重试、实际发送用量归属、旁路增量共用请求标识', async (t) => {
	received = [];
	retryNext = true;
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	const bound = server.address();
	assert.ok(bound && typeof bound === 'object');
	const base = 'http://127.0.0.1:' + bound.port;
	t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
	const service = createModelService(credentials, transport, { baseUrls: () => ({ anthropic: base + '/anthropic' }) });
	const model = service.providers().find((provider) => provider.id === 'anthropic')?.models[0];
	assert.ok(model);
	const audit: ConversationAudit[] = [];
	const snapshots: ModelRequestSnapshot[] = [];
	const batches: StreamBatch[] = [];
	const dispatched: number[] = [];
	const result = await service.send({
		providerId: 'anthropic', model: model.id, messages: [{ role: 'user', content: '审核变更' }], tools: [], maxRetries: 1,
		onDispatch: async (_address, send) => { dispatched.push(send); },
		requestCapture: { taskId: 'task', requestId: 'review-1', attempt: 0, approvalId: 'approval-1',
			record: async (entry) => { snapshots.push(entry); },
			audit: async (entry) => { audit.push(entry); },
			stream: async (batch) => { batches.push(batch); } },
	});
	assert.equal(received.length, 2);
	assert.deepEqual(dispatched, [0, 1]);
	assert.deepEqual(snapshots.map(({ send, approvalId }) => [send, approvalId]), [[0, 'approval-1'], [1, 'approval-1']]);
	const planned = audit.find((entry) => entry.kind === 'sdk-retry-scheduled');
	assert.equal(planned?.previousSend, 0);
	assert.equal(planned?.status, 503);
	assert.equal(planned?.plannedMs, 1);
	const retry = audit.find((entry) => entry.kind === 'sdk-retry');
	assert.equal(retry?.send, 1);
	assert.equal(retry?.previousSend, 0);
	assert.equal(retry?.providerRequestId, 'busy-1');
	assert.equal(retry?.plannedMs, 1);
	assert.ok(audit.some((entry) => entry.kind === 'model-usage-checkpoint' && entry.send === 0
		&& entry.receipt.reportStatus === 'not-reported' && entry.receipt.estimatedUsage?.prompt));
	assert.ok(audit.some((entry) => entry.kind === 'model-usage-checkpoint' && entry.send === 1
		&& entry.receipt.reportStatus === 'reported' && entry.receipt.reportedUsage?.output === 2));
	assert.ok(audit.some((entry) => entry.kind === 'transmission' && entry.phase === 'model-output' && entry.send === 1));
	assert.equal(batches.flatMap(({ deltas }) => deltas).map(({ text }) => text).join(''), result.content);
	assert.ok(batches.every(({ requestId, send, channel }) => requestId === 'review-1' && send === 1 && channel === 'auxiliary'));
	assert.equal(batches.at(-1)?.end?.outcome, 'ok');
});

void test('媒体请求保存实际 multipart 字节并分别记录发送状态和服务商用量', async (t) => {
	let seen: Buffer | undefined;
	const local = http.createServer((request, response) => {
		const buffers: Buffer[] = [];
		request.on('data', (chunk: Buffer) => { buffers.push(chunk); });
		request.on('end', () => {
			seen = Buffer.concat(buffers);
			response.writeHead(200, { 'content-type': 'application/json', 'x-request-id': 'media-provider-id' });
			response.end('{"usage":{"input_tokens":9,"output_tokens":2},"data":[]}');
		});
	});
	local.listen(0, '127.0.0.1');
	await once(local, 'listening');
	t.after(() => new Promise<void>((resolve) => local.close(() => resolve())));
	const bound = local.address();
	assert.ok(bound && typeof bound === 'object');
	const baseUrl = 'http://127.0.0.1:' + bound.port;
	const snapshots: ModelRequestSnapshot[] = [];
	const audit: ConversationAudit[] = [];
	const fetcher = auditedMediaFetch(createNodeFetch(() => undefined),
		{ providerId: 'fixture', model: 'image-edit', api: 'image-edit', baseUrl },
		{ taskId: 'task', media: { toolCallId: 'tool-call' }, record: async (entry) => { snapshots.push(entry); },
			audit: async (entry) => { audit.push(entry); } });
	const body = new FormData();
	body.set('prompt', '给图片添一朵花');
	body.set('image', new Blob([new Uint8Array([0, 255, 1])]), 'image.png');
	const response = await fetcher(baseUrl + '/edit', { method: 'POST', body, headers: { authorization: 'Bearer local-fixture-key' } });
	await response.text();
	assert.ok(seen);
	const snapshot = snapshots[0]!;
	assert.equal(snapshot.media?.toolCallId, 'tool-call');
	assert.equal(snapshot.bodyBytes, seen.length);
	assert.deepEqual(Buffer.from(snapshot.bodyBase64!, 'base64'), seen);
	assert.doesNotMatch(JSON.stringify(snapshot), /local-fixture-key/u);
	const usage = audit.find((entry) => entry.kind === 'media-usage');
	assert.equal(usage?.requestId, snapshot.requestId);
	assert.deepEqual(usage?.receipt.reportedUsage, { prompt: 9, output: 2, total: undefined });
	assert.ok(audit.some((entry) => entry.kind === 'transmission' && entry.phase === 'response' && entry.providerRequestId === 'media-provider-id'));
});

void test('小请求和来源同步提交，大请求仍分开，准备中断或收到响应后写失败均不得触发网络重试', async (t) => {
	received = [];
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
	const bound = server.address();
	assert.ok(bound && typeof bound === 'object');
	const base = 'http://127.0.0.1:' + bound.port;
	const service = createModelService(credentials, transport, { baseUrls: () => ({ anthropic: base + '/anthropic' }) });
	const model = service.providers().find(p => p.id === 'anthropic')!.models[0]!.id;
	for (const stage of ['prepared', 'response', 'large']) {
		const operations: string[] = [];
		const error = new Error('本地记录失败');
		const result = service.send({
			providerId: 'anthropic', model, messages: [{ role: 'user', content: stage === 'large' ? '大'.repeat(30_000) : '正文' }],
			tools: [], maxRetries: 1,
			requestCapture: {
				taskId: 'task', requestId: stage, attempt: 0, sources: [{ tag: 'system-reminder', text: '测试规则' }],
				async record() { operations.push('request'); },
				async audit(entry) {
					if (entry.kind === 'prompt-sources') operations.push('sources');
					if (entry.kind === 'transmission' && entry.phase === 'response' && stage === 'response') throw error;
				},
				groups: {
					async prepared(snapshot, audit) {
						assert.equal(snapshot.requestId, audit.requestId);
						assert.equal(snapshot.send, audit.send);
						assert.equal(snapshot.at, audit.at);
						operations.push('pair');
						if (stage === 'prepared') throw error;
					},
					async fragments() { assert.fail(); }, async usage() { assert.fail(); },
				},
			},
		});
		if (stage === 'large') await result;
		else await assert.rejects(result, (cause: unknown) => cause === error);
		assert.deepEqual(operations, stage === 'large' ? ['request', 'sources'] : ['pair']);
		assert.equal(received.length, stage === 'prepared' ? 0 : stage === 'response' ? 1 : 2);
	}
});

void test('外发否决覆盖请求记录及代理解析后的最后一步', async t => {
	const received: string[] = [];
	const local = http.createServer((request, response) => { received.push(request.url!); response.end(); });
	local.listen(0, '127.0.0.1');
	await once(local, 'listening');
	t.after(() => new Promise<void>((resolve) => local.close(() => resolve())));
	const bound = local.address();
	assert.ok(bound && typeof bound === 'object');
	let enabled = true;
	const events: string[] = [];
	const send = diagnosticFetch(createNodeFetch(() => undefined), 'fixture', () => {
		if (!enabled) throw new Error('外发否决');
	});
	await assert.rejects(send('http://127.0.0.1:' + bound.port, {}, undefined, async () => {
		enabled = false;
		return async event => { events.push(event.phase); };
	}), /外发否决/u);
	assert.deepEqual(received, []);
	assert.deepEqual(events, ['cancelled']);
});

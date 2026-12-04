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

const transport: Transport = { fetch: nodeFetch, configure: () => {}, onStatus: () => () => {}, logs: () => [] };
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
	// SDK 会自行追加占位工具：插件层只传了 1 个，模型实际看到 2 个。快照必须记线上那份。
	assert.equal(body.tools.length, (JSON.parse(received[0]!.body) as { tools: unknown[] }).tools.length);
	assert.equal(body.tools.length, 2);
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

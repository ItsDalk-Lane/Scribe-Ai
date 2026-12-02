import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { test } from 'node:test';
import { requestCapture } from '../diagnostics';
import { nodeFetch } from '../nodeFetch';
import { createModelService } from '../providers';
import type { CredentialStore, ModelRequestSnapshot, Transport } from '../../types';

const transport: Transport = { fetch: nodeFetch, configure: () => {}, onStatus: () => () => {}, logs: () => [] };
const credentials: CredentialStore = {
	read: async () => ({ type: 'api_key', key: 'sk-should-never-be-recorded' }),
	list: async () => [],
	modify: async () => { throw new Error('不应改写凭据'); },
	delete: async () => {},
};

let received: { body: string; headers: http.IncomingHttpHeaders; url: string }[] = [];
let redirectNext = false;
const server = http.createServer((request, response) => {
	void (async () => {
		const chunks: Buffer[] = [];
		for await (const chunk of request) chunks.push(Buffer.from(chunk as Buffer));
		received.push({ body: Buffer.concat(chunks).toString('utf8'), headers: request.headers, url: request.url ?? '' });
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
	const response = await requestCapture.run(
		{ taskId: 'task', requestId: 'assistant:task:1', attempt: 0, record: async (snapshot) => { snapshots.push(snapshot); } },
		() => service.send({
			providerId: 'anthropic', model: model.id, system: '固定的系统提示词全文。',
			messages: [{ role: 'user', content: '用户原话' }],
			tools: [{ name: 'Read', description: '读取文件', inputSchema: { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'] } }],
			maxTokens: 512, temperature: 0.2,
		}),
	);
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
	await requestCapture.run({ taskId: 'task', requestId: 'assistant:task:1', attempt: 0,
		record: async (snapshot) => { snapshots.push(snapshot); } },
	() => service.send({ providerId: 'anthropic', model: model.id, messages: [{ role: 'user', content: '重定向' }], tools: [] }));

	assert.equal(received.length, 2);
	assert.equal(snapshots.length, 2);
	assert.deepEqual(snapshots.map((snapshot) => snapshot.send), [0, 1]);
	// 第二条记的是重定向后真正接收的地址，正文与第一条一致。
	assert.equal(snapshots[1]!.address, `${base}${received[1]!.url}`);
	assert.notEqual(snapshots[0]!.address, snapshots[1]!.address);
	assert.deepEqual(snapshots[1]!.body, snapshots[0]!.body);
	assert.equal(snapshots[1]!.requestId, snapshots[0]!.requestId);
});

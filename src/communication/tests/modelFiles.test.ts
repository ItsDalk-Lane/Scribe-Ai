import assert from 'node:assert/strict';
import test from 'node:test';
import type { CredentialStore, ModelRequest, Transport } from '../../types';
import { applyModelFileRef, fileReferenceFormat } from '../modelFiles';
import { createModelService } from '../providers';

const baseUrl = 'https://api.deepseek.com';

void test('file references are limited to the official DeepSeek document endpoints and payload shapes', () => {
	assert.equal(fileReferenceFormat({ api: 'openai-completions', baseUrl, source: 'configured' }), 'chat');
	assert.equal(fileReferenceFormat({ api: 'openai-responses', baseUrl: baseUrl + '/v1', source: 'configured' }), 'responses');
	assert.equal(fileReferenceFormat({ api: 'anthropic-messages', baseUrl, source: 'configured' }), undefined);
	assert.equal(fileReferenceFormat({ api: 'openai-completions', baseUrl: 'https://api.deepseek.com/anthropic/v1', source: 'configured' }), undefined);
	assert.equal(fileReferenceFormat({ api: 'openai-completions', baseUrl: 'https://other.example', source: 'configured' }), undefined);

	const chat = applyModelFileRef({ messages: [{ role: 'user', content: 'Read the file' }] }, 'chat', 'file-api-fixture');
	assert.deepEqual(chat, { messages: [{ role: 'user', content: [
		{ type: 'file', file_id: 'file-api-fixture' }, { type: 'text', text: 'Read the file' },
	] }] });
	const responses = applyModelFileRef({ input: [{ role: 'user', content: [{ type: 'input_text', text: 'Read the file' }] }] },
		'responses', 'file-api-fixture');
	assert.deepEqual(responses, { input: [{ role: 'user', content: [
		{ type: 'input_file', file_id: 'file-api-fixture' }, { type: 'input_text', text: 'Read the file' },
	] }] });
	assert.throws(() => applyModelFileRef({ messages: [] }, 'chat', 'file-api-fixture'), /无法定位/u);
	assert.throws(() => applyModelFileRef({ messages: [{ role: 'user', content: 'x' }] }, 'chat', 'not-a-file-id'), /无效的 file_id/u);
});

void test('DeepSeek uploads, parses and removes a document independently of chat connection overrides', async () => {
	const credentials: CredentialStore = {
		read: async () => ({ type: 'api_key', key: 'mock-key' }), readSecret: async () => ({ type: 'api_key', key: 'mock-key' }),
		list: async () => [], modify: async (_id, update) => update(undefined), delete: async () => {},
	};
	const requests: string[] = [];
	let uploaded: Blob | undefined;
	const transport: Transport = {
		configure() {}, onStatus: () => () => {}, logs: () => [],
		async fetch(input, init) {
			const request = new Request(input, init);
			requests.push(request.method + ' ' + request.url);
			assert.equal(request.headers.get('authorization'), 'Bearer mock-key');
			if (request.url === baseUrl + '/files' && request.method === 'POST') {
				const form = await request.formData();
				const keys: string[] = [];
				form.forEach((_value, key) => keys.push(key));
				assert.deepEqual(keys, ['purpose', 'expires_after[anchor]', 'expires_after[seconds]', 'file']);
				assert.equal(form.get('purpose'), 'rich_layout_recognition');
				uploaded = form.get('file') as Blob;
				assert.equal((uploaded as File).name, 'fixture.pdf');
				return Response.json({ id: 'file-api-fixture', expires_at: 1_800_000_000 });
			}
			if (request.url === baseUrl + '/files/file-api-fixture' && request.method === 'DELETE') return Response.json({ deleted: true });
			if (request.url === baseUrl + '/chat/completions' && request.method === 'POST') {
				const body = await request.json() as { messages: { role: string; content: unknown[] }[] };
				assert.deepEqual(body.messages[0]?.content[0], { type: 'file', file_id: 'file-api-fixture' });
				return new Response([
					'data: ' + JSON.stringify({ id: 'chat-test', object: 'chat.completion.chunk', created: 1, model: 'deepseek-flash',
						choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: null }] }),
					'data: ' + JSON.stringify({ id: 'chat-test', object: 'chat.completion.chunk', created: 1, model: 'deepseek-flash',
						choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 1 } }),
					'data: [DONE]', '',
				].join('\n\n'), { headers: { 'content-type': 'text/event-stream' } });
			}
			throw new Error('Unexpected request ' + request.method + ' ' + request.url);
		},
	};
	// 固定端点：不需要把 DeepSeek 模型添加进模型设置，也不读取凭据映射。
	const chatAddress = baseUrl + '/anthropic';
	const models = createModelService({ ...credentials, read: async () => undefined }, transport, {
		modelOverrides: () => ({ deepseek: { 'deepseek-flash': { protocol: 'anthropic-messages', baseUrl: chatAddress } } }),
	});
	assert.equal(models.modelConnection?.('deepseek', 'deepseek-flash').api, 'anthropic-messages');
	assert.equal(models.modelConnection?.('deepseek', 'deepseek-flash').baseUrl, chatAddress);
	const upload = await models.uploadFile!({
		apiKey: 'mock-key', purpose: 'rich_layout_recognition', filename: 'fixture.pdf',
		blob: new Blob(['%PDF-1.4\nfixture'], { type: 'application/pdf' }),
		async beforeSend(address) { assert.equal(address, baseUrl + '/files'); },
	});
	assert.equal(upload.id, 'file-api-fixture');
	assert.equal(upload.expiresAt, 1_800_000_000_000);

	const request: ModelRequest = {
		providerId: 'deepseek', model: 'deepseek-flash', messages: [{ role: 'user', content: 'Read the file' }], tools: [], maxRetries: 0,
		file: { messageIndex: 0, fileId: upload.id, apiKey: 'mock-key' },
	};
	assert.equal((await models.send(request)).content, 'ok');
	await upload.remove();
	assert.deepEqual(requests, ['POST ' + baseUrl + '/files', 'POST ' + baseUrl + '/chat/completions', 'DELETE ' + baseUrl + '/files/file-api-fixture']);
	assert.equal(uploaded?.size, Buffer.byteLength('%PDF-1.4\nfixture'));
	assert.throws(() => models.send({ ...request, tools: [{ name: 'Read', description: '', inputSchema: {} }] }),
		/文件只能由独立解析请求发送/u);
});

import assert from 'node:assert/strict';
import { AsyncResource } from 'node:async_hooks';
import { once } from 'node:events';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { clearTimeout, setTimeout } from 'node:timers';
import { gzipSync } from 'node:zlib';
import type { App } from 'obsidian';
import type { ImageModel, Provider } from '@earendil-works/pi-ai';
import { createProvider, PI_AI_VERSION } from '@earendil-works/pi-ai';
import * as openAI from '@earendil-works/pi-ai/api/openai-completions';
import * as google from '@earendil-works/pi-ai/api/google-generative-ai';
import * as bedrock from '@earendil-works/pi-ai/api/bedrock-converse-stream';
import { createCredentialStore } from '../credentials';
import { diagnostics } from '../diagnostics';
import { createNodeFetch, modelNodeFetch, nodeFetch } from '../nodeFetch';
import { createModelService } from '../providers';
import { fetchModelList } from '../modelCatalog';
import { bundledEfforts, documentedEffort } from '../providerCapabilityEvidence';
import { createCatalogFiles } from '../../orchestration/storage/catalogFiles';
import { createPublicCatalogCache } from '../publicCatalogCache';
import { createModelCatalogStore, rememberModelDetails, type ModelCatalogStore } from '../../orchestration/storage/modelCatalogStore';
import { conversationMetrics } from '../../interaction/chatMetrics';
import { meteredService } from '../../orchestration/meteredService';
import { providerCategory } from '../../interaction/providerCategories';
import { groupProviders } from '../../interaction/providerGroups';
import { providerIcon } from '../../interaction/providerIcons';
import { applyModelDraft } from '../../interaction/modelDraft';
import { normalizeSettings } from '../../orchestration/settings/defaults';
import { createCompletionService } from '../../orchestration/completion/pipeline';
import { AGENT_PLAN_PROVIDER_ID, IMAGE_MODELS } from '../../orchestration/settings/mediaSettings';
import { chatModelKey, updateChatThinking } from '../../orchestration/settings/thinking';
import { configureProxy, matchesLegacyProxy, readConfiguredProxy, retireProxyCredential, storeProxyCredentials } from '../proxy';
import type { AuxiliaryUsage, CommunicationSettings, CredentialStore, ModelCatalogDetails, ModelOverride, ModelUsageReceipt,
	ScribeSettings, Transport } from '../../types';

let baseUrl = '';
let proxyUrl = '';

void test('proxy settings persist only an endpoint and a secret bound to that endpoint', () => {
	const values = new Map<string, string>();
	const secrets = { getSecret: (id: string) => values.get(id), setSecret: (id: string, value: string) => { values.set(id, value); } };
	const address = 'socks5://account:demo-only@proxy.example:4321';
	const saved = storeProxyCredentials(address, secrets);
	assert.equal(saved.proxyUrl, 'socks5://proxy.example:4321');
	assert.doesNotMatch(JSON.stringify(saved), /demo-only|account/u);
	assert.equal(readConfiguredProxy(saved, secrets), address);
	assert.ok(matchesLegacyProxy(address, saved, secrets));
	assert.deepEqual(storeProxyCredentials(saved.proxyUrl, secrets, saved), saved);
	assert.throws(() => readConfiguredProxy({ ...saved, proxyUrl: 'socks5://other.example:4321' }, secrets), /没有匹配/u);
	assert.throws(() => readConfiguredProxy(saved), /没有匹配/u);
});

void test('saving or unlinking a proxy retires the credential entry it replaced', () => {
	const values = new Map<string, string>();
	const secrets = { getSecret: (id: string) => values.get(id), setSecret: (id: string, value: string) => { values.set(id, value); } };
	const first = storeProxyCredentials('socks5://account:first@proxy.example:4321', secrets);
	const second = storeProxyCredentials('socks5://account:second@proxy.example:4321', secrets, first);
	const firstId = first.proxyCredentialId, secondId = second.proxyCredentialId;
	assert.ok(firstId && secondId && secondId !== firstId);
	retireProxyCredential(firstId, second, secrets);
	assert.equal(values.get(firstId), '');
	assert.equal(readConfiguredProxy(second, secrets), 'socks5://account:second@proxy.example:4321');
	// 解除关联后旧条目同样不留在钥匙串里。
	const unlinked = storeProxyCredentials(second.proxyUrl, secrets);
	retireProxyCredential(secondId, unlinked, secrets);
	assert.equal(unlinked.proxyCredentialId, undefined);
	assert.equal(values.get(secondId), '');
});
let openAIBody: Record<string, unknown> = {};
let openAIAuthorization = '';
let mirroredPath = '';
let mirroredAuthorization = '';
let crossOriginRequests = 0;
const redirectedModelBodies: string[] = [];
const confirmedRequestBodies: string[] = [];
const server = http.createServer((request, response) => {
	void (async () => {
		const chunks: Buffer[] = [];
		for await (const chunk of request) chunks.push(Buffer.from(chunk as Buffer));
		const body = Buffer.concat(chunks).toString('utf8');
		const url = request.url ?? '';
		if (url === '/gzip') {
			const compressed = gzipSync(JSON.stringify({ ok: true }));
			response.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' });
			response.write(compressed.subarray(0, 5));
			response.end(compressed.subarray(5));
			return;
		}
		if (url === '/redirect') {
			response.writeHead(302, { location: '/final' }).end();
			return;
		}
		if (url === '/redirect-post') {
			response.writeHead(303, { location: '/echo-method' }).end();
			return;
		}
		if (url === '/redirect-same-origin') {
			response.writeHead(307, { location: '/echo-method' }).end();
			return;
		}
		if (url === '/redirect-cross') {
			response.writeHead(302, { location: `${proxyUrl}/cross` }).end();
			return;
		}
		if (url === '/redirect-cross-post') {
			response.writeHead(307, { location: `${proxyUrl}/cross` }).end();
			return;
		}
		if (url.startsWith('/redirect-model/')) {
			redirectedModelBodies.push(body);
			response.writeHead(307, { location: `${proxyUrl}/cross` }).end();
			return;
		}
		if (url.startsWith('/confirmed-request?')) {
			confirmedRequestBodies.push(body);
			response.end('ok');
			return;
		}
		if (url === '/first-byte') {
			const timer = setTimeout(() => response.end('late headers'), 150);
			response.on('close', () => clearTimeout(timer));
			return;
		}
		if (url === '/echo-method') {
			response.setHeader('content-type', 'application/json').end(JSON.stringify({ method: request.method, body }));
			return;
		}
		if (url === '/final') {
			response.end('redirected');
			return;
		}
		if (url === '/idle') {
			response.writeHead(200, { 'content-type': 'text/plain' });
			response.write('first');
			const timer = setTimeout(() => response.end('late'), 150);
			response.on('close', () => clearTimeout(timer));
			return;
		}
		if (url === '/abort') return;
		if (url.startsWith('/anthropic/')) {
			response.writeHead(200, { 'content-type': 'text/event-stream' });
			response.write('event: message_start\ndata: {"type":"message_start","message":{"id":"msg_test","type":"message","role":"assistant","model":"claude-test","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":1,"output_tokens":0}}}\n\n');
			response.write('event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n');
			response.write('event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"OAuth OK"}}\n\n');
			if (url.startsWith('/anthropic/interrupt/')) return;
			response.write('event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n');
			response.write('event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":2}}\n\n');
			response.end('event: message_stop\ndata: {"type":"message_stop"}\n\n');
			return;
		}
		if (url === '/openai/chat/completions') {
			openAIBody = JSON.parse(body) as Record<string, unknown>;
			openAIAuthorization = String(request.headers.authorization ?? '');
			response.writeHead(200, { 'content-type': 'text/event-stream' });
			response.write(`data: ${JSON.stringify({ id: 'chat-test', object: 'chat.completion.chunk', created: 1, model: 'test-model', choices: [{ index: 0, delta: { role: 'assistant', content: 'Checking' }, finish_reason: null }] })}\n\n`);
			response.write(`data: ${JSON.stringify({ id: 'chat-test', object: 'chat.completion.chunk', created: 1, model: 'test-model', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name: 'weather', arguments: '{"city":"Shenzhen"}' } }] }, finish_reason: null }] })}\n\n`);
			response.end(`data: ${JSON.stringify({ id: 'chat-test', object: 'chat.completion.chunk', created: 1, model: 'test-model', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\ndata: [DONE]\n\n`);
			return;
		}
		if (url === '/reported-usage/chat/completions') {
			const { model } = JSON.parse(body) as { model: string };
			const prompt = model === 'with-zero' ? 0 : 810;
			let usage: Record<string, unknown> = {
				prompt_tokens: prompt, completion_tokens: 42,
				prompt_tokens_details: {
					cached_tokens: prompt ? 800 : 0,
					...(model === 'with-cache-read' ? {} : { cache_write_tokens: prompt ? 2 : 0 }),
				},
			};
			if (model === 'output-only') usage = { completion_tokens: 42 };
			if (model === 'total-only') usage = { total_tokens: 73 };
			const chunk = { id: 'chat-usage-test', object: 'chat.completion.chunk', created: 1, model };
			response.writeHead(200, { 'content-type': 'text/event-stream' });
			response.write(`data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: { role: 'assistant', content: 'Done' }, finish_reason: 'stop' }] })}\n\n`);
			response.end(`data: ${JSON.stringify({ ...chunk, choices: [], usage })}\n\ndata: [DONE]\n\n`);
			return;
		}
		if (url === '/scan/models') {
			response.writeHead(200, { 'content-type': 'application/json' });
			response.end(JSON.stringify({ data: [{ id: 'scanned-1', context_length: 16000, supported_parameters: ['tools'] }, { id: 'scanned-2' }] }));
			return;
		}
		if (url === '/protected/v1/models') {
			if (request.headers.authorization !== 'Bearer test-key') {
				response.writeHead(401).end();
				return;
			}
			response.setHeader('content-type', 'application/json').end(JSON.stringify({ data: [{ id: 'local-model' }] }));
			return;
		}
		if (url === '/mirror/chat/completions' || url === '/protected/v1/chat/completions') {
			mirroredPath = url;
			mirroredAuthorization = String(request.headers.authorization ?? '');
			response.writeHead(200, { 'content-type': 'text/event-stream' });
			response.write(`data: ${JSON.stringify({ id: 'chat-mirror', object: 'chat.completion.chunk', created: 1, model: 'test-model', choices: [{ index: 0, delta: { role: 'assistant', content: 'Mirrored' }, finish_reason: null }] })}\n\n`);
			response.end(`data: ${JSON.stringify({ id: 'chat-mirror', object: 'chat.completion.chunk', created: 1, model: 'test-model', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
			return;
		}
		if (url.startsWith('/v1beta/models/test-model:streamGenerateContent')
			|| url.startsWith('/v1beta/publishers/google/models/test-model:streamGenerateContent')) {
			const videoReceipt = body.includes('Check receipt')
				? { promptTokensDetails: [{ modality: 'TEXT', tokenCount: 1 }, { modality: 'VIDEO', tokenCount: 30 }] } : {};
			response.writeHead(200, { 'content-type': 'text/event-stream' });
			response.end(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Hello from Google' }], role: 'model' }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 2, totalTokenCount: 3, ...videoReceipt } })}\n\n`);
			return;
		}
		response.writeHead(404).end();
	})().catch((error: unknown) => response.destroy(error instanceof Error ? error : new Error(String(error))));
});
const proxy = http.createServer((request, response) => {
	response.setHeader('content-type', 'application/json');
	if (request.url === '/cross') {
		crossOriginRequests++;
		request.resume();
		response.end('{}');
		return;
	}
	response.end(JSON.stringify({ proxied: request.url === 'http://scribe.test/resource' }));
});

void test.before(async () => {
	server.listen(0, '127.0.0.1');
	proxy.listen(0, '127.0.0.1');
	await Promise.all([once(server, 'listening'), once(proxy, 'listening')]);
	baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
	proxyUrl = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
});

void test.after(async () => {
	server.close();
	proxy.close();
	await Promise.all([once(server, 'close'), once(proxy, 'close')]);
});

void test('node fetch streams and decompresses responses', async () => {
	const fetch = createNodeFetch(() => undefined);
	const response = await fetch(`${baseUrl}/gzip`);
	assert.ok(response.body instanceof ReadableStream);
	assert.deepEqual(await response.json(), { ok: true });
	assert.equal(response.headers.get('content-encoding'), null);
});

void test('node fetch follows redirects and drops POST bodies on 303', async () => {
	const fetch = createNodeFetch(() => undefined);
	assert.equal(await (await fetch(`${baseUrl}/redirect`)).text(), 'redirected');
	const response = await fetch(`${baseUrl}/redirect-post`, { method: 'POST', body: 'payload' });
	assert.deepEqual(await response.json(), { method: 'GET', body: '' });
	const sameOrigin = await fetch(`${baseUrl}/redirect-same-origin`, { method: 'POST', body: 'payload' });
	assert.deepEqual(await sameOrigin.json(), { method: 'POST', body: 'payload' });
});

void test('node fetch does not contact a different origin when following redirects', async () => {
	const fetch = createNodeFetch(() => undefined);
	await assert.rejects(fetch(`${baseUrl}/redirect-cross`), /Cross-origin redirect blocked/);
	await assert.rejects(fetch(`${baseUrl}/redirect-cross-post`, {
		method: 'POST',
		headers: { authorization: 'Bearer test-value', 'x-api-key': 'test-value' },
		body: 'temporary model request',
	}), /Cross-origin redirect blocked/);
	const manual = await fetch(`${baseUrl}/redirect-cross-post`, { redirect: 'manual' });
	assert.equal(manual.status, 307);
	await manual.body?.cancel();
	await assert.rejects(fetch(`${baseUrl}/redirect-cross`, { redirect: 'error' }), /Redirect rejected/);
	assert.equal(crossOriginRequests, 0);
});

void test('node fetch enforces first-byte timeout', async () => {
	const fetch = createNodeFetch(() => undefined, { timeouts: { firstByteMs: 20 } });
	await assert.rejects(fetch(`${baseUrl}/first-byte`), /First-byte timeout/);
});

void test('node fetch enforces stream idle timeout', async () => {
	const fetch = createNodeFetch(() => undefined, { timeouts: { streamIdleMs: 20 } });
	const response = await fetch(`${baseUrl}/idle`);
	await assert.rejects(response.text(), /Stream idle timeout/);
});

void test('node fetch aborts the socket', async () => {
	const fetch = createNodeFetch(() => undefined);
	const controller = new AbortController();
	const pending = fetch(`${baseUrl}/abort`, { signal: controller.signal });
	setTimeout(() => controller.abort(new Error('stop test')), 10);
	await assert.rejects(pending, /stop test/);
});

void test('configured HTTP proxy handles the request', async () => {
	configureProxy({ proxyUrl, systemProxy: false });
	try {
		const response = await nodeFetch('http://scribe.test/resource');
		assert.deepEqual(await response.json(), { proxied: true });
		assert.equal(diagnostics.list().at(-1)?.proxy, 'configured');
	} finally {
		configureProxy({ proxyUrl: '', systemProxy: false });
	}
});

void test('SecretStorage credentials preserve raw keys and serialize OAuth updates', async () => {
	const values = new Map<string, string>([['scribe-ai-openai', 'sk-test']]);
	const app = {
		secretStorage: {
			getSecret: (id: string) => values.get(id) ?? null,
			setSecret: (id: string, value: string) => values.set(id, value),
			listSecrets: () => [...values.keys()],
		},
	} as unknown as App;
	const settings: CommunicationSettings = {
		credentialIds: { openai: 'scribe-ai-openai' }, proxyUrl: '', providerNames: {}, baseUrls: {}, protocols: {},
	};
	const store = createCredentialStore(app, settings);
	assert.deepEqual(await store.read('openai'), { type: 'api_key', key: 'sk-test' });
	values.set('scribe-ai-openai', JSON.stringify({ type: 'oauth', refresh: 'r', access: 'a', expires: 0 }));
	await Promise.all([
		store.modify('openai', async (current) => {
			assert.equal(current?.type, 'oauth');
			return { ...current, expires: 1 };
		}),
		createCredentialStore(app, { ...settings, credentialIds: { alternate: 'scribe-ai-openai' } }).modify('alternate', async (current) => {
			assert.equal(current?.type, 'oauth');
			assert.equal(current.expires, 1);
			return { ...current, expires: current.expires + 1 };
		}),
	]);
	assert.equal((await store.read('openai'))?.type, 'oauth');
	values.set('new-link', 'different-key');
	const earlier = store.modify('openai', () => {
		settings.credentialIds.openai = 'new-link';
		return Promise.resolve({ type: 'api_key', key: 'must-not-be-written' });
	});
	const queued = store.modify('openai', () => assert.fail('A queued refresh must not see a replacement credential'));
	await Promise.all([earlier, queued].map((pending) => assert.rejects(pending, /Credential link is missing or changed/)));
	assert.equal(values.get('new-link'), 'different-key');
	assert.equal(JSON.stringify(settings).includes('sk-test'), false);
});

const credentials: CredentialStore = {
	read: async () => ({ type: 'api_key', key: 'test-key' }),
	readSecret: async () => ({ type: 'api_key', key: 'test-key' }),
	list: async () => [],
	modify: async (_provider, fn) => fn({ type: 'api_key', key: 'test-key' }),
	delete: async () => {},
};
const transport: Transport = {
	fetch: nodeFetch,
	configure: () => {},
	logs: () => [],
};

function testProvider(api: 'openai-completions' | 'google-generative-ai', reasoning = false): Provider {
	const id = api === 'openai-completions' ? 'test-openai' : 'test-google';
	const providerBaseUrl = api === 'openai-completions' ? `${baseUrl}/openai` : `${baseUrl}/v1beta`;
	return createProvider({
		id,
		name: id,
		baseUrl: providerBaseUrl,
		auth: { apiKey: { name: 'Test key', resolve: async ({ credential }) => ({ auth: { apiKey: credential?.key } }) } },
		models: [{ id: 'test-model', name: 'Test model', provider: id, baseUrl: providerBaseUrl, api, reasoning, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 4096 }],
		api: api === 'openai-completions' ? openAI : google,
	});
}

void test('OAuth login persists credentials and exposes subscription metadata', async () => {
	const values = new Map([['shared-key', 'shared-api-key']]);
	const app = { secretStorage: {
		getSecret: (id: string) => values.get(id) ?? null,
		setSecret: (id: string, value: string) => values.set(id, value),
	} } as unknown as App;
	const settings: CommunicationSettings = {
		credentialIds: { 'test-oauth': 'shared-key' }, proxyUrl: '', providerNames: {}, baseUrls: {}, protocols: {},
	};
	const store = createCredentialStore(app, { ...settings, credentialIds: { 'test-oauth': 'new-oauth-slot' } });
	const provider = createProvider({
		id: 'test-oauth',
		name: 'Test OAuth',
		baseUrl: `${baseUrl}/openai`,
		auth: {
			oauth: {
				name: 'Test subscription',
				isSubscription: true,
				login: async () => ({ type: 'oauth', access: 'access', refresh: 'refresh', expires: Date.now() + 60_000 }),
				refresh: async (credential) => credential,
				toAuth: async (credential) => ({ apiKey: credential.access }),
			},
		},
		models: [{ id: 'test-model', name: 'Test model', provider: 'test-oauth', baseUrl: `${baseUrl}/openai`, api: 'openai-completions', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 4096 }],
		api: openAI,
	});
	const service = createModelService(store, transport, { additionalProviders: [provider] });
	const credential = await service.login('test-oauth', { prompt: async () => '', notify: () => {} });
	assert.equal(credential.type, 'oauth');
	assert.deepEqual(await store.read('test-oauth'), credential);
	assert.deepEqual(await createCredentialStore(app, settings).read('test-oauth'), { type: 'api_key', key: 'shared-api-key' });
	assert.deepEqual(service.providers().find((entry) => entry.id === 'test-oauth')?.oauth, { subscription: true });
});

void test('Bundled OAuth flows derive Anthropic request auth without import.meta.url', async () => {
	const store: CredentialStore = {
		read: async () => ({ type: 'oauth', access: 'access', refresh: 'refresh', expires: Date.now() + 3_600_000 }),
		readSecret: async () => ({ type: 'oauth', access: 'access', refresh: 'refresh', expires: Date.now() + 3_600_000 }),
		list: async () => [],
		modify: async () => { throw new Error('Unexpected token refresh'); },
		delete: async () => {},
	};
	const service = createModelService(store, transport, { baseUrls: () => ({ anthropic: `${baseUrl}/anthropic` }) });
	const model = service.providers().find((provider) => provider.id === 'anthropic')?.models[0];
	assert.ok(model);
	const response = await service.send({ providerId: 'anthropic', model: model.id, messages: [{ role: 'user', content: 'hi' }], tools: [] });
	assert.equal(response.content, 'OAuth OK');
});

void test('OpenAI SDK uses the unified transport and normalizes tool calls', async () => {
	const service = createModelService(credentials, transport, { additionalProviders: [testProvider('openai-completions')] });
	const stream = service.stream({
		providerId: 'test-openai', model: 'test-model', messages: [{ role: 'user', content: 'Check weather' }],
		tools: [{ name: 'weather', description: 'Check weather', inputSchema: { type: 'object' } }],
	});
	const eventTypes: string[] = [];
	for await (const event of stream) eventTypes.push(event.type);
	const result = await stream.result();
	assert.equal(result.content, 'Checking');
	assert.deepEqual(result.toolCalls, [{ id: 'call-1', name: 'weather', input: { city: 'Shenzhen' } }]);
	assert.equal(result.stopReason, 'tool-calls');
	assert.equal(openAIAuthorization, 'Bearer test-key');
	assert.ok(openAIBody.tools);
	assert.ok(eventTypes.includes('text_delta'));
	assert.ok(eventTypes.includes('toolcall_end'));
	assert.equal(eventTypes.at(-1), 'done');
});

void test('the text transport rejects specialized models before any network request', async () => {
	const providerId = 'custom-media-type';
	const model = 'local-picture';
	const arkImage = IMAGE_MODELS[0];
	const overrides = normalizeSettings({ modelOverrides: {
		[providerId]: { [model]: { type: 'image' } },
		[AGENT_PLAN_PROVIDER_ID]: { [arkImage]: { type: 'text' } },
	} }).modelOverrides;
	const custom = overrides[providerId]?.[model];
	assert.ok(custom);
	let catalogType: 'text' | 'audio' | undefined;
	let sends = 0;
	const service = createModelService(credentials, { ...transport, fetch: async (...args) => {
		sends++;
		return transport.fetch(...args);
	} }, {
		baseUrls: () => ({ [AGENT_PLAN_PROVIDER_ID]: baseUrl + '/openai' }),
		modelOverrides: () => overrides,
		catalogDetails: (provider, id, address) => provider === providerId && id === model
			&& address === baseUrl + '/openai' && catalogType ? { type: catalogType } : undefined,
		customProviders: () => [{ id: providerId, label: 'Local fixture', baseUrl: baseUrl + '/openai',
			protocol: 'openai-completions', models: [model] }],
	});
	const request = { providerId, model, messages: [{ role: 'user' as const, content: 'Fixture' }], tools: [], maxRetries: 0 };
	assert.equal(service.modelType?.(providerId, model), undefined);
	assert.throws(() => service.stream(request), /无法处理文字对话/u);
	await assert.rejects(async () => service.send({ ...request, providerId: AGENT_PLAN_PROVIDER_ID, model: arkImage }), /无法处理文字对话/u);
	assert.equal(sends, 0);

	custom.type = 'text';
	await assert.rejects(service.send({ ...request, beforeSend: async () => { custom.type = 'image'; } }), /无法处理文字对话/u);
	assert.equal(sends, 0);

	custom.type = 'text';
	await assert.rejects(service.send({ ...request, beforeSend: async () => { catalogType = 'audio'; } }), /无法处理文字对话/u);
	assert.equal(sends, 0);
	assert.equal(service.modelType?.(providerId, model), 'audio');
	assert.throws(() => service.stream(request), /无法处理文字对话/u);
	catalogType = 'text';
	await assert.rejects(service.send({ ...request, onTransmission: async () => { catalogType = 'audio'; } }), /无法处理文字对话/u);
	assert.equal(sends, 0);
	custom.baseUrl = baseUrl + '/unconfirmed';
	assert.equal(service.modelType?.(providerId, model), undefined);
	delete custom.baseUrl;

	custom.type = 'image';
	catalogType = 'text';
	assert.equal(service.modelType?.(providerId, model), 'text');
	assert.equal((await service.send(request)).content, 'Checking');
	assert.equal(sends, 1);
});

void test('bundled specialized model data stays separate from the chat list and from overrides of the provider connection', async () => {
	const adapter = testProvider('openai-completions');
	const [chat] = adapter.getModels();
	assert.ok(chat);
	const image: ImageModel<'openrouter-images'> = { ...chat, id: 'fixture-picture', api: 'openrouter-images', type: 'image', output: ['image'] };
	const provider: Provider = { ...adapter, getAllModels: () => [chat, image] };
	const addresses: Record<string, string> = {};
	const service = createModelService(credentials, { ...transport, fetch: async () => new Response(null, { status: 404 }) },
		{ additionalProviders: [provider], baseUrls: () => addresses });
	assert.equal(service.modelType?.(provider.id, chat.id), 'text');
	assert.equal(service.modelType?.(provider.id, image.id), 'image');
	assert.equal(service.providers().find(({ id }) => id === provider.id)?.nonChatModelTypes?.get(image.id), 'image');

	const catalog = await service.listProviderModels(provider.id);
	assert.deepEqual(catalog.models, [chat.id]);
	assert.equal(catalog.details?.get(image.id)?.type, 'image');
	addresses[provider.id] = baseUrl + '/custom-route';
	assert.equal(service.modelType?.(provider.id, chat.id), undefined);
	assert.equal(service.modelType?.(provider.id, image.id), undefined);
});

void test('model requests wait for their own confirmation after leaving the Node async scope', async () => {
	const adapter = testProvider('openai-completions');
	// Simulate Obsidian scheduling the SDK callback outside the Node promise chain.
	const sdk = new AsyncResource('scribe-test-sdk');
	const provider: Provider = {
		...adapter,
		streamSimple: (...args) => sdk.runInAsyncScope(() => adapter.streamSimple(...args)),
	};
	const service = createModelService(credentials, transport, { additionalProviders: [provider] });
	const request = {
		providerId: provider.id, model: 'test-model', tools: [], maxRetries: 0,
		messages: [{ role: 'user' as const, content: 'Detached SDK fixture' }],
	};
	const rejected = new Error('拒绝测试请求');
	openAIBody = {};
	await assert.rejects(service.send({
		...request, signal: AbortSignal.timeout(3_000),
		beforeSend: async () => { throw rejected; },
	}), (error: unknown) => error === rejected);
	assert.deepEqual(openAIBody, {});

	let startCheckpoint!: () => void;
	const checkpointStarted = new Promise<void>((resolve) => { startCheckpoint = resolve; });
	let finishCheckpoint!: () => void;
	const checkpointSaved = new Promise<void>((resolve) => { finishCheckpoint = resolve; });
	const result = service.send({
		...request, signal: AbortSignal.timeout(3_000),
		beforeSend: async (address) => {
			assert.equal(address, `${baseUrl}/openai/chat/completions`);
			startCheckpoint();
			await checkpointSaved;
		},
	});
	try {
		await Promise.race([checkpointStarted, result.then(() => assert.fail('请求未等检查点保存就发出了'))]);
		assert.deepEqual(openAIBody, {});
	} finally {
		finishCheckpoint();
	}
	await result;
	assert.match(JSON.stringify(openAIBody), /Detached SDK fixture/u);
});

void test('OpenAI, Google and Bedrock wait for the actual address to be confirmed before sending', async () => {
	const endpoint = `${baseUrl}/redirect-model`;
	const bedrockProvider = createProvider({
		id: 'test-bedrock',
		name: 'Test Bedrock',
		baseUrl: endpoint,
		auth: { apiKey: { name: 'Test key', resolve: async () => ({
			auth: { apiKey: 'test-key' },
			env: { AWS_BEDROCK_FORCE_HTTP1: '1', AWS_REGION: 'us-east-1' },
		}) } },
		models: [{ id: 'test-model', name: 'Test model', provider: 'test-bedrock', baseUrl: endpoint,
			api: 'bedrock-converse-stream', reasoning: false, input: ['text'],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 4096 }],
		api: bedrock,
	});
	const providers = [testProvider('openai-completions'), testProvider('google-generative-ai'), bedrockProvider];
	const service = createModelService(credentials, transport, {
		additionalProviders: providers,
		baseUrls: () => Object.fromEntries(providers.map(({ id }) => [id, endpoint])),
	});
	for (const { id } of providers) {
		const prompt = `Temporary request for ${id}`;
		const rejection = new Error('本地测试拒绝发送');
		const addresses: string[] = [];
		const request = {
			providerId: id, model: 'test-model', messages: [{ role: 'user' as const, content: prompt }],
			tools: [], maxRetries: 0,
		};
		await assert.rejects(service.send({
			...request, signal: AbortSignal.timeout(3_000),
			beforeSend: async (address) => {
				addresses.push(address);
				throw rejection;
			},
		}), (error: unknown) => error === rejection);
		assert.equal(redirectedModelBodies.some((body) => body.includes(prompt)), false, `${id} sent before approval`);
		assert.equal(addresses.length, 1);
		await assert.rejects(service.send({
			...request, signal: AbortSignal.timeout(3_000),
			beforeSend: async (address) => { assert.equal(address, addresses[0]); },
		}));
		assert.ok(redirectedModelBodies.some((body) => body.includes(prompt)), `${id} did not reach the mock model endpoint`);
		assert.match(addresses[0] ?? '', /^http:\/\/127\.0\.0\.1:\d+\/redirect-model\/.+/);
		assert.doesNotMatch(addresses[0] ?? '', /[?#]/);
		assert.equal(crossOriginRequests, 0);
	}
});

void test('resume confirmation shows the actual request URL after an OAuth address override', async () => {
	const provider = createProvider({
		id: 'test-confirm-oauth',
		name: 'Test OAuth',
		baseUrl: `${baseUrl}/openai`,
		auth: { oauth: {
			name: 'Test OAuth',
			login: async () => { throw new Error('Unexpected login'); },
			refresh: async (credential) => credential,
			toAuth: async () => ({ apiKey: 'mock-session-key', baseUrl: `${baseUrl}/mirror` }),
		} },
		models: [{ id: 'test-model', name: 'Test model', provider: 'test-confirm-oauth', baseUrl: `${baseUrl}/openai`,
			api: 'openai-completions', reasoning: false, input: ['text'],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 4096 }],
		api: openAI,
	});
	const oauthCredentials: CredentialStore = {
		...credentials,
		read: async () => ({ type: 'oauth', access: 'access', refresh: 'refresh', expires: Date.now() + 3_600_000 }),
	};
	const service = createModelService(oauthCredentials, transport, { additionalProviders: [provider] });
	mirroredPath = '';
	const result = await service.send({
		providerId: 'test-confirm-oauth', model: 'test-model', messages: [{ role: 'user', content: 'Local test' }],
		tools: [], maxRetries: 0, signal: AbortSignal.timeout(3_000),
		beforeSend: async (address) => {
			assert.equal(mirroredPath, '');
			assert.equal(address, `${baseUrl}/mirror/chat/completions`);
		},
	});
	assert.equal(result.content, 'Mirrored');
	assert.equal(mirroredPath, '/mirror/chat/completions');
	const pinned = createModelService(oauthCredentials, transport, {
		additionalProviders: [provider], baseUrls: () => ({ [provider.id]: baseUrl + '/openai' }),
	});
	mirroredPath = '';
	await assert.rejects(pinned.send({ providerId: provider.id, model: 'test-model', messages: [], tools: [], maxRetries: 0 }), /偏离/u);
	assert.equal(mirroredPath, '');
});

void test('every repeated send checks the confirmed address and hidden URL changes are blocked', async () => {
	const address = `${baseUrl}/confirmed-request`;
	const shown: string[] = [];
	const beforeSend = async (destination: string) => { shown.push(destination); };
	const send = (query: string, body: string) => modelNodeFetch(
		`${address}?route=${query}`, { method: 'POST', body },
		{ beforeSend, controller: new AbortController() },
	);
	await (await send('mock-route-one', 'one')).text();
	await (await send('mock-route-one', 'two')).text();
	await assert.rejects(send('mock-route-two', 'unconfirmed'), /地址参数已变更/);
	assert.deepEqual(shown, [address, address]);
	assert.deepEqual(confirmedRequestBodies, ['one', 'two']);
});

void test('provider usage distinguishes real zeros, reported totals and missing input', async () => {
	const providerId = 'usage-test';
	const service = createModelService(credentials, transport, {
		customProviders: () => [{ id: providerId, label: 'Usage fixture', baseUrl: `${baseUrl}/reported-usage`,
			protocol: 'openai-completions', models: ['with-counts', 'with-cache-read', 'output-only', 'with-zero', 'total-only'] }],
	});
	async function measure(model: string) {
		const receipts: ModelUsageReceipt[] = [];
		const response = await service.send({ providerId, model, messages: [{ role: 'user', content: 'Measure this prompt.' }], tools: [] },
			(usage) => receipts.push(usage));
		const prompt = receipts[0]?.estimatedUsage?.prompt;
		assert.ok(prompt && prompt > 0);
		assert.deepEqual(receipts.slice(0, 2), [
			{ reportedUsage: {}, estimatedUsage: { prompt, total: prompt }, usageStatus: 'provisional' },
			{ reportedUsage: {}, estimatedUsage: { prompt, output: 2 }, usageStatus: 'provisional' },
		]);
		const recorded = { reportedUsage: response.reportedUsage, ...(response.estimatedUsage && { estimatedUsage: response.estimatedUsage }),
			usageStatus: response.usageStatus ?? 'final' };
		assert.deepEqual(receipts.slice(2), [
			recorded,
			{ ...recorded, cost: undefined },
		]);
		const metrics = conversationMetrics([{ taskId: model, turn: 1, status: 'done', pendingCalls: [], messages: [{
			role: 'assistant', content: response.content, usage: response.usage, reportedUsage: response.reportedUsage,
			estimatedUsage: response.estimatedUsage, usageStatus: response.usageStatus,
			metrics: { endedAt: 10, modelMs: 1000, decodeMs: 500, contextWindow: 1000 },
		}] }]);
		return { report: response.reportedUsage, estimate: response.estimatedUsage, prompt, metrics };
	}
	const complete = await measure('with-counts');
	assert.deepEqual(complete.report, { input: 8, cacheRead: 800, cacheWrite: 2, prompt: 810, output: 42 });
	assert.deepEqual(complete.metrics.context, { prompt: 810, capacity: 1000, remaining: 190, percent: 81 });
	assert.equal(complete.metrics.usage?.total, 852);
	assert.equal(complete.estimate?.prompt, undefined);
	const withCacheRead = await measure('with-cache-read');
	assert.deepEqual(withCacheRead.report, { prompt: 810, cacheRead: 800, output: 42 });
	assert.equal(withCacheRead.metrics.usage?.input, undefined);
	assert.equal(withCacheRead.metrics.usage?.cacheWrite, undefined);
	assert.equal(withCacheRead.metrics.usage?.total, 852);
	const partial = await measure('output-only');
	assert.deepEqual(partial.report, { output: 42 });
	assert.deepEqual(partial.metrics.context, {
		prompt: partial.prompt, capacity: 1000, remaining: Math.max(0, 1000 - partial.prompt),
		percent: Math.ceil(partial.prompt * 10_000 / 1000) / 100, estimated: true,
	});
	assert.equal(partial.metrics.usage?.prompt, partial.prompt);
	assert.equal(partial.metrics.usage?.total, partial.prompt + 42);
	assert.equal(partial.metrics.usage?.input, undefined);
	assert.equal(partial.metrics.usage?.cacheRead, undefined);
	assert.equal(partial.metrics.usage?.cacheWrite, undefined);
	assert.equal(partial.metrics.usage?.output, 42);
	assert.equal(partial.metrics.speed, 84);
	const zero = await measure('with-zero');
	assert.equal(zero.metrics.context?.percent, 0);
	assert.equal(zero.metrics.usage?.input, 0);
	assert.equal(zero.metrics.usage?.hit, undefined);
	const totalOnly = await measure('total-only');
	assert.deepEqual(totalOnly.report, { total: 73 });
	assert.equal(totalOnly.metrics.usage?.partial?.total?.value, 73);
	assert.equal(totalOnly.metrics.usage?.partial?.output?.value, 2);
});

void test('a live Anthropic usage snapshot survives stopping after text but before the final usage frame', async () => {
	const providerId = 'anthropic-usage-test';
	const service = createModelService(credentials, transport, {
		customProviders: () => [{ id: providerId, label: 'Usage fixture', baseUrl: baseUrl + '/anthropic/interrupt',
			protocol: 'anthropic-messages', models: ['claude-test'] }],
	});
	const receipts: ModelUsageReceipt[] = [];
	const stream = service.stream({ providerId, model: 'claude-test', messages: [{ role: 'user', content: 'Hi' }],
		tools: [], maxRetries: 0, signal: AbortSignal.timeout(3_000) }, (usage) => receipts.push(usage));
	let stopped = false;
	const initial = { reportedUsage: { input: 1, output: 0 }, usageStatus: 'provisional' };
	const withText = { ...initial, estimatedUsage: { output: 3 } };
	try {
		for await (const event of stream) {
			if (event.type !== 'text_delta') continue;
			assert.equal(event.delta, 'OAuth OK');
			const prompt = receipts[0]?.estimatedUsage?.prompt;
			assert.ok(prompt && prompt > 0);
			assert.deepEqual(receipts, [{ reportedUsage: {}, estimatedUsage: { prompt, total: prompt }, usageStatus: 'provisional' }, initial, withText]);
			stopped = true;
			break;
		}
	} finally {
		stream.cancel();
	}
	assert.ok(stopped);
	await assert.rejects(stream.result());
	assert.deepEqual(receipts.at(-1), { ...withText, cost: undefined });
});

void test('auxiliary metering saves each transmitted SDK attempt and ignores a pre-send refusal', async () => {
	const providerId = 'metered-retry';
	let sends = 0;
	const model = createModelService(credentials, { ...transport, fetch: async (...args) => {
		if (++sends === 1) return Response.json({ error: { message: 'Busy' } }, { status: 503, headers: { 'retry-after-ms': '1' } });
		return transport.fetch(...args);
	} }, { customProviders: () => [{ id: providerId, label: 'Usage fixture', baseUrl: baseUrl + '/reported-usage',
		protocol: 'openai-completions', models: ['output-only'] }] });
	const records: AuxiliaryUsage[] = [];
	const previews = new Map<symbol, AuxiliaryUsage>();
	const metered = meteredService(model, 'video', async (receipt, key) => {
		records.push(receipt);
		assert.ok(previews.delete(key));
	}, (key, receipt) => { previews.set(key, receipt); });
	const request = { providerId, model: 'output-only', messages: [{ role: 'user' as const, content: 'A model request' }], tools: [], maxRetries: 1 };
	await metered.send(request);
	assert.equal(sends, 2);
	const prompt = records[0]?.estimatedUsage?.prompt;
	assert.ok(prompt && prompt > 0);
	assert.deepEqual(records, [
		{ kind: 'video', reportedUsage: {}, estimatedUsage: { prompt, total: prompt }, usageStatus: 'provisional' },
		{ kind: 'video', reportedUsage: { output: 42 }, estimatedUsage: { prompt } },
	]);
	await assert.rejects(metered.send({ ...request, beforeSend: async () => { throw new Error('未确认'); } }), /未确认/u);
	assert.equal(sends, 2);
	assert.equal(records.length, 2);
	assert.equal(previews.size, 0);
});

void test('Base URL override is used for every model of the provider', async () => {
	const service = createModelService(credentials, transport, {
		additionalProviders: [testProvider('openai-completions')],
		baseUrls: () => ({ 'test-openai': `${baseUrl}/mirror` }),
	});
	const result = await service.send({
		providerId: 'test-openai', model: 'test-model', messages: [{ role: 'user', content: 'hi' }], tools: [],
	});
	assert.equal(result.content, 'Mirrored');
	assert.equal(mirroredPath, '/mirror/chat/completions');
});

void test('Provider catalog reports its built-in protocol', () => {
	const service = createModelService(credentials, transport, { additionalProviders: [testProvider('openai-completions')] });
	const provider = service.providers().find((entry) => entry.id === 'test-openai');
	assert.equal(provider?.protocol, 'openai-completions');
	assert.ok(provider?.protocols.includes('openai-completions'));
	assert.ok((provider?.protocols.length ?? 0) > 1);
});

void test('A configured provider connection switches adapter without rewriting its model catalog', async () => {
	const service = createModelService(credentials, transport, {
		additionalProviders: [testProvider('google-generative-ai')],
		protocols: () => ({ 'test-google': 'openai-completions' }),
		baseUrls: () => ({ 'test-google': `${baseUrl}/mirror` }),
	});
	const call = (model: string) => service.send({ providerId: 'test-google', model, messages: [{ role: 'user', content: 'hi' }], tools: [] });
	const results = await Promise.all([call('test-model'), call('manually-added')]);
	assert.deepEqual(results.map((result) => result.content), ['Mirrored', 'Mirrored']);
	assert.equal(mirroredPath, '/mirror/chat/completions');
	assert.equal(service.providers().find(({ id }) => id === 'test-google')?.models[0]?.api, 'google-generative-ai');
});

void test('Google SDK uses the configured transport without touching global fetch', async (t) => {
	const paths: string[] = [];
	const googleTransport: Transport = {
		...transport,
		fetch: (input, init) => {
			paths.push(new URL(input instanceof Request ? input.url : input).pathname);
			return nodeFetch(input, init);
		},
	};
	const fallbackFetch = t.mock.method(globalThis, 'fetch', () => Promise.reject(new Error('Global fetch was used')));
	for (const protocol of ['google-generative-ai', 'google-vertex']) {
		const service = createModelService(credentials, googleTransport, {
			additionalProviders: [testProvider('google-generative-ai')],
			protocols: () => ({ 'test-google': protocol }),
			baseUrls: () => ({ 'test-google': `${baseUrl}/v1beta` }),
		});
		const result = await service.send({ providerId: 'test-google', model: 'test-model', messages: [{ role: 'user', content: 'Hello' }], tools: [] });
		assert.equal(result.content, 'Hello from Google');
	}
	assert.deepEqual(paths, [
		'/v1beta/models/test-model:streamGenerateContent',
		'/v1beta/publishers/google/models/test-model:streamGenerateContent',
	]);
	assert.equal(fallbackFetch.mock.callCount(), 0);
});

void test('Google response records provider confirmation of video input', async () => {
	const service = createModelService(credentials, transport, { additionalProviders: [testProvider('google-generative-ai')] });
	const request = { providerId: 'test-google', model: 'test-model', tools: [] };
	const normal = await service.send({ ...request, messages: [{ role: 'user', content: 'Hello' }] });
	assert.equal(normal.reportedUsage?.videoInput, undefined);
	const confirmed = await service.send({ ...request, messages: [{ role: 'user', content: 'Check receipt' }] });
	assert.equal(confirmed.reportedUsage?.videoInput, 30);
});

void test('Model override base URL wins over the provider base URL', async () => {
	const service = createModelService(credentials, transport, {
		additionalProviders: [testProvider('openai-completions')],
		baseUrls: () => ({ 'test-openai': `${baseUrl}/provider` }),
		modelOverrides: () => ({ 'test-openai': { 'test-model': { baseUrl: `${baseUrl}/mirror` } } }),
	});
	const result = await service.send({
		providerId: 'test-openai', model: 'test-model', messages: [{ role: 'user', content: 'hi' }], tools: [],
	});
	assert.equal(result.content, 'Mirrored');
	assert.equal(mirroredPath, '/mirror/chat/completions');
});

void test('Protocol changes cannot silently reuse an address from a different API', async () => {
	const service = createModelService(credentials, transport, {
		additionalProviders: [testProvider('google-generative-ai')],
		modelOverrides: () => ({ 'test-google': { 'test-model': { protocol: 'openai-completions' } } }),
	});
	assert.deepEqual(service.modelConnection?.('test-google', 'test-model'), {
		source: 'unresolved', api: 'openai-completions', baseUrl: '', issue: 'missing-address',
	});
	let attempted = false;
	await assert.rejects(async () => {
		await service.send({ providerId: 'test-google', model: 'test-model', messages: [{ role: 'user', content: 'hi' }], tools: [],
			beforeSend: async () => { attempted = true; } });
	}, /填写对应的请求地址/u);
	assert.equal(attempted, false);
});

void test('An unlisted model on a multi-protocol provider needs explicit evidence before sending', async () => {
	const service = createModelService(credentials, transport);
	const providerId = 'github-copilot';
	const model = 'unlisted-model-fixture';
	assert.equal(service.modelConnection?.(providerId, model).issue, 'missing-protocol');
	assert.equal(service.modelOrigin?.({ providerId, model }), undefined);
	await assert.rejects(async () => {
		await service.send({ providerId, model, messages: [], tools: [] });
	}, /无法确认此模型的 API 协议/u);
});

void test('Custom providers register themselves with unknown limits instead of synthetic defaults', () => {
	const service = createModelService(credentials, transport, {
		customProviders: () => [{
			id: 'custom-1', label: 'My endpoint', baseUrl: 'http://127.0.0.1:11434/v1', protocol: 'openai-completions', models: ['my-model'],
		}],
	});
	const provider = service.providers().find((entry) => entry.id === 'custom-1');
	assert.ok(provider);
	assert.equal(provider?.label, 'My endpoint');
	assert.equal(provider?.models.length, 1);
	assert.equal(provider?.models[0]?.contextWindow, 0);
	assert.equal(provider?.models[0]?.maxTokens, 0);
	assert.deepEqual(provider?.models[0]?.input, ['text']);
	assert.equal(provider?.models[0]?.reasoning, false);
	assert.deepEqual(provider?.models[0]?.thinkingLevels, []);
});

void test('Bailian Token Plan and pay-as-you-go register with catalog metadata', () => {
	const service = createModelService(credentials, transport, {});
	const tokenPlan = service.providers().find((entry) => entry.id === 'bailian-token-plan');
	const payg = service.providers().find((entry) => entry.id === 'bailian-payg');
	assert.ok(tokenPlan && payg);
	// Token Plan 内置两版共同支持的模型，旧预览编号继续按正式版的能力解析。
	assert.equal(tokenPlan?.models.length, 11);
	assert.ok(!tokenPlan?.models.some((model) => model.id === 'kimi-k2.5'));
	assert.ok(!tokenPlan?.models.some((model) => model.id === 'qwen3.6-plus'));
	const deepseek = tokenPlan?.models.find((model) => model.id === 'deepseek-v4-pro');
	assert.equal(deepseek?.contextWindow, 1000000);
	assert.equal(deepseek?.maxTokens, 384000);
	const preview = tokenPlan?.models.find((model) => model.id === 'qwen4-max-preview');
	assert.equal(preview?.contextWindow, 1000000);
	assert.equal(preview?.maxTokens, 262144);
	assert.deepEqual(preview?.thinkingLevels, ['low', 'medium', 'high', 'xhigh']);
	assert.ok(tokenPlan?.models.some((model) => model.id === 'qwen4-max'));
	assert.ok(tokenPlan?.models.some((model) => model.id === 'deepseek-v4.1-flash-1017'));
	// 按量付费限定了模型子集，不包含 Token Plan 独有的会员模型
	assert.equal(payg?.models.length, 13);
	assert.ok(payg?.models.some((model) => model.id === 'qwen3.8-max'));
	assert.ok(payg?.models.some((model) => model.id === 'deepseek-v4-flash-0731'));
	assert.ok(!payg?.models.some((model) => model.id === 'kimi-k2.5'));
	const qwen4 = payg?.models.find((model) => model.id === 'qwen4-max');
	assert.equal(qwen4?.contextWindow, 1000000);
	assert.equal(qwen4?.maxTokens, 262144);
	assert.deepEqual(qwen4?.input, ['text', 'image']);
	assert.deepEqual(qwen4?.thinkingLevels, ['low', 'medium', 'high', 'xhigh']);
	// Coding Plan 只能用它自己的 6 个精确模型，且模型列表不能通过接口查询
	const coding = service.providers().find((entry) => entry.id === 'bailian-coding-plan');
	assert.equal(coding?.models.length, 6);
	for (const provider of [coding, payg]) {
		assert.equal(provider?.models.find((model) => model.id === 'MiniMax-M2.5')?.contextWindow, 196608);
	}
	assert.deepEqual(coding?.models.find((model) => model.id === 'kimi-k2.5')?.input, ['text', 'image']);
	assert.equal(coding?.models.find((model) => model.id === 'glm-5')?.maxTokens, 16384);
	const qwen35 = coding?.models.find((model) => model.id === 'qwen3.5-plus');
	assert.equal(qwen35?.contextWindow, 1000000);
	assert.equal(qwen35?.maxTokens, 65536);
	assert.deepEqual(qwen35?.input, ['text', 'image']);
	assert.ok(!coding?.models.some((model) => model.id === 'qwen3.8-max'));
});

void test('百炼动态模型只在明确关闭且官方协议兼容时发出关闭开关', async () => {
	const providerId = 'bailian-token-plan';
	const snapshot = 'deepseek-v4.1-flash-0101';
	let address: string | undefined;
	const service = createModelService(credentials, { ...transport, fetch: (_input, init) =>
		nodeFetch(`${baseUrl}/openai/chat/completions`, init) }, {
		baseUrls: (): Record<string, string> => address ? { [providerId]: address } : {},
		catalogDetails: (_, id) => ({ reasoning: true, thinkingOff: id === 'mandatory' ? false : id === 'optional' ? true : undefined }),
	});
	const send = async (model: string, reasoning?: string | null) => {
		await service.send({ providerId, model, messages: [{ role: 'user', content: 'hi' }], tools: [], reasoning });
		return openAIBody.enable_thinking;
	};
	assert.equal(await send(snapshot, 'off'), false);
	assert.equal(await send(snapshot, null), undefined);
	assert.equal(await send('optional', 'off'), false);
	assert.equal(await send('mandatory', 'off'), undefined);
	assert.equal(await send('unlisted', 'off'), undefined);
	assert.equal(await send(snapshot, 'high'), undefined);
	assert.equal(await send(snapshot), undefined);
	address = `${baseUrl}/openai`;
	assert.equal(await send(snapshot, 'off'), undefined);
});

void test('Explicit Bailian models keep Qwen request compatibility', async () => {
	const service = createModelService(credentials, transport, {
		baseUrls: () => ({ 'bailian-payg': `${baseUrl}/openai` }),
	});
	await service.send({
		providerId: 'bailian-payg', model: 'qwen4-max', reasoning: 'low',
		messages: [{ role: 'user', content: 'hi' }], tools: [],
	});
	assert.equal(openAIBody.enable_thinking, true);
	assert.equal(openAIBody.reasoning_effort, 'low');
});

void test('MiniMax M Plan uses independent regional routes and never sends a linked pay-as-you-go key', async () => {
	const model = 'MiniMax-M3.1-Flash';
	const globalPlan = 'minimax-m-plan';
	const chinaPlan = 'minimax-m-plan-cn';
	const keys = new Map([['global-slot', 'sk-cp-global-fixture'], ['china-slot', 'sk-cp-china-fixture'], ['payg-slot', 'sk-api-payg-fixture']]);
	const app = { secretStorage: { getSecret: (id: string) => keys.get(id) ?? null } } as unknown as App;
	const settings: CommunicationSettings = { credentialIds: { [globalPlan]: 'global-slot', [chinaPlan]: 'china-slot', minimax: 'payg-slot' },
		proxyUrl: '', providerNames: {}, baseUrls: {}, protocols: {} };
	const requests: Array<{ url: string; key: string | null; model?: string }> = [];
	const service = createModelService(createCredentialStore(app, settings), {
		...transport,
		fetch: async (input, init) => {
			const request = new Request(input, init);
			const url = new URL(request.url);
			if (url.hostname === 'pi.dev' || url.hostname === 'models.dev') {
				assert.equal(request.headers.get('x-api-key'), null);
				return Response.json({});
			}
			const anthropic = url.pathname.startsWith('/anthropic/');
			const key = anthropic ? request.headers.get('x-api-key') : request.headers.get('authorization')?.replace(/^Bearer /u, '') ?? null;
			assert.equal(request.headers.get('anthropic-version'), anthropic ? '2023-06-01' : null);
			if (url.pathname.endsWith('/models')) {
				requests.push({ url: url.href, key });
				return Response.json({ data: [{ id: model }, { id: 'MiniMax-M3' }] });
			}
			assert.equal(url.pathname, '/anthropic/v1/messages');
			const payload = JSON.parse(await request.text()) as { model: string; thinking?: { type: string } };
			assert.equal(payload.thinking?.type, 'adaptive');
			requests.push({ url: url.origin + url.pathname, key, model: payload.model });
			const events = [
				{ type: 'message_start', message: { id: 'msg-plan', type: 'message', role: 'assistant', model,
					content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } },
				{ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
				{ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'M Plan OK' } },
				{ type: 'content_block_stop', index: 0 },
				{ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 2 } },
				{ type: 'message_stop' },
			];
			return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''),
				{ headers: { 'content-type': 'text/event-stream' } });
		},
	}, { protocols: () => settings.protocols });
	const send = (providerId: string) => service.send({ providerId, model, messages: [{ role: 'user', content: 'Plan fixture' }], tools: [], maxRetries: 0 });
	for (const [providerId, origin, key] of [
		[globalPlan, 'https://api.minimax.io', 'sk-cp-global-fixture'],
		[chinaPlan, 'https://api.minimax.cn', 'sk-cp-china-fixture'],
	] as const) {
		const provider = service.providers().find(({ id }) => id === providerId);
		assert.deepEqual(provider?.models.map(({ id }) => id), [model]);
		assert.equal(provider?.models[0]?.requiresReasoning, true);
		assert.deepEqual(service.modelConnection(providerId, model), { api: 'anthropic-messages', baseUrl: `${origin}/anthropic`, source: 'catalog' });
		assert.equal((await send(providerId)).content, 'M Plan OK');
		assert.deepEqual(requests.at(-1), { url: `${origin}/anthropic/v1/messages`, key, model });
		assert.deepEqual((await service.listProviderModels(providerId)).models, [model]);
		assert.deepEqual(requests.at(-1), { url: `${origin}/anthropic/v1/models`, key });
		for (const api of ['openai-completions', 'openai-responses']) {
			settings.protocols[providerId] = api;
			assert.deepEqual(service.modelConnection(providerId, model), { api, baseUrl: `${origin}/v1`, source: 'configured' });
			const catalog = await service.listProviderModels(providerId);
			assert.deepEqual(catalog.models, [model]);
			assert.equal(catalog.details?.get(model)?.connectionProtocol, api);
			assert.deepEqual(requests.at(-1), { url: `${origin}/v1/models`, key });
		}
		delete settings.protocols[providerId];
	}
	settings.credentialIds[globalPlan] = 'payg-slot';
	const sent = requests.length;
	await assert.rejects(send(globalPlan), /API key auth failed for provider minimax-m-plan/u);
	const offlineCatalog = await service.listProviderModels(globalPlan);
	assert.equal(offlineCatalog.source, 'bundled');
	assert.deepEqual(offlineCatalog.models, [model]);
	assert.equal(requests.length, sent);
});

void test('Volcengine providers register with full pi catalog metadata', () => {
	const service = createModelService(credentials, transport, {});
	const ids = ['volcengine-agent-plan', 'volcengine-coding-plan', 'volcengine-doubao'];
	const providers = ids.map((id) => service.providers().find((entry) => entry.id === id));
	for (const provider of providers) {
		assert.ok(provider, 'missing volcengine provider');
		assert.equal(provider?.protocol, 'openai-completions');
		assert.ok(provider?.models.length);
	}
	const doubao = providers[2]?.models[0];
	assert.equal(doubao?.id, 'doubao-seed-2-1-pro-260915');
	assert.equal(doubao?.contextWindow, 128000);
	// 兜底是 8K；这里必须保留目录给出的 16K
	assert.equal(doubao?.maxTokens, 16384);
	assert.deepEqual(doubao?.input, ['text', 'image']);
	assert.equal(doubao?.reasoning, false);
	const planNames = [
		'ark-code-latest', 'doubao-seed-evolving', 'doubao-seed-2.1-pro', 'doubao-seed-2.1-lite', 'doubao-seed-2.0-mini',
		'glm-5.4', 'glm-5.3', 'glm-5.3-flash', 'deepseek-v4.1-flash', 'deepseek-v4.1-flash-economy', 'deepseek-v4-flash',
		'deepseek-v4-pro', 'kimi-k2.8-preview', 'kimi-k3.1-pro',
	];
	for (const provider of providers.slice(0, 2)) {
		assert.ok(provider);
		assert.deepEqual(new Set(provider.models.map(({ id }) => id)), new Set(planNames));
		const auto = provider.models.find(({ id }) => id === 'ark-code-latest');
		assert.equal(auto?.maxTokens, 16_384);
		assert.deepEqual(auto?.input, ['text']);
		assert.equal(auto?.reasoning, false);
		const doubaoPro = provider.models.find(({ id }) => id === 'doubao-seed-2.1-pro');
		assert.equal(doubaoPro?.contextWindow, 1_024_000);
		assert.equal(doubaoPro?.maxTokens, 256_000);
		assert.deepEqual(doubaoPro?.input, ['text', 'image']);
		assert.equal(service.modelType?.(provider.id, 'doubao-embedding-vision'), 'embedding');
		assert.equal(service.modelConnection(provider.id, 'deepseek-v4.1-flash').baseUrl, provider.baseUrl);
	}
});

void test('built-in models require explicitly linked credentials and restrict HTTP to loopback', async (t) => {
	const previous = process.env.OPENAI_API_KEY;
	process.env.OPENAI_API_KEY = 'synthetic-other-project-key';
	t.after(() => { if (previous === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = previous; });
	let address = baseUrl + '/mirror';
	let linked = false;
	const service = createModelService({ ...credentials, read: async () => linked ? { type: 'api_key', key: 'linked-fixture' } : undefined },
		transport, { baseUrls: () => ({ openai: address }), protocols: () => ({ openai: 'openai-completions' }) });
	const request = { providerId: 'openai', model: 'gpt-4o-mini', messages: [{ role: 'user' as const, content: 'hi' }], tools: [], maxRetries: 0 };
	mirroredAuthorization = '';
	await assert.rejects(service.send(request));
	assert.equal(mirroredAuthorization, '');
	linked = true;
	assert.equal((await service.send(request)).content, 'Mirrored');
	assert.equal(mirroredAuthorization, 'Bearer linked-fixture');
	address = 'http://an-offsite-gateway.invalid/v1';
	assert.equal(service.modelConnection('openai', request.model).issue, 'invalid-address');
	await assert.rejects(async () => service.send(request), /HTTPS/u);
	await assert.rejects(service.listCustomModels('openai', address), /HTTPS/u);
});

void test('Recreated custom providers do not inherit old secrets and unlink stops using them', async () => {
	const values = new Map([['scribe-ai-custom-1', 'old-secret'], ['linked-key', 'new-secret']]);
	const app = { secretStorage: { getSecret: (id: string) => values.get(id) ?? null } } as unknown as App;
	const settings: CommunicationSettings = { credentialIds: {}, proxyUrl: '', providerNames: {}, baseUrls: {}, protocols: {} };
	const store = createCredentialStore(app, settings);
	const service = createModelService(store, transport, {
		customProviders: () => [{
			id: 'custom-1', label: 'Local', baseUrl: `${baseUrl}/mirror`, protocol: 'openai-completions', models: ['local-model'],
		}],
	});
	const send = () => service.send({
		providerId: 'custom-1', model: 'local-model', messages: [{ role: 'user', content: 'hi' }], tools: [],
	});
	assert.equal((await send()).content, 'Mirrored');
	assert.equal(mirroredPath, '/mirror/chat/completions');
	assert.equal(mirroredAuthorization, 'Bearer local');
	assert.deepEqual(await store.list(), []);
	settings.credentialIds['custom-1'] = 'linked-key';
	await send();
	assert.equal(mirroredAuthorization, 'Bearer new-secret');
	delete settings.credentialIds['custom-1'];
	await send();
	assert.equal(mirroredAuthorization, 'Bearer local');
	assert.equal(values.get('scribe-ai-custom-1'), 'old-secret');
});

void test('Custom model discovery authenticates and reports the working chat base URL', async () => {
	let discoveredBaseUrl = '';
	const service = createModelService(credentials, transport, {
		customProviders: () => [{ id: 'custom-1', label: 'Local', baseUrl: discoveredBaseUrl,
			protocol: 'openai-completions', models: ['local-model'] }],
	});
	const scanned = await service.listCustomModels('openai', `${baseUrl}/scan`);
	assert.deepEqual(scanned.models, ['scanned-1', 'scanned-2']);
	assert.equal(scanned.baseUrl, `${baseUrl}/scan`);
	assert.equal(scanned.details?.get('scanned-1')?.tools, true);
	assert.equal(scanned.details?.get('scanned-1')?.contextWindow, 16000);
	assert.deepEqual(scanned.details?.get('scanned-2'), {});
	const found = await service.listCustomModels('custom-1', `${baseUrl}/protected`);
	assert.deepEqual(found.models, ['local-model']);
	assert.equal(found.baseUrl, `${baseUrl}/protected/v1`);
	discoveredBaseUrl = found.baseUrl;
	const result = await service.send({ providerId: 'custom-1', model: 'local-model', messages: [], tools: [] });
	assert.equal(result.content, 'Mirrored');
	assert.equal(mirroredPath, '/protected/v1/chat/completions');
	assert.equal(mirroredAuthorization, 'Bearer test-key');
});

void test('local LM Studio discovery confirms the compatible reasoning-off value, identifies embeddings and enriches specs', async () => {
	const providerId = 'lm-studio-test';
	const address = `${baseUrl}/v1`;
	const paths: string[] = [];
	const service = createModelService(credentials, { ...transport, fetch: async (input) => {
		const url = new URL(new Request(input).url);
		if (url.hostname === 'models.dev') {
			return Response.json({
				openai: { models: { optional: { limit: { context: 131_072, output: 16_384 }, modalities: { input: ['text', 'image'], output: ['text'] } } } },
			});
		}
		const path = url.pathname;
		paths.push(path);
		return path === '/v1/models'
			? Response.json({ data: [
				{ id: 'optional', loaded_context_length: 32_768 },
				{ id: 'required' },
				{ id: 'unknown' },
				{ id: 'embedding' },
			] })
			: Response.json({ models: [
				{ key: 'optional', type: 'llm', capabilities: { reasoning: { allowed_options: ['off', 'low'] } } },
				{ key: 'required', type: 'llm', capabilities: { reasoning: { allowed_options: ['on'] } } },
				{ key: 'unknown', type: 'llm' },
				{ key: 'embedding', type: 'embedding' },
			] });
	} }, { customProviders: () => [{ id: providerId, label: 'LM Studio', baseUrl: address, protocol: 'openai-completions', models: [] }] });
	const catalog = await service.listCustomModels(providerId, address);
	assert.deepEqual(paths, ['/v1/models', '/api/v1/models']);
	assert.deepEqual(catalog.models, ['optional', 'required', 'unknown']);
	assert.deepEqual(catalog.specializedModels, ['embedding']);
	// 端点实测的 loaded_context_length（32768）优先于第三方库理论值（131072），缺失的输出上限由第三方库补齐。
	assert.equal(catalog.details?.get('optional')?.contextWindow, 32_768);
	assert.equal(catalog.details?.get('optional')?.maxTokens, 16_384);
	assert.deepEqual(catalog.details?.get('optional')?.inputModalities, ['text', 'image']);
	assert.equal(catalog.details?.get('optional')?.thinkingOff, 'none');
	assert.equal(catalog.details?.get('required')?.thinkingOff, false);
	assert.equal(catalog.details?.get('unknown')?.thinkingOff, undefined);
});

void test('LM Studio 按原生型号、实例归属和实际档位确认后台推理偏好，显式设置与前台不变', async () => {
	const providerId = 'local-preferences';
	const address = `${baseUrl}/v1`;
	const native = 'fictional/lake';
	const models = [native, 'alias', 'shared', 'required', 'unknown', 'explicit', 'other-model'];
	let saved: Record<string, ModelCatalogDetails> = {};
	let aliasLoaded = true;
	let defaultLevel = 'xhigh';
	let options = ['off', 'low', 'medium', 'xhigh'];
	let compatibility: { supported_efforts?: string[]; default_effort?: string } | undefined;
	let override: ModelOverride = {};
	const sent: Record<string, unknown>[] = [];
	const service = createModelService(credentials, { ...transport, fetch: async (input, init) => {
		const request = new Request(input, init);
		if (request.url === address + '/models') return Response.json({ data: models.map(id => ({ id, reasoning: compatibility })) });
		if (request.url === baseUrl + '/api/v1/models') return Response.json({ models: [
			{ key: native, type: 'llm', capabilities: { reasoning: { allowed_options: options, default: defaultLevel } },
				loaded_instances: ['alias', 'shared', 'required', 'explicit', 'not-listed']
					.filter(id => id !== 'alias' || aliasLoaded).map(id => ({ id })) },
			{ key: 'required', type: 'llm', capabilities: { reasoning: { allowed_options: ['on'] } }, loaded_instances: [{ id: 'shared' }] },
			{ key: 'untested', type: 'llm', capabilities: { reasoning: { allowed_options: options, default: defaultLevel } },
				loaded_instances: [{ id: 'other-model' }] },
		] });
		if (request.method === 'GET') return Response.json({});
		assert.equal(request.url, (override.baseUrl ?? address) + '/chat/completions');
		const body = await request.json() as Record<string, unknown>;
		sent.push(body);
		const chunk = { id: 'local', object: 'chat.completion.chunk', created: 1, model: body.model,
			choices: [{ index: 0, delta: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }] };
		return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
	} }, {
		customProviders: () => [{ id: providerId, label: 'Local', baseUrl: address, protocol: 'openai-completions', models }],
		modelOverrides: () => ({ [providerId]: { alias: override, explicit: { capabilities: { reasoning: true }, thinkingLevels: ['high'] } } }),
		catalogDetails: (_provider, model) => saved[model],
	});
	const catalog = await service.listCustomModels(providerId, address);
	assert.equal(catalog.details?.has('not-listed'), false);
	saved = normalizeSettings({ providerModels: { [providerId]: models }, providerModelDetails: {
		[providerId]: { connection: address, source: 'provider', models: Object.fromEntries(catalog.details) },
	} }).providerModelDetails![providerId]!.models;
	assert.equal(saved.alias?.lmStudioReasoningOff, true);
	assert.deepEqual(saved.alias?.supportedEfforts, options);
	assert.equal(saved.alias?.defaultEffort, 'xhigh');
	assert.equal(saved.shared?.lmStudioReasoningOff, false);
	assert.equal(saved.required?.thinkingOff, false);
	const request = { providerId, messages: [{ role: 'user' as const, content: 'Compare.' }], tools: [], maxRetries: 0 };
	const compare = async (model: string, reasoningPreference: 'off' | 'low' | 'medium' = 'off') => {
		await service.send({ ...request, model, reasoningPreference });
		return sent.at(-1)!;
	};
	for (const model of [native, 'alias', 'explicit']) {
		await service.send({ ...request, model });
		const original = sent.at(-1)!;
		const body = await compare(model);
		assert.equal(body.reasoning_effort, 'none');
		assert.equal(body.temperature, 0);
		assert.equal(body.max_tokens ?? body.max_completion_tokens, original.max_tokens ?? original.max_completion_tokens);
		assert.equal(body.tools, undefined);
		const low = await compare(model, 'low');
		assert.equal(low.reasoning_effort, model === 'explicit' ? 'high' : 'low');
		assert.equal(low.temperature, undefined);
		assert.equal(low.max_tokens ?? low.max_completion_tokens, original.max_tokens ?? original.max_completion_tokens);
		if (model === 'alias') assert.equal(low.max_tokens ?? low.max_completion_tokens, undefined);
	}
	for (const model of ['shared', 'unknown', 'required']) {
		await service.send({ ...request, model });
		const original = sent.at(-1)?.reasoning_effort;
		assert.equal((await compare(model, 'low')).reasoning_effort, original, model);
	}
	assert.equal((await compare('other-model', 'low')).reasoning_effort, 'low');
	assert.equal((await compare('other-model', 'medium')).reasoning_effort, 'medium');
	await service.send({ ...request, model: 'alias', reasoningPreference: 'low', reasoning: null });
	assert.equal(sent.at(-1)?.reasoning_effort, undefined);
	await service.send({ ...request, model: 'alias' });
	assert.equal(sent.at(-1)?.reasoning_effort, undefined);
	assert.equal(sent.at(-1)?.temperature, undefined);
	assert.equal(service.canRunWithoutReasoning?.(providerId, 'alias'), false);
	await service.send({ ...request, model: 'explicit' });
	assert.equal(sent.at(-1)?.reasoning_effort, 'high');
	await service.send({ ...request, model: 'explicit', reasoningPreference: 'off', reasoning: 'high' });
	assert.equal(sent.at(-1)?.reasoning_effort, 'high');
	for (const model of ['unknown', 'shared', 'required']) {
		const body = await compare(model);
		assert.notEqual(body.reasoning_effort, 'none');
		assert.equal(body.temperature, undefined);
	}
	override = { baseUrl: baseUrl + '/other' };
	assert.equal((await compare('alias')).reasoning_effort, undefined);
	assert.equal((await compare('alias', 'low')).reasoning_effort, undefined);
	override = {};
	saved.alias = { lmStudioReasoningOff: true, thinkingOff: false };
	assert.notEqual((await compare('alias')).reasoning_effort, 'none');
	aliasLoaded = false;
	const refreshed = await service.listCustomModels(providerId, address);
	assert.equal(refreshed.details?.get('alias')?.lmStudioReasoningOff, false);
	saved.alias = refreshed.details.get('alias')!;
	assert.equal((await compare('alias')).reasoning_effort, undefined);
	assert.equal((await compare('alias', 'low')).reasoning_effort, undefined);
	aliasLoaded = true;
	for (const [initial, levels, low, medium] of [
		['off', ['off','low','medium','high'], undefined, undefined],
		['xhigh', ['off','xhigh'], undefined, undefined],
		['high', ['medium','high'], 'medium', 'medium'],
		['high', ['high','low'], 'low', undefined],
		['xhigh', ['high','xhigh'], 'high', 'high'],
		['medium', ['medium','low'], 'low', undefined],
		['low', ['medium','low'], undefined, undefined],
		['on', ['on','off'], undefined, undefined],
		['unknown', ['low','medium','high'], undefined, undefined],
	] as const) {
		defaultLevel = initial;
		options = [...levels];
		saved.alias = (await service.listCustomModels(providerId, address)).details!.get('alias')!;
		assert.equal((await compare('alias', 'low')).reasoning_effort, low, 'low / '+initial+' / '+levels.join(','));
		assert.equal((await compare('alias', 'medium')).reasoning_effort, medium, 'medium / '+initial+' / '+levels.join(','));
	}
	defaultLevel = 'high';
	options = ['off', 'low', 'medium', 'high'];
	for (compatibility of [{ default_effort: 'medium' }, { supported_efforts: ['high', 'low'] }]) {
		saved.alias = (await service.listCustomModels(providerId, address)).details!.get('alias')!;
		assert.ok(saved.alias.evidence?.supportedEfforts?.conflict);
		assert.equal((await compare('alias', 'low')).reasoning_effort, undefined);
	}
});

void test('后台选档看当前连接声明和普通请求原档，不能借用 SDK 通用档位或未知服务的默认值', async () => {
	const providerId = 'custom-effort', model = 'independent';
	const url = 'https://example.invalid/v1';
	const sent: Record<string, unknown>[] = [];
	let details: ModelCatalogDetails = {};
	let override: ModelOverride = {};
	const service = createModelService(credentials, { ...transport, fetch: async (input, init) => {
		const req = new Request(input, init);
		assert.equal(req.url, url + '/chat/completions');
		sent.push(await req.json() as Record<string, unknown>);
		const event = { id: 'out', object: 'chat.completion.chunk', created: 1, model,
			choices: [{ index: 0, delta: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }] };
		return new Response('data: '+JSON.stringify(event)+'\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
	} }, {
		customProviders: () => [{ id: providerId, label: 'Remote', baseUrl: url, protocol: 'openai-completions', models: [model] }],
		modelOverrides: () => ({ [providerId]: { [model]: override } }),
		catalogDetails: () => details,
	});
	const send = async (reasoningPreference?: 'low'|'medium', reasoning?: string | null) => {
		await service.send({ providerId, model, tools: [], reasoning, reasoningPreference, maxRetries: 0,
			messages: [{ role:'user', content:'Summarize' }] });
		return sent.at(-1)?.reasoning_effort;
	};
	const normal = { reasoning: true, reportedThinkingLevels:['high','low','medium'] };
	details = normal;
	assert.equal(await send(), 'high');
	assert.equal(await send('low'), 'low');
	assert.equal(await send('medium'), 'medium');
	assert.equal(await send('low','high'), 'high');
	assert.equal(await send('low',null), undefined);
	assert.equal(await send(), 'high');
	details = { ...normal, thinkingOff:false };
	assert.equal(await send('low'), 'low');
	details = { ...normal, reportedThinkingLevels:['high','medium'] };
	assert.equal(await send('low'), 'medium');
	details = { ...normal, reportedThinkingLevels:['high','low','minimal'] };
	assert.equal(await send('medium'), 'high');
	details = { ...normal, reportedThinkingLevels:['high','minimal'] };
	assert.equal(await send('low'), 'high');
	for (const facts of [
		{ reasoning:true }, { reasoning:false }, { thinkingLevels:['low','high'] },
		{ supportedEfforts:['low','medium','high'] }, { ...normal, defaultEffort:'off' },
		{ ...normal, connectionProtocol:'openai-responses' },
		{ ...normal, reportedThinkingLevels:['fast','careful'], reasoning:false },
		{ ...normal, evidence:{ reportedThinkingLevels:{ source:'models.dev' } } },
		{ ...normal, evidence:{ reportedThinkingLevels:{ source:'provider', conflict:true } } },
		{ ...normal, evidence:{ lmStudioReasoningOff:{ source:'provider', conflict:true } } },
	] satisfies ModelCatalogDetails[]) {
		details = facts;
		assert.equal(await send('low'), await send());
	}
	details = normal;
	override = { thinkingLevels:['medium','low'] };
	assert.equal(await send('low'), 'medium');
	override = { thinkingLevel:'high' };
	assert.equal(await send('low'), 'high');
});

function reasoningChatStream(model: string): Response {
	const event = { id: 'out', object: 'chat.completion.chunk', created: 1, model,
		choices: [{ index: 0, delta: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }] };
	return new Response('data: ' + JSON.stringify(event) + '\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
}

function reasoningResponsesStream(): Response {
	const item = { type: 'message', id: 'm', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'ok' }] };
	const events = [
		{ type: 'response.created', response: { id: 'r' } },
		{ type: 'response.output_item.added', output_index: 0, item: { ...item, content: [] } },
		{ type: 'response.output_item.done', output_index: 0, item },
		{ type: 'response.completed', response: { id: 'r', status: 'completed', output: [item] } },
	];
	return new Response(events.map(e => 'event: '+e.type+'\ndata: '+JSON.stringify(e)+'\n\n').join(''),
		{ headers: { 'content-type': 'text/event-stream' } });
}

void test('内置规格只证明逐档明确的同值映射，官方默认档不跨地址、协议、服务商和型号', () => {
	assert.deepEqual(bundledEfforts(undefined), []);
	assert.deepEqual(bundledEfforts({ off: 'off', low: 'low', medium: 'high', high: 'high', xhigh: null }), ['low', 'high']);
	const url = 'https://generativelanguage.googleapis.com/v1beta';
	const id = 'gemini-3.1-pro-preview';
	const api = 'google-generative-ai';
	assert.equal(documentedEffort('google', url + '/', api, id)?.defaultEffort, 'high');
	assert.equal(documentedEffort('google', url, api, 'gemini-3.6-flash')?.defaultEffort, 'medium');
	assert.equal(documentedEffort('google', url + '/other', api, id), undefined);
	assert.equal(documentedEffort('google', url, 'openai-completions', id), undefined);
	assert.equal(documentedEffort('proxy', url, api, id), undefined);
	assert.equal(documentedEffort('google', url, api, id + '-latest'), undefined);
});

void test('新型号从同路由的在线目录补档，保存重启后复用，撤回或切换连接不借用', async t => {
	const providerId = 'groq', model = 'new-text-generation';
	const endpoint = 'https://api.groq.com/openai/v1';
	const levels = { low: 'low', medium: 'medium', high: 'high', xhigh: 'high', max: null };
	const pi = { id: model, provider: providerId, type: 'chat', api: 'openai-completions', baseUrl: endpoint,
		thinkingLevelMap: levels, default_reasoning_level: 'high' };
	let published: Record<string, unknown> = pi;
	let current: Record<string, unknown> = {};
	let override: ModelOverride = {};
	const requests: Array<string | undefined> = [];
	let gets = 0;
	const launch = (settings: ScribeSettings) => {
		let catalog!: ModelCatalogStore;
		const service = createModelService(credentials, { ...transport, fetch: async (input, init) => {
			const req = new Request(input, init);
			if (req.method === 'GET') {
				gets++;
				if (req.url === endpoint + '/models') return Response.json({ data: [{ id: model, ...current }] });
				assert.equal(req.headers.has('authorization'), false);
				if (req.url.startsWith('https://pi.dev/')) return Response.json({ [model]: published });
				return Response.json({});
			}
			const body = await req.json() as { reasoning_effort?: string };
			requests.push(body.reasoning_effort);
			return reasoningChatStream(model);
		} }, {
			modelOverrides: () => ({ [providerId]: { [model]: override } }),
			catalogDetails: (id, name, base) => catalog.details(id, name, base),
		});
		catalog = createModelCatalogStore(settings, service);
		t.after(() => catalog.dispose());
		const provider = service.providers().find(p => p.id === providerId)!;
		const refresh = async () => {
			const result = await service.listProviderModels(providerId);
			assert.equal(result.source, 'provider');
			rememberModelDetails(settings, provider, [model], result.source, result.details);
			return result.details?.get(model);
		};
		const send = async (reasoningPreference?: 'low' | 'medium') => {
			const before = gets;
			await service.send({ providerId, model, reasoningPreference, tools: [], maxRetries: 0,
				messages: [{ role: 'user', content: 'Summarize.' }] });
			assert.equal(gets, before);
			return requests.at(-1);
		};
		return { refresh, send };
	};
	const settings = normalizeSettings({ providerModels: { [providerId]: [model] } });
	const first = launch(settings);
	const details = await first.refresh();
	assert.deepEqual(details?.supportedEfforts, ['low', 'medium', 'high']);
	assert.equal(details?.evidence?.defaultEffort?.source, 'pi');
	assert.equal(await first.send(), undefined);
	assert.equal(await first.send('medium'), 'medium');
	const saved = normalizeSettings(JSON.parse(JSON.stringify(settings)) as ScribeSettings);
	const restarted = launch(saved);
	assert.equal(await restarted.send('low'), 'low');
	assert.equal(await restarted.send(), undefined);
	override = { baseUrl: 'https://mirror.invalid/v1' };
	assert.equal(await restarted.send('low'), await restarted.send());
	override = {};
	for (const changes of [{ provider: 'other' }, { baseUrl: endpoint + '/other' }, { api: 'openai-responses' },
		{ default_reasoning_level: undefined }, { default_reasoning_level: 'off' }, { default_reasoning_level: 'xhigh' }]) {
		published = { ...pi, ...changes };
		await restarted.refresh();
		assert.equal(await restarted.send('low'), await restarted.send());
	}
	published = { ...pi, default_reasoning_level: undefined };
	current = { default_reasoning_effort: 'high' };
	await restarted.refresh();
	assert.equal(await restarted.send('low'), 'low');
	current = { default_reasoning_level: 'low' };
	published = pi;
	await restarted.refresh();
	assert.equal(await restarted.send('low'), await restarted.send());
	current = { supported_reasoning_efforts: [] };
	await restarted.refresh();
	assert.equal(await restarted.send('low'), await restarted.send());
});

void test('多协议服务中新增的型号只对指定的同一协议补档，不改变前台、改址请求和已有关闭值', async () => {
	const providerId = 'openrouter', model = 'studio/new-multilingual';
	const endpoint = 'https://openrouter.ai/api/v1';
	let override: ModelOverride = { protocol: 'openai-completions' };
	let facts: ModelCatalogDetails | undefined;
	let latest: string | undefined, gets = 0;
	const service = createModelService(credentials, { ...transport, fetch: async (input, init) => {
		const req = new Request(input, init);
		if (req.method === 'GET') {
			gets++;
			if (req.url === endpoint + '/models/user') return Response.json({ data: [{ id: model }] });
			if (req.url === endpoint + '/models') return Response.json({ data: [{ id: model, reasoning: {
				supported_efforts: ['high', 'medium', 'low'], default_effort: 'high', default_enabled: true,
			} }] });
			if (req.url === 'https://models.dev/api.json') return Response.json({ openrouter: {
				api: endpoint, npm: '@openrouter/ai-sdk-provider', models: { [model]: { reasoning: true } },
			} });
			return Response.json({ data: [] });
		}
		const body = await req.json() as { reasoning?: { effort?: string } };
		latest = body.reasoning?.effort;
		if (req.url.endsWith('/responses')) return reasoningResponsesStream();
		return reasoningChatStream(model);
	} }, { modelOverrides: () => ({ [providerId]: { [model]: override } }), catalogDetails: () => facts });
	const send = async (reasoningPreference?: 'low' | 'medium') => {
		await service.send({ providerId, model, reasoningPreference, tools: [], maxRetries: 0,
			messages: [{ role: 'user', content: 'Summarize.' }] });
		return latest;
	};
	const ordinary = await send();
	facts = (await service.listProviderModels(providerId)).details?.get(model);
	const before = gets;
	assert.equal(await send(), ordinary);
	assert.equal(await send('low'), 'low');
	assert.equal(await send('medium'), 'medium');
	assert.equal(await send(), ordinary);
	for (const change of [{ protocol: 'openai-responses', baseUrl: endpoint }, { protocol: 'openai-completions', baseUrl: 'https://example.invalid/v1' },
		{ protocol: 'openai-completions', thinkingLevels: ['high'] }]) {
		override = change;
		assert.equal(await send('low'), await send());
	}
	override = { protocol: 'openai-completions' };
	facts = { ...facts, defaultEffort: 'off' };
	assert.equal(await send('low'), ordinary);
	assert.equal(gets, before);
});

void test('只返回名称的官方目录按当前地址、协议和完整型号补全档位，前台和其他连接不变', async () => {
	const muse = 'meta-models/muse-spark-open';
	const snapshot = 'gpt-5.5-2026-04-23';
	const gemini = 'gemini-3.1-pro-preview';
	const ids = new Map([
		['https://api.groq.com/openai/v1/models', [muse, 'qwen/qwen3.8-27b', 'openai/gpt-oss-20b']],
		['https://api.cerebras.ai/v1/models', ['kimi-k3', 'kimi-k3.1-pro', 'zai-glm-5.3-flash', 'inkling-2-small']],
		['https://api.openai.com/v1/models', [snapshot, 'gpt-5.5']],
	]);
	const stored = new Map<string, ReadonlyMap<string, ModelCatalogDetails>>();
	const sent: { reasoning_effort?: string; reasoning?: { effort?: string }; temperature?: number; tools?: unknown;
		generationConfig?: { thinkingConfig?: { thinkingLevel?: string } } }[] = [];
	let gets = 0;
	let facts: ModelCatalogDetails | undefined;
	let override: ModelOverride = {};
	const service = createModelService(credentials, { ...transport, fetch: async (input, init) => {
		const request = new Request(input, init);
		if (request.method === 'GET') {
			gets++;
			if (request.url === 'https://generativelanguage.googleapis.com/v1beta/models') {
				return Response.json({ models: [{ name: 'models/' + gemini }] });
			}
			const list = ids.get(request.url);
			return Response.json(list ? { data: list.map(id => ({ id })) } : {});
		}
		const body = await request.json() as typeof sent[number] & { model: string };
		sent.push(body);
		if (request.url.endsWith('/responses')) return reasoningResponsesStream();
		if (request.url.includes(':streamGenerateContent')) {
			const result = { candidates: [{ content: { role: 'model', parts: [{ text: 'OK' }] }, finishReason: 'STOP' }] };
			return new Response('data: ' + JSON.stringify(result) + '\n\n', { headers: { 'content-type': 'text/event-stream' } });
		}
		return reasoningChatStream(body.model);
	} }, {
		modelOverrides: () => ({ groq: { [muse]: override } }),
		catalogDetails: (provider, id) => facts ?? stored.get(provider)?.get(id),
		customProviders: () => [{ id: 'other', label: 'Other', baseUrl: 'https://example.invalid/v1', protocol: 'openai-completions', models: [muse] }],
	});
	for (const provider of ['groq', 'cerebras', 'openai', 'google']) {
		const catalog = await service.listProviderModels(provider);
		assert.equal(catalog.source, 'provider');
		stored.set(provider, catalog.details!);
	}
	const before = gets;
	const send = async (providerId: string, model: string, reasoningPreference?: 'low' | 'medium', reasoning?: string | null) => {
		const previous = sent.length;
		await service.send({ providerId, model, reasoningPreference, reasoning, tools: [], maxRetries: 0,
			messages: [{ role: 'user', content: 'Summarize.' }] });
		assert.equal(sent.length, previous + 1);
		assert.equal(sent.at(-1)?.temperature, undefined);
		assert.equal(sent.at(-1)?.tools, undefined);
		const body = sent.at(-1);
		return body?.reasoning_effort ?? body?.reasoning?.effort ?? body?.generationConfig?.thinkingConfig?.thinkingLevel;
	};
	const compare = (pref?: 'low' | 'medium') => send('groq', muse, pref);
	assert.equal(await compare(), undefined);
	assert.equal(await compare('low'), 'low');
	assert.equal(await compare('medium'), 'medium');
	assert.equal(await compare(), undefined);
	assert.equal(await send('groq', muse, 'low', null), undefined);
	assert.equal(await send('cerebras', 'kimi-k3', 'medium'), 'high');
	assert.equal(service.thinkingOffSupport?.('cerebras', 'kimi-k3.1-pro'), false);
	assert.equal(await send('cerebras', 'kimi-k3.1-pro'), undefined);
	assert.equal(await send('cerebras', 'kimi-k3.1-pro', 'medium'), 'medium');
	assert.equal(await send('cerebras', 'zai-glm-5.3-flash', 'low'), 'low');
	assert.equal(await send('cerebras', 'inkling-2-small', 'medium'), 'medium');
	assert.equal(await send('openai', snapshot, 'low'), 'low');
	assert.equal(await send('openai', snapshot, 'medium'), undefined);
	// 服务端默认高档，但内置客户端已发送低档。需要中档才允许降低的任务也不能借此升档。
	assert.equal(await send('google', gemini), 'LOW');
	assert.equal(await send('google', gemini, 'medium'), 'LOW');
	for (const [provider, model] of [['openai', 'gpt-5.5'], ['groq', 'qwen/qwen3.8-27b'], ['groq', 'openai/gpt-oss-20b'],
		['groq', muse+'-new'], ['other', muse], ['cerebras', muse]] as const) {
		assert.equal(await send(provider, model, 'medium'), await send(provider, model));
	}
	for (const changes of [{ baseUrl: 'https://example.invalid/v1' }, { baseUrl: 'https://api.groq.com/openai/v1/other' }, { protocol: 'openai-responses' },
		{ capabilities: { reasoning: false } }, { thinkingLevels: ['medium', 'low'] }]) {
		override = changes;
		assert.equal(await compare('low'), await compare());
	}
	override = {};
	for (const detail of [{ thinkingOff: 'none' }, { thinkingOff: 'none', evidence: { thinkingOff: { source: 'provider' } } }] satisfies ModelCatalogDetails[]) {
		facts = detail;
		assert.equal(service.thinkingOffSupport?.('cerebras', 'kimi-k3.1-pro'), 'none');
		assert.equal(await send('cerebras', 'kimi-k3.1-pro', 'medium'), 'none');
	}
	facts = { supportedEfforts: ['medium', 'xhigh'] };
	assert.equal(await compare('low'), 'medium');
	facts = { defaultEffort: 'medium' };
	assert.equal(await compare('low'), 'low');
	assert.equal(await compare('medium'), undefined);
	for (const detail of [{ defaultEffort: 'off' }, { defaultEffort: 'unknown' }, { supportedEfforts: [] },
		{ supportedEfforts: ['low', 'medium'] }, { reasoning: false },
		{ defaultEffort: 'high', evidence: { defaultEffort: { source: 'provider', conflict: true } } }] satisfies ModelCatalogDetails[]) {
		facts = detail;
		assert.equal(await compare('low'), await compare());
	}
	assert.equal(gets, before, '后台选档不能发起额外探测');
});

void test('Responses 按本连接可选档位发送嵌套参数，不把适配器原本发送的关闭值改成推理', async () => {
	const providerId = 'responses-effort', model = 'island';
	const baseUrl = 'https://example.invalid/v1';
	let details: ModelCatalogDetails = { reasoning: true, reportedThinkingLevels: ['high', 'medium', 'low'] };
	const sent: { reasoning?: { effort?: string } }[] = [];
	const service = createModelService(credentials, { ...transport, fetch: async (input, init) => {
		const req = new Request(input, init);
		assert.equal(req.url, baseUrl + '/responses');
		sent.push(await req.json() as typeof sent[number]);
		return reasoningResponsesStream();
	} }, {
		customProviders: () => [{ id: providerId, label: 'Remote', baseUrl, protocol: 'openai-responses', models: [model] }],
		catalogDetails: () => details,
	});
	const send = async (reasoningPreference?: 'low' | 'medium', reasoning?: string) => {
		await service.send({ providerId, model, tools: [], reasoningPreference, reasoning, maxRetries: 0,
			messages: [{ role: 'user', content: 'Summarize' }] });
		return sent.at(-1)?.reasoning?.effort;
	};
	assert.equal(await send(), 'high');
	assert.equal(await send('medium'), 'medium');
	assert.equal(await send('low', 'high'), 'high');
	details = { supportedEfforts: ['medium', 'high'], defaultEffort: 'high' };
	assert.equal(await send('low'), 'medium');
	details = { ...details, thinkingOff: 'none' };
	assert.equal(await send(), 'none');
	assert.equal(await send('low'), 'none');
});

void test('LM Studio native loaded_instances context_length caps an inflated manual override while respecting tighter overrides', async () => {
	const providerId = 'lm-studio-loaded-cap';
	const address = `${baseUrl}/v1`;
	let overrideWindow: number | undefined = 512_000;
	let discoveredDetails: Map<string, import('../../types').ModelCatalogDetails> | undefined;
	const service = createModelService(credentials, { ...transport, fetch: async (input) => {
		const url = new URL(new Request(input).url);
		if (url.hostname === 'models.dev') return Response.json({});
		if (url.pathname === '/v1/models') {
			return Response.json({ data: [{ id: 'local-qwen' }, { id: 'unloaded-model' }] });
		}
		return Response.json({ models: [
			{
				key: 'local-qwen', type: 'llm', max_context_length: 131_072,
				loaded_instances: [{ id: 'inst-1', config: { context_length: 8_192 } }],
			},
			{ key: 'unloaded-model', type: 'llm', max_context_length: 65_536 },
		] });
	} }, {
		customProviders: () => [{ id: providerId, label: 'LM Studio', baseUrl: address, protocol: 'openai-completions', models: ['local-qwen', 'unloaded-model'] }],
		modelOverrides: (): Record<string, Record<string, import('../../types').ModelOverride>> =>
			overrideWindow !== undefined ? { [providerId]: { 'local-qwen': { contextWindow: overrideWindow } } } : {},
		catalogDetails: (_provider, id) => discoveredDetails?.get(id),
	});
	const catalog = await service.listCustomModels(providerId, address);
	discoveredDetails = new Map(catalog.details);
	assert.equal(catalog.details?.get('local-qwen')?.loadedContextWindow, 8_192);
	assert.equal(catalog.details?.get('local-qwen')?.contextWindow, 8_192);
	assert.equal(catalog.details?.get('unloaded-model')?.loadedContextWindow, undefined);
	assert.equal(catalog.details?.get('unloaded-model')?.contextWindow, 65_536);
	// 运行时加载上限 8192 约束虚高的手动值 512000。
	assert.equal(service.contextLimits?.({ providerId, model: 'local-qwen' })?.contextWindow, 8_192);
	// 用户手动设置更小的值时，仍尊重用户更紧的限制。
	overrideWindow = 4_096;
	assert.equal(service.contextLimits?.({ providerId, model: 'local-qwen' })?.contextWindow, 4_096);
});

void test('Official model discovery uses the selected endpoint and falls back to Pi without the provider key', async () => {
	const urls: string[] = [];
	const service = createModelService(credentials, {
		...transport,
		fetch: async (input, init) => {
			const url = new URL(new Request(input).url);
			urls.push(url.href);
			const headers = new Headers(init?.headers);
			switch (url.origin) {
				case 'https://api.openai.com':
					assert.equal(headers.get('authorization'), 'Bearer test-key');
					return Response.json({ data: [{ id: 'new-model' }, { id: 'new-model' }] });
				case 'https://api.anthropic.com':
					assert.equal(headers.get('x-api-key'), 'test-key');
					assert.equal(headers.get('anthropic-version'), '2023-06-01');
					return new Response(null, { status: 401 });
				case 'https://pi.dev':
					assert.equal(headers.get('authorization'), null);
					assert.equal(headers.get('x-api-key'), null);
					return Response.json(url.pathname.endsWith('/anthropic') ? {
						'pi-chat': { id: 'pi-chat', type: 'chat', provider: 'anthropic', api: 'anthropic-messages', baseUrl: 'https://api.anthropic.com' },
						'other-host': { id: 'other-host', type: 'chat', provider: 'anthropic', api: 'anthropic-messages', baseUrl: 'https://unused.example/v1' },
					} : {});
				case 'https://models.dev':
					return Response.json({});
				default:
					throw new Error(`Unexpected catalog request ${url.href}`);
			}
		},
	});
	const openai = await service.listProviderModels('openai');
	assert.deepEqual(openai.models, ['new-model']);
	assert.equal(openai.source, 'provider');
	const anthropic = await service.listProviderModels('anthropic');
	assert.deepEqual(anthropic.models, ['pi-chat']);
	assert.equal(anthropic.source, 'pi');
	assert.deepEqual([...urls].sort(), [
		'https://api.openai.com/v1/models',
		'https://api.anthropic.com/v1/models',
		'https://models.dev/api.json',
		`https://pi.dev/api/models/providers/anthropic?pi-version=${PI_AI_VERSION}`,
		`https://pi.dev/api/models/providers/openai?pi-version=${PI_AI_VERSION}`,
	].sort());
});

void test('PublicCatalogCache reuses fresh memory/disk cache, validates with ETag 304, and surfaces stale fallback or timeout notices', async (t) => {
	const dir = await mkdtemp(join(tmpdir(), 'scribe-models-dev-cache-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const cacheFilePath = join(dir, 'models-dev.json');
	let now = 1_000_000;
	let calls = 0;
	let mode: 'ok' | '304' | 'timeout' | 'http-503' = 'ok';
	const seenEtags: Array<string | null> = [];
	const mockFetch: Transport['fetch'] = async (_input, init) => {
		calls++;
		seenEtags.push(new Headers(init?.headers).get('if-none-match'));
		if (mode === '304') return new Response(null, { status: 304, headers: { etag: '"v1"' } });
		if (mode === 'timeout') throw new DOMException('Timed out', 'TimeoutError');
		if (mode === 'http-503') return new Response(null, { status: 503 });
		return Response.json({ deepseek: { models: { 'deepseek-v4': { limit: { context: 1_000_000, output: 384_000 } } } } }, {
			headers: { etag: '"v1"' },
		});
	};
	const cache = createPublicCatalogCache({ cacheFilePath, ttlMs: 60_000, now: () => now });
	const first = await cache.readModelsDev(mockFetch);
	assert.equal(calls, 1);
	assert.equal(first.notice, undefined);
	assert.ok(first.data);
	// 新鲜期内命中内存缓存，不重复下载。
	const second = await cache.readModelsDev(mockFetch);
	assert.equal(calls, 1);
	assert.deepEqual(second.data, first.data);
	// 过期后携带 ETag 发起条件请求，304 零流量续期。
	now += 120_000;
	mode = '304';
	const revalidated = await cache.readModelsDev(mockFetch);
	assert.equal(calls, 2);
	assert.equal(seenEtags[1], '"v1"');
	assert.equal(revalidated.notice, undefined);
	assert.deepEqual(revalidated.data, first.data);
	// 再次过期且网络超时时，降级使用旧缓存并返回可见提示。
	now += 120_000;
	mode = 'timeout';
	const stale = await cache.readModelsDev(mockFetch);
	assert.deepEqual(stale.data, first.data);
	assert.deepEqual(stale.notice, { source: 'models.dev', status: 'stale-fallback', reason: 'timeout' });
	// 全新进程实例在新鲜期内直接命中磁盘缓存；无缓存超时返回显式 failed(timeout)。
	const reopened = createPublicCatalogCache({ cacheFilePath, ttlMs: 60_000, now: () => 1_120_000 });
	const fromDisk = await reopened.readModelsDev(mockFetch);
	assert.equal(calls, 3);
	assert.deepEqual(fromDisk.data, first.data);
	const cold = createPublicCatalogCache({ ttlMs: 60_000, now: () => now });
	const failed = await cold.readModelsDev(mockFetch);
	assert.equal(failed.data, undefined);
	assert.deepEqual(failed.notice, { source: 'models.dev', status: 'failed', reason: 'timeout' });
});

void test('Switching provider protocol keeps intrinsic model specs and does not erase remembered details on save', async () => {
	let protocol = '';
	const service = createModelService(credentials, {
		...transport,
		fetch: async (input) => {
			const url = new URL(new Request(input).url);
			if (url.hostname === 'models.dev') {
				return Response.json({
					'zhipuai-coding-plan': {
						api: 'https://open.bigmodel.cn/api/coding/paas/v4',
						npm: '@ai-sdk/openai-compatible',
						models: {
							'glm-5.3': { limit: { context: 1_000_000, output: 131_072 }, reasoning: true, tool_call: true, structured_output: true },
						},
					},
				});
			}
			return new Response(null, { status: 404 });
		},
	}, { protocols: (): Record<string, string> => (protocol ? { 'zai-coding-cn': protocol } : {}) });
	const provider = service.providers().find((entry) => entry.id === 'zai-coding-cn')!;
	const settings = normalizeSettings(null);
	settings.providerModels['zai-coding-cn'] = ['glm-5.3'];
	const defaultCatalog = await service.listProviderModels('zai-coding-cn');
	assert.equal(defaultCatalog.details?.get('glm-5.3')?.contextWindow, 1_000_000);
	rememberModelDetails(settings, provider, ['glm-5.3'], defaultCatalog.source, defaultCatalog.details);
	assert.equal(settings.providerModelDetails?.['zai-coding-cn']?.models['glm-5.3']?.contextWindow, 1_000_000);

	// 切换协议后仍返回固有规格，剥离协议专属 structuredOutput，重新保存不清空此前已存资料。
	protocol = 'anthropic-messages';
	settings.communication.protocols['zai-coding-cn'] = protocol;
	const switched = await service.listProviderModels('zai-coding-cn');
	assert.equal(switched.details?.get('glm-5.3')?.contextWindow, 1_000_000);
	assert.equal(switched.details?.get('glm-5.3')?.maxTokens, 131_072);
	assert.equal(switched.details?.get('glm-5.3')?.structuredOutput, undefined);
	rememberModelDetails(settings, provider, ['glm-5.3'], switched.source, switched.details);
	assert.equal(settings.providerModelDetails?.['zai-coding-cn']?.models['glm-5.3']?.contextWindow, 1_000_000);
	assert.equal(settings.providerModelDetails?.['zai-coding-cn']?.models['glm-5.3']?.maxTokens, 131_072);
});

void test('Unknown maxTokens is omitted from OpenAI-compatible request payloads instead of capping output at 8000', async () => {
	const providerId = 'unknown-limit-fixture';
	const address = `${baseUrl}/openai`;
	const service = createModelService(credentials, transport, {
		customProviders: () => [{
			id: providerId, label: 'Unknown Limit', baseUrl: address, protocol: 'openai-completions', models: ['brand-new-model'],
		}],
	});
	assert.deepEqual(service.contextLimits?.({ providerId, model: 'brand-new-model' }), { contextWindow: 0, maxTokens: 0 });
	await service.send({
		providerId, model: 'brand-new-model',
		messages: [{ role: 'user', content: 'Hello' }], tools: [], maxRetries: 0,
	});
	assert.equal(openAIBody.max_tokens, undefined);
	assert.equal(openAIBody.max_completion_tokens, undefined);
});

void test('Gemini discovery reads every page and keeps generation models only', async () => {
	const urls: string[] = [];
	const service = createModelService(credentials, {
		...transport,
		fetch: async (input, init) => {
			const url = new URL(new Request(input).url);
			if (url.origin === 'https://models.dev' || url.origin === 'https://pi.dev') return Response.json({});
			urls.push(url.href);
			assert.equal(new Headers(init?.headers).get('x-goog-api-key'), 'test-key');
			return url.searchParams.has('pageToken')
				? Response.json({ models: [{ name: 'models/gemini-second', supportedGenerationMethods: ['generateContent'] }] })
				: Response.json({
					models: [
						{ name: 'models/gemini-first', supportedGenerationMethods: ['generateContent'] },
						{ name: 'models/embedding', supportedGenerationMethods: ['embedContent'] },
					],
					nextPageToken: 'second',
				});
		},
	});
	const catalog = await service.listProviderModels('google');
	assert.deepEqual(catalog.models, ['gemini-first', 'gemini-second']);
	assert.equal(catalog.source, 'provider');
	assert.deepEqual(urls, [
		'https://generativelanguage.googleapis.com/v1beta/models',
		'https://generativelanguage.googleapis.com/v1beta/models?pageToken=second',
	]);
});

void test('Discovery keeps the bundled list offline and skips all sources when already cancelled', async () => {
	const urls: string[] = [];
	const controller = new AbortController();
	const service = createModelService(credentials, {
		...transport,
		fetch: async (input) => {
			urls.push(new Request(input).url);
			return new Response(null, { status: 404 });
		},
	});
	const bundled = service.providers().find((entry) => entry.id === 'deepseek')?.models.map((model) => model.id);
	assert.ok(bundled?.length);
	const catalog = await service.listProviderModels('deepseek');
	assert.deepEqual(catalog.models, bundled);
	assert.equal(catalog.source, 'bundled');
	assert.ok(catalog.details?.size);
	assert.deepEqual(urls.sort(), [
		'https://api.deepseek.com/models',
		'https://api.deepseek.com/v1/models',
		'https://models.dev/api.json',
		`https://pi.dev/api/models/providers/deepseek?pi-version=${PI_AI_VERSION}`,
	].sort());
	controller.abort();
	await assert.rejects(service.listProviderModels('openai', controller.signal), { name: 'AbortError' });
	assert.equal(urls.length, 4);
});

void test('Adding models merges exact catalog matches and keeps unpublished ids out of the picker', async () => {
	const seen: { origin: string; authorization: string | null }[] = [];
	const service = createModelService(credentials, {
		...transport,
		fetch: (input, init) => {
			const url = new URL(new Request(input).url);
			const authorization = new Headers(init?.headers).get('authorization');
			seen.push({ origin: url.origin, authorization });
			if (url.origin === 'https://openrouter.ai') return Promise.resolve(Response.json({ data: [
				{ id: 'google/gemini-3.8-flash', context_length: 250000, architecture: { input_modalities: ['text', 'image', 'audio', 'file'] },
					supported_parameters: ['reasoning', 'structured_outputs'] },
				{ id: 'new-only' },
			] }));
			if (url.origin === 'https://models.dev') return Promise.resolve(Response.json({
				openrouter: { api: 'https://openrouter.ai/api/v1', models: {
					'google/gemini-3.8-flash': { tool_call: true, limit: { context: 500000, output: 30000 }, modalities: { input: ['text', 'pdf'], output: ['text'] } },
					'public-only': { tool_call: true },
				} },
				google: { models: { 'new-only': { tool_call: true } } },
			}));
			if (url.origin === 'https://pi.dev') return Promise.resolve(Response.json({
				gemini: {
					id: 'google/gemini-3.8-flash', type: 'chat', provider: 'openrouter',
					api: 'openai-completions', baseUrl: 'https://openrouter.ai/api/v1',
					reasoning_options: [{ type: 'effort', values: ['low', 'high'] }],
				},
			}));
			return Promise.reject(new Error(`Unexpected catalog request ${url.href}`));
		},
	});
	const catalog = await service.listProviderModels('openrouter');
	assert.deepEqual(catalog.models, ['google/gemini-3.8-flash', 'new-only']);
	const details = catalog.details?.get('google/gemini-3.8-flash');
	assert.ok(details);
	assert.equal(details.contextWindow, 250000);
	assert.equal(details.maxTokens, 30000);
	assert.equal(details.tools, true);
	assert.equal(details.reasoning, true);
	assert.equal(details.structuredOutput, true);
	assert.deepEqual(details.inputModalities, ['text', 'image', 'audio', 'file', 'pdf']);
	assert.deepEqual(details.outputModalities, ['text']);
	assert.ok(details.thinkingLevels?.includes('high'));
	assert.equal(details.evidence?.contextWindow?.source, 'provider');
	assert.equal(details.evidence?.maxTokens?.source, 'models.dev');
	assert.deepEqual(details.reportedThinkingLevels, ['low', 'high']);
	assert.equal(details.evidence?.reportedThinkingLevels?.source, 'pi');
	assert.deepEqual(catalog.details?.get('new-only'), {});
	assert.deepEqual(seen.find(({ origin }) => origin === 'https://models.dev'), { origin: 'https://models.dev', authorization: null });
	assert.deepEqual(seen.find(({ origin }) => origin === 'https://pi.dev'), { origin: 'https://pi.dev', authorization: null });
	assert.deepEqual(seen.find(({ origin }) => origin === 'https://openrouter.ai'), { origin: 'https://openrouter.ai', authorization: 'Bearer test-key' });
});

void test('本地推理后端目录识别 loaded_context_length、max_model_len、meta.n_ctx_train 与 num_ctx', async () => {
	const { fetchModelList } = await import('../modelCatalog');
	const fakeFetch: typeof fetch = async () => new Response(JSON.stringify({
		data: [
			{ id: 'lmstudio', loaded_context_length: 16384, max_context_length: 131072 },
			{ id: 'vllm', max_model_len: 32768 },
			{ id: 'llamacpp', meta: { n_ctx_train: 65536 } },
			{ id: 'ollama', num_ctx: 8192 },
		],
	}), { status: 200, headers: { 'content-type': 'application/json' } });
	const result = await fetchModelList(fakeFetch, new URL('http://127.0.0.1:11434/v1/models'), {}, AbortSignal.timeout(3_000), 'custom');
	assert.equal(result.details?.get('lmstudio')?.contextWindow, 16384);
	assert.equal(result.details?.get('vllm')?.contextWindow, 32768);
	assert.equal(result.details?.get('llamacpp')?.contextWindow, 65536);
	assert.equal(result.details?.get('ollama')?.contextWindow, 8192);
});

void test('Public sources contribute matched candidates without overriding an empty account list', async () => {
	let officialAvailable = false;
	let piAvailable = true;
	const service = createModelService(credentials, {
		...transport,
		fetch: async (input) => {
			const url = new URL(new Request(input).url);
			if (url.hostname === 'api.deepseek.com') return officialAvailable
				? Response.json({ data: [] }) : new Response(null, { status: 403 });
			if (url.hostname === 'pi.dev') return piAvailable
				? Response.json({ model: { id: 'pi-candidate', type: 'chat', provider: 'deepseek',
					api: 'openai-completions', baseUrl: 'https://api.deepseek.com' } }) : new Response(null, { status: 404 });
			if (url.hostname === 'models.dev') return Response.json({
				deepseek: { api: 'https://api.deepseek.com', npm: '@ai-sdk/openai-compatible', models: {
					'public-candidate': { modalities: { input: ['text'], output: ['text'] } },
					'public-embedding': { type: 'embedding', modalities: { input: ['text'], output: ['embedding'] } },
					'public-retired': { type: 'chat', status: 'deprecated' },
				} },
			});
			throw new Error(`Unexpected catalog request ${url.href}`);
		},
	});
	const fallback = await service.listProviderModels('deepseek');
	assert.deepEqual(fallback.models, ['pi-candidate', 'public-candidate']);
	assert.deepEqual(fallback.specializedModels, ['public-embedding']);
	assert.equal(fallback.source, 'pi');
	piAvailable = false;
	const publicOnly = await service.listProviderModels('deepseek');
	assert.deepEqual(publicOnly.models, ['public-candidate']);
	assert.equal(publicOnly.source, 'models.dev');
	officialAvailable = true;
	const empty = await service.listProviderModels('deepseek');
	assert.deepEqual(empty.models, []);
	assert.deepEqual(empty.specializedModels, []);
	assert.equal(empty.source, 'provider');
});

void test('OpenCode Go discovers matching Pi routes without keeping them in the SDK catalog', async () => {
	const service = createModelService(credentials, {
		...transport,
		fetch: async (input) => {
			const url = new URL(new Request(input).url);
			if (url.hostname === 'opencode.ai') return new Response(null, { status: 503 });
			if (url.hostname === 'models.dev') return Response.json({});
			assert.equal(url.pathname, '/api/models/providers/opencode-go');
			const candidate = {
				id: 'pi-gemini', provider: 'opencode-go', type: 'chat', api: 'google-generative-ai',
				baseUrl: 'https://opencode.ai/inference/go/google/v1beta', input: ['text', 'image', 'video'], supports_video_in: true,
			};
			return Response.json({
				valid: candidate,
				'wrong-plan': { ...candidate, id: 'wrong-plan', baseUrl: 'https://opencode.ai/inference/google/v1beta' },
				'wrong-provider': { ...candidate, id: 'wrong-provider', provider: 'opencode' },
			});
		},
	});
	const before = service.providers().find(({ id }) => id === 'opencode-go')?.models;
	const catalog = await service.listProviderModels('opencode-go');
	assert.deepEqual(catalog.models, ['pi-gemini']);
	const gemini = catalog.details?.get('pi-gemini');
	assert.equal(gemini?.connectionProtocol, 'google-generative-ai');
	assert.deepEqual(gemini?.inputModalities, ['text', 'image']);
	assert.equal(gemini?.videoInput, undefined);
	assert.deepEqual(service.providers().find(({ id }) => id === 'opencode-go')?.models, before);
});

void test('catalog rows ignore web search fields while retaining supported input and function tools', async () => {
	const catalog = await fetchModelList(async () => Response.json({ data: [
		{ id: 'native', capabilities: { server_tools: { web_search: { supported: true } } }, input_modalities: ['text', 'audio', 'video'] },
		{ id: 'flag', capabilities: { native_web_search: true }, native_web_search: true },
		{ id: 'gateway', supported_parameters: ['tools', 'web_search_options', 'structured_outputs'] },
		{ id: 'web-fetch', capabilities: { server_tools: { web_fetch: { supported: true }, supported: true } } },
	] }), new URL('https://fixture.invalid/v1/models'), {}, new AbortController().signal);
	assert.deepEqual(catalog.details?.get('native'), { inputModalities: ['text', 'audio', 'video'] });
	assert.deepEqual(catalog.details?.get('flag'), {});
	assert.deepEqual(catalog.details?.get('gateway'), { tools: true, structuredOutput: true });
	assert.deepEqual(catalog.details?.get('web-fetch'), {});
});

void test('Model settings control the actual tools, reasoning and output limit sent', async () => {
	const override = { capabilities: { reasoning: true, tools: false }, thinkingLevels: ['low', 'high'] as const, maxTokens: 8 };
	const service = createModelService(credentials, transport, {
		customProviders: () => [{ id: 'custom-1', label: 'Custom', baseUrl: `${baseUrl}/openai`,
			protocol: 'openai-completions', models: ['local-model'] }],
		modelOverrides: () => ({ 'custom-1': { 'local-model': { ...override, thinkingLevels: [...override.thinkingLevels] } } }),
	});
	const send = () => service.send({ providerId: 'custom-1', model: 'local-model', messages: [], reasoning: 'high', maxTokens: 16,
		tools: [{ name: 'weather', description: 'Weather', inputSchema: { type: 'object' } }],
	});
	await send();
	assert.equal(openAIBody.reasoning_effort, 'high');
	assert.equal(openAIBody.tools, undefined);
	assert.equal(openAIBody.max_completion_tokens, 8);
	override.capabilities = { reasoning: false, tools: true };
	await send();
	assert.equal(openAIBody.reasoning_effort, undefined);
	assert.ok(Array.isArray(openAIBody.tools));
});

void test('chat effort clamps to the allow-list, remembers each model, and drives the HTTP request', async () => {
	const providerId = 'effort-test';
	const first = { providerId, model: 'first-model' };
	const second = { providerId, model: 'second-model' };
	const disabled = { providerId, model: 'disabled-model' };
	const firstKey = chatModelKey(providerId, first.model);
	const secondKey = chatModelKey(providerId, second.model);
	const settings = normalizeSettings({
		...first, providerModels: { [providerId]: [first.model, second.model, disabled.model] },
		thinkingByModel: { [firstKey]: 'xhigh', [secondKey]: 'high' },
		modelOverrides: { [providerId]: {
			[first.model]: { capabilities: { reasoning: true }, thinkingLevels: ['medium', 'off', 'low', 'xhigh'] },
			[second.model]: { capabilities: { reasoning: true }, thinkingLevels: ['low', 'high'] },
			[disabled.model]: { capabilities: { reasoning: false }, thinkingLevels: ['high'] },
		} },
	});
	const service = createModelService(credentials, transport, {
		customProviders: () => [{ id: providerId, label: 'Custom', baseUrl: `${baseUrl}/openai`,
			protocol: 'openai-completions', models: settings.providerModels[providerId] ?? [] }],
		modelOverrides: () => settings.modelOverrides,
	});
	assert.deepEqual(service.thinkingOptions(first, 'xhigh'), { levels: ['medium', 'off', 'low'], level: 'medium' });
	assert.deepEqual(service.thinkingOptions(second, 'off'), { levels: ['low', 'high'], level: 'low' });
	assert.deepEqual(service.thinkingOptions(disabled).levels, []);
	settings.thinkingByModel = updateChatThinking(settings, first, service.thinkingOptions);
	assert.deepEqual(settings.thinkingByModel, { [firstKey]: 'medium', [secondKey]: 'high' });
	await service.send({ ...first, messages: [], tools: [], reasoning: settings.thinkingByModel[firstKey] });
	assert.equal(openAIBody.reasoning_effort, 'medium');
	settings.thinkingByModel = updateChatThinking(settings, { ...first, thinkingLevel: 'off' }, service.thinkingOptions);
	assert.equal(normalizeSettings(settings).thinkingByModel[firstKey], 'off');
	await service.send({ ...first, messages: [], tools: [], reasoning: settings.thinkingByModel[firstKey] });
	assert.equal(openAIBody.reasoning_effort, undefined);
	await service.send({ ...second, messages: [], tools: [], reasoning: settings.thinkingByModel[secondKey] });
	assert.equal(openAIBody.reasoning_effort, 'high');
	await service.send({ ...disabled, messages: [], tools: [], reasoning: null });
	assert.equal(openAIBody.reasoning_effort, undefined);
});

void test('optional reasoning has an off choice without setting an effort, and required reasoning ignores an old off override', async () => {
	const optional = { providerId: 'test-openai', model: 'test-model' };
	const required = { providerId: 'zai-coding-cn', model: 'glm-5.3' };
	const service = createModelService(credentials, transport, {
		additionalProviders: [testProvider('openai-completions', true)],
		baseUrls: () => ({ [required.providerId]: `${baseUrl}/openai` }),
		modelOverrides: () => ({ [required.providerId]: { [required.model]: {
			capabilities: { reasoning: false }, thinkingLevels: ['off'],
		} } }),
	});
	const options = service.thinkingOptions(optional);
	assert.equal(options.level, undefined);
	assert.equal(options.levels[0], 'off');
	await service.send({ ...optional, messages: [], tools: [], reasoning: options.level ?? null });
	assert.equal(openAIBody.reasoning_effort, undefined);
	const saved = service.thinkingOptions(required, 'high');
	assert.ok(!saved.levels.includes('off') && saved.levels.includes('high'));
	assert.equal(saved.level, 'high');
	await service.send({ ...required, messages: [], tools: [], reasoning: saved.level });
	assert.equal(openAIBody.reasoning_effort, 'high');
});

void test('new thinking settings remember custom English values and send them literally', async () => {
	const target = { providerId: 'custom-efforts', model: 'local-model' };
	const key = chatModelKey(target.providerId, target.model);
	const settings = normalizeSettings({
		...target,
		providerModels: { [target.providerId]: [target.model] },
		thinkingByModel: { [key]: 'Ultra-fast' },
		modelOverrides: { [target.providerId]: { [target.model]: {
			capabilities: { reasoning: true }, literalThinkingLevels: true,
			thinkingLevels: ['off', 'minimal', 'low', 'max', 'Ultra-fast', '中文'],
		} } },
	});
	const service = createModelService(credentials, transport, {
		customProviders: () => [{ id: target.providerId, label: 'Custom', baseUrl: `${baseUrl}/openai`,
			protocol: 'openai-completions', models: [target.model] }],
		modelOverrides: () => settings.modelOverrides,
	});
	const options = service.thinkingOptions(target, settings.thinkingByModel[key]);
	assert.deepEqual(options, { levels: ['off', 'minimal', 'low', 'max', 'Ultra-fast'], level: 'Ultra-fast' });
	await service.send({ ...target, messages: [], tools: [], reasoning: options.level });
	assert.equal(openAIBody.reasoning_effort, 'Ultra-fast');
	await service.send({ ...target, messages: [], tools: [], reasoning: 'max' });
	assert.equal(openAIBody.reasoning_effort, 'max');
});

void test('a catalog-confirmed off level leads the levels and is sent with the catalog off value', async () => {
	const providerId = 'catalog-off';
	const model = 'catalog-model';
	const target = { providerId, model };
	const details: ModelCatalogDetails = { reasoning: true, thinkingOff: 'none', reportedThinkingLevels: ['high'] };
	const overrides: Record<string, Record<string, ModelOverride>> = {};
	const service = createModelService(credentials, transport, {
		customProviders: () => [{ id: providerId, label: 'Catalog fixture', baseUrl: `${baseUrl}/openai`,
			protocol: 'openai-completions', models: [model] }],
		modelOverrides: () => overrides,
		catalogDetails: (provider, id, address) => id === model && provider === providerId && address === `${baseUrl}/openai` ? details
			: provider === 'zai-coding-cn' && id === 'glm-5.3' ? { reasoning: true, thinkingOff: 'none' } : undefined,
	});
	const request = { ...target, messages: [{ role: 'user' as const, content: 'Reply with OK.' }], tools: [], maxTokens: 16, maxRetries: 0 };
	// 目录档位里没有「关」时补到首位，默认档位仍是目录的第一档。
	assert.deepEqual(service.thinkingOptions(target), { levels: ['off', 'high'], level: 'high' });
	await service.send({ ...request, reasoning: 'off' });
	assert.equal(openAIBody.reasoning_effort, 'none');
	await service.send(request);
	assert.equal(openAIBody.reasoning_effort, 'high');
	await service.send({ ...request, reasoningPreference: 'off' });
	assert.equal(openAIBody.reasoning_effort, 'none');
	assert.equal(openAIBody.temperature, undefined);
	await service.send({ ...request, reasoning: 'low' });
	assert.equal(openAIBody.reasoning_effort, 'high');

	// 只确认能关闭而没有给出关闭值时，「关」照旧不发送档位。
	details.thinkingOff = true;
	assert.deepEqual(service.thinkingOptions(target), { levels: ['off', 'high'], level: 'high' });
	await service.send({ ...request, reasoning: 'off' });
	assert.equal(openAIBody.reasoning_effort, undefined);

	// 用户保存过的档位列表不会被补上「关」，关闭值仍按目录发送。
	details.thinkingOff = 'none';
	overrides[providerId] = { [model]: { capabilities: { reasoning: true }, thinkingLevels: ['high'] } };
	assert.deepEqual(service.thinkingOptions(target), { levels: ['high'], level: 'high' });
	await service.send({ ...request, reasoning: null });
	assert.equal(openAIBody.reasoning_effort, 'none');

	// 内置目录标成不能关闭的模型，在线目录说能关闭就解锁。
	const unlocked = service.thinkingOptions({ providerId: 'zai-coding-cn', model: 'glm-5.3' }, 'off');
	assert.equal(unlocked.level, 'off');
	assert.ok(unlocked.levels.includes('off'));
});

void test('prompt completion sends a single text-only request with the model’s off value', async () => {
	const providerId = 'completion-fixture';
	const promptModel = { providerId, model: 'optional' };
	const details: Record<string, ModelCatalogDetails> = {
		plain: { type: 'text', reasoning: false },
		optional: { type: 'text', reasoning: true, thinkingOff: 'none' },
		required: { type: 'text', reasoning: true, thinkingOff: false },
	};
	const settings = normalizeSettings({
		completion: { ...normalizeSettings(null).completion!, enabled: true, promptModel },
		providerModels: { [providerId]: ['plain', 'optional', 'required', 'unknown'] },
		modelOverrides: { [providerId]: { optional: { thinkingLevels: ['high'] }, required: { capabilities: { reasoning: false } } } },
	});
	const requests: Record<string, unknown>[] = [];
	const models = createModelService(credentials, { ...transport, fetch: async (input, init) => {
		const request = new Request(input, init);
		requests.push(await request.json() as Record<string, unknown>);
		const chunk = { id: 'completion-fixture', object: 'chat.completion.chunk', created: 1, model: 'optional',
			choices: [{ index: 0, delta: { role: 'assistant', content: '更新' }, finish_reason: 'stop' }] };
		return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
	} }, {
		customProviders: () => [{ id: providerId, label: 'Completion fixture', baseUrl: `${baseUrl}/openai`,
			protocol: 'openai-completions', models: settings.providerModels[providerId] ?? [] }],
		modelOverrides: () => settings.modelOverrides,
		catalogDetails: (_provider, model) => details[model],
	});
	const completion = createCompletionService(settings, { getSecret: () => null }, undefined, models);
	assert.deepEqual(settings.providerModels[providerId]?.filter((model) => completion.canUsePromptModel({ providerId, model })), ['plain', 'optional']);
	const input = { doc: '按计划提交正文', cursor: 5, docVersion: 1 };
	const result = await completion.request(input, undefined, () => input);
	assert.equal(result.ok && result.text, '更新');
	assert.equal(requests.length, 1);
	assert.equal(requests[0]?.model, promptModel.model);
	assert.equal(requests[0]?.reasoning_effort, 'none');
	assert.equal(requests[0]?.tools, undefined);
	assert.equal(requests[0]?.tool_choice, undefined);
	const messages = requests[0]?.messages as { role: string; content: string }[];
	assert.deepEqual(messages.map(({ role }) => role), ['system', 'user']);
	assert.deepEqual(JSON.parse(messages[1]!.content), { prefix: '按计划提交', suffix: '正文' });

	settings.completion!.promptModel = { providerId, model: 'required' };
	assert.equal(completion.available(), false);
	assert.deepEqual(await completion.request(input, undefined, () => input), { ok: false, reason: 'unsupported' });
	await assert.rejects(async () => models.send({ ...settings.completion!.promptModel!, requireReasoningOff: true, messages: [], tools: [] }), /关闭推理/u);
	assert.equal(requests.length, 1);
});

void test('official support decides whether reasoning can be turned off on custom addresses and self-hosted models', async () => {
	const service = createModelService(credentials, transport, {});
	// 官方连接沿用本服务商的内置记录。
	assert.equal(service.thinkingOffSupport?.('zai', 'glm-5.3'), false);
	assert.equal(service.thinkingOffSupport?.('zai', 'glm-5.2'), 'none');
	assert.equal(service.thinkingOffSupport?.('azure', 'gpt-5.1'), false);
	assert.equal(service.thinkingOffSupport?.('openai', 'gpt-5.1'), 'none');
	assert.equal(service.thinkingOffSupport?.('zai', 'unknown-model'), undefined);
	// 手动添加的型号：本服务商不认识它时，看任一内置服务商的同名记录。
	assert.equal(service.thinkingOffSupport?.('anthropic', 'gpt-5.1'), 'none');

	// 另填地址：GPT-5.1 在 OpenAI 能关闭，GLM-5.3 各处都不能。
	const address = `${baseUrl}/openai`;
	const custom = createModelService(credentials, transport, { baseUrls: () => ({ zai: address, azure: address }) });
	assert.equal(custom.thinkingOffSupport?.('azure', 'gpt-5.1'), 'none');
	assert.equal(custom.thinkingOffSupport?.('zai', 'glm-5.3'), false);
	const locked = { providerId: 'zai', model: 'glm-5.3' };
	assert.ok(!custom.thinkingOptions(locked).levels.includes('off'));
	await custom.send({ ...locked, messages: [], tools: [], reasoning: 'off', maxRetries: 0 });
	assert.deepEqual(openAIBody.thinking, { type: 'enabled', clear_thinking: false });

	// 内置记录标成不能而在线目录说能：解锁后按服务商格式发出关闭。
	const confirmed = (details: ModelCatalogDetails) => createModelService(credentials, transport, {
		baseUrls: () => ({ zai: address }),
		catalogDetails: (provider, id, base) => provider === 'zai' && ['glm-5.3', 'glm-5.2'].includes(id) && base === address ? details : undefined,
	});
	const online = confirmed({ reasoning: true, thinkingOff: true });
	assert.equal(online.thinkingOptions(locked, 'off').level, 'off');
	await online.send({ ...locked, messages: [], tools: [], reasoning: 'off', maxRetries: 0 });
	assert.deepEqual(openAIBody.thinking, { type: 'disabled' });
	// 服务商官方目录明确说不能关闭时，盖过内置记录里「能关闭」的说法。
	assert.ok(!confirmed({ reasoning: true, thinkingOff: false }).thinkingOptions({ providerId: 'zai', model: 'glm-5.2' }).levels.includes('off'));

	// 自建服务商：官方说能关闭的型号确认支持推理，并把关闭值发给兼容地址。
	const hosted = createModelService(credentials, transport, {
		customProviders: () => [{ id: 'self-hosted', label: 'Self hosted', baseUrl: address, protocol: 'openai-completions', models: ['gpt-5.1', 'glm-5.3'] }],
	});
	assert.equal(hosted.thinkingOffSupport?.('self-hosted', 'gpt-5.1'), 'none');
	assert.equal(hosted.thinkingOffSupport?.('self-hosted', 'glm-5.3'), undefined);
	assert.equal(hosted.thinkingOptions({ providerId: 'self-hosted', model: 'gpt-5.1' }).levels[0], 'off');
	await hosted.send({ providerId: 'self-hosted', model: 'gpt-5.1', messages: [], tools: [], reasoning: 'off', maxRetries: 0 });
	assert.equal(openAIBody.reasoning_effort, 'none');
	// 没有任何官方记录说能关闭的型号照旧：不发送档位。
	await hosted.send({ providerId: 'self-hosted', model: 'glm-5.3', messages: [], tools: [], reasoning: 'off', maxRetries: 0 });
	assert.equal(openAIBody.reasoning_effort, undefined);
});

void test('a remembered off confirmation survives a restart and turns reasoning off on the wire', async (t) => {
	const providerId = 'remembered-off';
	const model = 'remembered-model';
	const target = { providerId, model };
	const address = `${baseUrl}/openai`;
	const launch = (settings: ScribeSettings) => {
		let catalog!: ModelCatalogStore;
		const service = createModelService(credentials, transport, {
			customProviders: () => [{ id: providerId, label: 'Remembered fixture', baseUrl: address, protocol: 'openai-completions', models: [model] }],
			modelOverrides: () => settings.modelOverrides,
			catalogProtocol: (id, id2) => catalog.protocol(id, id2),
			catalogDetails: (id, id2, base) => catalog.details(id, id2, base),
		});
		catalog = createModelCatalogStore(settings, service);
		t.after(() => catalog.dispose());
		return service;
	};
	const first = normalizeSettings(null);
	first.customProviders[providerId] = { label: 'Remembered fixture', baseUrl: address, protocol: 'openai-completions' };
	first.providerModels[providerId] = [model];
	const service = launch(first);
	// 保存服务商时记下目录的确认；之后重启，没有在线目录。
	rememberModelDetails(first, service.providers().find((entry) => entry.id === providerId)!, [model], 'provider', new Map([[model, {
		type: 'text', reasoning: true, thinkingOff: 'none', reportedThinkingLevels: ['off', 'high'],
		evidence: { thinkingOff: { source: 'provider' } },
	}]]));
	const restarted = launch(normalizeSettings(JSON.parse(JSON.stringify(first)) as ScribeSettings));
	assert.deepEqual(restarted.thinkingOptions(target), { levels: ['off', 'high'], level: 'off' });
	const request = { ...target, messages: [{ role: 'user' as const, content: 'Reply with OK.' }], tools: [], maxTokens: 16, maxRetries: 0 };
	await restarted.send({ ...request, reasoning: 'off' });
	assert.equal(openAIBody.reasoning_effort, 'none');
	await restarted.send({ ...request, reasoning: 'high' });
	assert.equal(openAIBody.reasoning_effort, 'high');
});

void test('New provider model configuration updates only an isolated draft', () => {
	const originalModels = ['alpha', 'beta'];
	const originalOverrides = { alpha: { contextWindow: 64000 }, beta: { maxTokens: 8000 } };
	const next = applyModelDraft(originalModels, originalOverrides, {
		previousModel: 'alpha', model: 'renamed', override: { maxTokens: 16000 },
	});
	assert.deepEqual(next.models, ['renamed', 'beta']);
	assert.deepEqual(next.overrides, { renamed: { maxTokens: 16000 }, beta: { maxTokens: 8000 } });
	assert.deepEqual(originalModels, ['alpha', 'beta']);
	assert.deepEqual(originalOverrides, { alpha: { contextWindow: 64000 }, beta: { maxTokens: 8000 } });
	const cleared = applyModelDraft(next.models, next.overrides, {
		previousModel: 'beta', model: 'beta', override: {},
	});
	assert.deepEqual(cleared.overrides, { renamed: { maxTokens: 16000 } });
});

void test('Every built-in provider falls into one of four categories', () => {
	const service = createModelService(credentials, transport, {});
	const categories = new Set(service.providers().map((provider) => providerCategory(provider.id)));
	assert.ok(service.providers().length > 0);
	assert.deepEqual([...categories].sort(), ['aggregator', 'domestic', 'global', 'other']);
});

void test('Provider groups preserve distinct billing products even at a shared endpoint', () => {
	const service = createModelService(credentials, transport, {});
	const groups = groupProviders(service.providers());
	const bailian = groups.find((group) => group.label === '阿里云百炼');
	const openai = groups.find((group) => group.label === 'OpenAI');
	const minimax = groups.find((group) => group.label === 'MiniMax');
	const zai = groups.find((group) => group.label === 'Z.AI');
	assert.deepEqual(bailian?.providers.map((provider) => provider.id), [
		'bailian-token-plan', 'bailian-coding-plan', 'bailian-payg',
	]);
	assert.deepEqual(groups.find(group => group.label === '千问')?.providers.map(provider => provider.id), [
		'qwen-payg-cn', 'qwen-payg', 'qwen-token-plan', 'qwen-token-plan-cn',
		'qwen-token-plan-individual', 'qwen-token-plan-individual-cn',
	]);
	assert.equal(openai?.providers.length, 2);
	assert.deepEqual(minimax?.providers.map(({ id }) => id), ['minimax', 'minimax-cn', 'minimax-m-plan', 'minimax-m-plan-cn']);
	assert.deepEqual(zai?.providers.map(({ id }) => id), ['zai', 'zai-coding-cn', 'zai-payg', 'zai-payg-cn']);
});

void test('Every preset connection has a bundled brand icon, including variants', () => {
	const providers = createModelService(credentials, transport, {}).providers();
	const missing = providers.filter(({ id }) => {
		const brand = providerIcon(id);
		return !brand?.svg?.includes('<path') && !/^data:image\/(?:png|svg\+xml);base64,/u.test(brand?.image ?? '');
	});
	assert.deepEqual(missing.map(({ id }) => id), []);
	assert.equal(providerIcon('opencode-go'), providerIcon('opencode'));
	assert.equal(providerIcon('volcengine-coding-plan'), providerIcon('volcengine-agent-plan'));
	assert.notEqual(providerIcon('google-vertex')?.svg, providerIcon('google')?.svg);
	assert.equal(providerIcon('custom-unknown'), undefined);
	assert.ok(providerIcon('openai')?.svg?.includes('<path'));
});

void test('点击获取模型才匿名补查官方档位，保存、重启和再次获取复用本地资料，过期后以新声明为准', async t => {
	const vault = await realpath(await mkdtemp(join(tmpdir(), 'scribe-effort-cache-')));
	t.after(() => rm(vault, { recursive: true, force: true }));
	const model = 'fictional-example', providerId = 'groq';
	let now = Date.now(), original = 'high';
	const docs: Request[] = [];
	let advertised: Record<string, unknown> = {};
	const sent: Array<string | undefined> = [];
	const launch = (settings: ScribeSettings) => {
		let catalog!: ModelCatalogStore;
		const service = createModelService(credentials, { ...transport, fetch: async (input, init) => {
			const req = new Request(input, init);
			if (req.method === 'POST') {
				sent.push((await req.json() as { reasoning_effort?: string }).reasoning_effort);
				return reasoningChatStream(model);
			}
			if (req.url === 'https://api.groq.com/openai/v1/models') return Response.json({ data: [{ id: model, ...advertised }] });
			if (req.url !== 'https://console.groq.com/docs/reasoning.md') return Response.json({});
			docs.push(req);
			const table = ['### [Options for Reasoning Effort (Example)](#fictional)',
				'[Example](https://console.groq.com/docs/model/' + model + ')', 'private-test-page-body',
				...['low', 'medium', 'high'].map(x => '| ' + x + ' | ' + (x === original ? 'This is the default.' : 'Optional.') + ' |')];
			return new Response(table.join('\n'), { headers: { 'content-type': 'text/markdown' } });
		} }, {
			publicCatalogCache: createPublicCatalogCache({ files: createCatalogFiles(vault), now: () => now }),
			catalogDetails: (id, name, base) => catalog.details(id, name, base),
		});
		catalog = createModelCatalogStore(settings, service);
		t.after(() => catalog.dispose());
		const provider = service.providers().find(p => p.id === providerId)!;
		const refresh = async () => {
			const result = await catalog.fetchConnection(provider, {}, service, new AbortController().signal);
			assert.deepEqual(result?.models, [model]);
			rememberModelDetails(settings, provider, [model], result.source, result.details);
			return result.details?.get(model);
		};
		const send = async (reasoningPreference?: 'low') => {
			await service.send({ providerId, model, reasoningPreference, tools: [], maxRetries: 0,
				messages: [{ role: 'user', content: 'Fictional material.' }] });
			return sent.at(-1);
		};
		return { service, refresh, send };
	};
	const settings = normalizeSettings({ providerModels: { [providerId]: [model] } });
	const first = launch(settings);
	await first.service.listProviderModels(providerId);
	assert.equal(docs.length, 0);
	const detail = await first.refresh();
	assert.equal(docs.length, 1);
	assert.equal(docs[0]!.redirect, 'error');
	const outgoingHeaders: string[] = [];
	docs[0]!.headers.forEach((_, name) => outgoingHeaders.push(name));
	assert.deepEqual(outgoingHeaders, ['accept']);
	assert.equal(detail?.evidence?.defaultEffort?.source, 'docs');
	assert.deepEqual(detail?.supportedEfforts, ['low', 'medium', 'high']);
	assert.equal(detail?.defaultEffort, 'high');
	const cache = JSON.stringify(await createCatalogFiles(vault).readEfforts());
	assert.match(cache, /fictional-example/u);
	assert.doesNotMatch(cache, /private-test-page-body|Fictional material|authorization/iu);
	assert.equal(await first.send(), undefined);
	assert.equal(await first.send('low'), 'low');
	const next = launch(normalizeSettings(JSON.parse(JSON.stringify(settings)) as ScribeSettings));
	assert.equal(await next.send('low'), 'low');
	assert.equal((await next.refresh())?.defaultEffort, 'high');
	assert.equal(docs.length, 1);
	now += 8 * 86400000;
	original = 'low';
	assert.equal((await next.refresh())?.defaultEffort, 'low');
	assert.equal(await next.send('low'), undefined);
	assert.equal(docs.length, 2);
	now += 8 * 86400000;
	advertised = { supported_reasoning_efforts: ['medium', 'high'], default_reasoning_effort: 'high' };
	assert.equal((await next.refresh())?.defaultEffort, 'high');
	assert.equal(await next.send('low'), 'medium');
	assert.equal(docs.length, 2);
});

void test('手动刷新后的官方选项优先于随插件发布的同名旧资料，普通请求和手动档位不变', async t => {
	const model = 'meta-models/muse-spark-open';
	const settings = normalizeSettings({ providerModels: { groq: [model] } });
	let catalog!: ModelCatalogStore;
	let override: ModelOverride = {};
	const requests: Array<string | undefined> = [];
	const service = createModelService(credentials, { ...transport, fetch: async (input, init) => {
		const req = new Request(input, init);
		if (req.method === 'POST') {
			requests.push((await req.json() as { reasoning_effort?: string }).reasoning_effort);
			return reasoningChatStream(model);
		}
		if (req.url === 'https://api.groq.com/openai/v1/models') return Response.json({ data: [{ id: model }] });
		if (req.url !== 'https://console.groq.com/docs/reasoning.md') return Response.json({});
		return new Response(['### [Options for Reasoning Effort (Example)](#example)',
			'[Example](https://console.groq.com/docs/model/' + model + ')',
			'| medium | Optional. |', '| high | This is the default. |'].join('\n'));
	} }, {
		modelOverrides: () => ({ groq: { [model]: override } }),
		catalogDetails: (id, name, base) => catalog.details(id, name, base),
	});
	catalog = createModelCatalogStore(settings, service);
	t.after(() => catalog.dispose());
	const provider = service.providers().find(p => p.id === 'groq')!;
	const send = async (reasoningPreference?: 'low') => {
		await service.send({ providerId: 'groq', model, reasoningPreference, messages: [{ role: 'user', content: 'Example.' }],
			tools: [], maxRetries: 0 });
		return requests.at(-1);
	};
	assert.equal(await send('low'), 'low');
	const result = await catalog.fetchConnection(provider, {}, service, new AbortController().signal);
	assert.deepEqual(result?.details?.get(model)?.supportedEfforts, ['medium', 'high']);
	assert.equal(await send(), undefined);
	assert.equal(await send('low'), 'medium');
	override = { thinkingLevel: 'high' };
	assert.equal(await send('low'), await send());
});

void test('从公开目录发现未收录型号的官网声明，仅后台按实际协议发送档位，避免 SDK 只发送开启开关', async t => {
	const model = 'org/Example-Next', providerId = 'together';
	const settings = normalizeSettings({ providerModels: { [providerId]: [model] } });
	const docs: string[] = [], sent: Array<{ reasoning_effort?: string; reasoning?: unknown }> = [];
	let catalog!: ModelCatalogStore;
	const service = createModelService(credentials, { ...transport, fetch: async (input, init) => {
		const req = new Request(input, init);
		if (req.method === 'POST') {
			sent.push(await req.json() as { reasoning_effort?: string; reasoning?: unknown });
			return reasoningChatStream(model);
		}
		if (req.url === 'https://api.together.ai/v1/models') return Response.json({ data: [{ id: model }] });
		if (req.url === 'https://models.dev/api.json') return Response.json({ togetherai: {
			id: 'togetherai', npm: '@ai-sdk/togetherai', doc: 'https://docs.together.ai/models', models: {},
		} });
		if (req.headers.get('accept') !== 'text/markdown') return Response.json({});
		docs.push(req.url);
		const body = req.url.endsWith('/llms.txt') ? '- [Reasoning](/guide/reasoning.md)'
			: ['# Reasoning effort', '| Model ID | `reasoning_effort` | Default |', '| --- | --- | --- |',
				'| org/Example-Next | low, medium, high | high |'].join('\n');
		return new Response(body, { headers: { 'content-type': 'text/markdown' } });
	} }, { publicCatalogCache: createPublicCatalogCache(), catalogDetails: (id, name, base) => catalog.details(id, name, base) });
	catalog = createModelCatalogStore(settings, service);
	t.after(() => catalog.dispose());
	const provider = service.providers().find(p => p.id === providerId)!;
	await service.listProviderModels(providerId);
	assert.equal(docs.length, 0);
	const result = await catalog.fetchConnection(provider, {}, service, new AbortController().signal);
	assert.ok(result);
	rememberModelDetails(settings, provider, [model], result.source, result.details);
	assert.deepEqual(docs, ['https://docs.together.ai/llms.txt', 'https://docs.together.ai/guide/reasoning.md']);
	assert.equal(result.details?.get(model)?.defaultEffort, 'high');
	for (const reasoningPreference of [undefined, 'low', 'medium', undefined] as const) {
		await service.send({ providerId, model, reasoningPreference, tools: [], maxRetries: 0,
			messages: [{ role: 'user', content: 'Fictional material.' }] });
	}
	assert.deepEqual(sent.map(row => row.reasoning_effort), [undefined, 'low', 'medium', undefined]);
	assert.ok(sent.every(row => row.reasoning === undefined));
	assert.equal(docs.length, 2);
});

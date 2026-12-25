import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import test from 'node:test';
import type { ConfiguredModelType, CredentialStore, ModelConnection, ModelService, ScribeSettings } from '../../types';
import { embeddingRoute, providerEmbeddings, type EmbeddingInput } from '../embeddings';
import { createNodeFetch } from '../nodeFetch';
import { createModelService } from '../providers';
import { createModelCatalogStore, rememberModelDetails, type ModelCatalogStore } from '../../orchestration/storage/modelCatalogStore';
import { normalizeSettings } from '../../orchestration/settings/defaults';
import { createRuntimeModelCatalog } from '../../orchestration/settings/runtimeModelCatalog';
import { fetchModelList } from '../modelCatalog';
import { fetchOfficialModelCatalog } from '../modelCatalogProviders';
import { sourceConsent, restorePreferences, migrateLocalModel } from '../../orchestration/semantic/preferences';
import { EmbeddingService, builtinRef } from '../../orchestration/semantic/backend';
import { isTextModel } from '../../orchestration/settings/modelAvailability';
import { isModelOffered } from '../../orchestration/settings/mediaSettings';

const signal = new AbortController().signal;
const connection: ModelConnection = { api: 'openai-completions', baseUrl: 'https://example.test/v1/', source: 'configured' };
const input: EmbeddingInput = { providerId: 'custom', model: 'e', signal, input: ['文档一', '文档二'], query: false };
const credentials = { read: async () => ({ type: 'api_key' as const, key: 'fixture' }) };

void test('向量请求只在数据发出后登记，断流有发送记录，正常返回的用量只登记一次', async t => {
	let received = 0;
	const server = http.createServer((request, response) => {
		request.resume();
		request.once('end', () => {
			if (++received === 1) { response.destroy(); return; }
			response.setHeader('content-type', 'application/json').end(JSON.stringify({
				data: [{ index: 0, embedding: [1, 2] }], usage: { prompt_tokens: 17 },
			}));
		});
	});
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	t.after(() => { server.close(); server.closeAllConnections(); });
	const endpoint = server.address();
	assert.ok(endpoint && typeof endpoint === 'object');
	const local = { ...connection, baseUrl: 'http://127.0.0.1:' + endpoint.port + '/v1' };
	const events: string[] = [];
	const sample: EmbeddingInput = {
		...input, input: ['计量样本'], onDispatch: () => { events.push('sent'); },
		onUsage: usage => { events.push('usage-' + usage.tokens); },
	};
	const cancelled = new AbortController();
	await assert.rejects(providerEmbeddings({ ...sample, signal: cancelled.signal }, local, credentials,
		createNodeFetch(() => { cancelled.abort(); return undefined; })), { name: 'AbortError' });
	assert.deepEqual(events, []);
	assert.equal(received, 0);
	const fetcher = createNodeFetch(() => undefined);
	await assert.rejects(providerEmbeddings(sample, local, credentials, fetcher));
	assert.deepEqual(events, ['sent']);
	await providerEmbeddings(sample, local, credentials, fetcher);
	assert.deepEqual(events, ['sent', 'sent', 'usage-17']);
	assert.equal(received, 2);
});

void test('模型目录区分 OpenAI 型号、Gemini 方法、向量输出、服务商声明和普通聊天', async () => {
	const list = await fetchModelList(async () => Response.json({ data: [
		{ id: 'text-embedding-3-small' }, { id: 'models/gemini-f', supportedGenerationMethods: ['embedContent'] },
		{ id: 'vec', output_modalities: ['embedding'] }, { id: 'BAAI/bge-m3' }, { id: 'Qwen/Qwen3-Embedding-8B' },
		{ id: 'explicit', type: 'embedding' }, { id: 'disabled', type: 'embedding', enabled: false },
		{ id: 'regular-chat' }, { id: 'text-embedding-chat', type: 'chat' }, { id: 'rerank', type: 'reranker' },
	] }), new URL('https://example.test/v1/models'), {}, signal);
	assert.deepEqual(list.models, ['regular-chat', 'text-embedding-chat']);
	assert.equal(list.details?.has('disabled'), false);
	for (const id of ['text-embedding-3-small', 'gemini-f', 'vec', 'BAAI/bge-m3', 'Qwen/Qwen3-Embedding-8B', 'explicit']) {
		const type: ConfiguredModelType | undefined = list.details?.get(id)?.type;
		assert.equal(type, 'embedding', id);
		assert.equal(isModelOffered('custom', id, type), true);
		assert.equal(isTextModel({ modelOverrides: {} }, { providerId: 'custom', model: id }, () => type), false);
	}
});

void test('OpenRouter 独立目录并入嵌入列表，次要目录失败仍可获取聊天模型', async () => {
	for (const offline of [false, true]) {
		const result = await fetchOfficialModelCatalog('openrouter', 'https://openrouter.ai/api/v1', credentials as unknown as CredentialStore,
			async (url, init) => {
				if (new Request(url).url.endsWith('/embeddings/models')) {
					assert.equal(new Headers(init?.headers).has('authorization'), false);
					if (offline) throw new Error('offline');
					return Response.json({ data: [{ id: 'custom/a-vector' }] });
				}
				return Response.json({ data: [{ id: 'chat' }] });
			}, signal);
		assert.deepEqual(result?.models, ['chat']);
		assert.equal(result?.details?.get('custom/a-vector')?.type, offline ? undefined : 'embedding');
	}
});

void test('嵌入接口复用服务商凭据，保持批次顺序，拒绝错误地址、异常维度和失效授权', async () => {
	const rows = await providerEmbeddings(input, connection, credentials, async (url, init) => {
		assert.equal(new Request(url).url, 'https://example.test/v1/embeddings');
		assert.equal(init?.redirect, 'error');
		assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer fixture');
		assert.deepEqual(JSON.parse(await new Request('https://example.test', init).text()), { model: 'e', input: input.input });
		return Response.json({ data: [{ index: 1, embedding: [1, 0] }, { index: 0, embedding: [0, 3] }] });
	});
	assert.deepEqual(rows.map(row => [...row]), [[0, 1], [1, 0]]);
	await assert.rejects(providerEmbeddings({ ...input, dimensions: 512 }, connection, credentials,
		async () => Response.json({ data: [{ index: 0, embedding: [1, 0] }, { index: 1, embedding: [1, 0] }] })));
	const never = (): never => assert.fail('unauthorized request');
	await assert.rejects(providerEmbeddings({ ...input, authorize: () => { throw new Error('revoked'); } }, connection, credentials, never));
	await assert.rejects(providerEmbeddings(input, connection, { read: async () => undefined }, never));
	for (const baseUrl of ['http://remote.test', 'https://name@example.test', 'https://example.test/v1?key=q']) {
		assert.equal(embeddingRoute('test', 'e', { ...connection, baseUrl }), undefined);
	}
});

void test('Gemini 与 Cohere 用独立的查询/文档参数，火山多模态接口逐条生成向量', async () => {
	for (const query of [true, false]) {
		const gemini = await providerEmbeddings({ ...input, query }, { ...connection, api: 'google-generative-ai' }, credentials,
			async (url, init) => {
				assert.equal(new Request(url).url, 'https://example.test/v1/models/e:batchEmbedContents');
				assert.equal(new Headers(init?.headers).get('x-goog-api-key'), 'fixture');
				const payload = JSON.parse(await new Request('https://example.test', init).text()) as { requests: { taskType: string }[] };
				assert.equal(payload.requests[1]!.taskType, query ? 'RETRIEVAL_QUERY' : 'RETRIEVAL_DOCUMENT');
				return Response.json({ embeddings: [{ values: [1, 2] }, { values: [2, 1] }] });
			});
		const cohere = await providerEmbeddings({ ...input, query }, { ...connection, baseUrl: 'https://api.cohere.com/v1' },
			credentials, async (url, init) => {
				assert.equal(new Request(url).url, 'https://api.cohere.com/v2/embed');
				assert.match(await new Request('https://example.test', init).text(), query ? /search_query/u : /search_document/u);
				return Response.json({ embeddings: { float: [[1, 2], [2, 1]] } });
			});
		assert.deepEqual(cohere, gemini);
	}
	let calls = 0;
	const ark = await providerEmbeddings({ ...input, model: 'doubao-embedding-vision', providerId: 'volcengine-doubao' },
		connection, credentials, async (_url, init) => {
			const value = JSON.parse(await new Request('https://example.test', init).text()) as { input: { text: string }[] };
			assert.deepEqual(value.input, [{ type: 'text', text: input.input[calls++] }]);
			return Response.json({ data: { embedding: [1, 2] } });
		});
	assert.equal(calls, 2);
	assert.equal(ark.length, 2);
});

void test('新库内置推理、旧库保留 LM Studio，已授权的嵌入服务不可换地址或扩大资料范围', async () => {
	const fresh = restorePreferences(undefined);
	const migrated = normalizeSettings(null);
	const old = migrateLocalModel(migrated, { notes: true, model: 'bge', port: 1234 });
	assert.deepEqual(fresh.notes.model, builtinRef);
	assert.equal(migrated.customProviders[old.ref.providerId]?.baseUrl, 'http://127.0.0.1:1234/v1');
	const settings = { disabledProviderIds: [], modelOverrides: { custom: { e: { type: 'embedding' } } },
		providerModels: { custom: ['e', 'chat'] }, communication: { credentialIds: {} } } as unknown as ScribeSettings;
	let route = connection;
	const models = { providers: () => [], modelConnection: () => route, embed: async (req: EmbeddingInput) => {
		req.authorize?.(embeddingRoute('custom', 'e', route)!.endpoint);
		return [new Float32Array([1, 0])];
	} } as unknown as ModelService;
	const backend = new EmbeddingService('/', () => ({ settings, models }));
	assert.deepEqual(backend.options().map(o => o.model), [builtinRef.model, 'e']);
	const provider = { providerId: 'custom', model: 'e' };
	const config = { ...fresh.chats, model: provider, enabled: true };
	const run = (source: 'notes' | 'chats') => backend.embed(provider, ['private'], { signal, query: false, authorize() {
		if (!config.consent || config.consent !== sourceConsent(source, config, backend)) throw new Error('Access denied.');
	} });
	await assert.rejects(run('chats'));
	config.consent = sourceConsent('chats', config, backend);
	assert.notEqual(backend.target(builtinRef)?.space, backend.target(provider)?.space);
	assert.equal((await run('chats')).length, 1);
	await assert.rejects(run('notes'));
	route = { ...connection, baseUrl: 'https://other.test/v1' };
	await assert.rejects(run('chats'));
	settings.disabledProviderIds.push('custom');
	assert.deepEqual(backend.options().map(o => o.model), [builtinRef.model]);
});

void test('从目录保存的 OpenRouter 嵌入模型在重启和 Agent 任务中仍能检索，未知模型不会继承专用连接', async t => {
	const id = 'openrouter', model = 'openai/text-embedding-3-small';
	const settings = normalizeSettings(null);
	const key: CredentialStore = { ...credentials, readSecret: credentials.read, list: async () => [],
		modify: async (_id, change) => change(undefined), delete: async () => {} };
	let catalog!: ModelCatalogStore;
	let models!: ModelService;
	const runtime = createRuntimeModelCatalog(settings, () => models, (...args) => catalog.details(...args));
	let calls = 0;
	models = createModelService(key, {
		fetch: async (url, init) => {
			calls++;
			assert.equal(new Request(url).url, 'https://openrouter.ai/api/v1/embeddings');
			assert.equal(init?.method, 'POST');
			return Response.json({ data: [{ index: 0, embedding: new Array<number>(1536).fill(1) }] });
		},
		configure() {}, logs: () => [],
	}, {
		catalogDetails: (...args) => runtime.active() ? runtime.details(...args) : catalog.details(...args),
		baseUrls: () => settings.communication.baseUrls,
	});
	const provider = models.providers().find(p => p.id === id)!;
	settings.providerModels[id] = [model];
	rememberModelDetails(settings, provider, [model], 'provider',
		new Map([[model, { type: 'embedding', connectionProtocol: 'openai-completions' }]]));
	Object.assign(settings, normalizeSettings(JSON.parse(JSON.stringify(settings)) as ScribeSettings));
	catalog = createModelCatalogStore(settings, models);
	t.after(() => catalog.dispose());
	const backend = new EmbeddingService('/', () => ({ settings, models }));
	const selection = { providerId: id, model };
	assert.deepEqual(backend.options().map(o => o.model), [builtinRef.model, model]);
	const identity = backend.target(selection)!.identity;
	const options = { signal, query: true, authorize: (target: { identity: string }) => assert.equal(target.identity, identity) };
	await runtime.withPreparedModels(async () => {
		assert.equal(models.modelType?.(id, model), 'embedding');
		assert.equal(models.modelConnection(id, 'unlisted-embedding-test').issue, 'missing-protocol');
		assert.equal((await backend.embed(selection, ['样例'], options))[0]?.length, 1536);
		settings.communication.baseUrls[id] = 'https://other.test/v1';
		await assert.rejects(backend.embed(selection, ['样例'], options));
	});
	assert.equal(calls, 1);
});

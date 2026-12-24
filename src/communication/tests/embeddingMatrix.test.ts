import assert from 'node:assert/strict';
import test from 'node:test';
import { createModelService } from '../providers';
import { embeddingRoute, providerEmbeddings } from '../embeddings';
import { embeddingOptions, embeddingProfile } from '../embeddingProfiles';
import { mergeEmbeddingCatalog, supplementEmbeddings } from '../embeddingCatalog';
import { signedBedrockHeaders } from '../embeddingAuth';
import { fetchAccountModelCatalog } from '../modelCatalogAccounts';
import { fetchModelList } from '../modelCatalog';
import { createModelCatalogStore, rememberModelDetails, type ModelCatalogStore } from '../../orchestration/storage/modelCatalogStore';
import { normalizeSettings } from '../../orchestration/settings/defaults';
import { isTextModel } from '../../orchestration/settings/modelAvailability';
import type { CredentialStore, ScribeSettings, Transport } from '../../types';

const signal = new AbortController().signal;
const key = { type: 'api_key' as const, key: 'fixture' };
const credentials: CredentialStore = { read: async () => key, readSecret: async () => key,
	list: async () => [], modify: async (_id, fn) => fn(undefined), delete: async () => {} };
const cf = 'a'.repeat(32);
const service = (name: string) => 'https://' + name;
const paths: [string, string, string, string?][] = [
	['openai', 'text-embedding-3-small', 'api.openai.com/v1/embeddings'],
	['qwen-payg-cn', 'qwen3.7-text-embedding-flash', 'cn-beijing.maas.qianwenaiapi.com/compatible-mode/v1/embeddings'],
	['qwen-payg', 'qwen3.7-text-embedding', 'ap-southeast-1.maas.qwencloudapi.com/compatible-mode/v1/embeddings'],
	['bailian-payg', 'text-embedding-v4', 'dashscope.aliyuncs.com/compatible-mode/v1/embeddings'],
	['zai-payg-cn', 'embedding-3', 'open.bigmodel.cn/api/paas/v4/embeddings'],
	['openrouter', 'first-party/fixture', 'openrouter.ai/api/v1/embeddings'],
	['opencode', 'text-embedding-3-small', 'opencode.ai/inference/openai/v1/embeddings'],
	['opencode-go', 'qwen3-embedding-8b', 'opencode.ai/inference/go/openai/v1/embeddings'],
	['vercel-ai-gateway', 'openai/text-embedding-3-small', 'ai-gateway.vercel.sh/v1/embeddings'],
	['mistral', 'mistral-embed', 'api.mistral.ai/v1/embeddings'],
	['fireworks', 'fireworks/qwen3-embedding-8b', 'api.fireworks.ai/inference/v1/embeddings'],
	['nvidia', 'nvidia/llama-3.2-nv-embedqa-1b-v1', 'integrate.api.nvidia.com/v1/embeddings'],
	['huggingface', 'example/sentence-vector', 'router.huggingface.co/v1/embeddings'],
	['google', 'gemini-embedding-2', 'generativelanguage.googleapis.com/v1beta/models/gemini-embedding-2:batchEmbedContents'],
	['google-vertex', 'gemini-embedding-001', 'us-central1-aiplatform.googleapis.com/v1/projects/fixture/locations/us-central1/publishers/google/models/gemini-embedding-001:predict'],
	['azure', 'text-embedding-3-small', 'demo.openai.azure.com/openai/v1/embeddings', 'https://demo.openai.azure.com'],
	['amazon-bedrock', 'amazon.titan-embed-text-v2:0', 'bedrock-runtime.eu-west-1.amazonaws.com/model/amazon.titan-embed-text-v2%3A0/invoke'],
	['baseten', 'not-required', 'model-abcdef.api.baseten.co/environments/production/sync/v1/embeddings', 'https://model-abcdef.api.baseten.co/environments/production/sync/v1'],
	['cloudflare-ai-gateway', '@cf/baai/bge-m3', `api.cloudflare.com/client/v4/accounts/${cf}/ai/v1/embeddings`],
	['cloudflare-ai-gateway', 'text-embedding-3-small', `gateway.ai.cloudflare.com/v1/${cf}/lab/openai/embeddings`, `https://gateway.ai.cloudflare.com/v1/${cf}/lab/openai`],
	['google-vertex', 'gemini-embedding-2', 'aiplatform.us.rep.googleapis.com/v1/projects/fixture/locations/us/publishers/google/models/gemini-embedding-2:embedContent'],
	['google-vertex', 'multimodalembedding@001', 'us-central1-aiplatform.googleapis.com/v1/projects/fixture/locations/us-central1/publishers/google/models/multimodalembedding@001:predict'],
	['amazon-bedrock', 'amazon.nova-2-multimodal-embeddings-v1:0', 'bedrock-runtime.eu-west-1.amazonaws.com/model/amazon.nova-2-multimodal-embeddings-v1%3A0/invoke'],
	['amazon-bedrock', 'cohere.embed-v4:0', 'bedrock-runtime.eu-west-1.amazonaws.com/model/cohere.embed-v4%3A0/invoke'],
	['cloudflare-workers-ai', '@cf/baai/bge-m3', `api.cloudflare.com/client/v4/accounts/${cf}/ai/v1/embeddings`],
	['volcengine-doubao', 'doubao-embedding-vision-251215', 'ark.cn-beijing.volces.com/api/v3/embeddings/multimodal'],
	['volcengine-agent-plan', 'doubao-embedding-vision', 'ark.cn-beijing.volces.com/api/plan/v3/embeddings/multimodal'],
	['volcengine-coding-plan', 'doubao-embedding-vision', 'ark.cn-beijing.volces.com/api/coding/v3/embeddings/multimodal'],
	['together', 'BAAI/bge-large-en-v1.5', 'api.together.ai/v1/embeddings'],
	['qwen-payg-cn', 'qwen3-vl-embedding', 'cn-beijing.maas.qianwenaiapi.com/api/v1/services/embeddings/multimodal-embedding/multimodal-embedding'],
];

for (const [providerId, model, target, baseUrl] of paths) void test(`嵌入模型目录、添加、持久化和推理合同 · ${providerId} / ${model}`, async t => {
	const sent: { url: string; headers: Headers; body: Record<string, unknown> }[] = [];
	const settings = normalizeSettings(null);
	if (baseUrl) settings.communication.baseUrls[providerId] = baseUrl;
	const fetch: Transport['fetch'] = async (resource, init) => {
		const req = new Request(resource, init);
		const url = new URL(req.url);
		if (req.method === 'POST') {
			const body = await req.json() as Record<string, unknown>;
			sent.push({ url: req.url, headers: req.headers, body });
			const rows = Array.isArray(body.input) ? body.input : Array.isArray(body.requests) ? body.requests : [{}];
			const vec = [3, 4];
			if (url.pathname.endsWith(':batchEmbedContents')) return Response.json({ embeddings: rows.map(() => ({ values: vec })) });
			if (url.pathname.endsWith(':embedContent')) return Response.json({ embedding: { values: vec } });
			if (url.pathname.endsWith('@001:predict')) return Response.json({ predictions: [{ textEmbedding: vec }] });
			if (url.pathname.endsWith(':predict')) return Response.json({ predictions: [{ embeddings: { values: vec } }] });
			if (url.pathname.includes('nova-2-')) return Response.json({ embeddings: [{ embedding: vec }] });
			if (url.pathname.includes('cohere.embed-')) return Response.json({ embeddings: { float: [vec] } });
			if (url.pathname.endsWith('/invoke')) return Response.json({ embedding: vec });
			if (url.pathname.endsWith('/multimodal')) return Response.json({ data: { embedding: vec } });
			if (url.pathname.endsWith('/multimodal-embedding')) return Response.json({ output: { embeddings: [{ index: 0, embedding: vec }] } });
			return Response.json({ data: rows.map((_, index) => ({ index, embedding: vec })).reverse() });
		}
		if (url.pathname === '/inference/go/v1/usage') {
			const window = { status: 'ok', percent: 50 };
			return Response.json({ usage: { rolling: window, weekly: window, monthly: window } });
		}
		if (url.hostname.endsWith('api.baseten.co')) return new Response(null, { status: 404 });
		if (url.hostname === 'huggingface.co') return Response.json([
			{ id: model, inferenceProviderMapping: [{ task: 'feature-extraction', status: 'live' }] },
			{ id: 'not-served', inferenceProviderMapping: [{ task: 'feature-extraction', status: 'offline' }] },
			{ id: 'classifier', inferenceProviderMapping: [{ task: 'zero-shot-classification', status: 'live' }] },
		]);
		if (url.hostname === 'openrouter.ai' && url.pathname.endsWith('embeddings/models')) return Response.json({ data: [{ id: model }] });
		if (url.hostname === 'api.cloudflare.com') return Response.json({ result: [{ name: model, task: { name: 'Text Embeddings' } }] });
		if (url.pathname === '/inference-profiles') return Response.json({ inferenceProfileSummaries: [] });
		if (url.pathname === '/foundation-models') return Response.json({ modelSummaries:
			url.searchParams.get('byOutputModality') === 'EMBEDDING' ? [{ modelId: model, outputModalities: ['EMBEDDING'] }] : [] });
		if (url.pathname.endsWith('/models') || url.pathname.endsWith('/models/user')) {
			const omit = ['huggingface', 'openrouter', 'bailian-payg', 'zai-payg-cn', 'qwen-payg', 'qwen-payg-cn', 'google-vertex'].includes(providerId);
			return Response.json({ data: [{ id: 'chat-model' }, ...omit ? [] : [{ id: model }]] });
		}
		return new Response(null, { status: 404 });
	};
	let catalog!: ModelCatalogStore;
	const options = {
		baseUrls: () => settings.communication.baseUrls, modelOverrides: () => settings.modelOverrides,
		catalogDetails: (provider: string, id: string, address?: string) => catalog?.details(provider, id, address),
	};
	const transport: Transport = { fetch, configure() {}, logs: () => [] };
	const create = () => createModelService(credentials, transport, options);
	let models = create();
	catalog = createModelCatalogStore(settings, models);
	const provider = models.providers().find(p => p.id === providerId)!;
	const result = await catalog.fetchConnection(provider, { baseUrl }, models, signal);
	assert.equal(result?.details?.get(model)?.type, 'embedding');
	assert.ok(result?.specializedModels?.includes(model));
	assert.equal(result?.models.includes(model), false);
	assert.equal(result?.details?.has('classifier'), false);
	settings.providerModels[providerId] = [model];
	rememberModelDetails(settings, provider, [model], result.source, result.details);
	const resource = providerId === 'amazon-bedrock' ? { region: 'eu-west-1' } : providerId.startsWith('cloudflare-')
		? { accountId: cf, gatewayId: 'lab' } : providerId === 'google-vertex' ? { region: model === 'gemini-embedding-2' ? 'us' : 'us-central1', projectId: 'fixture' }
		: providerId === 'azure' ? { deployment: 'production-vector' } : {};
	settings.modelOverrides[providerId] = { [model]: { embedding: { ...resource, batchSize: 1 } } };
	catalog.dispose();
	Object.assign(settings, normalizeSettings(JSON.parse(JSON.stringify(settings)) as ScribeSettings));
	models = create();
	catalog = createModelCatalogStore(settings, models);
	t.after(() => catalog.dispose());
	assert.equal(models.modelType?.(providerId, model), 'embedding');
	assert.equal(isTextModel(settings, { providerId, model }, models.modelType), false);
	for (const query of [false, true]) {
		const input = query ? ['如何找回原文？'] : ['记事本的日期', '今天有两场讨论。'];
		const vectors = await models.embed!({ providerId, model, input, signal, query });
		assert.equal(vectors.length, input.length);
		assert.ok(vectors.every(v => v.length === 2 && Math.abs(v[0]! - .6) < 1e-6));
	}
	assert.equal(sent.length, 3);
	assert.ok(sent.every(r => r.url === service(target)), sent.map(r => r.url).join(','));
	if (providerId === 'azure') {
		assert.equal(sent[0]!.headers.get('api-key'), key.key);
		assert.equal(sent[0]!.body.model, 'production-vector');
	}
	if (providerId === 'cloudflare-ai-gateway') assert.equal(sent[0]!.headers.get('cf-aig-gateway-id'), baseUrl ? null : 'lab');
	if (providerId === 'baseten') assert.equal(sent[0]!.headers.get('authorization'), 'Api-Key ' + key.key);
	if (model.includes('nova-2-')) assert.match(JSON.stringify(sent[2]!.body), /TEXT_RETRIEVAL/u);
	if (providerId === 'google-vertex' && model === 'gemini-embedding-2') {
		assert.match(JSON.stringify(sent[2]!.body), /task: search result/u);
		assert.ok('content' in sent[2]!.body && !('instances' in sent[2]!.body));
	}
	if (providerId === 'nvidia') assert.deepEqual(sent.map(r => r.body.input_type), ['passage', 'passage', 'query']);
	if (providerId === 'google') {
		assert.match(JSON.stringify(sent[0]!.body), /title: none/u);
		assert.match(JSON.stringify(sent[2]!.body), /task: search result/u);
	}
});

void test('型号维度、上限、回放及取消校验不受其他模型影响', async () => {
	assert.deepEqual(embeddingProfile('qwen-payg-cn', 'qwen3.7-text-embedding-flash').dimensions, [256, 512, 768, 1024]);
	assert.deepEqual(embeddingOptions('qwen-payg-cn', 'text-embedding-v4', { batchSize: 11, dimensions: 2560 }), {});
	const providerId = 'qwen-payg-cn', model = 'text-embedding-v4';
	const widths: number[] = [];
	const count = 64;
	await providerEmbeddings({ providerId, model, query: true, signal, input: Array.from({ length: 23 }, (_, i) => '问题' + i) },
		{ source: 'configured', api: 'openai-completions', baseUrl: 'https://example.test/v1' }, credentials, async (url, init) => {
			const payload = await new Request(url, init).json() as { input: string[]; dimensions: number };
			widths.push(payload.input.length);
			assert.equal(payload.dimensions, count);
			return Response.json({ data: payload.input.map((_, index) => ({ index, embedding: Array<number>(count).fill(1) })) });
		}, { dimensions: count, batchSize: 10 });
	assert.deepEqual(widths, [10, 10, 3]);
	assert.equal(embeddingRoute('azure', model, { source: 'configured', api: 'openai-completions', baseUrl: 'https://a.openai.azure.com.example.com' }), undefined);
});

void test('按量目录区分显式文字、禁用、重排、异步文件、NVIDIA 与多模态', async () => {
	const items = ['qwen3.7-text-embedding-flash', 'nvidia/nemotron-3.5-embed-1b', 'qwen3-vl-embedding', 'qwen3-vl-rerank', 'text-embedding-async-v1'];
	const result = await fetchModelList(async () => Response.json({ data: [...items.map(id => ({ id })),
		{ id: 'qwen3.7-text-embedding', enabled: false }, { id: 'text-embedding-chat', type: 'chat' }] }),
	new URL('https://example.test/models'), {}, signal);
	assert.deepEqual(result.models, ['text-embedding-chat']);
	assert.deepEqual(result.unavailable, ['qwen3.7-text-embedding']);
	assert.deepEqual(items.map(id => result.details?.get(id)?.type), ['embedding', 'embedding', 'embedding', 'rerank', 'other']);
});

void test('已禁用的嵌入型号不会被其他目录或文档候选复活，空身份不读取默认 AWS 配置', async () => {
	const model = 'text-embedding-3-small';
	const base = { source: 'provider' as const, models: ['chat'], specializedModels: [model], details: new Map([[model, { type: 'embedding' as const }]]) };
	const blocked = { source: 'provider' as const, models: [], unavailable: [model] };
	const refreshed = supplementEmbeddings('openai', '', mergeEmbeddingCatalog(base, blocked), blocked);
	assert.equal(refreshed.specializedModels?.includes(model), false);
	assert.equal(refreshed.details?.has(model), false);
	assert.deepEqual(supplementEmbeddings('custom', '', { ...base, unavailable: [model] }).specializedModels, []);
	await assert.rejects(signedBedrockHeaders(new URL('https://bedrock.us-east-1.amazonaws.com'), 'GET', {}), /profile/u);
});

void test('目录暂时不可用或只剩文档时不恢复已停用的嵌入型号，直到同一入口重新报告可用', async t => {
	const id = 'text-embedding-3-large';
	const settings = normalizeSettings(null);
	const models = createModelService(credentials, { fetch: async () => new Response(null, { status: 404 }), configure() {}, logs: () => [] });
	const store = createModelCatalogStore(settings, models);
	t.after(() => store.dispose());
	const provider = models.providers().find(p => p.id === 'openai')!;
	const listed = { models: [], specializedModels: [id], details: new Map([[id, { type: 'embedding' as const }]]) };
	rememberModelDetails(settings, provider, [id], 'provider', listed.details);
	const refresh = (listProviderModels: typeof models.listProviderModels) => store.fetchConnection(provider, {},
		{ listProviderModels, listCustomModels: (...args) => models.listCustomModels(...args) }, signal);
	await refresh(async () => ({ models: [], source: 'provider', unavailable: [id] }));
	await refresh(async () => { throw new Error('offline'); });
	assert.equal(store.details(provider.id, id), undefined);
	await refresh(async () => ({ ...listed, source: 'docs' }));
	assert.equal(store.details(provider.id, id), undefined);
	await refresh(async () => ({ ...listed, source: 'provider' }));
	assert.equal(store.details(provider.id, id)?.type, 'embedding');
});

for (const path of ['v1', 'api']) void test(`Ollama /${path} 按能力发现已改名的本地嵌入模型并通过对应协议推理`, async () => {
	const id = 'local-ollama', model = 'my-vector:latest';
	const alias = 'text-embedding-chat:latest';
	const baseUrl = `http://127.0.0.1:${path === 'v1' ? 11434 : 11435}/${path}`;
	const fetch: Transport['fetch'] = async (request, init) => {
		const req = new Request(request, init);
		const url = new URL(req.url);
		switch (url.pathname) {
			case '/api/tags': return Response.json({ models: [{ name: model }, { name: alias }] });
			case '/v1/models': return Response.json({ data: [{ id: model }, { id: alias }] });
			case '/api/show': return Response.json({ capabilities: [(await req.json() as { model: string }).model === model ? 'embedding' : 'completion'] });
			case '/api/embed': return Response.json({ embeddings: [[3, 4]] });
			case '/v1/embeddings': return Response.json({ data: [{ index: 0, embedding: [3, 4] }] });
			default: return new Response(null, { status: 404 });
		}
	};
	const service = createModelService(credentials, { fetch, configure() {}, logs: () => [] }, {
		customProviders: () => [{ id, label: 'Ollama', baseUrl, protocol: 'openai-completions', models: [model] }],
		modelOverrides: () => ({ [id]: { [model]: { type: 'embedding' } } }),
	});
	const catalog = await service.listCustomModels(id, baseUrl);
	assert.deepEqual(catalog.specializedModels, [model]);
	assert.deepEqual(catalog.models, path === 'v1' ? [alias] : []);
	const vectors = await service.embed!({ providerId: id, model, input: ['读书会的地点'], signal, query: true });
	assert.ok(Math.abs(vectors[0]![1]! - .8) < 1e-6);
});

void test('Bedrock 区域推理配置归到嵌入，应用 ARN 与模型参数共同用于原生请求', async () => {
	const providerId = 'amazon-bedrock', model = 'cohere.embed-v4:0', regional = 'eu.' + model;
	const deployment = 'arn:aws:bedrock:eu-west-1:123456789012:application-inference-profile/testprofile1';
	const baseUrl = 'https://bedrock-runtime.eu-west-1.amazonaws.com';
	const result = await fetchAccountModelCatalog(providerId, baseUrl, key, undefined, async request => {
		const url = new URL(new Request(request).url);
		if (url.pathname === '/inference-profiles') {
			const models = [{ modelArn: 'arn:aws:bedrock:eu-west-1::foundation-model/' + model }];
			return Response.json({ inferenceProfileSummaries: [
				{ status: 'ACTIVE', type: 'SYSTEM_DEFINED', inferenceProfileId: regional, models },
				{ status: 'ACTIVE', type: 'APPLICATION', inferenceProfileArn: deployment, models },
			] });
		}
		return Response.json({ modelSummaries: url.searchParams.get('byOutputModality') === 'EMBEDDING'
			? [{ modelId: model, outputModalities: ['EMBEDDING'] }] : [] });
	}, signal);
	assert.equal(result?.details?.get(regional)?.type, 'embedding');
	assert.deepEqual(result?.models, []);
	assert.equal(embeddingProfile(providerId, regional).defaultDimensions, 1536);
	const input = { providerId, model, input: ['新的会场'], query: false, signal };
	const connection = { baseUrl, api: 'bedrock-converse-stream', source: 'configured' as const };
	const vectors = await providerEmbeddings(input, connection, credentials, async (request, init) => {
		const req = new Request(request, init);
		assert.equal(req.url, baseUrl + '/model/' + encodeURIComponent(deployment) + '/invoke');
		const body = await req.json() as { output_dimension: number };
		assert.equal(body.output_dimension, 256);
		return Response.json({ embeddings: { float: [new Array<number>(256).fill(1)] } });
	}, { deployment, dimensions: 256 });
	assert.equal(vectors[0]?.length, 256);
	await assert.rejects(providerEmbeddings(input, connection, credentials, async () => { throw new Error('Unexpected send'); },
		{ deployment: deployment + '/extra' }), /deployment/u);
});

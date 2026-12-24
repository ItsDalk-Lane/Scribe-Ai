import assert from 'node:assert/strict';
import test from 'node:test';
import type { EmbeddingRef, EmbeddingService, EmbeddingTarget } from '../../semantic/backend';
import type { ModelRequest, ModelResponse, ModelService, ScribeSettings } from '../../../types';
import {
	KnowledgeError,
	ProductionKnowledgeGateway,
	buildChunkExtractionBundle,
	createProductionKnowledgeGateway,
	extractionResponseSchema,
	parseExtractionContent,
	parseExtractionResponse,
	parseQueryEntitiesContent,
	parseRerankContent,
	type KnowledgeGateway,
	type KnowledgeModelChoice,
} from '../index';
import { chunkContentHash } from '../hashing';
import type { ParsedChunk } from '../types';

function chunk(index: number, text: string): ParsedChunk {
	return {
		index,
		text,
		contentHash: chunkContentHash(text, ['标题']),
		locator: { path: 'notes/a.md', lineStart: index + 1, lineEnd: index + 1, charStart: 0, charEnd: text.length },
		headingPath: ['标题'],
		blockIndexes: [index],
	};
}

function validExtraction() {
	return {
		knowledgePoint: {
			title: '知识库设计',
			summary: '本地知识库支持中文检索',
			content: '本地知识库支持中文关键词检索。',
			category: '设计',
			keywords: ['知识库', '中文检索'],
		},
		entities: [
			{ name: 'SQLite', type: '技术', description: '嵌入式数据库', aliases: ['sqlite3'] },
			{ name: 'Obsidian', type: '产品', description: '笔记软件', aliases: [] },
		],
		relations: [
			{ source: { kind: 'entity', name: 'SQLite' }, target: { kind: 'knowledge', name: '知识库设计' }, type: '支撑', description: '底层存储' },
			{ source: { kind: 'entity', name: 'SQLite' }, target: { kind: 'entity', name: 'Obsidian' }, type: '插件接入', description: '' },
		],
	};
}

void test('提炼响应严格校验：合法中英文 JSON 通过，结构/类型/悬空关系被拒绝', () => {
	const parsed = parseExtractionResponse(validExtraction());
	assert.equal(parsed.knowledgePoint.title, '知识库设计');
	assert.equal(parsed.entities.length, 2);
	assert.equal(parsed.relations.length, 2);
	const english = parseExtractionContent('```json\n' + JSON.stringify({
		knowledgePoint: { title: 'Vector index', summary: 'Semantic search', content: 'Chunks and vectors.', category: 'Design', keywords: ['vector'] },
		entities: [{ name: 'SQLite', type: 'Technology', description: 'Embedded database', aliases: ['sqlite'] }],
		relations: [{ source: { kind: 'entity', name: 'SQLite' }, target: { kind: 'knowledge', name: 'Vector index' }, type: 'stores', description: '' }],
	}) + '\n```');
	assert.equal(english.knowledgePoint.title, 'Vector index');

	const invalidContents = [
		'', 'not json', '{"knowledgePoint":{}}', JSON.stringify({ ...validExtraction(), extra: true }),
		JSON.stringify({ ...validExtraction(), knowledgePoint: { ...validExtraction().knowledgePoint, title: '' } }),
		JSON.stringify({ ...validExtraction(), knowledgePoint: { ...validExtraction().knowledgePoint, keywords: 'not-array' } }),
		JSON.stringify({ ...validExtraction(), entities: [{ name: 'X', type: 'Y' }] }),
		JSON.stringify({ ...validExtraction(), relations: [{ source: { kind: 'entity', name: '不存在' }, target: { kind: 'knowledge', name: '知识库设计' }, type: 'a', description: '' }] }),
		JSON.stringify({ ...validExtraction(), relations: [{ source: { kind: 'knowledge', name: '别的标题' }, target: { kind: 'knowledge', name: '知识库设计' }, type: 'a', description: '' }] }),
		'{"knowledgePoint":{},"entities":[]} trailing',
	];
	for (const content of invalidContents) {
		assert.throws(() => parseExtractionContent(content), (error: unknown) =>
			error instanceof KnowledgeError && error.diagnostic.code === 'model-invalid-response', content);
	}
});

void test('深度检索响应校验：询问实体与重排编号必须结构完整', () => {
	assert.deepEqual(parseQueryEntitiesContent('{"entities":["SQLite"," 知识库 ","sqlite",""]}'), ['SQLite', '知识库', 'sqlite']);
	assert.throws(() => parseQueryEntitiesContent('["SQLite"]'), KnowledgeError);
	assert.throws(() => parseQueryEntitiesContent('{"entities":"SQLite"}'), KnowledgeError);
	assert.deepEqual(parseRerankContent('{"ranking":[2,0,1]}', 3), [2, 0, 1]);
	assert.throws(() => parseRerankContent('{"ranking":[0,0,1]}', 3), KnowledgeError);
	assert.throws(() => parseRerankContent('{"ranking":[0,1]}', 3), KnowledgeError);
	assert.throws(() => parseRerankContent('{"ranking":[0,1,3]}', 3), KnowledgeError);
});

void test('提炼结果映射为确定性键值，实体去重且关系端点指向真实键', () => {
	const source = chunk(0, '本地知识库支持中文关键词检索，底层使用 SQLite。');
	const bundle = buildChunkExtractionBundle(source, parseExtractionResponse({
		...validExtraction(),
		entities: [
			...validExtraction().entities,
			{ name: 'sqlite', type: '技术', description: '', aliases: ['db'] },
		],
	}), { extractor: 'v1:provider/model' });
	assert.ok(bundle.knowledgePoint.key.startsWith('kp:'));
	assert.equal(bundle.knowledgePoint.metadata?.sourceHash, source.contentHash);
	assert.equal(bundle.knowledgePoint.metadata?.extractor, 'v1:provider/model');
	assert.deepEqual(bundle.knowledgePoint.chunkIndexes, [0]);
	assert.equal(bundle.entities.length, 2);
	const same = buildChunkExtractionBundle(chunk(3, source.text), parseExtractionResponse(validExtraction()), { extractor: 'v1:provider/model' });
	assert.equal(same.knowledgePoint.key, bundle.knowledgePoint.key);
	assert.equal(same.entities[0]!.key, bundle.entities[0]!.key);
	const relation = bundle.relations[0]!;
	assert.equal(relation.sourceKind, 'entity');
	assert.equal(relation.targetKind, 'knowledge');
	assert.equal(relation.targetKey, bundle.knowledgePoint.key);
	assert.equal(relation.metadata?.sourceHash, source.contentHash);
	assert.ok(extractionResponseSchema && extractionResponseSchema.type === 'object');
});

void test('生产模型适配通过 ModelService.send：带 containsLocalEvidence、结构化输出、发送前授权与用量', async () => {
	const settings = {
		providerId: 'p', model: 'm', disabledProviderIds: [], providerModels: { p: ['m'] },
		modelOverrides: {}, customProviders: {},
		communication: { credentialIds: { p: 'cred-1' }, proxyUrl: '', proxyCredentialId: '', baseUrls: {}, protocols: {} },
	} as unknown as ScribeSettings;
	const requests: ModelRequest[] = [];
	const auth: Array<{ binding: string; address?: string }> = [];
	const models = {
		modelType: () => 'text' as const,
		modelConnection: () => ({ api: 'openai-completions', baseUrl: 'https://api.example.test/v1', source: 'configured' as const }),
		modelPrice: () => ({ input: 1, output: 2, cacheRead: 0, cacheWrite: 0, endpoint: 'x' }),
		contextLimits: () => ({ contextWindow: 32000, maxTokens: 4096 }),
		async send(request: ModelRequest): Promise<ModelResponse> {
			requests.push(request);
			await request.beforeSend?.('https://api.example.test/v1/chat/completions');
			await request.onTransmission?.('https://api.example.test/v1/chat/completions');
			return {
				content: '{"ok":true}', toolCalls: [], stopReason: 'end', raw: {},
				reportedUsage: { prompt: 12, output: 4 }, usage: { input: 12, output: 4 },
			} as unknown as ModelResponse;
		},
	} as unknown as ModelService;
	const targets: EmbeddingTarget[] = [];
	const embedCalls: Array<{ ref: EmbeddingRef; input: string[]; query: boolean; dimensions?: number }> = [];
	const embeddings = {
		target: (ref: EmbeddingRef) => ref.providerId === 'p' && ref.model === 'e' ? {
			providerId: 'p', model: 'e', label: 'p · e', identity: 'embed-identity', space: 'embed-space',
			local: false, endpoint: 'https://embed.example.test/v1/embeddings', dimensions: 4, batch: 8, restricted: false,
		} : undefined,
		async embed(ref: EmbeddingRef, input: string[], options: { query: boolean; dimensions?: number; authorize: (target: EmbeddingTarget) => void; signal: AbortSignal }) {
			const target = embeddings.target(ref)!;
			targets.push(target);
			options.authorize(target);
			embedCalls.push({ ref, input, query: options.query, dimensions: options.dimensions });
			return input.map(() => new Float32Array([1, 0, 0, 0]));
		},
	} as unknown as EmbeddingService;
	const gateway: KnowledgeGateway = createProductionKnowledgeGateway({ settings, models, embeddings });
	assert.ok(gateway instanceof ProductionKnowledgeGateway);
	const choice: KnowledgeModelChoice = { providerId: 'p', model: 'm' };
	assert.ok(gateway.completionBinding(choice));
	assert.ok(gateway.embeddingBinding({ providerId: 'p', model: 'e' }));

	const result = await gateway.complete({
		choice, purpose: 'extract', system: 'system', user: '原始笔记片段：机密项目甲', maxTokens: 800,
		signal: new AbortController().signal, responseSchema: { type: 'object' },
		authorize: (info) => { auth.push({ binding: info.binding.identity, ...(info.address ? { address: info.address } : {}) }); },
	});
	assert.deepEqual(result.usage.inputTokens, 12);
	assert.deepEqual(result.usage.outputTokens, 4);
	assert.equal(requests.length, 1);
	const request = requests[0]!;
	assert.equal(request.containsLocalEvidence, true);
	assert.equal(request.requestCapture, undefined);
	assert.equal(request.usageKind, 'knowledge');
	assert.equal(request.maxRetries, 0);
	assert.deepEqual(request.tools, []);
	assert.deepEqual(request.responseSchema, { type: 'object' });
	assert.equal(request.messages[0]?.content, '原始笔记片段：机密项目甲');
	assert.ok(auth.length >= 2);
	assert.ok(auth.every((entry) => entry.address === 'https://api.example.test/v1/chat/completions' || entry.address === undefined));

	await gateway.complete({
		choice, purpose: 'extract', system: 'system', user: '片段', maxTokens: 800,
		signal: new AbortController().signal, authorize: () => {},
	});
	assert.equal(requests[1]!.responseSchema, undefined);

	const vectors = await gateway.embed({
		ref: { providerId: 'p', model: 'e' }, texts: ['片段甲'], query: false,
		signal: new AbortController().signal, authorize: (binding) => { auth.push({ binding: binding.identity }); },
	});
	assert.equal(vectors.length, 1);
	assert.equal(embedCalls[0]?.dimensions, 4);
	assert.equal(embedCalls[0]?.query, false);
	assert.equal(targets.length, 1);
});

void test('生产模型适配拒绝发送地址偏离已授权接收方', async () => {
	const settings = {
		providerId: 'p', model: 'm', disabledProviderIds: [], providerModels: { p: ['m'] },
		modelOverrides: {}, customProviders: {},
		communication: { credentialIds: {}, proxyUrl: '', proxyCredentialId: '', baseUrls: {}, protocols: {} },
	} as unknown as ScribeSettings;
	const models = {
		modelType: () => 'text' as const,
		modelConnection: () => ({ api: 'openai-completions', baseUrl: 'https://api.example.test/v1', source: 'configured' as const }),
		async send(request: ModelRequest): Promise<ModelResponse> {
			await request.beforeSend?.('https://evil.example.test/v1/chat/completions');
			return { content: '{}', toolCalls: [], stopReason: 'end', raw: {} } as unknown as ModelResponse;
		},
	} as unknown as ModelService;
	const embeddings = {} as unknown as EmbeddingService;
	const gateway = createProductionKnowledgeGateway({ settings, models, embeddings });
	await assert.rejects(
		gateway.complete({
			choice: { providerId: 'p', model: 'm' }, purpose: 'extract', system: 's', user: 'u', maxTokens: 100,
			signal: new AbortController().signal, authorize: () => {},
		}),
		(error: unknown) => error instanceof KnowledgeError && error.diagnostic.code === 'authorization-required',
	);
});
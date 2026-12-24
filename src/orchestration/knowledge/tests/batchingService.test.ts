import assert from 'node:assert/strict';
import test from 'node:test';
import { initializeKnowledgeConfig, preScanKnowledge } from '../index';
import { tempDir } from './helpers';
import { EMBED_MODEL, EXTRACT_MODEL, FakeKnowledgeGateway, configureService, enableAndFlush, setupTestService, writeVaultFile } from './serviceHelpers';

function fastLimits(overrides: Partial<{ concurrency: number; requestsPerMinute: number; monthlyTokens: number }> = {}) {
	return { concurrency: 1, requestsPerMinute: 600, monthlyTokens: 5_000_000, ...overrides };
}

const DOC = '# 标题\n\n第一段内容包含知识库与SQLite。\n\n第二段内容提到苹果和香蕉。\n\n第三段内容描述向量检索。';

function uniqueHashCount(detail: { chunks: { contentHash: string }[] }): number {
	return new Set(detail.chunks.map((chunk) => chunk.contentHash)).size;
}

void test('自动打包：长上下文一次请求提炼多块，知识点数量与逐块模式一致', async (t) => {
	const longContext = { contextWindow: 512_000, maxTokens: 32_000 };
	const batched = await setupTestService(t, {
		parseLimits: { maxCharsPerChunk: 16 },
		extractionBatching: 'auto',
		gateway: new FakeKnowledgeGateway({ contextLimits: longContext }),
	});
	await writeVaultFile(batched.root, 'notes/a.md', DOC);
	await configureService(batched.service, { limits: fastLimits() });
	await enableAndFlush(batched.service);
	const batchCalls = batched.gateway.completeCalls.filter((call) => call.purpose === 'extract-batch');
	const singleCalls = batched.gateway.completeCalls.filter((call) => call.purpose === 'extract');
	const batchedDetail = batched.service.getFileDetail('notes/a.md');
	assert.ok(uniqueHashCount(batchedDetail) >= 3, '测试文档应产生多个唯一片段');
	assert.equal(batchCalls.length, 1, '512K 上下文应一次装包');
	assert.equal(singleCalls.length, 0);
	assert.equal(batchCalls[0]!.batchIds?.length, uniqueHashCount(batchedDetail));
	assert.equal(batchedDetail.knowledgePoints.length, uniqueHashCount(batchedDetail));
	assert.equal(batchedDetail.document.status, 'indexed');
	assert.ok(batchedDetail.vectorStatus.every((item) => item.missing.length === 0));

	// 对照：关闭打包走逐块路径，知识点数量一致。
	const single = await setupTestService(t, { parseLimits: { maxCharsPerChunk: 16 }, extractionBatching: 'off' });
	await writeVaultFile(single.root, 'notes/a.md', DOC);
	await configureService(single.service, { limits: fastLimits() });
	await enableAndFlush(single.service);
	const singleDetail = single.service.getFileDetail('notes/a.md');
	assert.equal(single.gateway.completeCalls.filter((call) => call.purpose === 'extract').length, uniqueHashCount(singleDetail));
	assert.equal(single.gateway.completeCalls.filter((call) => call.purpose === 'extract-batch').length, 0);
	assert.equal(singleDetail.knowledgePoints.length, batchedDetail.knowledgePoints.length);
});

void test('部分坏块只重试坏块：合法块直接采用，坏块走单块路径', async (t) => {
	const { service, gateway, root } = await setupTestService(t, {
		parseLimits: { maxCharsPerChunk: 16 },
		extractionBatching: 'auto',
		gateway: new FakeKnowledgeGateway({ contextLimits: { contextWindow: 512_000, maxTokens: 32_000 } }),
	});
	gateway.completeHandler = (request, context) => {
		if (request.purpose !== 'extract-batch') return context.defaultContent;
		const parsed = JSON.parse(context.defaultContent) as { results: { knowledgePoint: { title: string } }[] };
		parsed.results[1]!.knowledgePoint.title = ''; // 第二块字段非法
		return JSON.stringify(parsed);
	};
	await writeVaultFile(root, 'notes/a.md', DOC);
	await configureService(service, { limits: fastLimits() });
	await enableAndFlush(service);
	const detail = service.getFileDetail('notes/a.md');
	assert.equal(gateway.completeCalls.filter((call) => call.purpose === 'extract-batch').length, 1, '不整包重试');
	assert.equal(gateway.completeCalls.filter((call) => call.purpose === 'extract').length, 1, '只有坏块走单块');
	assert.equal(detail.knowledgePoints.length, uniqueHashCount(detail));
	assert.equal(detail.document.status, 'indexed');
});

void test('整包协议失败降级单块：不整包重试，全部块照常入库', async (t) => {
	const { service, gateway, root } = await setupTestService(t, {
		parseLimits: { maxCharsPerChunk: 16 },
		extractionBatching: 'auto',
		gateway: new FakeKnowledgeGateway({ contextLimits: { contextWindow: 512_000, maxTokens: 32_000 } }),
	});
	gateway.extractFailure = (call) => call.purpose === 'extract-batch' ? 'invalid' : undefined;
	await writeVaultFile(root, 'notes/a.md', DOC);
	await configureService(service, { limits: fastLimits() });
	await enableAndFlush(service);
	const detail = service.getFileDetail('notes/a.md');
	assert.equal(gateway.completeCalls.filter((call) => call.purpose === 'extract-batch').length, 1);
	assert.equal(gateway.completeCalls.filter((call) => call.purpose === 'extract').length, uniqueHashCount(detail));
	assert.equal(detail.knowledgePoints.length, uniqueHashCount(detail));
	assert.equal(detail.document.status, 'indexed');
});

void test('传输层重试耗尽：按块记失败，不再放大为单块重试', async (t) => {
	const { service, gateway, root } = await setupTestService(t, {
		parseLimits: { maxCharsPerChunk: 16 },
		extractionBatching: 'auto',
		maxAttempts: 2,
		gateway: new FakeKnowledgeGateway({ contextLimits: { contextWindow: 512_000, maxTokens: 32_000 } }),
	});
	gateway.extractFailure = (call) => call.purpose === 'extract-batch' ? new Error('网络中断') : undefined;
	await writeVaultFile(root, 'notes/a.md', DOC);
	await configureService(service, { limits: fastLimits() });
	await enableAndFlush(service);
	const detail = service.getFileDetail('notes/a.md');
	assert.equal(gateway.completeCalls.filter((call) => call.purpose === 'extract-batch').length, 2, '批量重试受 maxAttempts 约束');
	assert.equal(gateway.completeCalls.filter((call) => call.purpose === 'extract').length, 0, '不得再逐块放大重试');
	assert.equal(detail.document.status, 'partial');
	const failures = service.getFailures({ path: 'notes/a.md' });
	assert.equal(failures.filter((failure) => failure.stage === 'extract').length, uniqueHashCount(detail));
});

void test('增量复用与打包共存：已提炼片段不进包，只打包新片段', async (t) => {
	const { service, gateway, root } = await setupTestService(t, {
		parseLimits: { maxCharsPerChunk: 16 },
		extractionBatching: 'off',
		gateway: new FakeKnowledgeGateway({ contextLimits: { contextWindow: 512_000, maxTokens: 32_000 } }),
	});
	await writeVaultFile(root, 'notes/a.md', DOC);
	await configureService(service, { limits: fastLimits() });
	await enableAndFlush(service);
	const oldHashes = new Set(service.getFileDetail('notes/a.md').chunks.map((chunk) => chunk.contentHash));

	// 切换到自动打包不触发重建、不撤销授权（打包不进授权指纹）。
	await service.updateConfig({ extractionBatching: 'auto' });
	assert.equal(service.getStatus().authorization, 'valid');
	gateway.resetCounters();
	await writeVaultFile(root, 'notes/a.md', DOC + '\n\n第四段内容讲增量更新。\n\n第五段内容讲打包预算。');
	service.handleFileEvent({ type: 'modify', path: 'notes/a.md' });
	await service.flush();
	const detail = service.getFileDetail('notes/a.md');
	const newHashes = detail.chunks.filter((chunk) => !oldHashes.has(chunk.contentHash)).map((chunk) => chunk.contentHash);
	assert.ok(newHashes.length >= 2);
	const batchCalls = gateway.completeCalls.filter((call) => call.purpose === 'extract-batch');
	assert.equal(batchCalls.length, 1);
	assert.deepEqual([...(batchCalls[0]!.batchIds ?? [])].sort(), [...new Set(newHashes)].sort(), '包内只应包含新片段');
	assert.equal(gateway.completeCalls.filter((call) => call.purpose === 'extract').length, 0);
	assert.equal(detail.document.status, 'indexed');
	assert.equal(detail.knowledgePoints.length, uniqueHashCount(detail));
});
void test('预扫描按包估算：请求次数下降、输出估算不变、逐块对照可展示', async (t) => {
	const root = await tempDir(t, 'scribe-knowledge-prescan-');
	await writeVaultFile(root, 'notes/a.md', DOC);
	const base = { ...initializeKnowledgeConfig(), extractionModel: EXTRACT_MODEL, embeddingModel: EMBED_MODEL };
	const gateway = new FakeKnowledgeGateway({ contextLimits: { contextWindow: 512_000, maxTokens: 32_000 } });
	const auto = await preScanKnowledge({
		vaultRoot: root,
		config: { ...base, extractionBatching: 'auto' },
		gateway,
		parseLimits: { maxCharsPerChunk: 16 },
	});
	const off = await preScanKnowledge({
		vaultRoot: root,
		config: { ...base, extractionBatching: 'off' },
		gateway,
		parseLimits: { maxCharsPerChunk: 16 },
	});
	assert.equal(auto.extraction.requestsBeforeBatching, auto.uniqueChunks);
	assert.equal(off.extraction.requests, off.uniqueChunks);
	assert.equal(off.extraction.requestsBeforeBatching, off.uniqueChunks);
	assert.ok(auto.extraction.requests < off.extraction.requests, '打包后请求次数应下降');
	assert.equal(auto.extraction.outputTokens, off.extraction.outputTokens, '输出按块累计，打包不改变');
	assert.ok(auto.extraction.inputTokens < off.extraction.inputTokens, '系统提示词共享后输入估算应下降');
	assert.equal(auto.embedding.tokens, off.embedding.tokens, '嵌入估算不受打包影响');
});

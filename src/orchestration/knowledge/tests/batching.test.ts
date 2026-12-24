import assert from 'node:assert/strict';
import test from 'node:test';
import {
	BATCH_FALLBACK_CONTEXT_WINDOW,
	BATCH_MAX_CHUNKS,
	BATCH_OUTPUT_PROTOCOL_OVERHEAD,
	BATCH_SAFETY_RATIO,
	KnowledgeError,
	batchExtractionResponseSchema,
	batchExtractionSystemPrompt,
	batchExtractionUserPrompt,
	estimateExtractionOutputTokens,
	estimateTextTokens,
	extractionSystemPrompt,
	parseBatchExtractionContent,
	planExtractionBatches,
	type BatchCandidate,
} from '../index';
import { chunkContentHash } from '../hashing';

function candidate(index: number, text: string): BatchCandidate {
	return { contentHash: chunkContentHash(text, ['标题']), text, headingPath: ['标题'] };
}

function planOptions(overrides: Partial<Parameters<typeof planExtractionBatches>[1]> = {}) {
	return {
		path: 'notes/a.md',
		title: '测试文档',
		system: batchExtractionSystemPrompt(),
		estimateOutput: estimateExtractionOutputTokens,
		...overrides,
	};
}

void test('打包预算：长上下文一次装多块，且输入+输出+安全余量不超窗口', () => {
	const items = Array.from({ length: 10 }, (_, index) => candidate(index, '知识库分块内容。'.repeat(60) + index));
	const context = { contextWindow: 512_000, maxTokens: 32_000 };
	const batches = planExtractionBatches(items, planOptions({ context }));
	assert.equal(batches.length, 1, '512K 上下文应一次装下 10 块');
	assert.equal(batches[0]!.items.length, 10);
	const margin = Math.ceil(context.contextWindow * BATCH_SAFETY_RATIO);
	assert.ok(batches[0]!.inputTokens + batches[0]!.outputReserve + margin <= context.contextWindow);
	assert.ok(batches[0]!.outputReserve <= context.maxTokens);
});

void test('打包预算：单包块数封顶，超出自动开新包', () => {
	const items = Array.from({ length: BATCH_MAX_CHUNKS + 5 }, (_, index) => candidate(index, '短片段' + index));
	const batches = planExtractionBatches(items, planOptions({ context: { contextWindow: 1_000_000, maxTokens: 100_000 } }));
	assert.equal(batches.length, 2);
	assert.equal(batches[0]!.items.length, BATCH_MAX_CHUNKS);
	assert.equal(batches[1]!.items.length, 5);
});

void test('打包预算：小窗口退回单块包；上下文未知走保守兜底', () => {
	const items = [candidate(0, '内容甲。'.repeat(200)), candidate(1, '内容乙。'.repeat(200))];
	const tiny = planExtractionBatches(items, planOptions({ context: { contextWindow: 2048, maxTokens: 1024 } }));
	assert.ok(tiny.every((batch) => batch.items.length === 1), '小窗口应每块独立成包');
	const fallback = planExtractionBatches(items, planOptions());
	const margin = Math.ceil(BATCH_FALLBACK_CONTEXT_WINDOW * BATCH_SAFETY_RATIO);
	for (const batch of fallback) {
		assert.ok(batch.inputTokens + batch.outputReserve + margin <= BATCH_FALLBACK_CONTEXT_WINDOW);
	}
	assert.deepEqual(planExtractionBatches([], planOptions()), []);
});

void test('打包预算：输出预留按块数放大并受模型输出上限钳制', () => {
	const items = Array.from({ length: 6 }, (_, index) => candidate(index, '片段正文。'.repeat(80) + index));
	const batches = planExtractionBatches(items, planOptions({ context: { contextWindow: 200_000, maxTokens: 1500 } }));
	for (const batch of batches) {
		assert.ok(batch.outputReserve <= 1500, '输出预留不得超过模型输出上限');
	}
	const single = planExtractionBatches([items[0]!], planOptions({ context: { contextWindow: 200_000, maxTokens: 100_000 } }));
	assert.equal(single.length, 1);
	assert.equal(single[0]!.outputReserve,
		Math.min(100_000, BATCH_OUTPUT_PROTOCOL_OVERHEAD + estimateExtractionOutputTokens(items[0]!.text)));
});

void test('打包预算：装包结果与逐块装入的输入估算一致（同一体积口径）', () => {
	const items = Array.from({ length: 4 }, (_, index) => candidate(index, '混合中英文 content。'.repeat(50) + index));
	const batches = planExtractionBatches(items, planOptions({ context: { contextWindow: 1_000_000, maxTokens: 100_000 } }));
	const system = batchExtractionSystemPrompt();
	for (const batch of batches) {
		const user = batchExtractionUserPrompt({
			path: 'notes/a.md', title: '测试文档',
			chunks: batch.items.map((item) => ({ id: item.contentHash, headingPath: item.headingPath, text: item.text })),
		});
		assert.equal(batch.inputTokens, estimateTextTokens(system) + estimateTextTokens(user));
	}
});

void test('批量提示词：逐块任务指令与单块逐字一致，单块提示词保持原样', () => {
	const single = extractionSystemPrompt();
	const batch = batchExtractionSystemPrompt();
	// 单块提示词的全部任务指令行必须逐字出现在批量提示词中（传输层打包不改变逐块语义）。
	const taskLines = single.split('\n').filter((line) =>
		line.startsWith('请只根据片段内容') || line.startsWith('要求：') || line.startsWith('entities 至少')
		|| line.startsWith('relations 的') || line.startsWith('kind 为 knowledge') || line.startsWith('内容可使用'));
	assert.equal(taskLines.length, 6);
	for (const line of taskLines) assert.ok(batch.split('\n').includes(line), '批量提示词缺少逐字一致的任务指令：' + line);
	assert.ok(batch.includes('各片段相互独立'));
	assert.ok(batch.includes('"results"'));
	// 提示词版本不升级：批量与单块共用同一 extractor 标识，存量知识点继续复用。
	assert.ok(single.startsWith('你是本地知识库的整理助手。你会收到一篇文档中一个片段及其来源信息。'));
});

function batchItem(id: string) {
	return {
		id,
		knowledgePoint: { title: '标题' + id.slice(0, 6), summary: '摘要', content: '内容', category: '设计', keywords: ['关键词'] },
		entities: [{ name: '实体' + id.slice(0, 6), type: '概念', description: '', aliases: [] }],
		relations: [],
	};
}

void test('批量解析：合法多块通过；坏块/缺失/重复只影响对应块', () => {
	const ids = ['a'.repeat(64), 'b'.repeat(64), 'c'.repeat(64)];
	const good = parseBatchExtractionContent(JSON.stringify({ results: ids.map(batchItem) }), ids);
	assert.equal(good.results.size, 3);
	assert.deepEqual(good.failedIds, []);

	// 第二块字段非法 → 只有它失败。
	const broken = batchItem(ids[1]!);
	(broken.knowledgePoint as { title: string }).title = '';
	const partial = parseBatchExtractionContent(JSON.stringify({ results: [batchItem(ids[0]!), broken, batchItem(ids[2]!)] }), ids);
	assert.deepEqual(partial.failedIds, [ids[1]]);
	assert.equal(partial.results.size, 2);

	// 缺失一块 → 缺失块进入失败集合。
	const missing = parseBatchExtractionContent(JSON.stringify({ results: [batchItem(ids[0]!)] }), ids);
	assert.deepEqual(missing.failedIds, [ids[1], ids[2]]);

	// 编号重复 → 该块作废走单块重试，其余保留。
	const duplicated = parseBatchExtractionContent(JSON.stringify({ results: [batchItem(ids[0]!), batchItem(ids[0]!), batchItem(ids[1]!)] }), ids);
	assert.deepEqual(duplicated.failedIds, [ids[0], ids[2]]);
	assert.ok(duplicated.results.has(ids[1]!));
});

void test('批量解析：整包非法/未知编号/数量超限一律抛出，交由单块降级', () => {
	const ids = ['a'.repeat(64), 'b'.repeat(64)];
	const invalidContents = [
		'', 'not json',
		JSON.stringify({ results: [batchItem(ids[0]!)], extra: true }),
		JSON.stringify({ results: [batchItem('f'.repeat(64))] }),
		JSON.stringify({ results: [batchItem(ids[0]!), batchItem(ids[1]!), batchItem(ids[0]!)] }),
		JSON.stringify({ results: [{ ...batchItem(ids[0]!), extra: 1 }] }),
	];
	for (const content of invalidContents) {
		assert.throws(() => parseBatchExtractionContent(content, ids), (error: unknown) =>
			error instanceof KnowledgeError && error.diagnostic.code === 'model-invalid-response', content);
	}
	// 允许单个 JSON 代码块包裹。
	const wrapped = parseBatchExtractionContent('```json\n' + JSON.stringify({ results: ids.map(batchItem) }) + '\n```', ids);
	assert.equal(wrapped.results.size, 2);
});

void test('批量 schema：在单块结构外只多一个编号字段', () => {
	const schema = batchExtractionResponseSchema as unknown as { properties: { results: { items: { required: string[]; properties: Record<string, unknown> } } } };
	const item = schema.properties.results.items;
	assert.deepEqual(item.required, ['id', 'knowledgePoint', 'entities', 'relations']);
	assert.ok(item.properties.knowledgePoint && item.properties.entities && item.properties.relations);
});
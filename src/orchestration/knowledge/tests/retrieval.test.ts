import assert from 'node:assert/strict';
import { readFile, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { openKnowledgeService } from '../index';
import { docxFixture, fakePdfLoader, xlsxFixture } from './helpers';
import {
	configureService,
	enableAndFlush,
	DEEP_MODEL,
	basisVector,
	setupTestService,
	TEST_DEVICE_ID,
	writeVaultFile,
	removeVaultPath,
} from './serviceHelpers';

function fastLimits(overrides: Partial<{ concurrency: number; requestsPerMinute: number; monthlyTokens: number }> = {}) {
	return { concurrency: 1, requestsPerMinute: 600, monthlyTokens: 50_000_000, ...overrides };
}

void test('图检索按实体/标题召回并一层扩展共同实体、双链、别名、标签、属性，限量且受调用方权限约束', async (t) => {
	const { service, gateway, root } = await setupTestService(t);
	await writeVaultFile(root, 'notes/alpha.md', '---\naliases: [阿尔法别名]\ntags: [共同标签]\n项目: 星河\n---\n阿尔法系统 使用 共享实体 完成归档。');
	await writeVaultFile(root, 'notes/beta.md', '---\ntags: [共同标签]\n项目: 星河\n---\n贝塔模块 也连接 共享实体。');
	await writeVaultFile(root, 'notes/linked.md', '链接文档写着 [[alpha]] 但没提关键词。');
	await writeVaultFile(root, 'notes/tagged.md', '---\ntags: [共同标签]\n---\n标签文档只共享标签和普通内容。');
	await writeVaultFile(root, 'notes/property.md', '---\n项目: 星河\n---\n属性文档只共享项目属性。');
	await writeVaultFile(root, 'notes/alias.md', '---\naliases: [阿尔法别名]\n---\n别名文档只共享别名。');
	await writeVaultFile(root, 'notes/disallowed.md', '---\ntags: [共同标签]\n项目: 星河\n---\n共享实体 也在被禁止的文档里。');
	await writeVaultFile(root, 'notes/unrelated.md', '完全无关的一段文字。');
	gateway.embedImpl = (texts, query) => texts.map((text) => {
		if (query) return basisVector(0);
		return text.includes('阿尔法系统') ? basisVector(0) : basisVector(2);
	});
	await configureService(service, { limits: fastLimits() });
	await enableAndFlush(service);
	gateway.resetCounters();

	const result = await service.search({
		query: '阿尔法系统',
		limit: 8,
		mode: 'fast',
		access: { canRead: (path) => path !== 'notes/disallowed.md' },
	});
	assert.equal(result.status, 'ok');
	assert.equal(gateway.completeCalls.length, 0);
	assert.equal(gateway.embedCalls.length, 1);
	assert.equal(gateway.embedCalls[0]?.query, true);
	assert.ok(result.durationMs >= 0);
	const stageNames = result.stages.map((stage) => stage.name);
	assert.ok(stageNames.includes('embed-query'));
	assert.ok(stageNames.includes('keyword-recall'));
	assert.ok(stageNames.includes('entity-title-recall'));
	assert.ok(stageNames.includes('graph-expand'));
	assert.ok(stageNames.includes('content-rank'));
	const paths = result.hits.map((hit) => hit.documentPath);
	for (const expected of ['notes/alpha.md', 'notes/beta.md', 'notes/linked.md', 'notes/tagged.md', 'notes/property.md', 'notes/alias.md']) {
		assert.ok(paths.includes(expected), `缺少扩展命中文档 ${expected}: ${JSON.stringify(paths)}`);
	}
	assert.equal(paths.includes('notes/unrelated.md'), false);
	assert.equal(paths.includes('notes/disallowed.md'), false);
	assert.equal(result.hits[0]?.documentPath, 'notes/alpha.md');
	for (const path of ['notes/beta.md', 'notes/linked.md', 'notes/tagged.md', 'notes/property.md', 'notes/alias.md']) {
		const hit = result.hits.find((item) => item.documentPath === path)!;
		assert.ok((hit.scores.graph ?? 0) > 0, `${path} 应带图谱扩展得分`);
		assert.ok(hit.matchSources.includes('graph'));
	}
	const alphaHit = result.hits[0];
	assert.ok(alphaHit);
	assert.equal(alphaHit.text, '阿尔法系统 使用 共享实体 完成归档。');
	assert.ok(alphaHit.locator.lineStart !== undefined);
	assert.ok(alphaHit.documentVersion.length > 0);
	assert.ok(alphaHit.knowledgePoints.length >= 1);
	assert.ok(alphaHit.entities.some((entity) => entity.name === '阿尔法系统' || entity.name === '共享实体'));

	// 回执不含原文，按回执重验能读出当前原文。
	assert.ok(result.receipt);
	const receiptJson = JSON.stringify(result.receipt);
	assert.ok(!receiptJson.includes(alphaHit.text));
	const verified = service.readReceipt(result.receipt);
	assert.equal(verified.status, 'ok');
	assert.ok(verified.items.length === result.hits.length);
	assert.ok(verified.items.every((item) => item.state === 'verified' && item.hit && item.hit.text.length > 0));

	// 调用方白名单收窄：即使共同实体存在，图谱扩展也不能带出白名单之外的文档。
	const restricted = await service.search({
		query: '阿尔法系统', limit: 8, mode: 'fast',
		access: { allowedPaths: ['notes/alpha.md', 'notes/beta.md'] },
	});
	assert.deepEqual(new Set(restricted.hits.map((hit) => hit.documentPath)), new Set(['notes/alpha.md', 'notes/beta.md']));
	const deniedAlpha = await service.search({
		query: '阿尔法系统', limit: 8, mode: 'fast',
		access: { canRead: (path) => path !== 'notes/alpha.md' },
	});
	assert.equal(deniedAlpha.hits.some((hit) => hit.documentPath === 'notes/alpha.md'), false);
});

void test('内容向量排序优先于纯关键词，原文向量在候选不足时补充，重复片段去重', async (t) => {
	const { service, gateway, root } = await setupTestService(t);
	await writeVaultFile(root, 'notes/doc1.md', '苹果资料 普通内容');
	await writeVaultFile(root, 'notes/doc2.md', '水果指南 提及苹果');
	gateway.embedImpl = (texts, query) => texts.map((text) => {
		if (query) return basisVector(0);
		return text.includes('提及苹果') ? basisVector(0) : basisVector(2);
	});
	await configureService(service, { limits: fastLimits() });
	await enableAndFlush(service);
	const ranked = await service.search({ query: '苹果', limit: 5, mode: 'fast' });
	assert.equal(ranked.status, 'ok');
	assert.equal(ranked.hits[0]?.documentPath, 'notes/doc2.md');
	assert.ok((ranked.hits[0]?.scores.knowledgeVector ?? 0) > 0.9);
	assert.equal(ranked.hits[1]?.documentPath, 'notes/doc1.md');
	const topTwo = ranked.hits.slice(0, 2);
	assert.equal(topTwo.length, 2);
	assert.ok(topTwo[0]!.score > topTwo[1]!.score);

	// 原文向量补充：查询向量只命中分块原文向量（没有标题/实体/关键词召回）。
	const supplement = await setupTestService(t);
	await writeVaultFile(supplement.root, 'notes/long.md', '橘子标题行\n普通正文行');
	await writeVaultFile(supplement.root, 'notes/other.md', '别的文档内容');
	supplement.gateway.embedImpl = (texts, query) => texts.map((text) => {
		if (query) return basisVector(0);
		return text === '橘子标题行\n普通正文行' ? basisVector(0) : basisVector(2);
	});
	await configureService(supplement.service, { limits: fastLimits() });
	await enableAndFlush(supplement.service);
	const supplemented = await supplement.service.search({ query: 'unrelated-query', limit: 5, mode: 'fast' });
	assert.equal(supplemented.status, 'ok');
	assert.equal(supplemented.hits[0]?.documentPath, 'notes/long.md');
	const supplementedHit = supplemented.hits[0];
	assert.ok(supplementedHit);
	assert.ok(supplementedHit.matchSources.includes('chunk-vector'));
	assert.ok((supplementedHit.scores.vector ?? 0) > 0.99);
	assert.equal(supplemented.hits.some((hit) => hit.documentPath === 'notes/other.md'), false);

	// 同一文档内相同指纹的片段只提炼一次并去重为一条命中。
	const duplicate = await setupTestService(t, { parseLimits: { maxCharsPerChunk: 2 } });
	await writeVaultFile(duplicate.root, 'notes/dup.md', '苹果苹果');
	await configureService(duplicate.service, { limits: fastLimits() });
	await enableAndFlush(duplicate.service);
	const detail = duplicate.service.getFileDetail('notes/dup.md');
	assert.equal(detail.chunks.length, 2);
	assert.equal(detail.chunks[0]?.contentHash, detail.chunks[1]?.contentHash);
	assert.equal(detail.knowledgePoints.length, 1);
	assert.deepEqual(detail.knowledgePoints[0]?.chunkIndexes, [0, 1]);
	assert.equal(duplicate.gateway.completeCalls.length, 1);
	const deduped = await duplicate.service.search({ query: '苹果', limit: 5, mode: 'fast' });
	assert.equal(deduped.hits.filter((hit) => hit.documentPath === 'notes/dup.md').length, 1);
});

void test('默认返回 5 条、上限 20，参数错误与索引未就绪/未命中区分', async (t) => {
	const { service, gateway, root } = await setupTestService(t);
	for (let i = 0; i < 7; i++) await writeVaultFile(root, `notes/n${i}.md`, `检索配额条目 ${i} 苹果。`);
	const before = await service.search({ query: '检索配额' });
	assert.equal(before.status, 'not-ready');
	await configureService(service, { limits: fastLimits() });
	await enableAndFlush(service);
	gateway.resetCounters();
	const defaultLimit = await service.search({ query: '检索配额' });
	assert.equal(defaultLimit.status, 'ok');
	assert.equal(defaultLimit.hits.length, 5);
	const maxLimit = await service.search({ query: '检索配额', limit: 20 });
	assert.equal(maxLimit.hits.length, 7);
	const tooMany = await service.search({ query: '检索配额', limit: 21 });
	assert.equal(tooMany.status, 'failed');
	assert.equal(tooMany.diagnostic?.code, 'invalid-argument');
	const emptyQuery = await service.search({ query: '   ' });
	assert.equal(emptyQuery.status, 'failed');
	assert.equal(emptyQuery.diagnostic?.code, 'invalid-argument');
	const noHit = await service.search({ query: '完全不存在的词组xyz' });
	assert.equal(noHit.status, 'no-hit');
	assert.equal(noHit.hits.length, 0);
	assert.equal(gateway.completeCalls.length, 0);
});

void test('向量不可用时回退关键词并标明降级原因，快速模式不调用生成模型', async (t) => {
	const { service, gateway, root } = await setupTestService(t);
	await writeVaultFile(root, 'notes/a.md', '关键词兜底测试包含知识库与SQLite。');
	await writeVaultFile(root, 'notes/b.md', '另一篇文档写苹果和香蕉。');
	await configureService(service, { limits: fastLimits() });
	await enableAndFlush(service);
	gateway.resetCounters();
	gateway.embedFailure = () => new Error('embedding offline');
	const fallback = await service.search({ query: '关键词兜底 知识库', mode: 'fast' });
	assert.equal(fallback.status, 'ok');
	assert.ok(fallback.hits.some((hit) => hit.documentPath === 'notes/a.md'));
	assert.ok(fallback.degraded.includes('query-embedding-failed'));
	assert.ok(fallback.degraded.includes('keyword-only'));
	assert.equal(fallback.hits[0]!.matchSources.includes('keyword'), true);
	assert.equal(gateway.completeCalls.length, 0);
	const miss = await service.search({ query: '不存在词条zzz', mode: 'fast' });
	assert.equal(miss.status, 'no-hit');
	assert.ok(miss.degraded.includes('keyword-only'));
});

void test('深度检索：询问实体抽取与候选标题摘要重排可回退，深度用量单独计量', async (t) => {
	const { service, gateway, root } = await setupTestService(t);
	await writeVaultFile(root, 'notes/alpha.md', '阿尔法系统 使用 共享实体。');
	await writeVaultFile(root, 'notes/beta.md', '贝塔模块 连接 共享实体。');
	await writeVaultFile(root, 'notes/gamma.md', '普通文档 提到共享实体 和 苹果。');
	await configureService(service, { deepModel: DEEP_MODEL, limits: fastLimits() });
	await enableAndFlush(service);

	gateway.resetCounters();
	const fast = await service.search({ query: '阿尔法系统', mode: 'fast' });
	assert.equal(fast.status, 'ok');
	assert.equal(gateway.completeCalls.length, 0);
	assert.equal(gateway.embedCalls.length, 1);
	const usageAfterFast = service.getStatus().usage;
	assert.equal(usageAfterFast.month.deep.calls, 0);
	assert.ok(usageAfterFast.month.query.calls >= 1);

	gateway.queryEntities = ['共享实体'];
	const candidateOrders: string[] = [];
	gateway.rerank = (_query, candidates) => {
		void candidates;
		return candidates.map((_, index) => index);
	};
	gateway.resetCounters();
	const identityDeep = await service.search({ query: '阿尔法系统', mode: 'deep', limit: 5 });
	assert.equal(identityDeep.status, 'ok');
	assert.deepEqual(gateway.completeCalls.map((call) => call.purpose), ['query-entities', 'rerank']);
	assert.ok(identityDeep.hits.length >= 2);
	const stageNames = identityDeep.stages.map((stage) => stage.name);
	assert.ok(stageNames.includes('deep-entities'));
	assert.ok(stageNames.includes('deep-rerank'));
	for (const hit of identityDeep.hits) {
		candidateOrders.push(hit.documentPath);
		assert.ok(hit.scores.rerank !== undefined);
	}
	const usageAfterDeep = service.getStatus().usage;
	assert.ok(usageAfterDeep.month.deep.calls >= 3); // 查询向量 + 实体抽取 + 重排
	assert.ok(usageAfterDeep.month.deep.calls > usageAfterFast.month.deep.calls);

	gateway.rerank = (_query, candidates) => candidates.map((_, index) => candidates.length - 1 - index);
	const reversed = await service.search({ query: '阿尔法系统', mode: 'deep', limit: 5 });
	assert.equal(reversed.status, 'ok');
	assert.equal(reversed.hits[0]?.documentPath, candidateOrders[candidateOrders.length - 1]);
	assert.equal(reversed.hits[0]?.scores.rerank, 1);

	gateway.rerankFailure = new Error('rerank failed');
	const rerankFallback = await service.search({ query: '阿尔法系统', mode: 'deep', limit: 5 });
	assert.equal(rerankFallback.status, 'ok');
	assert.ok(rerankFallback.hits.length >= 2);
	assert.ok(rerankFallback.degraded.includes('deep-rerank-failed'));
	assert.ok(rerankFallback.stages.some((stage) => stage.name === 'deep-rerank' && stage.detail === 'degraded:deep-rerank-failed'));

	delete gateway.rerankFailure;
	gateway.queryEntitiesFailure = new Error('entities failed');
	const entityFallback = await service.search({ query: '阿尔法系统', mode: 'deep', limit: 5 });
	assert.equal(entityFallback.status, 'ok');
	assert.ok(entityFallback.hits.length >= 2);
	assert.ok(entityFallback.degraded.includes('deep-entities-failed'));
});

void test('回执重验读取：修改、删除、范围收缩、授权撤销与权限收窄后不再返回旧原文', async (t) => {
	const { service, root } = await setupTestService(t);
	await writeVaultFile(root, 'notes/a.md', '知识库 回执测试 苹果。');
	await writeVaultFile(root, 'folder/b.md', '回执测试 文件夹 贝塔模块。');
	await writeVaultFile(root, 'other/c.md', '回执测试 其他目录 香蕉。');
	await configureService(service, { limits: fastLimits() });
	await enableAndFlush(service);
	const found = await service.search({ query: '回执测试', limit: 10, mode: 'fast' });
	assert.equal(found.status, 'ok');
	assert.equal(found.hits.length, 3);
	assert.ok(found.receipt);
	for (const hit of found.hits) assert.ok(!JSON.stringify(found.receipt).includes(hit.text));
	const allText = found.hits.map((hit) => hit.text);
	assert.equal(service.readReceipt(JSON.stringify(found.receipt)).items.every((item) => item.state === 'verified'), true);
	assert.ok(service.readReceipt(found.receipt).items.every((item) => item.hit && allText.includes(item.hit.text)));

	// 调用方工作区/权限收窄。
	const workspaceOnly = await service.search({ query: '回执测试', limit: 10, mode: 'fast', access: { workspacePrefix: 'notes' } });
	assert.deepEqual(workspaceOnly.hits.map((hit) => hit.documentPath), ['notes/a.md']);
	const folderOnly = await service.search({ query: '回执测试', limit: 10, mode: 'fast', access: { canRead: (path) => path.startsWith('folder/') } });
	assert.deepEqual(folderOnly.hits.map((hit) => hit.documentPath), ['folder/b.md']);

	// 修改文件：未重建期间旧版本回执即失效。
	await writeVaultFile(root, 'notes/a.md', '知识库 全新回执内容 苹果。');
	service.handleFileEvent({ type: 'modify', path: 'notes/a.md' });
	const afterModify = service.readReceipt(found.receipt);
	const itemA = afterModify.items.find((item) => item.documentPath === 'notes/a.md')!;
	assert.equal(itemA.state, 'changed');
	assert.equal(itemA.hit, undefined);
	assert.equal(afterModify.items.find((item) => item.documentPath === 'folder/b.md')?.state, 'verified');
	await service.flush();

	// 删除文件：回执标记 removed。
	await removeVaultPath(root, 'folder/b.md');
	service.handleFileEvent({ type: 'delete', path: 'folder/b.md' });
	const afterDelete = service.readReceipt(found.receipt);
	assert.equal(afterDelete.items.find((item) => item.documentPath === 'folder/b.md')?.state, 'removed');
	assert.equal(afterDelete.items.find((item) => item.documentPath === 'other/c.md')?.state, 'verified');

	// 范围收缩：范围外回执没有任何可读原文。
	await service.updateConfig({ scope: { kind: 'directory', path: 'notes' } });
	const afterShrink = service.readReceipt(found.receipt);
	assert.equal(afterShrink.items.find((item) => item.documentPath === 'other/c.md')?.state, 'unauthorized');
	assert.equal(afterShrink.items.find((item) => item.documentPath === 'other/c.md')?.hit, undefined);
	const shrunkSearch = await service.search({ query: '回执测试', limit: 10, mode: 'fast' });
	assert.equal(shrunkSearch.hits.some((hit) => hit.documentPath === 'other/c.md' || hit.documentPath === 'folder/b.md'), false);

	// 授权撤销：所有回执拒绝读取且不含原文。
	await service.revokeAuthorization();
	const afterRevoke = service.readReceipt(found.receipt);
	assert.equal(afterRevoke.status, 'not-ready');
	assert.ok(afterRevoke.items.every((item) => item.state === 'unauthorized' && item.hit === undefined));
	const malformed = service.readReceipt({ version: 1, items: 'bad' });
	assert.equal(malformed.status, 'failed');
	assert.equal(malformed.diagnostic?.code, 'invalid-argument');
});

void test('未收到文件事件时五类文档的真实文件变化、缺失或链接替换都会让回执立即失效', async (t) => {
	const loadPdfJs = fakePdfLoader([[{ str: '格式回执验证 PDF 内容。', hasEOL: true }]]);
	const { service, root } = await setupTestService(t, { loadPdfJs });
	await writeVaultFile(root, 'notes/a.md', '# 格式回执\n\n格式回执验证 Markdown 内容。');
	await writeVaultFile(root, 'notes/b.txt', '格式回执验证 TXT 内容。');
	await writeVaultFile(root, 'notes/c.pdf', Buffer.from('%PDF-1.4\nfake pdf body'));
	await writeVaultFile(root, 'notes/d.docx', docxFixture());
	await writeVaultFile(root, 'notes/e.xlsx', xlsxFixture());
	await configureService(service, { limits: fastLimits() });
	await enableAndFlush(service);
	const paths = ['notes/a.md', 'notes/b.txt', 'notes/c.pdf', 'notes/d.docx', 'notes/e.xlsx'];
	const receiptFor = (path: string) => {
		const detail = service.getFileDetail(path);
		const chunk = detail.chunks[0]!;
		return {
			version: 1 as const, at: 1, mode: 'fast' as const, query: '格式回执', generation: service.getStatus().generation,
			items: [{ documentPath: path, documentVersion: detail.document.versionFingerprint, chunkIndex: chunk.index,
				contentHash: chunk.contentHash, knowledgePointKeys: [] }],
		};
	};
	const receipts = new Map(paths.map((path) => [path, receiptFor(path)]));
	for (const path of paths) {
		const initial = service.readReceipt(receipts.get(path));
		assert.equal(initial.items[0]?.state, 'verified', path);
		assert.ok(initial.items[0]?.hit?.text, path);
	}
	const stale = (path: string) => {
		const result = service.readReceipt(receipts.get(path));
		assert.notEqual(result.items[0]?.state, 'verified', path);
		assert.equal(result.items[0]?.hit, undefined, path);
	};
	// 每类格式各自覆盖：改内容、删除、替换为符号链接或普通文件均不依赖文件事件。
	await writeFile(join(root, 'notes/a.md'), '# 格式回执\n\n未触发事件的新内容，长度不同。');
	stale('notes/a.md');
	await rm(join(root, 'notes/b.txt'));
	stale('notes/b.txt');
	const outside = join(root, 'outside.pdf');
	await writeFile(outside, '%PDF-1.4\noutside');
	await rm(join(root, 'notes/c.pdf'));
	await symlink(outside, join(root, 'notes/c.pdf'));
	stale('notes/c.pdf');
	await writeFile(join(root, 'notes/d.docx'), 'changed docx bytes');
	stale('notes/d.docx');
	await writeFile(join(root, 'notes/e.xlsx'), 'changed xlsx bytes');
	stale('notes/e.xlsx');
});

void test('深度重排排队等待期间文件无事件变化时，不把旧候选发给重排也不返回旧命中', async (t) => {
	let now = 1_800_000_000_000;
	let armed = false;
	let mutated = false;
	const sleep = async (ms: number, signal?: AbortSignal) => {
		signal?.throwIfAborted();
		now += ms;
		if (!armed) return;
		// 建库也使用同一个限速队列。直接定位实体提取完成后的重排等待期。
		if (!mutated && gateway.completeCalls.some(call => call.purpose === 'query-entities')) {
			mutated = true;
			await writeFile(join(root, 'notes/alpha.md'), '# 变更\n\n排队期间已无事件改写。');
		}
	};
	const { service, gateway, root } = await setupTestService(t, { now: () => now, sleep });
	await writeVaultFile(root, 'notes/alpha.md', '阿尔法系统 使用 共享实体 完成归档。');
	await writeVaultFile(root, 'notes/beta.md', '贝塔模块 连接 共享实体。');
	gateway.queryEntities = ['共享实体'];
	gateway.rerank = (_query, candidates) => candidates.map((_, index) => index);
	await configureService(service, { deepModel: DEEP_MODEL, limits: fastLimits({ requestsPerMinute: 1 }) });
	await enableAndFlush(service);
	gateway.resetCounters();
	armed = true;
	const result = await service.search({ query: '阿尔法系统', mode: 'deep', limit: 5 });
	armed = false;
	assert.equal(mutated, true, '应在重排排队等待期间改写文件');
	assert.equal(result.status, 'ok');
	assert.equal(result.hits.some((hit) => hit.documentPath === 'notes/alpha.md'), false);
	assert.equal(result.hits.some((hit) => hit.text.includes('排队期间已无事件改写')), false);
	assert.equal(gateway.completeCalls.filter((call) => call.purpose === 'rerank').length, 0, '旧候选不应发出重排请求');
	assert.ok(result.degraded.includes('deep-unauthorized'));
});

void test('五类格式在等长改写并恢复 mtime 时回执立即失效，仅元数据触碰时重建后可恢复', async (t) => {
	const loadPdfJs = fakePdfLoader([[{ str: '格式回执验证 PDF 内容。', hasEOL: true }]]);
	const { service, root } = await setupTestService(t, { loadPdfJs });
	await writeVaultFile(root, 'notes/a.md', '# 格式回执\n\n格式回执验证 Markdown 内容。');
	await writeVaultFile(root, 'notes/b.txt', '格式回执验证 TXT 内容。');
	await writeVaultFile(root, 'notes/c.pdf', Buffer.from('%PDF-1.4\nfake pdf body'));
	await writeVaultFile(root, 'notes/d.docx', docxFixture());
	await writeVaultFile(root, 'notes/e.xlsx', xlsxFixture());
	await configureService(service, { limits: fastLimits() });
	await enableAndFlush(service);
	const paths = ['notes/a.md', 'notes/b.txt', 'notes/c.pdf', 'notes/d.docx', 'notes/e.xlsx'];
	const receiptFor = (path: string) => {
		const detail = service.getFileDetail(path);
		const chunk = detail.chunks[0]!;
		return {
			version: 1 as const, at: 1, mode: 'fast' as const, query: '格式回执', generation: service.getStatus().generation,
			items: [{ documentPath: path, documentVersion: detail.document.versionFingerprint, chunkIndex: chunk.index,
				contentHash: chunk.contentHash, knowledgePointKeys: [] }],
		};
	};
	const receipts = new Map(paths.map((path) => [path, receiptFor(path)]));
	for (const path of paths) {
		assert.equal(service.readReceipt(receipts.get(path)).items[0]?.state, 'verified', path);
	}
	// 仅触碰元数据（mtime/ctime 变化，正文不变）：未重建时失效，重建后仍能恢复原回执。
	for (const path of paths) {
		const absolute = join(root, path);
		const before = await stat(absolute);
		await utimes(absolute, before.atimeMs / 1000, before.mtimeMs / 1000 + 5);
		assert.notEqual(service.readReceipt(receipts.get(path)).items[0]?.state, 'verified', path);
		service.handleFileEvent({ type: 'modify', path });
	}
	await service.flush();
	for (const path of paths) {
		const restored = service.readReceipt(receipts.get(path));
		assert.equal(restored.items[0]?.state, 'verified', path);
		assert.ok(restored.items[0]?.hit?.text, path);
	}
	// 等长改写并把 mtime 恢复原样，且故意不发送文件事件：五类格式都必须立即失效。
	for (const path of paths) {
		const absolute = join(root, path);
		const before = await stat(absolute);
		const bytes = await readFile(absolute);
		const mutated = Buffer.from(bytes);
		const last = mutated.length - 1;
		mutated[last] = mutated[last] === 0x00 ? 0x01 : mutated[last]! ^ 1;
		await writeFile(absolute, mutated);
		await utimes(absolute, before.atimeMs / 1000, before.mtimeMs / 1000);
		const after = await stat(absolute);
		assert.ok(Math.abs(after.mtimeMs - before.mtimeMs) <= 0.01, `${path} mtime 已恢复`);
		const stale = service.readReceipt(receipts.get(path));
		assert.notEqual(stale.items[0]?.state, 'verified', path);
		assert.equal(stale.items[0]?.hit, undefined, path);
	}
});

void test('旧记录缺少 ctime 与设备号时仍能校验回执，等长改写恢复 mtime 后仍会失效', async (t) => {
	const { service, gateway, root } = await setupTestService(t);
	await writeVaultFile(root, 'notes/a.md', '旧记录兼容 苹果。');
	await configureService(service, { limits: fastLimits() });
	await enableAndFlush(service);
	const detail = service.getFileDetail('notes/a.md');
	const chunk = detail.chunks[0]!;
	const receipt = {
		version: 1 as const, at: 1, mode: 'fast' as const, query: '旧记录兼容', generation: service.getStatus().generation,
		items: [{ documentPath: 'notes/a.md', documentVersion: detail.document.versionFingerprint, chunkIndex: chunk.index,
			contentHash: chunk.contentHash, knowledgePointKeys: [] }],
	};
	const markLegacy = (target: typeof service) => {
		const raw = (target as unknown as { db: { db: { prepare(sql: string): { run(...params: unknown[]): unknown } } } }).db.db;
		raw.prepare('UPDATE documents SET source_ctime_ms = NULL, source_dev = NULL, source_ino = NULL WHERE id = ?').run('notes/a.md');
		const memory = target as unknown as { sourceIdentities: Map<string, unknown>; contentHashes: Map<string, unknown> };
		memory.sourceIdentities.clear();
		memory.contentHashes.clear();
	};
	markLegacy(service);
	assert.equal(service.readReceipt(receipt).items[0]?.state, 'verified');
	// 模拟重启后旧记录仍可校验并自动补写新身份。
	service.dispose();
	const reopened = await openKnowledgeService({ vaultRoot: root, gateway, debounceMs: 0, deviceId: TEST_DEVICE_ID });
	assert.equal(reopened.status, 'ready');
	if (reopened.status !== 'ready') return;
	const next = reopened.service;
	t.after(() => next.dispose());
	await next.start();
	assert.equal(next.readReceipt(receipt).items[0]?.state, 'verified');
	// 旧记录再次缺少 ctime 且缓存为空时，等长改写恢复 mtime 仍由内容指纹识别。
	markLegacy(next);
	const absolute = join(root, 'notes/a.md');
	const before = await stat(absolute);
	const bytes = await readFile(absolute);
	const mutated = Buffer.from(bytes);
	mutated[mutated.length - 1] = mutated[mutated.length - 1] === 0x00 ? 0x01 : mutated[mutated.length - 1]! ^ 1;
	await writeFile(absolute, mutated);
	await utimes(absolute, before.atimeMs / 1000, before.mtimeMs / 1000);
	assert.ok(Math.abs((await stat(absolute)).mtimeMs - before.mtimeMs) <= 0.01, 'mtime 已恢复');
	const stale = next.readReceipt(receipt);
	assert.notEqual(stale.items[0]?.state, 'verified');
	assert.equal(stale.items[0]?.hit, undefined);
});

void test('深度重排排队等待期间等长改写并恢复 mtime 时，不把旧候选发给重排也不返回旧命中', async (t) => {
	let now = 1_800_000_000_000;
	let armed = false;
	let mutated = false;
	const sleep = async (ms: number, signal?: AbortSignal) => {
		signal?.throwIfAborted();
		now += ms;
		if (!armed) return;
		if (!mutated && gateway.completeCalls.some(call => call.purpose === 'query-entities')) {
			mutated = true;
			const absolute = join(root, 'notes/alpha.md');
			const before = await stat(absolute);
			await writeFile(absolute, '阿尔法系统 使用 共享实体 完成归案。');
			await utimes(absolute, before.atimeMs / 1000, before.mtimeMs / 1000);
			assert.ok(Math.abs((await stat(absolute)).mtimeMs - before.mtimeMs) <= 0.01, 'mtime 已恢复');
		}
	};
	const { service, gateway, root } = await setupTestService(t, { now: () => now, sleep });
	await writeVaultFile(root, 'notes/alpha.md', '阿尔法系统 使用 共享实体 完成归档。');
	await writeVaultFile(root, 'notes/beta.md', '贝塔模块 连接 共享实体。');
	gateway.queryEntities = ['共享实体'];
	gateway.rerank = (_query, candidates) => candidates.map((_, index) => index);
	await configureService(service, { deepModel: DEEP_MODEL, limits: fastLimits({ requestsPerMinute: 1 }) });
	await enableAndFlush(service);
	gateway.resetCounters();
	armed = true;
	const result = await service.search({ query: '阿尔法系统', mode: 'deep', limit: 5 });
	armed = false;
	assert.equal(mutated, true, '应在重排排队等待期间等长改写文件并恢复 mtime');
	assert.equal(result.status, 'ok');
	assert.equal(result.hits.some((hit) => hit.documentPath === 'notes/alpha.md'), false);
	assert.equal(gateway.completeCalls.filter((call) => call.purpose === 'rerank').length, 0, '旧候选不应发出重排请求');
	assert.ok(result.degraded.includes('deep-unauthorized'));
});

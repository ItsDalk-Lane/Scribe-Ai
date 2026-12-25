import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
	KnowledgeError,
	extractionModelId,
	knowledgeConfigPath,
	loadKnowledgeConfig,
	openKnowledgeService,
	type KnowledgeSearchResult,
} from '../index';
import { KnowledgeRequestPacer } from '../requestPacer';
import { fakePdfLoader, mockOpenDir } from './helpers';
import {
	DEEP_MODEL,
	EMBED_MODEL,
	EMBED_MODEL_B,
	EXTRACT_MODEL,
	EXTRACT_MODEL_B,
	FakeKnowledgeGateway,
	FakeVault,
	TEST_DEVICE_ID,
	configureService,
	enableAndFlush,
	estimateTokens,
	manualClock,
	moveVaultPath,
	removeVaultPath,
	reauthorizeAndFlush,
	setupTestService,
	writeVaultFile,
} from './serviceHelpers';

void test('知识库排队取消保留原始错误，将文本原因转成中止错误，后续请求仍可发送', async () => {
	const clock = manualClock();
	const pacer = new KnowledgeRequestPacer(() => 60, clock.now, clock.sleep);
	const active = new AbortController().signal;
	await pacer.acquire(false, active);
	for (const reason of ['cancel', new Error('stop')]) {
		const controller = new AbortController();
		const pending = pacer.acquire(true, controller.signal);
		controller.abort(reason);
		await assert.rejects(pending, (error: unknown) => reason instanceof Error
			? error === reason : error instanceof Error && error.name === 'AbortError');
		await pacer.acquire(false, active);
	}
	assert.deepEqual(clock.waits, [1000, 1000]);
});

function fastLimits(overrides: Partial<{ concurrency: number; requestsPerMinute: number; monthlyTokens: number }> = {}) {
	return { concurrency: 1, requestsPerMinute: 600, monthlyTokens: 5_000_000, ...overrides };
}

async function searchText(service: Parameters<typeof configureService>[0], query: string, extra: Partial<Parameters<typeof service.search>[0]> = {}): Promise<KnowledgeSearchResult> {
	return service.search({ query, mode: 'fast', ...extra });
}

void test('独立配置默认关闭，可从旧笔记偏好初始化，未授权不得启用或调用模型', async (t) => {
	const { service, gateway, root } = await setupTestService(t, {
		legacyPreferences: {
			notes: {
				enabled: true,
				model: { providerId: 'test-provider', model: 'embed-a' },
				exclude: ['archive', 'notes/secret.md'],
			},
		},
	});
	const initial = service.getConfig();
	assert.equal(initial.enabled, false);
	assert.equal(initial.authorization, null);
	assert.deepEqual(initial.excludeDirectories, ['archive']);
	assert.deepEqual(initial.excludeFiles, ['notes/secret.md']);
	assert.deepEqual(initial.embeddingModel, EMBED_MODEL);
	assert.equal(initial.extractionModel, null);
	assert.equal(initial.deepModel, null);
	const configFile = knowledgeConfigPath(root);
	assert.ok(configFile.endsWith(join('.scribe-ai', 'knowledge', 'config.json')));

	await assert.rejects(() => service.enable(), (error: unknown) =>
		error instanceof KnowledgeError && error.diagnostic.code === 'authorization-required');
	await assert.rejects(() => service.updateConfig({ enabled: true }), (error: unknown) =>
		error instanceof KnowledgeError && error.diagnostic.code === 'authorization-required');
	await writeVaultFile(root, 'notes/a.md', '# 标题\n\n未授权时不应调用模型。');
	await service.flush();
	assert.equal(gateway.completeCalls.length, 0);
	assert.equal(gateway.embedCalls.length, 0);

	await assert.rejects(() => service.authorize(), (error: unknown) =>
		error instanceof KnowledgeError && error.diagnostic.code === 'authorization-required');
	await configureService(service, { deepModel: DEEP_MODEL, limits: fastLimits() });
	await service.authorize();
	await service.enable();
	await service.flush();
	assert.ok(gateway.completeCalls.length > 0);

	const loaded = await loadKnowledgeConfig(root);
	assert.equal(loaded.existed, true);
	assert.equal(loaded.config.enabled, true);
	assert.equal(loaded.config.extractionModel?.providerId, EXTRACT_MODEL.providerId);
	assert.equal(loaded.config.authorization !== null, true);
});

void test('本机预扫描统计实际文档/片段/提炼请求/Token/费用，支持注入 PDF 解析器且不调用模型', async (t) => {
	const loadPdfJs = fakePdfLoader([[{ str: 'PDF 页面测试内容 Obsidian', hasEOL: true }]]);
	const { service, gateway, root } = await setupTestService(t, { loadPdfJs });
	await writeVaultFile(root, 'notes/a.md', '# 知识库\n\n本地知识库使用 SQLite 保存向量与中文检索结果。\n\n第二段继续说明。');
	await writeVaultFile(root, 'notes/b.txt', '纯文本笔记记录苹果和香蕉。');
	await writeVaultFile(root, 'notes/c.pdf', Buffer.from('%PDF-1.4\nfake pdf body'));
	await configureService(service, { limits: fastLimits() });

	const before = { complete: gateway.completeCalls.length, embed: gateway.embedCalls.length };
	const estimate = await service.prescan();
	assert.equal(estimate.documents, 3);
	assert.equal(estimate.parseFailures, 0);
	assert.ok(estimate.chunks >= 3);
	assert.equal(estimate.uniqueChunks, estimate.chunks);
	assert.equal(estimate.byKind.pdf.documents, 1);
	assert.equal(estimate.extraction.requests, estimate.uniqueChunks);
	assert.ok(estimate.extraction.inputTokens > 0);
	assert.ok(estimate.extraction.outputTokens > 0);
	const price = { input: 1, output: 2 };
	assert.equal(
		estimate.extraction.cost,
		(estimate.extraction.inputTokens * price.input + estimate.extraction.outputTokens * price.output) / 1_000_000,
	);
	assert.ok((estimate.embedding.cost ?? 0) > 0);
	assert.equal(estimate.embedding.tokens > 0, true);
	assert.deepEqual({ complete: gateway.completeCalls.length, embed: gateway.embedCalls.length }, before);
	assert.equal(service.getStatus().stats.documents, 0);
	assert.equal(service.getStatus().ready, false);

	const noPriceGateway = new FakeKnowledgeGateway({ price: null });
	const noPriceContext = await setupTestService(t, { gateway: noPriceGateway });
	await writeVaultFile(noPriceContext.root, 'a.md', '内容');
	await configureService(noPriceContext.service, { limits: fastLimits() });
	const noPrice = await noPriceContext.service.prescan();
	assert.equal(noPrice.extraction.cost, null);
	assert.equal(noPrice.embedding.cost, null);
});

void test('预扫描按同一文件去重后的唯一原文统计嵌入文本、Token 与费用', async (t) => {
	const { service, gateway, root } = await setupTestService(t);
	await writeVaultFile(root, 'dup.txt', 'A'.repeat(12000));
	await configureService(service, { limits: fastLimits() });
	const estimate = await service.prescan();
	assert.equal(estimate.chunks, 10);
	assert.equal(estimate.uniqueChunks, 1);
	assert.equal(estimate.extraction.requests, 1);
	assert.equal(estimate.embedding.texts, 1);
	const uniqueText = 'A'.repeat(1200);
	const expectedTokens = estimateTokens(uniqueText);
	assert.equal(expectedTokens, 600);
	assert.equal(estimate.embedding.tokens, expectedTokens);
	assert.equal(estimate.embedding.cost, (expectedTokens / 1_000_000) * 1);
	assert.ok(Math.abs((estimate.extraction.cost ?? 0) - ((estimate.extraction.inputTokens / 1_000_000) * 1 + (estimate.extraction.outputTokens / 1_000_000) * 2)) < 1e-12);
	assert.equal(gateway.completeCalls.length + gateway.embedCalls.length, 0);

	await enableAndFlush(service);
	const originalEmbeddings = gateway.embedCalls.flatMap((call) => call.texts).filter((text) => text === uniqueText);
	assert.equal(originalEmbeddings.length, 1);
	assert.equal(originalEmbeddings.reduce((sum, text) => sum + estimateTokens(text), 0), estimate.embedding.tokens);
});

void test('授权并启用后建立索引、五类向量、状态与文件管理接口，用量按初建记录', async (t) => {
	const { service, gateway, root } = await setupTestService(t);
	await writeVaultFile(root, 'notes/a.md', '# 知识库\n\n本地知识库使用 SQLite，提到共享实体和苹果。');
	await writeVaultFile(root, 'notes/b.md', '# 文档B\n\nObsidian 与共享实体相关。');
	await configureService(service, { deepModel: DEEP_MODEL, limits: fastLimits() });
	assert.equal((await searchText(service, '知识库')).status, 'not-ready');
	await enableAndFlush(service);

	const status = service.getStatus();
	assert.equal(status.ready, true);
	assert.equal(status.enabled, true);
	assert.equal(status.issue, undefined);
	assert.equal(status.authorization, 'valid');
	assert.equal(status.stats.documents, 2);
	assert.equal(status.stats.chunks, 2);
	assert.equal(status.stats.knowledgePoints, 2);
	assert.ok(status.stats.entities >= 2);
	assert.ok(status.stats.relations >= 2);
	assert.equal(status.progress.failed, 0);
	assert.ok(status.lastBuild);
	assert.equal(status.lastBuild?.status, 'completed');
	assert.equal(status.usage.month.initial.calls, gateway.completeCalls.length + gateway.embedCalls.length);
	assert.equal(status.usage.month.incremental.calls, 0);
	assert.equal(status.usage.month.deep.calls, 0);
	assert.ok(status.usage.monthUsed > 0);
	assert.equal(new Date(status.usage.monthStart).getDate(), 1);
	const extractor = extractionModelId(EXTRACT_MODEL);

	const files = service.listFiles();
	assert.deepEqual(files.map((file) => file.path), ['notes/a.md', 'notes/b.md']);
	assert.ok(files.every((file) => file.status === 'indexed' && file.missingVectors === 0 && file.failedAttempts === 0));
	assert.equal(service.listFiles({ query: 'a.md' }).length, 1);
	assert.equal(service.listFiles({ missingVectors: true }).length, 0);
	assert.equal(service.listFiles({ limit: 1 }).length, 1);

	const detail = service.getFileDetail('notes/a.md');
	assert.equal(detail.document.status, 'indexed');
	assert.equal(detail.chunks.length, 1);
	assert.ok(detail.chunks[0]!.locator.lineStart !== undefined);
	assert.equal(detail.knowledgePoints.length, 1);
	assert.equal(detail.knowledgePoints[0]!.metadata.extractor, extractor);
	assert.ok(detail.entities.some((entity) => entity.name === 'SQLite'));
	assert.ok(detail.relations.length >= 1);
	assert.ok(detail.metadata !== undefined);
	const kinds = detail.vectorStatus.map((item) => item.kind);
	assert.deepEqual(kinds, ['original', 'title', 'knowledge', 'entity', 'relation']);
	assert.ok(detail.vectorStatus.every((item) => item.expected > 0 && item.present === item.expected && item.missing.length === 0));
	assert.match(detail.vectorStatus.find((item) => item.kind === 'original')!.model ?? '', /^test-provider::embed-a::/);
	await assert.rejects(() => Promise.resolve().then(() => service.getFileDetail('notes/missing.md')), KnowledgeError);

	const result = await searchText(service, 'SQLite 知识库');
	assert.equal(result.status, 'ok');
	assert.ok(result.hits.length >= 1);
	assert.equal(result.hits[0]!.documentPath, 'notes/a.md');
	assert.equal(result.hits[0]!.text, detail.chunks[0]!.text);
	assert.equal(result.hits[0]!.documentVersion, detail.document.versionFingerprint);
	assert.ok(result.receipt);
	assert.ok(!JSON.stringify(result.receipt).includes(detail.chunks[0]!.text));
});

void test('按片段指纹增量复用：未变片段不重复提炼，切嵌入模型只重算向量，切提炼模型重建知识', async (t) => {
	const { service, gateway, root } = await setupTestService(t, { parseLimits: { maxCharsPerChunk: 16 } });
	const path = 'notes/incremental.md';
	await writeVaultFile(root, path, '第一段内容包含知识库与SQLite。');
	await configureService(service, { limits: fastLimits() });
	await enableAndFlush(service);
	const firstDetail = service.getFileDetail(path);
	const oldTexts = new Set(firstDetail.chunks.map((chunk) => chunk.text));
	assert.ok(oldTexts.size >= 2);
	const oldHashes = new Set(firstDetail.chunks.map((chunk) => chunk.contentHash));
	const oldCount = { extract: gateway.completeCalls.length, embed: gateway.embedCalls.length };
	assert.equal(oldCount.extract, oldHashes.size);

	// 追加新段落：旧片段指纹不变，只提炼新片段并补齐其向量。
	await writeVaultFile(root, path, '第一段内容包含知识库与SQLite。\n\n第二段内容提到苹果和香蕉。');
	gateway.resetCounters();
	service.handleFileEvent({ type: 'modify', path });
	await service.flush();
	const afterAppend = service.getFileDetail(path);
	const newHashes = afterAppend.chunks.filter((chunk) => !oldHashes.has(chunk.contentHash)).map((chunk) => chunk.contentHash);
	assert.ok(newHashes.length >= 1);
	assert.equal(gateway.completeCalls.length, newHashes.length);
	assert.ok(gateway.embedCalls.length > 0);
	for (const call of gateway.embedCalls) {
		for (const text of call.texts) assert.ok(!oldTexts.has(text), '旧片段原文向量不应重算');
	}
	assert.equal(afterAppend.document.status, 'indexed');
	assert.ok(afterAppend.vectorStatus.every((item) => item.missing.length === 0));

	// 仅改 frontmatter：所有片段与向量都复用，不产生模型调用。
	gateway.resetCounters();
	await writeVaultFile(root, path, '---\ntags:\n  - 测试\n---\n\n第一段内容包含知识库与SQLite。\n\n第二段内容提到苹果和香蕉。');
	service.handleFileEvent({ type: 'modify', path });
	await service.flush();
	assert.equal(gateway.completeCalls.length, 0);
	assert.equal(gateway.embedCalls.length, 0);
	assert.equal(service.getFileDetail(path).metadata?.tags.includes('测试'), true);

	// 切嵌入模型：仅重算全部向量，不重新提炼。
	gateway.resetCounters();
	await service.updateConfig({ embeddingModel: EMBED_MODEL_B });
	assert.equal(service.getStatus().authorization, 'missing');
	assert.equal(service.getStatus().issue, 'authorization');
	await reauthorizeAndFlush(service);
	assert.equal(gateway.completeCalls.length, 0);
	assert.ok(gateway.embedCalls.length > 0);
	const afterEmbedSwitch = service.getFileDetail(path);
	assert.ok(afterEmbedSwitch.vectorStatus.every((item) => item.missing.length === 0 && item.present === item.expected));
	assert.ok(afterEmbedSwitch.vectorStatus.every((item) => item.model?.startsWith('test-provider::embed-b::')));
	assert.equal(afterEmbedSwitch.knowledgePoints.length, afterAppend.knowledgePoints.length);
	assert.equal(service.getStatus().stats.documents, 1);

	// 切提炼模型：重建全部知识点，原文向量不重算。
	gateway.addCompletionModel(EXTRACT_MODEL_B);
	gateway.resetCounters();
	await service.updateConfig({ extractionModel: EXTRACT_MODEL_B });
	assert.equal(service.getStatus().issue, 'authorization');
	await reauthorizeAndFlush(service);
	assert.equal(gateway.completeCalls.length, afterAppend.chunks.length);
	const afterExtractSwitch = service.getFileDetail(path);
	assert.ok(afterExtractSwitch.knowledgePoints.every((point) =>
		point.metadata.extractor === extractionModelId(EXTRACT_MODEL_B) && point.category === '测试-extract-b'));
	for (const call of gateway.embedCalls) {
		for (const text of call.texts) assert.ok(!oldTexts.has(text), '原文向量应复用而非重算');
	}
	assert.ok(afterExtractSwitch.vectorStatus.every((item) => item.missing.length === 0));
});

void test('并发、每分钟请求数与每月 Token 限额：受限、持久计量、耗尽暂停可恢复', async (t) => {
	// 并发上限。
	const parallel = await setupTestService(t);
	for (let i = 0; i < 4; i++) await writeVaultFile(parallel.root, `notes/p${i}.md`, `文档 ${i} 内容 苹果 知识库。`);
	parallel.gateway.completeDelayMs = 25;
	await configureService(parallel.service, { limits: fastLimits({ concurrency: 2 }) });
	await enableAndFlush(parallel.service);
	assert.ok(parallel.gateway.maxActive <= 2, `maxActive=${parallel.gateway.maxActive}`);
	assert.ok(parallel.gateway.maxActive >= 2, '应并行处理两个文档');
	assert.equal(parallel.service.getStatus().stats.documents, 4);

	const serial = await setupTestService(t);
	for (let i = 0; i < 2; i++) await writeVaultFile(serial.root, `notes/s${i}.md`, `串行 ${i} 内容 苹果。`);
	serial.gateway.completeDelayMs = 15;
	await configureService(serial.service, { limits: fastLimits({ concurrency: 1 }) });
	await enableAndFlush(serial.service);
	assert.equal(serial.gateway.maxActive, 1);

	// 每分钟请求数：手动时钟验证请求间隔。
	const clock = manualClock();
	const rate = await setupTestService(t, { now: clock.now, sleep: clock.sleep });
	await writeVaultFile(rate.root, 'notes/r.md', '每分钟限制测试 知识库 SQLite 苹果 香蕉 Obsidian。');
	await configureService(rate.service, { limits: fastLimits({ concurrency: 1, requestsPerMinute: 60 }) });
	await enableAndFlush(rate.service);
	assert.ok(rate.gateway.completeCalls.length + rate.gateway.embedCalls.length >= 3);
	assert.ok(clock.waits.length >= 1);
	assert.ok(clock.waits.every((wait) => wait === 1000), `waits=${JSON.stringify(clock.waits)}`);

	// 每月 Token 限额：首篇调用后耗尽，暂停且持久计量；提高上限后继续。
	const budget = await setupTestService(t);
	for (let i = 0; i < 2; i++) await writeVaultFile(budget.root, `notes/m${i}.md`, `预算文档 ${i} 内容 苹果。`);
	budget.gateway.completeHandler = (_request, context) => ({ content: context.defaultContent, usage: { inputTokens: 1000, outputTokens: 1000, cost: 0.01 } });
	await configureService(budget.service, { limits: fastLimits({ concurrency: 1, monthlyTokens: 2800 }) });
	await enableAndFlush(budget.service);
	const paused = budget.service.getStatus();
	assert.equal(paused.issue, 'budget');
	assert.equal(gatewayCompleteCount(budget.gateway), 1);
	assert.equal(paused.stats.documents, 2); // 首个文档已降级写入片段，等待补建
	assert.ok(paused.usage.monthUsed >= 2000);
	assert.equal(paused.usage.month.initial.inputTokens >= 1000, true);
	assert.ok(paused.pending >= 1);
	const persistedUsed = paused.usage.monthUsed;

	// 提高额度后恢复（同一服务），补齐第二篇。
	await budget.service.updateConfig({ limits: fastLimits({ concurrency: 1, monthlyTokens: 50_000 }) });
	assert.equal(budget.service.getStatus().issue, undefined);
	await budget.service.flush();
	assert.equal(budget.service.getStatus().stats.documents, 2);
	assert.ok(budget.gateway.completeCalls.length >= 2);
	assert.ok(budget.service.getStatus().usage.monthUsed >= persistedUsed);

	// 重新打开服务：用量与配置持久存在。
	budget.service.dispose();
	const reopened = await openKnowledgeService({
		vaultRoot: budget.root,
		gateway: budget.gateway,
		debounceMs: 0,
		deviceId: TEST_DEVICE_ID,
		now: clock.now,
		sleep: clock.sleep,
	});
	assert.equal(reopened.status, 'ready');
	if (reopened.status === 'ready') {
		t.after(() => reopened.service.dispose());
		assert.ok(reopened.service.getStatus().usage.monthUsed >= persistedUsed);
		assert.equal(reopened.service.getConfig().enabled, true);
		await reopened.service.start();
		await reopened.service.flush();
	}
});

function gatewayCompleteCount(gateway: FakeKnowledgeGateway): number {
	return gateway.completeCalls.filter((call) => call.purpose === 'extract').length;
}

void test('授权撤销、范围收缩、过期版本、删除、改名与移动都立即可失效且不返回旧内容', async (t) => {
	const { service, gateway, root } = await setupTestService(t);
	await writeVaultFile(root, 'notes/a.md', '# 文档A\n\n知识库 共享实体 苹果。');
	await writeVaultFile(root, 'notes/b.md', '# 文档B\n\n贝塔模块 共享实体。');
	await writeVaultFile(root, 'other/c.md', '# 文档C\n\n其他目录 香蕉。');
	await configureService(service, { limits: fastLimits() });
	await enableAndFlush(service);
	assert.equal(service.getStatus().stats.documents, 3);
	assert.equal((await searchText(service, '知识库')).status, 'ok');

	// 撤销授权：立即不可检索，不再外发。
	gateway.resetCounters();
	await service.revokeAuthorization();
	const revoked = await searchText(service, '知识库');
	assert.equal(revoked.status, 'not-ready');
	assert.equal(revoked.hits.length, 0);
	await writeVaultFile(root, 'notes/d.md', '新文件在撤销后不应调用模型。');
	service.handleFileEvent({ type: 'create', path: 'notes/d.md' });
	await service.flush();
	assert.equal(gateway.completeCalls.length, 0);
	assert.equal(gateway.embedCalls.length, 0);
	await reauthorizeAndFlush(service);
	assert.equal((await searchText(service, '知识库')).status, 'ok');

	// 选中目录范围收缩：目录外文档立刻移除且不再可检索。
	await service.updateConfig({ scope: { kind: 'directory', path: 'notes' } });
	assert.deepEqual(service.listFiles().map((file) => file.path), ['notes/a.md', 'notes/b.md', 'notes/d.md']);
	assert.equal((await searchText(service, '其他目录')).hits.some((hit) => hit.documentPath === 'other/c.md'), false);

	// 扩大范围需要重新确认，旧授权失效，不调用模型。
	await service.updateConfig({ scope: { kind: 'vault' } });
	assert.equal(service.getStatus().authorization, 'missing');
	assert.equal(service.getStatus().issue, 'authorization');
	assert.equal((await searchText(service, '其他目录')).status, 'not-ready');
	await reauthorizeAndFlush(service);
	assert.ok((await searchText(service, '其他目录')).hits.some((hit) => hit.documentPath === 'other/c.md'));

	// 修改文件：旧版本立刻不可检索，重建后返回新内容。
	gateway.completeDelayMs = 20;
	await writeVaultFile(root, 'notes/a.md', '# 文档A\n\n全新内容 香蕉 贝塔模块。');
	service.handleFileEvent({ type: 'modify', path: 'notes/a.md' });
	const during = await searchText(service, '知识库 共享实体 苹果');
	assert.equal(during.hits.some((hit) => hit.documentPath === 'notes/a.md'), false);
	await service.flush();
	const after = await searchText(service, '全新内容 香蕉');
	assert.ok(after.hits.some((hit) => hit.documentPath === 'notes/a.md' && hit.text.includes('全新内容')));

	// 删除：立刻不可检索。
	await removeVaultPath(root, 'notes/b.md');
	service.handleFileEvent({ type: 'delete', path: 'notes/b.md' });
	assert.equal(service.listFiles().some((file) => file.path === 'notes/b.md'), false);
	assert.equal((await searchText(service, '贝塔模块 共享实体')).hits.some((hit) => hit.documentPath === 'notes/b.md'), false);

	// 改名：旧路径失效，新路径重建后可检索。
	await writeVaultFile(root, 'notes/rename-me.md', '# 改名文档\n\n独特关键词紫罗兰。');
	service.handleFileEvent({ type: 'create', path: 'notes/rename-me.md' });
	await service.flush();
	assert.ok((await searchText(service, '紫罗兰')).hits.some((hit) => hit.documentPath === 'notes/rename-me.md'));
	await moveVaultPath(root, 'notes/rename-me.md', 'notes/renamed.md');
	service.handleFileEvent({ type: 'rename', path: 'notes/renamed.md', oldPath: 'notes/rename-me.md' });
	await service.flush();
	const renamed = await searchText(service, '紫罗兰');
	assert.ok(renamed.hits.some((hit) => hit.documentPath === 'notes/renamed.md'));
	assert.equal(renamed.hits.some((hit) => hit.documentPath === 'notes/rename-me.md'), false);
	assert.equal(service.listFiles().some((file) => file.path === 'notes/rename-me.md'), false);

	// 目录改名/移动：子文档整体迁移。
	await writeVaultFile(root, 'folder/one.md', '# 一\n\n移动关键词琥珀。');
	service.handleFileEvent({ type: 'create', path: 'folder/one.md' });
	await service.flush();
	await moveVaultPath(root, 'folder', 'moved');
	service.handleFileEvent({ type: 'rename', path: 'moved', oldPath: 'folder', isDirectory: true });
	await service.flush();
	const moved = await searchText(service, '移动关键词琥珀');
	assert.ok(moved.hits.some((hit) => hit.documentPath === 'moved/one.md'));
	assert.equal(service.listFiles().some((file) => file.path === 'folder/one.md'), false);

	// 排除文件：立刻移除；取消排除属于扩大范围，需重新确认。
	await service.excludeFile('notes/a.md');
	assert.equal(service.listFiles().some((file) => file.path === 'notes/a.md'), false);
	assert.equal((await searchText(service, '全新内容')).hits.some((hit) => hit.documentPath === 'notes/a.md'), false);
	await service.removeExclusion({ file: 'notes/a.md' });
	assert.equal(service.getStatus().authorization, 'missing');
	assert.equal(service.getStatus().issue, 'authorization');
});

void test('失败有限重试、部分降级与后续补建：解析失败片段、缺失向量可在单文档重试补齐', async (t) => {
	const { service, gateway, root } = await setupTestService(t, { maxAttempts: 2, parseLimits: { maxCharsPerChunk: 16 } });
	const path = 'notes/retry.md';
	await writeVaultFile(root, path, '第一段正常内容知识库。\n\n第二段坏内容苹果。');
	await configureService(service, { limits: fastLimits() });
	// 第二个片段首次返回非法 JSON，两次重试后仍失败 -> 文档部分降级。
	gateway.extractFailure = (call) => (call.extractText?.includes('坏内容') ? 'invalid' : undefined);
	await enableAndFlush(service);
	const partial = service.getFileDetail(path);
	assert.equal(partial.document.status, 'partial');
	const badDetail = service.getFileDetail(path);
	const badChunk = badDetail.chunks.find((chunk) => chunk.text.includes('坏内容'))!;
	const badAttempts = gateway.completeCalls.filter((call) => call.extractText?.includes('坏内容')).length;
	assert.equal(badAttempts, 2);
	const failures = service.getFailures({ path });
	assert.ok(failures.some((failure) => failure.stage === 'extract' && failure.details.chunkIndex === badChunk.index));
	assert.ok(failures.every((failure) => !String(failure.message).includes('坏内容')));
	// 关键词检索仍可命中降级文档的原文。
	const keyword = await searchText(service, '坏内容');
	assert.ok(keyword.hits.some((hit) => hit.documentPath === path));
	// 补建：只重新提炼失败片段，复用已成功片段。
	gateway.resetCounters();
	delete gateway.extractFailure;
	// 清空旧失败记录里的非法 JSON 状态后重试。
	await service.retryDocument(path);
	await service.flush();
	const repaired = service.getFileDetail(path);
	assert.equal(repaired.document.status, 'indexed');
	assert.equal(gateway.completeCalls.length, 1);
	assert.ok(repaired.vectorStatus.every((item) => item.missing.length === 0));

	// 向量化失败：文档部分降级；修复后重试只补齐缺失向量，不重新提炼。
	await writeVaultFile(root, 'notes/embed-retry.md', '向量重试片段内容 SQLite。');
	gateway.resetCounters();
	gateway.embedFailure = () => new Error('temporary embedding outage');
	service.handleFileEvent({ type: 'create', path: 'notes/embed-retry.md' });
	await service.flush();
	const partialEmbed = service.getFileDetail('notes/embed-retry.md');
	assert.equal(partialEmbed.document.status, 'partial');
	const missingBefore = partialEmbed.vectorStatus.reduce((sum, item) => sum + item.missing.length, 0);
	assert.ok(missingBefore > 0);
	assert.ok(service.listFiles({ missingVectors: true }).some((file) => file.path === 'notes/embed-retry.md'));
	gateway.resetCounters();
	delete gateway.embedFailure;
	await service.retryDocument('notes/embed-retry.md');
	await service.flush();
	const fixedEmbed = service.getFileDetail('notes/embed-retry.md');
	assert.equal(fixedEmbed.document.status, 'indexed');
	assert.equal(gateway.completeCalls.length, 0);
	assert.ok(fixedEmbed.vectorStatus.every((item) => item.missing.length === 0));
});

void test('暂停/恢复、中止在途任务、Obsidian 事件监听与全量重建/清空', async (t) => {
	const { service, gateway, root } = await setupTestService(t);
	await writeVaultFile(root, 'notes/pause.md', '# 暂停\n\n暂停测试内容 知识库。');
	await configureService(service, { limits: fastLimits() });
	await enableAndFlush(service);
	assert.ok(service.listFiles().some((file) => file.path === 'notes/pause.md'));
	const vault = new FakeVault();
	const detach = service.attach(vault);
	await service.pause();
	gateway.resetCounters();
	await writeVaultFile(root, 'notes/event.md', '# 事件\n\n事件监听创建内容 苹果。');
	vault.emitCreate('notes/event.md');
	await service.flush();
	assert.equal(gateway.completeCalls.length, 0);
	assert.equal(service.getStatus().issue, 'paused');
	// 暂停状态下不启动新任务，恢复后继续。
	await service.resume();
	await service.flush();
	assert.ok(gateway.completeCalls.length >= 1);
	assert.ok(service.listFiles().some((file) => file.path === 'notes/event.md'));
	// 修改与删除均由事件驱动。
	await writeVaultFile(root, 'notes/event.md', '# 事件\n\n事件修改后的内容 贝塔模块。');
	vault.emitModify('notes/event.md');
	await service.flush();
	assert.ok((await searchText(service, '事件修改后的内容')).hits.some((hit) => hit.documentPath === 'notes/event.md'));
	await removeVaultPath(root, 'notes/event.md');
	vault.emitDelete('notes/event.md');
	assert.equal(service.listFiles().some((file) => file.path === 'notes/event.md'), false);
	detach();

	// 在途任务被中止：不再外发，不写回结果，已排队任务清除。
	gateway.resetCounters();
	gateway.onComplete = (request) => new Promise<void>((resolve, reject) => {
		const abort = () => { reject(request.signal.reason instanceof Error ? request.signal.reason : new DOMException('aborted', 'AbortError')); };
		if (request.signal.aborted) { abort(); return; }
		request.signal.addEventListener('abort', abort, { once: true });
	});
	await writeVaultFile(root, 'notes/inflight.md', '# 在途\n\n在途内容 香蕉。');
	service.handleFileEvent({ type: 'create', path: 'notes/inflight.md' });
	// 等待任务进入模型调用后中止。
	for (let i = 0; i < 200 && gateway.completeCalls.length === 0; i++) await delay(5);
	assert.ok(gateway.completeCalls.length >= 1);
	await service.abort();
	assert.equal(service.listFiles().some((file) => file.path === 'notes/inflight.md'), false);
	gateway.onComplete = undefined;
	const callsAfterAbort = gateway.completeCalls.length;
	await service.flush();
	assert.equal(gateway.completeCalls.length, callsAfterAbort);

	// 全量重建：清空后重新建库；清空可清除索引。
	await service.reconcile();
	await service.flush();
	const rebuilt = await service.rebuild();
	assert.ok(rebuilt.cleared >= 1);
	await service.flush();
	assert.ok(service.getStatus().stats.documents >= 1);
	assert.ok(service.getStatus().stats.knowledgePoints >= 1);
	const removed = await service.clear();
	assert.ok(removed >= 1);
	assert.equal(service.getStatus().stats.documents, 0);
	const empty = await searchText(service, '知识库');
	assert.equal(empty.status, 'no-hit');
});

void test('接收方地址或凭据槽位变化会让已授权凭据立即失效且不再外发', async (t) => {
	const { service, gateway, root } = await setupTestService(t);
	await writeVaultFile(root, 'notes/a.md', '接收方变化测试 知识库。');
	await configureService(service, { limits: fastLimits() });
	await enableAndFlush(service);
	assert.equal((await searchText(service, '接收方变化')).status, 'ok');

	gateway.resetCounters();
	gateway.completionAddress = 'https://changed.test.test/v1';
	assert.equal(service.getStatus().authorization, 'model-changed');
	assert.equal(service.getStatus().issue, 'authorization');
	assert.equal((await searchText(service, '接收方变化')).status, 'not-ready');
	await writeVaultFile(root, 'notes/b.md', '新文件在接收方变化后不应外发。');
	service.handleFileEvent({ type: 'create', path: 'notes/b.md' });
	await service.flush();
	assert.equal(gateway.completeCalls.length, 0);
	assert.equal(gateway.embedCalls.length, 0);
	await reauthorizeAndFlush(service);
	assert.equal(service.getStatus().authorization, 'valid');
	assert.equal((await searchText(service, '新文件')).status, 'ok');

	gateway.resetCounters();
	gateway.embeddingIdentitySalt = 'changed-identity';
	assert.equal(service.getStatus().authorization, 'model-changed');
	assert.equal((await searchText(service, '新文件')).status, 'not-ready');
	await service.flush();
	assert.equal(gateway.embedCalls.length, 0);
	await reauthorizeAndFlush(service);
	assert.equal((await searchText(service, '新文件')).status, 'ok');
});

void test('扫描范围整体失败时保留旧索引，重建失败也不清空知识数据', async (t) => {
	const { service, gateway, root } = await setupTestService(t);
	await writeVaultFile(root, 'docs/a.md', '# A\n\n离线合成 A 知识库。');
	await configureService(service, { scope: { kind: 'directory', path: 'docs' }, limits: fastLimits() });
	await enableAndFlush(service);
	assert.equal(service.getStatus().stats.documents, 1);
	assert.ok((await searchText(service, '离线合成')).hits.length > 0);
	const before = service.listFiles().map((file) => file.path);
	gateway.resetCounters();
	let blocked = true;
	mockOpenDir(t, (directory, original) => {
		if (blocked && directory === join(root, 'docs')) throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
		return original(directory);
	});

	const reconciled = await service.reconcile();
	await service.flush();
	assert.equal(reconciled.scanned, 0);
	assert.equal(reconciled.removed, 0);
	assert.equal(reconciled.diagnostics[0]?.code, 'scope-unreadable');
	assert.deepEqual(service.listFiles().map((file) => file.path), before);
	assert.equal(service.getStatus().stats.documents, 1);
	assert.equal(gateway.completeCalls.length + gateway.embedCalls.length, 0);

	const rebuilt = await service.rebuild();
	await service.flush();
	assert.equal(rebuilt.cleared, 0);
	assert.equal(rebuilt.removed, 0);
	assert.equal(rebuilt.diagnostics[0]?.code, 'scope-unreadable');
	assert.deepEqual(service.listFiles().map((file) => file.path), before);
	assert.equal(service.getStatus().stats.documents, 1);
	assert.equal(gateway.completeCalls.length + gateway.embedCalls.length, 0);

	blocked = false;
	const recovered = await service.reconcile();
	await service.flush();
	assert.equal(recovered.scanned, 1);
	assert.equal(recovered.removed, 0);
	assert.equal(recovered.diagnostics.length, 0);
	assert.deepEqual(service.listFiles().map((file) => file.path), before);
	assert.equal(service.getStatus().stats.documents, 1);
	assert.equal(gateway.completeCalls.length + gateway.embedCalls.length, 0);
});

void test('子目录暂时不可读时停用检索并保留索引，重启后复用未变内容，显式排除和真正删除仍清除', async t => {
	const { service, root, gateway } = await setupTestService(t);
	const file = 'docs/bad/item.md', neighbor = 'docs/bad-next/ok.md', removed = 'docs/deleted.md';
	for (const path of [file, neighbor, removed]) await writeVaultFile(root, path, '# 标题\n\n离线合成 苹果 知识库。');
	await configureService(service, { limits: fastLimits() });
	await enableAndFlush(service);
	const original = service.getFileDetail(file);
	assert.ok(original.vectorStatus.some(row => row.present > 0));
	let denied = true;
	mockOpenDir(t, (directory, read) => {
		if (denied && directory === join(root, 'docs/bad')) throw Object.assign(new Error('unavailable'), { code: 'EACCES' });
		return read(directory);
	});
	await removeVaultPath(root, removed);
	const scan = await service.reconcile();
	assert.equal(scan.removed, 1);
	assert.equal(scan.diagnostics[0]?.code, 'scope-unreadable');
	assert.equal(scan.diagnostics[0]?.path, 'docs/bad');
	assert.deepEqual(service.getFileDetail(file).vectorStatus, original.vectorStatus);
	const visible = await searchText(service, '离线合成');
	assert.ok(visible.hits.some(hit => hit.documentPath === neighbor));
	assert.ok(!visible.hits.some(hit => hit.documentPath === file));
	assert.ok(!service.listFiles().some(doc => doc.path === removed));
	const rebuilt = await service.rebuild();
	await service.flush();
	assert.equal(rebuilt.cleared, 1);
	assert.deepEqual(service.getFileDetail(file).vectorStatus, original.vectorStatus);
	service.dispose();
	const clock = manualClock();
	const opened = await openKnowledgeService({ vaultRoot: root, gateway, deviceId: TEST_DEVICE_ID, now: clock.now, sleep: clock.sleep });
	assert.equal(opened.status, 'ready');
	if (opened.status !== 'ready') return;
	const next = opened.service;
	t.after(() => next.dispose());
	await next.start();
	assert.ok(!(await searchText(next, '离线合成')).hits.some(hit => hit.documentPath === file));
	gateway.resetCounters();
	denied = false;
	await next.reconcile();
	await next.flush();
	assert.equal(gateway.completeCalls.length, 0);
	assert.equal(gateway.embedCalls.length, 0);
	assert.deepEqual(next.getFileDetail(file).vectorStatus, original.vectorStatus);
	assert.ok((await searchText(next, '离线合成')).hits.some(hit => hit.documentPath === file));
	denied = true;
	await next.reconcile();
	await writeVaultFile(root, file, '# 标题\n\n恢复后变更 香蕉 知识库。');
	assert.ok(!(await searchText(next, '离线合成')).hits.some(hit => hit.documentPath === file));
	gateway.resetCounters();
	denied = false;
	await next.reconcile();
	await next.flush();
	assert.ok(gateway.completeCalls.some(call => call.extractPath === file && call.extractText?.includes('恢复后变更')));
	assert.ok(gateway.embedCalls.some(call => !call.query));
	const changed = await searchText(next, '恢复后变更');
	assert.ok(changed.hits.some(hit => hit.documentPath === file && hit.text.includes('恢复后变更')));
	assert.ok(!changed.hits.some(hit => hit.documentPath === file && hit.text.includes('离线合成')));
	denied = true;
	await next.reconcile();
	await next.excludeDirectory('docs/bad');
	assert.ok(!next.listFiles().some(doc => doc.path === file));
	assert.ok(next.listFiles().some(doc => doc.path === neighbor));
});

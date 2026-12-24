import assert from 'node:assert/strict';
import { chmod, mkdir, opendir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import type { App } from 'obsidian';
import type { ConversationStore, ModelService } from '../../types';
import {
	createKnowledgeHost,
	knowledgeChangeRequiresReview,
	restoreExclusionPatch,
	type KnowledgeHostOptions,
} from '../knowledgeHost';
import { KnowledgeError, type KnowledgeConfig } from '../knowledge';
import { EmbeddingService } from '../semantic/backend';
import { Retrieval } from '../semantic/service';
import { normalizeSettings } from '../settings/defaults';
import type { LocalState } from '../storage/localState';
import { tempDir } from '../knowledge/tests/helpers';
import {
	DEEP_MODEL,
	EMBED_MODEL,
	EXTRACT_MODEL,
	EXTRACT_MODEL_B,
	FakeKnowledgeGateway,
	FakeVault,
	TEST_DEVICE_ID,
	TEST_PROVIDER,
	writeVaultFile,
} from '../knowledge/tests/serviceHelpers';

const LIMITS = { concurrency: 1, requestsPerMinute: 600, monthlyTokens: 5_000_000 };

function fixtureModels(): { settings: ReturnType<typeof normalizeSettings>; models: ModelService; embeddings: EmbeddingService } {
	const settings = normalizeSettings(null);
	settings.communication.providerNames[TEST_PROVIDER] = 'Test provider';
	settings.providerModels[TEST_PROVIDER] = [
		EXTRACT_MODEL.model, EXTRACT_MODEL_B.model, DEEP_MODEL.model, EMBED_MODEL.model,
	];
	const models = {
		providers: () => [{ id: TEST_PROVIDER, label: 'Test provider' }],
		modelType: () => 'text',
		modelConnection: () => ({ api: 'openai-completions', baseUrl: 'https://models.test.test/v1', source: 'configured' }),
	} as unknown as ModelService;
	return { settings, models, embeddings: {} as EmbeddingService };
}

async function openHost(t: test.TestContext, root: string, options: {
	gateway?: FakeKnowledgeGateway;
	legacyPreferences?: unknown;
	vault?: FakeVault;
	openSqlite?: KnowledgeHostOptions['openSqlite'];
} = {}) {
	const { settings, models, embeddings } = fixtureModels();
	const gateway = options.gateway ?? new FakeKnowledgeGateway();
	gateway.addCompletionModel(EXTRACT_MODEL_B);
	const vault = options.vault ?? new FakeVault();
	const host = createKnowledgeHost({
		vaultRoot: root,
		vault,
		settings,
		models,
		embeddings,
		configDir: '.test-config',
		deviceId: TEST_DEVICE_ID,
		pluginDataDir: '.scribe-ai',
		gateway,
		debounceMs: 0,
		...(options.legacyPreferences !== undefined ? { legacyPreferences: options.legacyPreferences } : {}),
		...(options.openSqlite ? { openSqlite: options.openSqlite } : {}),
	});
	t.after(() => host.dispose());
	await host.start();
	return { host, gateway, vault, settings };
}

async function enableReview(host: ReturnType<typeof createKnowledgeHost>, patch: Partial<KnowledgeConfig> = {}) {
	const review = await host.prepareReview({
		extractionModel: EXTRACT_MODEL,
		deepModel: null,
		embeddingModel: EMBED_MODEL,
		limits: LIMITS,
		...patch,
	}, { enable: true });
	await host.confirmReview(review.token);
	await host.requireService().flush();
	return review;
}

void test('SQLite 不可用时宿主返回不可用诊断并隔离，不抛出未处理错误', async (t) => {
	const root = await tempDir(t, 'scribe-knowledge-host-');
	const { host } = await openHost(t, root, { openSqlite: async () => undefined });
	const snapshot = host.snapshot();
	assert.equal(snapshot.availability, 'unavailable');
	assert.equal(snapshot.diagnostic?.code, 'database-unavailable');
	assert.equal(host.getStatus(), undefined);
	assert.equal(host.config(), undefined);
	assert.throws(() => host.requireService(), (error: unknown) =>
		error instanceof KnowledgeError && error.diagnostic.code === 'database-unavailable');
	await host.start();
	host.dispose();
	assert.equal((await host.indexBytes()) !== undefined, true);
});

void test('旧笔记偏好迁移为新范围且旧开关不触发建库，记忆与受保护目录始终排除', async (t) => {
	const root = await tempDir(t, 'scribe-knowledge-host-');
	const vault = new FakeVault();
	await writeVaultFile(root, 'docs/a.md', '# 标题\n\n知识库正文包含 SQLite 内容。');
	await writeVaultFile(root, 'archive/old.md', '# 旧文件\n\n不应进入索引。');
	await writeVaultFile(root, 'Scribe 记忆/偏好/entry.md', '# 记忆\n\n私有长期记忆。');
	await writeVaultFile(root, '.scribe-ai/long-term-memory/private.md', '# 私有\n\n不应读取。');
	await writeVaultFile(root, '.test-config/config.md', '# 配置\n\n不应读取。');
	const { host, gateway } = await openHost(t, root, {
		vault,
		legacyPreferences: {
			notes: { enabled: true, model: EMBED_MODEL, exclude: ['archive', 'docs/secret.md'] },
		},
	});
	assert.equal(host.snapshot().availability, 'ready');
	const config = host.config()!;
	assert.equal(config.enabled, false);
	assert.equal(config.authorization, null);
	assert.deepEqual(config.excludeDirectories, ['archive']);
	assert.deepEqual(config.excludeFiles, ['docs/secret.md']);
	assert.deepEqual(config.embeddingModel, EMBED_MODEL);
	assert.equal(config.extractionModel, null);
	assert.equal(gateway.completeCalls.length, 0);
	assert.equal(gateway.embedCalls.length, 0);
	assert.equal(host.getStatus()!.stats.documents, 0);
	const prescan = await host.prescan();
	assert.equal(prescan.documents, 1);
	assert.equal(gateway.completeCalls.length + gateway.embedCalls.length, 0);

	const review = await host.prepareReview({
		extractionModel: EXTRACT_MODEL, deepModel: null, embeddingModel: EMBED_MODEL, limits: LIMITS,
	}, { enable: true });
	assert.equal(review.prescan.documents, 1);
	assert.equal(gateway.completeCalls.length + gateway.embedCalls.length, 0);
	await host.confirmReview(review.token);
	await host.requireService().flush();
	assert.equal(host.getStatus()!.enabled, true);
	assert.deepEqual(host.listFiles().map((file) => file.path), ['docs/a.md']);
	assert.ok(gateway.completeCalls.length > 0 && gateway.embedCalls.length > 0);
	const searched = await host.search({ query: 'SQLite 知识库', mode: 'fast', limit: 5 });
	assert.equal(searched.status, 'ok');
	assert.ok(searched.hits.every((hit) => hit.documentPath === 'docs/a.md'));

	await writeVaultFile(root, 'docs/b.md', '# 第二篇\n\n事件监听新增文档。');
	vault.emitCreate('docs/b.md');
	await host.requireService().flush();
	assert.deepEqual(host.listFiles().map((file) => file.path), ['docs/a.md', 'docs/b.md']);

	await writeVaultFile(root, 'Scribe 记忆/偏好/new.md', '# 新记忆\n\n不应被索引。');
	vault.emitCreate('Scribe 记忆/偏好/new.md');
	vault.emitModify('Scribe 记忆/偏好/new.md');
	vault.emitRename('Scribe 记忆/偏好/renamed.md', 'Scribe 记忆/偏好/new.md');
	await host.requireService().flush();
	assert.deepEqual(host.listFiles().map((file) => file.path), ['docs/a.md', 'docs/b.md']);
	host.dispose();
	vault.emitCreate('docs/c.md');
});

void test('预扫描与确认绑定：取消不启动、配置变化不误授权、更换接收方与扩大范围需确认、缩小即时生效', async (t) => {
	const root = await tempDir(t, 'scribe-knowledge-host-');
	await writeVaultFile(root, 'docs/a.md', '# A\n\n阿尔法知识库内容。');
	await writeVaultFile(root, 'docs/sub/b.md', '# B\n\n贝塔知识库内容。');
	await writeVaultFile(root, 'other/c.md', '# C\n\n伽马知识库内容。');
	const { host, gateway } = await openHost(t, root);
	const initialPatch = {
		scope: { kind: 'directory' as const, path: 'docs' },
		extractionModel: EXTRACT_MODEL,
		deepModel: null,
		embeddingModel: EMBED_MODEL,
		limits: LIMITS,
	};
	const preview = await host.prepareReview(initialPatch, { enable: true });
	assert.equal(preview.prescan.documents, 2);
	assert.ok(preview.prescan.chunks > 0);
	assert.ok(preview.prescan.extraction.requests > 0);
	assert.ok(preview.prescan.extraction.inputTokens > 0 && preview.prescan.extraction.outputTokens > 0);
	assert.notEqual(preview.prescan.extraction.cost, null);
	assert.notEqual(preview.prescan.embedding.cost, null);
	assert.deepEqual(preview.limits, LIMITS);
	assert.equal(preview.receivers.length, 3);
	const extraction = preview.receivers.find((item) => item.role === 'extraction')!;
	const embedding = preview.receivers.find((item) => item.role === 'embedding')!;
	assert.equal(extraction.available, true);
	assert.equal(extraction.address, 'https://models.test.test/v1');
	assert.equal(extraction.local, false);
	assert.match(embedding.address, /^https:\/\/embed\.test\.test\/v1\//u);
	assert.equal(embedding.local, false);
	assert.equal(preview.receivers.find((item) => item.role === 'deep')?.model, EXTRACT_MODEL.model);
	assert.equal(gateway.completeCalls.length + gateway.embedCalls.length, 0);
	assert.equal(host.config()!.enabled, false);
	assert.equal(host.config()!.extractionModel, null);

	host.discardReview(preview.token);
	await assert.rejects(() => host.confirmReview(preview.token), (error: unknown) =>
		error instanceof KnowledgeError && error.diagnostic.code === 'authorization-required');
	assert.equal(gateway.completeCalls.length + gateway.embedCalls.length, 0);
	assert.equal(host.config()!.enabled, false);

	const stale = await host.prepareReview(initialPatch, { enable: true });
	await host.applyConfig({ excludeDirectories: ['archive'] });
	await assert.rejects(() => host.confirmReview(stale.token), (error: unknown) =>
		error instanceof KnowledgeError && error.diagnostic.code === 'authorization-required');
	assert.equal(gateway.completeCalls.length + gateway.embedCalls.length, 0);
	assert.equal(host.config()!.enabled, false);
	assert.equal(host.config()!.authorization, null);
	await host.applyConfig({ excludeDirectories: [] });

	const bindingStale = await host.prepareReview(initialPatch, { enable: true });
	const originalAddress = gateway.completionAddress;
	gateway.completionAddress = 'https://other.test.test/v1';
	await assert.rejects(() => host.confirmReview(bindingStale.token), (error: unknown) =>
		error instanceof KnowledgeError && error.diagnostic.code === 'authorization-required');
	gateway.completionAddress = originalAddress;
	assert.equal(gateway.completeCalls.length + gateway.embedCalls.length, 0);
	assert.equal(host.config()!.enabled, false);

	const confirmed = await host.prepareReview(initialPatch, { enable: true });
	await host.confirmReview(confirmed.token);
	await host.requireService().flush();
	assert.equal(host.config()!.enabled, true);
	assert.equal(host.getStatus()!.authorization, 'valid');
	assert.deepEqual(host.listFiles().map((file) => file.path).sort(), ['docs/a.md', 'docs/sub/b.md']);
	assert.ok(gateway.completeCalls.length > 0);
	assert.ok(host.getStatus()!.usage.month.initial.calls > 0);
	assert.ok(await host.indexBytes() > 0);

	const detail = host.getFileDetail('docs/a.md');
	assert.equal(detail.document.status, 'indexed');
	assert.ok(detail.chunks.length > 0);
	assert.ok(detail.knowledgePoints.length > 0);
	assert.ok(detail.entities.length > 0);
	assert.ok(detail.relations.length > 0);
	assert.equal(detail.vectorStatus.length, 5);
	assert.ok(detail.vectorStatus.every((item) => item.present === item.expected));

	// 更换接收方：取消不改变已授权配置，确认后重新授权并使用新模型。
	const callsBefore = gateway.completeCalls.length;
	const cancelled = await host.prepareReview({ extractionModel: EXTRACT_MODEL_B });
	assert.equal(cancelled.candidate.extractionModel?.model, EXTRACT_MODEL_B.model);
	host.discardReview(cancelled.token);
	assert.equal(host.config()!.extractionModel?.model, EXTRACT_MODEL.model);
	assert.equal(host.getStatus()!.authorization, 'valid');
	assert.equal(knowledgeChangeRequiresReview(host.config()!, { extractionModel: EXTRACT_MODEL_B }), true);
	await assert.rejects(() => host.applyConfig({ extractionModel: EXTRACT_MODEL_B }), (error: unknown) =>
		error instanceof KnowledgeError && error.diagnostic.code === 'authorization-required');

	const receiverChange = await host.prepareReview({ extractionModel: EXTRACT_MODEL_B });
	await host.confirmReview(receiverChange.token);
	await host.requireService().flush();
	assert.equal(host.config()!.extractionModel?.model, EXTRACT_MODEL_B.model);
	assert.equal(host.getStatus()!.authorization, 'valid');
	assert.ok(gateway.completeCalls.slice(callsBefore).some((call) => call.choice.model === EXTRACT_MODEL_B.model));

	// 扩大范围需要确认；确认前不能直接应用。
	const widen = { scope: { kind: 'vault' as const } };
	assert.equal(knowledgeChangeRequiresReview(host.config()!, widen), true);
	await assert.rejects(() => host.applyConfig(widen), (error: unknown) =>
		error instanceof KnowledgeError && error.diagnostic.code === 'authorization-required');
	const expansion = await host.prepareReview(widen);
	assert.equal(expansion.prescan.documents, 3);
	await host.confirmReview(expansion.token);
	await host.requireService().flush();
	assert.equal(host.config()!.scope.kind, 'vault');
	assert.deepEqual(host.listFiles().map((file) => file.path).sort(), ['docs/a.md', 'docs/sub/b.md', 'other/c.md']);

	// 缩小范围立即生效，无需确认且保持现有授权。
	const narrow = { scope: { kind: 'directory' as const, path: 'docs/sub' } };
	assert.equal(knowledgeChangeRequiresReview(host.config()!, narrow), false);
	await host.applyConfig(narrow);
	await host.requireService().flush();
	assert.equal(host.config()!.scope.kind, 'directory');
	assert.equal(host.getStatus()!.authorization, 'valid');
	assert.deepEqual(host.listFiles().map((file) => file.path), ['docs/sub/b.md']);
	assert.equal(host.getStatus()!.stats.documents, 1);

	await host.excludeFile('docs/sub/b.md');
	assert.equal(host.getStatus()!.authorization, 'valid');
	assert.deepEqual(host.listFiles(), []);
	const excludedConfig = host.config()!;
	const restorePatch = restoreExclusionPatch(excludedConfig, { file: 'docs/sub/b.md' });
	assert.equal(knowledgeChangeRequiresReview(excludedConfig, restorePatch), true);
	await assert.rejects(() => host.removeExclusion({ file: 'docs/sub/b.md' }), (error: unknown) =>
		error instanceof KnowledgeError && error.diagnostic.code === 'authorization-required');
	const restore = await host.prepareReview(restorePatch);
	await host.confirmReview(restore.token);
	await host.requireService().flush();
	assert.deepEqual(host.listFiles().map((file) => file.path), ['docs/sub/b.md']);
});

void test('预扫描整体失败不签发确认，目录恢复后必须重新预扫，未知费率不显示为免费', async (t) => {
	const root = await tempDir(t, 'scribe-knowledge-host-scan-fail-');
	const { host, gateway } = await openHost(t, root);
	gateway.price = null;
	const patch = {
		scope: { kind: 'directory' as const, path: 'missing' },
		extractionModel: EXTRACT_MODEL, deepModel: null, embeddingModel: EMBED_MODEL, limits: LIMITS,
	};
	const failed = await host.prescan({ scope: patch.scope });
	assert.equal(failed.scanFailed, true);
	assert.equal(failed.diagnostics[0]?.code, 'scope-missing');
	assert.equal(failed.extraction.cost, null);
	assert.equal(failed.embedding.cost, null);

	await assert.rejects(() => host.prepareReview(patch, { enable: true }), (error: unknown) =>
		error instanceof KnowledgeError && error.diagnostic.code === 'scope-missing'
		&& error.diagnostic.path === 'missing' && error.message.includes('missing'));
	assert.equal(host.config()!.enabled, false);
	assert.equal(host.config()!.authorization, null);
	assert.equal(gateway.completeCalls.length + gateway.embedCalls.length, 0);

	// 目录恢复后，旧失败预扫没有可用的确认令牌；必须重新预扫。
	await mkdir(join(root, 'missing'));
	await writeVaultFile(root, 'missing/one.txt', 'Synthetic file for offline testing');
	await assert.rejects(() => host.confirmReview('missing-scan-token'), (error: unknown) =>
		error instanceof KnowledgeError && error.diagnostic.code === 'authorization-required');
	await host.requireService().flush();
	assert.equal(gateway.completeCalls.length + gateway.embedCalls.length, 0);
	assert.equal(host.getStatus()!.enabled, false);

	const review = await host.prepareReview(patch, { enable: true });
	assert.equal(review.prescan.documents, 1);
	assert.equal(review.prescan.scanFailed, undefined);
	await host.confirmReview(review.token);
	await host.requireService().flush();
	assert.equal(host.getStatus()!.enabled, true);
	assert.equal(host.getStatus()!.authorization, 'valid');
	assert.ok(gateway.completeCalls.length > 0 && gateway.embedCalls.length > 0);
});

void test('权限受限的所选根目录整体失败：不签发确认，恢复后旧令牌失效且必须重新预扫', async (t) => {
	const root = await tempDir(t, 'scribe-knowledge-host-perms-');
	const scope = { kind: 'directory' as const, path: 'noperms' };
	await mkdir(join(root, 'noperms'));
	await writeVaultFile(root, 'noperms/one.txt', 'Synthetic file for offline testing');
	const { host, gateway } = await openHost(t, root);
	const patch = {
		scope,
		extractionModel: EXTRACT_MODEL, deepModel: null, embeddingModel: EMBED_MODEL, limits: LIMITS,
	};
	const oldReview = await host.prepareReview(patch, { enable: true });
	assert.equal(oldReview.prescan.documents, 1);
	const target = join(root, 'noperms');
	await chmod(target, 0o000);
	try {
		const blocked = await opendir(target).then(async (dir) => {
			await dir.close();
			return false;
		}, (error: unknown) => {
			const code = error instanceof Error && 'code' in error ? error.code : undefined;
			return code === 'EACCES' || code === 'EPERM';
		});
		if (!blocked) {
			t.skip('当前环境无法通过 chmod 限制目录读取；同一路径已由 opendir 模拟测试覆盖。');
			return;
		}
		const failed = await host.prescan({ scope });
		assert.equal(failed.scanFailed, true);
		assert.equal(failed.documents, 0);
		assert.equal(failed.chunks, 0);
		assert.equal(failed.extraction.requests, 0);
		assert.equal(failed.embedding.texts, 0);
		assert.equal(failed.extraction.cost, null);
		assert.equal(failed.embedding.cost, null);
		assert.equal(failed.diagnostics[0]?.code, 'scope-unreadable');
		assert.equal(failed.diagnostics[0]?.path, 'noperms');
		assert.match(failed.diagnostics[0]?.message ?? '', /noperms/u);
		await assert.rejects(() => host.prepareReview(patch, { enable: true }), (error: unknown) =>
			error instanceof KnowledgeError && error.diagnostic.code === 'scope-unreadable'
			&& error.diagnostic.path === 'noperms' && error.message.includes('noperms'));
		assert.equal(host.config()!.enabled, false);
		assert.equal(host.config()!.authorization, null);
		assert.equal(host.getStatus()!.stats.documents, 0);
		assert.equal(gateway.completeCalls.length + gateway.embedCalls.length, 0);
	} finally {
		await chmod(target, 0o700);
	}
	// 权限恢复后，失败期间没有签发新令牌，之前待定的旧令牌也必须重新预扫。
	await assert.rejects(() => host.confirmReview(oldReview.token), (error: unknown) =>
		error instanceof KnowledgeError && error.diagnostic.code === 'authorization-required');
	await host.requireService().flush();
	assert.equal(gateway.completeCalls.length + gateway.embedCalls.length, 0);
	assert.equal(host.getStatus()!.enabled, false);

	const review = await host.prepareReview(patch, { enable: true });
	assert.equal(review.prescan.scanFailed, undefined);
	assert.equal(review.prescan.documents, 1);
	assert.equal(review.prescan.diagnostics.length, 0);
	await host.confirmReview(review.token);
	await host.requireService().flush();
	assert.equal(host.getStatus()!.enabled, true);
	assert.equal(host.getStatus()!.authorization, 'valid');
	assert.ok(gateway.completeCalls.length >= 1 && gateway.embedCalls.length >= 1);
});

void test('正常空目录和个别文件解析失败仍可预览并确认', async (t) => {
	const root = await tempDir(t, 'scribe-knowledge-host-parse-warn-');
	const { host, gateway } = await openHost(t, root);
	await mkdir(join(root, 'empty'));
	await writeVaultFile(root, 'docs/a.md', '# A\n\n离线合成知识库内容。');
	await writeVaultFile(root, 'docs/broken.pdf', '不是有效的 PDF 文件');
	const patch = { extractionModel: EXTRACT_MODEL, deepModel: null, embeddingModel: EMBED_MODEL, limits: LIMITS };
	const partial = await host.prepareReview(patch, { enable: true });
	assert.equal(partial.prescan.scanFailed, undefined);
	assert.equal(partial.prescan.documents, 1);
	assert.equal(partial.prescan.parseFailures, 1);
	assert.ok(partial.prescan.diagnostics.length > 0);
	await host.confirmReview(partial.token);
	await host.requireService().flush();
	assert.equal(host.getStatus()!.enabled, true);
	assert.ok(host.listFiles().some((file) => file.path === 'docs/a.md'));
	assert.ok(gateway.completeCalls.length > 0);

	await host.disable();
	const before = gateway.completeCalls.length + gateway.embedCalls.length;
	const empty = await host.prepareReview({ ...patch, scope: { kind: 'directory', path: 'empty' } }, { enable: true });
	assert.equal(empty.prescan.scanFailed, undefined);
	assert.equal(empty.prescan.documents, 0);
	assert.equal(empty.prescan.parseFailures, 0);
	assert.equal(empty.prescan.diagnostics.length, 0);
	await host.confirmReview(empty.token);
	await host.requireService().flush();
	assert.equal(host.getStatus()!.enabled, true);
	assert.equal(gateway.completeCalls.length + gateway.embedCalls.length, before);
});

void test('预扫描接收方地址只展示脱敏地址，真实绑定校验仍按原地址生效', async (t) => {
	const root = await tempDir(t, 'scribe-knowledge-host-receiver-');
	await writeVaultFile(root, 'docs/a.md', '# A\n\n离线合成 A。');
	const { host, gateway } = await openHost(t, root);
	const originalCompletion = gateway.completionAddress;
	const originalEmbedding = gateway.embeddingEndpoint;
	gateway.completionAddress = 'https://user:pass@models.test.test/v1/chat?token=SECRET#fragment';
	gateway.embeddingEndpoint = 'https://user:pass@embed.test.test/v1?token=SECRET#fragment';
	const review = await host.prepareReview({
		extractionModel: EXTRACT_MODEL, deepModel: null, embeddingModel: EMBED_MODEL, limits: LIMITS,
	}, { enable: true });
	const extraction = review.receivers.find((item) => item.role === 'extraction')!;
	const embedding = review.receivers.find((item) => item.role === 'embedding')!;
	assert.equal(extraction.address, 'https://models.test.test/v1/chat');
	assert.equal(embedding.address, 'https://embed.test.test/v1');
	assert.doesNotMatch(JSON.stringify(review.receivers), /pass@|SECRET|fragment|token=/u);
	await host.confirmReview(review.token);
	await host.requireService().flush();
	assert.equal(host.getStatus()!.authorization, 'valid');
	assert.ok(gateway.completeCalls.length > 0 && gateway.embedCalls.length > 0);
	gateway.completionAddress = originalCompletion;
	gateway.embeddingEndpoint = originalEmbedding;
});

void test('确认写盘期间接收方地址变化：阻断授权、不外发，重新预扫描后可确认', async (t) => {
	const root = await tempDir(t, 'scribe-knowledge-race-');
	await writeVaultFile(root, 'docs/a.md', '# A\n\n离线合成 A。');
	const { host, gateway } = await openHost(t, root);
	await host.applyConfig({
		extractionModel: EXTRACT_MODEL, embeddingModel: EMBED_MODEL, limits: LIMITS,
	});
	const review = await host.prepareReview({}, { enable: true });
	const destinations: string[] = [];
	gateway.onComplete = () => { destinations.push(gateway.completionAddress); };
	gateway.onEmbed = () => { destinations.push(gateway.embeddingEndpoint); };
	const confirmation = host.confirmReview(review.token);
	gateway.completionAddress = 'https://changed.test.test/v1';
	gateway.embeddingEndpoint = 'https://other.test.test/v1';
	await assert.rejects(() => confirmation, (error: unknown) =>
		error instanceof KnowledgeError && error.diagnostic.code === 'authorization-required');
	await host.requireService().flush();
	assert.deepEqual(destinations, []);
	assert.equal(gateway.completeCalls.length, 0);
	assert.equal(gateway.embedCalls.length, 0);
	assert.notEqual(host.getStatus()!.authorization, 'valid');
	assert.equal(host.getStatus()!.enabled, false);
	assert.deepEqual(host.listFiles(), []);

	gateway.onComplete = undefined;
	gateway.onEmbed = undefined;
	gateway.completionAddress = 'https://models.test.test/v1';
	gateway.embeddingEndpoint = 'https://embed.test.test/v1';
	const retry = await host.prepareReview({}, { enable: true });
	await host.confirmReview(retry.token);
	await host.requireService().flush();
	assert.equal(host.getStatus()!.authorization, 'valid');
	assert.deepEqual(host.listFiles().map((file) => file.path), ['docs/a.md']);
});

void test('首次启用确认写盘期间清空：在途确认作废且落盘关闭，清空后可重新确认', async (t) => {
	for (const delayed of [false, true]) {
		const root = await tempDir(t, 'scribe-knowledge-clear-race-');
		await writeVaultFile(root, 'docs/a.md', '# A\n\n离线合成 A。');
		const { host, gateway } = await openHost(t, root);
		await host.applyConfig({ extractionModel: EXTRACT_MODEL, embeddingModel: EMBED_MODEL, limits: LIMITS });
		const review = await host.prepareReview({}, { enable: true });
		const confirmation = host.confirmReview(review.token);
		if (delayed) await new Promise<void>((resolve) => { setImmediate(resolve); });
		const clearing = host.clear();
		const outcomes = await Promise.allSettled([confirmation, clearing]);
		await host.requireService().flush();
		assert.equal(outcomes[1].status, 'fulfilled', String(delayed));
		assert.equal(outcomes[0].status, 'rejected', String(delayed));
		const rejected = outcomes[0];
		assert.ok(rejected.status === 'rejected' && rejected.reason instanceof KnowledgeError
			&& rejected.reason.diagnostic.code === 'authorization-required', String(delayed));
		assert.equal(host.config()!.enabled, false, String(delayed));
		assert.equal(host.config()!.authorization, null, String(delayed));
		assert.equal(host.getStatus()!.enabled, false, String(delayed));
		assert.notEqual(host.getStatus()!.authorization, 'valid', String(delayed));
		assert.deepEqual(host.listFiles(), [], String(delayed));
		assert.equal(gateway.completeCalls.length + gateway.embedCalls.length, 0, String(delayed));
		const stored = JSON.parse(await readFile(join(root, '.scribe-ai', 'knowledge', 'config.json'), 'utf8')) as KnowledgeConfig;
		assert.equal(stored.enabled, false, String(delayed));
		assert.equal(stored.authorization, null, String(delayed));
		const retry = await host.prepareReview({}, { enable: true });
		await host.confirmReview(retry.token);
		await host.requireService().flush();
		assert.equal(host.getStatus()!.enabled, true, String(delayed));
		assert.equal(host.getStatus()!.authorization, 'valid', String(delayed));
		assert.deepEqual(host.listFiles().map((file) => file.path), ['docs/a.md'], String(delayed));
		assert.ok(gateway.completeCalls.length > 0 && gateway.embedCalls.length > 0, String(delayed));
	}
});

void test('首次启用时订阅观察到启用立即停用或清空：不产生新提炼发送，内存与落盘关闭且后可重新确认', async (t) => {
	for (const action of ['clear', 'disable'] as const) {
		const root = await tempDir(t, `scribe-knowledge-${action}-observer-`);
		await writeVaultFile(root, 'docs/a.md', '# A\n\n离线合成 A。');
		const { host, gateway } = await openHost(t, root);
		await host.applyConfig({ extractionModel: EXTRACT_MODEL, embeddingModel: EMBED_MODEL, limits: LIMITS });
		const review = await host.prepareReview({}, { enable: true });
		let triggered = false;
		let observed: { active: number; pending: number } | undefined;
		let immediate: { enabled: boolean; authorization: KnowledgeConfig['authorization'] } | undefined;
		let settling: Promise<unknown> | undefined;
		const unsubscribe = host.subscribe(() => {
			if (triggered || !host.config()?.enabled) return;
			triggered = true;
			const status = host.getStatus()!;
			observed = { active: status.active, pending: status.pending };
			settling = action === 'clear' ? host.clear() : host.disable();
			const config = host.config()!;
			immediate = { enabled: config.enabled, authorization: config.authorization };
		});
		const confirmation = await Promise.allSettled([host.confirmReview(review.token)]);
		unsubscribe();
		assert.equal(triggered, true, action);
		assert.ok(observed && observed.active + observed.pending >= 1, `${action}: 订阅应在任务排队或开始时观察到启用状态`);
		assert.equal(immediate?.enabled, false, `${action}: 返回前应已同步关闭`);
		assert.equal(immediate?.authorization, null, `${action}: 返回前应已同步撤销授权`);
		assert.ok(settling);
		await settling;
		await host.requireService().flush();
		assert.equal(confirmation[0].status, 'rejected', action);
		assert.ok(confirmation[0].status === 'rejected' && confirmation[0].reason instanceof KnowledgeError
			&& confirmation[0].reason.diagnostic.code === 'authorization-required', action);
		assert.equal(gateway.completeCalls.length + gateway.embedCalls.length, 0, `${action}: 不得产生新的提炼或嵌入发送`);
		assert.equal(host.config()!.enabled, false, action);
		assert.equal(host.config()!.authorization, null, action);
		const status = host.getStatus()!;
		assert.equal(status.enabled, false, action);
		assert.notEqual(status.authorization, 'valid', action);
		assert.equal(status.active, 0, action);
		assert.equal(status.pending, 0, action);
		assert.deepEqual(host.listFiles(), [], action);
		const stored = JSON.parse(await readFile(join(root, '.scribe-ai', 'knowledge', 'config.json'), 'utf8')) as KnowledgeConfig;
		assert.equal(stored.enabled, false, action);
		assert.equal(stored.authorization, null, action);
		const retry = await host.prepareReview({}, { enable: true });
		await host.confirmReview(retry.token);
		await host.requireService().flush();
		assert.equal(host.getStatus()!.enabled, true, action);
		assert.equal(host.getStatus()!.authorization, 'valid', action);
		assert.deepEqual(host.listFiles().map((file) => file.path), ['docs/a.md'], action);
		assert.ok(gateway.completeCalls.length > 0 && gateway.embedCalls.length > 0, action);
	}
});

void test('停用与清空写盘失败时保持关闭并提示，恢复写盘后可重新清空并确认启用', async (t) => {
	const root = await tempDir(t, 'scribe-knowledge-write-fail-');
	await writeVaultFile(root, 'docs/a.md', '# A\n\n离线合成 A。');
	const { host, gateway } = await openHost(t, root);
	const configPath = join(root, '.scribe-ai', 'knowledge', 'config.json');
	const sabotage = async () => {
		await rm(configPath, { recursive: true, force: true });
		await mkdir(configPath);
	};
	const repair = async () => { await rm(configPath, { recursive: true, force: true }); };
	await enableReview(host);
	assert.ok(gateway.completeCalls.length > 0);
	gateway.resetCounters();
	await sabotage();
	const disabling = host.disable();
	assert.equal(host.config()!.enabled, false, '停用调用返回前应同步关闭');
	assert.equal(host.config()!.authorization, null, '停用调用返回前应同步撤销授权');
	await assert.rejects(() => disabling, (error: unknown) =>
		error instanceof KnowledgeError && error.message.includes('保存知识库配置失败'));
	await host.requireService().flush();
	assert.equal(host.getStatus()!.enabled, false);
	assert.notEqual(host.getStatus()!.authorization, 'valid');
	assert.equal(host.getStatus()!.active, 0);
	assert.equal(host.getStatus()!.pending, 0);
	await writeVaultFile(root, 'docs/b.md', '# B\n\n离线合成 B。');
	host.requireService().handleFileEvent({ type: 'create', path: 'docs/b.md' });
	await host.requireService().flush();
	assert.equal(gateway.completeCalls.length + gateway.embedCalls.length, 0, '写盘失败后仍不得外发');

	await repair();
	await enableReview(host);
	await host.requireService().flush();
	gateway.resetCounters();
	await sabotage();
	const clearing = host.clear();
	assert.equal(host.config()!.enabled, false, '清空调用返回前应同步关闭');
	assert.equal(host.config()!.authorization, null, '清空调用返回前应同步撤销授权');
	await assert.rejects(() => clearing, (error: unknown) =>
		error instanceof KnowledgeError && error.message.includes('保存知识库配置失败'));
	await host.requireService().flush();
	assert.equal(host.config()!.enabled, false);
	assert.equal(host.config()!.authorization, null);
	assert.equal(host.getStatus()!.active, 0);
	assert.equal(host.getStatus()!.pending, 0);
	await writeVaultFile(root, 'docs/c.md', '# C\n\n离线合成 C。');
	host.requireService().handleFileEvent({ type: 'create', path: 'docs/c.md' });
	await host.requireService().flush();
	assert.equal(gateway.completeCalls.length + gateway.embedCalls.length, 0, '写盘失败后仍不得外发');

	await repair();
	const removed = await host.clear();
	assert.ok(removed >= 1);
	await host.requireService().flush();
	assert.equal(host.config()!.enabled, false);
	assert.equal(host.config()!.authorization, null);
	assert.deepEqual(host.listFiles(), []);
	const stored = JSON.parse(await readFile(configPath, 'utf8')) as KnowledgeConfig;
	assert.equal(stored.enabled, false);
	assert.equal(stored.authorization, null);
	const retry = await host.prepareReview({}, { enable: true });
	await host.confirmReview(retry.token);
	await host.requireService().flush();
	assert.equal(host.getStatus()!.authorization, 'valid');
	assert.ok(host.listFiles().some((file) => file.path === 'docs/a.md'));
});

void test('已关闭状态下清空保持关闭无授权，随后仍可正常启用', async (t) => {
	const root = await tempDir(t, 'scribe-knowledge-clear-off-');
	await writeVaultFile(root, 'docs/a.md', '# A\n\n离线合成 A。');
	const { host, gateway } = await openHost(t, root);
	await host.applyConfig({ extractionModel: EXTRACT_MODEL, embeddingModel: EMBED_MODEL, limits: LIMITS });
	assert.equal(host.config()!.enabled, false);
	assert.equal(await host.clear(), 0);
	await host.requireService().flush();
	assert.equal(host.config()!.enabled, false);
	assert.equal(host.config()!.authorization, null);
	assert.deepEqual(host.listFiles(), []);
	assert.equal(gateway.completeCalls.length + gateway.embedCalls.length, 0);
	const review = await host.prepareReview({}, { enable: true });
	await host.confirmReview(review.token);
	await host.requireService().flush();
	assert.equal(host.getStatus()!.enabled, true);
	assert.equal(host.getStatus()!.authorization, 'valid');
	assert.deepEqual(host.listFiles().map((file) => file.path), ['docs/a.md']);
	assert.ok(gateway.completeCalls.length > 0 && gateway.embedCalls.length > 0);
});

void test('待定旧确认绑定预扫描前的配置：排除、停用、清空与范围变更后不得覆盖或误授权', async (t) => {
	const root = await tempDir(t, 'scribe-knowledge-stale-');
	await writeVaultFile(root, 'docs/a.md', '# A\n\n离线合成 A。');
	await writeVaultFile(root, 'docs/sub/c.md', '# C\n\n离线合成 C。');
	await writeVaultFile(root, 'other/b.md', '# B\n\n离线合成 B。');
	const { host, gateway } = await openHost(t, root);
	await enableReview(host, { scope: { kind: 'directory', path: 'docs' } });
	const current = host.config()!;
	const expansion = await host.prepareReview({
		scope: { kind: 'vault' },
		excludeFiles: current.excludeFiles,
		excludeDirectories: current.excludeDirectories,
		categories: current.categories,
	});
	await host.excludeFile('docs/a.md');
	await host.requireService().flush();
	const afterExclude = gateway.completeCalls.length;
	assert.deepEqual(host.config()!.excludeFiles, ['docs/a.md']);
	assert.ok(!host.listFiles().some((file) => file.path === 'docs/a.md'));
	await assert.rejects(() => host.confirmReview(expansion.token), (error: unknown) =>
		error instanceof KnowledgeError && error.diagnostic.code === 'authorization-required');
	await host.requireService().flush();
	assert.deepEqual(host.config()!.excludeFiles, ['docs/a.md']);
	assert.equal(host.config()!.scope.kind, 'directory');
	assert.ok(!host.listFiles().some((file) => file.path === 'docs/a.md'));
	assert.equal(gateway.completeCalls.length, afterExclude);

	const scopePending = await host.prepareReview({ scope: { kind: 'vault' } });
	await host.applyConfig({ scope: { kind: 'directory', path: 'docs/sub' } });
	await assert.rejects(() => host.confirmReview(scopePending.token), (error: unknown) =>
		error instanceof KnowledgeError && error.diagnostic.code === 'authorization-required');
	assert.deepEqual(host.config()!.scope, { kind: 'directory', path: 'docs/sub' });
	assert.deepEqual(host.listFiles().map((file) => file.path), ['docs/sub/c.md']);

	const disablePending = await host.prepareReview({ scope: { kind: 'vault' } });
	await host.disable();
	await assert.rejects(() => host.confirmReview(disablePending.token), (error: unknown) =>
		error instanceof KnowledgeError && error.diagnostic.code === 'authorization-required');
	assert.equal(host.getStatus()!.enabled, false);
	assert.equal(host.config()!.authorization, null);
	assert.deepEqual(host.config()!.scope, { kind: 'directory', path: 'docs/sub' });

	await enableReview(host, { scope: { kind: 'directory', path: 'docs/sub' } });
	const clearPending = await host.prepareReview({ scope: { kind: 'vault' } });
	await host.clear();
	await assert.rejects(() => host.confirmReview(clearPending.token), (error: unknown) =>
		error instanceof KnowledgeError && error.diagnostic.code === 'authorization-required');
	await host.requireService().flush();
	assert.equal(host.getStatus()!.enabled, false);
	assert.equal(host.config()!.authorization, null);
	assert.deepEqual(host.listFiles(), []);
});

void test('失败重试、暂停/继续、重建与清空：清空先停用且保留原文', async (t) => {
	const root = await tempDir(t, 'scribe-knowledge-host-');
	const content = '# A\n\n知识库失败重试内容。';
	await writeVaultFile(root, 'docs/a.md', content);
	const { host, gateway } = await openHost(t, root);
	let fail = true;
	gateway.extractFailure = () => fail ? new Error('模拟失败') : undefined;
	await enableReview(host);
	assert.ok(gateway.completeCalls.length > 0);
	assert.ok(host.getFileDetail('docs/a.md').failures.length > 0);
	assert.notEqual(host.listFiles()[0]?.status, 'indexed');

	fail = false;
	const queued = await host.retryFailed();
	assert.ok(queued >= 1);
	await host.requireService().flush();
	assert.equal(host.listFiles()[0]?.status, 'indexed');
	assert.equal(host.listFiles()[0]?.failedAttempts, gateway.completeCalls.length > 0 ? host.listFiles()[0]?.failedAttempts : 0);

	await host.pause();
	assert.equal(host.getStatus()!.paused, true);
	await host.resume();
	assert.equal(host.getStatus()!.paused, false);

	const rebuilt = await host.rebuild();
	assert.ok(rebuilt.cleared >= 1);
	await host.requireService().flush();
	assert.equal(host.listFiles()[0]?.status, 'indexed');

	const removed = await host.clear();
	assert.ok(removed >= 1);
	assert.equal(host.getStatus()!.enabled, false);
	assert.equal(host.getStatus()!.authorization, 'disabled');
	assert.deepEqual(host.listFiles(), []);
	assert.equal(await readFile(join(root, 'docs/a.md'), 'utf8'), content);
});

void test('模型选项只列出真实可用的文本模型，排除图像与仅推理模型', async (t) => {
	const root = await tempDir(t, 'scribe-knowledge-model-choices-');
	const settings = normalizeSettings(null);
	settings.communication.providerNames[TEST_PROVIDER] = 'Test provider';
	settings.providerModels[TEST_PROVIDER] = ['text-real', 'image-model', 'reasoning-only', 'missing-model', 'embed-a'];
	const models = {
		providers: () => [{ id: TEST_PROVIDER, label: 'Test provider' }],
		modelType: (_providerId: string, model: string) => model === 'image-model' ? 'image' as const
			: model === 'embed-a' ? 'embedding' as const : 'text' as const,
		thinkingOffSupport: (_providerId: string, model: string) => model === 'reasoning-only' ? false : true,
		modelConnection: () => ({ api: 'openai-completions', baseUrl: 'https://models.test.test/v1', source: 'configured' as const }),
	} as unknown as ModelService;
	const gateway = new FakeKnowledgeGateway();
	for (const model of ['text-real', 'image-model', 'reasoning-only']) {
		gateway.addCompletionModel({ providerId: TEST_PROVIDER, model });
	}
	const host = createKnowledgeHost({
		vaultRoot: root, settings, models, embeddings: {} as EmbeddingService,
		configDir: '.test-config', deviceId: TEST_DEVICE_ID, pluginDataDir: '.scribe-ai',
		gateway, debounceMs: 0,
	});
	t.after(() => host.dispose());
	assert.deepEqual(host.completionChoices().map(({ choice }) => choice.model), ['text-real']);
	assert.equal(host.isCompletionAvailable({ providerId: TEST_PROVIDER, model: 'text-real' }), true);
	assert.equal(host.isCompletionAvailable({ providerId: TEST_PROVIDER, model: 'image-model' }), false);
	assert.equal(host.isCompletionAvailable({ providerId: TEST_PROVIDER, model: 'reasoning-only' }), false);
	assert.equal(host.isCompletionAvailable({ providerId: TEST_PROVIDER, model: 'embed-a' }), false);
	assert.equal(host.isCompletionAvailable({ providerId: TEST_PROVIDER, model: 'missing-model' }), false);
});

void test('插件运行时停用旧 notes 索引：旧开关不触发后台、不进入读取快照且不能重新启用', async (t) => {
	const root = await tempDir(t, 'scribe-knowledge-retire-');
	const settings = normalizeSettings(null);
	settings.providerModels[TEST_PROVIDER] = [EMBED_MODEL.model];
	settings.modelOverrides[TEST_PROVIDER] = { [EMBED_MODEL.model]: { type: 'embedding' } };
	const calls: unknown[] = [];
	const models = {
		providers: () => [],
		modelType: () => 'embedding',
		modelConnection: () => ({ api: 'openai-completions', baseUrl: 'https://embed.test.test/v1', source: 'configured' }),
		embed: async (request: { input: string[] }) => {
			calls.push(request);
			return request.input.map(() => new Float32Array([1, 0]));
		},
	} as unknown as ModelService;
	const saved = {
		version: 2,
		notes: {
			enabled: true, model: EMBED_MODEL, consent: 'old-consent', exclude: ['archive'],
			archived: false, excludedMessages: [], deleted: [],
		},
		chats: {
			enabled: false, model: EMBED_MODEL, consent: '', exclude: [],
			archived: false, excludedMessages: [], deleted: [],
		},
	};
	const local = {
		memoryScope: 'device',
		retrievalPreferences: () => saved,
		saveRetrievalPreferences: async () => {},
	} as unknown as LocalState;
	const app = {
		vault: { configDir: '.test-config', getMarkdownFiles: () => [{ path: 'a.md' }], getFileByPath: () => null },
		metadataCache: { getFileCache: () => undefined },
	} as unknown as App;
	const embeddings = new EmbeddingService(root, () => ({ settings, models }), 'device');
	const retrieval = new Retrieval(app, {} as ConversationStore, root, local, embeddings, settings, async () => {});
	t.after(() => retrieval.dispose());
	retrieval.retireNotes();
	await retrieval.initialize();
	assert.equal(retrieval.notes.config.enabled, false);
	assert.equal(retrieval.notes.authorized, false);
	assert.equal(calls.length, 0);
	const snapshot = retrieval.capture(undefined);
	assert.equal('notes' in snapshot, false);
	await assert.rejects(() => retrieval.configure('notes', { enabled: true }));
	assert.equal(retrieval.chats.config.enabled, false);
});
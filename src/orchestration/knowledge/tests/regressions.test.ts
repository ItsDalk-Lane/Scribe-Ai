import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { EmbeddingPause } from '../../../communication/embeddingLimits';
import type { EmbeddingInput } from '../../../communication/embeddings';
import type { ModelService, ScribeSettings } from '../../../types';
import {
	DEEP_MODEL,
	EMBED_MODEL,
	EXTRACT_MODEL,
	FakeKnowledgeGateway,
	TEST_DEVICE_ID,
	configureService,
	enableAndFlush,
	manualClock,
	moveVaultPath,
	reauthorizeAndFlush,
	removeVaultPath,
	setupTestService,
	writeVaultFile,
	type TestServiceContext,
} from './serviceHelpers';
import { tempDir } from './helpers';
import {
	KnowledgeError,
	ProductionKnowledgeGateway,
	createProductionKnowledgeGateway,
	knowledgeConfigPath,
	openKnowledgeService,
	type KnowledgeGateway,
	type KnowledgeSearchResult,
	type KnowledgeService,
} from '../index';
import { EmbeddingService } from '../../semantic/backend';
import { normalizeSettings } from '../../settings/defaults';

function fastLimits(overrides: Partial<{ concurrency: number; requestsPerMinute: number; monthlyTokens: number }> = {}) {
	return { concurrency: 1, requestsPerMinute: 600, monthlyTokens: 5_000_000, ...overrides };
}

function deferred<T = void>() {
	let resolve!: (value: T) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
	return { promise, resolve, reject };
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
	const start = Date.now();
	while (!predicate()) {
		if (Date.now() - start > timeoutMs) assert.fail('等待条件超时');
		await delay(5);
	}
}

/** 可控时钟：下一次限速等待期间执行钩子，用于模拟等待中被删除或暂停。 */
function rateLimitClock() {
	let current = 1_800_000_000_000;
	const waits: number[] = [];
	let pendingHook: (() => Promise<void> | void) | undefined;
	return {
		now: () => current,
		sleep: async (ms: number, signal?: AbortSignal) => {
			signal?.throwIfAborted();
			waits.push(ms);
			if (pendingHook) {
				const hook = pendingHook;
				pendingHook = undefined;
				await hook();
			}
			signal?.throwIfAborted();
			current += ms;
		},
		waits,
		hookNextWait: (fn: () => Promise<void> | void) => { pendingHook = fn; },
	};
}

async function searchText(service: KnowledgeService, query: string, extra: Partial<Parameters<KnowledgeService['search']>[0]> = {}): Promise<KnowledgeSearchResult> {
	return service.search({ query, mode: 'fast', ...extra });
}

void test('A: 旧/新偏好排除项按目录段前缀解析，project.v2 完整排除且支持旧版顶层 exclude', async (t) => {
	const legacyV2 = await setupTestService(t, {
		legacyPreferences: {
			version: 2,
			notes: {
				model: { providerId: 'test-provider', model: 'embed-a' },
				exclude: ['project.v2', 'notes/secret.md'],
			},
		},
	});
	const initial = legacyV2.service.getConfig();
	assert.deepEqual(initial.excludeDirectories, ['project.v2']);
	assert.deepEqual(initial.excludeFiles, ['notes/secret.md']);
	await writeVaultFile(legacyV2.root, 'project.v2/a.md', 'project v2 根文档 秘密计划。');
	await writeVaultFile(legacyV2.root, 'project.v2/sub/b.md', 'project v2 子文档 秘密计划。');
	await writeVaultFile(legacyV2.root, 'notes/secret.md', '秘密笔记 秘密计划。');
	await writeVaultFile(legacyV2.root, 'notes/ok.md', '正常文档 苹果。');
	await configureService(legacyV2.service, { limits: fastLimits() });
	await enableAndFlush(legacyV2.service);
	assert.deepEqual(legacyV2.service.listFiles().map((file) => file.path), ['notes/ok.md']);
	assert.equal((await searchText(legacyV2.service, '秘密计划')).hits.length, 0);

	const oldTop = await setupTestService(t, {
		legacyPreferences: {
			providerId: 'test-provider',
			providerModel: 'embed-a',
			model: 'local-legacy',
			exclude: ['project.v2', 'archive/old.md'],
		},
	});
	assert.deepEqual(oldTop.service.getConfig().excludeDirectories, ['project.v2']);
	assert.deepEqual(oldTop.service.getConfig().excludeFiles, ['archive/old.md']);
	assert.deepEqual(oldTop.service.getConfig().embeddingModel, EMBED_MODEL);

	const modern = await setupTestService(t, {
		legacyPreferences: {
			version: 2,
			notes: {
				model: { providerId: 'test-provider', model: 'embed-a' },
				excludeDirectories: ['dir.v2'],
				excludeFiles: ['files/a.md'],
			},
		},
	});
	assert.deepEqual(modern.service.getConfig().excludeDirectories, ['dir.v2']);
	assert.deepEqual(modern.service.getConfig().excludeFiles, ['files/a.md']);
});

void test('A: 授权绑定本机设备标识：不匹配/缺失或旧配置无设备号均无效且不外发，扩大范围需重授权', async (t) => {
	const first = await setupTestService(t);
	await writeVaultFile(first.root, 'notes/a.md', '设备绑定 知识库 苹果。');
	await configureService(first.service, { limits: fastLimits() });
	await enableAndFlush(first.service);
	assert.equal(first.service.getStatus().authorization, 'valid');
	assert.equal((await searchText(first.service, '设备绑定')).status, 'ok');
	first.service.dispose();

	const reopenedMismatch = await openKnowledgeService({ vaultRoot: first.root, gateway: first.gateway, debounceMs: 0, deviceId: 'other-device' });
	assert.equal(reopenedMismatch.status, 'ready');
	if (reopenedMismatch.status !== 'ready') return;
	t.after(() => reopenedMismatch.service.dispose());
	const mismatch = reopenedMismatch.service;
	assert.equal(mismatch.getStatus().authorization, 'device-mismatch');
	assert.equal(mismatch.getStatus().issue, 'authorization');
	first.gateway.resetCounters();
	await assert.rejects(() => mismatch.enable(), (error: unknown) =>
		error instanceof KnowledgeError && error.diagnostic.code === 'authorization-required');
	await writeVaultFile(first.root, 'notes/b.md', '同步到其他设备后不得自动外发。');
	mismatch.handleFileEvent({ type: 'create', path: 'notes/b.md' });
	await mismatch.flush();
	assert.equal(first.gateway.completeCalls.length, 0);
	assert.equal(first.gateway.embedCalls.length, 0);
	const blocked = await searchText(mismatch, '设备绑定');
	assert.notEqual(blocked.status, 'ok');
	assert.equal(blocked.hits.length, 0);
	assert.equal(blocked.receipt, null);
	mismatch.dispose();

	const reopenedMissingDevice = await openKnowledgeService({ vaultRoot: first.root, gateway: first.gateway, debounceMs: 0 });
	assert.equal(reopenedMissingDevice.status, 'ready');
	if (reopenedMissingDevice.status !== 'ready') return;
	t.after(() => reopenedMissingDevice.service.dispose());
	const missingDevice = reopenedMissingDevice.service;
	assert.equal(missingDevice.getStatus().authorization, 'device-mismatch');
	await assert.rejects(() => missingDevice.authorize(), (error: unknown) =>
		error instanceof KnowledgeError && error.diagnostic.code === 'authorization-required');
	first.gateway.resetCounters();
	missingDevice.handleFileEvent({ type: 'create', path: 'notes/b.md' });
	await missingDevice.flush();
	assert.equal(first.gateway.completeCalls.length, 0);
	assert.equal(first.gateway.embedCalls.length, 0);

	// 旧配置缺少 deviceId：加载后授权视为缺失，不自动外发。
	const staleRoot = await tempDir(t, 'scribe-knowledge-device-');
	await writeVaultFile(staleRoot, 'notes/a.md', '旧配置 知识库 苹果。');
	const stalePath = knowledgeConfigPath(staleRoot);
	await mkdir(join(staleRoot, '.scribe-ai', 'knowledge'), { recursive: true });
	await writeFile(stalePath, JSON.stringify({
		version: 1,
		enabled: true,
		scope: { kind: 'vault' },
		excludeDirectories: [],
		excludeFiles: [],
		extractionModel: EXTRACT_MODEL,
		deepModel: null,
		embeddingModel: EMBED_MODEL,
		limits: fastLimits(),
		authorization: {
			modelBinding: 'legacy-binding',
			scope: { scope: { kind: 'vault' }, excludeDirectories: [], excludeFiles: [], categories: {} },
			grantedAt: 1,
		},
		paused: false,
	}));
	const staleGateway = new FakeKnowledgeGateway();
	const staleOpened = await openKnowledgeService({ vaultRoot: staleRoot, gateway: staleGateway, debounceMs: 0, deviceId: TEST_DEVICE_ID });
	assert.equal(staleOpened.status, 'ready');
	if (staleOpened.status !== 'ready') return;
	t.after(() => staleOpened.service.dispose());
	assert.equal(staleOpened.service.getConfig().authorization, null);
	assert.notEqual(staleOpened.service.getStatus().authorization, 'valid');
	await staleOpened.service.start();
	await staleOpened.service.flush();
	assert.equal(staleGateway.completeCalls.length, 0);
	assert.equal(staleGateway.embedCalls.length, 0);

	// 目录范围扩大回整库：旧授权失效，必须重新确认。
	const scope = await setupTestService(t);
	await writeVaultFile(scope.root, 'notes/inside.md', '目录内 苹果。');
	await writeVaultFile(scope.root, 'other/outside.md', '目录外 香蕉。');
	await configureService(scope.service, { scope: { kind: 'directory', path: 'notes' }, limits: fastLimits() });
	await enableAndFlush(scope.service);
	assert.deepEqual(scope.service.listFiles().map((file) => file.path), ['notes/inside.md']);
	scope.gateway.resetCounters();
	await scope.service.updateConfig({ scope: { kind: 'vault' } });
	assert.equal(scope.service.getStatus().authorization, 'missing');
	assert.equal(scope.service.getStatus().issue, 'authorization');
	scope.service.handleFileEvent({ type: 'create', path: 'other/outside.md' });
	await scope.service.flush();
	assert.equal(scope.gateway.completeCalls.length, 0);
	assert.equal(scope.gateway.embedCalls.length, 0);
	await reauthorizeAndFlush(scope.service);
	assert.ok(scope.service.listFiles().some((file) => file.path === 'other/outside.md'));
});

void test('B: 一次目录重命名把未索引目录移入范围后子树被收录，单文件/目录移动复用片段与五类向量', async (t) => {
	const movedIn = await setupTestService(t);
	await writeVaultFile(movedIn.root, 'inside/keep.md', '原有文档 苹果。');
	await writeVaultFile(movedIn.root, 'outside/sub/a.md', '移入目录 移动关键词琥珀。');
	await writeVaultFile(movedIn.root, 'outside/sub/nested/b.md', '移入嵌套 移动关键词琥珀。');
	await writeVaultFile(movedIn.root, 'from-outside/other.md', '无目录标记移入 移动关键词琥珀。');
	await configureService(movedIn.service, { scope: { kind: 'directory', path: 'inside' }, limits: fastLimits() });
	await enableAndFlush(movedIn.service);
	assert.deepEqual(movedIn.service.listFiles().map((file) => file.path), ['inside/keep.md']);
	await moveVaultPath(movedIn.root, 'outside/sub', 'inside/sub');
	await moveVaultPath(movedIn.root, 'from-outside', 'inside/from-outside');
	movedIn.service.handleFileEvent({ type: 'rename', path: 'inside/sub', oldPath: 'outside/sub', isDirectory: true });
	movedIn.service.handleFileEvent({ type: 'rename', path: 'inside/from-outside', oldPath: 'from-outside' });
	await movedIn.service.flush();
	assert.deepEqual(movedIn.service.listFiles().map((file) => file.path).sort(), [
		'inside/from-outside/other.md', 'inside/keep.md', 'inside/sub/a.md', 'inside/sub/nested/b.md',
	]);
	const movedResult = await searchText(movedIn.service, '移动关键词琥珀');
	assert.equal(movedResult.status, 'ok');
	assert.ok(movedResult.hits.some((hit) => hit.documentPath === 'inside/sub/a.md'));
	assert.ok(movedResult.hits.some((hit) => hit.documentPath === 'inside/sub/nested/b.md'));

	// 单文件移动：未变片段与五类向量全部复用，不重复提炼或嵌入。
	const single = await setupTestService(t, { parseLimits: { maxCharsPerChunk: 16 } });
	await writeVaultFile(single.root, 'notes/move.md', '第一段内容包含知识库与SQLite。\n\n第二段内容提到苹果和香蕉。');
	await configureService(single.service, { limits: fastLimits() });
	await enableAndFlush(single.service);
	const beforeSingle = single.service.getFileDetail('notes/move.md');
	assert.ok(beforeSingle.vectorStatus.every((item) => item.expected > 0 && item.present === item.expected));
	single.gateway.resetCounters();
	await moveVaultPath(single.root, 'notes/move.md', 'notes/moved.md');
	single.service.handleFileEvent({ type: 'rename', path: 'notes/moved.md', oldPath: 'notes/move.md' });
	await single.service.flush();
	assert.equal(single.gateway.completeCalls.length, 0, '移动后未变片段不应重新提炼');
	assert.equal(single.gateway.embedCalls.length, 0, '移动后五类向量应复用而非重算');
	const afterSingle = single.service.getFileDetail('notes/moved.md');
	assert.equal(afterSingle.document.status, 'indexed');
	assert.equal(afterSingle.knowledgePoints.length, beforeSingle.knowledgePoints.length);
	assert.deepEqual(afterSingle.vectorStatus.map((item) => item.kind), ['original', 'title', 'knowledge', 'entity', 'relation']);
	assert.ok(afterSingle.vectorStatus.every((item) => item.expected > 0 && item.present === item.expected && item.missing.length === 0));
	assert.equal(single.service.listFiles().some((file) => file.path === 'notes/move.md'), false);
	assert.ok((await searchText(single.service, '第二段内容 香蕉')).hits.some((hit) => hit.documentPath === 'notes/moved.md'));

	// 目录移动：每个子文档同样复用片段与五类向量。
	const dir = await setupTestService(t, { parseLimits: { maxCharsPerChunk: 16 } });
	await writeVaultFile(dir.root, 'folder/a.md', '目录复用一 知识库。');
	await writeVaultFile(dir.root, 'folder/sub/b.md', '目录复用二 苹果。');
	await configureService(dir.service, { limits: fastLimits() });
	await enableAndFlush(dir.service);
	dir.gateway.resetCounters();
	await moveVaultPath(dir.root, 'folder', 'moved');
	dir.service.handleFileEvent({ type: 'rename', path: 'moved', oldPath: 'folder', isDirectory: true });
	await dir.service.flush();
	assert.equal(dir.gateway.completeCalls.length, 0, '目录移动不应重新提炼');
	assert.equal(dir.gateway.embedCalls.length, 0, '目录移动不应重算向量');
	assert.deepEqual(dir.service.listFiles().map((file) => file.path).sort(), ['moved/a.md', 'moved/sub/b.md']);
	for (const path of ['moved/a.md', 'moved/sub/b.md']) {
		const detail = dir.service.getFileDetail(path);
		assert.equal(detail.document.status, 'indexed');
		assert.ok(detail.vectorStatus.every((item) => item.expected > 0 && item.missing.length === 0));
	}
});

void test('C: 在途查询撤销授权/接收方变化/权限或版本身份变化后不返回原文与回执', async (t) => {
	const { service, gateway, root } = await setupTestService(t);
	await writeVaultFile(root, 'notes/a.md', '# 文档A\n\n知识库 在途撤销 苹果。');
	await writeVaultFile(root, 'notes/b.md', '# 文档B\n\n贝塔模块 共同 香蕉。');
	await configureService(service, { deepModel: DEEP_MODEL, limits: fastLimits() });
	await enableAndFlush(service);

	// 查询嵌入在途时撤销授权。
	const embedGate = deferred();
	let embedEntered = false;
	gateway.onEmbed = async (_request, call) => {
		if (call.query) { embedEntered = true; await embedGate.promise; }
	};
	const revokedPromise = service.search({ query: '在途撤销 知识库', mode: 'fast' });
	await waitFor(() => embedEntered);
	await service.revokeAuthorization();
	embedGate.resolve();
	const revoked = await revokedPromise;
	assert.notEqual(revoked.status, 'ok');
	assert.equal(revoked.hits.length, 0);
	assert.equal(revoked.receipt, null);
	assert.equal(JSON.stringify(revoked).includes('在途撤销'), false);
	gateway.onEmbed = undefined;

	// 深度模式抽取实体在途时撤销授权，不得继续重排或返回原文。
	await reauthorizeAndFlush(service);
	const entityGate = deferred();
	let entityEntered = false;
	gateway.onComplete = async (request) => {
		if (request.purpose === 'query-entities') { entityEntered = true; await entityGate.promise; }
	};
	gateway.resetCounters();
	const deepPromise = service.search({ query: '贝塔模块', mode: 'deep' });
	await waitFor(() => entityEntered);
	await service.revokeAuthorization();
	entityGate.resolve();
	const deepRevoked = await deepPromise;
	assert.notEqual(deepRevoked.status, 'ok');
	assert.equal(deepRevoked.hits.length, 0);
	assert.equal(deepRevoked.receipt, null);
	assert.equal(JSON.stringify(deepRevoked).includes('贝塔模块'), false);
	assert.equal(gateway.completeCalls.some((call) => call.purpose === 'rerank'), false);
	gateway.onComplete = undefined;

	// 接收方身份在查询嵌入在途时变化。
	await reauthorizeAndFlush(service);
	const receiverGate = deferred();
	let receiverEntered = false;
	gateway.onEmbed = async (_request, call) => {
		if (call.query) { receiverEntered = true; await receiverGate.promise; }
	};
	const receiverPromise = service.search({ query: '知识库', mode: 'fast' });
	await waitFor(() => receiverEntered);
	gateway.embeddingIdentitySalt = 'changed-midflight';
	receiverGate.resolve();
	const receiverResult = await receiverPromise;
	assert.notEqual(receiverResult.status, 'ok');
	assert.equal(receiverResult.hits.length, 0);
	assert.equal(receiverResult.receipt, null);
	gateway.onEmbed = undefined;
	gateway.embeddingIdentitySalt = 'identity-1';
	await reauthorizeAndFlush(service);

	// 即使嵌入实现忽略中止信号并返回向量，返回前边界仍须拦住已撤销的授权。
	const ignoreGate = deferred();
	let ignoreEntered = false;
	const originalEmbed = gateway.embed.bind(gateway);
	gateway.embed = async (request) => {
		if (request.query) {
			ignoreEntered = true;
			await ignoreGate.promise;
			return [new Float32Array([1, 0, 0])];
		}
		return originalEmbed(request);
	};
	const ignorePromise = service.search({ query: '在途撤销 知识库', mode: 'fast' });
	await waitFor(() => ignoreEntered);
	await service.revokeAuthorization();
	ignoreGate.resolve();
	const ignoreResult = await ignorePromise;
	assert.notEqual(ignoreResult.status, 'ok');
	assert.equal(ignoreResult.hits.length, 0);
	assert.equal(ignoreResult.receipt, null);
	assert.equal(JSON.stringify(ignoreResult).includes('在途撤销'), false);
	gateway.embed = originalEmbed;
	await reauthorizeAndFlush(service);

	// 调用方权限在查询嵌入在途时收窄：被排除文档不返回。
	const accessGate = deferred();
	let accessEntered = false;
	let allowA = true;
	gateway.onEmbed = async (_request, call) => {
		if (call.query) { accessEntered = true; await accessGate.promise; }
	};
	const accessPromise = service.search({
		query: '在途撤销 知识库', mode: 'fast',
		access: { canRead: (path) => (path === 'notes/a.md' ? allowA : true) },
	});
	await waitFor(() => accessEntered);
	allowA = false;
	accessGate.resolve();
	const accessResult = await accessPromise;
	assert.equal(accessResult.hits.some((hit) => hit.documentPath === 'notes/a.md'), false);
	assert.equal(accessResult.hits.some((hit) => hit.text.includes('在途撤销')), false);
	gateway.onEmbed = undefined;

	// 文档版本在查询嵌入在途时变化：旧版本原文不得返回。
	const versionGate = deferred();
	let versionEntered = false;
	gateway.onEmbed = async (_request, call) => {
		if (call.query) { versionEntered = true; await versionGate.promise; }
	};
	const versionPromise = service.search({ query: '在途撤销 知识库', mode: 'fast' });
	await waitFor(() => versionEntered);
	await writeVaultFile(root, 'notes/a.md', '# 文档A\n\n全新版本 内容替换。');
	service.handleFileEvent({ type: 'modify', path: 'notes/a.md' });
	versionGate.resolve();
	const versionResult = await versionPromise;
	assert.equal(versionResult.hits.some((hit) => hit.documentPath === 'notes/a.md' && hit.text.includes('在途撤销')), false);
	assert.equal(versionResult.hits.some((hit) => hit.text.includes('在途撤销')), false);
	gateway.onEmbed = undefined;
});
void test('D: 删除/修改/移动立即取消活动路径在途工作，写库与向量前校验最新版本，暂停阻止后续请求并可续建', async (t) => {
	// 首次提炼在途时删除单个文件：不发向量、不写库。
	const fileDel = await setupTestService(t);
	await writeVaultFile(fileDel.root, 'notes/del.md', '删除测试 苹果 知识库。');
	fileDel.gateway.onComplete = async (request) => {
		if (request.purpose !== 'extract') return;
		await removeVaultPath(fileDel.root, 'notes/del.md');
		fileDel.service.handleFileEvent({ type: 'delete', path: 'notes/del.md' });
	};
	await configureService(fileDel.service, { limits: fastLimits() });
	await enableAndFlush(fileDel.service);
	assert.equal(fileDel.gateway.completeCalls.filter((call) => call.purpose === 'extract').length, 1);
	assert.equal(fileDel.gateway.embedCalls.length, 0, '提炼后删除文件不应发送向量请求');
	assert.deepEqual(fileDel.service.listFiles(), []);
	assert.equal(fileDel.service.getStatus().stats.documents, 0);
	fileDel.gateway.onComplete = undefined;

	// 首次提炼在途时删除目录（活动路径为目录子路径）。
	const dirDel = await setupTestService(t);
	await writeVaultFile(dirDel.root, 'folder/sub/a.md', '目录删除测试 香蕉。');
	dirDel.gateway.onComplete = async (request) => {
		if (request.purpose !== 'extract') return;
		await removeVaultPath(dirDel.root, 'folder');
		dirDel.service.handleFileEvent({ type: 'delete', path: 'folder' });
	};
	await configureService(dirDel.service, { limits: fastLimits() });
	await enableAndFlush(dirDel.service);
	assert.equal(dirDel.gateway.completeCalls.filter((call) => call.purpose === 'extract').length, 1);
	assert.equal(dirDel.gateway.embedCalls.length, 0, '提炼后删除目录不应发送向量请求');
	assert.deepEqual(dirDel.service.listFiles(), []);
	assert.equal(dirDel.service.getStatus().stats.documents, 0);
	dirDel.gateway.onComplete = undefined;

	// 写库前删除（即使未收到事件）也必须被文件系统复核拦住。
	const noEvent = await setupTestService(t);
	await writeVaultFile(noEvent.root, 'notes/noevent.md', '无事件删除 苹果。');
	noEvent.gateway.onComplete = async (request) => {
		if (request.purpose === 'extract') await removeVaultPath(noEvent.root, 'notes/noevent.md');
	};
	await configureService(noEvent.service, { limits: fastLimits() });
	await enableAndFlush(noEvent.service);
	assert.equal(noEvent.gateway.embedCalls.length, 0);
	assert.deepEqual(noEvent.service.listFiles(), []);
	assert.equal(noEvent.service.getStatus().stats.documents, 0);
	noEvent.gateway.onComplete = undefined;

	// 向量发送在途时删除文件：后续批次取消且不写回向量。
	const vectorDel = await setupTestService(t);
	await writeVaultFile(vectorDel.root, 'notes/vecdel.md', '向量中删除 苹果。');
	vectorDel.gateway.onEmbed = async () => {
		await removeVaultPath(vectorDel.root, 'notes/vecdel.md');
		vectorDel.service.handleFileEvent({ type: 'delete', path: 'notes/vecdel.md' });
	};
	await configureService(vectorDel.service, { limits: fastLimits() });
	await enableAndFlush(vectorDel.service);
	assert.equal(vectorDel.gateway.embedCalls.length, 1);
	assert.deepEqual(vectorDel.service.listFiles(), []);
	assert.equal(vectorDel.service.getStatus().stats.vectors, 0);
	vectorDel.gateway.onEmbed = undefined;

	// 修改在途时旧版本结果作废，改成最新内容后重新入库。
	const modify = await setupTestService(t);
	await writeVaultFile(modify.root, 'notes/mod.md', '旧内容 苹果。');
	let modifiedOnce = false;
	modify.gateway.onComplete = async (request) => {
		if (request.purpose !== 'extract' || modifiedOnce) return;
		modifiedOnce = true;
		await writeVaultFile(modify.root, 'notes/mod.md', '新内容 香蕉。');
		modify.service.handleFileEvent({ type: 'modify', path: 'notes/mod.md' });
	};
	await configureService(modify.service, { limits: fastLimits() });
	await enableAndFlush(modify.service);
	const modifiedDetail = modify.service.getFileDetail('notes/mod.md');
	assert.ok(modifiedDetail.chunks.some((chunk) => chunk.text.includes('新内容')));
	assert.equal(modifiedDetail.chunks.some((chunk) => chunk.text.includes('旧内容')), false);
	modify.gateway.onComplete = undefined;

	// 目录移动在途：旧路径任务立即取消，目标路径重新收录。
	const moveCtx = await setupTestService(t);
	await writeVaultFile(moveCtx.root, 'folder/active.md', '移动在途 苹果。');
	const moveGate = deferred();
	let moveEntered = false;
	moveCtx.gateway.onComplete = async (request) => {
		if (request.purpose === 'extract' && !moveEntered) {
			moveEntered = true;
			await moveGate.promise;
		}
	};
	const moveBuild = (async () => {
		await configureService(moveCtx.service, { limits: fastLimits() });
		await moveCtx.service.authorize();
		await moveCtx.service.enable();
		await moveCtx.service.flush();
	})();
	await waitFor(() => moveEntered);
	await moveVaultPath(moveCtx.root, 'folder', 'moved');
	moveCtx.service.handleFileEvent({ type: 'rename', path: 'moved', oldPath: 'folder', isDirectory: true });
	moveGate.resolve();
	await moveBuild;
	assert.deepEqual(moveCtx.service.listFiles().map((file) => file.path), ['moved/active.md']);
	assert.ok((await searchText(moveCtx.service, '移动在途')).hits.some((hit) => hit.documentPath === 'moved/active.md'));
	moveCtx.gateway.onComplete = undefined;

	// 暂停：阻止后续模型请求，恢复后可继续建库。
	const pauseCtx = await setupTestService(t);
	await writeVaultFile(pauseCtx.root, 'notes/p1.md', '暂停一 知识库 苹果。');
	await writeVaultFile(pauseCtx.root, 'notes/p2.md', '暂停二 知识库 香蕉。');
	const pauseGate = deferred();
	let firstExtract = false;
	pauseCtx.gateway.onComplete = async (request) => {
		if (request.purpose === 'extract' && !firstExtract) {
			firstExtract = true;
			await pauseGate.promise;
		}
	};
	const pauseBuild = (async () => {
		await configureService(pauseCtx.service, { limits: fastLimits() });
		await pauseCtx.service.authorize();
		await pauseCtx.service.enable();
		await pauseCtx.service.flush();
	})();
	await waitFor(() => firstExtract);
	await pauseCtx.service.pause();
	pauseGate.resolve();
	await pauseBuild;
	assert.equal(pauseCtx.service.getStatus().issue, 'paused');
	const callsAtPause = { complete: pauseCtx.gateway.completeCalls.length, embed: pauseCtx.gateway.embedCalls.length };
	await delay(30);
	await pauseCtx.service.flush();
	assert.equal(pauseCtx.gateway.completeCalls.length, callsAtPause.complete, '暂停期间不得继续请求模型');
	assert.equal(pauseCtx.gateway.embedCalls.length, callsAtPause.embed, '暂停期间不得继续请求嵌入');
	pauseCtx.gateway.onComplete = undefined;
	await pauseCtx.service.resume();
	await pauseCtx.service.flush();
	assert.equal(pauseCtx.service.getStatus().issue, undefined);
	assert.deepEqual(pauseCtx.service.listFiles().map((file) => file.path).sort(), ['notes/p1.md', 'notes/p2.md']);
	assert.ok(pauseCtx.service.listFiles().every((file) => file.status === 'indexed'));
});

void test('D: 限速等待期间删除文件时，下一片段提炼不外发也不写回结果', async (t) => {
	const clock = rateLimitClock();
	const ctx = await setupTestService(t, { now: clock.now, sleep: clock.sleep, parseLimits: { maxCharsPerChunk: 8 } });
	const path = 'notes/rate-delete-extract.md';
	await writeVaultFile(ctx.root, path, '第一段内容包含知识库。\n\n第二段内容提到苹果和香蕉。');
	clock.hookNextWait(async () => {
		await removeVaultPath(ctx.root, path);
		ctx.service.handleFileEvent({ type: 'delete', path });
	});
	await configureService(ctx.service, { limits: fastLimits({ concurrency: 1, requestsPerMinute: 60 }) });
	await enableAndFlush(ctx.service);
	assert.ok(clock.waits.length >= 1, '样本应进入限速等待');
	assert.equal(ctx.gateway.completeCalls.filter((call) => call.purpose === 'extract').length, 1, '只应发出删除前已完成的片段提炼');
	assert.equal(ctx.gateway.embedCalls.length, 0, '删除后不得发送嵌入请求');
	assert.deepEqual(ctx.service.listFiles(), []);
	assert.equal(ctx.service.getStatus().stats.documents, 0);
	assert.equal(ctx.service.getStatus().stats.vectors, 0);
});

void test('D: 限速等待期间手动暂停时，下一片段提炼不外发，恢复后可续建', async (t) => {
	const clock = rateLimitClock();
	const ctx = await setupTestService(t, { now: clock.now, sleep: clock.sleep, parseLimits: { maxCharsPerChunk: 8 } });
	const path = 'notes/rate-pause-extract.md';
	await writeVaultFile(ctx.root, path, '第一段内容包含知识库。\n\n第二段内容提到苹果和香蕉。');
	clock.hookNextWait(async () => { await ctx.service.pause(); });
	await configureService(ctx.service, { limits: fastLimits({ concurrency: 1, requestsPerMinute: 60 }) });
	await enableAndFlush(ctx.service);
	assert.ok(clock.waits.length >= 1, '样本应进入限速等待');
	assert.equal(ctx.gateway.completeCalls.filter((call) => call.purpose === 'extract').length, 1, '暂停后下一片段不得外发');
	assert.equal(ctx.gateway.embedCalls.length, 0, '暂停后不得发送嵌入请求');
	const paused = ctx.service.getStatus();
	assert.equal(paused.issue, 'paused');
	assert.ok(paused.pending >= 1, '暂停时应保留待续工作');
	const partial = ctx.service.getFileDetail(path);
	assert.equal(partial.document.status, 'partial');
	assert.ok(partial.vectorStatus.every((item) => item.present === 0));
	await ctx.service.resume();
	await ctx.service.flush();
	const resumed = ctx.service.getFileDetail(path);
	assert.equal(resumed.document.status, 'indexed');
	assert.ok(ctx.gateway.completeCalls.filter((call) => call.purpose === 'extract').length >= 2, '恢复后应完成剩余片段提炼');
	assert.ok(ctx.gateway.embedCalls.length > 0);
	assert.ok(resumed.vectorStatus.every((item) => item.missing.length === 0 && item.present === item.expected));
	assert.equal(ctx.service.getStatus().issue, undefined);
});

void test('D: 限速等待期间删除文件时，首批嵌入不外发也不写回向量', async (t) => {
	const clock = rateLimitClock();
	const ctx = await setupTestService(t, { now: clock.now, sleep: clock.sleep });
	const path = 'notes/rate-delete-embed.md';
	await writeVaultFile(ctx.root, path, '删除嵌入测试 苹果 知识库。');
	clock.hookNextWait(async () => {
		// 只删除磁盘文件不派发事件，验证文件系统复核同样生效。
		await removeVaultPath(ctx.root, path);
	});
	await configureService(ctx.service, { limits: fastLimits({ concurrency: 1, requestsPerMinute: 60 }) });
	await enableAndFlush(ctx.service);
	assert.ok(clock.waits.length >= 1, '样本应进入限速等待');
	assert.equal(ctx.gateway.completeCalls.filter((call) => call.purpose === 'extract').length, 1);
	assert.equal(ctx.gateway.embedCalls.length, 0, '删除后不得发送首批嵌入请求');
	assert.deepEqual(ctx.service.listFiles(), []);
	assert.equal(ctx.service.getStatus().stats.documents, 0);
	assert.equal(ctx.service.getStatus().stats.vectors, 0);
});

void test('D: 限速等待期间手动暂停时，首批嵌入不外发，恢复后可续建完成', async (t) => {
	const clock = rateLimitClock();
	const ctx = await setupTestService(t, { now: clock.now, sleep: clock.sleep });
	const path = 'notes/rate-pause-embed.md';
	await writeVaultFile(ctx.root, path, '暂停嵌入测试 苹果 知识库。');
	clock.hookNextWait(async () => { await ctx.service.pause(); });
	await configureService(ctx.service, { limits: fastLimits({ concurrency: 1, requestsPerMinute: 60 }) });
	await enableAndFlush(ctx.service);
	assert.ok(clock.waits.length >= 1, '样本应进入限速等待');
	assert.equal(ctx.gateway.completeCalls.filter((call) => call.purpose === 'extract').length, 1);
	assert.equal(ctx.gateway.embedCalls.length, 0, '暂停后不得发送首批嵌入请求');
	const paused = ctx.service.getStatus();
	assert.equal(paused.issue, 'paused');
	assert.ok(paused.pending >= 1, '暂停时应保留待续工作');
	const partial = ctx.service.getFileDetail(path);
	assert.equal(partial.document.status, 'partial');
	assert.equal(partial.chunks.length, 1);
	assert.ok(partial.vectorStatus.every((item) => item.present === 0));
	await ctx.service.resume();
	await ctx.service.flush();
	const resumed = ctx.service.getFileDetail(path);
	assert.equal(resumed.document.status, 'indexed');
	assert.equal(ctx.gateway.completeCalls.filter((call) => call.purpose === 'extract').length, 1, '恢复后应复用已提炼知识点，不重复提炼');
	assert.ok(ctx.gateway.embedCalls.length > 0);
	assert.ok(resumed.vectorStatus.every((item) => item.missing.length === 0 && item.present === item.expected));
	assert.equal(ctx.service.getStatus().issue, undefined);
});

void test('D: 暂停与缩小范围在写盘前同步生效，写盘期间不启动新任务', async (t) => {
	const pauseCtx = await setupTestService(t);
	await configureService(pauseCtx.service, { limits: fastLimits() });
	await pauseCtx.service.authorize();
	await pauseCtx.service.enable();
	await pauseCtx.service.flush();
	await writeVaultFile(pauseCtx.root, 'notes/sync-pause.md', '写盘前暂停 苹果 知识库。');
	const pausing = pauseCtx.service.pause();
	assert.equal(pauseCtx.service.getConfig().paused, true, 'pause 返回前应同步暂停');
	await pauseCtx.service.retryDocument('notes/sync-pause.md');
	assert.equal(pauseCtx.service.getStatus().active, 0, '暂停写盘期间不得启动新任务');
	await pausing;
	await pauseCtx.service.flush();
	assert.equal(pauseCtx.gateway.completeCalls.length, 0);
	assert.equal(pauseCtx.gateway.embedCalls.length, 0);
	await pauseCtx.service.resume();
	await pauseCtx.service.flush();
	assert.equal(pauseCtx.service.getFileDetail('notes/sync-pause.md').document.status, 'indexed');
	assert.ok(pauseCtx.gateway.completeCalls.length > 0);

	const shrinkCtx = await setupTestService(t);
	await writeVaultFile(shrinkCtx.root, 'keep/a.md', '保留 苹果 知识库。');
	await configureService(shrinkCtx.service, { limits: fastLimits() });
	await enableAndFlush(shrinkCtx.service);
	await writeVaultFile(shrinkCtx.root, 'drop/b.md', '排除 香蕉 知识库。');
	shrinkCtx.gateway.resetCounters();
	const shrinking = shrinkCtx.service.updateConfig({ scope: { kind: 'directory', path: 'keep' } });
	assert.deepEqual(shrinkCtx.service.getConfig().scope, { kind: 'directory', path: 'keep' }, '缩小范围返回前应同步生效');
	const excludedRetry = shrinkCtx.service.retryDocument('drop/b.md').then(() => null, (error: unknown) => error);
	const keptRetry = shrinkCtx.service.retryDocument('keep/a.md');
	assert.equal(shrinkCtx.service.getStatus().active, 0, '缩小范围写盘期间不得启动新任务');
	const excludedError = await excludedRetry;
	assert.ok(excludedError instanceof KnowledgeError && excludedError.diagnostic.code === 'scope-protected');
	await keptRetry;
	await shrinking;
	await shrinkCtx.service.flush();
	assert.equal(shrinkCtx.gateway.completeCalls.some((call) => call.extractPath === 'drop/b.md'), false);
	assert.equal(shrinkCtx.gateway.embedCalls.length, 0);
	assert.equal(shrinkCtx.service.getStatus().authorization, 'valid');
	assert.deepEqual(shrinkCtx.service.listFiles().map((file) => file.path), ['keep/a.md']);
});

void test('D: 底层发送回调在真正调用模型/嵌入前拦住删除、暂停与授权变化', async (t) => {
	// 提炼网关发送前暂停：authorize 回调必须拦住请求。
	const pauseCtx = await setupTestService(t);
	await writeVaultFile(pauseCtx.root, 'notes/last-pause.md', '发送前暂停测试 苹果 知识库。');
	const originalComplete = pauseCtx.gateway.complete.bind(pauseCtx.gateway);
	let pauseArmed = true;
	pauseCtx.gateway.complete = async (request) => {
		if (request.purpose === 'extract' && pauseArmed) {
			pauseArmed = false;
			await pauseCtx.service.pause();
		}
		return originalComplete(request);
	};
	await configureService(pauseCtx.service, { limits: fastLimits() });
	await enableAndFlush(pauseCtx.service);
	assert.equal(pauseCtx.gateway.completeCalls.length, 0, '底层发送前回调应拦住暂停后的提炼请求');
	assert.equal(pauseCtx.gateway.embedCalls.length, 0);
	assert.equal(pauseCtx.service.getStatus().issue, 'paused');
	assert.ok(pauseCtx.service.getStatus().pending >= 1);
	await pauseCtx.service.resume();
	await pauseCtx.service.flush();
	assert.equal(pauseCtx.service.getFileDetail('notes/last-pause.md').document.status, 'indexed');
	assert.ok(pauseCtx.gateway.completeCalls.length >= 1);

	// 嵌入网关发送前删除文件（无事件）：authorize 回调中的同步文件身份复核应拦住请求。
	const deleteCtx = await setupTestService(t);
	const deletePath = 'notes/last-delete.md';
	await writeVaultFile(deleteCtx.root, deletePath, '发送前删除测试 苹果。');
	const originalEmbed = deleteCtx.gateway.embed.bind(deleteCtx.gateway);
	let deleteArmed = true;
	deleteCtx.gateway.embed = async (request) => {
		if (!request.query && deleteArmed) {
			deleteArmed = false;
			await removeVaultPath(deleteCtx.root, deletePath);
		}
		return originalEmbed(request);
	};
	await configureService(deleteCtx.service, { limits: fastLimits() });
	await enableAndFlush(deleteCtx.service);
	assert.equal(deleteCtx.gateway.completeCalls.filter((call) => call.purpose === 'extract').length, 1);
	assert.equal(deleteCtx.gateway.embedCalls.length, 0, '底层发送前回调应拦住删除后的嵌入请求');
	assert.deepEqual(deleteCtx.service.listFiles(), []);
	assert.equal(deleteCtx.service.getStatus().stats.documents, 0);
	assert.equal(deleteCtx.service.getStatus().stats.vectors, 0);

	// 提炼网关发送前接收方变化：authorize 回调中的授权复核应拦住请求。
	const authCtx = await setupTestService(t);
	await writeVaultFile(authCtx.root, 'notes/last-auth.md', '发送前授权变化测试 苹果。');
	const originalAuthComplete = authCtx.gateway.complete.bind(authCtx.gateway);
	let authArmed = true;
	authCtx.gateway.complete = async (request) => {
		if (request.purpose === 'extract' && authArmed) {
			authArmed = false;
			authCtx.gateway.completionIdentitySalt = 'changed-last-mile';
		}
		return originalAuthComplete(request);
	};
	await configureService(authCtx.service, { limits: fastLimits() });
	await enableAndFlush(authCtx.service);
	assert.equal(authCtx.gateway.completeCalls.length, 0, '底层发送前回调应拦住授权变化后的提炼请求');
	assert.equal(authCtx.gateway.embedCalls.length, 0);
	assert.equal(authCtx.service.getStatus().issue, 'authorization');
});

void test('E: EmbeddingPause quota/rate-limit 有限重试并真正暂停，手动恢复可续建', async (t) => {
	for (const reason of ['quota', 'rate-limit'] as const) {
		const ctx = await setupTestService(t);
		await writeVaultFile(ctx.root, 'notes/q1.md', '额度暂停测试 苹果。');
		await writeVaultFile(ctx.root, 'notes/q2.md', '额度暂停测试二 香蕉。');
		let failing = true;
		ctx.gateway.embedFailure = () => (failing ? new EmbeddingPause(reason) : undefined);
		await configureService(ctx.service, { limits: fastLimits() });
		await enableAndFlush(ctx.service);
		assert.equal(ctx.gateway.embedCalls.length, 1, `${reason} 首次失败后应暂停而不是自动反复入队`);
		const status = ctx.service.getStatus();
		assert.equal(status.issue, reason === 'quota' ? 'budget' : 'paused');
		assert.ok(status.pending >= 1, '暂停后未完成任务应保留在队列');
		const completeAfter = ctx.gateway.completeCalls.length;
		await delay(30);
		await ctx.service.flush();
		assert.equal(ctx.gateway.embedCalls.length, 1, `${reason} 暂停后不得自动重试`);
		assert.equal(ctx.gateway.completeCalls.length, completeAfter, `${reason} 暂停后不得继续请求模型`);
		failing = false;
		await ctx.service.resume();
		await ctx.service.flush();
		assert.equal(ctx.service.getStatus().issue, undefined, `${reason} 手动恢复后应解除暂停`);
		assert.equal(ctx.service.listFiles().filter((file) => file.status === 'indexed').length, 2);
	}
});

interface ProductionEmbedOptions {
	batchSize?: number;
	tokensPerCall?: number;
	parseLimits?: { maxCharsPerChunk?: number };
	onModelEmbed?: (request: EmbeddingInput, index: number) => Promise<void> | void;
	/** 让离线桩走真实 EmbeddingBudget 控制，并按需模拟供应商返回暂停。 */
	budgetControl?: boolean;
	embedPause?: (index: number) => EmbeddingPause | undefined;
}

async function setupProductionEmbedding(t: Parameters<typeof setupTestService>[0], options: ProductionEmbedOptions = {}) {
	const root = await tempDir(t, 'scribe-knowledge-prod-');
	const settings: ScribeSettings = normalizeSettings(null);
	settings.embeddingLimits = { monthlyTokens: 1_000_000, requestsPerMinute: 600 };
	const providerId = 'custom-embed';
	const model = 'stub-embed';
	const ref = { providerId, model };
	settings.customProviders[providerId] = { label: 'Stub Embedding', baseUrl: 'https://embed.stub.test/v1', protocol: 'openai-completions' };
	settings.providerModels[providerId] = [model];
	settings.modelOverrides[providerId] = { [model]: { type: 'embedding', embedding: { batchSize: options.batchSize ?? 2 } } };
	const calls: EmbeddingInput[] = [];
	const models = {
		providers: () => [],
		modelType: () => 'embedding',
		modelConnection: () => ({ api: 'openai-completions', source: 'configured', baseUrl: 'https://embed.stub.test/v1' }),
		embed: async (request: EmbeddingInput) => {
			const send = async () => {
				const index = calls.length;
				calls.push(request);
				await options.onModelEmbed?.(request, index);
				const pause = options.embedPause?.(index);
				if (pause) throw pause;
				const tokens = options.tokensPerCall ?? 10;
				request.onUsage?.({ count: request.input.length, tokens, duration: 1 });
				return request.input.map((_, i) => Float32Array.from([1, i + 1, 0, 0]));
			};
			if (!options.budgetControl || !request.control) return send();
			// 离线桩没有真实请求地址，用空串触发授权回调（不校验具体端点）。
			return request.control(request.input, request.signal, () => request.authorize?.(''), send);
		},
	} as unknown as ModelService;
	const embeddings = new EmbeddingService(root, () => ({ settings, models }), 'knowledge-test');
	const fake = new FakeKnowledgeGateway();
	const production = createProductionKnowledgeGateway({ settings, models, embeddings });
	const gateway: KnowledgeGateway = {
		embeddingBinding: (embeddingRef) => production.embeddingBinding(embeddingRef),
		embed: (request) => production.embed(request),
		retryEmbeddingQuota: async (embeddingRef) => { await production.retryEmbeddingQuota?.(embeddingRef); },
		completionBinding: (choice) => fake.completionBinding(choice),
		complete: (request) => fake.complete(request),
		modelCapabilities: (choice) => fake.modelCapabilities?.(choice),
		modelPrice: (choice) => fake.modelPrice?.(choice),
	};
	const opened = await openKnowledgeService({
		vaultRoot: root,
		gateway,
		debounceMs: 0,
		deviceId: TEST_DEVICE_ID,
		...(options.parseLimits ? { parseLimits: options.parseLimits } : {}),
	});
	assert.equal(opened.status, 'ready');
	if (opened.status !== 'ready') throw new Error('knowledge service unavailable');
	t.after(() => { opened.service.dispose(); embeddings.dispose(); });
	// 本组回归聚焦嵌入分批与用量，提炼保持逐块语义。
	await opened.service.updateConfig({ extractionBatching: 'off' });
	return { root, service: opened.service, gateway, fake, production, embeddings, settings, calls, ref };
}

void test('E: 真实生产适配+真实 EmbeddingService 批次调用与用量逐批记录，不覆盖前批', async (t) => {
	const ctx = await setupProductionEmbedding(t, {
		batchSize: 2,
		tokensPerCall: 10,
		parseLimits: { maxCharsPerChunk: 8 },
	});
	await writeVaultFile(ctx.root, 'notes/five.txt', [
		'苹果香蕉', '知识库向量', '共享实体苹果', '阿尔法系统向量', '贝塔模块香蕉',
	].join('\n\n'));
	ctx.fake.completeHandler = (_request, context) => ({ content: context.defaultContent, usage: { inputTokens: 100, outputTokens: 100 } });
	await configureService(ctx.service, { embeddingModel: ctx.ref, limits: fastLimits({ monthlyTokens: 50_000_000 }) });
	await enableAndFlush(ctx.service);
	const detail = ctx.service.getFileDetail('notes/five.txt');
	assert.equal(detail.chunks.length, 5, '构造的样本应被切成 5 个块');
	const expectedEmbedCalls = detail.vectorStatus.reduce((sum, item) => sum + Math.ceil(item.expected / 2), 0);
	assert.equal(expectedEmbedCalls, 19, `批次总数应为 19：${JSON.stringify(detail.vectorStatus.map((item) => [item.kind, item.expected]))}`);
	const embedCalls = ctx.calls.filter((call) => !call.query);
	assert.equal(embedCalls.length, 19, '真实嵌入调用次数应与批次总数一致');
	assert.ok(embedCalls.every((call) => call.input.length >= 1 && call.input.length <= 2), '每次调用不得超过批次上限 2 条');
	const extractCalls = ctx.fake.completeCalls.filter((call) => call.purpose === 'extract').length;
	assert.equal(extractCalls, 5);
	const usage = ctx.service.getStatus().usage;
	assert.equal(usage.month.initial.calls, extractCalls + embedCalls.length);
	assert.equal(usage.month.initial.inputTokens, extractCalls * 100 + embedCalls.length * 10, '批次用量必须累计而非覆盖');
	assert.equal(usage.monthUsed, extractCalls * 200 + embedCalls.length * 10);
	assert.ok(detail.vectorStatus.every((item) => item.missing.length === 0));
});

void test('E: 生产嵌入无重置时间额度暂停后手动 resume 清除账户限制并续建完成', async (t) => {
	let quotaExhausted = true;
	const ctx = await setupProductionEmbedding(t, {
		budgetControl: true,
		embedPause: (index) => (index === 0 && quotaExhausted ? new EmbeddingPause('quota') : undefined),
	});
	const path = 'notes/quota-resume.txt';
	await writeVaultFile(ctx.root, path, '额度恢复测试 苹果 知识库。');
	ctx.fake.completeHandler = (_request, context) => ({ content: context.defaultContent, usage: { inputTokens: 100, outputTokens: 100 } });
	await configureService(ctx.service, { embeddingModel: ctx.ref, limits: fastLimits({ monthlyTokens: 50_000_000 }) });
	await enableAndFlush(ctx.service);
	assert.equal(ctx.calls.length, 1, '首批嵌入额度暂停后不得自动重试');
	const account = ctx.embeddings.account(ctx.ref.providerId);
	assert.equal(ctx.embeddings.budget.status(account)?.pause?.reason, 'quota');
	assert.equal(ctx.embeddings.budget.status(account)?.pause?.until, undefined);
	const paused = ctx.service.getStatus();
	assert.equal(paused.issue, 'budget');
	assert.ok(paused.pending >= 1, '额度暂停后保留待续工作');
	assert.equal(ctx.service.getFileDetail(path).document.status, 'partial');
	await delay(30);
	await ctx.service.flush();
	assert.equal(ctx.calls.length, 1, '额度暂停期间不得自动重试或外发');
	// 模拟供应商额度恢复（持久额度表仍是暂停状态，需要手动恢复清除）。
	quotaExhausted = false;
	await ctx.service.resume();
	await ctx.service.flush();
	assert.ok(ctx.calls.length > 1, '手动 resume 后应真正继续发送嵌入请求');
	assert.equal(ctx.embeddings.budget.status(account)?.pause, undefined, '手动 resume 应清除无重置时间的账户额度暂停');
	const status = ctx.service.getStatus();
	assert.notEqual(status.issue, 'budget');
	assert.equal(status.issue, undefined);
	assert.equal(status.pending, 0);
	const detail = ctx.service.getFileDetail(path);
	assert.equal(detail.document.status, 'indexed');
	assert.ok(detail.vectorStatus.every((item) => item.missing.length === 0 && item.present === item.expected));
});

void test('E: 生产嵌入带重置时间的额度/限流暂停在手动 resume 后仍保持且不自动重试', async (t) => {
	for (const scenario of [
		{ reason: 'quota' as const, issue: 'budget' as const },
		{ reason: 'rate-limit' as const, issue: 'paused' as const },
	]) {
		const until = Date.now() + 60_000;
		const ctx = await setupProductionEmbedding(t, {
			budgetControl: true,
			embedPause: (index) => (index === 0 ? new EmbeddingPause(scenario.reason, until) : undefined),
		});
		const path = `notes/timed-${scenario.reason}.txt`;
		await writeVaultFile(ctx.root, path, '带时间暂停测试 苹果 知识库。');
		ctx.fake.completeHandler = (_request, context) => ({ content: context.defaultContent, usage: { inputTokens: 100, outputTokens: 100 } });
		await configureService(ctx.service, { embeddingModel: ctx.ref, limits: fastLimits({ monthlyTokens: 50_000_000 }) });
		await enableAndFlush(ctx.service);
		assert.equal(ctx.calls.length, 1, `${scenario.reason} 首次失败后不得自动重试`);
		const account = ctx.embeddings.account(ctx.ref.providerId);
		assert.equal(ctx.embeddings.budget.status(account)?.pause?.until, until);
		assert.equal(ctx.service.getStatus().issue, scenario.issue);
		await delay(30);
		await ctx.service.flush();
		assert.equal(ctx.calls.length, 1, `${scenario.reason} 自动等待与刷新不得触发重试`);
		await ctx.service.resume();
		await ctx.service.flush();
		assert.equal(ctx.calls.length, 1, `${scenario.reason} 带重置时间的暂停不应被手动 resume 跳过`);
		const preserved = ctx.embeddings.budget.status(account);
		assert.equal(preserved?.pause?.reason, scenario.reason);
		assert.equal(preserved?.pause?.until, until);
		const status = ctx.service.getStatus();
		assert.equal(status.issue, scenario.issue);
		assert.ok(status.pending >= 1, '带重置时间的暂停应保留待续工作直到时间到');
	}
});

void test('E: 绑定参数 batch/totalLimit/inputLimit 控制分批与输入截断，后批失败保留已成功向量', async (t) => {
	// 生产适配必须把 target 的分批约束传给服务层。
	const propagation = new ProductionKnowledgeGateway({
		settings: normalizeSettings(null),
		models: {} as ModelService,
		embeddings: {
			target: () => ({
				providerId: 'p', model: 'm', identity: 'id', space: 'space', local: false,
				endpoint: 'https://embed.test/v1', dimensions: 4, batch: 2, inputLimit: 7, totalLimit: 99, restricted: false, label: 'p/m',
			}),
			embed: async () => [],
		} as unknown as EmbeddingService,
	});
	const propagated = propagation.embeddingBinding({ providerId: 'p', model: 'm' });
	assert.equal(propagated?.batch, 2);
	assert.equal(propagated?.inputLimit, 7);
	assert.equal(propagated?.totalLimit, 99);

	// 服务层按 batch/totalLimit 分批并尊重 inputLimit。
	const limitsCtx = await setupTestService(t, {
		gateway: new FakeKnowledgeGateway({ embeddingBatch: 10, embeddingInputLimit: 4, embeddingTotalLimit: 24 }),
		parseLimits: { maxCharsPerChunk: 60 },
	});
	await writeVaultFile(limitsCtx.root, 'notes/limits.md', '知识库向量苹果香蕉共享实体SQLiteObsidian。');
	await configureService(limitsCtx.service, { limits: fastLimits() });
	await enableAndFlush(limitsCtx.service);
	const buildEmbedCalls = limitsCtx.gateway.embedCalls.filter((call) => !call.query);
	assert.ok(buildEmbedCalls.length > 5, '分批应比单类一次调用更细');
	for (const call of buildEmbedCalls) {
		assert.ok(call.texts.length >= 1 && call.texts.length <= 10);
		for (const text of call.texts) assert.ok(Buffer.byteLength(text, 'utf8') <= 8, '单条输入应受 inputLimit 截断限制');
		if (call.texts.length > 1) {
			const totalBytes = call.texts.reduce((sum, text) => sum + Buffer.byteLength(text, 'utf8'), 0);
			assert.ok(totalBytes <= 24, '每批总输入应受 totalLimit 限制');
		}
	}
	const truncated = buildEmbedCalls.some((call) => call.texts.some((text) => text.length < 12));
	assert.ok(truncated, '超长输入应按 inputLimit 截断');

	// 后批失败：此前已成功批次的向量必须已持久保存，重试只补齐缺失向量。
	const failCtx = await setupTestService(t, {
		gateway: new FakeKnowledgeGateway({ embeddingBatch: 2 }),
		maxAttempts: 1,
		parseLimits: { maxCharsPerChunk: 10 },
	});
	const failPath = 'notes/batches.md';
	await writeVaultFile(failCtx.root, failPath, '第一段知识库。\n\n第二段苹果。\n\n第三段香蕉。');
	failCtx.gateway.embedFailure = (call) => (call.index === 1 ? new Error('second batch failed') : undefined);
	await configureService(failCtx.service, { limits: fastLimits() });
	await enableAndFlush(failCtx.service);
	const chunks = failCtx.service.getFileDetail(failPath).chunks;
	assert.ok(chunks.length >= 3, '样本应产生至少 3 个片段');
	const partial = failCtx.service.getFileDetail(failPath);
	assert.equal(partial.document.status, 'partial');
	const originalStatus = partial.vectorStatus.find((item) => item.kind === 'original')!;
	assert.equal(originalStatus.present, 2, '第一批 2 条向量应保留');
	assert.equal(originalStatus.missing.length, chunks.length - 2);
	assert.ok(partial.vectorStatus.reduce((sum, item) => sum + item.present, 0) >= 2);
	failCtx.gateway.resetCounters();
	delete failCtx.gateway.embedFailure;
	await failCtx.service.retryDocument(failPath);
	await failCtx.service.flush();
	const repaired = failCtx.service.getFileDetail(failPath);
	assert.equal(repaired.document.status, 'indexed');
	assert.equal(failCtx.gateway.completeCalls.length, 0, '重试不应重新提炼');
	assert.ok(failCtx.gateway.embedCalls.length > 0);
	assert.ok(repaired.vectorStatus.every((item) => item.missing.length === 0 && item.present === item.expected));
});

void test('建库、快速检索和深度检索共用一个月额度和请求频率，分类明细重启后仍与合计一致', async (t) => {
	const budgetClock = manualClock();
	const budget = await setupTestService(t, budgetClock);
	await writeVaultFile(budget.root, 'notes/m0.md', '预算文档零 苹果 知识库。');
	await writeVaultFile(budget.root, 'notes/m1.md', '预算文档一 香蕉 知识库。');
	budget.gateway.completeHandler = (request, context) => ({
		content: context.defaultContent,
		usage: request.purpose === 'extract' ? { inputTokens: 1000, outputTokens: 1000 } : { inputTokens: 30, outputTokens: 20 },
	});
	await configureService(budget.service, { deepModel: DEEP_MODEL, limits: fastLimits({ concurrency: 1, monthlyTokens: 2800 }) });
	await enableAndFlush(budget.service);
	assert.equal(budget.service.getStatus().issue, 'budget');
	const buildUsedBefore = budget.service.getStatus().usage.monthUsed;
	budget.gateway.resetCounters();
	const fastResult = await searchText(budget.service, '预算文档零 苹果');
	assert.equal(fastResult.status, 'ok');
	const deepResult = await budget.service.search({ query: '预算文档零 苹果', mode: 'deep', limit: 5 });
	assert.equal(deepResult.status, 'ok');
	assert.ok(budget.gateway.embedCalls.some((call) => call.query), '前台检索应正常发嵌入请求');
	assert.ok(budget.gateway.completeCalls.some((call) => call.purpose === 'query-entities'), '剩余额度仍可供输入较短的前台请求使用');
	const after = budget.service.getStatus();
	assert.ok(after.usage.monthUsed > buildUsedBefore && after.usage.monthUsed <= 2800);
	const { total, initial, incremental, query, deep } = after.usage.month;
	assert.equal(after.usage.monthUsed, total.inputTokens + total.outputTokens);
	assert.equal(after.usage.monthUsed, [initial, incremental, query, deep].reduce((sum, row) => sum + row.inputTokens + row.outputTokens, 0));
	assert.equal(after.usage.monthReserved, 0);
	assert.ok(after.usage.month.query.calls > 0);
	assert.ok(after.usage.month.deep.calls > 0);
	assert.equal(after.issue, 'budget');

	await budget.service.updateConfig({ limits: fastLimits({ monthlyTokens: after.usage.monthUsed }) });
	budget.service.dispose();
	const reopened = await openKnowledgeService({
		vaultRoot: budget.root, gateway: budget.gateway, deviceId: TEST_DEVICE_ID, now: budgetClock.now, sleep: budgetClock.sleep,
	});
	assert.equal(reopened.status, 'ready');
	t.after(() => reopened.service.dispose());
	assert.deepEqual(reopened.service.getUsageSummary().month, after.usage.month);
	assert.equal(reopened.service.getUsageSummary().monthUsed, after.usage.monthUsed);
	budget.gateway.resetCounters();
	await searchText(reopened.service, '预算文档零 苹果');
	await reopened.service.search({ query: '预算文档零 苹果', mode: 'deep', limit: 5 });
	assert.equal(budget.gateway.embedCalls.length + budget.gateway.completeCalls.length, 0, '额度用完后，前台也不得继续发送');

	const clock = manualClock();
	const rate = await setupTestService(t, { now: clock.now, sleep: clock.sleep });
	await writeVaultFile(rate.root, 'notes/r.md', '限速队列隔离 知识库 苹果。');
	await configureService(rate.service, { limits: fastLimits({ requestsPerMinute: 1, monthlyTokens: 5_000_000 }) });
	await enableAndFlush(rate.service);
	rate.gateway.resetCounters();
	clock.waits.length = 0;
	const result = await searchText(rate.service, '限速队列隔离');
	assert.equal(result.status, 'ok');
	assert.equal(rate.gateway.embedCalls.length, 1);
	assert.deepEqual(clock.waits, [60_000], '前台查询与上一条后台请求仍须间隔一分钟');
});

void test('E: 深度重排发送前再次核验调用方权限/文档范围/版本，被排除文档不进入重排请求', async (t) => {
	const prepare = async (ctx: TestServiceContext) => {
		await writeVaultFile(ctx.root, 'notes/a.md', '# 阿尔法唯一标题\n\n阿尔法系统 共同关键词 苹果。');
		await writeVaultFile(ctx.root, 'notes/b.md', '# 贝塔唯一标题\n\n贝塔模块 共同关键词 香蕉。');
		await writeVaultFile(ctx.root, 'notes/c.md', '# 伽马唯一标题\n\n普通内容 共同关键词。');
		await configureService(ctx.service, { deepModel: DEEP_MODEL, limits: fastLimits() });
		await enableAndFlush(ctx.service);
		ctx.gateway.resetCounters();
	};

	// 调用方权限在查询嵌入等待期间收窄。
	const accessCtx = await setupTestService(t);
	await prepare(accessCtx);
	const accessGate = deferred();
	let accessEntered = false;
	let allowA = true;
	accessCtx.gateway.onEmbed = async (request, call) => {
		if (call.query) { accessEntered = true; await accessGate.promise; }
	};
	const accessPromise = accessCtx.service.search({
		query: '共同关键词', mode: 'deep', limit: 5,
		access: { canRead: (path) => (path === 'notes/a.md' ? allowA : true) },
	});
	await waitFor(() => accessEntered);
	allowA = false;
	accessGate.resolve();
	const accessResult = await accessPromise;
	assert.equal(accessResult.status, 'ok');
	const accessRerank = accessCtx.gateway.completeCalls.find((call) => call.purpose === 'rerank');
	assert.ok(accessRerank, '其余候选仍应发起重排请求');
	assert.equal(accessRerank.user.includes('阿尔法'), false, '被排除文档的标题和摘要不得进入重排请求');
	assert.equal(accessResult.hits.some((hit) => hit.documentPath === 'notes/a.md'), false);
	accessCtx.gateway.onEmbed = undefined;

	// 服务配置在查询嵌入等待期间排除目录文档（收窄后授权仍有效）。
	const excludeCtx = await setupTestService(t);
	await prepare(excludeCtx);
	const excludeGate = deferred();
	let excludeEntered = false;
	excludeCtx.gateway.onEmbed = async (request, call) => {
		if (call.query) { excludeEntered = true; await excludeGate.promise; }
	};
	const excludePromise = excludeCtx.service.search({ query: '共同关键词', mode: 'deep', limit: 5 });
	await waitFor(() => excludeEntered);
	await excludeCtx.service.excludeFile('notes/a.md');
	assert.equal(excludeCtx.service.getStatus().authorization, 'valid');
	excludeGate.resolve();
	const excludeResult = await excludePromise;
	assert.equal(excludeResult.status, 'ok');
	const excludeRerank = excludeCtx.gateway.completeCalls.find((call) => call.purpose === 'rerank');
	assert.ok(excludeRerank, '收窄后授权仍有效，其余候选应继续重排');
	assert.equal(excludeRerank.user.includes('阿尔法'), false, '被排除文档的标题和摘要不得进入重排请求');
	assert.equal(excludeResult.hits.some((hit) => hit.documentPath === 'notes/a.md'), false);
	excludeCtx.gateway.onEmbed = undefined;

	// 文档版本在等待期间变化，旧标题摘要不得进入重排请求。
	const versionCtx = await setupTestService(t);
	await prepare(versionCtx);
	const versionGate = deferred();
	let versionEntered = false;
	versionCtx.gateway.onEmbed = async (request, call) => {
		if (call.query) { versionEntered = true; await versionGate.promise; }
	};
	const versionPromise = versionCtx.service.search({ query: '共同关键词', mode: 'deep', limit: 5 });
	await waitFor(() => versionEntered);
	await writeVaultFile(versionCtx.root, 'notes/a.md', '# 全新标题\n\n完全改写的内容。');
	versionCtx.service.handleFileEvent({ type: 'modify', path: 'notes/a.md' });
	versionGate.resolve();
	const versionResult = await versionPromise;
	assert.equal(versionResult.status, 'ok');
	const versionRerank = versionCtx.gateway.completeCalls.find((call) => call.purpose === 'rerank');
	assert.ok(versionRerank, '其余候选仍应重排');
	assert.equal(versionRerank.user.includes('阿尔法'), false, '版本已变化的旧标题摘要不得进入重排请求');
	assert.equal(versionResult.hits.some((hit) => hit.documentPath === 'notes/a.md' && hit.text.includes('阿尔法')), false);
	versionCtx.gateway.onEmbed = undefined;
});

import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import type { Workspace } from '../../workspace';
import type { ConversationStore } from '../../../types';
import {
	conversationStore, finishEntry, makeService, messagesEntry, ordinaryMessages, ownerContext, startEntry, tempVault, TEST_OWNER,
} from './fixtures';
import { libraryIdForVault } from '../scope';
import { memoryV2VectorCachePath, memoryV2VectorContentHash, memoryV2VectorKey } from '../quickVectors';
import type { MemoryV2Service } from '../service';
import type { MemoryV2RecipientInput, MemoryV2TaskGrant } from '../types';

const RECIPIENT: MemoryV2RecipientInput = {
	providerId: 'provider-fixture', model: 'model-fixture', protocol: 'openai-completions',
	baseUrl: 'https://model.example/v1', fingerprint: 'fp-fixture',
};

function vaultWorkspace(vault: string): Workspace {
	return { mode: 'vault', path: vault };
}

function agentContext(workspace: Workspace, extra: Record<string, unknown> = {}) {
	return ownerContext({
		entry: 'agent', workspace, conversationId: 'conv-fix4', taskId: 'task-fix4', targetVersion: 'tv-fix4',
		recipient: RECIPIENT, ...extra,
	});
}

async function grantFor(t: TestContext, service: MemoryV2Service, ctx: ReturnType<typeof agentContext>, instruction: string): Promise<MemoryV2TaskGrant> {
	void t;
	const request: Record<string, unknown> = { conversationId: ctx.conversationId!, instruction, refs: [] };
	if (ctx.entry === 'dialog' || ctx.conversationKind === 'dialog') request.conversationKind = 'dialog';
	return service.captureGrant(ctx, {
		request: request as never,
		entry: ctx.entry ?? 'agent',
		capturedBy: 'submit',
		recipient: RECIPIENT,
		...(ctx.workspace ? { workspace: ctx.workspace } : {}),
		...(ctx.taskId ? { taskId: ctx.taskId } : {}),
		...(ctx.targetVersion ? { targetVersion: ctx.targetVersion } : {}),
	});
}

async function seedReceiptConversation(store: ConversationStore, vault: string, conversationId: string, taskId: string, instruction: string): Promise<void> {
	await store.append(conversationId, [
		startEntry(conversationId, taskId, instruction, { workspace: vaultWorkspace(vault) }),
		messagesEntry(taskId, ordinaryMessages(instruction)),
		finishEntry(taskId),
	]);
}

async function writeVectorFile(
	vault: string,
	identity: string,
	dimensions: number,
	rows: { record: { id: string; version: number; scope: { type: string; key: string }; title: string; summary: string; conditions: string; subject?: string; topic?: string; evidenceKind: string }; vector: number[] }[],
	extra: Record<string, unknown> = {},
): Promise<void> {
	const libraryId = await libraryIdForVault(vault);
	const encodedRows = rows.map(({ record, vector }) => ({
		key: memoryV2VectorKey({
			libraryId, scopeType: record.scope.type, scopeKey: record.scope.key,
			recordId: record.id, version: record.version,
			contentHash: memoryV2VectorContentHash(record), identity, dimensions,
		}),
		vector,
	}));
	await mkdir(join(vault, '.scribe-ai', 'memory-v2'), { recursive: true });
	await writeFile(memoryV2VectorCachePath(vault), JSON.stringify({
		version: 1, identity, dimensions, rows: encodedRows, ...extra,
	}), 'utf8');
}

void test('S3-FIX4 1a：依赖外部状态的同步阻塞向量计算与可用性检查提前跳过，不阻塞超过 200ms 且保留文本检索', async t => {
	// (i) 计算函数引用外部配置中的 400ms 耗时及调用计数。
	const vault = await tempVault(t);
	const externalConfig = { delayMs: 400 };
	let embedCalls = 0;
	const service = makeService(t, vault, {
		quick: {
			optionalTimeoutMs: 200,
			embedder: {
				identity: () => 'ext-sync-bge/v1',
				dimensions: () => 4,
				available: async () => true,
				embed: async () => {
					embedCalls += 1;
					const end = performance.now() + externalConfig.delayMs;
					while (performance.now() < end) { /* 模拟引用外部配置的同步阻塞 */ }
					return [new Float32Array([1, 0, 0, 0])];
				},
			},
		},
	});
	const ctx = agentContext(vaultWorkspace(vault), { conversationId: 'conv-fix4-ext', taskId: 'task-fix4-ext', targetVersion: 'tv-fix4-ext' });
	await service.updateLibrarySettings(ctx, { masterEnabled: true, recallBudgetTokens: 20_000, recallLimit: 10 });
	const vecOnly = await service.createRecord(ctx, { summary: '纯向量目标条目：归档前核对密封章。', conditions: '', scopeType: 'workspace' });
	const textMatch = await service.createRecord(ctx, { summary: '防火巡检文本条目：核对灭火器压力。', conditions: '', scopeType: 'workspace' });
	await writeVectorFile(vault, 'ext-sync-bge/v1', 4, [{ record: vecOnly.record, vector: [1, 0, 0, 0] }]);
	const instruction = '防火巡检 灭火器 压力';
	const grant = await grantFor(t, service, ctx, instruction);
	const cache: { queryVector?: Float32Array; queryVectorAttempted?: boolean; queryVectorSpace?: string } = {};
	const started = performance.now();
	const result = await service.quickPrepare(ctx, { instruction, grant, cache });
	const elapsed = performance.now() - started;
	process.stdout.write(`S3-FIX4 external_sync_embed_wall_ms=${elapsed.toFixed(2)} status=${result.diagnostics.vector} calls=${embedCalls}\n`);
	assert.ok(elapsed < 190, `依赖外部状态的同步阻塞计算不得阻塞主请求超过 200ms，实际 ${elapsed.toFixed(2)}ms`);
	assert.equal(embedCalls, 0, '无法安全隔离的外部闭包计算应提前跳过，不得退回主线程执行');
	assert.equal(result.diagnostics.vector, 'skipped', '无法安全隔离时应明确提前跳过向量分支');
	assert.equal(cache.queryVector, undefined);
	assert.ok(result.recallCards.some(card => card.recordId === textMatch.record.id), '跳过向量分支后正常文本检索必须保留');
	assert.equal(result.recallCards.some(card => card.recordId === vecOnly.record.id), false);

	// (ii) 可用性检查依赖外部配置同步耗时 400ms：同样提前跳过，不阻塞超过 200ms。
	const availVault = await tempVault(t);
	let availCalls = 0;
	const availService = makeService(t, availVault, {
		quick: {
			optionalTimeoutMs: 200,
			embedder: {
				identity: () => 'ext-avail-bge/v1',
				dimensions: () => 4,
				available: () => {
					availCalls += 1;
					const end = performance.now() + externalConfig.delayMs;
					while (performance.now() < end) { /* 模拟依赖外部状态的慢可用性检查 */ }
					return true;
				},
				embed: async () => [new Float32Array([1, 0, 0, 0])],
			},
		},
	});
	const availCtx = agentContext(vaultWorkspace(availVault), { conversationId: 'conv-fix4-avail-ext', taskId: 'task-fix4-avail-ext', targetVersion: 'tv-fix4-avail-ext' });
	await availService.updateLibrarySettings(availCtx, { masterEnabled: true, recallBudgetTokens: 20_000, recallLimit: 10 });
	const availVec = await availService.createRecord(availCtx, { summary: '可用性阻塞向量条目：校验密封章。', conditions: '', scopeType: 'workspace' });
	const availText = await availService.createRecord(availCtx, { summary: '消防水压文本条目：核对阀门状态。', conditions: '', scopeType: 'workspace' });
	await writeVectorFile(availVault, 'ext-avail-bge/v1', 4, [{ record: availVec.record, vector: [1, 0, 0, 0] }]);
	const availGrant = await grantFor(t, availService, availCtx, '消防水压 阀门状态');
	const availStart = performance.now();
	const availResult = await availService.quickPrepare(availCtx, { instruction: '消防水压 阀门状态', grant: availGrant, cache: {} });
	const availElapsed = performance.now() - availStart;
	process.stdout.write(`S3-FIX4 external_sync_available_wall_ms=${availElapsed.toFixed(2)} status=${availResult.diagnostics.vector} calls=${availCalls}\n`);
	assert.ok(availElapsed < 190, `依赖外部状态的慢可用性检查不得阻塞超过 200ms，实际 ${availElapsed.toFixed(2)}ms`);
	assert.equal(availCalls, 0, '无法安全隔离的可用性检查应提前跳过');
	assert.equal(availResult.diagnostics.vector, 'skipped');
	assert.ok(availResult.recallCards.some(card => card.recordId === availText.record.id), '文本检索必须保留');
});

void test('S3-FIX4 1b：自包含同步 400ms 可用性检查受共同截止时间控制；取消不触发计算；纯函数正常模型保留', async t => {
	// (i) 自包含同步耗时 400ms 的可用性检查：在独立线程中执行，200ms 到期立即中止降级。
	const vault = await tempVault(t);
	const service = makeService(t, vault, {
		quick: {
			optionalTimeoutMs: 200,
			embedder: {
				identity: () => 'sync-avail-bge/v1',
				dimensions: () => 4,
				available: () => {
					const end = performance.now() + 400;
					while (performance.now() < end) { /* 自包含同步耗时可用性检查 */ }
					return true;
				},
				embed: async () => [new Float32Array([1, 0, 0, 0])],
			},
		},
	});
	const ctx = agentContext(vaultWorkspace(vault), { conversationId: 'conv-fix4-avail-sync', taskId: 'task-fix4-avail-sync', targetVersion: 'tv-fix4-avail-sync' });
	await service.updateLibrarySettings(ctx, { masterEnabled: true, recallBudgetTokens: 20_000, recallLimit: 10 });
	const vecTarget = await service.createRecord(ctx, { summary: '纯向量可用性目标：归档前双人签字。', conditions: '', scopeType: 'workspace' });
	const textTarget = await service.createRecord(ctx, { summary: '应急照明文本条目：检查蓄电池电量。', conditions: '', scopeType: 'workspace' });
	await writeVectorFile(vault, 'sync-avail-bge/v1', 4, [{ record: vecTarget.record, vector: [1, 0, 0, 0] }]);
	const grant = await grantFor(t, service, ctx, '应急照明 蓄电池');
	const cache: { queryVector?: Float32Array; queryVectorAttempted?: boolean; queryVectorSpace?: string } = {};
	const started = performance.now();
	const timed = await service.quickPrepare(ctx, { instruction: '应急照明 蓄电池', grant, cache });
	const elapsed = performance.now() - started;
	process.stdout.write(`S3-FIX4 sync_available_wall_ms=${elapsed.toFixed(2)} status=${timed.diagnostics.vector}\n`);
	assert.equal(timed.diagnostics.vector, 'timeout', '自包含慢可用性检查跨过共同截止时间必须超时降级');
	assert.ok(elapsed < 270, `同步慢可用性检查不得卡到 400ms，实际墙钟 ${elapsed.toFixed(2)}ms`);
	assert.equal(cache.queryVector, undefined);
	assert.ok(timed.recallCards.some(card => card.recordId === textTarget.record.id), '文本检索结果保留');
	assert.equal(timed.recallCards.some(card => card.recordId === vecTarget.record.id), false, '超时向量结果不得进入召回');

	// (ii) 自包含同步慢可用性检查期间提前取消：立即中止且墙钟短于截止时间。
	const controller = new AbortController();
	const cancelStarted = performance.now();
	const pending = service.quickPrepare(ctx, { instruction: '应急照明 蓄电池', grant, cache: {}, signal: controller.signal });
	await sleep(30);
	controller.abort();
	const cancelled = await pending;
	const cancelElapsed = performance.now() - cancelStarted;
	process.stdout.write(`S3-FIX4 sync_available_cancel_wall_ms=${cancelElapsed.toFixed(2)} status=${cancelled.diagnostics.vector}\n`);
	assert.ok(cancelElapsed < 170, `取消应立即打断慢可用性检查，实际 ${cancelElapsed.toFixed(2)}ms`);
	assert.notEqual(cancelled.diagnostics.vector, 'used');

	// (iii) 正常纯自包含快速模型：在独立线程中正常工作并返回向量召回，不以一律拒绝替代合法功能。
	const okVault = await tempVault(t);
	const okService = makeService(t, okVault, {
		quick: {
			optionalTimeoutMs: 1_500,
			embedder: {
				identity: () => 'ok-pure-bge/v1',
				dimensions: () => 4,
				available: async () => true,
				embed: async () => [new Float32Array([1, 0, 0, 0])],
			},
		},
	});
	const okCtx = agentContext(vaultWorkspace(okVault), { conversationId: 'conv-fix4-ok', taskId: 'task-fix4-ok', targetVersion: 'tv-fix4-ok' });
	await okService.updateLibrarySettings(okCtx, { masterEnabled: true, recallBudgetTokens: 20_000, recallLimit: 10 });
	const okVec = await okService.createRecord(okCtx, { summary: '合法本机模型语义目标：复核密封胶圈。', conditions: '', scopeType: 'workspace' });
	await writeVectorFile(okVault, 'ok-pure-bge/v1', 4, [{ record: okVec.record, vector: [1, 0, 0, 0] }]);
	const okGrant = await grantFor(t, okService, okCtx, '完全无关的新词面问题');
	const okResult = await okService.quickPrepare(okCtx, { instruction: '完全无关的新词面问题', grant: okGrant, cache: {} });
	assert.equal(okResult.diagnostics.vector, 'used', '正常自包含模型必须继续工作');
	assert.ok(okResult.recallCards.some(card => card.recordId === okVec.record.id), '正常模型语义召回必须保留');
});

void test('S3-FIX4 1c：隔离能力缺失时大索引与非隔离计算不退回主线程同步执行，提前跳过并保留文本检索', async t => {
	const vault = await tempVault(t);
	const service = makeService(t, vault, {
		quick: {
			optionalTimeoutMs: 200,
			embedder: {
				identity: () => 'no-worker-bge/v1',
				dimensions: () => 4,
				available: async () => true,
				embed: async () => {
					const end = performance.now() + 400;
					while (performance.now() < end) { /* 若退回主线程则会同步阻塞 400ms */ }
					return [new Float32Array([1, 0, 0, 0])];
				},
			},
		},
	});
	const ctx = agentContext(vaultWorkspace(vault), { conversationId: 'conv-fix4-noworker', taskId: 'task-fix4-noworker', targetVersion: 'tv-fix4-noworker' });
	await service.updateLibrarySettings(ctx, { masterEnabled: true, recallBudgetTokens: 20_000, recallLimit: 10 });
	const vecTarget = await service.createRecord(ctx, { summary: '大索引语义目标：归档前核对钢印。', conditions: '', scopeType: 'workspace' });
	const textTarget = await service.createRecord(ctx, { summary: '大索引降级文本条目：检查防火门闭门器。', conditions: '', scopeType: 'workspace' });
	await writeVectorFile(vault, 'no-worker-bge/v1', 4, [{ record: vecTarget.record, vector: [1, 0, 0, 0] }], {
		padding: 'x'.repeat(256 * 1024),
	});
	const grant = await grantFor(t, service, ctx, '防火门 闭门器');

	// 模拟不具备独立线程能力：拦截 node:worker_threads 加载。
	const req = createRequire(join(process.cwd(), 'package.json'));
	const nodeModule = req('node:module') as { _load: (...args: unknown[]) => unknown };
	const originalLoad = nodeModule._load;
	nodeModule._load = function patchedLoad(request: unknown, ...rest: unknown[]) {
		if (request === 'node:worker_threads' || request === 'worker_threads') {
			throw new Error('worker_threads unavailable in fixture');
		}
		return originalLoad.call(this, request, ...rest);
	};
	t.after(() => { nodeModule._load = originalLoad; });

	// (i) 大索引在无独立线程能力时不得退回主线程同步解析。
	const bigStart = performance.now();
	const bigResult = await service.quickPrepare(ctx, { instruction: '防火门 闭门器', grant, cache: {} });
	const bigElapsed = performance.now() - bigStart;
	process.stdout.write(`S3-FIX4 no_worker_large_index_wall_ms=${bigElapsed.toFixed(2)} status=${bigResult.diagnostics.vector}\n`);
	assert.equal(bigResult.diagnostics.vector, 'skipped', '不具备独立线程能力时大索引不得退回同步解析，应提前跳过');
	assert.ok(bigElapsed < 180, `大索引隔离缺失跳过应极快返回，实际 ${bigElapsed.toFixed(2)}ms`);
	assert.ok(bigResult.recallCards.some(card => card.recordId === textTarget.record.id), '大索引跳过后文本检索必须保留');
	assert.equal(bigResult.recallCards.some(card => card.recordId === vecTarget.record.id), false);

	// (ii) 小索引 + 自包含 400ms 同步计算在无独立线程能力时同样不得退回主线程执行。
	await writeVectorFile(vault, 'no-worker-bge/v1', 4, [{ record: vecTarget.record, vector: [1, 0, 0, 0] }]);
	const smallStart = performance.now();
	const smallResult = await service.quickPrepare(ctx, { instruction: '防火门 闭门器', grant, cache: {} });
	const smallElapsed = performance.now() - smallStart;
	process.stdout.write(`S3-FIX4 no_worker_embed_wall_ms=${smallElapsed.toFixed(2)} status=${smallResult.diagnostics.vector}\n`);
	assert.equal(smallResult.diagnostics.vector, 'skipped', '隔离能力缺失时非隔离计算应提前跳过，不退回主线程同步阻塞');
	assert.ok(smallElapsed < 180, `隔离能力缺失跳过不得阻塞 400ms，实际 ${smallElapsed.toFixed(2)}ms`);
	assert.ok(smallResult.recallCards.some(card => card.recordId === textTarget.record.id));

	// (iii) 显式无独立线程加载器 + 正常恢复独立线程后大索引仍可正常解析并使用。
	nodeModule._load = originalLoad;
	await writeVectorFile(vault, 'no-worker-bge/v1', 4, [{ record: vecTarget.record, vector: [1, 0, 0, 0] }], {
		padding: 'x'.repeat(256 * 1024),
	});
	const noLoaderService = makeService(t, vault, {
		quick: {
			optionalTimeoutMs: 200,
			loadWorker: () => undefined,
			embedder: {
				identity: () => 'no-worker-bge/v1',
				dimensions: () => 4,
				isolated: true,
				available: async () => true,
				embed: async () => [new Float32Array([1, 0, 0, 0])],
			},
		},
	});
	const noLoaderResult = await noLoaderService.quickPrepare(ctx, { instruction: '防火门 闭门器', grant, cache: {} });
	assert.equal(noLoaderResult.diagnostics.vector, 'skipped', '大索引在缺少独立线程能力时不得因 embedder.isolated 退回同步解析');
	assert.ok(noLoaderResult.recallCards.some(card => card.recordId === textTarget.record.id));
	const restoredWorkerService = makeService(t, vault, {
		quick: {
			optionalTimeoutMs: 2_000,
			embedder: {
				identity: () => 'no-worker-bge/v1',
				dimensions: () => 4,
				available: async () => true,
				embed: async () => [new Float32Array([1, 0, 0, 0])],
			},
		},
	});
	const restoredResult = await restoredWorkerService.quickPrepare(ctx, { instruction: '完全无关的新词面问题', grant, cache: {} });
	assert.equal(restoredResult.diagnostics.vector, 'used', '具备独立线程能力时大索引必须能正常隔离解析并使用');
	assert.ok(restoredResult.recallCards.some(card => card.recordId === vecTarget.record.id));
});

void test('S3-FIX4 2：连续多次目标替换清除失效日期、取消词与查询向量影响，不额外调用向量模型且无匹配允许零条', async t => {
	const vault = await tempVault(t);
	const service = makeService(t, vault);
	const workspace = vaultWorkspace(vault);
	const ctx = agentContext(workspace, { conversationId: 'conv-fix4-replace', taskId: 'task-fix4-replace', targetVersion: 'tv-fix4-replace' });
	await service.updateLibrarySettings(ctx, { masterEnabled: true, residentBudgetTokens: 20_000, recallBudgetTokens: 20_000, recallLimit: 10 });

	const meeting1 = await service.createRecord(ctx, {
		summary: '2024年02月01日会议记录：核对首日议程。', conditions: '', subject: '会议记录', scopeType: 'workspace', eventDate: '2024-02-01',
	});
	const meeting2 = await service.createRecord(ctx, {
		summary: '2024年02月02日会议记录：核对次日决议。', conditions: '', subject: '会议记录', scopeType: 'workspace', eventDate: '2024-02-02',
	});
	const fireSafety = await service.createRecord(ctx, {
		summary: '楼房防火规范：核查消防通道与喷淋系统。', conditions: '', subject: '楼房防火', scopeType: 'workspace',
	});
	const exitDoor = await service.createRecord(ctx, {
		summary: '楼房防火疏散门补充：保持常闭锁闭完好。', conditions: '', subject: '疏散门', scopeType: 'workspace',
	});

	const instruction = '2024年02月01日的会议记录';
	const grant = await grantFor(t, service, ctx, instruction);

	// 1. 首查 2 月 1 日会议。
	const first = await service.quickPrepare(ctx, { instruction, grant });
	assert.deepEqual(first.recallCards.map(card => card.recordId), [meeting1.record.id]);

	// 2. 第一次替换：改为 2 月 2 日会议。
	const step2Steers = ['目标改为2024年02月02日的会议记录'];
	const second = await service.quickPrepare(ctx, {
		instruction, steeringTexts: step2Steers, grant,
		previous: { selection: first.selection!, deltaTexts: ['目标改为2024年02月02日的会议记录'] },
	});
	assert.deepEqual(second.recallCards.map(card => card.recordId), [meeting2.record.id]);

	// 3. 第二次替换（带日期转无日期）：再插话“目标改为楼房防火”。
	const step3Steers = ['目标改为2024年02月02日的会议记录', '目标改为楼房防火'];
	const third = await service.quickPrepare(ctx, {
		instruction, steeringTexts: step3Steers, grant,
		previous: { selection: second.selection!, deltaTexts: ['目标改为楼房防火'] },
	});
	assert.ok(third.recallCards.some(card => card.recordId === fireSafety.record.id),
		`连续替换从带日期转无日期必须命中楼房防火记录，实际：${JSON.stringify(third.recallCards.map(c => c.text))}`);
	assert.equal(third.recallCards.some(card => card.recordId === meeting2.record.id), false, '不得残留旧 2 月 2 日会议');
	assert.equal(third.recallCards.some(card => card.recordId === meeting1.record.id), false, '不得残留旧 2 月 1 日会议');

	// 4. 最新有效目标之后的适用补充仍生效，且不继承已失效旧日期。
	const step4Steers = ['目标改为2024年02月02日的会议记录', '目标改为楼房防火', '再补充看疏散门'];
	const fourth = await service.quickPrepare(ctx, {
		instruction, steeringTexts: step4Steers, grant,
		previous: { selection: third.selection!, deltaTexts: ['再补充看疏散门'] },
	});
	assert.ok(fourth.recallCards.some(card => card.recordId === fireSafety.record.id));
	assert.ok(fourth.recallCards.some(card => card.recordId === exitDoor.record.id), '最新目标之后的补充条件必须生效');
	assert.equal(fourth.recallCards.some(card => card.recordId === meeting2.record.id), false);

	// 5. 先取消“防火”改为会议，再改回“目标改为楼房防火”：失效取消词必须清除。
	const clearCancelSteers = ['取消防火，改为2024年02月02日的会议记录', '目标改为楼房防火'];
	const clearedCancel = await service.quickPrepare(ctx, {
		instruction, steeringTexts: clearCancelSteers, grant,
		previous: { selection: second.selection!, deltaTexts: ['目标改为楼房防火'] },
	});
	assert.ok(clearedCancel.recallCards.some(card => card.recordId === fireSafety.record.id),
		'后续目标替换必须清除前一次替换遗留的失效取消词');

	// 6. 连续替换到无匹配的新目标：允许零条，不得回退返回旧会议。
	const zeroSteers = ['目标改为2024年02月02日的会议记录', '目标改为全新无匹配声学器件'];
	const zeroResult = await service.quickPrepare(ctx, {
		instruction, steeringTexts: zeroSteers, grant,
		previous: { selection: second.selection!, deltaTexts: ['目标改为全新无匹配声学器件'] },
	});
	assert.equal(zeroResult.recallCards.length, 0, '新目标无匹配时允许零条，不得残留旧目标');

	// 7. 已有匹配向量时，先问“复查短文”，插话“目标改为机械工程”，清除旧查询向量影响且不额外调用向量模型。
	const vecVault = await tempVault(t);
	let vecEmbedCalls = 0;
	const vecService = makeService(t, vecVault, {
		quick: {
			optionalTimeoutMs: 1_000,
			embedder: {
				identity: () => 'replace-vec/v1',
				dimensions: () => 4,
				isolated: true,
				available: async () => true,
				embed: async () => {
					vecEmbedCalls += 1;
					return [new Float32Array([1, 0, 0, 0])];
				},
			},
		},
	});
	const vecCtx = agentContext(vaultWorkspace(vecVault), { conversationId: 'conv-fix4-vec-replace', taskId: 'task-fix4-vec-replace', targetVersion: 'tv-fix4-vec-replace' });
	await vecService.updateLibrarySettings(vecCtx, { masterEnabled: true, recallBudgetTokens: 20_000, recallLimit: 10 });
	const essay = await vecService.createRecord(vecCtx, {
		summary: '段落复核提示：核对修辞衔接与字数。', conditions: '', subject: '旧短文', scopeType: 'workspace',
	});
	const mech = await vecService.createRecord(vecCtx, {
		summary: '机械工程规范：校验齿轮公差与热处理硬度。', conditions: '', subject: '机械工程', scopeType: 'workspace',
	});
	await writeVectorFile(vecVault, 'replace-vec/v1', 4, [
		{ record: essay.record, vector: [1, 0, 0, 0] },
		{ record: mech.record, vector: [0, 1, 0, 0] },
	]);
	const vecGrant = await grantFor(t, vecService, vecCtx, '复查短文');
	const cache: { queryVector?: Float32Array; queryVectorAttempted?: boolean; queryVectorSpace?: string } = {};
	const initial = await vecService.quickPrepare(vecCtx, { instruction: '复查短文', grant: vecGrant, cache });
	assert.equal(vecEmbedCalls, 1, '首问计算一次查询向量');
	assert.equal(initial.diagnostics.vector, 'used');
	assert.ok(initial.recallCards.some(card => card.recordId === essay.record.id), '首问通过向量命中短文记录');

	const switched = await vecService.quickPrepare(vecCtx, {
		instruction: '复查短文', steeringTexts: ['目标改为机械工程'], grant: vecGrant, cache,
		previous: { selection: initial.selection!, deltaTexts: ['目标改为机械工程'] },
	});
	assert.equal(vecEmbedCalls, 1, '目标替换不得额外调用向量模型');
	assert.equal(switched.recallCards.some(card => card.recordId === essay.record.id), false,
		'目标改为机械工程后不得沿用初次查询向量送达旧短文');
	assert.ok(switched.recallCards.some(card => card.recordId === mech.record.id), '应按新目标文本召回机械工程');

	// 替换到完全无匹配的新目标：仍不额外调用向量模型且返回 0 条。
	const switchedZero = await vecService.quickPrepare(vecCtx, {
		instruction: '复查短文', steeringTexts: ['目标改为机械工程', '目标改为完全不存在的极地天文台'], grant: vecGrant, cache,
		previous: { selection: switched.selection!, deltaTexts: ['目标改为完全不存在的极地天文台'] },
	});
	assert.equal(vecEmbedCalls, 1, '连续替换仍不得额外调用向量模型');
	assert.equal(switchedZero.recallCards.length, 0, '无匹配新目标必须返回 0 条且不回退旧短文');
});

void test('S3-FIX4 3：第二次异步来源回调中新建冲突关系，准备、派发复核与恢复均立即剔除原条目', async t => {
	const vault = await tempVault(t);
	const workspace = vaultWorkspace(vault);
	const store = conversationStore(vault);
	const conversationId = 'conv-fix4-conflict';
	const taskId = 'task-fix4-conflict';
	await seedReceiptConversation(store, vault, conversationId, taskId, '执行虚构验证并记录已验证经验');
	let service: MemoryV2Service;
	let calls = 0;
	let armConflict = false;
	let expId = '';
	let rivalId = '';
	const ctx = agentContext(workspace, { conversationId, taskId, targetVersion: 'tv-fix4-conflict' });
	service = makeService(t, vault, {
		conversations: store,
		authorizeSource: async () => {
			calls += 1;
			if (armConflict && calls === 2) {
				armConflict = false;
				await service.addRelation(ctx, { fromId: expId, toId: rivalId, kind: 'conflict' });
			}
			return { allowed: true };
		},
	});
	await service.updateLibrarySettings({ actor: TEST_OWNER }, { masterEnabled: true, recallBudgetTokens: 20_000, recallLimit: 10 });
	const receipt = await service.createSource(ctx, { kind: 'receipt', conversationId, taskId, callId: 'call-1' });
	const makePair = async (label: string) => {
		const exp = await service.createRecord(ctx, {
			summary: `冲突回调经验${label}：发布检查仅保留方案甲。`, kind: 'experience', evidenceKind: 'verified',
			sourceIds: [receipt.id], scopeType: 'workspace', conditions: '',
		});
		const rival = await service.createRecord(ctx, {
			summary: `冲突回调对端${label}：发布检查仅保留方案乙。`, kind: 'cognition', evidenceKind: 'manual',
			scopeType: 'workspace', conditions: '',
		});
		return { exp: exp.record, rival: rival.record };
	};
	const neutral = await service.createRecord(ctx, {
		summary: '冲突回调无关安全条目：发布检查核对清单。', scopeType: 'workspace', conditions: '',
	});

	// (i) 准备阶段：在第二次来源回调中建立冲突，当次 prepare 即不得返回原条目。
	const pairPrepare = await makePair('准备');
	expId = pairPrepare.exp.id;
	rivalId = pairPrepare.rival.id;
	const prepInstruction = '冲突回调经验准备 核对清单';
	const prepGrant = await grantFor(t, service, ctx, prepInstruction);
	calls = 0;
	armConflict = true;
	const prepared = await service.quickPrepare(ctx, { instruction: prepInstruction, grant: prepGrant });
	assert.equal(prepared.recallCards.some(card => card.recordId === pairPrepare.exp.id), false,
		'准备阶段第二次来源回调新建冲突后不得返回原条目');
	assert.equal(prepared.recallCards.some(card => card.recordId === pairPrepare.rival.id), false,
		'同等保护同范围冲突对端也不得返回');
	assert.ok(prepared.recallCards.some(card => card.recordId === neutral.record.id), '无冲突有效条目应保留');

	// (ii) 派发前复核阶段：先正常选中，再在 quickValidate 的第二次来源回调中新建冲突，复核必须失效。
	const pairValidate = await makePair('派发');
	expId = pairValidate.exp.id;
	rivalId = pairValidate.rival.id;
	const valInstruction = '冲突回调经验派发 核对清单';
	const valGrant = await grantFor(t, service, ctx, valInstruction);
	armConflict = false;
	const beforeVal = await service.quickPrepare(ctx, { instruction: valInstruction, grant: valGrant });
	assert.ok(beforeVal.recallCards.some(card => card.recordId === pairValidate.exp.id), '建立冲突前应能正常选中');
	calls = 0;
	armConflict = true;
	const validation = await service.quickValidate(ctx, { selection: beforeVal.selection!, instruction: valInstruction, grant: valGrant });
	assert.equal(validation.valid, false, '派发前第二次来源回调新建冲突后 quickValidate 必须返回无效');

	// (iii) 恢复阶段：在 quickRestore 的第二次来源回调中新建冲突，恢复结果不得包含原条目。
	const pairRestore = await makePair('恢复');
	expId = pairRestore.exp.id;
	rivalId = pairRestore.rival.id;
	const resInstruction = '冲突回调经验恢复 核对清单';
	const resGrant = await grantFor(t, service, ctx, resInstruction);
	armConflict = false;
	const beforeRestore = await service.quickPrepare(ctx, { instruction: resInstruction, grant: resGrant });
	assert.ok(beforeRestore.recallCards.some(card => card.recordId === pairRestore.exp.id), '建立冲突前应能正常选中');
	calls = 0;
	armConflict = true;
	const restored = await service.quickRestore(ctx, { selection: beforeRestore.selection!, instruction: resInstruction, grant: resGrant });
	assert.equal(restored.recallCards.some(card => card.recordId === pairRestore.exp.id), false,
		'恢复阶段第二次来源回调新建冲突后不得恢复原条目');
	assert.ok(restored.recallCards.some(card => card.recordId === neutral.record.id), '恢复阶段无冲突有效条目应保留');
});

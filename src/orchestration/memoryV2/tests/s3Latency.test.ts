import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import type { Workspace } from '../../workspace';
import { makeService, ownerContext, tempVault } from './fixtures';
import { libraryIdForVault } from '../scope';
import {
	memoryV2VectorCachePath, memoryV2VectorContentHash, memoryV2VectorKey,
} from '../quickVectors';
import type { MemoryV2Context } from '../types';

function vaultWorkspace(vault: string): Workspace {
	return { mode: 'vault', path: vault };
}

function percentile(values: number[], ratio: number): number {
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * ratio) - 1))] ?? 0;
}

const RECIPIENT = {
	providerId: 'provider-fixture', model: 'model-fixture', protocol: 'openai-completions',
	baseUrl: 'https://model.example/v1', fingerprint: 'fp-fixture',
};

void test('S3-LATENCY 1：冷/热本地检索延迟、预算与安全降级路径及 200ms 可选分支上限', async t => {
	const vault = await tempVault(t);
	const service = makeService(t, vault);
	const baseCtx = ownerContext({ entry: 'agent', workspace: vaultWorkspace(vault), conversationId: 'latency-setup', taskId: 'setup', targetVersion: 'setup', recipient: RECIPIENT });
	await service.updateLibrarySettings(baseCtx, { masterEnabled: true, residentBudgetTokens: 20_000, recallBudgetTokens: 50_000, recallLimit: 10 });
	for (let index = 0; index < 5; index++) {
		await service.createRecord(baseCtx, {
			summary: `性能常驻条目${index + 1}：发布前检查风险并记录结果。`, conditions: '', scopeType: 'workspace',
			pinned: true, confirmations: { pin: true }, kind: 'cognition',
		});
	}
	for (let index = 0; index < 55; index++) {
		await service.createRecord(baseCtx, {
			summary: `性能清单第${String(index + 1).padStart(2, '0')}项：发布前检查清单需要逐项确认风险与回滚计划，保留完整条件与否定要求。`,
			conditions: index % 3 === 0 ? '发布' : '', subject: `对象${index % 7}`, scopeType: 'workspace',
		});
	}
	const contexts: { ctx: MemoryV2Context; grant: Awaited<ReturnType<typeof service.captureGrant>> }[] = [];
	for (let index = 0; index < 24; index++) {
		const ctx = ownerContext({
			entry: 'agent', workspace: vaultWorkspace(vault), conversationId: `latency-cold-${index}`,
			taskId: `task-cold-${index}`, targetVersion: `tv-cold-${index}`, recipient: RECIPIENT,
		});
		const grant = await service.captureGrant(ctx, {
			request: { conversationId: ctx.conversationId!, instruction: '发布前检查清单风险回滚计划', refs: [] }, entry: 'agent', capturedBy: 'submit',
			recipient: RECIPIENT, workspace: ctx.workspace, taskId: ctx.taskId, targetVersion: ctx.targetVersion,
		});
		contexts.push({ ctx, grant });
	}
	const coldTimes: number[] = [];
	const coldSelections = [];
	for (const item of contexts) {
		const started = performance.now();
		const result = await service.quickPrepare(item.ctx, { instruction: '发布前检查清单风险回滚计划', grant: item.grant, cache: {} });
		coldTimes.push(performance.now() - started);
		assert.equal(result.recallCards.length, 10);
		coldSelections.push(result.selection!);
	}
	const hotTimes: number[] = [];
	const cache = {};
	for (let index = 0; index < 24; index++) {
		const item = contexts[index % contexts.length]!;
		const selection = coldSelections[index % coldSelections.length]!;
		const started = performance.now();
		const result = await service.quickPrepare(item.ctx, {
			instruction: '发布前检查清单风险回滚计划', grant: item.grant, cache,
			previous: { selection, deltaTexts: [] },
		});
		hotTimes.push(performance.now() - started);
		assert.equal(result.diagnostics.mode, 'reuse');
	}
	const coldMedian = percentile(coldTimes, 0.5);
	const coldP95 = percentile(coldTimes, 0.95);
	const hotMedian = percentile(hotTimes, 0.5);
	const hotP95 = percentile(hotTimes, 0.95);
	process.stdout.write(`S3-LATENCY cold_median_ms=${coldMedian.toFixed(2)} cold_p95_ms=${coldP95.toFixed(2)} hot_median_ms=${hotMedian.toFixed(2)} hot_p95_ms=${hotP95.toFixed(2)}\n`);
	assert.ok(coldP95 < 150, `冷检索 95 分位应低于 150ms，实际 ${coldP95.toFixed(2)}ms`);
	assert.ok(hotP95 < 150, `热检索 95 分位应低于 150ms，实际 ${hotP95.toFixed(2)}ms`);

	// 安全降级：关闭总开关/撤销读取立即返回空且不检索。
	const deniedStart = performance.now();
	await service.revokeGrant(baseCtx, { grantId: contexts[0]!.grant.id, purposes: ['read'], reason: '延迟降级测试' });
	const denied = await service.quickPrepare(contexts[0]!.ctx, { instruction: '发布前检查清单风险回滚计划', grant: contexts[0]!.grant, cache: {} });
	const deniedMs = performance.now() - deniedStart;
	assert.equal(denied.allowed, false);
	assert.equal(denied.recallCards.length, 0);
	assert.ok(deniedMs < 150, `撤权降级应立即返回，实际 ${deniedMs.toFixed(2)}ms`);

	// 可选向量分支使用默认 200ms 共享上限：迟到/挂起答案不阻塞主请求。
	const target = await service.createRecord(baseCtx, { summary: '向量超时测试目标：归档前必须复核。', conditions: '', scopeType: 'workspace' });
	const identity = 'latency-bge/v1';
	const libraryId = await libraryIdForVault(vault);
	const key = memoryV2VectorKey({
		libraryId, scopeType: 'workspace', scopeKey: target.record.scope.key, recordId: target.record.id,
		version: target.record.version, contentHash: memoryV2VectorContentHash(target.record), identity, dimensions: 4,
	});
	await mkdir(join(vault, '.scribe-ai', 'memory-v2'), { recursive: true });
	await writeFile(memoryV2VectorCachePath(vault), JSON.stringify({ version: 1, identity, dimensions: 4, rows: [{ key, vector: [1, 0, 0, 0] }] }));
	const slowService = makeService(t, vault, {
		quick: { embedder: { identity: () => identity, dimensions: () => 4, embed: () => new Promise<Float32Array[]>(() => {}) } },
	});
	const slowCtx = ownerContext({
		entry: 'agent', workspace: vaultWorkspace(vault), conversationId: 'latency-timeout', taskId: 'task-timeout',
		targetVersion: 'tv-timeout', recipient: RECIPIENT,
	});
	const slowGrant = await slowService.captureGrant(slowCtx, {
		request: { conversationId: slowCtx.conversationId!, instruction: '完全无关的新问题', refs: [] }, entry: 'agent', capturedBy: 'submit',
		recipient: RECIPIENT, workspace: slowCtx.workspace, taskId: slowCtx.taskId, targetVersion: slowCtx.targetVersion,
	});
	const timeoutStarted = performance.now();
	const timed = await slowService.quickPrepare(slowCtx, { instruction: '完全无关的新问题', grant: slowGrant, cache: {} });
	const timeoutMs = performance.now() - timeoutStarted;
	process.stdout.write(`S3-LATENCY optional_vector_timeout_ms=${timeoutMs.toFixed(2)} status=${timed.diagnostics.vector}\n`);
	assert.equal(timed.diagnostics.vector, 'timeout');
	assert.ok(timeoutMs >= 180 && timeoutMs < 450, `可选向量分支应在 200ms 上限附近返回，实际 ${timeoutMs.toFixed(2)}ms`);
	assert.equal(timed.recallCards.length, 0, '超时后保持零条而不注入无关内容');
});
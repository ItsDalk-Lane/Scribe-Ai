import assert from 'node:assert/strict';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import type { ModelResponse, ModelService } from '../../../types';
import type { EmbeddingService } from '../../semantic/backend';
import { normalizeSettings } from '../../settings/defaults';
import { createProductionKnowledgeGateway, estimateTextTokens, openKnowledgeDatabase, openKnowledgeService } from '../index';
import { KnowledgeRequestPacer } from '../requestPacer';
import { loadNodeSqlite } from '../sqlite';
import {
	configureService, enableAndFlush, EXTRACT_MODEL, FakeKnowledgeGateway, manualClock, setupTestService, TEST_DEVICE_ID, writeVaultFile,
} from './serviceHelpers';

function latch() {
	let release!: () => void;
	const wait = new Promise<void>(resolve => { release = resolve; });
	return { release, wait };
}

const address = 'https://models.test/v1';
const limits = { concurrency: 1, requestsPerMinute: 600, monthlyTokens: 50_000 };

async function meteredBuild(t: TestContext, send: ModelService['send'], monthlyTokens = limits.monthlyTokens, maxAttempts = 2) {
	const settings = normalizeSettings(null);
	settings.customProviders[EXTRACT_MODEL.providerId] = { label: 'Stub', baseUrl: address, protocol: 'openai-completions' };
	settings.providerModels[EXTRACT_MODEL.providerId] = [EXTRACT_MODEL.model];
	const models = {
		modelType: () => 'text',
		modelConnection: () => ({ api: 'openai-completions', source: 'configured', baseUrl: address }),
		send,
	} as unknown as ModelService;
	const production = createProductionKnowledgeGateway({ settings, models, embeddings: {} as EmbeddingService });
	const gateway = new FakeKnowledgeGateway();
	gateway.complete = request => production.complete(request);
	gateway.completionBinding = choice => production.completionBinding(choice);
	// 让原文向量化单独实报 12，检查模型计费不受降级路径干扰。
	gateway.onEmbed = request => request.onUsage?.({ count: request.texts.length, tokens: 12 });
	const { root, service } = await setupTestService(t, { gateway, maxAttempts });
	await writeVaultFile(root, 'notes/source.md', '一段知识库提炼样本。');
	await configureService(service, { limits: { ...limits, monthlyTokens } });
	await enableAndFlush(service);
	const usage = service.getUsageSummary();
	assert.equal(usage.monthReserved, 0);
	assert.equal(usage.monthUsed, usage.month.total.inputTokens + usage.month.total.outputTokens);
	service.dispose();
	const opened = await openKnowledgeDatabase({ vaultRoot: root });
	assert.equal(opened.status, 'ready');
	try {
		const records = opened.database.listUsage();
		assert.equal(records.reduce((sum, row) => sum + row.inputTokens + row.outputTokens, 0), usage.monthUsed);
		return { usage, extracts: records.filter(row => row.stage.endsWith(':extract')) };
	} finally { opened.database.close(); }
}

void test('正式适配器每次失败重试各结算一次，长度截止和收到回执后断流均保留实报消耗', async t => {
	let attempts = 0;
	const { usage, extracts } = await meteredBuild(t, async (request, report) => {
		await request.onDispatch?.(address, ++attempts);
		const reportedUsage = { prompt: 200, output: 1600, total: 1800 };
		report?.({ reportedUsage: { prompt: 200, output: 500 }, usageStatus: 'provisional' });
		report?.({ reportedUsage, usageStatus: 'final', cost: 0.03 });
		if (attempts === 2) throw new Error('interrupted after receipt');
		return { content: 'incomplete', toolCalls: [], stopReason: 'limit', reportedUsage } as unknown as ModelResponse;
	});
	assert.equal(attempts, 2);
	assert.equal(extracts.length, 2);
	for (const row of extracts) {
		assert.deepEqual([row.inputTokens, row.outputTokens, row.calls], [200, 1600, 1]);
		assert.equal(row.metadata.incomplete, true);
		assert.equal(row.metadata.estimated, undefined);
		assert.equal(row.metadata.cost, 0.03);
	}
	assert.equal(usage.monthUsed, 3600 + 12);
});

void test('结果附带最终统计时，较早的流式估算不能盖过最终实报', async t => {
	const { extracts } = await meteredBuild(t, async (request, report) => {
		await request.onDispatch?.(address, 1);
		report?.({ reportedUsage: { prompt: 100, output: 3, total: 103 },
			estimatedUsage: { output: 12, total: 112 }, usageStatus: 'provisional' });
		return { content: 'incomplete', toolCalls: [], stopReason: 'limit', usageStatus: 'final',
			reportedUsage: { prompt: 100, output: 800, total: 900 } } as unknown as ModelResponse;
	}, limits.monthlyTokens, 1);
	assert.equal(extracts.length, 1);
	assert.deepEqual([extracts[0]!.inputTokens, extracts[0]!.outputTokens], [100, 800]);
	assert.equal(extracts[0]!.metadata.estimated, undefined);
});

void test('失败请求消耗超过剩余可重试额度时，阻止第二次提炼', async t => {
	let attempts = 0;
	const { extracts } = await meteredBuild(t, async (request, report) => {
		await request.onDispatch?.(address, ++attempts);
		report?.({ reportedUsage: { input: 1100, cacheRead: 100, cacheWrite: 50, output: 1500 } });
		throw new Error('interrupted');
	}, 2800);
	assert.equal(attempts, 1);
	assert.equal(extracts.length, 1);
	assert.equal(extracts[0]!.inputTokens, 1250);
	assert.equal(extracts[0]!.outputTokens, 1500);
});

void test('已发出但无最终回执时标记估算，未发出且没有回执的本地错误不计入用量', async t => {
	let attempts = 0;
	let maximum = 0;
	const { usage, extracts } = await meteredBuild(t, async (request, report) => {
		if (++attempts === 1) throw new Error('local validation');
		maximum = request.maxTokens!;
		await request.onDispatch?.(address, attempts);
		report?.({ reportedUsage: {}, estimatedUsage: { prompt: 120, total: 120 }, usageStatus: 'provisional' });
		throw new Error('no final receipt');
	});
	assert.equal(attempts, 2);
	assert.equal(extracts.length, 1);
	assert.equal(extracts[0]!.inputTokens, 120);
	assert.equal(extracts[0]!.outputTokens, maximum);
	assert.equal(extracts[0]!.metadata.estimated, true);
	assert.equal(usage.month.initial.estimatedCalls, 1);
	assert.equal(usage.allTime.total.estimatedCalls, 1);
});

void test('发送时完整预留允许的输出，多篇文档并发时不能重复使用余额', async t => {
	const { root, service, gateway } = await setupTestService(t);
	await writeVaultFile(root, 'notes/a.md', '并发输入甲。');
	await writeVaultFile(root, 'notes/b.md', '并发输入乙。');
	const cap = 1650;
	const captures: Array<{ reserved: number; expected: number; maximum: number; used: number }> = [];
	gateway.onComplete = async request => {
		const usage = service.getUsageSummary();
		captures.push({ reserved: usage.monthReserved, expected: estimateTextTokens(request.system + request.user) + request.maxTokens,
			maximum: request.maxTokens, used: usage.monthUsed });
		await nextTurn();
	};
	gateway.completeHandler = (_request, context) => ({ content: context.defaultContent, usage: { inputTokens: 80, outputTokens: 40 } });
	await configureService(service, { limits: { ...limits, monthlyTokens: cap, concurrency: 2 } });
	await enableAndFlush(service);
	assert.equal(captures.length, 2);
	for (const snapshot of captures) {
		assert.ok(snapshot.maximum >= 512 && snapshot.maximum < 1600);
		assert.equal(snapshot.reserved, snapshot.expected);
		assert.equal(snapshot.reserved + snapshot.used, cap);
	}
	assert.equal(service.getUsageSummary().monthReserved, 0);
	assert.ok(service.getUsageSummary().monthUsed <= cap);
});

void test('跨月返回按预留月结算，新月份的预留不会变成负数或多放行请求', async t => {
	let now = new Date(2026, 0, 25).getTime();
	const { root, service, gateway } = await setupTestService(t, { now: () => now, sleep: async ms => { now += ms; } });
	await writeVaultFile(root, 'notes/a.md', '苹果知识库测试。');
	await configureService(service, { limits });
	await enableAndFlush(service);
	now = new Date(2026, 1, 25).getTime();
	await service.updateConfig({ limits: { ...limits, monthlyTokens: 1000 } });
	gateway.resetCounters();
	const sent = latch(), finish = latch();
	gateway.onEmbed = async request => {
		request.onDispatch?.();
		if (gateway.embedCalls.length === 1) {
			sent.release();
			await finish.wait;
		}
		request.onUsage?.({ tokens: gateway.embedCalls.length === 1 ? 700 : 800, count: 1 });
	};
	const previous = service.search({ mode: 'fast', query: 'a'.repeat(1400) });
	await Promise.race([sent.wait, previous]);
	try {
		assert.equal(service.getUsageSummary().monthReserved, 700);
		now = new Date(2026, 2, 1).getTime();
		assert.equal(service.getUsageSummary().monthReserved, 0);
	} finally { finish.release(); }
	await previous;
	const after = service.getUsageSummary();
	assert.equal(after.monthUsed, 0);
	assert.equal(after.monthReserved, 0);
	assert.equal(after.allTime.query.inputTokens, 700);
	await service.search({ mode: 'fast', query: 'b'.repeat(1600) });
	await service.search({ mode: 'fast', query: 'c'.repeat(600) });
	assert.equal(gateway.embedCalls.length, 2);
	assert.equal(service.getUsageSummary().monthUsed, 800);
	assert.equal(service.getUsageSummary().monthReserved, 0);
});

void test('后台等待期间新到的前台检索优先，取消排队不占用下一个请求时间', async () => {
	const clock = manualClock(), waiting = latch(), resume = latch();
	const pacer = new KnowledgeRequestPacer(() => 1, clock.now, async (ms, signal) => {
		waiting.release();
		await resume.wait;
		await clock.sleep(ms, signal);
	});
	const signal = new AbortController().signal;
	const cancelled = new AbortController();
	const order: string[] = [];
	await pacer.acquire(false, signal);
	const background = pacer.acquire(false, signal).then(() => order.push('build'));
	await waiting.wait;
	const aborted = pacer.acquire(true, cancelled.signal);
	const foreground = pacer.acquire(true, signal).then(() => order.push('query'));
	cancelled.abort();
	await assert.rejects(aborted, { name: 'AbortError' });
	resume.release();
	await Promise.all([background, foreground]);
	assert.deepEqual(order, ['query', 'build']);
	assert.deepEqual(clock.waits, [60_000, 60_000]);
});

void test('请求已发出但尚无回执，另一实例能读到估算并遵守限额，回执到达后同一行更新为实报', async t => {
	let now = new Date(2026, 0, 20).getTime();
	const clock = { now: () => now, sleep: async (ms: number) => { now += ms; } };
	const { root, service, gateway } = await setupTestService(t, clock);
	await writeVaultFile(root, 'notes/source.md', '核对账单。');
	await configureService(service, { limits });
	await enableAndFlush(service);
	now = new Date(2026, 1, 1).getTime();
	await service.updateConfig({ limits: { ...limits, monthlyTokens: 1000 } });
	gateway.resetCounters();
	const sent = latch(), finish = latch();
	gateway.onEmbed = async request => {
		request.onDispatch?.();
		request.onDispatch?.();
		if (gateway.embedCalls.length === 1) {
			sent.release();
			await finish.wait;
		}
		request.onUsage?.({ count: 1, tokens: 50 });
	};
	const pending = service.search({ mode: 'fast', query: 'a'.repeat(1400) });
	await Promise.race([sent.wait, pending]);
	t.after(() => finish.release());
	const live = service.getUsageSummary();
	assert.deepEqual([live.monthUsed, live.monthReserved, live.month.total.calls], [0, 700, 0]);
	const reopened = await openKnowledgeService({ vaultRoot: root, gateway, deviceId: TEST_DEVICE_ID, ...clock });
	assert.equal(reopened.status, 'ready');
	const second = reopened.service;
	t.after(() => second.dispose());
	try {
		await second.start();
		const restored = second.getUsageSummary();
		assert.deepEqual([restored.monthUsed, restored.monthReserved, restored.month.total.estimatedCalls], [700, 0, 1]);
		await second.search({ mode: 'fast', query: 'b'.repeat(800) });
		assert.equal(gateway.embedCalls.length, 1);
	} finally { finish.release(); }
	await pending;
	assert.deepEqual(second.getUsageSummary().month, service.getUsageSummary().month);
	assert.equal(second.getUsageSummary().monthUsed, 50);
	assert.equal(second.getUsageSummary().month.total.estimatedCalls, undefined);
	await second.search({ mode: 'fast', query: 'b'.repeat(800) });
	assert.equal(gateway.embedCalls.length, 2);
	const settled = service.getUsageSummary();
	assert.equal(settled.monthUsed, 100);
	assert.equal(settled.month.total.calls, 2);
	assert.deepEqual(second.getUsageSummary().month, settled.month);
});

void test('写回用量失败只重试保存，阻止继续发送，恢复后实报不会叠加在估算上', async t => {
	const { root, service, gateway } = await setupTestService(t);
	await writeVaultFile(root, 'notes/source.md', '模拟临时存储失败。');
	await configureService(service, { limits });
	await enableAndFlush(service);
	const before = service.getUsageSummary().monthUsed;
	gateway.resetCounters();
	gateway.onEmbed = request => {
		request.onDispatch?.();
		request.onUsage?.({ count: 1, tokens: 80 });
	};
	const Sqlite = await loadNodeSqlite();
	assert.ok(Sqlite);
	const db = new Sqlite.DatabaseSync(join(root, '.scribe-ai', 'knowledge', 'knowledge.sqlite'));
	try {
		db.exec("CREATE TRIGGER reject_usage BEFORE UPDATE ON usage_records BEGIN SELECT RAISE(ABORT, 'temporary'); END;");
		await service.search({ mode: 'fast', query: '存储失败' });
		assert.equal(service.getStatus().issue, 'accounting');
		assert.equal(service.getUsageSummary().monthUsed, before + 80);
		await service.search({ mode: 'fast', query: '暂时无法保存' });
		await assert.rejects(service.resume(), /未能保存/u);
		assert.equal(gateway.embedCalls.length, 1);
		db.exec('DROP TRIGGER reject_usage');
		await service.resume();
		assert.equal(service.getStatus().issue, undefined);
		assert.equal(gateway.embedCalls.length, 1);
		assert.equal(service.getUsageSummary().monthUsed, before + 80);
		assert.equal(service.getUsageSummary().month.query.calls, 1);
		assert.equal(db.prepare("SELECT COUNT(*) AS n FROM usage_records WHERE stage LIKE 'query:%'").get()?.n, 1);
	} finally { db.close(); }
});

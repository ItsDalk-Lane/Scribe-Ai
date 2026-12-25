import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, realpath, rm, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { Transport, ModelConnection, ScribeSettings } from '../../types';
import { embeddingPolicy, goEmbeddingModels, goEndpoint, permitsIndexing } from '../../communication/embeddingPolicy';
import { checkEmbeddingResponse, EmbeddingPause, EmbeddingHttpError } from '../../communication/embeddingLimits';
import { providerEmbeddings } from '../../communication/embeddings';
import { normalizeSettings } from '../settings/defaults';
import { EmbeddingBudget } from '../semantic/embeddingBudget';
import { openCache, prepareCache } from '../semantic/storage';

const api = 'https://example.test/v1';
const signal = new AbortController().signal;
const noCheck = () => {};
const limits = { monthlyTokens: 100, requestsPerMinute: 600 };

void test('套餐权限按入口和真实地址判定，旧授权失效，Go 仅限三种官方模型', () => {
	for (const provider of ['qwen-token-plan-individual-cn', 'qwen-token-plan', 'bailian-token-plan', 'bailian-coding-plan',
		'volcengine-agent-plan', 'volcengine-coding-plan', 'xiaomi-token-plan-ams', 'minimax-m-plan-cn', 'zai-coding-cn', 'zai',
		'github-copilot', 'openai-codex', 'kimi-coding', 'radius', 'meta', 'some-new-token-plan', 'vercel-token-pass']) {
		assert.equal(permitsIndexing(embeddingPolicy(provider, 'text-embedding-v4', api)), false, provider);
	}
	for (const address of ['https://ark.cn-beijing.volces.com/api/plan/v3','https://token-plan.maas.qwencloudapi.com/compatible-mode/v1',
		'https://open.bigmodel.cn/api/coding/paas/v4', goEndpoint]) {
		assert.equal(permitsIndexing(embeddingPolicy('custom', 'text-embedding-v4', address)), false);
	}
	for (const model of goEmbeddingModels) assert.equal(embeddingPolicy('opencode-go', model, goEndpoint), 'go');
	assert.equal(embeddingPolicy('future-provider', 'unknown', api), 'unknown');
	assert.equal(embeddingPolicy('opencode-go', 'unknown', goEndpoint), 'restricted');
	assert.equal(embeddingPolicy('opencode-go', goEmbeddingModels[0]!, api), 'restricted');
	assert.equal(embeddingPolicy('other', 'm', 'http://127.0.0.1:1234/v1'), 'local');
	assert.equal(embeddingPolicy('bailian-payg', 'text-embedding-v4', api), 'api');
	const settings = normalizeSettings(JSON.parse('{"modelOverrides":{"volcengine-agent-plan":{"m":{"type":"embedding","embedding":{"allowIndexing":true,"batchSize":1}}}}}') as ScribeSettings);
	assert.deepEqual(settings.modelOverrides['volcengine-agent-plan']?.m?.embedding, { batchSize: 1 });
});

void test('配额不足、欠费、限流和权限拒绝分别处理，避免错误正文进入日志', async () => {
	await assert.rejects(checkEmbeddingResponse(new Response(null, { status: 402 })), { reason: 'quota' });
	await assert.rejects(checkEmbeddingResponse(Response.json({ error: { code: 'QuotaExceeded' } }, { status: 429 })), { reason: 'quota' });
	await assert.rejects(checkEmbeddingResponse(Response.json({ error: { code: 'insufficient_quota', message: 'private' } }, { status: 429 })),
		{ reason: 'quota', message: 'quota' });
	const time = Date.now();
	await assert.rejects(checkEmbeddingResponse(new Response(null, { status: 429, headers: { 'retry-after': '75' } })),
		(e: unknown) => e instanceof EmbeddingPause && e.reason === 'rate-limit' && e.until! >= time + 75000);
	await assert.rejects(checkEmbeddingResponse(new Response(null, { status: 403 })), EmbeddingHttpError);
});

void test('嵌入限速从交给发送方起算，预留耗时不抵扣间隔，发送方实报的较晚时间优先', async t => {
	const budget = new EmbeddingBudget(() => limits);
	let now = Date.UTC(2026, 0, 15);
	t.mock.method(Date, 'now', () => now);
	for (const reported of [false, true]) {
		const account = reported ? 'reported' : 'fallback';
		const ready = now + 200;
		await budget.control(account)(['text'], signal, () => {
			if (budget.status(account)?.estimated) now = ready;
		}, async meter => {
			assert.equal(now, ready);
			meter.dispatched = true;
			if (reported) meter.sentAt = now + 50;
			now += 500;
		});
		assert.equal(budget.status(account)?.last, ready + (reported ? 50 : 0));
	}
});

void test('一个凭据限速、串行预留、独立凭据互不影响，按实际用量结算并跨进程状态恢复', async t => {
	const root = await realpath(await mkdtemp(join(tmpdir(), 'scribe-budget-')));
	t.after(() => rm(root, { recursive: true, force: true }));
	await mkdir(join(root, '.scribe-ai'), { mode: 0o700 });
	const disk = { root, scope: 'device' };
	const budget = new EmbeddingBudget(() => limits, disk);
	const control = budget.control('private-key-name');
	const events: number[] = [];
	const run = () => control(['abc'], signal, noCheck, async meter => {
		events.push(Date.now());
		meter.dispatched = true;
		meter.tokens = 50;
	});
	await Promise.all([run(), run()]);
	assert.equal(events.length, 2);
	assert.ok(events[1]! - events[0]! >= 75);
	await assert.rejects(run(), { reason: 'budget' });
	await budget.control('other')(['foo'], signal, noCheck, async meter => { meter.dispatched = true; });
	assert.equal(budget.status('other')?.estimated, 7);
	const restored = new EmbeddingBudget(() => limits, disk);
	await assert.rejects(restored.control('private-key-name')(['abc'], signal, noCheck, async () => assert.fail()), { reason: 'budget' });
	assert.equal(restored.status('private-key-name')?.tokens, 100);
	const dir = await openCache(root, disk.scope);
	for (const file of (await readdir(dir)).filter(path => path.startsWith('budget-'))) {
		assert.doesNotMatch(await readFile(join(dir, file), 'utf8'), /private-key-name|abc|foo/u);
	}
});

void test('Go 对每个物理批次查询额度，任一窗口用尽均阻止发送，无订阅或缺失用量均不回退', async () => {
	const budget = new EmbeddingBudget(() => limits);
	const control = budget.control('go');
	const connection: ModelConnection = { api: 'openai-completions', baseUrl: goEndpoint.replace('/embeddings', ''), source: 'configured' };
	const input = { providerId: 'opencode-go', model: 'qwen3-embedding-8b', input: ['first','second'], signal, query: false, control };
	const credentials = { read: async () => ({ type: 'api_key' as const, key: 'fixture' }) };
	const reset = Date.now() + 100_000;
	const used = { percent: 100, status: 'rate-limited', resetsAt: new Date(reset).toISOString() };
	const ok = { percent: 45, status: 'ok' };
	let gets = 0, posts = 0;
	const transport: Transport['fetch'] = async (url, init) => {
		const req = new Request(url, init);
		assert.equal(req.headers.get('authorization'), 'Bearer fixture');
		assert.equal(req.redirect, 'error');
		if (req.method === 'GET') {
			assert.equal(req.url, 'https://opencode.ai/inference/go/v1/usage');
			assert.equal(req.body, null);
			return Response.json({ usage: { rolling: ok, weekly: ++gets === 1 ? ok : used, monthly: ok } });
		}
		posts++;
		assert.equal(req.url, goEndpoint);
		assert.deepEqual((await req.json() as { input: string[] }).input, ['first']);
		return Response.json({ data: [{ index: 0, embedding: [1, 2] }], usage: { prompt_tokens: 3 } });
	};
	const call = () => providerEmbeddings(input, connection, credentials, transport, { batchSize: 1 });
	await assert.rejects(call(), { reason: 'quota', until: reset });
	await budget.retry('go');
	await assert.rejects(call(), { reason: 'quota' });
	assert.equal(gets, 2);
	assert.equal(posts, 1);
	assert.equal(budget.status('go')?.go?.weekly, 100);
	assert.equal(budget.status('go')?.tokens, 3);
	for (const status of [200,403]) {
		await assert.rejects(providerEmbeddings({ ...input, control: undefined }, connection, credentials, async (_url, init) => {
			assert.equal(init?.method, 'GET');
			return Response.json({}, { status });
		}), status === 200 ? EmbeddingPause : EmbeddingHttpError);
	}
});

void test('同一向量空间重建中断应选择未发布的新一代，保留已完成批次', async t => {
	const root = await realpath(await mkdtemp(join(tmpdir(), 'scribe-rebuild-')));
	t.after(() => rm(root, { recursive: true, force: true }));
	await mkdir(join(root, '.scribe-ai'), { mode: 0o700 });
	const dir = await openCache(root, 'device');
	const keep = new Set(['doc']);
	const prepare = (rebuild: boolean) => prepareCache(dir, 'notes', 'space', rebuild, keep, () => true);
	const original = await prepare(false);
	await original.table.write('doc', 'space', [{ hash: 'old', vector: new Float32Array([1, 0]) }], () => true);
	const next = await prepare(true);
	await next.table.write('doc', 'space', [{ hash: 'new', vector: new Float32Array([0, 1]) }], () => true);
	const resumed = await prepare(false);
	assert.equal((await resumed.table.read('doc', 'space'))[0]?.hash, 'new');
	await resumed.publish();
});

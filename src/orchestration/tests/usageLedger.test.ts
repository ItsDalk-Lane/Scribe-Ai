import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { isUsageRecord, openUsageLedger, usageMonthFile, usageRecord, type UsageRecord } from '../storage/usageLedger';
import type { ModelUsageEvent } from '../../types';

const entry = (at: number, extra: Partial<UsageRecord> = {}): UsageRecord =>
	({ at, providerId: 'p', model: 'm', kind: 'main', total: 100, ...extra });

void test('a usage record keeps reported totals, adds cache use to a bare input count and falls back to estimates', () => {
	const base: ModelUsageEvent = { at: 1, providerId: 'p', model: 'm', kind: 'main', receipt: {} };
	assert.deepEqual(usageRecord({ ...base, receipt: { reportedUsage: { prompt: 12, cacheRead: 8, cacheWrite: 2, output: 3, total: 15 }, cost: 0.5 } }),
		{ at: 1, providerId: 'p', model: 'm', kind: 'main', prompt: 12, cacheRead: 8, cacheWrite: 2, output: 3, total: 15, cost: 0.5 });
	// Anthropic 等协议报告的输入数不含缓存读写部分，也没有合计。
	assert.deepEqual(usageRecord({ ...base, receipt: { reportedUsage: { input: 2, cacheRead: 8, cacheWrite: 2, output: 3 } } }),
		{ at: 1, providerId: 'p', model: 'm', kind: 'main', prompt: 12, cacheRead: 8, cacheWrite: 2, output: 3, total: 15 });
	// 服务商没有回执时，通信层给出提示词估算，并以它作为合计。
	assert.deepEqual(usageRecord({ ...base, receipt: { estimatedUsage: { prompt: 40, total: 40 } } }), { at: 1, providerId: 'p', model: 'm', kind: 'main', total: 40 });
	assert.deepEqual(usageRecord({ ...base, kind: 'summary', receipt: { reportedUsage: { output: 3 }, estimatedUsage: { prompt: 10, output: 4 } } }),
		{ at: 1, providerId: 'p', model: 'm', kind: 'summary', output: 4, total: 14 });
	assert.deepEqual(usageRecord({ ...base, receipt: {} }), { at: 1, providerId: 'p', model: 'm', kind: 'main', total: undefined });
});

async function temporary(t: { after: (run: () => unknown) => unknown }) {
	const root = await realpath(await mkdtemp(join(tmpdir(), 'scribe-usage-ledger-')));
	t.after(() => rm(root, { recursive: true, force: true }));
	return root;
}

void test('usage ledger appends one line per request into monthly files and restores them in time order', async (t) => {
	const root = await temporary(t);
	const ledger = openUsageLedger(join(root, 'usage'));
	assert.equal(ledger.firstAt(), undefined);
	// 创建时不访问磁盘，首次写入才建立目录。
	assert.deepEqual(await readdir(root), []);
	const early = new Date(2026, 0, 2, 0, 5).getTime();
	const late = new Date(2026, 11, 31, 23, 59).getTime();
	const summary = entry(early, { kind: 'summary', prompt: 50, output: 50, cacheRead: 40 });
	await Promise.all([ledger.record(entry(late)), ledger.record(summary)]);
	assert.deepEqual((await readdir(join(root, 'usage'))).sort(), ['2026-01.jsonl', '2026-12.jsonl']);
	assert.equal(await readFile(join(root, 'usage', usageMonthFile(early)), 'utf8'), JSON.stringify(summary) + '\n');

	let notified = 0;
	const unsubscribe = ledger.subscribe(() => { notified++; });
	const latest = entry(late + 60_000);
	await ledger.record(latest);
	await ledger.record(entry(late + 120_000));
	unsubscribe();
	assert.equal(notified, 2);

	const restored = openUsageLedger(join(root, 'usage'));
	assert.deepEqual(await restored.load(), [summary, entry(late), latest, entry(late + 120_000)]);
	assert.equal(restored.firstAt(), early);
});

void test('usage ledger skips blank, unparsable and malformed lines instead of failing the whole ledger', async (t) => {
	const root = await temporary(t);
	await mkdir(join(root, 'usage'));
	const at = new Date(2026, 11, 3, 8, 30).getTime();
	const valid = entry(at);
	const malformed = [
		JSON.stringify({ ...valid, kind: 'unknown' }),
		JSON.stringify({ ...valid, total: -1 }),
		JSON.stringify({ ...valid, output: 'many' }),
		JSON.stringify({ ...valid, at: 0 }),
		JSON.stringify({ ...valid, model: '' }),
	];
	await writeFile(join(root, 'usage', '2026-12.jsonl'), [
		JSON.stringify(valid), '', '{broken', ...malformed,
	].join('\n') + '\n{"at":1,"providerId":"p","model":"m","kind":"main","tot');
	await writeFile(join(root, 'usage', 'notes.txt'), 'not a ledger month');
	const ledger = openUsageLedger(join(root, 'usage'));
	assert.deepEqual(await ledger.load(), [valid]);
	assert.equal(ledger.firstAt(), at);
	assert.equal(isUsageRecord(valid), true);
	assert.equal(isUsageRecord(malformed.map((line) => JSON.parse(line) as unknown).at(0)), false);

	// 强制退出留下的半行在下次追加前被截掉，新记录不会接在半行后面；文件其余内容保持不变。
	const next = entry(at + 60_000, { kind: 'review' });
	const before = await readFile(join(root, 'usage', '2026-12.jsonl'), 'utf8');
	await ledger.record(next);
	const after = await readFile(join(root, 'usage', '2026-12.jsonl'), 'utf8');
	assert.equal(after, before.slice(0, before.lastIndexOf('\n') + 1) + JSON.stringify(next) + '\n');
	assert.equal(after.includes('{"at":1,"providerId":"p","model":"m","kind":"main","tot'), false);
	assert.deepEqual(await openUsageLedger(join(root, 'usage')).load(), [valid, next]);
});

void test('usage ledger truncates an unterminated tail even when no complete line precedes it', async (t) => {
	const root = await temporary(t);
	await mkdir(join(root, 'usage'));
	await writeFile(join(root, 'usage', '2026-12.jsonl'), '{"at":1,"providerId":"p","model":"m","kind":"mai');
	const ledger = openUsageLedger(join(root, 'usage'));
	const only = entry(new Date(2026, 11, 5).getTime());
	await ledger.record(only);
	assert.equal(await readFile(join(root, 'usage', '2026-12.jsonl'), 'utf8'), JSON.stringify(only) + '\n');
	assert.deepEqual(await ledger.load(), [only]);
});

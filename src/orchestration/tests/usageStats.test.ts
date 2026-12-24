import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { UsageRecord } from '../storage/usageLedger';
import { summarizeUsage, usageChartKind, usageDayKey, usageDaySpan, usageProviders } from '../usageStats';
import { resolveUsageRange, usageSelectionWindow, type UsageRangeState } from '../usageRange';

const at = (day: number, hour = 0, minute = 0) => new Date(2026, 11, day, hour, minute).getTime();
const record = (time: number, total?: number, extra: Partial<UsageRecord> = {}): UsageRecord =>
	({ at: time, providerId: 'p', model: 'm', kind: 'main', ...(total !== undefined && { total }), ...extra });
const range = (preset: UsageRangeState['preset'], extra: Partial<UsageRangeState> = {}): UsageRangeState =>
	({ preset, start: 0, end: 0, followNow: false, ...extra });

const records = [
	record(at(1, 10), 999),
	record(at(2, 23), 5000, { providerId: 'q', prompt: 5000, cacheRead: 5000 }),
	record(at(3, 10), 1000, { prompt: 1000, cacheRead: 900 }),
	record(at(3, 11), 3000, { prompt: 2000, cacheRead: 1000 }),
	record(at(3, 12)),
	record(at(3, 13), 7000, { model: 'x', prompt: 1000, cacheRead: 1500 }),
	record(at(4, 10), 888),
];
const window = { start: at(2), end: at(3, 23, 59) };

void test('usage summary totals the window, counts unreported requests and keeps the cache rate paired', () => {
	const summary = summarizeUsage(records, window, 'day');
	assert.equal(summary.requests, 5);
	assert.equal(summary.tokens, 16_000);
	assert.equal(summary.unreported, 1);
	assert.deepEqual([summary.peakTokens, summary.peakDay], [11_000, '2026-12-03']);
	assert.deepEqual([summary.pairedPrompt, summary.pairedCacheRead, summary.cacheRate], [8000, 6900, 0.8625]);
	assert.deepEqual(summary.buckets.map(({ start, end, requests, tokens }) => [start, end, requests, tokens]),
		[[at(2), at(3), 1, 5000], [at(3), at(4), 4, 11_000]]);
	assert.deepEqual(summary.buckets.map(({ prompt, cacheRead }) => [prompt, cacheRead]), [[5000, 5000], [3000, 1900]]);
	// 筛选菜单只统计时间窗口内的请求，不随已选的供应商或模型收窄。
	assert.deepEqual(usageProviders(records, window), { requests: 5, providers: [
		{ providerId: 'p', requests: 4, models: [{ model: 'm', requests: 3 }, { model: 'x', requests: 1 }] },
		{ providerId: 'q', requests: 1, models: [{ model: 'm', requests: 1 }] },
	] });
	assert.deepEqual(usageProviders(records, { start: at(1), end: at(1, 23) }), { requests: 1, providers: [{ providerId: 'p', requests: 1, models: [{ model: 'm', requests: 1 }] }] });
});

void test('usage summary narrows by provider and model and drops the cache rate without a pair', () => {
	const provider = summarizeUsage(records, { ...window, providerId: 'p' }, 'day');
	assert.deepEqual([provider.requests, provider.tokens, provider.unreported], [4, 11_000, 1]);
	assert.deepEqual([provider.pairedPrompt, provider.pairedCacheRead, provider.cacheRate], [3000, 1900, 1900 / 3000]);
	const model = summarizeUsage(records, { ...window, providerId: 'p', model: 'x' }, 'day');
	assert.deepEqual([model.requests, model.tokens, model.cacheRate, model.peakDay], [1, 7000, undefined, '2026-12-03']);
	assert.equal(summarizeUsage([], window, 'hour').peakDay, '');
});

void test('hourly buckets follow local hours and keep the partial last hour', () => {
	const { buckets } = summarizeUsage(records, { start: at(3), end: at(3, 16, 30) }, 'hour');
	assert.equal(buckets.length, 17);
	assert.deepEqual([buckets[0]!.start, buckets[0]!.end, buckets.at(-1)!.start, buckets.at(-1)!.end], [at(3), at(3, 1), at(3, 16), at(3, 17)]);
	assert.deepEqual(buckets.filter((bucket) => bucket.requests).map(({ start, requests, tokens }) => [start, requests, tokens]),
		[[at(3, 10), 1, 1000], [at(3, 11), 1, 3000], [at(3, 12), 1, 0], [at(3, 13), 1, 7000]]);
});

void test('a rolling 24 hour window spans 25 local hours', () => {
	const resolved = resolveUsageRange(range('24h'), at(3, 16, 30));
	assert.deepEqual(resolved, { start: at(2, 16, 30), end: at(3, 16, 30), granularity: 'hour' });
	assert.equal(summarizeUsage(records, resolved, resolved.granularity).buckets.length, 25);
});

void test('ranges no longer than 24 hours use hourly buckets even across midnight', () => {
	const now = at(3, 16, 30);
	assert.deepEqual(resolveUsageRange(range('today'), now), { start: at(3), end: now, granularity: 'hour' });
	assert.deepEqual(resolveUsageRange(range('30d'), now), { start: new Date(2026, 10, 4).getTime(), end: now, granularity: 'day' });
	assert.deepEqual(resolveUsageRange(range('all'), now, at(1, 9)), { start: at(1), end: now, granularity: 'day' });
	assert.deepEqual(resolveUsageRange(range('all'), now), { start: at(3), end: now, granularity: 'hour' });
	assert.deepEqual(resolveUsageRange(range('custom', { start: at(2, 12), end: 0, followNow: true }), now),
		{ start: at(2, 12), end: now, granularity: 'day' });
	assert.deepEqual(resolveUsageRange(range('custom', { start: at(3, 8), end: at(3, 20) }), now), { start: at(3, 8), end: at(3, 20), granularity: 'hour' });
	assert.deepEqual(resolveUsageRange(range('custom', { start: at(3, 8), end: at(4, 9), followNow: true }), now),
		{ start: at(3, 8), end: now, granularity: 'hour' });
	assert.deepEqual(resolveUsageRange(range('custom', { start: at(2, 23), end: at(3, 6) }), now),
		{ start: at(2, 23), end: at(3, 6), granularity: 'hour' });
});

void test('a heatmap selection keeps the original time cutoffs on its first and last days', () => {
	const partial = { start: at(2, 23), end: at(3, 12) };
	assert.deepEqual(usageSelectionWindow(partial, { start: '2026-12-03', end: '2026-12-02' }), partial);
	const selected = usageSelectionWindow(partial, { start: '2026-12-03', end: '2026-12-03' });
	assert.deepEqual(selected, { start: at(3), end: partial.end });
	assert.equal(summarizeUsage(records, selected, 'day').tokens, 4000);
});

void test('knowledge usage stays separate from conversations, quick actions and completion', () => {
	const summary = summarizeUsage([
		record(at(5), 100, { kind: 'main' }),
		record(at(5), 200, { kind: 'knowledge' }),
		record(at(5), 300, { kind: 'quick-action' }),
		record(at(5), 400, { kind: 'completion' }),
		record(at(5), 500, { kind: 'review' }),
		record(at(5), 600, { kind: 'document' }),
		record(at(5), 700, { kind: 'memory-retro' }),
	], { start: at(5), end: at(5, 23) }, 'day');
	assert.deepEqual({
		conversation: summary.bySource.conversation,
		completion: summary.bySource.completion,
		quickAction: summary.bySource.quickAction,
		knowledge: summary.bySource.knowledge,
		memoryRetro: summary.bySource.memoryRetro,
	}, { conversation: 1200, completion: 400, quickAction: 300, knowledge: 200, memoryRetro: 700 });
	assert.equal(summary.tokens, 2800);
});

void test('the chart switches from bars to the heatmap after 30 days', () => {
	assert.equal(usageDaySpan(at(3), at(3, 23)), 1);
	assert.equal(usageDaySpan(at(1, 12), at(3)), 3);
	assert.equal(usageChartKind({ start: at(3), end: at(3, 16) }), 'bar');
	assert.equal(usageChartKind({ start: new Date(2026, 10, 4).getTime(), end: at(3) }), 'bar');
	assert.equal(usageChartKind({ start: new Date(2026, 10, 3).getTime(), end: at(3) }), 'heatmap');
	assert.equal(usageChartKind(resolveUsageRange(range('all'), at(3), at(1, 9))), 'bar');
	assert.equal(usageDayKey(at(3, 5)), '2026-12-03');
});

void test('preset ranges count calendar days across a daylight saving change', t => {
	const previous = process.env.TZ;
	process.env.TZ = 'America/New_York';
	t.after(() => { if (previous === undefined) delete process.env.TZ; else process.env.TZ = previous; });
	// 2026-03-08 凌晨时钟拨快一小时；第二天往前数 7 天仍是 3 月 3 日零点，而不是 3 月 2 日 23:00。
	const now = new Date(2026, 2, 9, 12).getTime();
	assert.equal(resolveUsageRange(range('7d'), now).start, new Date(2026, 2, 3).getTime());
	assert.equal(usageDaySpan(new Date(2026, 2, 3).getTime(), now), 7);
	const earlier = new Date('2026-11-01T01:15:00-04:00').getTime();
	const later = new Date('2026-11-01T01:15:00-05:00').getTime();
	const autumn = { start: new Date(2026, 10, 1).getTime(), end: new Date(2026, 10, 1, 3).getTime() };
	const { buckets } = summarizeUsage([record(earlier, 5), record(later, 20)], autumn, 'hour');
	assert.equal(buckets.length, 5);
	assert.deepEqual(buckets.map(({ tokens }) => tokens), [0, 5, 20, 0, 0]);
});

void test('a window starting inside the second 1 AM uses that occurrence of the local hour', t => {
	const previous = process.env.TZ;
	process.env.TZ = 'America/New_York';
	t.after(() => { if (previous === undefined) delete process.env.TZ; else process.env.TZ = previous; });
	const first = Date.parse('2026-11-01T01:35:00-04:00');
	const second = Date.parse('2026-11-01T01:35:00-05:00');
	const start = Date.parse('2026-11-01T01:00:00-05:00');
	const end = Date.parse('2026-11-01T02:00:00-05:00');
	const { buckets } = summarizeUsage([record(first, 5), record(second, 20)], { start: second, end }, 'hour');
	assert.deepEqual(buckets.map(b => [b.start, b.tokens]), [[start, 20], [end, 0]]);
});

void test('records on both sides of a half-hour clock change stay in their elapsed-hour interval', t => {
	const previous = process.env.TZ;
	process.env.TZ = 'Australia/Lord_Howe';
	t.after(() => { if (previous === undefined) delete process.env.TZ; else process.env.TZ = previous; });
	const start = Date.parse('2026-04-05T00:00:00+11:00');
	const later = Date.parse('2026-04-05T02:05:00+10:30');
	const end = Date.parse('2026-04-05T02:30:00+10:30');
	const { buckets } = summarizeUsage([record(later, 7), record(end, 9)], { start, end }, 'hour');
	assert.deepEqual(buckets.map(b => b.tokens), [0, 0, 7, 9]);
	assert.ok(buckets[2]!.start <= later && later < buckets[2]!.end);
});

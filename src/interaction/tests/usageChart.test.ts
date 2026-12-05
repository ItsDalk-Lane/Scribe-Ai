import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { UsageRecord } from '../../orchestration/storage/usageLedger';
import { summarizeUsage, usageDayTime } from '../../orchestration/usageStats';
import { axisLabelStep, barAxis, bucketValue, heatLayout, showsAxisLabel, type UsageMetric } from '../usage/usageChart';
import { axisNumber, compactTokens, exactNumber, isClock, localTime, percent } from '../usage/usageFormat';

const at = (day: number, hour = 0, minute = 0) => new Date(2026, 11, day, hour, minute).getTime();
const record = (time: number, total: number): UsageRecord => ({ at: time, providerId: 'p', model: 'm', kind: 'main', total });

void test('token counts stay numeric below ten thousand and then use 万 and 亿, with the exact number a hover away', () => {
	const zh = (value: number) => compactTokens(value, 'zh-CN');
	assert.deepEqual([999, 9_999, 10_000, 12_345, 999_999, 1_234_567, 99_949_999, 99_950_000, 123_456_789, 12_345_678_901].map(zh),
		['999', '9,999', '1 万', '1.23 万', '100 万', '123.5 万', '9995 万', '1 亿', '1.23 亿', '123.5 亿']);
	assert.deepEqual([999_999, 1_000_000, 1_234_567, 999_499_999, 999_500_000].map(value => compactTokens(value, 'en')),
		['999,999', '1M', '1.2M', '999.5M', '1B']);
	assert.deepEqual([compactTokens(10_000, 'zh-TW'), axisNumber(100_000_000, 'zh-TW')], ['1 萬', '1億']);
	assert.equal(exactNumber(12_345_678.4), '12,345,678');
	assert.deepEqual([0, 9_999, 10_000, 123_456_789, 1_234_567_890].map(value => axisNumber(value, 'zh-CN')), ['0', '9,999', '1万', '1.2亿', '12.3亿']);
	assert.equal(percent(0.8625), '86.3%');
	assert.equal(percent(undefined), '—');
});

void test('clock text accepts the 24-hour form only and combines with a day into a local time', () => {
	assert.deepEqual(['9:30', '09:30', '23:59', '00:00'].map(isClock), [true, true, true, true]);
	assert.deepEqual(['24:00', '09:60', '9', 'abc', ''].map(isClock), [false, false, false, false, false]);
	assert.equal(localTime('2026-12-03', '9:05'), new Date(2026, 11, 3, 9, 5).getTime());
	assert.equal(localTime('2026-12-03', 'abc'), undefined);
	assert.equal(localTime('2026-12-3', '09:05'), undefined);
	assert.equal(usageDayTime('2026-12-03'), new Date(2026, 11, 3).getTime());
});

void test('the bar axis rounds integer metrics to whole steps and pins a high cache hit rate to the top of the scale', () => {
	const values = (metric: UsageMetric, buckets: ReturnType<typeof summarizeUsage>['buckets']) => buckets.map(bucket => bucketValue(bucket, metric));
	const daily = summarizeUsage([record(at(1), 7_000), record(at(2), 3), record(at(3), 1)], { start: at(1), end: at(3, 23) }, 'day').buckets;
	assert.deepEqual(barAxis('tokens', values('tokens', daily)), { min: 0, max: 10_000, ticks: [0, 5_000, 10_000] });
	assert.deepEqual(barAxis('requests', values('requests', daily)), { min: 0, max: 2, ticks: [0, 1, 2] });
	assert.deepEqual(barAxis('requests', [1, 3, 1]), { min: 0, max: 4, ticks: [0, 2, 4] });
	assert.deepEqual(barAxis('peak', [null, 0]), { min: 0, max: 20, ticks: [0, 10, 20] });
	const rate = (prompt: number, cacheRead: number) => ({ start: 0, end: 0, requests: 1, tokens: 1, prompt, cacheRead });
	assert.deepEqual(barAxis('cacheRate', [bucketValue(rate(100, 92), 'cacheRate'), bucketValue(rate(100, 96), 'cacheRate')]), { min: 90, max: 100, ticks: [90, 95, 100] });
	assert.deepEqual(barAxis('cacheRate', [bucketValue(rate(100, 40), 'cacheRate'), null]), { min: 0, max: 100, ticks: [0, 50, 100] });
});

void test('bar labels thin out with width while keeping the first and last', () => {
	const shown = (count: number, width: number) => Array.from({ length: count }, (_, index) => index).filter(index => showsAxisLabel(index, count, axisLabelStep(count, width)));
	assert.deepEqual(shown(31, 680), [0, 4, 8, 12, 16, 20, 24, 30]);
	assert.deepEqual(shown(24, 680), [0, 3, 6, 9, 12, 15, 18, 21, 23]);
	assert.deepEqual(shown(30, 380), [0, 6, 12, 18, 24, 29]);
	assert.deepEqual(shown(1, 300), [0]);
});

void test('the heatmap lays out Monday-first weeks, shades by quantile and marks the busiest day', () => {
	const records = Array.from({ length: 40 }, (_, index) => record(at(3, 10) - (39 - index) * 86_400_000, 1_000 * (index + 1)));
	const start = usageDayTime('2026-10-25');
	const end = at(3, 16, 30);
	const summary = summarizeUsage(records, { start, end }, 'day');
	const layout = heatLayout(summary, 'tokens', start, end, 680, () => 'label');
	assert.equal(layout.cells.length, 40);
	// 2026-10-25 是周日：第一格落在第一周的最后一行；12 月 3 日是周四，落在第七周的第四行。
	assert.deepEqual([layout.cells[0]!.week, layout.cells[0]!.row, layout.cells.at(-1)!.week, layout.cells.at(-1)!.row], [0, 6, 6, 3]);
	assert.deepEqual([layout.weeks, layout.cell, layout.step, layout.width, layout.height], [7, 14, 18, 680, 146]);
	// 11 月 1 日在第二周，12 月 1 日在第七周；起始月离 11 月 1 号太近，不单独标注。
	assert.deepEqual(layout.months, [{ x: 36 + 18, label: 'label' }, { x: 36 + 6 * 18, label: 'label' }]);
	const counts = [0, 0, 0, 0, 0];
	for (const cell of layout.cells) counts[cell.level]!++;
	assert.deepEqual(counts, [0, 11, 10, 11, 8]);
	assert.deepEqual(layout.cells.filter(cell => cell.peak).map(cell => cell.day), ['2026-12-03']);

	// 周数多而容器窄时方格缩到最小，图变宽后由容器横向滚动；缓存命中率没有可配对的请求时不着色。
	const yearStart = end - 365 * 86_400_000;
	const year = Array.from({ length: 366 }, (_, index) => record(yearStart + index * 86_400_000, 100));
	const wide = heatLayout(summarizeUsage(year, { start: yearStart, end }, 'day'), 'tokens', yearStart, end, 300, () => 'label');
	assert.ok(wide.weeks > 40);
	assert.equal(wide.cell, 6);
	assert.ok(wide.width > 300);
	const rate = heatLayout(summary, 'cacheRate', start, end, 680, () => 'label');
	assert.equal(rate.cells.every(cell => cell.level === 0), true);
});

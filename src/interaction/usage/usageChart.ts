import { usageDayKey, usageDayStart, type UsageBucket, type UsageSummary } from '../../orchestration/usageStats';

export type UsageMetric = 'tokens' | 'requests' | 'peak' | 'cacheRate';

/** 一个分桶在当前指标下的数值；缓存命中率没有可配对的请求时为空。单日峰值与消耗同值，由图表另行标出最高的一格。 */
export function bucketValue(bucket: UsageBucket, metric: UsageMetric): number | null {
	if (metric === 'requests') return bucket.requests;
	if (metric === 'cacheRate') return bucket.prompt > 0 ? (bucket.cacheRead / bucket.prompt) * 100 : null;
	return bucket.tokens;
}

function niceStep(max: number): number {
	if (max <= 0) return 10;
	// Token 和请求都是整数：刻度不取 2.5 这类会四舍五入失真的小数。
	const raw = Math.max(1, max / 2);
	const exp = 10 ** Math.floor(Math.log10(raw));
	const ratio = raw / exp;
	return (ratio <= 1 ? 1 : ratio <= 2 ? 2 : ratio <= 5 ? 5 : 10) * exp;
}

export interface UsageAxis { min: number; max: number; ticks: number[] }

/** 柱状图的纵轴。缓存命中率集中在高位时贴底缩放，其余指标从 0 起按整齐的刻度取整。 */
export function barAxis(metric: UsageMetric, values: readonly (number | null)[]): UsageAxis {
	if (metric === 'cacheRate') {
		const positive = values.filter((value): value is number => value !== null && value > 0);
		const lowest = positive.length ? Math.min(...positive) : 0;
		if (lowest >= 90) return { min: 90, max: 100, ticks: [90, 95, 100] };
		if (lowest >= 70) return { min: 70, max: 100, ticks: [70, 85, 100] };
		if (lowest >= 50) return { min: 50, max: 100, ticks: [50, 75, 100] };
		return { min: 0, max: 100, ticks: [0, 50, 100] };
	}
	const top = Math.max(0, ...values.filter((value): value is number => value !== null));
	const step = niceStep(top);
	const max = Math.max(step * 2, top === 0 ? 10 : Math.ceil(top / step) * step);
	return { min: 0, max, ticks: [0, max / 2, max] };
}

/** 横轴最多容纳的标签数随宽度变化，其余按步长抽稀。 */
export function axisLabelStep(count: number, width: number): number {
	return Math.max(1, Math.ceil(count / (width < 420 ? 5 : width < 600 ? 7 : 10)));
}

/** 首尾标签始终保留，靠近末尾的标签让位以免重叠。 */
export function showsAxisLabel(index: number, count: number, step: number): boolean {
	if (!(index === 0 || index === count - 1 || index % step === 0)) return false;
	return index === count - 1 || count - 1 - index >= Math.ceil(step * 0.6);
}

export interface HeatCell {
	/** YYYY-MM-DD */
	day: string;
	at: number;
	week: number;
	/** 周一在第一行：0 是周一，6 是周日。 */
	row: number;
	bucket: UsageBucket | undefined;
	/** 0 表示当天没有用量，1 到 4 由浅到深。 */
	level: number;
	/** 是否为整个窗口内消耗最高的一天，与当前指标无关。 */
	peak: boolean;
}

export interface HeatLayout {
	cells: HeatCell[];
	weeks: number;
	/** 方格边长与列间距（含间隔）。 */
	cell: number;
	step: number;
	width: number;
	height: number;
	left: number;
	top: number;
	/** 顶部月份标注的横坐标与文字。 */
	months: { x: number; label: string }[];
}

function addDays(at: number, days: number): number {
	const date = new Date(at);
	return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days).getTime();
}

/** 按周一为首行排成热力图网格；颜色深浅按分位划分，缓存命中率按固定阈值。 */
export function heatLayout(summary: UsageSummary, metric: UsageMetric, start: number, end: number, width: number,
	monthLabel: (at: number) => string): HeatLayout {
	const first = usageDayStart(start);
	const last = usageDayStart(end);
	const monday = (at: number) => (new Date(at).getDay() + 6) % 7;
	const origin = addDays(first, -monday(first));
	const span = Math.round((last - origin) / 86_400_000);
	const weeks = Math.max(1, Math.ceil((span + 1) / 7));
	const byDay = new Map(summary.buckets.map((bucket) => [usageDayKey(bucket.start), bucket]));
	const positive = summary.buckets.map((bucket) => bucketValue(bucket, metric) ?? 0).filter((value) => value > 0).sort((a, b) => a - b);
	const quantile = (share: number) => positive.length ? positive[Math.min(positive.length - 1, Math.floor(positive.length * share))]! : 0;
	const [low, middle, high] = [quantile(0.25), quantile(0.5), quantile(0.78)];
	const level = (value: number) => {
		if (value <= 0) return 0;
		if (metric === 'cacheRate') return value < 78 ? 1 : value < 87 ? 2 : value < 93 ? 3 : 4;
		return value <= low ? 1 : value <= middle ? 2 : value <= high ? 3 : 4;
	};
	const left = 36;
	const top = 20;
	const gap = weeks > 40 ? 3 : 4;
	const cell = Math.max(6, Math.min(14, Math.floor((width - left - (weeks - 1) * gap) / weeks)));
	const step = cell + gap;
	const cells: HeatCell[] = [];
	const starts: { x: number; at: number }[] = [];
	for (let week = 0; week < weeks; week++) {
		for (let row = 0; row < 7; row++) {
			const at = addDays(origin, week * 7 + row);
			if (at < first || at > last) continue;
			const day = usageDayKey(at);
			const bucket = byDay.get(day);
			cells.push({ day, at, week, row, bucket, level: level(bucket ? bucketValue(bucket, metric) ?? 0 : 0), peak: summary.peakDay === day });
			if (new Date(at).getDate() === 1) starts.push({ x: left + week * step, at });
		}
	}
	const months: HeatLayout['months'] = [];
	let lastMonth = '';
	let lastLabelX = Number.NEGATIVE_INFINITY;
	const label = (x: number, at: number) => {
		const date = new Date(at);
		const key = date.getFullYear() + '-' + date.getMonth();
		if (key === lastMonth || x - lastLabelX < 26) return;
		lastMonth = key;
		lastLabelX = x;
		months.push({ x, label: monthLabel(at) });
	};
	// 起始月标在第一列；离它最近的 1 号太近时，让位给真正的月份起点。
	if (!starts[0] || starts[0].x - left >= 26) label(left, first);
	for (const start of starts) label(start.x, start.at);
	return { cells, weeks, cell, step, left, top, months,
		width: Math.max(width, left + weeks * step - gap + 2), height: top + 7 * step - gap + 4 };
}

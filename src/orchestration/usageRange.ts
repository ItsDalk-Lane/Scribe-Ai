import { usageDaySpan, usageDayStart, type UsageGranularity } from './usageStats';

export type UsagePreset = 'today' | '24h' | '7d' | '14d' | '30d' | 'all' | 'custom';

/** 用量页的日期筛选状态。 */
export interface UsageRangeState {
	preset: UsagePreset;
	/** 自定义范围的起止时刻（毫秒）。 */
	start: number;
	end: number;
	/** 结束时刻跟随当前时间。 */
	followNow: boolean;
}

export interface UsageWindow {
	start: number;
	end: number;
	granularity: UsageGranularity;
}

const presetDays = { '7d': 7, '14d': 14, '30d': 30 } as const;

/** 把筛选状态换算成实际统计窗口。firstAt 是账本最早一条记录的时刻，决定「全部」的起点。 */
export function resolveUsageRange(state: UsageRangeState, now: number, firstAt?: number): UsageWindow {
	const today = usageDayStart(now);
	const date = new Date(today);
	switch (state.preset) {
		case 'today':
			return { start: today, end: now, granularity: 'hour' };
		case '24h':
			return { start: now - 86_400_000, end: now, granularity: 'hour' };
		case '7d':
		case '14d':
		case '30d':
			// 按日期字段推进，夏令时增减的一小时不会让起点落到前一天。
			return { start: new Date(date.getFullYear(), date.getMonth(), date.getDate() - (presetDays[state.preset] - 1)).getTime(), end: now, granularity: 'day' };
		case 'all':
			return { start: usageDayStart(firstAt ?? now), end: now, granularity: 'day' };
		case 'custom': {
			const end = state.followNow ? now : state.end;
			const start = Math.min(state.start, end);
			return { start, end, granularity: usageDaySpan(start, end) === 1 ? 'hour' : 'day' };
		}
	}
}

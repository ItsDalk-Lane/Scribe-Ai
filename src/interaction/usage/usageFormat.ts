import type { UiLanguage } from '../uiLanguage';
import type { UsageText } from './usageSettingsText';

const pad = (value: number) => String(value).padStart(2, '0');
const clock = /^([01]?\d|2[0-3]):([0-5]\d)$/u;
const chineseUnits = { 'zh-CN': ['万', '亿'], 'zh-TW': ['萬', '億'] } as const;
const dayKey = /^(\d{4})-(\d{2})-(\d{2})$/u;

/** 千分位分隔的阿拉伯数字。 */
export function exactNumber(value: number): string {
	return Math.round(value).toLocaleString('en-US');
}

function trim(value: number, digits: number): string {
	return Number(value.toFixed(digits)).toString();
}

/**
 * Token 数的简写。中文在一万以内用阿拉伯数字，之上用万和亿；
 * 英文在一百万以内用阿拉伯数字，之上用 M 和 B。
 */
export function compactTokens(value: number, language: UiLanguage): string {
	const rounded = Math.round(value);
	if (language !== 'en') {
		const [wanUnit, yiUnit] = chineseUnits[language];
		if (rounded < 10_000) return exactNumber(rounded);
		// 四舍五入后会进位到“10000 万”的数值直接用亿表示。
		if (rounded < 99_950_000) {
			const wan = rounded / 10_000;
			return trim(wan, wan >= 100 ? 1 : 2) + ' ' + wanUnit;
		}
		const yi = rounded / 100_000_000;
		return trim(yi, yi >= 100 ? 1 : 2) + ' ' + yiUnit;
	}
	if (rounded < 1_000_000) return exactNumber(rounded);
	if (rounded < 999_500_000) return trim(rounded / 1_000_000, 1) + 'M';
	return trim(rounded / 1_000_000_000, 1) + 'B';
}

export function percent(ratio: number | undefined): string {
	return ratio === undefined || !Number.isFinite(ratio) ? '—' : (ratio * 100).toFixed(1) + '%';
}

/** 纵轴刻度的简写：只保留一位小数。 */
export function axisNumber(value: number, language: UiLanguage): string {
	if (value <= 0) return '0';
	if (language !== 'en') {
		const [wanUnit, yiUnit] = chineseUnits[language];
		if (value < 10_000) return exactNumber(value);
		if (value < 100_000_000) return trim(value / 10_000, 1) + wanUnit;
		return trim(value / 100_000_000, 1) + yiUnit;
	}
	if (value < 1_000_000) return exactNumber(value);
	if (value < 1_000_000_000) return trim(value / 1_000_000, 1) + 'M';
	return trim(value / 1_000_000_000, 1) + 'B';
}

/** 24 小时制时刻 HH:MM，小时可省略前导零。 */
export function isClock(value: string): boolean {
	return clock.test(value.trim());
}

/** 把 YYYY-MM-DD 与 HH:MM 组合成当地时刻；任一部分无效时返回 undefined。 */
export function localTime(day: string, time: string): number | undefined {
	const date = day.match(dayKey);
	const parts = time.trim().match(clock);
	if (!date || !parts) return undefined;
	return new Date(Number(date[1]), Number(date[2]) - 1, Number(date[3]), Number(parts[1]), Number(parts[2])).getTime();
}

export interface UsageFormatters {
	language: UiLanguage;
	/** 2026/11/03 */
	date: (at: number) => string;
	/** 2026年11月3日 */
	long: (at: number) => string;
	/** 2026年11月，月历标题 */
	month: (at: number) => string;
	/** 11月，热力图的月份标注 */
	monthLabel: (at: number) => string;
	/** 2026年11月3日周二 */
	weekday: (at: number) => string;
	/** 11/03 */
	axisDay: (at: number) => string;
	/** 09:00 */
	hour: (at: number) => string;
	/** 09:30 */
	time: (at: number) => string;
}

export function usageFormatters(text: UsageText): UsageFormatters {
	const format = (day: Intl.DateTimeFormatOptions) => {
		const formatter = new Intl.DateTimeFormat(text.locale, day);
		return (at: number) => formatter.format(at);
	};
	return {
		language: text.locale,
		date: format({ year: 'numeric', month: '2-digit', day: '2-digit' }),
		long: format({ year: 'numeric', month: 'long', day: 'numeric' }),
		month: format({ year: 'numeric', month: 'long' }),
		monthLabel: format({ month: 'short' }),
		weekday: format({ year: 'numeric', month: 'long', day: 'numeric', weekday: 'short' }),
		axisDay: (at) => {
			const value = new Date(at);
			return `${pad(value.getMonth() + 1)}/${pad(value.getDate())}`;
		},
		hour: (at) => pad(new Date(at).getHours()) + ':00',
		time: (at) => {
			const value = new Date(at);
			return `${pad(value.getHours())}:${pad(value.getMinutes())}`;
		},
	};
}

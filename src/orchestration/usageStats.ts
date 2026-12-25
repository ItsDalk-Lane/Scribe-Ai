import type { UsageRecord } from './storage/usageLedger';

/** 用量页的时间粒度。小时按实际经过的时长，天按本地日历。 */
export type UsageGranularity = 'hour' | 'day';
const hourMs = 3_600_000;

export interface UsageFilter {
	/** 统计窗口的起止时刻（毫秒），两端都包含。 */
	start: number;
	end: number;
	providerId?: string;
	model?: string;
}

export interface UsageBucket {
	start: number;
	/** 结束时刻（毫秒），不含。 */
	end: number;
	requests: number;
	tokens: number;
	/** 以下两项只累计同时报告了提示词总数和缓存读取数的请求。 */
	prompt: number;
	cacheRead: number;
}

export interface UsageModelCount {
	model: string;
	requests: number;
}

export interface UsageProviderCount {
	providerId: string;
	requests: number;
	models: UsageModelCount[];
}

export interface UsageSummary {
	/** 拿到用量的请求的 Token 合计。 */
	tokens: number;
	/** 实际发出的请求次数。 */
	requests: number;
	/** 发出后没有拿到 Token 用量的请求次数。 */
	unreported: number;
	/** 窗口内单个自然日的最高 Token 消耗。 */
	peakTokens: number;
	/** 单日峰值所在的本地日期；窗口内没有用量时为空串。 */
	peakDay: string;
	/** 缓存读取 ÷ 提示词总数，只统计两者都有回执的请求；没有可配对的请求时为 undefined。 */
	cacheRate: number | undefined;
	pairedPrompt: number;
	pairedCacheRead: number;
	/** 按来源分组的 Token 合计：对话（含子代理与辅助调用）、行内补全、快捷操作与批注、知识库、记忆复盘。 */
	bySource: { conversation: number; completion: number; quickAction: number; knowledge: number; memoryRetro: number; memoryDeep: number; memoryExtract: number; memoryReconcile: number; memoryConsolidate: number; memoryWiki: number; cacheWarming?: number };
	/** 按来源分组的缺报请求数：缺失用量不能当作零，必须单独可见。 */
	unreportedBySource: { conversation: number; completion: number; quickAction: number; knowledge: number; memoryRetro: number; memoryDeep: number; memoryExtract: number; memoryReconcile: number; memoryConsolidate: number; memoryWiki: number; cacheWarming?: number };
	buckets: UsageBucket[];
}

function pad(value: number): string {
	return value < 10 ? '0' + value : String(value);
}

/** 时刻所在的本地日期，格式 YYYY-MM-DD。 */
export function usageDayKey(at: number): string {
	const date = new Date(at);
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** 时刻所在自然日的本地零点。 */
export function usageDayStart(at: number): number {
	const date = new Date(at);
	return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

/** 本地日期（usageDayKey 的格式）的零点。 */
export function usageDayTime(day: string): number {
	const [year, month, date] = day.split('-');
	return new Date(Number(year), Number(month) - 1, Number(date)).getTime();
}

/** 起止时刻之间触及的自然日数（含首尾）。按本地日期计算，夏令时增减的一小时不影响结果。 */
export function usageDaySpan(start: number, end: number): number {
	const ordinal = (at: number) => {
		const date = new Date(at);
		return Math.round(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86_400_000);
	};
	return ordinal(end) - ordinal(start) + 1;
}

/** 30 天以内画柱状图，超过 30 天画热力图。 */
export function usageChartKind(window: { start: number; end: number }): 'bar' | 'heatmap' {
	return usageDaySpan(window.start, window.end) <= 30 ? 'bar' : 'heatmap';
}

/** 下一自然日的本地零点。 */
export function nextUsageDayStart(at: number): number {
	const date = new Date(at);
	return new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1).getTime();
}

/** 窗口内各供应商与模型的请求数，按请求数从多到少排列，供筛选菜单展示。 */
export function usageProviders(records: readonly UsageRecord[], window: Pick<UsageFilter, 'start' | 'end'>): { requests: number; providers: UsageProviderCount[] } {
	const providers = new Map<string, { requests: number; models: Map<string, number> }>();
	let requests = 0;
	for (const record of records) {
		if (record.at < window.start || record.at > window.end) continue;
		requests++;
		const provider = providers.get(record.providerId) ?? { requests: 0, models: new Map<string, number>() };
		provider.requests++;
		provider.models.set(record.model, (provider.models.get(record.model) ?? 0) + 1);
		providers.set(record.providerId, provider);
	}
	const byRequests = (a: { requests: number }, b: { requests: number }) => b.requests - a.requests;
	return { requests, providers: [...providers].map(([providerId, { requests, models }]) => ({ providerId, requests,
		models: [...models].map(([model, count]) => ({ model, requests: count })).sort(byRequests) })).sort(byRequests) };
}

/** 把账本记录按筛选窗口和粒度汇总。命中率沿用会话用量面板的口径：分子与分母必须来自同一组请求。 */
export function summarizeUsage(records: readonly UsageRecord[], filter: UsageFilter, granularity: UsageGranularity): UsageSummary {
	const first = new Date(filter.start);
	const firstHour = filter.start - (first.getMinutes() * 60 + first.getSeconds()) * 1000 - first.getMilliseconds();
	const hourly = granularity === 'hour';
	const bucketStart = (at: number) => hourly ? firstHour + Math.floor((at - firstHour) / hourMs) * hourMs : usageDayStart(at);
	const index = new Map<number, UsageBucket>();
	for (let start = bucketStart(filter.start); start <= filter.end;) {
		const end = hourly ? start + hourMs : nextUsageDayStart(start);
		index.set(start, { start, end, requests: 0, tokens: 0, prompt: 0, cacheRead: 0 });
		start = end;
	}
	const days = new Map<string, number>();
	let tokens = 0;
	let requests = 0;
	let unreported = 0;
	let pairedPrompt = 0;
	let pairedCacheRead = 0;
	const bySource = { conversation: 0, completion: 0, quickAction: 0, knowledge: 0, memoryRetro: 0, memoryDeep: 0, memoryExtract: 0, memoryReconcile: 0, memoryConsolidate: 0, memoryWiki: 0, cacheWarming: 0 };
	const unreportedBySource = { conversation: 0, completion: 0, quickAction: 0, knowledge: 0, memoryRetro: 0, memoryDeep: 0, memoryExtract: 0, memoryReconcile: 0, memoryConsolidate: 0, memoryWiki: 0, cacheWarming: 0 };
	const sourceKeyOf = (kind: UsageRecord['kind']): keyof typeof bySource => {
		if (kind === 'completion') return 'completion';
		if (kind === 'quick-action') return 'quickAction';
		if (kind === 'knowledge') return 'knowledge';
		if (kind === 'memory-retro') return 'memoryRetro';
		if (kind === 'memory-deep') return 'memoryDeep';
		if (kind === 'memory-extract') return 'memoryExtract';
		if (kind === 'memory-reconcile') return 'memoryReconcile';
		if (kind === 'memory-consolidate') return 'memoryConsolidate';
		if (kind === 'memory-wiki') return 'memoryWiki';
		if (kind === 'cache-warming') return 'cacheWarming';
		return 'conversation';
	};
	for (const record of records) {
		if (record.at < filter.start || record.at > filter.end) continue;
		if (filter.providerId && record.providerId !== filter.providerId) continue;
		if (filter.model && record.model !== filter.model) continue;
		requests++;
		const total = record.total;
		const sourceKey = sourceKeyOf(record.kind);
		if (total === undefined) { unreported++; unreportedBySource[sourceKey]++; }
		else {
			tokens += total;
			bySource[sourceKey] += total;
			const day = usageDayKey(record.at);
			days.set(day, (days.get(day) ?? 0) + total);
		}
		const bucket = index.get(bucketStart(record.at));
		if (bucket) {
			bucket.requests++;
			if (total !== undefined) bucket.tokens += total;
		}
		const { prompt, cacheRead } = record;
		if (prompt !== undefined && cacheRead !== undefined && cacheRead <= prompt) {
			pairedPrompt += prompt;
			pairedCacheRead += cacheRead;
			if (bucket) {
				bucket.prompt += prompt;
				bucket.cacheRead += cacheRead;
			}
		}
	}
	let peakTokens = 0;
	let peakDay = '';
	for (const [day, dayTokens] of [...days].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
		if (dayTokens > peakTokens) {
			peakTokens = dayTokens;
			peakDay = day;
		}
	}
	return { tokens, requests, unreported, peakTokens, peakDay,
		cacheRate: pairedPrompt > 0 ? pairedCacheRead / pairedPrompt : undefined, pairedPrompt, pairedCacheRead, bySource, unreportedBySource, buckets: [...index.values()] };
}

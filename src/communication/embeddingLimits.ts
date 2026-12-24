import type { Transport } from '../types';
import type { DiagnosticRequestInit } from './nodeFetch';

export const defaultLimits = { monthlyTokens: 1_000_000, requestsPerMinute: 60 };
export type EmbeddingLimits = typeof defaultLimits;
export function normalizeEmbeddingLimits(raw?: Partial<EmbeddingLimits>) {
	const positive = (n: number | undefined, max: number, fallback: number) =>
		typeof n === 'number' && Number.isSafeInteger(n) && n >= 1 && n <= max ? n : fallback;
	return { monthlyTokens: positive(raw?.monthlyTokens, 1_000_000_000, defaultLimits.monthlyTokens),
		requestsPerMinute: positive(raw?.requestsPerMinute, 600, defaultLimits.requestsPerMinute) };
}

export type PauseReason = 'budget' | 'quota' | 'rate-limit' | 'meter';
export class EmbeddingPause extends Error {
	constructor(readonly reason: PauseReason, readonly until?: number) { super(reason); }
}
export class EmbeddingHttpError extends Error {
	constructor(readonly status: number) { super(`Embedding request failed (${status}).`); }
}

export type GoUsage = Record<'rolling' | 'weekly' | 'monthly', number>;
export interface EmbeddingMeter {
	go?: GoUsage;
	dispatched?: boolean;
	sentAt?: number;
	tokens?: number;
}
export type Control = <T>(texts: string[], signal: AbortSignal, check: () => void,
	send: (meter: EmbeddingMeter) => Promise<T>) => Promise<T>;

function resetTime(value: string | null) {
	if (!value) return;
	const ms = /^\d+$/u.test(value) ? Date.now() + Number(value) * 1000 : Date.parse(value);
	if (Number.isSafeInteger(ms) && ms > Date.now() && ms <= Date.now() + 366 * 86400000) return ms;
	return;
}

/** Only inspect a bounded error prefix. Never persist vendor diagnostics or echo submitted text. */
export async function checkEmbeddingResponse(response: Response) {
	if (response.ok && response.body) return;
	const { status, headers } = response;
	const retryAt = resetTime(headers.get('retry-after'));
	let text = '';
	const reader = response.body?.getReader();
	if (reader) {
		try {
			if ([400, 403, 429].includes(status)) {
				const decoder = new TextDecoder();
				while (text.length < 4096) {
					const { done, value } = await reader.read();
					if (done) break;
					text += decoder.decode(value.subarray(0, 4096), { stream: true });
				}
			}
		} finally { await reader.cancel().catch(() => {}); }
	}
	let error: { code?: unknown; type?: unknown; message?: unknown } = {};
	try {
		const body = JSON.parse(text) as typeof error & { error?: typeof error };
		error = body.error ?? body;
	} catch { /* Treat an unstructured 429 as temporary throttling. */ }
	const code = [error?.code, error?.type, error?.message].filter(v => typeof v === 'string').join(' ');
	const exhausted = [error?.code, error?.type].some(value => typeof value === 'string'
		&& /^(?:quota[_ -]?exceeded|balance[_ -]?not[_ -]?enough|out[_ -]?of[_ -]?quota|insufficient[_ -]?funds|account[_ -]?overdue)$/iu.test(value));
	if (status === 402 || exhausted || /insufficient[_ -]?(?:quota|balance|credit)|(?:billing|spend)[_ -]?(?:hard[_ -]?)?limit|quota[_ -]?(?:exhausted|depleted)|(?:monthly|daily|weekly)[_ -]?(?:quota|limit).*(?:exceed|reach)|exceeded your current quota|credit balance|out of credits|余额不足|额度(?:已)?(?:耗尽|用完|不足)/iu.test(code)) {
		throw new EmbeddingPause('quota', retryAt);
	}
	if (status === 429 && retryAt) throw new EmbeddingPause('rate-limit', retryAt);
	throw new EmbeddingHttpError(status);
}

/** Check Go entitlement with the very same key as the POST. A missing meter is not permission to spend balance.
 * https://opencode.ai/docs/console/go/#usage */
export async function checkGoUsage(fetcher: Transport['fetch'], headers: Record<string, string>, signal: AbortSignal,
	check: () => void, meter: EmbeddingMeter) {
	const init: DiagnosticRequestInit = { method: 'GET', headers, signal, redirect: 'error', beforeDispatch: check };
	check();
	const response = await fetcher('https://opencode.ai/inference/go/v1/usage', init);
	await checkEmbeddingResponse(response);
	const body = await response.json().catch(() => undefined) as { usage?: Record<string, { status?: string; percent?: number; resetsAt?: string }> } | undefined;
	const totals: GoUsage = { rolling: 0, weekly: 0, monthly: 0 };
	let until = 0;
	let unknownReset = false;
	for (const key of ['rolling', 'weekly', 'monthly'] as const) {
		const row = body?.usage?.[key];
		const percent = row?.percent;
		if (!row || !['ok', 'rate-limited'].includes(row.status ?? '') || typeof percent !== 'number'
			|| !Number.isInteger(percent) || percent < 0 || percent > 100) throw new EmbeddingPause('meter');
		totals[key] = percent;
		if (row.status === 'rate-limited' || percent >= 100) {
			const reset = resetTime(row.resetsAt ?? null);
			if (!reset) unknownReset = true;
			else until = Math.max(until, reset);
		}
	}
	meter.go = totals;
	if (until || unknownReset) throw new EmbeddingPause('quota', until || undefined);
}

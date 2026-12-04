import { parseCredential } from '../../communication/credentials';
import { FimFailure, sendFim, type FimUsage } from '../../communication/fim';
import type { ScribeSettings } from '../../types';
import { analyzeContext, type CompletionContext, type CompletionInput, type CompletionMode } from './context';
import { reconcile, type DiscardReason } from './reconcile';
import { COMPLETION_TUNING, normalizeCompletionSettings } from './settings';
import { sentenceEnds } from './text';
import { completeFact } from './evidence';

export interface LiveState {
	doc: string;
	cursor: number;
	docVersion: number;
}

export interface CompletionMeta {
	mode?: CompletionMode;
	finishReason?: string | null;
	usage?: FimUsage;
	elapsedMs: number;
}

export type CompletionResult =
	| { ok: true; text: string; meta: CompletionMeta }
	| { ok: false; reason: DiscardReason; meta?: CompletionMeta };

interface Sample {
	elapsedMs: number;
	mode?: CompletionMode;
	finishReason?: string | null;
	discard?: DiscardReason;
	promptTokens?: number;
	cacheHitTokens?: number;
}

export interface CompletionMetrics {
	total: number;
	lengthShare: number;
	cacheHitRate: number;
	medianMs: number;
	p95Ms: number;
	discards: [DiscardReason, number][];
}

function hasWritingContext(ctx: CompletionContext): boolean {
	if (!ctx.prefix.trim()) return false;
	if (ctx.mode !== 'prose') return true;
	const line = ctx.lineBefore.trimEnd();
	if (!ctx.suffix.trim() && sentenceEnds(line).at(-1) === line.length) return false;
	const body = (ctx.prefix + '\n' + ctx.suffix).replace(/^ {0,3}#{1,6}(?:[ \t]+.*)?$/gm, '');
	// 连接词或标题本身不足以限定新正文。
	return (body.match(/[\p{L}\p{N}]/gu)?.length ?? 0) >= 4;
}

const percentile = (sorted: number[], ratio: number): number =>
	sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * ratio))] ?? 0;

/** 内存里保留最近若干次，用于判断停止串、缓存命中和丢弃规则是否过严。 */
function summarize(samples: readonly Sample[]): CompletionMetrics {
	const elapsed = samples.map(({ elapsedMs }) => elapsedMs).sort((a, b) => a - b);
	const paired = samples.filter(({ promptTokens, cacheHitTokens }) => promptTokens !== undefined && cacheHitTokens !== undefined);
	const hits = paired.reduce((sum, { cacheHitTokens }) => sum + (cacheHitTokens ?? 0), 0);
	const prompts = paired.reduce((sum, { promptTokens }) => sum + (promptTokens ?? 0), 0);
	const discards = new Map<DiscardReason, number>();
	for (const { discard } of samples) if (discard) discards.set(discard, (discards.get(discard) ?? 0) + 1);
	return {
		total: samples.length,
		lengthShare: samples.length ? samples.filter(({ finishReason }) => finishReason === 'length').length / samples.length : 0,
		cacheHitRate: prompts > 0 ? hits / prompts : 0,
		medianMs: percentile(elapsed, 0.5),
		p95Ms: percentile(elapsed, 0.95),
		discards: [...discards.entries()].sort((a, b) => b[1] - a[1]),
	};
}

/** 补全管线：上下文构造 → 一次请求 → 后处理 → 落地校验。不走聊天的消息组装与工具循环。 */
export function createCompletionService(
	settings: ScribeSettings,
	storage: { getSecret(id: string): string | null },
	fetcher?: typeof fetch,
) {
	const samples: Sample[] = [];
	const listeners = new Set<() => void>();
	let failures = 0;
	let openUntil = 0;
	const current = () => normalizeCompletionSettings(settings.completion);
	const readKey = (): string | undefined => {
		const linked = settings.completion?.credentialId;
		const id = linked === undefined ? settings.communication.credentialIds.deepseek : linked ?? undefined;
		if (!id) return undefined;
		try {
			const credential = parseCredential(storage.getSecret(id));
			const key = credential?.type === 'api_key' && typeof credential.key === 'string' ? credential.key.trim() : '';
			return key && /^[\x21-\x7e]+$/u.test(key) ? key : undefined;
		} catch {
			return undefined;
		}
	};
	const note = (sample: Sample) => {
		samples.push(sample);
		if (samples.length > 50) samples.shift();
		for (const listener of [...listeners]) listener();
	};

	return {
		available: () => current().enabled && Boolean(readKey()),
		metrics: () => summarize(samples),
		subscribe(listener: () => void): () => void {
			listeners.add(listener);
			return () => { listeners.delete(listener); };
		},
		async request(input: CompletionInput, signal: AbortSignal | undefined, getLiveState: () => LiveState): Promise<CompletionResult> {
			const started = Date.now();
			const config = current();
			const finish = (result: CompletionResult, mode?: CompletionMode): CompletionResult => {
				note({
					elapsedMs: Date.now() - started, mode,
					finishReason: result.meta?.finishReason,
					discard: result.ok ? undefined : result.reason,
					promptTokens: result.meta?.usage?.promptTokens,
					cacheHitTokens: result.meta?.usage?.cacheHitTokens,
				});
				return result;
			};
			if (!config.enabled) return finish({ ok: false, reason: 'unsupported' });
			const ctx = analyzeContext(input, { includeHeadingContext: config.includeHeadingContext });
			if (!ctx) return finish({ ok: false, reason: 'unsupported' });
			const key = readKey();
			if (!key) return finish({ ok: false, reason: 'unsupported' }, ctx.mode);
			if (signal?.aborted) return finish({ ok: false, reason: 'aborted' }, ctx.mode);

			const settle = (text: string, meta: CompletionMeta): CompletionResult => {
				const live = getLiveState();
				if (live.docVersion === input.docVersion && live.cursor === input.cursor) {
					return finish({ ok: true, text, meta }, ctx.mode);
				}
				const typed = live.doc.slice(input.cursor, live.cursor);
				const expected = input.doc.slice(0, input.cursor) + typed + input.doc.slice(input.cursor);
				if (live.cursor >= input.cursor && live.doc === expected && text.startsWith(typed)) {
					const rest = text.slice(typed.length);
					if (rest.trim()) return finish({ ok: true, text: rest, meta }, ctx.mode);
				}
				return finish({ ok: false, reason: 'stale', meta }, ctx.mode);
			};
			if (ctx.mode === 'prose' || ctx.mode === 'list' || ctx.mode === 'inline') {
				const fact = completeFact(input.doc, input.cursor - ctx.lineBefore.length, ctx.lineBefore, ctx.lineAfter);
				if (fact === null) return finish({ ok: false, reason: 'unverified_fact' }, ctx.mode);
				if (fact !== undefined) return settle(fact, { mode: ctx.mode, elapsedMs: Date.now() - started });
			}
			if (ctx.knownContinuation) {
				const candidate = reconcile({ text: ctx.knownContinuation, finishReason: 'stop' }, ctx);
				if ('text' in candidate && candidate.text === ctx.knownContinuation) {
					return settle(candidate.text, { mode: ctx.mode, elapsedMs: Date.now() - started });
				}
			}
			if (Date.now() < openUntil) return finish({ ok: false, reason: 'circuit_open' });
			if (!hasWritingContext(ctx)) return finish({ ok: false, reason: 'unsupported' }, ctx.mode);

			const timeout = AbortSignal.timeout(config.timeoutMs);
			const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
			let raw;
			try {
				raw = await sendFim({
					baseUrl: config.baseUrl, model: config.model, temperature: config.temperature,
					prefix: ctx.prefix, suffix: ctx.suffix, stop: ctx.stop, maxTokens: ctx.maxTokens,
				}, key, combined, fetcher);
				failures = 0;
			} catch (error) {
				if (signal?.aborted) return finish({ ok: false, reason: 'aborted' }, ctx.mode);
				const status = error instanceof FimFailure ? error.status : undefined;
				const retryable = timeout.aborted || status === 429 || (status !== undefined && status >= 500);
				if (!retryable) failures = 0;
				else if (++failures >= COMPLETION_TUNING.breakerFailures) {
					openUntil = Date.now() + COMPLETION_TUNING.breakerCooldownMs;
					failures = 0;
				}
				return finish({ ok: false, reason: timeout.aborted ? 'timeout' : 'http_error' }, ctx.mode);
			}

			const meta: CompletionMeta = {
				mode: ctx.mode, finishReason: raw.finishReason, usage: raw.usage, elapsedMs: Date.now() - started,
			};
			const reconciled = reconcile({ text: raw.text, finishReason: raw.finishReason }, ctx, { clauseFallback: config.clauseFallback });
			if ('discard' in reconciled) return finish({ ok: false, reason: reconciled.discard, meta }, ctx.mode);

			return settle(reconciled.text, meta);
		},
	};
}

export type CompletionService = ReturnType<typeof createCompletionService>;

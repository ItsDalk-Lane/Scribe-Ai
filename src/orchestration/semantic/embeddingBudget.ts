import { Buffer } from 'node:buffer';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { EmbeddingHttpError, EmbeddingPause, normalizeEmbeddingLimits, type Control, type EmbeddingLimits,
	type EmbeddingMeter, type GoUsage } from '../../communication/embeddingLimits';
import { readStoredJson, writeStoredJson } from '../storage/jsonFile';
import { digest } from './sources';
import { openCache } from './storage';

type Entry = {
	reset: number;
	tokens: number;
	estimated: number;
	last: number;
	pause?: { reason: 'quota' | 'rate-limit'; until?: number };
	go?: GoUsage;
};

function nextMonth(now: number) {
	const date = new Date(now);
	return new Date(date.getFullYear(), date.getMonth() + 1, 1).getTime();
}

/** Device-local, shared by both corpora and every embedding model using the same credential slot.
 * Reserve before dispatch. An interrupted request retains its estimate, never a copy of its text. */
export class EmbeddingBudget {
	private readonly states = new Map<string, Entry>();
	private readonly tails = new Map<string, Promise<void>>();

	constructor(private readonly limits: () => EmbeddingLimits | undefined,
		private readonly disk?: { root: string; scope: string }) {}

	private async file(account: string) {
		if (!this.disk) return;
		return join(await openCache(this.disk.root, this.disk.scope), 'budget-' + digest(account) + '.json');
	}

	private async serialize<T>(account: string, work: () => Promise<T>) {
		const result = (this.tails.get(account) ?? Promise.resolve()).then(work);
		const tail = result.then(() => {}, () => {});
		this.tails.set(account, tail);
		try { return await result; }
		finally { if (this.tails.get(account) === tail) this.tails.delete(account); }
	}

	private async load(account: string) {
		const known = this.states.get(account);
		if (known) return known;
		const file = await this.file(account);
		const stored = file ? await readStoredJson(file) as Entry | undefined : undefined;
		const state = stored === undefined ? { reset: nextMonth(Date.now()), tokens: 0, estimated: 0, last: 0 } : stored;
		if (!state || ![state.tokens, state.estimated, state.last, state.reset].every(v => Number.isSafeInteger(v) && v >= 0)
			|| !state.reset || (state.pause && (!['quota', 'rate-limit'].includes(state.pause.reason)
				|| (state.pause.until !== undefined && !Number.isSafeInteger(state.pause.until))))) throw new Error('Invalid embedding ledger.');
		this.states.set(account, state);
		return state;
	}

	private async save(account: string, entry: Entry) {
		const file = await this.file(account);
		if (file) await writeStoredJson(file, entry);
	}

	private refresh(state: Entry) {
		const now = Date.now();
		if (state.reset <= now) {
			state.reset = nextMonth(now);
			state.tokens = state.estimated = 0;
		}
		if (state.pause?.until && state.pause.until <= now) delete state.pause;
	}

	async restore(account: string) {
		await this.serialize(account, async () => {
			const state = await this.load(account).catch(() => { throw new EmbeddingPause('meter'); });
			this.refresh(state);
			if (state.pause) throw new EmbeddingPause(state.pause.reason, state.pause.until);
			if (state.tokens >= normalizeEmbeddingLimits(this.limits()).monthlyTokens) throw new EmbeddingPause('budget', state.reset);
		});
	}

	status(account: string) {
		const state = this.states.get(account);
		if (!state) return;
		const { monthlyTokens, requestsPerMinute } = normalizeEmbeddingLimits(this.limits());
		const expired = state.reset <= Date.now();
		return { ...state, ...(expired && { tokens: 0, estimated: 0, reset: nextMonth(Date.now()) }),
			monthlyTokens, requestsPerMinute };
	}

	/** Only a deliberate retry may recheck an exhausted provider with no published reset time. */
	async retry(account: string) {
		await this.serialize(account, async () => {
			const state = await this.load(account);
			if (state.pause?.reason === 'quota' && !state.pause.until) {
				const next = { ...state, pause: undefined };
				await this.save(account, next);
				this.states.set(account, next);
			}
		});
	}

	control(account: string): Control {
		return (texts, signal, check, send) => this.serialize(account, async () => {
			signal.throwIfAborted();
			check();
			const state = await this.load(account).catch(() => { throw new EmbeddingPause('meter'); });
			const estimate = texts.reduce((n, text) => n + Buffer.byteLength(text, 'utf8') + 4, 0);
			for (;;) {
				signal.throwIfAborted();
				check();
				this.refresh(state);
				const { monthlyTokens, requestsPerMinute } = normalizeEmbeddingLimits(this.limits());
				if (state.pause) throw new EmbeddingPause(state.pause.reason, state.pause.until);
				if (state.tokens + estimate > monthlyTokens) throw new EmbeddingPause('budget', state.reset);
				const delay = state.last + Math.ceil(60_000 / requestsPerMinute) - Date.now();
				if (delay <= 0) break;
				await wait(Math.min(delay, 60_000), undefined, { signal });
			}
			const meter: EmbeddingMeter = {};
			state.tokens += estimate;
			state.estimated += estimate;
			state.last = Date.now();
			try { await this.save(account, state); }
			catch {
				state.tokens -= estimate;
				state.estimated -= estimate;
				throw new EmbeddingPause('meter');
			}
			try {
				signal.throwIfAborted();
				check();
				// 预留写盘可能很慢。先记下交给发送方的时间，结算时再合并实际发送时间。
				state.last = Math.max(state.last, Date.now());
				return await send(meter);
			} catch (error) {
				if (error instanceof EmbeddingPause && (error.reason === 'quota' || error.reason === 'rate-limit')) {
					state.pause = { reason: error.reason, until: error.until };
				} else if (error instanceof EmbeddingHttpError && error.status === 429) {
					state.pause = { reason: 'rate-limit', until: Date.now() + 60_000 };
				}
				// A rejected request is unbilled. Preserve the estimate for a lost response after dispatch.
				if (error instanceof EmbeddingHttpError || error instanceof EmbeddingPause) meter.dispatched = false;
				throw error;
			} finally {
				if (meter.go) state.go = meter.go;
				state.last = Math.max(state.last, meter.sentAt ?? 0);
				if (meter.tokens !== undefined || !meter.dispatched) {
					state.tokens += (meter.tokens ?? 0) - estimate;
					state.estimated -= estimate;
				}
				await this.save(account, state).catch(() => { throw new EmbeddingPause('meter'); });
			}
		});
	}
}


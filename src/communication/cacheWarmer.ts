// 空闲缓存保温器：默认关闭，仅在用户显式开启且预计净省钱为正时在内存里按需调度一次重放，
// 刷新服务商缓存。绝不持久化可重放请求、凭据或后台常驻，重启后不会自动补发；
// 卸载、禁用、切换或权限失效时立即清理定时器并中止在途请求，且绝不污染主会话前缀基准、消息或工具状态。
import type { Api, AssistantMessage, Context, Model, SimpleStreamOptions } from '@earendil-works/pi-ai';
import { clearTimeout, setTimeout } from 'node:timers';
import {
	evaluateCacheWarming,
	getCacheWarmingDelayMs,
	getCacheWarmingRequestOptions,
	getPromptCacheTtlMs,
	isCacheWarmingReplayable,
} from '@earendil-works/pi-ai';
import type { PrefixWarmingSummary, SavedPrefixBaseline } from './prefixStability';

export type CacheWarmingState = 'disabled' | 'scheduled' | 'warmed' | 'skipped' | 'cancelled' | 'stopped' | 'failed';
export type CacheWarmingReason =
	| 'disabled'
	| 'unreplayable'
	| 'no-ttl'
	| 'uneconomical'
	| 'ineligible'
	| 'idle-limit'
	| 'new-request'
	| 'session-switched'
	| 'settings-changed'
	| 'route-changed'
	| 'permission-invalid'
	| 'unload'
	| 'request-failed';

export const CACHE_WARMING_EVENT_VERSION = 1 as const;

/** 保温生命周期的轻量非敏感记录：不含正文、请求体、凭据或可重放载荷。 */
export interface SavedCacheWarmingEvent {
	version: typeof CACHE_WARMING_EVENT_VERSION;
	at: number;
	sessionId: string;
	bootId: string;
	state: CacheWarmingState;
	reason?: CacheWarmingReason;
	providerId?: string;
	model?: string;
	ttlMs?: number;
	dueAt?: number;
	promptTokens?: number;
	expectedSavings?: number;
}

export interface CacheWarmingRuntimeStatus {
	enabled: boolean;
	phase: 'disabled' | 'idle' | 'scheduled' | 'warming' | 'disposed';
	sessionId?: string;
	model?: string;
	dueAt?: number;
	ttlMs?: number;
	lastEvent?: SavedCacheWarmingEvent;
}

export interface CacheWarmingCaptureMeta {
	sessionId: string;
	providerId: string;
	modelId: string;
	/** 仅在主请求真正出网派发后返回 true；拦截或未派发时返回 false，绝不误调度保温。 */
	isDispatched?: () => boolean;
	/** 主请求实际派发到网络的时刻（可信时钟）；缺失或异常时退回开始等待回复前的保守基准。 */
	dispatchedAt?: () => number | undefined;
	/** 保温触发时与真正出网前做非交互式校验（开关、路由、凭据、模型与外发权限）。返回 ok=false 时立即取消且不重发。 */
	revalidate?: (address?: string, search?: string) => Promise<{ ok: true } | { ok: false; reason: CacheWarmingReason }> | { ok: true } | { ok: false; reason: CacheWarmingReason };
	/** 记录非敏感保温状态到所属主会话日志（异常静默，不阻断聊天）。 */
	recordEvent?: (event: SavedCacheWarmingEvent) => Promise<void>;
	/** 保温重放前核对最终正文所需的授权快照（仅内存，不落盘）。 */
	memoryV2Wire?: { residentPrompt?: string; recallPrompt?: string; taskPrompt?: string };
	memoryV2Protocol?: string;
}

export interface CacheWarmerHooks {
	/** 运行时读取开关；关闭时不调度任何保温。 */
	enabled: () => boolean;
	/** 用干净选项重放请求（调用方负责隔离审计、前缀追踪、对话及工具状态，并走安全与权限核验）。 */
	replay: (model: Model<Api>, context: Context, options: SimpleStreamOptions, meta?: CacheWarmingCaptureMeta,
		guard?: (address?: string, search?: string) => Promise<{ ok: true } | { ok: false; reason: CacheWarmingReason }>) => {
		result(): Promise<AssistantMessage>;
		/** 若重放在真正出网前被校验拦截，返回取消原因以便与普通网络失败区分。 */
		blockedReason?: () => CacheWarmingReason | undefined;
	};
	/** 当前插件运行实例标识，用于重启后明确区分本次启动与上次卸载/重启前状态。 */
	bootId?: string;
	/** 自定义时钟，便于离线确定性测试。 */
	now?: () => number;
	/** 一次保温成功后的可选通知（用于诊断/用量）。 */
	onWarm?: (info: { model: string; promptTokens: number; expectedSavings: number }) => void;
	/** 任意保温状态变更时的通知（用于诊断与设置界面刷新）。 */
	onEvent?: (event: SavedCacheWarmingEvent) => void;
}

interface Capture {
	model: Model<Api>;
	context: Context;
	options: SimpleStreamOptions;
	meta?: CacheWarmingCaptureMeta;
	capturedAt: number;
	/** 计算绝对目标与过期时刻的统一基准：可信的实际派发时刻，或保守的开始等待回复时刻。 */
	baselineAt?: number;
}

interface ActiveEntry {
	sessionId: string;
	providerId: string;
	modelId: string;
	dueAt?: number;
	ttlMs?: number;
	promptTokens?: number;
	expectedSavings?: number;
	phase: 'scheduled' | 'warming';
	recordEvent?: (event: SavedCacheWarmingEvent) => Promise<void>;
}

const validStates = new Set<string>(['disabled', 'scheduled', 'warmed', 'skipped', 'cancelled', 'stopped', 'failed']);
const validReasons = new Set<string>([
	'disabled', 'unreplayable', 'no-ttl', 'uneconomical', 'ineligible', 'idle-limit',
	'new-request', 'session-switched', 'settings-changed', 'route-changed', 'permission-invalid', 'unload', 'request-failed',
]);

function nonNegInt(value: unknown): value is number {
	return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function finiteNumber(value: unknown): value is number {
	return typeof value === 'number' && Number.isFinite(value);
}

function brief(value: unknown, max = 256): value is string {
	return typeof value === 'string' && value.length > 0 && value.length <= max;
}

export function isSavedCacheWarmingEvent(value: unknown): value is SavedCacheWarmingEvent {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
	const item = value as Record<string, unknown>;
	return item.version === CACHE_WARMING_EVENT_VERSION
		&& nonNegInt(item.at)
		&& brief(item.sessionId, 128)
		&& brief(item.bootId, 128)
		&& typeof item.state === 'string' && validStates.has(item.state)
		&& (item.reason === undefined || (typeof item.reason === 'string' && validReasons.has(item.reason)))
		&& (item.providerId === undefined || brief(item.providerId, 128))
		&& (item.model === undefined || brief(item.model, 256))
		&& (item.ttlMs === undefined || nonNegInt(item.ttlMs))
		&& (item.dueAt === undefined || nonNegInt(item.dueAt))
		&& (item.promptTokens === undefined || nonNegInt(item.promptTokens))
		&& (item.expectedSavings === undefined || finiteNumber(item.expectedSavings));
}

function eventMatchesBaseline(
	event: SavedCacheWarmingEvent | undefined,
	baseline: SavedPrefixBaseline | undefined,
): boolean {
	if (!event) return false;
	if (!baseline) return true;
	if (baseline.bootId && event.bootId !== baseline.bootId) return false;
	if (event.at < baseline.at) return false;
	return true;
}

/**
 * 汇总下一次主会话请求衔接的保温事实状态。
 * 只依据最近一次有效请求基准及属于该基准之后的真实保温事件，绝不沿用过期旧事件，
 * 也不把已完成的保温误报为任务被打断，更不把时间间隔推断为服务商已过期或已命中。
 */
export function summarizeWarmingForNextRequest(input: {
	enabledNow: boolean;
	currentBootId: string;
	previousEvent?: SavedCacheWarmingEvent;
	previousBaseline?: SavedPrefixBaseline;
	inProcessEvent?: SavedCacheWarmingEvent;
}): PrefixWarmingSummary {
	const { enabledNow, currentBootId, previousEvent, previousBaseline, inProcessEvent } = input;
	const relevantPrevious = eventMatchesBaseline(previousEvent, previousBaseline) ? previousEvent : undefined;
	const relevantInProcess = eventMatchesBaseline(inProcessEvent, previousBaseline) ? inProcessEvent : undefined;
	const latest = relevantInProcess ?? relevantPrevious;
	const restarted = previousBaseline?.bootId
		? previousBaseline.bootId !== currentBootId
		: Boolean(relevantPrevious && relevantPrevious.bootId !== currentBootId);
	if (restarted) {
		if (relevantPrevious?.state === 'stopped' && relevantPrevious.reason === 'unload') {
			return {
				state: 'stopped-on-unload',
				reason: 'unload',
				restarted: true,
				at: relevantPrevious.at,
				...(relevantPrevious.model && { model: relevantPrevious.model }),
			};
		}
		if (relevantPrevious?.state === 'scheduled') {
			return {
				state: 'stopped-on-restart',
				reason: 'unload',
				restarted: true,
				at: relevantPrevious.at,
				...(relevantPrevious.model && { model: relevantPrevious.model }),
			};
		}
		if (relevantPrevious?.state === 'warmed') {
			return {
				state: 'warmed',
				restarted: true,
				at: relevantPrevious.at,
				...(relevantPrevious.model && { model: relevantPrevious.model }),
			};
		}
		if (relevantPrevious?.state === 'cancelled') {
			return {
				state: 'cancelled',
				...(relevantPrevious.reason && { reason: relevantPrevious.reason }),
				restarted: true,
				at: relevantPrevious.at,
				...(relevantPrevious.model && { model: relevantPrevious.model }),
			};
		}
		if (relevantPrevious?.state === 'skipped') {
			return {
				state: 'skipped',
				...(relevantPrevious.reason && { reason: relevantPrevious.reason }),
				restarted: true,
				at: relevantPrevious.at,
				...(relevantPrevious.model && { model: relevantPrevious.model }),
			};
		}
		if (relevantPrevious?.state === 'failed') {
			return {
				state: 'failed',
				...(relevantPrevious.reason && { reason: relevantPrevious.reason }),
				restarted: true,
				at: relevantPrevious.at,
				...(relevantPrevious.model && { model: relevantPrevious.model }),
			};
		}
		if (relevantPrevious?.state === 'disabled'
			|| (!relevantPrevious && (previousBaseline?.warmingEnabled === false
				|| (previousBaseline?.warmingEnabled === undefined && !enabledNow)))) {
			return {
				state: 'disabled-before-restart',
				reason: 'disabled',
				restarted: true,
				...(relevantPrevious && { at: relevantPrevious.at }),
			};
		}
		return { state: 'not-scheduled', restarted: true };
	}
	if (!latest) {
		return enabledNow ? { state: 'not-scheduled' } : { state: 'disabled', reason: 'disabled' };
	}
	switch (latest.state) {
		case 'warmed':
			return { state: 'warmed', at: latest.at, ...(latest.model && { model: latest.model }) };
		case 'cancelled':
			return { state: 'cancelled', ...(latest.reason && { reason: latest.reason }), at: latest.at, ...(latest.model && { model: latest.model }) };
		case 'stopped':
			return { state: 'stopped-on-unload', ...(latest.reason && { reason: latest.reason }), at: latest.at, ...(latest.model && { model: latest.model }) };
		case 'skipped':
			return { state: 'skipped', ...(latest.reason && { reason: latest.reason }), at: latest.at, ...(latest.model && { model: latest.model }) };
		case 'failed':
			return { state: 'failed', ...(latest.reason && { reason: latest.reason }), at: latest.at, ...(latest.model && { model: latest.model }) };
		case 'disabled':
			return { state: 'disabled', reason: 'disabled', at: latest.at };
		case 'scheduled':
			return { state: 'cancelled', reason: 'new-request', at: latest.at, ...(latest.model && { model: latest.model }) };
	}
}

export class CacheWarmer {
	private timer?: ReturnType<typeof setTimeout>;
	private inFlight?: AbortController;
	private active?: ActiveEntry;
	private pendingSessionId?: string;
	private disposed = false;
	private generation = 0;
	private lastEvent?: SavedCacheWarmingEvent;
	private readonly sessionEvents = new Map<string, SavedCacheWarmingEvent>();
	private readonly listeners = new Set<() => void>();
	private readonly bootId: string;
	private readonly now: () => number;

	constructor(private readonly hooks: CacheWarmerHooks) {
		this.bootId = hooks.bootId ?? `boot-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
		this.now = hooks.now ?? (() => Date.now());
	}

	get runtimeBootId(): string {
		return this.bootId;
	}

	subscribe(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => { this.listeners.delete(listener); };
	}

	private notify(): void {
		for (const listener of [...this.listeners]) {
			try { listener(); } catch { /* 界面订阅异常不影响保温清理 */ }
		}
	}

	status(): CacheWarmingRuntimeStatus {
		const enabled = !this.disposed && this.hooks.enabled();
		const phase: CacheWarmingRuntimeStatus['phase'] = this.disposed ? 'disposed'
			: this.active?.phase === 'warming' ? 'warming'
				: this.active?.phase === 'scheduled' ? 'scheduled'
					: enabled ? 'idle' : 'disabled';
		return {
			enabled,
			phase,
			...(this.active && {
				sessionId: this.active.sessionId,
				model: this.active.modelId,
				...(this.active.dueAt !== undefined && { dueAt: this.active.dueAt }),
				...(this.active.ttlMs !== undefined && { ttlMs: this.active.ttlMs }),
			}),
			...(this.lastEvent && { lastEvent: this.lastEvent }),
		};
	}

	latestSessionEvent(sessionId: string): SavedCacheWarmingEvent | undefined {
		return this.sessionEvents.get(sessionId);
	}

	/** 当最新一次主会话请求已把该保温事件写入诊断后消费它，避免后续请求重复沿用旧事件。 */
	consumeSessionEvent(sessionId: string, expected?: SavedCacheWarmingEvent): void {
		if (expected === undefined || this.sessionEvents.get(sessionId) === expected) {
			this.sessionEvents.delete(sessionId);
		}
	}

	forgetSession(sessionId: string): void {
		this.sessionEvents.delete(sessionId);
		if (this.active?.sessionId === sessionId || this.pendingSessionId === sessionId) {
			this.cancel('session-switched', sessionId);
		}
	}

	/** 为新请求预留代次令牌，并立即使旧的待定（pending）与已排期/在途（active）保温一并失效。 */
	beginRequest(sessionId?: string): number {
		this.cancelForNewRequest(sessionId);
		if (this.disposed) return -1;
		this.generation++;
		this.pendingSessionId = sessionId ?? 'default';
		return this.generation;
	}

	/** 请求在派发前失败或中止时释放自身待定槽位，且不误伤更新请求。 */
	abandonRequest(expectedGeneration?: number): void {
		if (expectedGeneration === undefined || expectedGeneration !== this.generation || this.active) return;
		this.generation++;
		this.pendingSessionId = undefined;
		this.notify();
	}

	private emit(event: SavedCacheWarmingEvent, recordEvent?: (entry: SavedCacheWarmingEvent) => Promise<void>, persist = true): void {
		this.lastEvent = event;
		if (this.sessionEvents.has(event.sessionId)) this.sessionEvents.delete(event.sessionId);
		this.sessionEvents.set(event.sessionId, event);
		while (this.sessionEvents.size > 128) {
			const oldest = this.sessionEvents.keys().next().value;
			if (oldest !== undefined) this.sessionEvents.delete(oldest);
		}
		try { this.hooks.onEvent?.(event); } catch { /* ignore */ }
		if (persist && recordEvent) void recordEvent(event).catch(() => {});
		this.notify();
	}

	/** 记录不适合保温的请求原因（例如含附件/结构化输出等），同时清理已有待定或已排期任务；过期慢请求不得取消更新请求。 */
	noteIneligible(
		meta: Pick<CacheWarmingCaptureMeta, 'sessionId' | 'providerId' | 'modelId' | 'recordEvent'>,
		reason: CacheWarmingReason = 'ineligible',
		expectedGeneration?: number,
	): void {
		if (this.disposed) return;
		if (expectedGeneration !== undefined) {
			if (expectedGeneration !== this.generation) return;
			this.pendingSessionId = undefined;
			this.generation++;
		} else {
			this.cancelForNewRequest(meta.sessionId);
		}
		if (!this.hooks.enabled()) return;
		this.emit({
			version: CACHE_WARMING_EVENT_VERSION,
			at: this.now(),
			sessionId: meta.sessionId,
			bootId: this.bootId,
			state: 'skipped',
			reason,
			providerId: meta.providerId,
			model: meta.modelId,
		}, meta.recordEvent);
	}

	/** 收到新主会话请求时立即使待定（pending）与已排期/在途（active）的旧保温一并失效。 */
	cancelForNewRequest(sessionId?: string): void {
		const currentSession = this.active?.sessionId ?? this.pendingSessionId;
		if (!this.active && !this.pendingSessionId) return;
		const reason: CacheWarmingReason = sessionId && currentSession && currentSession !== sessionId ? 'session-switched' : 'new-request';
		this.cancel(reason);
	}

	/** 记录一次主请求；仅在其真正派发且正常结束后按需调度保温。新请求会取代旧的待定与已排期任务。 */
	note(
		model: Model<Api>,
		context: Context,
		options: SimpleStreamOptions,
		result: Promise<AssistantMessage>,
		meta?: CacheWarmingCaptureMeta,
		expectedGeneration?: number,
	): void {
		// 始终吸收 result 拒绝，避免关闭、已清理、过期、拦截或失败路径产生未处理 Promise 拒绝。
		void result.catch(() => {});
		if (this.disposed) return;
		let generation: number;
		if (expectedGeneration !== undefined) {
			if (expectedGeneration !== this.generation) return;
			generation = expectedGeneration;
		} else {
			this.cancelForNewRequest(meta?.sessionId);
			generation = ++this.generation;
		}
		this.pendingSessionId = meta?.sessionId ?? options.sessionId ?? 'default';
		if (!this.hooks.enabled()) {
			this.pendingSessionId = undefined;
			if (meta && (!meta.isDispatched || meta.isDispatched())) {
				this.emit({
					version: CACHE_WARMING_EVENT_VERSION,
					at: this.now(),
					sessionId: meta.sessionId,
					bootId: this.bootId,
					state: 'disabled',
					reason: 'disabled',
					providerId: meta.providerId,
					model: meta.modelId,
				}, meta.recordEvent, false);
			}
			return;
		}
		const capturedAt = this.now();
		void result.then((message) => {
			if (this.disposed || generation !== this.generation) return;
			this.pendingSessionId = undefined;
			if (meta?.isDispatched && !meta.isDispatched()) return;
			if (!this.hooks.enabled()) {
				if (meta) {
					this.emit({
						version: CACHE_WARMING_EVENT_VERSION,
						at: this.now(),
						sessionId: meta.sessionId,
						bootId: this.bootId,
						state: 'disabled',
						reason: 'disabled',
						providerId: meta.providerId,
						model: meta.modelId,
					}, meta.recordEvent);
				}
				return;
			}
			if (message.stopReason === 'error' || message.stopReason === 'aborted') return;
			this.schedule({ model, context, options, meta, capturedAt }, message, generation);
		}, () => {
			if (generation === this.generation) this.pendingSessionId = undefined;
			/* 主请求失败不影响保温调度判断 */
		});
	}

	private schedule(capture: Capture, message: AssistantMessage, generation: number): void {
		const { model, options, meta } = capture;
		const nowAtSchedule = this.now();
		const dispatched = meta?.dispatchedAt?.();
		// 统一基准：优先使用可信的实际派发时刻；缺失、非有限或晚于当下时退回开始等待回复前的时刻。
		const baselineAt = typeof dispatched === 'number' && Number.isFinite(dispatched) && dispatched > 0 && dispatched <= nowAtSchedule
			? dispatched : capture.capturedAt;
		const deadlineAt = baselineAt + (getPromptCacheTtlMs(model, options) ?? 0);
		const sessionId = meta?.sessionId ?? options.sessionId ?? 'default';
		const baseEvent = {
			version: CACHE_WARMING_EVENT_VERSION,
			sessionId,
			bootId: this.bootId,
			providerId: meta?.providerId ?? String(model.provider ?? ''),
			model: meta?.modelId ?? model.id,
		};
		const skip = (reason: CacheWarmingReason, extra: Partial<SavedCacheWarmingEvent> = {}) => {
			this.emit({ ...baseEvent, at: this.now(), state: 'skipped', reason, ...extra }, meta?.recordEvent);
		};
		if (!isCacheWarmingReplayable(model, options)) {
			skip('unreplayable');
			return;
		}
		const ttlMs = getPromptCacheTtlMs(model, options);
		const delayMs = ttlMs === undefined ? undefined : getCacheWarmingDelayMs(ttlMs);
		if (ttlMs === undefined || delayMs === undefined) {
			skip('no-ttl');
			return;
		}
		// 空闲时限按实际缓存 TTL 档位适配：1 小时档约 54 分钟可以触发，不再被固定的 30 分钟上限拦截。
		if (delayMs >= ttlMs) {
			skip('idle-limit', { ttlMs });
			return;
		}
		// 回复耗时已经越过本地 TTL 期限时直接跳过，不排一个已过期的保温。
		if (nowAtSchedule >= deadlineAt) {
			skip('idle-limit', { ttlMs });
			return;
		}
		const usage = message.usage;
		const promptTokens = (usage?.input ?? 0) + (usage?.cacheRead ?? 0) + (usage?.cacheWrite ?? 0);
		const decision = evaluateCacheWarming(model, promptTokens, 'idle');
		if (decision.action !== 'warm') {
			skip('uneconomical', { ttlMs, promptTokens, expectedSavings: decision.expectedSavings });
			return;
		}
		const scheduledAt = nowAtSchedule;
		// 绝对目标与剩余延迟都从同一可信基准计算，回复再慢也不会额外等待完整的 90% TTL。
		const dueAt = baselineAt + delayMs;
		const remainingMs = Math.max(0, dueAt - scheduledAt);
		this.active = {
			sessionId,
			providerId: baseEvent.providerId,
			modelId: baseEvent.model,
			dueAt,
			ttlMs,
			promptTokens,
			expectedSavings: decision.expectedSavings,
			phase: 'scheduled',
			recordEvent: meta?.recordEvent,
		};
		this.emit({
			...baseEvent,
			at: scheduledAt,
			state: 'scheduled',
			ttlMs,
			dueAt,
			promptTokens,
			expectedSavings: decision.expectedSavings,
		}, meta?.recordEvent);

		const scheduledCapture: Capture = { ...capture, baselineAt };
		this.timer = setTimeout(() => {
			this.timer = undefined;
			void this.execute(scheduledCapture, promptTokens, ttlMs, generation);
		}, remainingMs);
		this.timer.unref?.();
	}

	private async execute(capture: Capture, promptTokens: number, ttlMs: number, generation: number): Promise<void> {
		const { model, options, meta } = capture;
		const sessionId = meta?.sessionId ?? options.sessionId ?? 'default';
		const baseEvent = {
			version: CACHE_WARMING_EVENT_VERSION,
			sessionId,
			bootId: this.bootId,
			providerId: meta?.providerId ?? String(model.provider ?? ''),
			model: meta?.modelId ?? model.id,
			ttlMs,
			promptTokens,
		};
		if (this.disposed || generation !== this.generation) return;
		if (!this.hooks.enabled()) {
			this.active = undefined;
			this.emit({ ...baseEvent, at: this.now(), state: 'cancelled', reason: 'disabled' }, meta?.recordEvent);
			return;
		}
		const deadlineAt = (capture.baselineAt ?? capture.capturedAt) + ttlMs;
		// 睡眠唤醒或定时器迟到导致缓存已过期时跳过，不重放过期内容。
		if (this.now() >= deadlineAt) {
			this.active = undefined;
			this.emit({ ...baseEvent, at: this.now(), state: 'skipped', reason: 'idle-limit', ttlMs }, meta?.recordEvent);
			return;
		}
		const decision = evaluateCacheWarming(model, promptTokens, 'idle');
		if (decision.action !== 'warm') {
			this.active = undefined;
			this.emit({ ...baseEvent, at: this.now(), state: 'skipped', reason: 'uneconomical', expectedSavings: decision.expectedSavings }, meta?.recordEvent);
			return;
		}
		const guard = async (address?: string, search?: string): Promise<{ ok: true } | { ok: false; reason: CacheWarmingReason }> => {
			if (this.disposed || generation !== this.generation) return { ok: false, reason: 'session-switched' };
			if (!this.hooks.enabled()) return { ok: false, reason: 'disabled' };
			// 复核本身（读凭据、权限或网络地址检查）可能耗时跨过 TTL；每次出网前都要按当下时钟重新判断。
			if (this.now() >= deadlineAt) return { ok: false, reason: 'idle-limit' };
			if (meta?.revalidate) {
				let check: { ok: true } | { ok: false; reason: CacheWarmingReason };
				try {
					check = await meta.revalidate(address, search);
				} catch {
					check = { ok: false, reason: 'permission-invalid' };
				}
				if (!check.ok) return check;
			}
			if (this.disposed || generation !== this.generation) return { ok: false, reason: 'session-switched' };
			if (!this.hooks.enabled()) return { ok: false, reason: 'disabled' };
			if (this.now() >= deadlineAt) return { ok: false, reason: 'idle-limit' };
			return { ok: true };
		};
		const initialCheck = await guard();
		if (this.disposed || generation !== this.generation) return;
		if (!initialCheck.ok) {
			this.active = undefined;
			if (initialCheck.reason === 'idle-limit') {
				this.emit({ ...baseEvent, at: this.now(), state: 'skipped', reason: 'idle-limit', ttlMs }, meta?.recordEvent);
			} else {
				this.emit({ ...baseEvent, at: this.now(), state: 'cancelled', reason: initialCheck.reason }, meta?.recordEvent);
			}
			return;
		}
		if (this.now() >= deadlineAt) {
			this.active = undefined;
			this.emit({ ...baseEvent, at: this.now(), state: 'skipped', reason: 'idle-limit', ttlMs }, meta?.recordEvent);
			return;
		}
		const controller = new AbortController();
		this.inFlight = controller;
		if (this.active) this.active.phase = 'warming';
		this.notify();
		const replayOptions = getCacheWarmingRequestOptions(options, controller.signal);
		let replayHandle: ReturnType<CacheWarmerHooks['replay']> | undefined;
		try {
			replayHandle = this.hooks.replay(model, capture.context, replayOptions, meta, guard);
			const settled = await replayHandle.result();
			if (this.inFlight === controller) this.inFlight = undefined;
			if (this.disposed || generation !== this.generation || controller.signal.aborted) return;
			this.active = undefined;
			const blocked = replayHandle.blockedReason?.();
			if (blocked) {
				this.emit({ ...baseEvent, at: this.now(), state: 'cancelled', reason: blocked }, meta?.recordEvent);
				return;
			}
			if (settled?.stopReason === 'error' || settled?.stopReason === 'aborted') {
				this.emit({ ...baseEvent, at: this.now(), state: 'failed', reason: 'request-failed', expectedSavings: decision.expectedSavings }, meta?.recordEvent);
				return;
			}
			this.emit({ ...baseEvent, at: this.now(), state: 'warmed', expectedSavings: decision.expectedSavings }, meta?.recordEvent);
			this.hooks.onWarm?.({ model: model.id, promptTokens, expectedSavings: decision.expectedSavings });
		} catch {
			if (this.inFlight === controller) this.inFlight = undefined;
			if (this.disposed || generation !== this.generation || controller.signal.aborted) return;
			this.active = undefined;
			const blocked = replayHandle?.blockedReason?.();
			if (blocked) {
				this.emit({ ...baseEvent, at: this.now(), state: blocked === 'idle-limit' ? 'skipped' : 'cancelled', reason: blocked }, meta?.recordEvent);
				return;
			}
			this.emit({ ...baseEvent, at: this.now(), state: 'failed', reason: 'request-failed', expectedSavings: decision.expectedSavings }, meta?.recordEvent);
		}
	}

	/** 取消待触发或正在进行中的保温（新请求、开关关闭、切换、权限失效或服务清理时调用）。 */
	cancel(reason: CacheWarmingReason = 'new-request', sessionId?: string): void {
		if (sessionId && this.active?.sessionId !== sessionId && this.pendingSessionId !== sessionId) return;
		this.generation++;
		this.pendingSessionId = undefined;
		if (this.timer !== undefined) {
			clearTimeout(this.timer);
			this.timer = undefined;
		}
		const running = this.inFlight;
		this.inFlight = undefined;
		if (running && !running.signal.aborted) running.abort(new Error(`Cache warming cancelled: ${reason}`));
		const previous = this.active;
		this.active = undefined;
		if (previous) {
			this.emit({
				version: CACHE_WARMING_EVENT_VERSION,
				at: this.now(),
				sessionId: previous.sessionId,
				bootId: this.bootId,
				state: reason === 'unload' ? 'stopped' : 'cancelled',
				reason,
				providerId: previous.providerId,
				model: previous.modelId,
				...(previous.ttlMs !== undefined && { ttlMs: previous.ttlMs }),
				...(previous.promptTokens !== undefined && { promptTokens: previous.promptTokens }),
			}, previous.recordEvent);
		} else {
			this.notify();
		}
	}

	/** 插件卸载/关闭时调用：同步清理定时器、中止在途保温，并阻断后续调度。 */
	dispose(): void {
		if (this.disposed) return;
		this.cancel('unload');
		this.disposed = true;
		this.notify();
		this.listeners.clear();
	}
}

import { Buffer } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import { clearTimeout, setTimeout } from 'node:timers';
import { MissingConversationError, type ConfiguredModelType, type ConversationStore, type ModelConnection, type ModelRequest, type ModelResponse, type ModelUsageReceipt } from '../../types';
import { queuedModelDestination, sameQueuedDestination } from '../settings/modelConnection';
import { sameMemoryModelChoice, normalizeMemoryRetrospectiveSettings, type MemoryRetrospectiveSettings } from './settings';
import type { MemorySourceAuthorizer } from './sourceAccess';
import { checkConversationSource, createConversationSourceRef, evidenceKey } from './sources';
import type { MemorySourceRef, ModelChoice } from './types';
import {
	RETROSPECTIVE_SYSTEM_PROMPT,
	buildRetrospectivePrompt,
	collectRetrospectiveEvidence,
	parseRetrospectiveResponse,
	retrospectiveRunEligibility,
	validateRetrospectiveCandidate,
	type RetrospectiveRun,
} from './retrospectiveInput';
import {
	createFileRetrospectiveStateStore,
	emptyRetrospectiveState,
	emptyRetrospectiveUsage,
	normalizeRetrospectiveUsage,
	pruneRetrospectiveState,
	type MemoryRetrospectiveState,
	type MemoryRetrospectiveStateStore,
	type RetrospectiveDiagnostic,
	type RetrospectiveFeedbackEntry,
	type RetrospectiveJob,
	type RetrospectiveUsage,
} from './retrospectiveState';
import { saveMemoryCandidate } from './writes';
import { DEFAULT_MEMORY_ROOT, normalizeWorkspacePath, validateMemoryRoot } from './paths';
import { publicServiceAddress } from '../../communication/serviceAddress';
import type { MemoryStore } from './store';

export interface RetrospectiveConversationSnapshot {
	id: string;
	runs: readonly RetrospectiveRun[];
}

export interface RetrospectiveConversationReader {
	load(id: string): Promise<RetrospectiveConversationSnapshot>;
	list?(onlyId?: string): Promise<readonly { id: string; title?: string; workspacePath?: string; archived?: boolean }[]>;
}

export interface RetrospectiveModels {
	send(request: ModelRequest, onUsage?: (receipt: ModelUsageReceipt) => void): Promise<ModelResponse>;
	modelConnection?(providerId: string, model: string): ModelConnection;
	modelType?(providerId: string, model: string): ConfiguredModelType | undefined;
	modelPrice?(choice: ModelChoice): { input: number; output: number } | undefined;
}

export interface MemoryRetrospectiveServiceOptions {
	vaultRoot: string;
	memory: { storeFor(workspacePath: string): Promise<MemoryStore> };
	conversationStore?: RetrospectiveConversationReader;
	authorizeSource?: MemorySourceAuthorizer;
	/** 长期记忆总开关；关闭时复盘也停止并撤权。 */
	masterEnabled: () => boolean;
	/** 原始设置值；每次处理前读取，保证停用或切换接收方立即生效。 */
	settings: () => unknown;
	models?: RetrospectiveModels;
	isModelAvailable?: (choice: ModelChoice) => boolean;
	/** 可选接收方身份指纹（地址、协议、凭证/代理配置摘要），由生产入口注入。 */
	receiverIdentity?: (choice: ModelChoice) => string | undefined;
	state?: MemoryRetrospectiveStateStore;
	now?: () => number;
	maxAttempts?: number;
	retryBaseMs?: number;
	resolveWorkspace?: (run: RetrospectiveRun) => string;
	/** 当前记忆根目录 getter；目录切换时旧预览与旧队列立即失效。 */
	memoryRoot?: () => string;
	/** 真实复盘候选成功写入（含重复追加新证据）后异步通知整理；仅事件触发，不扫描全库。 */
	onCandidatesSaved?: (event: { workspacePath: string; conversationId: string; taskId: string; saved: number; duplicates: number }) => void;
}

export interface RetrospectiveCommitEntry {
	type: string;
	taskId?: string;
	status?: string;
	finishedAt?: number;
	task?: {
		id: string;
		createdAt?: number;
		request?: { memoryGrant?: { allowed?: boolean } };
	};
}

export interface RetrospectiveHistoryRequest {
	workspacePaths: readonly string[];
	authorize: (workspacePath: string) => boolean | Promise<boolean>;
	/** 显式选择对话；缺省时按所选工作区列出最近对话。 */
	conversationIds?: readonly string[];
	taskIds?: readonly string[];
	limit?: number;
	/** 入队必须提供 previewHistory 返回的确认令牌，绑定本次选区、版本、权限与接收方。 */
	previewToken?: string;
}

export interface RetrospectiveHistoryReceiver {
	providerId: string;
	model: string;
	/** 脱敏后的地址：只保留协议、主机与路径，不含凭据或查询参数。 */
	address?: string;
	inherited: boolean;
}

export interface RetrospectiveHistoryEstimate {
	calls: number;
	inputTokensPerCall: number;
	outputTokensPerCall: number;
	attempts: number;
	totalTokens: number;
	costUsd?: number;
	costKnown: boolean;
}

export interface RetrospectiveHistoryPreviewItem {
	conversationId: string;
	taskId: string;
	workspacePath: string;
	finishedAt?: number;
	eligible: boolean;
	qualified?: boolean;
	reason?: string;
	verificationFacts?: number;
	alreadyProcessed?: boolean;
	sourceVersion?: string;
	queueable?: boolean;
	receiver?: RetrospectiveHistoryReceiver;
	estimatedTokens?: number;
	estimatedCostUsd?: number;
}

export interface RetrospectiveHistoryPreview {
	items: RetrospectiveHistoryPreviewItem[];
	truncated: boolean;
	token: string;
	previewToken: string;
	expiresAt: number;
	maxAttempts: number;
	estimate: RetrospectiveHistoryEstimate;
}

export interface RetrospectiveHistoryEnqueueResult {
	enqueued: number;
	skipped: number;
	items: (RetrospectiveHistoryPreviewItem & { enqueued: boolean })[];
}

export interface MemoryRetrospectiveStatus {
	enabled: boolean;
	authorized: boolean;
	active: boolean;
	paused: boolean;
	processing: boolean;
	maxAttempts: number;
	activatedAt?: number;
	quota?: { reason: 'daily' | 'monthly'; until: number };
	queue: { pending: number; retrying: number; failed: number };
	usage: RetrospectiveUsage;
	diagnostics: readonly RetrospectiveDiagnostic[];
}

export interface MemoryRetrospectiveService {
	notifyCommitted(conversationId: string, entries: readonly RetrospectiveCommitEntry[]): void;
	notifyConversationDeleted(conversationId: string): void;
	previewHistory(request: RetrospectiveHistoryRequest): Promise<RetrospectiveHistoryPreview>;
	enqueueHistory(request: RetrospectiveHistoryRequest): Promise<RetrospectiveHistoryEnqueueResult>;
	pause(): Promise<void>;
	resume(): Promise<void>;
	retryFailed(): Promise<void>;
	refresh(): Promise<void>;
	flush(): Promise<void>;
	status(): MemoryRetrospectiveStatus;
	/** 限量复盘反馈元数据（不含记忆正文）；可按对话过滤。 */
	feedback(conversationId?: string): Promise<RetrospectiveFeedbackEntry[]>;
	subscribe(listener: (change?: { kind?: 'feedback' | 'status'; conversationId?: string }) => void): () => void;
	dispose(): void;
	whenStopped?(): Promise<void>;
}

interface FrozenReceiver {
	choice: ModelChoice;
	modelSetting: ModelChoice | null;
	destination: ReturnType<typeof queuedModelDestination> & object;
	signature: string;
	run: RetrospectiveRun;
}

interface ActiveJob {
	jobKey: string;
	conversationId: string;
	controller: AbortController;
	frozen?: FrozenReceiver;
}

interface PendingCommit {
	conversationId: string;
	taskId: string;
	status: string;
	finishedAt: number;
	startedAt?: number;
}

interface PreviewTask {
	conversationId: string;
	taskId: string;
	workspacePath: string;
	source: MemorySourceRef;
	sourceVersion: string;
	jobKey: string;
	receiverFingerprint: string;
	finishedAt?: number;
}

interface PreviewBlocked {
	conversationId: string;
	taskId: string;
	workspacePath: string;
	finishedAt?: number;
	eligible: boolean;
	qualified?: boolean;
	reason: string;
	sourceVersion?: string;
}

interface PreviewRecord {
	token: string;
	expiresAt: number;
	memoryRoot: string;
	workspacePaths: string[];
	tasks: PreviewTask[];
	blocked: PreviewBlocked[];
	binding: string;
	inFlight?: boolean;
}

const MEMORY_RECORD_KEY = 'memory-retro';
const RETROSPECTIVE_MAX_OUTPUT_TOKENS = 1_500;

function modelSettingsKey(model: ModelChoice | null | undefined): string {
	return JSON.stringify(model ? [model.providerId, model.model] : null);
}

function safeCode(value: unknown): string {
	return typeof value === 'string' && /^[A-Za-z0-9_.-]{1,64}$/u.test(value) ? value : 'Error';
}

function errorCode(error: unknown): string {
	const name = error instanceof Error ? safeCode(error.name) : 'Error';
	const status = (error as { status?: unknown } | undefined)?.status;
	return typeof status === 'number' && Number.isInteger(status) && status >= 0 && status <= 999 ? `${name}-${status}` : name;
}

function errorCodeValue(error: unknown): string | undefined {
	if (!error || typeof error !== 'object' || !('code' in error)) return undefined;
	const value = (error as { code?: unknown }).code;
	return typeof value === 'string' ? value : undefined;
}

function safeDiagnosticMessage(code: string): string {
	const normalized = code.replace(/[^A-Za-z0-9_.: -]/gu, '').slice(0, 120) || 'error';
	return '复盘诊断：' + normalized;
}

function addressMatchesDestination(address: string, destination: { baseUrl: string }): boolean {
	const actual = URL.parse(address);
	const base = URL.parse(destination.baseUrl);
	if (!actual || !base) return false;
	if (actual.protocol !== 'https:' && actual.protocol !== 'http:') return false;
	if (actual.origin !== base.origin) return false;
	const basePath = base.pathname.replace(/\/+$/u, '');
	return basePath === '' || actual.pathname === basePath || actual.pathname.startsWith(basePath + '/');
}

function retryDelay(base: number, attempt: number): number {
	if (base <= 0) return 0;
	return Math.min(60_000, Math.max(0, Math.floor(base)) * Math.pow(2, Math.max(0, attempt - 1)));
}

function nextDayStart(now: number): number {
	const date = new Date(now);
	date.setHours(24, 0, 0, 0);
	return date.getTime();
}

function nextMonthStart(now: number): number {
	const date = new Date(now);
	return new Date(date.getFullYear(), date.getMonth() + 1, 1, 0, 0, 0, 0).getTime();
}

class MemoryRetrospectiveServiceImpl implements MemoryRetrospectiveService {
	private state?: MemoryRetrospectiveState;
	private loading?: Promise<void>;
	private drainPromise?: Promise<void>;
	private drainRequested = false;
	private disposed = false;
	private epoch = 0;
	private wakeFloor?: number;
	private wakeTimer?: ReturnType<typeof setTimeout>;
	private wakeAt?: number;
	private activationFloor?: number;
	private readonly previews = new Map<string, PreviewRecord>();
	private lastPaused?: boolean;
	private persistChain: Promise<void> = Promise.resolve();
	private activeJob?: ActiveJob;
	private pendingEvents: PendingCommit[] = [];
	private eligibleTasks = new Map<string, number>();
	private quotaPaused?: { reason: 'daily' | 'monthly'; until: number };
	private readonly now: () => number;
	private readonly maxAttempts: number;
	private readonly retryBaseMs: number;
	private readonly stateStore: MemoryRetrospectiveStateStore;
	private readonly listeners = new Set<(change?: { kind?: 'feedback' | 'status'; conversationId?: string }) => void>();

	constructor(private readonly options: MemoryRetrospectiveServiceOptions) {
		this.now = options.now ?? Date.now;
		this.maxAttempts = Math.max(1, Math.floor(options.maxAttempts ?? 3));
		this.retryBaseMs = options.retryBaseMs ?? 1_000;
		this.stateStore = options.state ?? createFileRetrospectiveStateStore(options.vaultRoot);
		if (this.isActiveSetting()) this.activationFloor = this.nowValue();
		void this.ensureLoaded().then(() => this.reconcileState()).catch(() => undefined);
	}

	private nowValue(): number {
		return Math.max(this.now(), this.wakeFloor ?? 0);
	}

	private clearWake(): void {
		if (this.wakeTimer !== undefined) clearTimeout(this.wakeTimer);
		this.wakeTimer = undefined;
		this.wakeAt = undefined;
	}

	private scheduleNextWake(): void {
		if (this.disposed || !this.canRunNow()) { this.clearWake(); return; }
		const state = this.state;
		if (!state) return;
		const now = this.nowValue();
		const settings = this.liveSettings();
		let next: number | undefined;
		for (const job of state.queue) {
			if (job.status === 'pending' && job.nextAttemptAt !== undefined && job.nextAttemptAt > now) {
				next = next === undefined ? job.nextAttemptAt : Math.min(next, job.nextAttemptAt);
			}
		}
		const quota = this.quotaBlock(now, settings);
		if (quota) next = next === undefined ? quota.until : Math.min(next, quota.until);
		if (next === undefined) { this.clearWake(); return; }
		if (this.wakeTimer !== undefined && this.wakeAt !== undefined && this.wakeAt <= next) return;
		this.clearWake();
		const rawDelay = Math.max(1, next - now);
		const delay = Math.min(rawDelay, 2_147_000_000);
		const reachAt = now + delay;
		this.wakeAt = next;
		this.wakeTimer = setTimeout(() => {
			this.wakeTimer = undefined;
			this.wakeAt = undefined;
			this.wakeFloor = Math.max(this.wakeFloor ?? 0, reachAt);
			if (!this.disposed) this.scheduleDrain();
		}, delay);
		(this.wakeTimer as { unref?: () => void }).unref?.();
	}

	private liveSettings(): MemoryRetrospectiveSettings {
		try {
			return normalizeMemoryRetrospectiveSettings(this.options.settings());
		} catch {
			return normalizeMemoryRetrospectiveSettings(undefined);
		}
	}

	private async currentRoot(workspacePath?: string): Promise<string> {
		if (this.options.memoryRoot) {
			try { return validateMemoryRoot(this.options.memoryRoot()); } catch { return ''; }
		}
		try {
			const store = await this.options.memory.storeFor(workspacePath ?? this.options.vaultRoot);
			return store.memoryRoot;
		} catch {
			return DEFAULT_MEMORY_ROOT;
		}
	}

	private async rootMatches(expected: string | undefined, workspacePath?: string): Promise<boolean> {
		if (!expected) return true;
		return await this.currentRoot(workspacePath) === expected;
	}

	private masterEnabled(): boolean {
		try {
			return this.options.masterEnabled() === true;
		} catch {
			return false;
		}
	}

	private isActiveSetting(settings = this.liveSettings()): boolean {
		return this.masterEnabled() && settings.enabled && settings.authorized;
	}

	private isPausedSetting(settings = this.liveSettings()): boolean {
		return settings.paused || this.state?.paused === true;
	}

	private keyOf(conversationId: string, taskId: string): string {
		return `${conversationId.toLowerCase()}::${taskId}`;
	}

	private async ensureLoaded(): Promise<void> {
		if (this.state) return;
		if (this.loading) return this.loading;
		this.loading = (async () => {
			let loaded: MemoryRetrospectiveState | undefined;
			try { loaded = await this.stateStore.load(); } catch { loaded = undefined; }
			this.state = loaded ?? emptyRetrospectiveState(this.nowValue());
			this.state.usage = normalizeRetrospectiveUsage(this.state.usage, this.nowValue());
		})();
		try { await this.loading; } finally { this.loading = undefined; }
	}

	private async persist(): Promise<void> {
		const state = this.state;
		if (!state || this.disposed) return;
		const snapshot = structuredClone(pruneRetrospectiveState(state));
		const task = this.persistChain.then(() => this.disposed ? undefined : this.stateStore.save(snapshot)).catch(() => undefined);
		this.persistChain = task;
		await task;
	}

	private notify(change: { kind?: 'feedback' | 'status'; conversationId?: string } = { kind: 'status' }): void {
		for (const listener of [...this.listeners]) { try { listener(change); } catch { /* 订阅回调失败不影响复盘。 */ } }
	}

	private addDiagnostic(jobKey: string, code: string, message?: string): void {
		const state = this.state;
		if (!state) return;
		state.diagnostics.push({ at: this.nowValue(), jobKey, code: safeCode(code), message: (message ?? safeDiagnosticMessage(code)).slice(0, 240) });
		if (state.diagnostics.length > 30) state.diagnostics.splice(0, state.diagnostics.length - 30);
	}

	private markProcessed(jobKey: string, outcome: 'done' | 'skipped' | 'discarded' | 'failed', reason?: string): void {
		if (!this.state) return;
		this.state.processed[jobKey] = { at: this.nowValue(), outcome, ...(reason ? { reason: reason.slice(0, 200) } : {}) };
	}

	private removeFromQueue(jobKey: string): void {
		if (!this.state) return;
		const index = this.state.queue.findIndex(job => job.jobKey === jobKey);
		if (index >= 0) this.state.queue.splice(index, 1);
	}

	private abortActive(reason: string): void {
		const active = this.activeJob;
		if (!active || active.controller.signal.aborted) return;
		this.epoch++;
		active.controller.abort(reason);
	}

	private abortIfNeeded(): void {
		if (!this.state) return;
		const settings = this.liveSettings();
		if (!this.isActiveSetting(settings) || this.state.revokedFor !== undefined
			|| (this.state.active === true && this.state.boundModel !== undefined && this.state.boundModel !== this.authorizationBinding(settings))) {
			this.abortActive('revoked');
			return;
		}
		if (this.isPausedSetting(settings)) {
			this.abortActive('paused');
			return;
		}
		if (this.activeJob?.frozen) {
			const gate = this.liveGate(this.activeJob.frozen);
			if (gate.status === 'paused') this.abortActive('paused');
			else if (gate.status === 'revoked') this.abortActive('revoked');
		}
	}

	private async reconcileState(): Promise<void> {
		await this.ensureLoaded();
		const state = this.state!;
		const settings = this.liveSettings();
		const now = this.nowValue();
		const root = await this.currentRoot();
		let changed = false;
		const rootChanged = state.memoryRoot !== undefined && state.memoryRoot !== root;
		if (state.memoryRoot === undefined) {
			state.memoryRoot = root;
			changed = true;
		} else if (rootChanged) {
			// 目录切换：旧目录的待复盘任务与预览立即失效，但每日/每月用量保持全局不重置。
			for (const job of state.queue) this.markProcessed(job.jobKey, 'discarded', 'memory-root-changed');
			state.queue = [];
			this.previews.clear();
			this.pendingEvents = [];
			this.eligibleTasks.clear();
			state.active = false;
			delete state.activatedAt;
			delete state.boundModel;
			delete state.revokedFor;
			state.memoryRoot = root;
			this.activationFloor = now;
			this.clearWake();
			this.abortActive('revoked');
			changed = true;
		}
		const binding = this.authorizationBinding(settings);
		const activeNow = this.isActiveSetting(settings);
		const pausedNow = this.isPausedSetting(settings);
		const bindingChanged = state.active === true && state.boundModel !== undefined && state.boundModel !== binding;
		if (rootChanged || !activeNow || state.revokedFor !== undefined || bindingChanged || pausedNow
			|| (this.lastPaused !== undefined && this.lastPaused !== pausedNow)) this.previews.clear();
		this.lastPaused = pausedNow;
		const usage = normalizeRetrospectiveUsage(state.usage, now);
		if (usage.day !== state.usage.day || usage.month !== state.usage.month
			|| usage.dayCalls !== state.usage.dayCalls || usage.monthCalls !== state.usage.monthCalls) {
			state.usage = usage;
			changed = true;
		}
		if (!activeNow) {
			if (state.active === true) { state.active = false; changed = true; }
			if (state.boundModel !== undefined) { state.boundModel = undefined; changed = true; }
			if (state.revokedFor !== undefined) { state.revokedFor = undefined; changed = true; }
			if (state.activatedAt !== undefined) { state.activatedAt = undefined; changed = true; }
			if (state.queue.length) { state.queue = []; changed = true; }
			if (this.pendingEvents.length || this.eligibleTasks.size) { this.pendingEvents = []; this.eligibleTasks.clear(); }
			this.activationFloor = undefined;
			this.clearWake();
			this.abortActive('revoked');
		} else if (state.revokedFor !== undefined) {
			if (state.active === true) { state.active = false; changed = true; }
			if (state.activatedAt !== undefined) { state.activatedAt = undefined; changed = true; }
			if (state.queue.length) { state.queue = []; changed = true; }
			if (this.pendingEvents.length || this.eligibleTasks.size) { this.pendingEvents = []; this.eligibleTasks.clear(); }
			this.clearWake();
			this.abortActive('revoked');
		} else if (state.active === true && state.boundModel !== undefined && state.boundModel !== binding) {
			state.revokedFor = binding;
			state.active = false;
			state.activatedAt = undefined;
			if (state.queue.length) state.queue = [];
			this.pendingEvents = [];
			this.eligibleTasks.clear();
			changed = true;
			this.clearWake();
			this.abortActive('revoked');
		} else if (state.active !== true) {
			state.active = true;
			state.activatedAt = state.activatedAt ?? this.activationFloor ?? now;
			state.boundModel = binding;
			this.activationFloor = undefined;
			changed = true;
		} else if (state.boundModel === undefined) {
			state.boundModel = binding;
			changed = true;
		} else if (state.boundModel === binding) {
			this.activationFloor = undefined;
		}
		if (this.isPausedSetting(settings)) this.abortActive('paused');
		if (changed) await this.persist();
	}

	private canRunNow(): boolean {
		if (!this.state) return false;
		const settings = this.liveSettings();
		return this.isActiveSetting(settings) && !this.isPausedSetting(settings)
			&& this.state.active === true && this.state.revokedFor === undefined;
	}

	private priceFor(choice: ModelChoice): { input: number; output: number } | undefined {
		try {
			const price = this.options.models?.modelPrice?.(choice);
			if (!price || !Number.isFinite(price.input) || !Number.isFinite(price.output) || price.input < 0 || price.output < 0) return undefined;
			return price;
		} catch {
			return undefined;
		}
	}

	private taskTokenCeiling(settings: MemoryRetrospectiveSettings): number {
		return (settings.maxInputBytes + RETROSPECTIVE_MAX_OUTPUT_TOKENS) * this.maxAttempts;
	}

	private taskCostCeiling(settings: MemoryRetrospectiveSettings, choice: ModelChoice): number | undefined {
		const price = this.priceFor(choice);
		if (!price) return undefined;
		return ((settings.maxInputBytes * price.input + RETROSPECTIVE_MAX_OUTPUT_TOKENS * price.output) / 1_000_000) * this.maxAttempts;
	}

	private receiverDetails(settings: MemoryRetrospectiveSettings, receiver: { choice: ModelChoice; destination: { baseUrl: string } }): RetrospectiveHistoryReceiver {
		const address = publicServiceAddress(receiver.destination.baseUrl);
		return {
			providerId: receiver.choice.providerId,
			model: receiver.choice.model,
			...(address ? { address } : {}),
			inherited: settings.model === null,
		};
	}

	private resolveReceiver(run: RetrospectiveRun | undefined, settings: MemoryRetrospectiveSettings):
		| { ok: true; choice: ModelChoice; destination: NonNullable<ReturnType<typeof queuedModelDestination>>; signature: string }
		| { ok: false; reason: string } {
		const models = this.options.models;
		if (!models) return { ok: false, reason: 'model-unavailable' };
		const configured = settings.model;
		if (configured) {
			if (this.options.isModelAvailable && !this.options.isModelAvailable(configured)) return { ok: false, reason: 'model-unavailable' };
			if (models.modelType) {
				const type = models.modelType(configured.providerId, configured.model);
				if (type !== undefined && type !== 'text') return { ok: false, reason: 'model-unavailable' };
			}
		}
		if (!configured && !run) return { ok: false, reason: 'model-unavailable' };
		const choice: ModelChoice = configured ?? { providerId: run?.model?.providerId ?? '', model: run?.model?.model ?? '' };
		if (!choice.providerId || !choice.model) return { ok: false, reason: 'model-unavailable' };
		if (!models.modelConnection) return { ok: false, reason: 'model-unavailable' };
		let destination: ReturnType<typeof queuedModelDestination>;
		try {
			destination = queuedModelDestination(choice, (providerId, model) => models.modelConnection!(providerId, model));
		} catch {
			destination = undefined;
		}
		if (!destination) return { ok: false, reason: 'model-unavailable' };
		if (!configured && run) {
			const route = run.destination?.route;
			if (route) {
				if (!sameQueuedDestination(destination, route)) return { ok: false, reason: 'receiver-changed' };
			} else {
				if (run.destination?.fingerprint && destination.fingerprint !== run.destination.fingerprint) {
					return { ok: false, reason: 'receiver-changed' };
				}
				if (run.destination?.address && !addressMatchesDestination(run.destination.address, destination)) {
					return { ok: false, reason: 'receiver-changed' };
				}
			}
		}
		let identity = '';
		try { identity = this.options.receiverIdentity?.(choice) ?? ''; } catch { identity = ''; }
		const signature = JSON.stringify([
			choice.providerId, choice.model,
			configured?.providerId ?? null, configured?.model ?? null,
			destination.baseUrl, destination.api, destination.fingerprint, identity,
		]);
		return { ok: true, choice, destination, signature };
	}

	private authorizationBinding(settings: MemoryRetrospectiveSettings): string {
		const modelKey = modelSettingsKey(settings.model);
		if (!settings.model) return modelKey;
		const receiver = this.resolveReceiver(undefined, settings);
		const material = JSON.stringify([modelKey, receiver.ok ? receiver.signature : 'unavailable']);
		return 'auth:' + createHash('sha256').update(material).digest('hex');
	}

	private liveGate(frozen?: FrozenReceiver): { status: 'run' | 'paused' | 'revoked'; reason?: string; settings: MemoryRetrospectiveSettings } {
		const settings = this.liveSettings();
		if (!this.isActiveSetting(settings)) return { status: 'revoked', reason: 'memory-disabled-or-unauthorized', settings };
		if (this.state?.revokedFor !== undefined) return { status: 'revoked', reason: 'receiver-switched', settings };
		if (this.isPausedSetting(settings)) return { status: 'paused', reason: 'paused', settings };
		if (!frozen) return { status: 'run', settings };
		if (!sameMemoryModelChoice(settings.model, frozen.modelSetting)) return { status: 'revoked', reason: 'receiver-switched', settings };
		const receiver = this.resolveReceiver(frozen.run, settings);
		if (!receiver.ok) return { status: 'revoked', reason: receiver.reason, settings };
		if (receiver.signature !== frozen.signature
			|| receiver.choice.providerId !== frozen.choice.providerId || receiver.choice.model !== frozen.choice.model
			|| !sameQueuedDestination(receiver.destination, frozen.destination)) {
			return { status: 'revoked', reason: 'receiver-switched', settings };
		}
		return { status: 'run', settings };
	}

	private authorizeSource(ref: MemorySourceRef, snapshot: RetrospectiveConversationSnapshot): Promise<string> {
		const authorizer = this.options.authorizeSource
			?? (this.options.conversationStore as { retrieval?: { authorizeMemorySource?: MemorySourceAuthorizer } } | undefined)?.retrieval?.authorizeMemorySource?.bind(
				(this.options.conversationStore as { retrieval?: { authorizeMemorySource?: MemorySourceAuthorizer } }).retrieval,
			);
		if (!authorizer) return Promise.resolve('valid');
		return (async () => {
			try {
				const decision = await authorizer(ref, snapshot);
				if (!decision || typeof decision.allowed !== 'boolean') return 'temporary';
				return decision.allowed ? 'valid' : decision.reason ?? (decision.permanent ? 'source-excluded-permanent' : 'source-excluded');
			} catch {
				return 'temporary';
			}
		})();
	}

	private async checkSource(
		ref: MemorySourceRef,
		snapshot: RetrospectiveConversationSnapshot,
	): Promise<string> {
		const store = { load: async (id: string) => {
			if (id !== snapshot.id) throw new MissingConversationError('对话不存在。');
			return snapshot;
		} };
		const checked = await checkConversationSource(store, ref);
		if (!checked.valid) return checked.reason === 'read-failed' ? 'temporary' : checked.reason;
		return this.authorizeSource(ref, snapshot);
	}

	private async loadRun(conversationId: string, taskId: string): Promise<
		| { ok: true; snapshot: RetrospectiveConversationSnapshot; run: RetrospectiveRun }
		| { ok: false; reason: string; temporary?: boolean }
	> {
		const reader = this.options.conversationStore;
		if (!reader) return { ok: false, reason: 'conversation-store-unavailable' };
		let snapshot: RetrospectiveConversationSnapshot;
		try {
			snapshot = await reader.load(conversationId);
		} catch (error) {
			if (error instanceof MissingConversationError || (error instanceof Error && error.name === 'MissingConversationError')) {
				return { ok: false, reason: 'source-missing' };
			}
			return { ok: false, reason: 'source-unavailable', temporary: true };
		}
		const run = snapshot.runs.find(item => item?.state?.taskId === taskId);
		if (!run) return { ok: false, reason: 'task-missing' };
		return { ok: true, snapshot, run };
	}

	private workspaceFor(run: RetrospectiveRun): string {
		try {
			const resolved = this.options.resolveWorkspace?.(run) ?? run.request.workspace?.path ?? this.options.vaultRoot;
			return normalizeWorkspacePath(resolved);
		} catch {
			return '';
		}
	}

	private async sourceRefFor(conversationId: string, taskId: string, snapshot: RetrospectiveConversationSnapshot): Promise<MemorySourceRef | undefined> {
		try {
			const store = { load: async (id: string) => {
				if (id !== snapshot.id) throw new MissingConversationError('对话不存在。');
				return snapshot;
			} };
			return await createConversationSourceRef(store, {
				conversationId, taskId, kind: 'task',
			});
		} catch {
			return undefined;
		}
	}

	private quotaBlock(now: number, settings: MemoryRetrospectiveSettings): { reason: 'daily' | 'monthly'; until: number } | undefined {
		const state = this.state;
		if (!state) return undefined;
		state.usage = normalizeRetrospectiveUsage(state.usage, now);
		if (state.usage.dayCalls >= settings.dailyLimit) return { reason: 'daily', until: nextDayStart(now) };
		if (state.usage.monthCalls >= settings.monthlyLimit) return { reason: 'monthly', until: nextMonthStart(now) };
		return undefined;
	}

	private consumeQuota(now: number): void {
		const state = this.state;
		if (!state) return;
		state.usage = normalizeRetrospectiveUsage(state.usage, now);
		state.usage = { ...state.usage, dayCalls: state.usage.dayCalls + 1, monthCalls: state.usage.monthCalls + 1 };
	}

	private nextRunnableJob(): RetrospectiveJob | undefined {
		const state = this.state;
		if (!state) return undefined;
		const now = this.nowValue();
		return state.queue.find(job => job.status === 'pending' && (job.nextAttemptAt === undefined || job.nextAttemptAt <= now));
	}

	private scheduleDrain(): void {
		if (this.disposed) return;
		if (this.drainPromise) {
			this.drainRequested = true;
			return;
		}
		this.drainPromise = this.runDrain().catch(() => undefined).finally(() => {
			this.drainPromise = undefined;
			if (this.drainRequested && !this.disposed) {
				this.drainRequested = false;
				this.scheduleDrain();
			}
		});
	}

	private async runDrain(): Promise<void> {
		await this.ensureLoaded();
		while (!this.disposed) {
			await this.reconcileState();
			await this.processPendingEvents();
			await this.reconcileState();
			if (!this.canRunNow()) { this.clearWake(); await this.persist(); return; }
			const settings = this.liveSettings();
			const quota = this.quotaBlock(this.nowValue(), settings);
			if (quota) {
				this.quotaPaused = quota;
				this.scheduleNextWake();
				await this.persist();
				return;
			}
			this.quotaPaused = undefined;
			const job = this.nextRunnableJob();
			if (!job) { this.scheduleNextWake(); await this.persist(); return; }
			await this.processJob(job);
			await this.persist();
		}
		this.clearWake();
	}

	private staleState(controller: AbortController, epoch: number): 'disposed' | 'paused' | 'revoked' | undefined {
		if (this.disposed) return 'disposed';
		const aborted = this.epoch !== epoch || controller.signal.aborted;
		if (aborted) {
			const reason = typeof controller.signal.reason === 'string' ? controller.signal.reason : '';
			if (reason === 'revoked') return 'revoked';
			if (reason === 'paused') return 'paused';
			return this.isPausedSetting() ? 'paused' : 'revoked';
		}
		const gate = this.liveGate();
		if (gate.status === 'paused') return 'paused';
		if (gate.status === 'revoked') return 'revoked';
		return undefined;
	}

	private async handleStaleJob(job: RetrospectiveJob, stale: 'disposed' | 'paused' | 'revoked' | undefined): Promise<boolean> {
		if (!stale) return false;
		if (stale === 'disposed') return true;
		if (stale === 'paused') {
			job.attempts = Math.max(0, job.attempts - 1);
			job.status = 'pending';
			delete job.nextAttemptAt;
			delete job.lastError;
			return true;
		}
		await this.discardJob(job, 'revoked');
		return true;
	}

	private async processPendingEvents(): Promise<void> {
		if (!this.state || !this.options.conversationStore || !this.canRunNow()) return;
		while (this.pendingEvents.length && !this.disposed) {
			const event = this.pendingEvents.shift()!;
			const key = this.keyOf(event.conversationId, event.taskId);
			const startedAt = this.eligibleTasks.get(key) ?? event.startedAt;
			this.eligibleTasks.delete(key);
			if (!this.state || !this.canRunNow()) continue;
			let loaded;
			try {
				loaded = await this.loadRun(event.conversationId, event.taskId);
			} catch {
				continue;
			}
			if (!loaded.ok) {
				if (!loaded.temporary) {
					// 任务记录已不存在：不保留空事件。
				}
				continue;
			}
			const { snapshot, run } = loaded;
			const eligibility = retrospectiveRunEligibility(run, { selection: 'auto' });
			if (!eligibility.eligible) continue;
			const created = run.state.createdAt;
			const activatedAt = this.state.activatedAt;
			if (typeof created === 'number' && created > 0 && activatedAt !== undefined && created < activatedAt) continue;
			const startedUnderActivation = startedAt !== undefined
				|| (typeof created === 'number' && created > 0 && activatedAt !== undefined && created >= activatedAt);
			if (!startedUnderActivation) continue;
			const workspacePath = this.workspaceFor(run);
			if (!workspacePath) continue;
			const source = await this.sourceRefFor(event.conversationId, event.taskId, snapshot);
			if (!source) continue;
			const jobKey = evidenceKey(source);
			if (this.state.processed[jobKey] || this.state.queue.some(job => job.jobKey === jobKey)) continue;
			const sourceState = await this.checkSource(source, snapshot);
			if (sourceState === 'temporary') {
				this.addDiagnostic(jobKey, 'source-unavailable', '复盘来源暂时不可读取，跳过本次处理。');
				continue;
			}
			if (sourceState !== 'valid') {
				this.markProcessed(jobKey, 'skipped', sourceState);
				continue;
			}
			const settings = this.liveSettings();
			const receiver = this.resolveReceiver(run, settings);
			const job: RetrospectiveJob = {
				jobKey, conversationId: event.conversationId, taskId: event.taskId, source,
				enqueuedAt: this.nowValue(), startedAt: startedAt ?? (typeof created === 'number' ? created : event.finishedAt),
				finishedAt: event.finishedAt, selection: 'auto', attempts: 0, status: 'pending',
				memoryRoot: await this.currentRoot(workspacePath),
				...(receiver.ok ? { receiverFingerprint: receiver.signature } : {}),
			};
			this.state.queue.push(job);
		}
	}

	private async processJob(job: RetrospectiveJob): Promise<void> {
		const controller = new AbortController();
		const active: ActiveJob = { jobKey: job.jobKey, conversationId: job.conversationId, controller };
		this.activeJob = active;
		const epoch = this.epoch;
		const now = () => this.nowValue();
		try {
			if (!this.canRunNow()) {
				await this.discardJob(job, 'revoked');
				return;
			}
			if (this.isPausedSetting()) return;
			const loaded = await this.loadRun(job.conversationId, job.taskId);
			if (!loaded.ok) {
				if (loaded.temporary) {
					await this.scheduleRetry(job, 'source-unavailable', new Error('SourceUnavailable'));
					return;
				}
				await this.discardJob(job, loaded.reason);
				return;
			}
			const { snapshot, run } = loaded;
			const eligibility = retrospectiveRunEligibility(run, { selection: job.selection === 'history' ? 'history' : 'auto' });
			if (!eligibility.eligible) {
				await this.skipJob(job, eligibility.reason ?? 'excluded-task');
				return;
			}
			const workspacePath = this.workspaceFor(run);
			if (!workspacePath) {
				await this.discardJob(job, 'workspace-unavailable');
				return;
			}
			const liveRoot = await this.currentRoot(workspacePath);
			if (job.memoryRoot && job.memoryRoot !== liveRoot) {
				await this.discardJob(job, 'memory-root-changed');
				return;
			}
			if (!job.memoryRoot) job.memoryRoot = liveRoot;
			const sourceState = await this.checkSource(job.source, snapshot);
			if (sourceState === 'temporary') {
				await this.scheduleRetry(job, 'source-unavailable', new Error('SourceUnavailable'));
				return;
			}
			if (sourceState !== 'valid') {
				await this.discardJob(job, sourceState);
				return;
			}
			const settings = this.liveSettings();
			if (!this.isActiveSetting(settings)) {
				await this.discardJob(job, 'memory-disabled-or-unauthorized');
				return;
			}
			if (this.isPausedSetting(settings)) return;
			const receiver = this.resolveReceiver(run, settings);
			if (!receiver.ok) {
				await this.discardJob(job, receiver.reason);
				return;
			}
			if (job.receiverFingerprint !== undefined && job.receiverFingerprint !== receiver.signature) {
				await this.discardJob(job, 'receiver-changed');
				return;
			}
			const evidence = collectRetrospectiveEvidence(run);
			if (!evidence.qualifies) {
				await this.skipJob(job, evidence.reason ?? 'not-significant');
				return;
			}
			const systemBytes = Buffer.byteLength(RETROSPECTIVE_SYSTEM_PROMPT, 'utf8') + 128;
			const promptBudget = settings.maxInputBytes - systemBytes;
			if (promptBudget < 32) {
				await this.skipJob(job, 'input-limit-too-small');
				return;
			}
			const promptInput = buildRetrospectivePrompt(evidence, promptBudget);
			if (!promptInput || !promptInput.prompt.trim()) {
				await this.skipJob(job, 'empty-retrospective-input');
				return;
			}
			if (Buffer.byteLength(RETROSPECTIVE_SYSTEM_PROMPT, 'utf8') + Buffer.byteLength(promptInput.prompt, 'utf8') > settings.maxInputBytes) {
				await this.skipJob(job, 'input-limit-too-large');
				return;
			}
			const quota = this.quotaBlock(now(), settings);
			if (quota) {
				this.quotaPaused = quota;
				return;
			}
			const frozen: FrozenReceiver = {
				choice: receiver.choice, modelSetting: settings.model, destination: receiver.destination,
				signature: receiver.signature, run,
			};
			active.frozen = frozen;
			if (await this.handleStaleJob(job, this.staleState(controller, epoch))) return;
			job.attempts += 1;
			this.consumeQuota(now());
			await this.persist();
			if (await this.handleStaleJob(job, this.staleState(controller, epoch))) return;
			const requestId = `memory-retro:${job.taskId}:${randomUUID()}`;
			const modelRequest: ModelRequest = {
				providerId: receiver.choice.providerId,
				model: receiver.choice.model,
				system: RETROSPECTIVE_SYSTEM_PROMPT,
				messages: [{ role: 'user', content: promptInput.prompt }],
				tools: [],
				maxTokens: 1_500,
				temperature: 0,
				signal: controller.signal,
				maxRetries: 0,
				containsLocalEvidence: true,
				requestCapture: {
					taskId: requestId, requestId, attempt: job.attempts - 1, containsLocalEvidence: true,
					record: async () => {},
				},
				usageKind: MEMORY_RECORD_KEY,
				beforeSend: async (address) => {
					await this.verifyLiveBeforeSend(job, frozen, address, controller.signal);
				},
				onTransmission: async (address) => {
					await this.verifyLiveBeforeSend(job, frozen, address, controller.signal);
				},
			};
			let response: ModelResponse;
			try {
				response = await this.options.models!.send(modelRequest);
			} catch (error) {
				if (this.disposed) return;
				const stale = this.staleState(controller, epoch);
				const reason = typeof controller.signal.reason === 'string' ? controller.signal.reason : '';
				const live = this.liveGate(frozen);
				const name = error instanceof Error ? error.name : '';
				if (stale === 'paused' || reason === 'paused' || name === 'Paused' || live.status === 'paused') {
					job.attempts = Math.max(0, job.attempts - 1);
					job.status = 'pending';
					delete job.nextAttemptAt;
					delete job.lastError;
					return;
				}
				if (name === 'SourceUnavailable') {
					await this.scheduleRetry(job, 'source-unavailable', error, false);
					return;
				}
				if (stale === 'revoked' || reason === 'revoked' || name === 'Revoked' || name === 'ReceiverMismatch' || live.status === 'revoked') {
					await this.discardJob(job, live.reason ?? 'revoked');
					return;
				}
				await this.retryOrFail(job, error);
				return;
			}
			const staleAfterResponse = this.staleState(controller, epoch);
			if (staleAfterResponse) {
				if (staleAfterResponse === 'disposed') return;
				if (staleAfterResponse === 'paused') {
					job.attempts = Math.max(0, job.attempts - 1);
					job.status = 'pending';
					delete job.nextAttemptAt;
					delete job.lastError;
					return;
				}
				await this.discardJob(job, 'revoked');
				return;
			}
			const afterResponseGate = this.liveGate(frozen);
			if (afterResponseGate.status !== 'run') {
				const gate = afterResponseGate;
				if (gate.status === 'paused') {
					job.attempts = Math.max(0, job.attempts - 1);
					job.status = 'pending';
					delete job.nextAttemptAt;
					delete job.lastError;
					return;
				}
				await this.discardJob(job, gate.reason ?? 'revoked');
				return;
			}
			// 发送后再次核对来源，删除、修改或排除来源时结果不得落地。
			const fresh = await this.loadRun(job.conversationId, job.taskId);
			if (this.disposed) return;
			if (this.staleState(controller, epoch)) {
				if (await this.handleStaleJob(job, this.staleState(controller, epoch))) return;
			}
			if (!fresh.ok) {
				if (fresh.temporary) {
					await this.scheduleRetry(job, 'source-unavailable', new Error('SourceUnavailable'), false);
					return;
				}
				await this.discardJob(job, fresh.reason);
				return;
			}
			const landingSource = await this.checkSource(job.source, fresh.snapshot);
			if (this.disposed) return;
			if (await this.handleStaleJob(job, this.staleState(controller, epoch))) return;
			if (landingSource === 'temporary') {
				await this.scheduleRetry(job, 'source-unavailable', new Error('SourceUnavailable'), false);
				return;
			}
			if (landingSource !== 'valid') {
				await this.discardJob(job, landingSource);
				return;
			}
			if (response.toolCalls?.length || response.progressOnly) {
				this.addDiagnostic(job.jobKey, 'unexpected-tool-call', '复盘模型返回了工具调用，结果已丢弃。');
				await this.skipJob(job, 'unexpected-tool-call');
				return;
			}
			if (response.stopReason !== 'end') {
				this.addDiagnostic(job.jobKey, 'incomplete-response', '复盘模型未完整返回结果。');
				await this.skipJob(job, 'incomplete-response');
				return;
			}
			if (!await this.rootMatches(job.memoryRoot, workspacePath)) {
				await this.discardJob(job, 'memory-root-changed');
				return;
			}
			const parsed = parseRetrospectiveResponse(response.content ?? '');
			if (parsed.error) {
				this.addDiagnostic(job.jobKey, parsed.error, '复盘响应格式无效，结果已丢弃。');
				await this.skipJob(job, parsed.error);
				return;
			}
			if (await this.handleStaleJob(job, this.staleState(controller, epoch))) return;
			const beforeWriteGate = this.liveGate(frozen);
			if (beforeWriteGate.status !== 'run') {
				if (beforeWriteGate.status === 'paused') {
					job.attempts = Math.max(0, job.attempts - 1);
					job.status = 'pending';
					delete job.nextAttemptAt;
					delete job.lastError;
					return;
				}
				await this.discardJob(job, beforeWriteGate.reason ?? 'revoked');
				return;
			}
			let saved = 0;
			let duplicates = 0;
			const savedEntries: RetrospectiveFeedbackEntry['entries'] = [];
			if (parsed.candidates.length) {
				const store = await this.options.memory.storeFor(workspacePath);
				await store.refresh().catch(() => undefined);
				if (await this.handleStaleJob(job, this.staleState(controller, epoch))) return;
				const beforeWrite = await this.verifyLandingSource(job, frozen, controller, epoch);
				if (beforeWrite !== 'ok') return;
				const sentText = promptInput.userMessages.map(message => message.text).join('\n');
				for (const raw of parsed.candidates) {
					if (this.disposed) return;
					if (await this.handleStaleJob(job, this.staleState(controller, epoch))) return;
					if (this.liveGate(frozen).status !== 'run') break;
					const validated = validateRetrospectiveCandidate(raw, evidence, promptInput.facts, promptInput.userMessages, sentText);
					if (!validated.ok) {
						this.addDiagnostic(job.jobKey, 'candidate-rejected-' + safeCode(validated.reason), '候选记忆未通过验证：' + safeCode(validated.reason));
						continue;
					}
					const candidate = validated.candidate;
					try {
						const result = await saveMemoryCandidate(store, {
							category: candidate.category,
							title: candidate.title,
							summary: candidate.summary,
							tags: candidate.tags,
							conditions: candidate.conditions,
							experience: candidate.experience,
							failures: candidate.failures,
							result: candidate.result,
							verification: candidate.verification,
							source: job.source,
							pending: candidate.pending,
							...(candidate.pendingStatus ? { pendingStatus: candidate.pendingStatus } : {}),
							...(candidate.pendingReason ? { pendingReason: candidate.pendingReason } : {}),
						});
						if (result.duplicate) duplicates += 1;
						else saved += 1;
						if (result.entry) {
							const status = result.entry.status === 'active' ? 'active' : result.entry.status === 'pending-validation' ? 'pending-validation' : 'pending';
							savedEntries.push({
								id: result.entry.id, version: result.entry.version, status, pending: result.entry.status !== 'active',
								...(result.entry.operationId ? { operationId: result.entry.operationId } : {}),
								versions: { [result.entry.id]: result.entry.version },
							});
						}
					} catch (error) {
						const reason = safeCode(errorCodeValue(error) ?? errorCode(error));
						this.addDiagnostic(job.jobKey, 'save-failed-' + reason, '保存复盘候选失败：' + reason);
					}
				}
			}
			if (this.disposed) return;
			if (await this.handleStaleJob(job, this.staleState(controller, epoch))) return;
			if ((saved || duplicates) && this.liveGate(frozen).status === 'run') {
				if (savedEntries.length && this.state) {
					this.state.feedback = [...(this.state.feedback ?? []), {
						id: 'retro-feedback-' + randomUUID(), at: this.nowValue(),
						conversationId: job.conversationId, taskId: job.taskId, workspacePath,
						memoryRoot: job.memoryRoot, saved, duplicates, entries: savedEntries,
					}].slice(-200);
					this.notify({ kind: 'feedback', conversationId: job.conversationId });
				}
				try {
					this.options.onCandidatesSaved?.({ workspacePath, conversationId: job.conversationId, taskId: job.taskId, saved, duplicates });
				} catch { /* 整理触发失败不能影响复盘落盘。 */ }
			}
			await this.completeJob(job, 'done', saved ? `saved:${saved}` : duplicates ? 'duplicates' : 'no-candidates');
		} finally {
			if (this.activeJob === active) this.activeJob = undefined;
			controller.abort('finished');
		}
	}

	private async verifyLandingSource(job: RetrospectiveJob, frozen: FrozenReceiver, controller: AbortController, epoch: number): Promise<'ok' | 'paused' | 'retry' | 'discarded' | 'disposed'> {
		if (job.memoryRoot && !await this.rootMatches(job.memoryRoot)) {
			await this.discardJob(job, 'memory-root-changed');
			return 'discarded';
		}
		const stale = this.staleState(controller, epoch);
		if (stale) {
			if (stale === 'disposed') return 'disposed';
			await this.handleStaleJob(job, stale);
			return stale === 'paused' ? 'paused' : 'discarded';
		}
		const gate = this.liveGate(frozen);
		if (gate.status === 'paused') {
			job.attempts = Math.max(0, job.attempts - 1);
			job.status = 'pending';
			delete job.nextAttemptAt;
			delete job.lastError;
			return 'paused';
		}
		if (gate.status === 'revoked') {
			await this.discardJob(job, gate.reason ?? 'revoked');
			return 'discarded';
		}
		const fresh = await this.loadRun(job.conversationId, job.taskId);
		if (this.disposed) return 'disposed';
		if (this.staleState(controller, epoch)) {
			const nowStale = this.staleState(controller, epoch)!;
			if (nowStale === 'disposed') return 'disposed';
			await this.handleStaleJob(job, nowStale);
			return nowStale === 'paused' ? 'paused' : 'discarded';
		}
		if (!fresh.ok) {
			if (fresh.temporary) {
				await this.scheduleRetry(job, 'source-unavailable', new Error('SourceUnavailable'), false);
				return 'retry';
			}
			await this.discardJob(job, fresh.reason);
			return 'discarded';
		}
		const state = await this.checkSource(job.source, fresh.snapshot);
		if (this.disposed) return 'disposed';
		if (this.staleState(controller, epoch)) {
			const nowStale = this.staleState(controller, epoch)!;
			if (nowStale === 'disposed') return 'disposed';
			await this.handleStaleJob(job, nowStale);
			return nowStale === 'paused' ? 'paused' : 'discarded';
		}
		if (state === 'temporary') {
			await this.scheduleRetry(job, 'source-unavailable', new Error('SourceUnavailable'), false);
			return 'retry';
		}
		if (state !== 'valid') {
			await this.discardJob(job, state);
			return 'discarded';
		}
		const again = this.liveGate(frozen);
		if (again.status !== 'run') {
			if (again.status === 'paused') {
				job.attempts = Math.max(0, job.attempts - 1);
				job.status = 'pending';
				delete job.nextAttemptAt;
				delete job.lastError;
				return 'paused';
			}
			await this.discardJob(job, again.reason ?? 'revoked');
			return 'discarded';
		}
		return 'ok';
	}

	private async verifyLiveBeforeSend(job: RetrospectiveJob, frozen: FrozenReceiver, address: string, signal: AbortSignal): Promise<void> {
		if (this.disposed) throw Object.assign(new Error('disposed'), { name: 'Revoked' });
		if (signal.aborted) throw signal.reason ?? new Error('Aborted');
		if (job.memoryRoot && !await this.rootMatches(job.memoryRoot)) throw Object.assign(new Error('memory-root-changed'), { name: 'Revoked' });
		const gate = this.liveGate(frozen);
		if (gate.status === 'paused') throw Object.assign(new Error('paused'), { name: 'Paused' });
		if (gate.status === 'revoked') throw Object.assign(new Error('revoked'), { name: 'Revoked' });
		if (!addressMatchesDestination(address, frozen.destination)) {
			throw Object.assign(new Error('receiver-mismatch'), { name: 'ReceiverMismatch' });
		}
		const loaded = await this.loadRun(job.conversationId, job.taskId);
		if (!loaded.ok) {
			if (loaded.temporary) throw Object.assign(new Error('source-unavailable'), { name: 'SourceUnavailable' });
			throw Object.assign(new Error('revoked'), { name: 'Revoked' });
		}
		const state = await this.checkSource(job.source, loaded.snapshot);
		if (state === 'temporary') throw Object.assign(new Error('source-unavailable'), { name: 'SourceUnavailable' });
		if (state !== 'valid') throw Object.assign(new Error('revoked'), { name: 'Revoked' });
		if (signal.aborted) throw signal.reason ?? new Error('Aborted');
	}

	private async retryOrFail(job: RetrospectiveJob, error: unknown): Promise<void> {
		const code = errorCode(error);
		job.lastError = code;
		if (job.attempts >= this.maxAttempts) {
			job.status = 'failed';
			delete job.nextAttemptAt;
			this.addDiagnostic(job.jobKey, 'retry-exhausted-' + code, '复盘模型调用多次失败，已暂停重试。');
			return;
		}
		job.status = 'pending';
		job.nextAttemptAt = this.nowValue() + retryDelay(this.retryBaseMs, job.attempts);
		this.addDiagnostic(job.jobKey, 'retry-' + code, '复盘模型调用失败，将按计划重试。');
	}

	private async scheduleRetry(job: RetrospectiveJob, code: string, error: unknown, countAttempt = true): Promise<void> {
		const safe = safeCode(code || errorCode(error));
		job.lastError = safe;
		if (countAttempt) job.attempts += 1;
		if (job.attempts >= this.maxAttempts) {
			job.status = 'failed';
			delete job.nextAttemptAt;
			this.addDiagnostic(job.jobKey, 'retry-exhausted-' + safe, '复盘来源暂时不可用，已暂停重试。');
			return;
		}
		job.status = 'pending';
		job.nextAttemptAt = this.nowValue() + retryDelay(this.retryBaseMs, Math.max(1, job.attempts));
		this.addDiagnostic(job.jobKey, 'retry-' + safe, '复盘来源暂时不可用，将按计划重试。');
	}

	private async completeJob(job: RetrospectiveJob, outcome: 'done' | 'skipped' | 'discarded', reason: string): Promise<void> {
		this.removeFromQueue(job.jobKey);
		this.markProcessed(job.jobKey, outcome, reason);
		await this.persist();
	}

	private async skipJob(job: RetrospectiveJob, reason: string): Promise<void> {
		await this.completeJob(job, 'skipped', reason);
	}

	private async discardJob(job: RetrospectiveJob, reason: string): Promise<void> {
		await this.completeJob(job, 'discarded', reason);
	}

	notifyCommitted(conversationId: string, entries: readonly RetrospectiveCommitEntry[]): void {
		if (this.disposed) return;
		const settings = this.liveSettings();
		const accepting = this.isActiveSetting(settings) && this.state?.revokedFor === undefined;
		for (const entry of entries) {
			if (!entry || typeof entry !== 'object') continue;
			if (entry.type === 'start' && entry.task?.id) {
				if (accepting) {
					const key = this.keyOf(conversationId, entry.task.id);
					const created = typeof entry.task.createdAt === 'number' ? entry.task.createdAt : undefined;
					const floor = this.state?.activatedAt ?? this.activationFloor;
					if (floor === undefined || created === undefined || created <= 0 || created >= floor) {
						this.eligibleTasks.set(key, created ?? this.nowValue());
						if (this.eligibleTasks.size > 200) {
							const first = this.eligibleTasks.keys().next().value;
							if (first !== undefined) this.eligibleTasks.delete(first);
						}
					}
				}
				continue;
			}
			if (entry.type === 'finish' && entry.taskId && (entry.status === 'done' || entry.status === 'file-changes-done')) {
				if (!accepting) continue;
				const key = this.keyOf(conversationId, entry.taskId);
				this.pendingEvents.push({
					conversationId, taskId: entry.taskId, status: entry.status,
					finishedAt: typeof entry.finishedAt === 'number' ? entry.finishedAt : this.nowValue(),
					...(this.eligibleTasks.has(key) ? { startedAt: this.eligibleTasks.get(key) } : {}),
				});
				if (this.pendingEvents.length > 200) this.pendingEvents.splice(0, this.pendingEvents.length - 200);
				this.scheduleDrain();
			}
		}
	}

	notifyConversationDeleted(conversationId: string): void {
		if (this.disposed) return;
		if (this.activeJob?.conversationId === conversationId) this.abortActive('revoked');
		void (async () => {
			await this.ensureLoaded();
			const state = this.state;
			if (!state) return;
			const before = state.queue.length;
			state.queue = state.queue.filter(job => {
				if (job.conversationId !== conversationId) return true;
				this.markProcessed(job.jobKey, 'discarded', 'source-deleted');
				return false;
			});
			if (state.queue.length !== before) await this.persist();
		})().catch(() => undefined);
	}

	async previewHistory(request: RetrospectiveHistoryRequest): Promise<RetrospectiveHistoryPreview> {
		await this.ensureLoaded();
		const memoryRoot = await this.currentRoot(request.workspacePaths?.[0]);
		const collected = await this.collectHistory(request);
		const settings = this.liveSettings();
		const token = randomUUID();
		const expiresAt = this.nowValue() + 10 * 60_000;
		for (const [key, record] of this.previews) {
			if (record.expiresAt <= this.nowValue()) this.previews.delete(key);
		}
		while (this.previews.size >= 50) {
			const oldest = this.previews.keys().next().value;
			if (oldest === undefined) break;
			this.previews.delete(oldest);
		}
		const tasks: PreviewTask[] = [];
		const blocked: PreviewBlocked[] = [];
		for (const item of collected.items) {
			const visible: RetrospectiveHistoryPreviewItem = {
				conversationId: item.conversationId, taskId: item.taskId, workspacePath: item.workspacePath,
				...(item.finishedAt !== undefined ? { finishedAt: item.finishedAt } : {}),
				eligible: item.eligible, ...(item.qualified !== undefined ? { qualified: item.qualified } : {}),
				...(item.reason ? { reason: item.reason } : {}),
				...(item.verificationFacts !== undefined ? { verificationFacts: item.verificationFacts } : {}),
				...(item.alreadyProcessed !== undefined ? { alreadyProcessed: item.alreadyProcessed } : {}),
				...(item.sourceVersion ? { sourceVersion: item.sourceVersion } : {}),
				...(item.queueable !== undefined ? { queueable: item.queueable } : {}),
			};
			void visible;
			if (item.queueable && item.source && item.receiverFingerprint && item.workspacePath) {
				tasks.push({
					conversationId: item.conversationId, taskId: item.taskId, workspacePath: item.workspacePath,
					source: item.source, sourceVersion: item.source.sourceVersion, jobKey: evidenceKey(item.source),
					receiverFingerprint: item.receiverFingerprint,
					...(item.finishedAt !== undefined ? { finishedAt: item.finishedAt } : {}),
				});
			} else if (!item.alreadyProcessed) {
				blocked.push({
					conversationId: item.conversationId, taskId: item.taskId, workspacePath: item.workspacePath,
					...(item.finishedAt !== undefined ? { finishedAt: item.finishedAt } : {}),
					eligible: item.eligible, ...(item.qualified !== undefined ? { qualified: item.qualified } : {}),
					reason: item.reason ?? (item.queueable === false ? 'not-queueable' : 'not-selected'),
					...(item.sourceVersion ? { sourceVersion: item.sourceVersion } : {}),
				});
			}
		}
		if (!await this.rootMatches(memoryRoot, collected.workspacePaths[0])) {
			throw new Error('记忆根目录已切换，请重新预览。');
		}
		const record: PreviewRecord = {
			token, expiresAt, memoryRoot, workspacePaths: collected.workspacePaths, tasks, blocked,
			binding: this.authorizationBinding(settings),
		};
		this.previews.set(token, record);
		const visibleItems = collected.items.map(({ source: _source, run: _run, receiverFingerprint: _fingerprint, ...item }) => item);
		const queueable = visibleItems.filter(item => item.queueable);
		let costTotal = 0;
		let costKnown = queueable.length > 0;
		for (const item of queueable) {
			if (item.estimatedCostUsd === undefined) costKnown = false;
			else costTotal += item.estimatedCostUsd;
		}
		const tokenCeiling = this.taskTokenCeiling(settings);
		return {
			items: visibleItems,
			truncated: collected.truncated, token, previewToken: token, expiresAt,
			maxAttempts: this.maxAttempts,
			estimate: {
				calls: queueable.length,
				inputTokensPerCall: settings.maxInputBytes,
				outputTokensPerCall: RETROSPECTIVE_MAX_OUTPUT_TOKENS,
				attempts: this.maxAttempts,
				totalTokens: queueable.length * tokenCeiling,
				...(costKnown ? { costUsd: costTotal } : {}),
				costKnown,
			},
		};
	}

	async enqueueHistory(request: RetrospectiveHistoryRequest): Promise<RetrospectiveHistoryEnqueueResult> {
		const rawRequest = request as RetrospectiveHistoryRequest & { token?: string; selectionToken?: string; preview?: { token?: string } };
		const token = request?.previewToken ?? rawRequest?.token ?? rawRequest?.selectionToken ?? rawRequest?.preview?.token;
		if (!token || typeof token !== 'string') throw new Error('历史复盘必须先预览并确认所选任务。');
		const record = this.previews.get(token);
		if (!record || record.expiresAt <= this.nowValue()) {
			if (record) this.previews.delete(token);
			throw new Error('历史复盘预览已过期或不存在，请重新预览确认。');
		}
		// 在任何 await 前同步占用确认令牌，防止并发提交同一令牌重复入队。
		if (record.inFlight) throw new Error('该历史复盘确认正在处理中，请勿重复提交。');
		record.inFlight = true;
		try {
			await this.ensureLoaded();
			if (this.previews.get(token) !== record || record.expiresAt <= this.nowValue()) {
				this.previews.delete(token);
				throw new Error('历史复盘预览已过期或已失效，请重新预览确认。');
			}
			const settings = this.liveSettings();
			if (!this.isActiveSetting(settings) || this.state?.revokedFor !== undefined) {
				throw new Error('长期记忆复盘未启用或未授权。');
			}
			if (this.isPausedSetting(settings)) {
				this.previews.delete(token);
				throw new Error('复盘已暂停，历史预览确认已失效。');
			}
			if (record.binding !== this.authorizationBinding(settings)) {
				this.previews.delete(token);
				throw new Error('复盘授权已变化，历史预览确认已失效。');
			}
			if (!request || !Array.isArray(request.workspacePaths) || !request.workspacePaths.length) throw new Error('必须显式选择工作区范围。');
			const selected: string[] = [];
			for (const raw of request.workspacePaths) {
				if (typeof raw !== 'string' || !raw.trim()) throw new Error('工作区路径无效。');
				const normalized = normalizeWorkspacePath(raw);
				if (!selected.includes(normalized)) selected.push(normalized);
			}
			if (selected.length !== record.workspacePaths.length || selected.some(workspace => !record.workspacePaths.includes(workspace))) {
				throw new Error('历史复盘预览的工作区范围已变化，请重新预览确认。');
			}
			if (!await this.rootMatches(record.memoryRoot, selected[0])) {
				this.previews.delete(token);
				throw new Error('记忆根目录已切换，历史预览确认已失效，请重新预览确认。');
			}
			for (const workspace of selected) {
				let allowed = false;
				try { allowed = await request.authorize(workspace) === true; } catch { allowed = false; }
				if (!allowed) throw new Error('未授权访问所选工作区的历史。');
			}
			let selectedTasks = [...record.tasks];
			let selectedBlocked = [...record.blocked];
			if (request.conversationIds !== undefined) {
				if (!Array.isArray(request.conversationIds)) throw new Error('对话选择无效。');
				const ids = new Set<string>();
				for (const id of request.conversationIds as unknown[]) {
					if (typeof id !== 'string') throw new Error('对话选择无效。');
					ids.add(id);
				}
				selectedTasks = selectedTasks.filter(task => ids.has(task.conversationId));
				selectedBlocked = selectedBlocked.filter(item => ids.has(item.conversationId));
			}
			if (request.taskIds !== undefined) {
				if (!Array.isArray(request.taskIds)) throw new Error('任务选择无效。');
				const ids = new Set<string>();
				for (const id of request.taskIds as unknown[]) {
					if (typeof id !== 'string') throw new Error('任务选择无效。');
					ids.add(id);
				}
				const known = new Set([...record.tasks.map(task => task.taskId), ...record.blocked.map(item => item.taskId)]);
				for (const id of ids) if (!known.has(id)) throw new Error('所选任务不在本次预览确认范围内。');
				selectedTasks = selectedTasks.filter(task => ids.has(task.taskId));
				selectedBlocked = selectedBlocked.filter(item => ids.has(item.taskId));
			}
			const resultItems: (RetrospectiveHistoryPreviewItem & { enqueued: boolean })[] = [];
			let skipped = 0;
			for (const item of selectedBlocked) {
				resultItems.push({
					conversationId: item.conversationId, taskId: item.taskId, workspacePath: item.workspacePath,
					...(item.finishedAt !== undefined ? { finishedAt: item.finishedAt } : {}),
					eligible: item.eligible, ...(item.qualified !== undefined ? { qualified: item.qualified } : {}),
					reason: item.reason, ...(item.sourceVersion ? { sourceVersion: item.sourceVersion } : {}),
					queueable: false, enqueued: false,
				});
				skipped += 1;
			}
			const prepared: { task: PreviewTask; job: RetrospectiveJob }[] = [];
			for (const task of selectedTasks) {
				if (this.state!.processed[task.jobKey] || this.state!.queue.some(job => job.jobKey === task.jobKey)) {
					skipped += 1;
					resultItems.push({
						conversationId: task.conversationId, taskId: task.taskId, workspacePath: task.workspacePath,
						...(task.finishedAt !== undefined ? { finishedAt: task.finishedAt } : {}),
						eligible: true, qualified: true, alreadyProcessed: true, sourceVersion: task.sourceVersion,
						queueable: true, enqueued: false,
					});
					continue;
				}
				const loaded = await this.loadRun(task.conversationId, task.taskId);
				if (!loaded.ok) throw new Error('历史复盘预览的内容已变化，请重新预览确认。');
				const eligibility = retrospectiveRunEligibility(loaded.run, { selection: 'history' });
				if (!eligibility.eligible) throw new Error('历史复盘预览的任务已不可用，请重新预览确认。');
				if (this.workspaceFor(loaded.run) !== task.workspacePath) throw new Error('历史复盘预览的工作区已变化，请重新预览确认。');
				const sourceState = await this.checkSource(task.source, loaded.snapshot);
				if (sourceState !== 'valid') throw new Error('历史复盘预览的来源已变化或已撤回，请重新预览确认。');
				const evidence = collectRetrospectiveEvidence(loaded.run);
				if (!evidence.qualifies) throw new Error('历史复盘预览的任务已不再满足条件，请重新预览确认。');
				const receiver = this.resolveReceiver(loaded.run, settings);
				if (!receiver.ok || receiver.signature !== task.receiverFingerprint) {
					throw new Error('复盘接收方未确定或已变化，请重新预览确认。');
				}
				prepared.push({
					task,
					job: {
						jobKey: task.jobKey, conversationId: task.conversationId, taskId: task.taskId, source: task.source,
						enqueuedAt: this.nowValue(), startedAt: loaded.run.state.createdAt ?? task.finishedAt ?? this.nowValue(),
						finishedAt: task.finishedAt ?? loaded.run.state.finishedAt ?? this.nowValue(),
						selection: 'history', attempts: 0, status: 'pending', receiverFingerprint: task.receiverFingerprint,
						memoryRoot: record.memoryRoot,
					},
				});
			}
			if (!await this.rootMatches(record.memoryRoot, selected[0])) {
				this.previews.delete(token);
				throw new Error('记忆根目录已切换，历史预览确认已失效，请重新预览确认。');
			}
			// 提交点同步核对同源键：并发的另一个预览令牌也可能已把同一证据加入队列。
			if (this.previews.get(token) !== record || record.expiresAt <= this.nowValue()) {
				this.previews.delete(token);
				throw new Error('历史复盘预览已过期或已失效，请重新预览确认。');
			}
			const committedKeys = new Set<string>();
			const jobsToAdd: RetrospectiveJob[] = [];
			for (const { task, job } of prepared) {
				const duplicate = this.state!.processed[job.jobKey]
					|| this.state!.queue.some(existing => existing.jobKey === job.jobKey) || committedKeys.has(job.jobKey);
				if (duplicate) {
					skipped += 1;
					resultItems.push({
						conversationId: task.conversationId, taskId: task.taskId, workspacePath: task.workspacePath,
						...(task.finishedAt !== undefined ? { finishedAt: task.finishedAt } : {}),
						eligible: true, qualified: true, alreadyProcessed: true, sourceVersion: task.sourceVersion,
						queueable: true, enqueued: false,
					});
					continue;
				}
				committedKeys.add(job.jobKey);
				jobsToAdd.push(job);
				resultItems.push({
					conversationId: task.conversationId, taskId: task.taskId, workspacePath: task.workspacePath,
					...(task.finishedAt !== undefined ? { finishedAt: task.finishedAt } : {}),
					eligible: true, qualified: true, sourceVersion: task.sourceVersion, queueable: true, enqueued: true,
				});
			}
			for (const job of jobsToAdd) this.state!.queue.push(job);
			if (jobsToAdd.length) await this.persist();
			this.scheduleDrain();
			return { enqueued: jobsToAdd.length, skipped, items: resultItems };
		} finally {
			record.inFlight = false;
		}
	}

	private async collectHistory(request: RetrospectiveHistoryRequest): Promise<{
		items: (RetrospectiveHistoryPreviewItem & {
			source?: MemorySourceRef; run?: RetrospectiveRun; receiverFingerprint?: string; queueable?: boolean;
		})[];
		truncated: boolean;
		workspacePaths: string[];
	}> {
		if (!request || !Array.isArray(request.workspacePaths) || !request.workspacePaths.length) {
			throw new Error('必须显式选择工作区范围。');
		}
		const selected: string[] = [];
		for (const raw of request.workspacePaths) {
			if (typeof raw !== 'string' || !raw.trim()) throw new Error('工作区路径无效。');
			const normalized = normalizeWorkspacePath(raw);
			if (!selected.includes(normalized)) selected.push(normalized);
		}
		for (const workspace of selected) {
			let allowed = false;
			try { allowed = await request.authorize(workspace) === true; } catch { allowed = false; }
			if (!allowed) throw new Error('未授权访问所选工作区的历史。');
		}
		const selectedSet = new Set(selected);
		const limit = typeof request.limit === 'number' && Number.isSafeInteger(request.limit) && request.limit > 0
			? Math.min(request.limit, 100) : 20;
		const reader = this.options.conversationStore;
		if (!reader) throw new Error('找不到已提交的会话存储。');
		let conversationIds: string[] = [];
		if (request.conversationIds !== undefined) {
			if (!Array.isArray(request.conversationIds)) throw new Error('对话选择无效。');
			for (const id of request.conversationIds) {
				if (typeof id !== 'string' || !id.trim()) throw new Error('对话标识无效。');
				if (!conversationIds.includes(id.trim())) conversationIds.push(id.trim());
			}
		} else if (reader.list) {
			const rows = await reader.list();
			for (const row of rows) {
				if (!row || typeof row.id !== 'string') continue;
				const workspace = row.workspacePath ? normalizeWorkspacePath(row.workspacePath) : normalizeWorkspacePath(this.options.vaultRoot);
				if (selectedSet.has(workspace)) conversationIds.push(row.id);
				if (conversationIds.length >= 100) break;
			}
		} else {
			throw new Error('无法列出所选工作区的历史对话，请指定对话。');
		}
		if (request.taskIds !== undefined && !Array.isArray(request.taskIds)) throw new Error('任务选择无效。');
		const taskFilter = request.taskIds !== undefined ? new Set(request.taskIds) : undefined;
		const settings = this.liveSettings();
		const items: (RetrospectiveHistoryPreviewItem & {
			source?: MemorySourceRef; run?: RetrospectiveRun; receiverFingerprint?: string; queueable?: boolean;
		})[] = [];
		let truncated = false;
		for (const conversationId of conversationIds) {
			let snapshot: RetrospectiveConversationSnapshot;
			try { snapshot = await reader.load(conversationId); } catch { continue; }
			for (const run of [...snapshot.runs].reverse()) {
				const taskId = run?.state?.taskId;
				if (!taskId) continue;
				if (taskFilter && !taskFilter.has(taskId)) continue;
				const workspacePath = this.workspaceFor(run);
				if (!workspacePath || !selectedSet.has(workspacePath)) continue;
				if (items.length >= limit) { truncated = true; break; }
				const eligibility = retrospectiveRunEligibility(run, { selection: 'history' });
				if (!eligibility.eligible) {
					items.push({ conversationId, taskId, workspacePath, finishedAt: run.state.finishedAt, eligible: false, reason: eligibility.reason });
					continue;
				}
				const source = await this.sourceRefFor(conversationId, taskId, snapshot);
				if (!source) {
					items.push({ conversationId, taskId, workspacePath, finishedAt: run.state.finishedAt, eligible: false, reason: 'source-missing' });
					continue;
				}
				const jobKey = evidenceKey(source);
				const alreadyProcessed = Boolean(this.state?.processed[jobKey] || this.state?.queue.some(job => job.jobKey === jobKey));
				const sourceState = await this.checkSource(source, snapshot);
				if (sourceState !== 'valid') {
					items.push({ conversationId, taskId, workspacePath, finishedAt: run.state.finishedAt,
						eligible: false, qualified: false, reason: sourceState === 'temporary' ? 'source-unavailable' : sourceState,
						alreadyProcessed, sourceVersion: source.sourceVersion, queueable: false, source, run });
					continue;
				}
				const evidence = collectRetrospectiveEvidence(run);
				const receiver = this.resolveReceiver(run, settings);
				const queueable = Boolean(evidence.qualifies && !alreadyProcessed && receiver.ok);
				const cost = receiver.ok ? this.taskCostCeiling(settings, receiver.choice) : undefined;
				items.push({
					conversationId, taskId, workspacePath, finishedAt: run.state.finishedAt,
					eligible: true, qualified: evidence.qualifies,
					...(evidence.qualifies ? {} : { reason: evidence.reason ?? 'not-significant' }),
					...(evidence.qualifies && !alreadyProcessed && !receiver.ok ? { reason: receiver.reason } : {}),
					verificationFacts: evidence.facts.length, alreadyProcessed,
					sourceVersion: source.sourceVersion, queueable, source, run,
					...(receiver.ok ? {
						receiverFingerprint: receiver.signature,
						receiver: this.receiverDetails(settings, receiver),
						estimatedTokens: this.taskTokenCeiling(settings),
						...(cost !== undefined ? { estimatedCostUsd: cost } : {}),
					} : {}),
				});
			}
			if (truncated) break;
		}
		return { items, truncated, workspacePaths: selected };
	}

	async pause(): Promise<void> {
		await this.ensureLoaded();
		this.previews.clear();
		this.state!.paused = true;
		this.clearWake();
		this.abortActive('paused');
		await this.persist();
		this.notify();
	}

	async resume(): Promise<void> {
		await this.ensureLoaded();
		this.previews.clear();
		this.state!.paused = false;
		for (const job of this.state!.queue) {
			if (job.status === 'pending') delete job.nextAttemptAt;
		}
		this.quotaPaused = undefined;
		await this.persist();
		this.notify();
		this.scheduleDrain();
	}

	async retryFailed(): Promise<void> {
		await this.ensureLoaded();
		const now = this.nowValue();
		for (const job of this.state!.queue) {
			if (job.status === 'failed') {
				job.status = 'pending';
				job.attempts = 0;
				job.nextAttemptAt = now;
				delete job.lastError;
			}
		}
		await this.persist();
		this.notify();
		this.scheduleDrain();
	}

	async refresh(): Promise<void> {
		this.abortIfNeeded();
		await this.ensureLoaded();
		const settings = this.liveSettings();
		if (this.isActiveSetting(settings) && this.state && this.state.active !== true) this.activationFloor = this.nowValue();
		await this.reconcileState();
		if (this.isActiveSetting(settings) && this.state?.revokedFor === undefined) this.scheduleDrain();
		else this.clearWake();
		await this.persist();
		this.notify();
	}

	async flush(): Promise<void> {
		await this.ensureLoaded();
		for (let attempt = 0; attempt < 1_000 && !this.disposed; attempt++) {
			if (this.drainPromise) {
				await this.drainPromise;
				continue;
			}
			if (this.pendingEvents.length && this.canRunNow()) {
				this.scheduleDrain();
				continue;
			}
			await this.ensureLoaded();
			const settings = this.liveSettings();
			if (!this.canRunNow() || this.quotaBlock(this.nowValue(), settings)) return;
			if (!this.nextRunnableJob()) return;
			this.scheduleDrain();
		}
	}

	status(): MemoryRetrospectiveStatus {
		const settings = this.liveSettings();
		const state = this.state;
		const now = this.nowValue();
		const usage = state ? normalizeRetrospectiveUsage(state.usage, now) : emptyRetrospectiveUsage(now);
		let rootChanged = false;
		if (state?.memoryRoot && this.options.memoryRoot) {
			try { rootChanged = validateMemoryRoot(this.options.memoryRoot()) !== state.memoryRoot; } catch { rootChanged = true; }
		}
		const pending = rootChanged ? 0 : state?.queue.filter(job => job.status === 'pending' && job.nextAttemptAt === undefined).length ?? 0;
		const retrying = rootChanged ? 0 : state?.queue.filter(job => job.status === 'pending' && job.nextAttemptAt !== undefined).length ?? 0;
		const failed = rootChanged ? 0 : state?.queue.filter(job => job.status === 'failed').length ?? 0;
		const binding = this.authorizationBinding(settings);
		const active = !rootChanged && Boolean(state?.active) && this.isActiveSetting(settings) && !this.isPausedSetting(settings)
			&& state?.revokedFor === undefined && (settings.model === null || state?.boundModel === binding);
		const authorized = settings.authorized && this.isActiveSetting(settings) && state?.revokedFor === undefined;
		const quota = this.quotaBlock(now, settings);
		return {
			enabled: settings.enabled,
			authorized,
			active,
			paused: this.isPausedSetting(settings),
			processing: Boolean(this.activeJob),
			maxAttempts: this.maxAttempts,
			...(state?.activatedAt !== undefined ? { activatedAt: state.activatedAt } : {}),
			...(quota ? { quota: { reason: quota.reason, until: quota.until } } : this.quotaPaused ? { quota: this.quotaPaused } : {}),
			queue: { pending, retrying, failed },
			usage,
			diagnostics: state?.diagnostics.slice() ?? [],
		};
	}

	async feedback(conversationId?: string): Promise<RetrospectiveFeedbackEntry[]> {
		await this.ensureLoaded();
		const root = this.options.memoryRoot ? await this.currentRoot() : undefined;
		return structuredClone((this.state?.feedback ?? []).filter(item =>
			(!conversationId || item.conversationId === conversationId)
			&& (!root || !item.memoryRoot || item.memoryRoot === root)));
	}

	subscribe(listener: (change?: { kind?: 'feedback' | 'status'; conversationId?: string }) => void): () => void {
		this.listeners.add(listener);
		return () => { this.listeners.delete(listener); };
	}

	whenStopped(): Promise<void> { return this.persistChain; }

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.listeners.clear();
		this.epoch++;
		this.clearWake();
		const active = this.activeJob;
		this.activeJob = undefined;
		if (active && !active.controller.signal.aborted) active.controller.abort('revoked');
		this.pendingEvents = [];
		this.eligibleTasks.clear();
		this.previews.clear();
	}
}

/** 在真实 ConversationStore 上监听已成功落盘的 start/finish 与删除事件；不阻塞主任务。 */
export function withMemoryCommitObserver(
	store: ConversationStore,
	observer: Pick<MemoryRetrospectiveService, 'notifyCommitted' | 'notifyConversationDeleted'>,
): ConversationStore {
	return {
		...store,
		async append(id, entries, consumption) {
			await store.append(id, entries, consumption);
			try { observer.notifyCommitted(id, entries); } catch { /* 复盘事件不能影响对话落盘。 */ }
		},
		async delete(id, expected, signal, check, removed) {
			await store.delete(id, expected, signal, check, removed);
			try { observer.notifyConversationDeleted(id); } catch { /* 删除后的复盘撤权失败不阻断删除。 */ }
		},
	};
}

export function createMemoryRetrospectiveService(options: MemoryRetrospectiveServiceOptions): MemoryRetrospectiveService {
	return new MemoryRetrospectiveServiceImpl(options);
}
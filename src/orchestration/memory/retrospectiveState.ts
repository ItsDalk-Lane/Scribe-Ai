import { join } from 'node:path';
import { ensureStoredDirectory, readStoredJson, writeStoredJson } from '../storage/jsonFile';
import { MEMORY_PRIVATE_DIRECTORY } from './paths';
import { sanitizeSourceRef } from './sources';
import type { MemorySourceRef } from './types';

export type RetrospectiveJobStatus = 'pending' | 'failed';
export type RetrospectiveSelection = 'auto' | 'history';

/** 队列只保存来源定位与调度元数据，不保存聊天正文、摘录或模型响应。 */
export interface RetrospectiveJob {
	jobKey: string;
	conversationId: string;
	taskId: string;
	source: MemorySourceRef;
	enqueuedAt: number;
	startedAt: number;
	finishedAt: number;
	selection: RetrospectiveSelection;
	attempts: number;
	nextAttemptAt?: number;
	lastError?: string;
	/** 入队时冻结的接收方绑定摘要，切换模型或地址后旧任务不得继续。 */
	receiverFingerprint?: string;
	/** 入队时绑定的记忆根目录；目录切换后旧任务立即失效。 */
	memoryRoot?: string;
	status: RetrospectiveJobStatus;
}

export interface RetrospectiveDiagnostic {
	at: number;
	jobKey: string;
	code: string;
	/** 脱敏后的简短诊断，不含对话正文或凭据。 */
	message: string;
}

export interface RetrospectiveUsage {
	day: string;
	dayCalls: number;
	month: string;
	monthCalls: number;
}

export interface RetrospectiveFeedbackEntry {
	id: string;
	at: number;
	conversationId: string;
	taskId: string;
	workspacePath: string;
	memoryRoot?: string;
	saved: number;
	duplicates: number;
	entries: {
		id: string;
		version: number;
		status: 'active' | 'pending' | 'pending-validation';
		pending: boolean;
		operationId?: string;
		versions?: Record<string, number | null>;
	}[];
}

export interface MemoryRetrospectiveState {
	version: 1;
	active?: boolean;
	activatedAt?: number;
	paused?: boolean;
	/** 授权绑定的模型选择（JSON 文本）；变化即撤权。 */
	boundModel?: string;
	/** 因切换接收方被撤销授权后，记录被切换到的模型选择。 */
	revokedFor?: string;
	/** 当前队列绑定的记忆根目录；切换目录只丢弃旧目录待办，不重置全局用量。 */
	memoryRoot?: string;
	usage: RetrospectiveUsage;
	queue: RetrospectiveJob[];
	processed: Record<string, { at: number; outcome: 'done' | 'skipped' | 'discarded' | 'failed'; reason?: string }>;
	diagnostics: RetrospectiveDiagnostic[];
	/** 限量复盘反馈元数据：只有条目编号、版本与状态，不含记忆正文。 */
	feedback: RetrospectiveFeedbackEntry[];
}

const PROCESSED_LIMIT = 500;
const DIAGNOSTIC_LIMIT = 30;

function pad(value: number): string {
	return value < 10 ? '0' + value : String(value);
}

export function retrospectiveDayKey(at: number): string {
	const date = new Date(at);
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function retrospectiveMonthKey(at: number): string {
	const date = new Date(at);
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}`;
}

export function emptyRetrospectiveUsage(now = Date.now()): RetrospectiveUsage {
	return { day: retrospectiveDayKey(now), dayCalls: 0, month: retrospectiveMonthKey(now), monthCalls: 0 };
}

export function normalizeRetrospectiveUsage(usage: RetrospectiveUsage, now: number): RetrospectiveUsage {
	const day = retrospectiveDayKey(now);
	const month = retrospectiveMonthKey(now);
	return {
		day,
		dayCalls: usage.day === day ? usage.dayCalls : 0,
		month,
		monthCalls: usage.month === month ? usage.monthCalls : 0,
	};
}

export function emptyRetrospectiveState(now = Date.now()): MemoryRetrospectiveState {
	return { version: 1, usage: emptyRetrospectiveUsage(now), queue: [], processed: {}, diagnostics: [], feedback: [] };
}

function record(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nonEmptyString(value: unknown, limit = 512): value is string {
	return typeof value === 'string' && value.length > 0 && value.length <= limit;
}

function timestamp(value: unknown): value is number {
	return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function validJob(value: unknown): value is RetrospectiveJob {
	if (!record(value)) return false;
	if (!nonEmptyString(value.jobKey, 256) || !nonEmptyString(value.conversationId) || !nonEmptyString(value.taskId)) return false;
	if (!timestamp(value.enqueuedAt) || !timestamp(value.startedAt) || !timestamp(value.finishedAt)) return false;
	if (value.selection !== 'auto' && value.selection !== 'history') return false;
	if (value.status !== 'pending' && value.status !== 'failed') return false;
	if (typeof value.attempts !== 'number' || !Number.isSafeInteger(value.attempts) || value.attempts < 0 || value.attempts > 100) return false;
	if (value.nextAttemptAt !== undefined && !timestamp(value.nextAttemptAt)) return false;
	if (value.lastError !== undefined && (typeof value.lastError !== 'string' || value.lastError.length > 500)) return false;
	if (value.receiverFingerprint !== undefined && (typeof value.receiverFingerprint !== 'string' || value.receiverFingerprint.length > 1024)) return false;
	if (value.memoryRoot !== undefined && (typeof value.memoryRoot !== 'string' || value.memoryRoot.length === 0 || value.memoryRoot.length > 512)) return false;
	try {
		const source = sanitizeSourceRef(value.source);
		if (source.conversationId !== value.conversationId || source.taskId !== value.taskId) return false;
	} catch {
		return false;
	}
	return true;
}

export function validateRetrospectiveState(value: unknown): MemoryRetrospectiveState {
	if (!record(value) || value.version !== 1) throw new Error('记忆复盘队列格式无效。');
	if (value.active !== undefined && typeof value.active !== 'boolean') throw new Error('记忆复盘队列格式无效。');
	if (value.activatedAt !== undefined && !timestamp(value.activatedAt)) throw new Error('记忆复盘队列格式无效。');
	if (value.paused !== undefined && typeof value.paused !== 'boolean') throw new Error('记忆复盘队列格式无效。');
	if (value.boundModel !== undefined && (typeof value.boundModel !== 'string' || value.boundModel.length > 1024)) throw new Error('记忆复盘队列格式无效。');
	if (value.revokedFor !== undefined && (typeof value.revokedFor !== 'string' || value.revokedFor.length > 1024)) throw new Error('记忆复盘队列格式无效。');
	if (value.memoryRoot !== undefined && (typeof value.memoryRoot !== 'string' || value.memoryRoot.length === 0 || value.memoryRoot.length > 512)) throw new Error('记忆复盘队列格式无效。');
	const usage = value.usage;
	if (!record(usage) || typeof usage.day !== 'string' || typeof usage.month !== 'string'
		|| typeof usage.dayCalls !== 'number' || !Number.isSafeInteger(usage.dayCalls) || usage.dayCalls < 0
		|| typeof usage.monthCalls !== 'number' || !Number.isSafeInteger(usage.monthCalls) || usage.monthCalls < 0) {
		throw new Error('记忆复盘用量记录格式无效。');
	}
	if (!Array.isArray(value.queue) || value.queue.length > 1_000 || !value.queue.every(validJob)) throw new Error('记忆复盘队列格式无效。');
	if (!record(value.processed)) throw new Error('记忆复盘处理记录格式无效。');
	const processed: MemoryRetrospectiveState['processed'] = {};
	for (const [key, item] of Object.entries(value.processed)) {
		if (!nonEmptyString(key, 256) || !record(item) || !timestamp(item.at)
			|| !['done', 'skipped', 'discarded', 'failed'].includes(String(item.outcome))
			|| (item.reason !== undefined && (typeof item.reason !== 'string' || item.reason.length > 256))) {
			throw new Error('记忆复盘处理记录格式无效。');
		}
		processed[key] = { at: item.at, outcome: item.outcome as 'done' | 'skipped' | 'discarded' | 'failed',
			...(typeof item.reason === 'string' ? { reason: item.reason } : {}) };
	}
	if (!Array.isArray(value.diagnostics) || value.diagnostics.length > 200) throw new Error('记忆复盘诊断记录格式无效。');
	const diagnostics: RetrospectiveDiagnostic[] = [];
	for (const item of value.diagnostics) {
		if (!record(item) || !timestamp(item.at) || typeof item.jobKey !== 'string' || item.jobKey.length > 256
			|| typeof item.code !== 'string' || item.code.length > 128
			|| typeof item.message !== 'string' || item.message.length > 500) {
			throw new Error('记忆复盘诊断记录格式无效。');
		}
		diagnostics.push({ at: item.at, jobKey: item.jobKey, code: item.code, message: item.message });
	}
	const feedback: RetrospectiveFeedbackEntry[] = [];
	if (value.feedback !== undefined) {
		if (!Array.isArray(value.feedback) || value.feedback.length > 500) throw new Error('记忆复盘反馈记录格式无效。');
		for (const item of value.feedback) {
			if (!record(item) || !nonEmptyString(item.id, 128) || !timestamp(item.at)
				|| !nonEmptyString(item.conversationId) || !nonEmptyString(item.taskId) || !nonEmptyString(item.workspacePath, 2048)
				|| (item.memoryRoot !== undefined && !nonEmptyString(item.memoryRoot, 512))
				|| typeof item.saved !== 'number' || !Number.isSafeInteger(item.saved) || item.saved < 0
				|| typeof item.duplicates !== 'number' || !Number.isSafeInteger(item.duplicates) || item.duplicates < 0
				|| !Array.isArray(item.entries) || item.entries.length > 200) throw new Error('记忆复盘反馈记录格式无效。');
			const entries: RetrospectiveFeedbackEntry['entries'] = [];
			for (const entry of item.entries) {
				if (!record(entry) || !nonEmptyString(entry.id, 128) || typeof entry.version !== 'number' || !Number.isSafeInteger(entry.version) || entry.version < 1
					|| !['active', 'pending', 'pending-validation'].includes(String(entry.status)) || typeof entry.pending !== 'boolean'
					|| (entry.operationId !== undefined && !nonEmptyString(entry.operationId, 128)) || (entry.versions !== undefined && !record(entry.versions))) {
					throw new Error('记忆复盘反馈记录格式无效。');
				}
				entries.push({ id: entry.id, version: entry.version, status: entry.status as RetrospectiveFeedbackEntry['entries'][number]['status'], pending: entry.pending,
					...(entry.operationId ? { operationId: entry.operationId } : {}),
					...(entry.versions ? { versions: Object.fromEntries(Object.entries(entry.versions).filter(([, v]) => v === null || (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0))) as Record<string, number | null> } : {}) });
			}
			feedback.push({ id: item.id, at: item.at, conversationId: item.conversationId, taskId: item.taskId, workspacePath: item.workspacePath,
				...(item.memoryRoot ? { memoryRoot: item.memoryRoot } : {}), saved: item.saved, duplicates: item.duplicates, entries });
		}
	}
	return { version: 1, ...(value.active === true ? { active: true } : value.active === false ? { active: false } : {}),
		...(value.activatedAt !== undefined ? { activatedAt: value.activatedAt } : {}),
		...(value.paused === true ? { paused: true } : {}),
		...(typeof value.boundModel === 'string' ? { boundModel: value.boundModel } : {}),
		...(typeof value.revokedFor === 'string' ? { revokedFor: value.revokedFor } : {}),
		...(typeof value.memoryRoot === 'string' ? { memoryRoot: value.memoryRoot } : {}),
		usage: { day: usage.day, dayCalls: usage.dayCalls, month: usage.month, monthCalls: usage.monthCalls },
		queue: value.queue.map(job => ({ ...job, source: sanitizeSourceRef(job.source) })),
		processed, diagnostics, feedback };
}

export function pruneRetrospectiveState(state: MemoryRetrospectiveState): MemoryRetrospectiveState {
	const processedEntries = Object.entries(state.processed).sort((a, b) => b[1].at - a[1].at).slice(0, PROCESSED_LIMIT);
	const diagnostics = state.diagnostics.slice(-DIAGNOSTIC_LIMIT);
	const feedback = (state.feedback ?? []).slice(-200);
	return { ...state, processed: Object.fromEntries(processedEntries), diagnostics, feedback };
}

export interface MemoryRetrospectiveStateStore {
	load(): Promise<MemoryRetrospectiveState | undefined>;
	save(state: MemoryRetrospectiveState): Promise<void>;
}

export function createFileRetrospectiveStateStore(vaultRoot: string): MemoryRetrospectiveStateStore {
	const directory = join(vaultRoot, ...MEMORY_PRIVATE_DIRECTORY.split('/'));
	const file = join(directory, 'retrospective.json');
	return {
		async load() {
			const raw = await readStoredJson(file);
			if (raw === undefined) return undefined;
			return validateRetrospectiveState(raw);
		},
		async save(state) {
			const valid = validateRetrospectiveState(pruneRetrospectiveState(state));
			await ensureStoredDirectory(join(vaultRoot, '.scribe-ai'));
			await ensureStoredDirectory(directory);
			await writeStoredJson(file, valid);
		},
	};
}

export function createMemoryRetrospectiveStateStore(initial?: MemoryRetrospectiveState): MemoryRetrospectiveStateStore {
	let current = initial ? structuredClone(validateRetrospectiveState(initial)) : undefined;
	return {
		async load() {
			return current ? structuredClone(current) : undefined;
		},
		async save(state) {
			current = structuredClone(validateRetrospectiveState(pruneRetrospectiveState(state)));
		},
	};
}
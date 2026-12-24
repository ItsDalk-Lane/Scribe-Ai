import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { ensureStoredDirectory, readStoredJson, writeStoredJson } from '../storage/jsonFile';
import { DEFAULT_MEMORY_ROOT, MEMORY_PRIVATE_DIRECTORY, safeMemoryRelativePath, validateMemoryRoot } from './paths';
import { MemoryError } from './types';

export interface MemoryLocation {
	id: string;
	path: string;
	version: number;
	fileHash: string;
	coreHash: string;
	updatedAt: number;
	/** 该条目的规范化来源身份哈希（含已撤回项），用于外部删除后的排除与防复活。 */
	sourceKeys: string[];
	/** 停用期间核心内容发生变化，恢复前必须重新验证。 */
	validationRequired?: boolean;
}

export interface MemoryTombstone {
	id: string;
	path: string;
	/** 只保存来源身份哈希，不保存正文。 */
	sources: string[];
	deletedAt: number;
	reason: 'deleted' | 'rejected' | 'purged';
}

export interface MemoryExclusion {
	entryId: string;
	at: number;
	reason: string;
}

/** 撤销记录只保留旧正文用于恢复，以及新内容的哈希用于核对。 */
export interface MemoryUndoFile {
	path: string;
	before: string | null;
	afterHash: string | null;
}

export interface MemoryUndoRecord {
	id: string;
	at: number;
	label: string;
	kind: string;
	entryIds: string[];
	files: MemoryUndoFile[];
	locationsBefore: Record<string, MemoryLocation | null>;
	/** 操作完成时各条目的版本（null 表示当时不存在），撤销时与调用方给出的版本原子核对。 */
	versionsAfter?: Record<string, number | null>;
	tombstonesBefore: Record<string, MemoryTombstone | null>;
	exclusionsBefore: Record<string, MemoryExclusion | null>;
	undone?: true;
}

export interface MemoryPendingFile {
	path: string;
	before: string | null;
	after: string | null;
}

/** 操作开始前先落盘的恢复计划；完成后迁移为撤销记录。 */
export interface MemoryPendingOperation {
	id: string;
	at: number;
	label: string;
	kind: string;
	entryIds: string[];
	files: MemoryPendingFile[];
	locationsBefore: Record<string, MemoryLocation | null>;
	tombstonesBefore: Record<string, MemoryTombstone | null>;
	exclusionsBefore: Record<string, MemoryExclusion | null>;
	locationsAfter: Record<string, MemoryLocation | null>;
	tombstonesAfter: Record<string, MemoryTombstone | null>;
	exclusionsAfter: Record<string, MemoryExclusion | null>;
	/** 撤销和彻底清除不需要再生成新的撤销记录。 */
	recordUndo?: boolean;
	/** 撤销完成后从历史中移除的旧操作。 */
	removeUndoIds?: string[];
}

export interface MemoryJournalState {
	version: 1;
	revision: number;
	entries: Record<string, MemoryLocation>;
	tombstones: Record<string, MemoryTombstone>;
	exclusions: Record<string, MemoryExclusion>;
	undo: MemoryUndoRecord[];
	pending?: MemoryPendingOperation;
}

export interface MemoryJournalStore {
	/** 共用同一日志的存储实例用这个对象作为同一把进程内串行锁。 */
	readonly lockKey?: object;
	load(): Promise<MemoryJournalState | undefined>;
	save(state: MemoryJournalState): Promise<void>;
}

const fileLocks = new Map<string, object>();

export function emptyJournalState(): MemoryJournalState {
	return { version: 1, revision: 0, entries: {}, tombstones: {}, exclusions: {}, undo: [] };
}

export function sha256(value: string): string {
	return createHash('sha256').update(value, 'utf8').digest('hex');
}

function record(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isLocation(value: unknown): value is MemoryLocation {
	if (!record(value)) return false;
	return typeof value.id === 'string' && typeof value.path === 'string' && safeMemoryRelativePath(value.path) === value.path
		&& typeof value.version === 'number' && Number.isSafeInteger(value.version) && value.version >= 1
		&& typeof value.fileHash === 'string' && /^[a-f0-9]{64}$/u.test(value.fileHash)
		&& typeof value.coreHash === 'string' && /^[a-f0-9]{64}$/u.test(value.coreHash)
		&& typeof value.updatedAt === 'number' && Number.isFinite(value.updatedAt)
		&& Array.isArray(value.sourceKeys) && value.sourceKeys.every(item => typeof item === 'string')
		&& (value.validationRequired === undefined || typeof value.validationRequired === 'boolean');
}

function isTombstone(value: unknown): value is MemoryTombstone {
	if (!record(value)) return false;
	return typeof value.id === 'string' && typeof value.path === 'string' && safeMemoryRelativePath(value.path) === value.path
		&& Array.isArray(value.sources) && value.sources.every(item => typeof item === 'string')
		&& typeof value.deletedAt === 'number' && Number.isFinite(value.deletedAt)
		&& (value.reason === 'deleted' || value.reason === 'rejected' || value.reason === 'purged');
}

function isExclusion(value: unknown): value is MemoryExclusion {
	if (!record(value)) return false;
	return typeof value.entryId === 'string' && typeof value.at === 'number' && Number.isFinite(value.at) && typeof value.reason === 'string';
}

function isNullableMap<T>(value: unknown, check: (item: unknown) => item is T): value is Record<string, T | null> {
	return record(value) && Object.values(value).every(item => item === null || check(item));
}

function isUndoFile(value: unknown): value is MemoryUndoFile {
	return record(value) && typeof value.path === 'string' && safeMemoryRelativePath(value.path) === value.path
		&& (value.before === null || typeof value.before === 'string')
		&& (value.afterHash === null || typeof value.afterHash === 'string');
}

function isPendingFile(value: unknown): value is MemoryPendingFile {
	return record(value) && typeof value.path === 'string' && safeMemoryRelativePath(value.path) === value.path
		&& (value.before === null || typeof value.before === 'string')
		&& (value.after === null || typeof value.after === 'string');
}

function commonRecord(value: Record<string, unknown>): boolean {
	return typeof value.id === 'string' && typeof value.label === 'string' && typeof value.kind === 'string'
		&& typeof value.at === 'number' && Number.isFinite(value.at) && Array.isArray(value.entryIds)
		&& value.entryIds.every(item => typeof item === 'string');
}

function isVersionMap(value: unknown): value is Record<string, number | null> {
	return record(value) && Object.values(value).every(item => item === null
		|| (typeof item === 'number' && Number.isSafeInteger(item) && item >= 0));
}

function isUndoRecord(value: unknown): value is MemoryUndoRecord {
	if (!record(value) || !commonRecord(value) || !Array.isArray(value.files) || !value.files.every(isUndoFile)) return false;
	return isNullableMap(value.locationsBefore, isLocation) && isNullableMap(value.tombstonesBefore, isTombstone)
		&& isNullableMap(value.exclusionsBefore, isExclusion)
		&& (value.versionsAfter === undefined || isVersionMap(value.versionsAfter))
		&& (value.undone === undefined || value.undone === true);
}

function isPending(value: unknown): value is MemoryPendingOperation {
	if (!record(value) || !commonRecord(value) || !Array.isArray(value.files) || !value.files.every(isPendingFile)) return false;
	if (!(value.recordUndo === undefined || typeof value.recordUndo === 'boolean')
		|| !(value.removeUndoIds === undefined || Array.isArray(value.removeUndoIds) && value.removeUndoIds.every(item => typeof item === 'string'))) return false;
	return isNullableMap(value.locationsBefore, isLocation) && isNullableMap(value.tombstonesBefore, isTombstone)
		&& isNullableMap(value.exclusionsBefore, isExclusion)
		&& isNullableMap(value.locationsAfter, isLocation) && isNullableMap(value.tombstonesAfter, isTombstone)
		&& isNullableMap(value.exclusionsAfter, isExclusion);
}

export function validateJournalState(value: unknown): MemoryJournalState {
	if (!record(value) || value.version !== 1 || typeof value.revision !== 'number' || !Number.isSafeInteger(value.revision) || value.revision < 0
		|| !record(value.entries) || !record(value.tombstones) || !record(value.exclusions) || !Array.isArray(value.undo)) {
		throw new MemoryError('invalid', '记忆私有记录格式无效。');
	}
	for (const item of Object.values(value.entries)) if (!isLocation(item)) throw new MemoryError('invalid', '记忆位置记录格式无效。');
	for (const item of Object.values(value.tombstones)) if (!isTombstone(item)) throw new MemoryError('invalid', '记忆删除标记格式无效。');
	for (const item of Object.values(value.exclusions)) if (!isExclusion(item)) throw new MemoryError('invalid', '记忆排除记录格式无效。');
	for (const item of value.undo) if (!isUndoRecord(item)) throw new MemoryError('invalid', '记忆撤销记录格式无效。');
	if (value.pending !== undefined && !isPending(value.pending)) throw new MemoryError('invalid', '记忆待恢复记录格式无效。');
	return value as unknown as MemoryJournalState;
}

/** 变更游标：版本号加定位/排除状态的指纹，供后续阶段做增量刷新。 */
export function journalCursor(state: MemoryJournalState): string {
	const entries = Object.keys(state.entries).sort().map(key => [key, state.entries[key]]);
	const tombstones = Object.keys(state.tombstones).sort().map(key => [key, state.tombstones[key]]);
	const exclusions = Object.keys(state.exclusions).sort().map(key => [key, state.exclusions[key]]);
	return `${state.revision}:${sha256(JSON.stringify([entries, tombstones, exclusions]))}`;
}

/**
 * 存放在 .scribe-ai/long-term-memory/state.json 的原子文件实现。
 * 自定义记忆根目录使用独立的私有日志，切换目录不会把旧目录条目当成删除或重建。
 */
export function createFileMemoryJournal(vaultRoot: string, memoryRoot: string = DEFAULT_MEMORY_ROOT): MemoryJournalStore {
	const root = validateMemoryRoot(memoryRoot);
	const directory = join(vaultRoot, ...MEMORY_PRIVATE_DIRECTORY.split('/'));
	const file = join(directory, root === DEFAULT_MEMORY_ROOT ? 'state.json' : `state-${sha256(root).slice(0, 16)}.json`);
	let lockKey = fileLocks.get(directory);
	if (!lockKey) {
		lockKey = {};
		fileLocks.set(directory, lockKey);
	}
	return {
		lockKey,
		async load() {
			const raw = await readStoredJson(file);
			return raw === undefined ? undefined : validateJournalState(raw);
		},
		async save(state) {
			const valid = validateJournalState(state);
			await ensureStoredDirectory(join(vaultRoot, '.scribe-ai'));
			await ensureStoredDirectory(directory);
			await writeStoredJson(file, valid);
		},
	};
}

/** 内存实现：用于测试与失败恢复模拟。 */
export function createMemoryJournalStore(initial?: MemoryJournalState): MemoryJournalStore {
	let current = initial ? structuredClone(validateJournalState(initial)) : undefined;
	return {
		async load() {
			return current ? structuredClone(current) : undefined;
		},
		async save(state) {
			current = structuredClone(validateJournalState(state));
		},
	};
}
import { randomUUID } from 'node:crypto';
import type { MemoryDrive, MemoryFileText } from './drive';
import {
	journalCursor,
	type MemoryExclusion,
	type MemoryJournalState,
	type MemoryJournalStore,
	type MemoryLocation,
	type MemoryPendingFile,
	type MemoryPendingOperation,
	type MemoryTombstone,
	type MemoryUndoFile,
	type MemoryUndoRecord,
} from './journal';
import {
	completeEntry,
	coreChanged,
	coreHashOf,
	parseMemoryMarkdown,
	serializeMemoryMarkdown,
	sha256Text,
	type MemoryEntryContent,
} from './markdown';
import {
	assertCategoryScope,
	memoryEntryPath,
	parseMemoryPath,
	validateEntryId,
	validateMemoryRoot,
	validateScope,
	workspaceScope,
} from './paths';
import {
	activeEvidence,
	checkConversationSource,
	evidenceKey,
	independentSourceCount,
	mergeEvidence,
	normalizeEvidence,
	sanitizeSourceRef,
	type ConversationSourceStore,
} from './sources';
import {
	MemoryConflictError,
	MemoryError,
	type MemoryChangeSet,
	type MemoryEntry,
	type MemoryEvidence,
	type MemoryExperience,
	type MemoryQuery,
	type MemorySaveInput,
	type MemoryScope,
	type MemorySourceRef,
	type MemoryStatus,
	type MemoryUndoExpectation,
	type MemoryUpdatePatch,
	type MemoryWithdrawResult,
	type MemoryWriteExpectation,
} from './types';

const UNDO_LIMIT = 100;
/** 同一驱动上的队列跨存储实例共享，避免两个工作区窗口同时改写私有索引。 */
const journalQueues = new WeakMap<object, Promise<void>>();

/** 停止接收新事务后，只等待已获准的事务完整提交或回滚，不打开旧目录、不清理日志。 */
export function pendingMemoryJournalWrites(journal: MemoryJournalStore): Promise<void> {
	return journalQueues.get(journal.lockKey ?? journal) ?? Promise.resolve();
}

type ChangeInput = Pick<MemoryChangeSet, 'added' | 'updated' | 'moved' | 'deleted' | 'invalid'>;

interface OperationPlan {
	kind: string;
	label: string;
	/** 合并等操作可指定稳定操作编号，便于整理记录按编号撤销。 */
	operationId?: string;
	entryIds: string[];
	files: MemoryPendingFile[];
	locationsBefore: Record<string, MemoryLocation | null>;
	tombstonesBefore: Record<string, MemoryTombstone | null>;
	exclusionsBefore: Record<string, MemoryExclusion | null>;
	locationsAfter: Record<string, MemoryLocation | null>;
	tombstonesAfter: Record<string, MemoryTombstone | null>;
	exclusionsAfter: Record<string, MemoryExclusion | null>;
	recordUndo?: boolean;
	removeUndoIds?: string[];
}

export interface MemorySourceCheckResult {
	ok: boolean;
	temporary?: boolean;
	reason?: string;
}

export interface MemoryUndoPreview {
	operationId: string;
	label: string;
	kind: string;
	entries: MemoryEntry[];
	versions: Record<string, number | null>;
}

export interface MemoryStoreOptions {
	drive: MemoryDrive;
	journal: MemoryJournalStore;
	memoryRoot?: string;
	/** 当前工作区目录，仅用于计算稳定范围 ID，不会写入条目。 */
	workspacePath?: string;
	now?: () => number;
	/** 记忆根目录切换后，旧存储句柄立即失效，禁止继续读写或回传旧目录。 */
	isRootCurrent?: () => boolean;
	/** 批准与恢复前核对已提交来源版本、排除与授权；与整理是否开启无关。 */
	sourceCheck?: (entry: MemoryEntry) => Promise<MemorySourceCheckResult>;
}

export interface MemoryStore {
	readonly memoryRoot: string;
	readonly workspaceScope?: MemoryScope;
	refresh(since?: string): Promise<MemoryChangeSet>;
	cursor(): Promise<string>;
	subscribe(listener: (change: MemoryChangeSet) => void): () => void;
	list(query?: MemoryQuery): Promise<MemoryEntry[]>;
	get(id: string, options?: { scope?: MemoryScope; crossScope?: boolean; scopes?: MemoryScope[] }): Promise<MemoryEntry | undefined>;
	save(input: MemorySaveInput): Promise<MemoryEntry>;
	update(id: string, patch: MemoryUpdatePatch, expected?: MemoryWriteExpectation): Promise<MemoryEntry>;
	disable(id: string, expected?: MemoryWriteExpectation): Promise<MemoryEntry>;
	restore(id: string, expected?: MemoryWriteExpectation): Promise<MemoryEntry>;
	confirm(id: string, expected?: MemoryWriteExpectation, options?: { supersede?: Record<string, MemoryWriteExpectation>; allowHistoricalSupersedes?: boolean }): Promise<MemoryEntry>;
	reject(id: string, expected?: MemoryWriteExpectation): Promise<MemoryEntry>;
	supersede(oldId: string, newId: string, options?: { old?: MemoryWriteExpectation; next?: MemoryWriteExpectation }): Promise<{ old: MemoryEntry; next: MemoryEntry }>;
	/** 原子保存新条目并取代一个或多个旧条目；整组共用一条撤销记录。 */
	replace(oldIds: string[], input: MemorySaveInput, options?: { expectations?: Record<string, MemoryWriteExpectation>; label?: string }): Promise<{ olds: MemoryEntry[]; next: MemoryEntry }>;
	/** 把多个旧条目原子取代为一个已存在的有效条目，来源追加与取代关系共用一条撤销记录。 */
	supersedeMany(oldIds: string[], newId: string, options?: { expectations?: Record<string, MemoryWriteExpectation>; sources?: MemorySourceRef[]; label?: string }): Promise<{ olds: MemoryEntry[]; next: MemoryEntry }>;
	merge(ids: string[], options?: { title?: string; expectations?: Record<string, MemoryWriteExpectation>; operationId?: string; preserveContent?: boolean }): Promise<MemoryEntry>;
	invalidate(id: string, reason?: string, expected?: MemoryWriteExpectation): Promise<MemoryEntry>;
	delete(id: string, options?: MemoryWriteExpectation & { purge?: boolean }): Promise<void>;
	purge(id: string, expected?: MemoryWriteExpectation): Promise<void>;
	undo(expectation: MemoryUndoExpectation | string, versions?: Record<string, number | null>): Promise<void>;
	/** 读取下一条可撤销操作的编号、版本与当前条目，供确认前展示并绑定精确撤销。 */
	lastUndo(): Promise<MemoryUndoPreview | undefined>;
	/** 读取下一条可撤销操作涉及的当前条目，用于在执行前核对用户目标。 */
	lastUndoEntries(): Promise<MemoryEntry[]>;
	/** 指定操作完成后的版本表，撤销整理合并等历史操作时使用。 */
	undoVersions(operationId: string): Promise<Record<string, number | null> | undefined>;
	addEvidence(id: string, sources: MemorySourceRef[], expected?: MemoryWriteExpectation): Promise<MemoryEntry>;
	withdrawSource(source: MemorySourceRef | string, reason?: string): Promise<MemoryWithdrawResult[]>;
	reconcileSources(store: Pick<ConversationSourceStore, 'load'>): Promise<MemoryWithdrawResult[]>;
	recover(): Promise<'none' | 'rolled-back' | 'completed'>;
}

function sameScope(a: MemoryScope, b: MemoryScope): boolean {
	return a.kind === b.kind && (a.kind === 'global' || (b.kind === 'workspace' && a.workspaceId === b.workspaceId));
}

function applyMap<T>(base: Record<string, T>, changes: Record<string, T | null>): Record<string, T> {
	const next = { ...base };
	for (const [key, value] of Object.entries(changes)) {
		if (value === null) delete next[key];
		else next[key] = value;
	}
	return next;
}

function textValue(value: unknown, field: string): string {
	if (value === undefined) return '';
	if (typeof value !== 'string') throw new MemoryError('invalid', `记忆字段 ${field} 必须是文本。`);
	return value;
}

function listValue(value: unknown, field: string): string[] {
	if (value === undefined) return [];
	if (!Array.isArray(value)) throw new MemoryError('invalid', `记忆字段 ${field} 必须是列表。`);
	const seen = new Set<string>();
	const next: string[] = [];
	for (const item of value) {
		if (typeof item !== 'string') throw new MemoryError('invalid', `记忆字段 ${field} 只能包含文本。`);
		const trimmed = item.trim();
		if (!trimmed || seen.has(trimmed)) continue;
		seen.add(trimmed);
		next.push(trimmed);
	}
	return next;
}

function experienceValue(value: Partial<MemoryExperience> | undefined, base?: MemoryExperience): MemoryExperience {
	const success = value?.success === undefined ? base?.success ?? '' : textValue(value.success, 'experience.success').trim();
	const steps = value?.steps === undefined ? base?.steps ?? [] : listValue(value.steps, 'experience.steps');
	return { success, steps: [...steps] };
}

function timestampValue(value: unknown, fallback: number, field: string): number {
	if (value === undefined) return fallback;
	if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new MemoryError('invalid', `记忆字段 ${field} 的时间无效。`);
	return value;
}

function needsValidationReset(status: MemoryStatus): boolean {
	return status !== 'pending-validation' && status !== 'deleted' && status !== 'disabled' && status !== 'invalid';
}

function emptyChanges(): ChangeInput {
	return { added: [], updated: [], moved: [], deleted: [], invalid: [] };
}

/** 操作编号只随本次返回值在内存中传递，不写入 Markdown。 */
function withOperation<T extends MemoryEntry>(entry: T, operationId: string): T {
	return { ...entry, operationId };
}

class LongTermMemoryStore implements MemoryStore {
	readonly memoryRoot: string;
	readonly workspaceScope?: MemoryScope;
	private readonly drive: MemoryDrive;
	private readonly journal: MemoryJournalStore;
	private readonly now: () => number;
	private readonly isRootCurrent?: () => boolean;
	private readonly sourceCheck?: (entry: MemoryEntry) => Promise<MemorySourceCheckResult>;
	private state: MemoryJournalState;
	private readonly listeners = new Set<(change: MemoryChangeSet) => void>();

	constructor(options: MemoryStoreOptions, state: MemoryJournalState) {
		this.drive = options.drive;
		this.journal = options.journal;
		this.memoryRoot = validateMemoryRoot(options.memoryRoot);
		this.workspaceScope = options.workspacePath ? workspaceScope(options.workspacePath) : undefined;
		this.now = options.now ?? Date.now;
		this.isRootCurrent = options.isRootCurrent;
		this.sourceCheck = options.sourceCheck;
		this.state = state;
	}

	private run<T>(task: () => Promise<T>): Promise<T> {
		const key = this.journal.lockKey ?? this.journal;
		const tail = journalQueues.get(key) ?? Promise.resolve();
		const next = tail.then(async () => {
			this.assertCurrent();
			const stored = await this.journal.load();
			this.assertCurrent();
			if (stored) this.state = stored;
			return task();
		});
		const settled = next.then(() => {}, () => {});
		journalQueues.set(key, settled);
		void settled.finally(() => { if (journalQueues.get(key) === settled) journalQueues.delete(key); });
		return next;
	}

	private assertCurrent(): void {
		if (this.isRootCurrent && !this.isRootCurrent()) {
			throw new MemoryError('invalid', '记忆根目录或运行模式已切换，此操作已失效。');
		}
	}

	private async saveState(next: MemoryJournalState): Promise<void> {
		if (!this.state.pending) this.assertCurrent();
		await this.journal.save(next);
		this.state = next;
	}

	private emit(partial: ChangeInput): void {
		const changed = [...partial.added, ...partial.updated, ...partial.moved.map(item => item.entry)];
		const change: MemoryChangeSet = {
			cursor: journalCursor(this.state),
			revision: this.state.revision,
			added: partial.added,
			updated: partial.updated,
			moved: partial.moved,
			deleted: partial.deleted,
			invalid: partial.invalid,
			changed,
		};
		for (const listener of [...this.listeners]) {
			try { listener(change); } catch { /* 刷新监听失败不能影响已完成的写入。 */ }
		}
	}

	private isScopeAllowed(scope: MemoryScope): boolean {
		return scope.kind === 'global'
			|| (this.workspaceScope?.kind === 'workspace' && scope.kind === 'workspace' && scope.workspaceId === this.workspaceScope.workspaceId);
	}

	private assertScopeAllowed(scope: MemoryScope): void {
		if (!this.isScopeAllowed(scope)) throw new MemoryError('invalid', '记忆不在当前允许的范围。');
	}

	private scopeAllowedForRead(scope: MemoryScope, options?: { scope?: MemoryScope; crossScope?: boolean; scopes?: MemoryScope[] }): boolean {
		if (options?.scopes) return options.scopes.some(item => sameScope(item, scope));
		if (options?.scope) return sameScope(options.scope, scope);
		if (options?.crossScope) return true;
		return this.isScopeAllowed(scope);
	}

	private parseAt(raw: string, path: string): MemoryEntryContent {
		const content = parseMemoryMarkdown(raw, this.now());
		if (!content) throw new MemoryConflictError('目标文件不是记忆文件。', { path });
		const expected = parseMemoryPath(this.memoryRoot, path);
		if (!expected || expected.category !== content.category || !sameScope(expected.scope, content.scope)) {
			throw new MemoryConflictError('记忆路径与范围或类别不一致。', { path });
		}
		return content;
	}

	private async readCurrent(id: string) {
		validateEntryId(id);
		const location = this.state.entries[id];
		if (!location) {
			if (this.state.tombstones[id]) throw new MemoryError('deleted', '记忆已删除，不能继续修改。');
			throw new MemoryError('not-found', '找不到指定记忆。');
		}
		const raw = await this.drive.read(location.path);
		if (raw === null) throw new MemoryConflictError('记忆文件不存在或已被外部移动，请先刷新。', { path: location.path });
		const content = this.parseAt(raw, location.path);
		if (content.id !== id) throw new MemoryConflictError('记忆文件标识与索引不一致，请先刷新。', { path: location.path });
		this.assertScopeAllowed(content.scope);
		const tombstone = this.state.tombstones[id];
		if (tombstone && content.status !== 'deleted') throw new MemoryError('deleted', '已删除的记忆不能继续修改。');
		if (content.evidence.some(item => item.active && item.id in this.state.exclusions)) {
			throw new MemoryConflictError('记忆包含已排除的来源，请先刷新。', { path: location.path });
		}
		return { location, raw, content, fileHash: sha256Text(raw) };
	}

	private checkExpectation(location: MemoryLocation, content: MemoryEntryContent, fileHash: string, expected?: MemoryWriteExpectation): void {
		if (expected?.expectedHash !== undefined) {
			if (expected.expectedHash !== fileHash) throw new MemoryConflictError('记忆文件哈希与预期不一致。', { path: location.path });
		} else if (location.fileHash !== fileHash) {
			throw new MemoryConflictError('记忆文件已在外部修改，请刷新后重试。', { path: location.path });
		}
		if (expected?.expectedVersion !== undefined) {
			if (expected.expectedVersion !== content.version) throw new MemoryConflictError('记忆版本与预期不一致。', { path: location.path, expectedVersion: expected.expectedVersion });
		} else if (location.version !== content.version) {
			throw new MemoryConflictError('记忆版本已变化，请刷新后重试。', { path: location.path });
		}
	}

	private makeLocation(content: MemoryEntryContent, path: string, fileHash: string, validationRequired = false): MemoryLocation {
		return {
			id: content.id,
			path,
			version: content.version,
			fileHash,
			coreHash: coreHashOf(content),
			updatedAt: content.updatedAt,
			sourceKeys: [...new Set(content.evidence.map(item => evidenceKey(item.source)))],
			...(validationRequired ? { validationRequired: true } : {}),
		};
	}

	private async executePlan(plan: OperationPlan): Promise<string> {
		const operationId = plan.operationId ?? randomUUID();
		const files = plan.files.filter(file => file.before !== file.after);
		if (!files.length) {
			let undo = this.state.undo;
			if (plan.removeUndoIds?.length) {
				const remove = new Set(plan.removeUndoIds);
				undo = undo.filter(record => !remove.has(record.id));
			}
			const next: MemoryJournalState = {
				version: 1,
				revision: this.state.revision + 1,
				entries: applyMap(this.state.entries, plan.locationsAfter),
				tombstones: applyMap(this.state.tombstones, plan.tombstonesAfter),
				exclusions: applyMap(this.state.exclusions, plan.exclusionsAfter),
				undo,
			};
			await this.saveState(next);
			return operationId;
		}
		const pending: MemoryPendingOperation = {
			id: operationId,
			at: this.now(),
			label: plan.label,
			kind: plan.kind,
			entryIds: plan.entryIds,
			files,
			locationsBefore: plan.locationsBefore,
			tombstonesBefore: plan.tombstonesBefore,
			exclusionsBefore: plan.exclusionsBefore,
			locationsAfter: plan.locationsAfter,
			tombstonesAfter: plan.tombstonesAfter,
			exclusionsAfter: plan.exclusionsAfter,
			...(plan.recordUndo === false ? { recordUndo: false } : {}),
			...(plan.removeUndoIds?.length ? { removeUndoIds: plan.removeUndoIds } : {}),
		};
		// 新事务从首次写入日志起必须完整提交或回滚，切换期间不在半途拆开。
		this.assertCurrent();
		const pendingState: MemoryJournalState = { ...this.state, pending };
		await this.journal.save(pendingState);
		this.state = pendingState;
		let applied = 0;
		try {
			for (const file of files) {
				await this.drive.change(file.path, file.before, file.after);
				applied++;
			}
		} catch (error) {
			let rolledBack = true;
			for (let index = applied - 1; index >= 0; index--) {
				const file = files[index]!;
				try {
					await this.drive.change(file.path, file.after, file.before);
				} catch {
					rolledBack = false;
					break;
				}
			}
			if (rolledBack) {
				const cleared: MemoryJournalState = { ...pendingState, pending: undefined };
				await this.journal.save(cleared);
				this.state = cleared;
			}
			throw error;
		}
		await this.finalizePending(pending);
		return operationId;
	}

	private async finalizePending(pending: MemoryPendingOperation): Promise<void> {
		const base = this.state;
		const entries = applyMap(base.entries, pending.locationsAfter);
		const tombstones = applyMap(base.tombstones, pending.tombstonesAfter);
		const exclusions = applyMap(base.exclusions, pending.exclusionsAfter);
		let undo = base.undo;
		if (pending.removeUndoIds?.length) {
			const remove = new Set(pending.removeUndoIds);
			undo = undo.filter(record => !remove.has(record.id));
		}
		if (pending.recordUndo !== false) {
			const files: MemoryUndoFile[] = pending.files.map(file => ({
				path: file.path,
				before: file.before,
				afterHash: file.after === null ? null : sha256Text(file.after),
			}));
			const versionsAfter: Record<string, number | null> = {};
			for (const [id, location] of Object.entries(pending.locationsAfter)) versionsAfter[id] = location?.version ?? null;
			const record: MemoryUndoRecord = {
				id: pending.id,
				at: pending.at,
				label: pending.label,
				kind: pending.kind,
				entryIds: pending.entryIds,
				files,
				locationsBefore: pending.locationsBefore,
				versionsAfter,
				tombstonesBefore: pending.tombstonesBefore,
				exclusionsBefore: pending.exclusionsBefore,
			};
			undo = [...undo, record].slice(-UNDO_LIMIT);
		}
		const next: MemoryJournalState = { version: 1, revision: base.revision + 1, entries, tombstones, exclusions, undo };
		await this.saveState(next);
	}

	private async recoverInternal(): Promise<'none' | 'rolled-back' | 'completed'> {
		const pending = this.state.pending;
		if (!pending) return 'none';
		const current: MemoryFileText[] = [];
		for (const file of pending.files) current.push(await this.drive.read(file.path));
		const states = pending.files.map((file, index) => {
			const value = current[index]!;
			if (value === file.before && value === file.after) return 'same';
			if (value === file.after) return 'after';
			if (value === file.before) return 'before';
			return 'unexpected';
		});
		if (states.includes('unexpected')) {
			throw new MemoryConflictError('恢复未完成的记忆操作时发现外部修改，已保留恢复记录。', {
				paths: pending.files.filter((_, index) => states[index] === 'unexpected').map(file => file.path),
			});
		}
		if (!states.includes('after')) {
			const cleared: MemoryJournalState = { ...this.state, pending: undefined };
			await this.journal.save(cleared);
			this.state = cleared;
			return 'rolled-back';
		}
		for (let index = 0; index < pending.files.length; index++) {
			const file = pending.files[index]!;
			if (states[index] === 'after') continue;
			await this.drive.change(file.path, file.before, file.after);
		}
		await this.finalizePending(pending);
		return 'completed';
	}

	private commitEntry(current: { location: MemoryLocation; raw: string; content: MemoryEntryContent; fileHash: string }, next: MemoryEntryContent, kind: string, label: string, extra?: Partial<OperationPlan>): Promise<string> {
		const raw = serializeMemoryMarkdown(next);
		const fileHash = sha256Text(raw);
		const validationRequired = next.status === 'disabled'
			&& (current.location.validationRequired === true || coreChanged(current.content, next));
		const location = this.makeLocation(next, current.location.path, fileHash, validationRequired);
		const plan: OperationPlan = {
			kind,
			label,
			entryIds: [next.id],
			files: [{ path: current.location.path, before: current.raw, after: raw }],
			locationsBefore: { [next.id]: current.location },
			tombstonesBefore: {},
			exclusionsBefore: {},
			locationsAfter: { [next.id]: location },
			tombstonesAfter: {},
			exclusionsAfter: {},
			...extra,
		};
		return this.executePlan(plan);
	}

	private buildSaveContent(input: MemorySaveInput, id: string, scope: MemoryScope, now: number): MemoryEntryContent {
		if (input.category !== 'preference' && input.category !== 'decision' && input.category !== 'experience') {
			throw new MemoryError('invalid', '记忆类别无效。');
		}
		assertCategoryScope(input.category, scope);
		const title = textValue(input.title, 'title').trim();
		if (!title) throw new MemoryError('invalid', '记忆标题不能为空。');
		const status = input.status ?? 'active';
		if (status !== 'pending' && status !== 'active' && status !== 'pending-validation') throw new MemoryError('invalid', '新记忆状态无效。');
		const sources = [...(input.sources ?? []), ...(input.evidence ?? [])].map(sanitizeSourceRef);
		const evidence = mergeEvidence([], sources, now);
		const createdAt = timestampValue(input.createdAt, now, 'createdAt');
		const updatedAt = Math.max(createdAt, timestampValue(input.updatedAt, createdAt, 'updatedAt'));
		if (input.pinned && input.category === 'experience') throw new MemoryError('invalid', '经验不能设为常驻。');
		const supersedes = listValue(input.supersedes, 'supersedes').map(validateEntryId);
		const content: MemoryEntryContent = {
			id,
			version: 1,
			category: input.category,
			scope,
			status,
			title,
			summary: textValue(input.summary, 'summary').trim(),
			tags: listValue(input.tags, 'tags'),
			conditions: listValue(input.conditions, 'conditions'),
			experience: experienceValue(input.experience),
			failures: listValue(input.failures, 'failures'),
			result: textValue(input.result, 'result').trim(),
			verification: textValue(input.verification, 'verification').trim(),
			evidence,
			supersedes: supersedes.filter(item => item !== id),
			...(input.pinned ? { pinned: true } : {}),
			notes: textValue(input.notes, 'notes').trim(),
			createdAt,
			updatedAt,
		};
		return content;
	}

	private defaultScopes(): MemoryScope[] {
		return this.workspaceScope ? [{ kind: 'global' }, this.workspaceScope] : [{ kind: 'global' }];
	}

	private matchesQuery(entry: MemoryEntry, query: MemoryQuery): boolean {
		const scopes = query.scopes ?? (query.scope ? [query.scope] : query.crossScope ? undefined : this.defaultScopes());
		if (scopes && !scopes.some(scope => sameScope(scope, entry.scope))) return false;
		if (query.categories?.length && !query.categories.includes(entry.category)) return false;
		if (query.statuses?.length) {
			if (!query.statuses.includes(entry.status)) return false;
		} else if (!query.includeDeleted && entry.status === 'deleted') return false;
		if (query.tags?.length && !query.tags.every(tag => entry.tags.includes(tag))) return false;
		if (query.text?.trim()) {
			const needle = query.text.trim().toLocaleLowerCase();
			const haystack = [
				entry.title, entry.summary, entry.tags.join(' '), entry.conditions.join(' '),
				entry.experience.success, entry.experience.steps.join(' '), entry.failures.join(' '),
				entry.result, entry.verification, entry.notes,
			].join('\n').toLocaleLowerCase();
			if (!haystack.includes(needle)) return false;
		}
		return true;
	}

	refresh(since?: string): Promise<MemoryChangeSet> {
		return this.run(async () => {
			await this.recoverInternal();
			return this.refreshInternal(since);
		});
	}

	private async refreshInternal(since?: string): Promise<MemoryChangeSet> {
		const previousCursor = journalCursor(this.state);
		const now = this.now();
		const paths = (await this.drive.listMarkdown(this.memoryRoot)).slice().sort();
		const pathSet = new Set(paths);
		const invalid: { path: string; reason: string }[] = [];
		const descriptors = new Map<string, { path: string; raw: string; content: MemoryEntryContent; fileHash: string; coreHash: string }[]>();
		const parsedIds = new Set<string>();
		const parsedPathIds = new Map<string, string>();
		for (const path of paths) {
			let raw: MemoryFileText;
			try {
				raw = await this.drive.read(path);
			} catch (error) {
				invalid.push({ path, reason: error instanceof Error ? error.message : '记忆文件无法读取。' });
				continue;
			}
			if (raw === null) continue;
			let content: MemoryEntryContent | undefined;
			try {
				content = parseMemoryMarkdown(raw, now);
			} catch (error) {
				invalid.push({ path, reason: error instanceof Error ? error.message : '记忆文件解析失败。' });
				continue;
			}
			if (!content) continue;
			const expected = parseMemoryPath(this.memoryRoot, path);
			if (!expected) {
				invalid.push({ path, reason: '记忆文件不在允许的范围目录内。' });
				continue;
			}
			if (expected.category !== content.category || !sameScope(expected.scope, content.scope)) {
				invalid.push({ path, reason: '记忆路径与范围或类别不一致。' });
				continue;
			}
			parsedIds.add(content.id);
			parsedPathIds.set(path, content.id);
			const list = descriptors.get(content.id) ?? [];
			list.push({ path, raw, content, fileHash: sha256Text(raw), coreHash: coreHashOf(content) });
			descriptors.set(content.id, list);
		}
		for (const [id, list] of [...descriptors.entries()]) {
			if (list.length <= 1) continue;
			for (const item of list) invalid.push({ path: item.path, reason: '存在重复的记忆标识：' + id });
			descriptors.delete(id);
		}
		const changes = emptyChanges();
		const nextEntries = { ...this.state.entries };
		const nextTombstones = { ...this.state.tombstones };
		const nextExclusions = { ...this.state.exclusions };
		let metadataChanged = false;
		const addExclusions = (id: string, keys: string[], reason: string): void => {
			for (const key of keys) {
				if (!(key in nextExclusions)) {
					nextExclusions[key] = { entryId: id, at: now, reason };
					metadataChanged = true;
				}
			}
			const previous = nextTombstones[id];
			if (previous) {
				const merged = [...new Set([...previous.sources, ...keys])];
				if (merged.length !== previous.sources.length) {
					nextTombstones[id] = { ...previous, sources: merged };
					metadataChanged = true;
				}
			}
		};
		for (const [id, list] of descriptors) {
			const item = list[0]!;
			// 刷新/排除写回只作用于当前存储允许的范围，避免跨工作区误改其他条目。
			if (!this.isScopeAllowed(item.content.scope)) continue;
			const location = this.state.entries[id];
			const tombstone = this.state.tombstones[id];
			if (!location) {
				if (tombstone) {
					invalid.push({ path: item.path, reason: '已删除的记忆不能通过同源文件复活。' });
					continue;
				}
				if (item.content.evidence.some(evidence => evidenceKey(evidence.source) in nextExclusions)) {
					invalid.push({ path: item.path, reason: '来源已被排除，不能通过同源文件复活。' });
					continue;
				}
				nextEntries[id] = this.makeLocation(item.content, item.path, item.fileHash);
				changes.added.push(completeEntry(item.content, item.path, item.fileHash));
				continue;
			}
			const moved = location.path !== item.path;
			if (moved && pathSet.has(location.path)) {
				invalid.push({ path: item.path, reason: '旧位置仍存在同名记忆文件，未确认移动。' });
				continue;
			}
			if (tombstone?.reason === 'purged') {
				invalid.push({ path: item.path, reason: '已彻底清除的记忆文件不能重新出现。' });
				continue;
			}
			let { raw, content, fileHash, coreHash } = item;
			let changedFile = moved || fileHash !== location.fileHash;
			if (tombstone) {
				// 软删/拒绝后的墓碑优先：旧文件被同步回来或被手动改成 active 也不能复活。
				if (content.status !== 'deleted') {
					const nextContent: MemoryEntryContent = {
						...content,
						status: 'deleted',
						version: Math.max(content.version, location.version) + 1,
						updatedAt: Math.max(now, content.updatedAt),
					};
					delete nextContent.sourcePausedFrom;
					delete nextContent.disabledFrom;
					const updatedRaw = serializeMemoryMarkdown(nextContent);
					try {
						await this.drive.change(item.path, raw, updatedRaw);
					} catch (error) {
						invalid.push({ path: item.path, reason: error instanceof MemoryError ? error.message : '已删除记忆的状态修复失败。' });
						continue;
					}
					content = nextContent;
					raw = updatedRaw;
					fileHash = sha256Text(raw);
					coreHash = coreHashOf(content);
					changedFile = true;
				}
				const keys = [...new Set([...location.sourceKeys, ...content.evidence.map(evidence => evidenceKey(evidence.source))])];
				addExclusions(id, keys, tombstone.reason === 'rejected' ? 'rejected' : 'deleted');
				const tombstoneAtPath = nextTombstones[id];
				if (tombstoneAtPath && tombstoneAtPath.path !== item.path) {
					nextTombstones[id] = { ...tombstoneAtPath, path: item.path };
					metadataChanged = true;
				}
				if (!changedFile) continue;
				nextEntries[id] = this.makeLocation(content, item.path, fileHash);
				const entry = completeEntry(content, item.path, fileHash);
				if (moved) changes.moved.push({ entry, from: location.path, to: item.path });
				else changes.updated.push(entry);
				continue;
			}
			// 文件本身未改但新来源排除已命中活跃证据时必须继续执行撤回逻辑，不能提前跳过。
			const hasExcludedActive = content.evidence.some(evidence => evidence.active && evidence.id in nextExclusions);
			if (!moved && fileHash === location.fileHash && content.status !== 'deleted' && !hasExcludedActive) continue;
			if (content.status === 'deleted') {
				// 外部直接把状态改成删除时同样落墓碑与排除，避免同源或旧文件复活。
				const keys = [...new Set([...location.sourceKeys, ...content.evidence.map(evidence => evidenceKey(evidence.source))])];
				nextTombstones[id] = {
					id,
					path: item.path,
					sources: [...new Set([...(nextTombstones[id]?.sources ?? []), ...keys])],
					deletedAt: now,
					reason: nextTombstones[id]?.reason ?? 'deleted',
				};
				metadataChanged = true;
				addExclusions(id, keys, 'deleted');
			} else {
				const excluded = content.evidence.some(evidence => evidence.active && evidence.id in nextExclusions);
				if (excluded) {
					const evidence = normalizeEvidence(content.evidence.map(evidence => {
						if (!evidence.active || !(evidence.id in nextExclusions)) return evidence;
						return { ...evidence, active: false, withdrawnAt: now, withdrawnReason: 'excluded' };
					}));
					const active = activeEvidence(evidence).length;
					let status = content.status;
					if (active === 0 && status !== 'disabled' && status !== 'superseded') status = 'invalid';
					const nextContent: MemoryEntryContent = {
						...content,
						evidence,
						status,
						version: Math.max(content.version, location.version) + 1,
						updatedAt: Math.max(now, content.updatedAt),
					};
					delete nextContent.sourcePausedFrom;
					if (status !== 'disabled') delete nextContent.disabledFrom;
					const updatedRaw = serializeMemoryMarkdown(nextContent);
					try {
						await this.drive.change(item.path, raw, updatedRaw);
					} catch (error) {
						invalid.push({ path: item.path, reason: error instanceof MemoryError ? error.message : '已排除来源的状态修复失败。' });
						continue;
					}
					content = nextContent;
					raw = updatedRaw;
					fileHash = sha256Text(raw);
					coreHash = coreHashOf(content);
					changedFile = true;
				}
			}
			if (coreHash !== location.coreHash && needsValidationReset(content.status)) {
				const nextContent: MemoryEntryContent = { ...content, status: 'pending-validation', version: Math.max(content.version, location.version) + 1, updatedAt: now };
				delete nextContent.sourcePausedFrom;
				const updatedRaw = serializeMemoryMarkdown(nextContent);
				try {
					await this.drive.change(item.path, raw, updatedRaw);
				} catch (error) {
					invalid.push({ path: item.path, reason: error instanceof MemoryError ? error.message : '核心经验外部修改后的状态写回失败。' });
					continue;
				}
				content = nextContent;
				raw = updatedRaw;
				fileHash = sha256Text(raw);
				coreHash = coreHashOf(content);
				changedFile = true;
			}
			if (!changedFile) continue;
			const validationRequired = content.status === 'disabled'
				&& (location.validationRequired === true || coreHash !== location.coreHash);
			nextEntries[id] = this.makeLocation(content, item.path, fileHash, validationRequired);
			const entry = completeEntry(content, item.path, fileHash);
			if (moved) changes.moved.push({ entry, from: location.path, to: item.path });
			else changes.updated.push(entry);
		}
		for (const [id, location] of Object.entries(this.state.entries)) {
			if (parsedIds.has(id)) continue;
			// 原位置仍有一篇无法解析的文件时保守保留索引；若文件已被改成另一标识则视为原记忆消失。
			if (pathSet.has(location.path) && !parsedPathIds.has(location.path)) continue;
			delete nextEntries[id];
			changes.deleted.push({ id, path: location.path });
			const previous = nextTombstones[id];
			const sources = [...new Set([...(previous?.sources ?? []), ...location.sourceKeys])];
			nextTombstones[id] = {
				id,
				path: location.path,
				sources,
				deletedAt: now,
				reason: previous?.reason ?? 'deleted',
			};
			metadataChanged = true;
			addExclusions(id, location.sourceKeys, 'deleted');
		}
		const listChanged = changes.added.length + changes.updated.length + changes.moved.length + changes.deleted.length > 0;
		const changed = listChanged || metadataChanged;
		if (changed) {
			const next: MemoryJournalState = {
				...this.state,
				revision: this.state.revision + 1,
				entries: nextEntries,
				tombstones: nextTombstones,
				exclusions: nextExclusions,
			};
			await this.saveState(next);
		}
		const cursor = changed ? journalCursor(this.state) : previousCursor;
		void since;
		const result: MemoryChangeSet = {
			cursor,
			revision: this.state.revision,
			added: changes.added,
			updated: changes.updated,
			moved: changes.moved,
			deleted: changes.deleted,
			invalid,
			changed: [...changes.added, ...changes.updated, ...changes.moved.map(item => item.entry)],
		};
		if (listChanged) this.emit(changes);
		return result;
	}

	cursor(): Promise<string> {
		return this.run(async () => journalCursor(this.state));
	}

	subscribe(listener: (change: MemoryChangeSet) => void): () => void {
		this.listeners.add(listener);
		return () => { this.listeners.delete(listener); };
	}

	list(query: MemoryQuery = {}): Promise<MemoryEntry[]> {
		return this.run(async () => {
			const entries: MemoryEntry[] = [];
			for (const location of Object.values(this.state.entries)) {
				const raw = await this.drive.read(location.path).catch(() => null);
				if (raw === null) continue;
				let content: MemoryEntryContent;
				try {
					content = this.parseAt(raw, location.path);
				} catch {
					continue;
				}
				if (content.id !== location.id) continue;
				const tombstone = this.state.tombstones[location.id];
				if (tombstone && (tombstone.reason === 'purged' || content.status !== 'deleted')) continue;
				const entry = completeEntry(content, location.path, sha256Text(raw));
				if (this.matchesQuery(entry, query)) entries.push(entry);
			}
			return entries.sort((a, b) => b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
		});
	}

	get(id: string, options?: { scope?: MemoryScope; crossScope?: boolean; scopes?: MemoryScope[] }): Promise<MemoryEntry | undefined> {
		return this.run(async () => {
			const location = this.state.entries[id];
			if (!location) return undefined;
			const raw = await this.drive.read(location.path).catch(() => null);
			if (raw === null) return undefined;
			try {
				const content = this.parseAt(raw, location.path);
				if (content.id !== id) return undefined;
				if (!this.scopeAllowedForRead(content.scope, options)) return undefined;
				const tombstone = this.state.tombstones[id];
				if (tombstone?.reason === 'purged') return undefined;
				if (tombstone && content.status !== 'deleted') return undefined;
				return completeEntry(content, location.path, sha256Text(raw));
			} catch {
				return undefined;
			}
		});
	}

	save(input: MemorySaveInput): Promise<MemoryEntry> {
		return this.run(async () => {
			await this.recoverInternal();
			const now = this.now();
			const id = input.id === undefined ? randomUUID() : validateEntryId(input.id);
			if (this.state.entries[id] || this.state.tombstones[id]) {
				throw new MemoryError('resurrection', '该记忆编号已存在或已删除，不能复活。');
			}
			if (input.category !== 'preference' && input.category !== 'decision' && input.category !== 'experience') {
				throw new MemoryError('invalid', '记忆类别无效。');
			}
			const scope = input.scope
				? validateScope(input.scope)
				: input.category === 'preference'
					? { kind: 'global' as const }
					: this.workspaceScope;
			if (!scope) throw new MemoryError('invalid', '项目决定与经验需要当前工作区范围。');
			this.assertScopeAllowed(scope);
			const content = this.buildSaveContent(input, id, scope, now);
			for (const evidence of content.evidence) {
				if (evidence.id in this.state.exclusions) throw new MemoryError('resurrection', '来源已被排除，不能重新保存。');
			}
			for (const superseded of content.supersedes) {
				if (!this.state.entries[superseded] || this.state.tombstones[superseded]) {
					throw new MemoryError('invalid', '被取代的记忆不存在或已删除。');
				}
				const target = await this.readCurrent(superseded);
				if (target.content.category !== content.category || !sameScope(target.content.scope, content.scope)) {
					throw new MemoryError('invalid', '只能在同类同区的记忆之间建立取代关系。');
				}
			}
			const path = memoryEntryPath(this.memoryRoot, scope, content.category, id);
			const raw = serializeMemoryMarkdown(content);
			if (await this.drive.read(path) !== null) {
				throw new MemoryConflictError('目标路径已有文件，拒绝覆盖普通文件。', { path });
			}
			const fileHash = sha256Text(raw);
			const location = this.makeLocation(content, path, fileHash);
			const operationId = randomUUID();
			const plan: OperationPlan = {
				kind: 'save',
				operationId,
				label: '保存记忆',
				entryIds: [id],
				files: [{ path, before: null, after: raw }],
				locationsBefore: { [id]: null },
				tombstonesBefore: {},
				exclusionsBefore: {},
				locationsAfter: { [id]: location },
				tombstonesAfter: {},
				exclusionsAfter: {},
			};
			await this.executePlan(plan);
			const entry = completeEntry(content, path, fileHash);
			this.emit({ ...emptyChanges(), added: [entry] });
			return withOperation(entry, operationId);
		});
	}

	private async updateEntryFromCurrent(
		current: { location: MemoryLocation; raw: string; content: MemoryEntryContent; fileHash: string },
		next: MemoryEntryContent,
		kind: string,
		label: string,
		extra?: Partial<OperationPlan>,
	): Promise<MemoryEntry> {
		const operationId = await this.commitEntry(current, next, kind, label, extra);
		const entry = await this.readEntryById(next.id);
		this.emit({ ...emptyChanges(), updated: entry ? [entry] : [] });
		return withOperation(entry ?? completeEntry(next, current.location.path, sha256Text(serializeMemoryMarkdown(next))), operationId);
	}

	private async readEntryById(id: string): Promise<MemoryEntry | undefined> {
		const location = this.state.entries[id];
		if (!location) return undefined;
		const raw = await this.drive.read(location.path);
		if (raw === null) return undefined;
		try {
			const content = this.parseAt(raw, location.path);
			return content.id === id ? completeEntry(content, location.path, sha256Text(raw)) : undefined;
		} catch {
			return undefined;
		}
	}

	update(id: string, patch: MemoryUpdatePatch, expected?: MemoryWriteExpectation): Promise<MemoryEntry> {
		return this.run(async () => {
			await this.recoverInternal();
			const current = await this.readCurrent(id);
			if (current.content.status === 'deleted') throw new MemoryError('deleted', '已删除的记忆不能更新。');
			this.checkExpectation(current.location, current.content, current.fileHash, expected);
			const now = this.now();
			const sources = (patch.sources ?? []).map(sanitizeSourceRef);
			for (const source of sources) {
				if (evidenceKey(source) in this.state.exclusions) {
					throw new MemoryError('resurrection', '来源已被排除，不能重新加入。');
				}
			}
			if (patch.pinned && current.content.category === 'experience') throw new MemoryError('invalid', '经验不能设为常驻。');
			const evidence = patch.sources ? mergeEvidence(current.content.evidence, sources, now) : current.content.evidence;
			const next: MemoryEntryContent = {
				...current.content,
				version: current.content.version + 1,
				title: patch.title === undefined ? current.content.title : textValue(patch.title, 'title').trim(),
				summary: patch.summary === undefined ? current.content.summary : textValue(patch.summary, 'summary').trim(),
				tags: patch.tags === undefined ? current.content.tags : listValue(patch.tags, 'tags'),
				conditions: patch.conditions === undefined ? current.content.conditions : listValue(patch.conditions, 'conditions'),
				experience: experienceValue(patch.experience, current.content.experience),
				failures: patch.failures === undefined ? current.content.failures : listValue(patch.failures, 'failures'),
				result: patch.result === undefined ? current.content.result : textValue(patch.result, 'result').trim(),
				verification: patch.verification === undefined ? current.content.verification : textValue(patch.verification, 'verification').trim(),
				notes: patch.notes === undefined ? current.content.notes : textValue(patch.notes, 'notes').trim(),
				evidence: normalizeEvidence(evidence),
				updatedAt: Math.max(now, current.content.updatedAt),
			};
			if (!next.title) throw new MemoryError('invalid', '记忆标题不能为空。');
			if (patch.pinned === false) delete next.pinned;
			else if (patch.pinned === true) next.pinned = true;
			delete next.sourcePausedFrom;
			if (coreChanged(current.content, next) && needsValidationReset(next.status)) next.status = 'pending-validation';
			return this.updateEntryFromCurrent(current, next, 'update', '更新记忆');
		});
	}

	private transition(id: string, expected: MemoryWriteExpectation | undefined, kind: string, label: string, change: (current: MemoryEntryContent) => MemoryEntryContent): Promise<MemoryEntry> {
		return this.run(async () => {
			await this.recoverInternal();
			const current = await this.readCurrent(id);
			this.checkExpectation(current.location, current.content, current.fileHash, expected);
			const next = change(current.content);
			if (next.status === current.content.status && next.supersededBy === current.content.supersededBy && next.supersedes.join('\0') === current.content.supersedes.join('\0')) {
				return completeEntry(current.content, current.location.path, current.fileHash);
			}
			return this.updateEntryFromCurrent(current, next, kind, label);
		});
	}

	private statusChange(id: string, expected: MemoryWriteExpectation | undefined, from: MemoryStatus[], target: MemoryStatus, kind: string, label: string): Promise<MemoryEntry> {
		return this.transition(id, expected, kind, label, content => {
			if (content.status === target) return content;
			if (!from.includes(content.status)) throw new MemoryError('invalid-transition', `当前状态 ${content.status} 不能变为 ${target}。`);
			const next: MemoryEntryContent = { ...content, status: target, version: content.version + 1, updatedAt: Math.max(this.now(), content.updatedAt) };
			delete next.sourcePausedFrom;
			delete next.disabledFrom;
			return next;
		});
	}

	disable(id: string, expected?: MemoryWriteExpectation): Promise<MemoryEntry> {
		return this.run(async () => {
			await this.recoverInternal();
			const current = await this.readCurrent(id);
			this.checkExpectation(current.location, current.content, current.fileHash, expected);
			if (current.content.status !== 'active') {
				throw new MemoryError('invalid-transition', `当前状态 ${current.content.status} 不能停用。`);
			}
			const next: MemoryEntryContent = {
				...current.content,
				status: 'disabled',
				disabledFrom: 'active',
				version: current.content.version + 1,
				updatedAt: Math.max(this.now(), current.content.updatedAt),
			};
			delete next.sourcePausedFrom;
			return this.updateEntryFromCurrent(current, next, 'disable', '停用记忆');
		});
	}

	private async assertSourcesActivatable(content: MemoryEntryContent, path: string): Promise<void> {
		if (!this.sourceCheck) return;
		const active = activeEvidence(content.evidence);
		if (content.evidence.length > 0 && active.length === 0) throw new MemoryError('invalid', '记忆来源已失效，不能设为有效。');
		const result = await this.sourceCheck(completeEntry(content, path, '')).catch(() => ({ ok: false, temporary: true }));
		if (!result.ok) {
			throw new MemoryError('invalid', result.temporary ? '记忆来源暂时不可用，不能设为有效。' : '记忆来源已失效或未授权，不能设为有效。');
		}
	}

	restore(id: string, expected?: MemoryWriteExpectation): Promise<MemoryEntry> {
		return this.run(async () => {
			await this.recoverInternal();
			const current = await this.readCurrent(id);
			this.checkExpectation(current.location, current.content, current.fileHash, expected);
			if (this.state.tombstones[id]) throw new MemoryError('deleted', '已删除的记忆不能恢复。');
			if (current.content.status === 'active') {
				if (current.content.supersededBy) throw new MemoryError('invalid-transition', '已被取代的记忆不能恢复为有效状态。');
				return completeEntry(current.content, current.location.path, current.fileHash);
			}
			if (current.content.status !== 'disabled') {
				throw new MemoryError('invalid-transition', `当前状态 ${current.content.status} 不能恢复。`);
			}
			const active = activeEvidence(current.content.evidence).filter(item => !(item.id in this.state.exclusions));
			const activeExcluded = current.content.evidence.some(item => item.active && item.id in this.state.exclusions);
			let target: MemoryStatus = 'active';
			if (current.content.supersededBy) target = 'superseded';
			else if (current.location.validationRequired === true) target = 'pending-validation';
			else if (current.content.disabledFrom !== 'active') target = 'pending-validation';
			else if (activeExcluded || (current.content.evidence.length > 0 && active.length === 0)) target = 'invalid';
			else if (current.content.category !== 'preference' && active.length === 0) target = 'pending-validation';
			await this.assertSourcesActivatable(current.content, current.location.path);
			const next: MemoryEntryContent = {
				...current.content,
				status: target,
				version: current.content.version + 1,
				updatedAt: Math.max(this.now(), current.content.updatedAt),
			};
			delete next.sourcePausedFrom;
			delete next.disabledFrom;
			return this.updateEntryFromCurrent(current, next, 'restore', '恢复记忆');
		});
	}

	confirm(id: string, expected?: MemoryWriteExpectation, options: { supersede?: Record<string, MemoryWriteExpectation>; allowHistoricalSupersedes?: boolean } = {}): Promise<MemoryEntry> {
		return this.run(async () => {
			await this.recoverInternal();
			const current = await this.readCurrent(id);
			this.checkExpectation(current.location, current.content, current.fileHash, expected);
			if (current.content.supersededBy) throw new MemoryError('invalid-transition', '已被取代的记忆不能确认。');
			if (current.content.status === 'active') return completeEntry(current.content, current.location.path, current.fileHash);
			if (current.content.status !== 'pending' && current.content.status !== 'pending-validation') {
				throw new MemoryError('invalid-transition', `当前状态 ${current.content.status} 不能确认。`);
			}
			if (this.state.tombstones[id]) throw new MemoryError('deleted', '已删除的记忆不能确认。');
			const activeExcluded = current.content.evidence.some(item => item.active && item.id in this.state.exclusions);
			const allWithdrawn = current.content.evidence.length > 0 && activeEvidence(current.content.evidence).length === 0;
			if (activeExcluded || allWithdrawn) throw new MemoryError('invalid-transition', '记忆来源已失效，不能确认。');
			const now = this.now();
			const next: MemoryEntryContent = {
				...current.content,
				status: 'active',
				version: current.content.version + 1,
				updatedAt: Math.max(now, current.content.updatedAt),
			};
			delete next.sourcePausedFrom;
			delete next.disabledFrom;
			await this.assertSourcesActivatable(next, current.location.path);
			const supersededIds = [...new Set(current.content.supersedes)].filter(targetId => targetId !== id);
			const supersedeExpectations = options.supersede;
			if (supersedeExpectations) {
				for (const targetId of supersededIds) {
					if (!Object.prototype.hasOwnProperty.call(supersedeExpectations, targetId)) {
						throw new MemoryConflictError('缺少被取代旧记忆的预期版本，请重新查看差异后再确认。', { entryId: targetId });
					}
				}
			}
			const targets: Awaited<ReturnType<LongTermMemoryStore['readCurrent']>>[] = [];
			for (const targetId of supersededIds) {
				let target: Awaited<ReturnType<LongTermMemoryStore['readCurrent']>>;
				try { target = await this.readCurrent(targetId); }
				catch {
					if (options.allowHistoricalSupersedes) continue;
					throw new MemoryConflictError('被取代的旧记忆已缺失或无法读取，请重新查看差异后再确认。', { entryId: targetId });
				}
				if (options.allowHistoricalSupersedes && ((target.content.status === 'superseded' && target.content.supersededBy === id)
					|| target.content.status === 'deleted')) continue;
				if (target.content.status !== 'active' || target.content.supersededBy) {
					throw new MemoryConflictError('被取代的旧记忆已变化或已被取代，请重新查看差异后再确认。', { entryId: targetId });
				}
				if (supersedeExpectations) this.checkExpectation(target.location, target.content, target.fileHash, supersedeExpectations[targetId]);
				targets.push(target);
			}
			if (!targets.length) return this.updateEntryFromCurrent(current, next, 'confirm', '确认记忆');
			const nextRaw = serializeMemoryMarkdown(next);
			const nextHash = sha256Text(nextRaw);
			const nextLocation = this.makeLocation(next, current.location.path, nextHash);
			const files: MemoryPendingFile[] = [{ path: current.location.path, before: current.raw, after: nextRaw }];
			const locationsBefore: Record<string, MemoryLocation | null> = { [id]: current.location };
			const locationsAfter: Record<string, MemoryLocation | null> = { [id]: nextLocation };
			const updated: MemoryEntry[] = [];
			for (const target of targets) {
				const oldNext: MemoryEntryContent = {
					...target.content,
					status: 'superseded',
					supersededBy: id,
					version: target.content.version + 1,
					updatedAt: Math.max(now, target.content.updatedAt),
				};
				delete oldNext.sourcePausedFrom;
				delete oldNext.disabledFrom;
				const oldRaw = serializeMemoryMarkdown(oldNext);
				const oldHash = sha256Text(oldRaw);
				files.push({ path: target.location.path, before: target.raw, after: oldRaw });
				locationsBefore[target.content.id] = target.location;
				locationsAfter[target.content.id] = this.makeLocation(oldNext, target.location.path, oldHash);
				updated.push(completeEntry(oldNext, target.location.path, oldHash));
			}
			const operationId = await this.executePlan({
				kind: 'confirm-supersede', label: '更正并取代记忆', entryIds: [id, ...targets.map(target => target.content.id)], files,
				locationsBefore, tombstonesBefore: {}, exclusionsBefore: {}, locationsAfter, tombstonesAfter: {}, exclusionsAfter: {},
			});
			const confirmed = completeEntry(next, current.location.path, nextHash);
			this.emit({ ...emptyChanges(), updated: [confirmed, ...updated] });
			return withOperation(confirmed, operationId);
		});
	}

	invalidate(id: string, _reason?: string, expected?: MemoryWriteExpectation): Promise<MemoryEntry> {
		return this.transition(id, expected, 'invalidate', '失效记忆', content => {
			if (content.status === 'deleted') throw new MemoryError('deleted', '已删除的记忆不能失效。');
			if (content.status === 'invalid') return content;
			const next: MemoryEntryContent = { ...content, status: 'invalid', version: content.version + 1, updatedAt: Math.max(this.now(), content.updatedAt) };
			delete next.sourcePausedFrom;
			delete next.disabledFrom;
			return next;
		});
	}

	private async softDeleteInternal(id: string, expected: MemoryWriteExpectation | undefined, reason: 'deleted' | 'rejected'): Promise<MemoryEntry> {
		const current = await this.readCurrent(id);
		this.checkExpectation(current.location, current.content, current.fileHash, expected);
		const now = this.now();
		const next: MemoryEntryContent = {
			...current.content,
			status: 'deleted',
			version: current.content.version + 1,
			updatedAt: Math.max(now, current.content.updatedAt),
		};
		delete next.sourcePausedFrom;
		delete next.disabledFrom;
		const raw = serializeMemoryMarkdown(next);
		const fileHash = sha256Text(raw);
		const sourceKeys = [...new Set([...current.location.sourceKeys, ...current.content.evidence.map(evidence => evidenceKey(evidence.source))])];
		const previousTombstone = this.state.tombstones[id] ?? null;
		const tombstone: MemoryTombstone = {
			id,
			path: current.location.path,
			sources: [...new Set([...(previousTombstone?.sources ?? []), ...sourceKeys])],
			deletedAt: now,
			reason,
		};
		const exclusionsBefore: Record<string, MemoryExclusion | null> = {};
		const exclusionsAfter: Record<string, MemoryExclusion | null> = {};
		for (const key of sourceKeys) {
			exclusionsBefore[key] = this.state.exclusions[key] ?? null;
			exclusionsAfter[key] = { entryId: id, at: now, reason };
		}
		const operationId = await this.commitEntry(current, next, reason === 'rejected' ? 'reject' : 'delete', reason === 'rejected' ? '拒绝候选' : '删除记忆', {
			tombstonesBefore: { [id]: previousTombstone },
			tombstonesAfter: { [id]: tombstone },
			exclusionsBefore,
			exclusionsAfter,
		});
		const entry = completeEntry(next, current.location.path, fileHash);
		this.emit({ ...emptyChanges(), updated: [entry] });
		return withOperation(entry, operationId);
	}

	reject(id: string, expected?: MemoryWriteExpectation): Promise<MemoryEntry> {
		return this.run(async () => {
			await this.recoverInternal();
			const current = await this.readCurrent(id);
			if (current.content.status !== 'pending' && current.content.status !== 'pending-validation') {
				throw new MemoryError('invalid-transition', '只能拒绝待确认或待验证的候选记忆。');
			}
			return this.softDeleteInternal(id, expected, 'rejected');
		});
	}

	delete(id: string, options?: MemoryWriteExpectation & { purge?: boolean }): Promise<void> {
		return this.run(async () => {
			await this.recoverInternal();
			if (options?.purge) {
				await this.purgeInternal(id, options);
				return;
			}
			await this.softDeleteInternal(id, options, 'deleted');
		});
	}

	private async purgeInternal(id: string, expected?: MemoryWriteExpectation): Promise<void> {
		const location = this.state.entries[id];
		if (!location) {
			if (this.state.tombstones[id]?.reason === 'purged') return;
			throw new MemoryError('not-found', '找不到指定记忆。');
		}
		const pathInfo = parseMemoryPath(this.memoryRoot, location.path);
		if (pathInfo) this.assertScopeAllowed(pathInfo.scope);
		const raw = await this.drive.read(location.path);
		if (raw === null) throw new MemoryConflictError('记忆文件不存在，未执行彻底清除。', { path: location.path });
		let content: MemoryEntryContent;
		try {
			content = this.parseAt(raw, location.path);
		} catch {
			throw new MemoryConflictError('记忆文件无法解析为有效条目，已保留文件。', { path: location.path });
		}
		if (content.id !== id) throw new MemoryConflictError('记忆文件标识与索引不一致，已保留文件。', { path: location.path });
		this.assertScopeAllowed(content.scope);
		const fileHash = sha256Text(raw);
		this.checkExpectation(location, content, fileHash, expected);
		const sources = [...new Set([
			...location.sourceKeys,
			...content.evidence.map(evidence => evidenceKey(evidence.source)),
		])];
		const now = this.now();
		const previousTombstone = this.state.tombstones[id] ?? null;
		const tombstone: MemoryTombstone = {
			id,
			path: location.path,
			sources: [...new Set([...(previousTombstone?.sources ?? []), ...sources])],
			deletedAt: now,
			reason: 'purged',
		};
		const exclusionsBefore: Record<string, MemoryExclusion | null> = {};
		const exclusionsAfter: Record<string, MemoryExclusion | null> = {};
		for (const key of tombstone.sources) {
			exclusionsBefore[key] = this.state.exclusions[key] ?? null;
			exclusionsAfter[key] = { entryId: id, at: now, reason: 'purged' };
		}
		const removeUndoIds = this.state.undo
			.filter(record => record.entryIds.includes(id) || record.files.some(file => file.path === location.path) || id in record.locationsBefore)
			.map(record => record.id);
		const plan: OperationPlan = {
			kind: 'purge',
			label: '彻底清除记忆',
			entryIds: [id],
			files: [{ path: location.path, before: raw, after: null }],
			locationsBefore: { [id]: location },
			tombstonesBefore: { [id]: previousTombstone },
			exclusionsBefore,
			locationsAfter: { [id]: null },
			tombstonesAfter: { [id]: tombstone },
			exclusionsAfter,
			recordUndo: false,
			removeUndoIds,
		};
		await this.executePlan(plan);
		// 清除后不应再有任何历史正文能恢复这条记忆。
		const nextUndo = this.state.undo.filter(record => !removeUndoIds.includes(record.id));
		if (nextUndo.length !== this.state.undo.length) await this.saveState({ ...this.state, undo: nextUndo });
		this.emit({ ...emptyChanges(), deleted: [{ id, path: location.path }] });
	}

	purge(id: string, expected?: MemoryWriteExpectation): Promise<void> {
		return this.run(async () => {
			await this.recoverInternal();
			await this.purgeInternal(id, expected);
		});
	}

	supersede(oldId: string, newId: string, options: { old?: MemoryWriteExpectation; next?: MemoryWriteExpectation } = {}): Promise<{ old: MemoryEntry; next: MemoryEntry }> {
		return this.run(async () => {
			await this.recoverInternal();
			if (oldId === newId) throw new MemoryError('invalid', '不能取代自身。');
			const oldCurrent = await this.readCurrent(oldId);
			const newCurrent = await this.readCurrent(newId);
			if (oldCurrent.content.status === 'deleted' || newCurrent.content.status === 'deleted') throw new MemoryError('deleted', '已删除的记忆不能建立取代关系。');
			if (oldCurrent.content.category !== newCurrent.content.category || !sameScope(oldCurrent.content.scope, newCurrent.content.scope)) {
				throw new MemoryError('invalid', '只能取代同类同区的记忆。');
			}
			this.checkExpectation(oldCurrent.location, oldCurrent.content, oldCurrent.fileHash, options.old);
			this.checkExpectation(newCurrent.location, newCurrent.content, newCurrent.fileHash, options.next);
			const now = this.now();
			const oldNext: MemoryEntryContent = {
				...oldCurrent.content,
				status: 'superseded',
				supersededBy: newId,
				version: oldCurrent.content.version + 1,
				updatedAt: Math.max(now, oldCurrent.content.updatedAt),
			};
			delete oldNext.sourcePausedFrom;
			delete oldNext.disabledFrom;
			const supersedes = newCurrent.content.supersedes.includes(oldId)
				? newCurrent.content.supersedes
				: [...newCurrent.content.supersedes, oldId];
			const newNext: MemoryEntryContent = {
				...newCurrent.content,
				supersedes,
				version: newCurrent.content.version + 1,
				updatedAt: Math.max(now, newCurrent.content.updatedAt),
			};
			delete newNext.sourcePausedFrom;
			delete newNext.disabledFrom;
			const oldRaw = serializeMemoryMarkdown(oldNext);
			const newRaw = serializeMemoryMarkdown(newNext);
			const oldHash = sha256Text(oldRaw);
			const newHash = sha256Text(newRaw);
			const oldLocation = this.makeLocation(oldNext, oldCurrent.location.path, oldHash);
			const newLocation = this.makeLocation(newNext, newCurrent.location.path, newHash);
			const operationId = await this.executePlan({
				kind: 'supersede',
				label: '标记取代关系',
				entryIds: [oldId, newId],
				files: [
					{ path: oldCurrent.location.path, before: oldCurrent.raw, after: oldRaw },
					{ path: newCurrent.location.path, before: newCurrent.raw, after: newRaw },
				],
				locationsBefore: { [oldId]: oldCurrent.location, [newId]: newCurrent.location },
				tombstonesBefore: {},
				exclusionsBefore: {},
				locationsAfter: { [oldId]: oldLocation, [newId]: newLocation },
				tombstonesAfter: {},
				exclusionsAfter: {},
			});
			const oldEntry = completeEntry(oldNext, oldCurrent.location.path, oldHash);
			const newEntry = completeEntry(newNext, newCurrent.location.path, newHash);
			this.emit({ ...emptyChanges(), updated: [oldEntry, newEntry] });
			return { old: withOperation(oldEntry, operationId), next: withOperation(newEntry, operationId) };
		});
	}

	replace(oldIds: string[], input: MemorySaveInput, options: { expectations?: Record<string, MemoryWriteExpectation>; label?: string } = {}): Promise<{ olds: MemoryEntry[]; next: MemoryEntry }> {
		return this.run(async () => {
			await this.recoverInternal();
			const unique = [...new Set(oldIds.map(validateEntryId))];
			if (!unique.length) throw new MemoryError('invalid', '需要至少一条旧记忆才能取代。');
			const now = this.now();
			const id = input.id === undefined ? randomUUID() : validateEntryId(input.id);
			if (this.state.entries[id] || this.state.tombstones[id]) throw new MemoryError('resurrection', '该记忆编号已存在或已删除，不能复活。');
			if (input.category !== 'preference' && input.category !== 'decision' && input.category !== 'experience') throw new MemoryError('invalid', '记忆类别无效。');
			const first = await this.readCurrent(unique[0]!);
			for (const oldId of unique.slice(1)) {
				const target = await this.readCurrent(oldId);
				if (target.content.category !== first.content.category || !sameScope(target.content.scope, first.content.scope)) {
					throw new MemoryError('invalid', '只能取代同类同区的记忆。');
				}
			}
			const scope = input.scope ? validateScope(input.scope) : first.content.scope;
			this.assertScopeAllowed(scope);
			if (input.category !== first.content.category || !sameScope(scope, first.content.scope)) {
				throw new MemoryError('invalid', '只能取代同类同区的记忆。');
			}
			const content = this.buildSaveContent({ ...input, supersedes: [...(input.supersedes ?? []), ...unique] }, id, scope, now);
			for (const evidence of content.evidence) {
				if (evidence.id in this.state.exclusions) throw new MemoryError('resurrection', '来源已被排除，不能重新保存。');
			}
			const path = memoryEntryPath(this.memoryRoot, scope, content.category, id);
			const raw = serializeMemoryMarkdown(content);
			if (await this.drive.read(path) !== null) throw new MemoryConflictError('目标路径已有文件，拒绝覆盖普通文件。', { path });
			const nextHash = sha256Text(raw);
			const nextLocation = this.makeLocation(content, path, nextHash);
			const files: MemoryPendingFile[] = [{ path, before: null, after: raw }];
			const locationsBefore: Record<string, MemoryLocation | null> = { [id]: null };
			const locationsAfter: Record<string, MemoryLocation | null> = { [id]: nextLocation };
			const oldEntries: MemoryEntry[] = [];
			for (const oldId of unique) {
				const current = oldId === unique[0] ? first : await this.readCurrent(oldId);
				this.checkExpectation(current.location, current.content, current.fileHash, options.expectations?.[oldId]);
				if (current.content.status === 'deleted') throw new MemoryError('deleted', '已删除的记忆不能取代。');
				if (current.content.status === 'superseded') throw new MemoryError('invalid-transition', '已被取代的记忆不能再次取代。');
				const oldNext: MemoryEntryContent = {
					...current.content,
					status: 'superseded',
					supersededBy: id,
					version: current.content.version + 1,
					updatedAt: Math.max(now, current.content.updatedAt),
				};
				delete oldNext.sourcePausedFrom;
				delete oldNext.disabledFrom;
				const oldRaw = serializeMemoryMarkdown(oldNext);
				const oldHash = sha256Text(oldRaw);
				files.push({ path: current.location.path, before: current.raw, after: oldRaw });
				locationsBefore[oldId] = current.location;
				locationsAfter[oldId] = this.makeLocation(oldNext, current.location.path, oldHash);
				oldEntries.push(completeEntry(oldNext, current.location.path, oldHash));
			}
			const operationId = await this.executePlan({
				kind: 'replace', label: options.label ?? '更正并取代记忆', entryIds: [id, ...unique], files,
				locationsBefore, tombstonesBefore: {}, exclusionsBefore: {}, locationsAfter, tombstonesAfter: {}, exclusionsAfter: {},
			});
			const next = completeEntry(content, path, nextHash);
			this.emit({ ...emptyChanges(), added: [next], updated: oldEntries });
			return { olds: oldEntries.map(entry => withOperation(entry, operationId)), next: withOperation(next, operationId) };
		});
	}

	supersedeMany(oldIds: string[], newId: string, options: { expectations?: Record<string, MemoryWriteExpectation>; sources?: MemorySourceRef[]; label?: string } = {}): Promise<{ olds: MemoryEntry[]; next: MemoryEntry }> {
		return this.run(async () => {
			await this.recoverInternal();
			const unique = [...new Set(oldIds.map(validateEntryId))];
			const nextId = validateEntryId(newId);
			if (unique.includes(nextId)) throw new MemoryError('invalid', '新条目不能同时是旧条目。');
			if (!unique.length) throw new MemoryError('invalid', '需要至少一条旧记忆才能取代。');
			const nextCurrent = await this.readCurrent(nextId);
			if (nextCurrent.content.status === 'deleted') throw new MemoryError('deleted', '已删除的记忆不能作为取代目标。');
			this.checkExpectation(nextCurrent.location, nextCurrent.content, nextCurrent.fileHash, options.expectations?.[nextId]);
			const now = this.now();
			const sources = (options.sources ?? []).map(sanitizeSourceRef);
			for (const source of sources) {
				if (evidenceKey(source) in this.state.exclusions) throw new MemoryError('resurrection', '来源已被排除，不能重新加入。');
			}
			const oldCurrents = [];
			const oldEntries: MemoryEntry[] = [];
			for (const oldId of unique) {
				const current = await this.readCurrent(oldId);
				this.checkExpectation(current.location, current.content, current.fileHash, options.expectations?.[oldId]);
				if (current.content.status === 'superseded') throw new MemoryError('invalid-transition', '已被取代的记忆不能再次取代。');
				if (current.content.category !== nextCurrent.content.category || !sameScope(current.content.scope, nextCurrent.content.scope)) {
					throw new MemoryError('invalid', '只能取代同类同区的记忆。');
				}
				oldCurrents.push(current);
			}
			const nextContent: MemoryEntryContent = {
				...nextCurrent.content,
				evidence: normalizeEvidence(mergeEvidence(nextCurrent.content.evidence, sources, now)),
				supersedes: [...new Set([...nextCurrent.content.supersedes, ...unique])].filter(id => id !== nextId),
				version: nextCurrent.content.version + 1,
				updatedAt: Math.max(now, nextCurrent.content.updatedAt),
			};
			delete nextContent.sourcePausedFrom;
			delete nextContent.disabledFrom;
			const files: MemoryPendingFile[] = [];
			const locationsBefore: Record<string, MemoryLocation | null> = {};
			const locationsAfter: Record<string, MemoryLocation | null> = {};
			for (const current of oldCurrents) {
				const oldNext: MemoryEntryContent = {
					...current.content,
					status: 'superseded',
					supersededBy: nextId,
					version: current.content.version + 1,
					updatedAt: Math.max(now, current.content.updatedAt),
				};
				delete oldNext.sourcePausedFrom;
				delete oldNext.disabledFrom;
				const raw = serializeMemoryMarkdown(oldNext);
				const hash = sha256Text(raw);
				files.push({ path: current.location.path, before: current.raw, after: raw });
				locationsBefore[current.content.id] = current.location;
				locationsAfter[current.content.id] = this.makeLocation(oldNext, current.location.path, hash);
				oldEntries.push(completeEntry(oldNext, current.location.path, hash));
			}
			const nextRaw = serializeMemoryMarkdown(nextContent);
			const nextHash = sha256Text(nextRaw);
			files.push({ path: nextCurrent.location.path, before: nextCurrent.raw, after: nextRaw });
			locationsBefore[nextId] = nextCurrent.location;
			locationsAfter[nextId] = this.makeLocation(nextContent, nextCurrent.location.path, nextHash);
			const nextEntry = completeEntry(nextContent, nextCurrent.location.path, nextHash);
			const operationId = await this.executePlan({
				kind: 'supersede-many', label: options.label ?? '取代记忆', entryIds: [nextId, ...unique], files,
				locationsBefore, tombstonesBefore: {}, exclusionsBefore: {}, locationsAfter, tombstonesAfter: {}, exclusionsAfter: {},
			});
			this.emit({ ...emptyChanges(), updated: [...oldEntries, nextEntry] });
			return { olds: oldEntries.map(entry => withOperation(entry, operationId)), next: withOperation(nextEntry, operationId) };
		});
	}

	merge(ids: string[], options: { title?: string; expectations?: Record<string, MemoryWriteExpectation>; operationId?: string; preserveContent?: boolean } = {}): Promise<MemoryEntry> {
		return this.run(async () => {
			await this.recoverInternal();
			const unique = [...new Set(ids.map(validateEntryId))];
			if (!unique.length) throw new MemoryError('invalid', '需要至少一条记忆才能合并。');
			if (unique.length === 1) {
				const entry = await this.readEntryById(unique[0]!);
				if (!entry) throw new MemoryError('not-found', '找不到指定记忆。');
				return entry;
			}
			const loaded = [];
			for (const id of unique) {
				const current = await this.readCurrent(id);
				if (current.content.status === 'deleted') throw new MemoryError('deleted', '已删除的记忆不能合并。');
				if (options.preserveContent && current.content.status !== 'active') {
					throw new MemoryError('invalid-transition', '只有有效记忆才能自动合并完全重复项。');
				}
				this.checkExpectation(current.location, current.content, current.fileHash, options.expectations?.[id]);
				loaded.push(current);
			}
			const target = loaded[0]!;
			if (loaded.some(item => item.content.category !== target.content.category || !sameScope(item.content.scope, target.content.scope))) {
				throw new MemoryError('invalid', '只能合并同类同区的记忆。');
			}
			const others = loaded.slice(1);
			const joinText = (values: string[]) => [...new Set(values.map(value => value.trim()).filter(Boolean))].join('\n\n');
			const unionList = (values: string[][]) => [...new Set(values.flat())];
			const evidenceById = new Map<string, MemoryEvidence>();
			for (const current of loaded) {
				for (const evidence of current.content.evidence) {
					const previous = evidenceById.get(evidence.id);
					if (!previous) evidenceById.set(evidence.id, { ...evidence, source: { ...evidence.source } });
					else if (!previous.active && evidence.active) evidenceById.set(evidence.id, { ...evidence, source: { ...evidence.source } });
				}
			}
			const now = this.now();
			const mergedCore = {
				title: options.title?.trim() || target.content.title,
				summary: joinText(loaded.map(item => item.content.summary)),
				tags: unionList(loaded.map(item => item.content.tags)),
				conditions: unionList(loaded.map(item => item.content.conditions)),
				experience: {
					success: joinText(loaded.map(item => item.content.experience.success)),
					steps: unionList(loaded.map(item => item.content.experience.steps)),
				},
				failures: unionList(loaded.map(item => item.content.failures)),
				result: joinText(loaded.map(item => item.content.result)),
				verification: joinText(loaded.map(item => item.content.verification)),
				notes: joinText(loaded.map(item => item.content.notes)),
			};
			const targetNext: MemoryEntryContent = {
				...target.content,
				...(options.preserveContent ? {} : mergedCore),
				evidence: normalizeEvidence([...evidenceById.values()]),
				supersedes: [...new Set([...target.content.supersedes, ...others.flatMap(item => [item.content.id, ...item.content.supersedes])])].filter(id => id !== target.content.id),
				version: target.content.version + 1,
				updatedAt: Math.max(now, target.content.updatedAt),
			};
			delete targetNext.sourcePausedFrom;
			delete targetNext.disabledFrom;
			if (!options.preserveContent && coreChanged(target.content, targetNext) && needsValidationReset(targetNext.status)) targetNext.status = 'pending-validation';
			const files: MemoryPendingFile[] = [];
			const locationsBefore: Record<string, MemoryLocation | null> = {};
			const locationsAfter: Record<string, MemoryLocation | null> = {};
			const entries: MemoryEntry[] = [];
			const targetRaw = serializeMemoryMarkdown(targetNext);
			const targetHash = sha256Text(targetRaw);
			files.push({ path: target.location.path, before: target.raw, after: targetRaw });
			locationsBefore[target.content.id] = target.location;
			locationsAfter[target.content.id] = this.makeLocation(targetNext, target.location.path, targetHash);
			entries.push(completeEntry(targetNext, target.location.path, targetHash));
			for (const other of others) {
				const next: MemoryEntryContent = {
					...other.content,
					status: 'superseded',
					supersededBy: target.content.id,
					version: other.content.version + 1,
					updatedAt: Math.max(now, other.content.updatedAt),
				};
				delete next.sourcePausedFrom;
				delete next.disabledFrom;
				const raw = serializeMemoryMarkdown(next);
				const hash = sha256Text(raw);
				files.push({ path: other.location.path, before: other.raw, after: raw });
				locationsBefore[other.content.id] = other.location;
				locationsAfter[other.content.id] = this.makeLocation(next, other.location.path, hash);
				entries.push(completeEntry(next, other.location.path, hash));
			}
			const operationId = await this.executePlan({
				kind: 'merge',
				label: '合并记忆',
				...(options.operationId ? { operationId: options.operationId } : {}),
				entryIds: unique,
				files,
				locationsBefore,
				tombstonesBefore: {},
				exclusionsBefore: {},
				locationsAfter,
				tombstonesAfter: {},
				exclusionsAfter: {},
			});
			const operated = entries.map(entry => withOperation(entry, operationId));
			this.emit({ ...emptyChanges(), updated: entries });
			return operated[0]!;
		});
	}

	private undoRecordAllowed(record: MemoryUndoRecord): boolean {
		const paths = new Set<string>();
		for (const file of record.files) paths.add(file.path);
		for (const location of Object.values(record.locationsBefore)) if (location) paths.add(location.path);
		if (!paths.size) return false;
		for (const path of paths) {
			const info = parseMemoryPath(this.memoryRoot, path);
			if (!info || !this.isScopeAllowed(info.scope)) return false;
		}
		return true;
	}

	private undoPreviewFrom(record: MemoryUndoRecord, entries: MemoryEntry[]): MemoryUndoPreview {
		const versions: Record<string, number | null> = record.versionsAfter
			? { ...record.versionsAfter }
			: Object.fromEntries(record.entryIds.map(id => [id, this.state.entries[id]?.version ?? null]));
		return { operationId: record.id, label: record.label, kind: record.kind, entries, versions };
	}

	private async entriesForUndo(record: MemoryUndoRecord): Promise<MemoryEntry[]> {
		const entries: MemoryEntry[] = [];
		for (const id of record.entryIds) {
			try {
				const entry = await this.readEntryById(id);
				if (entry) entries.push(entry);
			} catch { /* 已删除或无文件的旧条目仍可由记录恢复，不阻碍目标核对。 */ }
		}
		return entries;
	}

	lastUndo(): Promise<MemoryUndoPreview | undefined> {
		return this.run(async () => {
			await this.recoverInternal();
			const candidates = this.state.undo.filter(item => !item.undone && this.undoRecordAllowed(item));
			const record = candidates.at(-1);
			if (!record) return undefined;
			return this.undoPreviewFrom(record, await this.entriesForUndo(record));
		});
	}

	lastUndoEntries(): Promise<MemoryEntry[]> {
		return this.run(async () => {
			await this.recoverInternal();
			const candidates = this.state.undo.filter(item => !item.undone && this.undoRecordAllowed(item));
			const record = candidates.at(-1);
			return record ? this.entriesForUndo(record) : [];
		});
	}

	undoVersions(operationId: string): Promise<Record<string, number | null> | undefined> {
		return this.run(async () => {
			await this.recoverInternal();
			if (typeof operationId !== 'string' || !operationId.trim()) return undefined;
			const record = this.state.undo.find(item => !item.undone && item.id === operationId && this.undoRecordAllowed(item));
			if (!record) return undefined;
			return this.undoPreviewFrom(record, await this.entriesForUndo(record)).versions;
		});
	}

	undo(expectation: MemoryUndoExpectation | string, versions?: Record<string, number | null>): Promise<void> {
		return this.run(async () => {
			await this.recoverInternal();
			const operationId = typeof expectation === 'string' ? expectation : expectation?.operationId;
			const expectedVersions = typeof expectation === 'string' ? versions : expectation?.versions;
			if (typeof operationId !== 'string' || !operationId.trim()) {
				throw new MemoryError('invalid', '撤销必须指定具体的操作编号。');
			}
			if (!expectedVersions || typeof expectedVersions !== 'object' || Array.isArray(expectedVersions)) {
				throw new MemoryError('invalid', '撤销必须同时核对操作完成后的记忆版本。');
			}
			const candidates = this.state.undo.filter(item => !item.undone && this.undoRecordAllowed(item));
			const record = candidates.find(item => item.id === operationId);
			if (!record) throw new MemoryError('not-found', '没有可撤销的记忆操作或操作不在当前范围。');
			const recordVersions = record.versionsAfter
				?? Object.fromEntries(record.entryIds.map(id => [id, this.state.entries[id]?.version ?? null]));
			const requiredIds = Object.keys(recordVersions).filter(id => recordVersions[id] !== null);
			if (!requiredIds.length) throw new MemoryError('invalid', '该操作没有可核对的版本信息，不能撤销。');
			for (const id of requiredIds) {
				if (!Object.prototype.hasOwnProperty.call(expectedVersions, id)) {
					throw new MemoryError('invalid', '撤销缺少需要核对的记忆版本。');
				}
				if (expectedVersions[id] !== recordVersions[id]) {
					throw new MemoryConflictError('撤销版本与操作记录不一致，未撤销。', { entryId: id });
				}
				const currentVersion = this.state.entries[id]?.version;
				if (currentVersion !== undefined && currentVersion !== recordVersions[id]) {
					throw new MemoryConflictError('记忆版本在本次操作后已变化，未撤销。', { entryId: id });
				}
			}
			const currentContents = new Map<string, MemoryFileText>();
			for (const file of record.files) {
				const current = await this.drive.read(file.path);
				const hash = current === null ? null : sha256Text(current);
				if (hash !== file.afterHash) throw new MemoryConflictError('撤销前发现记忆文件已被外部修改。', { path: file.path });
				currentContents.set(file.path, current);
			}
			const files: MemoryPendingFile[] = [];
			for (const file of [...record.files].reverse()) {
				const current = currentContents.get(file.path) ?? null;
				if (current !== file.before) files.push({ path: file.path, before: current, after: file.before });
			}
			const locationsBefore: Record<string, MemoryLocation | null> = {};
			const tombstonesBefore: Record<string, MemoryTombstone | null> = {};
			const exclusionsBefore: Record<string, MemoryExclusion | null> = {};
			for (const id of Object.keys(record.locationsBefore)) locationsBefore[id] = this.state.entries[id] ?? null;
			for (const id of Object.keys(record.tombstonesBefore)) tombstonesBefore[id] = this.state.tombstones[id] ?? null;
			for (const key of Object.keys(record.exclusionsBefore)) exclusionsBefore[key] = this.state.exclusions[key] ?? null;
			await this.executePlan({
				kind: 'undo',
				label: '撤销：' + record.label,
				entryIds: record.entryIds,
				files,
				locationsBefore,
				tombstonesBefore,
				exclusionsBefore,
				locationsAfter: record.locationsBefore,
				tombstonesAfter: record.tombstonesBefore,
				exclusionsAfter: record.exclusionsBefore,
				recordUndo: false,
				removeUndoIds: [record.id],
			});
			const updated: MemoryEntry[] = [];
			for (const id of Object.keys(record.locationsBefore)) {
				const entry = await this.readEntryById(id);
				if (entry) updated.push(entry);
			}
			this.emit({ ...emptyChanges(), updated });
		});
	}

	addEvidence(id: string, sources: MemorySourceRef[], expected?: MemoryWriteExpectation): Promise<MemoryEntry> {
		return this.run(async () => {
			await this.recoverInternal();
			const current = await this.readCurrent(id);
			if (current.content.status === 'deleted') throw new MemoryError('deleted', '已删除的记忆不能追加证据。');
			this.checkExpectation(current.location, current.content, current.fileHash, expected);
			const now = this.now();
			for (const source of sources) {
				if (evidenceKey(source) in this.state.exclusions) {
					throw new MemoryError('resurrection', '来源已被排除，不能重新加入。');
				}
			}
			const evidence = mergeEvidence(current.content.evidence, sources, now);
			if (evidence.length === current.content.evidence.length) {
				return completeEntry(current.content, current.location.path, current.fileHash);
			}
			const next: MemoryEntryContent = {
				...current.content,
				evidence: normalizeEvidence(evidence),
				version: current.content.version + 1,
				updatedAt: Math.max(now, current.content.updatedAt),
			};
			delete next.sourcePausedFrom;
			return this.updateEntryFromCurrent(current, next, 'evidence', '追加证据');
		});
	}

	private async applyWithdrawal(
		current: { location: MemoryLocation; raw: string; content: MemoryEntryContent; fileHash: string },
		withdraw: (evidence: MemoryEvidence) => string | undefined,
	): Promise<MemoryWithdrawResult | undefined> {
		const now = this.now();
		const withdrawn = new Map<string, string>();
		const evidence = current.content.evidence.map(item => {
			if (!item.active) return item;
			const reason = withdraw(item);
			if (!reason) return item;
			withdrawn.set(item.id || evidenceKey(item.source), reason);
			return { ...item, active: false, withdrawnAt: now, withdrawnReason: reason };
		});
		if (!withdrawn.size) return undefined;
		const normalized = normalizeEvidence(evidence);
		const active = activeEvidence(normalized).length;
		const independent = independentSourceCount(normalized);
		let status = current.content.status;
		if (active === 0 && status !== 'deleted' && status !== 'disabled' && status !== 'superseded') status = 'invalid';
		const next: MemoryEntryContent = {
			...current.content,
			evidence: normalized,
			status,
			version: current.content.version + 1,
			updatedAt: Math.max(now, current.content.updatedAt),
		};
		delete next.sourcePausedFrom;
		if (status !== 'disabled') delete next.disabledFrom;
		const raw = serializeMemoryMarkdown(next);
		const fileHash = sha256Text(raw);
		const location = this.makeLocation(next, current.location.path, fileHash);
		const exclusionsBefore: Record<string, MemoryExclusion | null> = {};
		const exclusionsAfter: Record<string, MemoryExclusion | null> = {};
		for (const [key, reason] of withdrawn) {
			exclusionsBefore[key] = this.state.exclusions[key] ?? null;
			exclusionsAfter[key] = { entryId: next.id, at: now, reason };
		}
		const operationId = await this.commitEntry(current, next, 'withdraw', '撤回来源', {
			locationsBefore: { [next.id]: current.location },
			locationsAfter: { [next.id]: location },
			exclusionsBefore,
			exclusionsAfter,
		});
		const entry = completeEntry(next, current.location.path, fileHash);
		this.emit({ ...emptyChanges(), updated: [entry] });
		return { entryId: next.id, status: next.status, activeEvidence: active, independentSources: independent, changed: true, entry: withOperation(entry, operationId) };
	}

	private async pauseForSourceRead(
		current: { location: MemoryLocation; raw: string; content: MemoryEntryContent; fileHash: string },
	): Promise<MemoryWithdrawResult | undefined> {
		const content = current.content;
		if (this.state.tombstones[content.id] || content.status === 'deleted') return undefined;
		if (content.status === 'disabled' || content.status === 'invalid' || content.status === 'superseded') return undefined;
		if (content.status === 'pending-validation' && content.sourcePausedFrom) {
			const entry = completeEntry(content, current.location.path, current.fileHash);
			return {
				entryId: content.id,
				status: content.status,
				activeEvidence: activeEvidence(content.evidence).length,
				independentSources: independentSourceCount(content.evidence),
				changed: false,
				paused: true,
				entry,
			};
		}
		if (content.status !== 'active' && content.status !== 'conflict') return undefined;
		const next: MemoryEntryContent = {
			...content,
			status: 'pending-validation',
			sourcePausedFrom: content.status,
			version: content.version + 1,
			updatedAt: Math.max(this.now(), content.updatedAt),
		};
		const entry = await this.updateEntryFromCurrent(current, next, 'source-pause', '来源暂时不可读，暂停使用');
		return {
			entryId: next.id,
			status: next.status,
			activeEvidence: activeEvidence(next.evidence).length,
			independentSources: independentSourceCount(next.evidence),
			changed: true,
			paused: true,
			entry,
		};
	}

	private async resumePausedSource(
		current: { location: MemoryLocation; raw: string; content: MemoryEntryContent; fileHash: string },
	): Promise<MemoryWithdrawResult | undefined> {
		const content = current.content;
		if (content.status !== 'pending-validation' || !content.sourcePausedFrom) return undefined;
		const next: MemoryEntryContent = {
			...content,
			status: content.sourcePausedFrom,
			version: content.version + 1,
			updatedAt: Math.max(this.now(), content.updatedAt),
		};
		delete next.sourcePausedFrom;
		const entry = await this.updateEntryFromCurrent(current, next, 'source-resume', '来源恢复，解除暂停');
		return {
			entryId: next.id,
			status: next.status,
			activeEvidence: activeEvidence(next.evidence).length,
			independentSources: independentSourceCount(next.evidence),
			changed: true,
			entry,
		};
	}

	withdrawSource(source: MemorySourceRef | string, reason = 'withdrawn'): Promise<MemoryWithdrawResult[]> {
		return this.run(async () => {
			await this.recoverInternal();
			const key = typeof source === 'string' ? source : evidenceKey(sanitizeSourceRef(source));
			const results: MemoryWithdrawResult[] = [];
			for (const location of Object.values(this.state.entries)) {
				const raw = await this.drive.read(location.path).catch(() => null);
				if (raw === null) continue;
				let content: MemoryEntryContent;
				try {
					content = this.parseAt(raw, location.path);
				} catch {
					continue;
				}
				if (content.id !== location.id) continue;
				if (!this.isScopeAllowed(content.scope)) continue;
				if (content.status === 'deleted') continue;
				const result = await this.applyWithdrawal(
					{ location, raw, content, fileHash: sha256Text(raw) },
					item => item.id === key || evidenceKey(item.source) === key ? reason : undefined,
				);
				if (result) results.push(result);
			}
			return results;
		});
	}

	reconcileSources(store: Pick<ConversationSourceStore, 'load'>): Promise<MemoryWithdrawResult[]> {
		return this.run(async () => {
			await this.recoverInternal();
			const results: MemoryWithdrawResult[] = [];
			for (const location of Object.values(this.state.entries)) {
				const raw = await this.drive.read(location.path).catch(() => null);
				if (raw === null) continue;
				let content: MemoryEntryContent;
				try {
					content = this.parseAt(raw, location.path);
				} catch {
					continue;
				}
				if (content.id !== location.id || content.status === 'deleted' || !this.isScopeAllowed(content.scope)) continue;
				const reasons = new Map<string, string>();
				let readFailed = false;
				for (const item of content.evidence) {
					if (!item.active) continue;
					const checked = await checkConversationSource(store, item.source);
					if (checked.valid) continue;
					if (checked.reason === 'read-failed') readFailed = true;
					else reasons.set(item.id, checked.reason);
				}
				const current = { location, raw, content, fileHash: sha256Text(raw) };
				if (reasons.size) {
					let result = await this.applyWithdrawal(current, item => reasons.get(item.id));
					if (readFailed) {
						const latest = await this.readCurrent(location.id).catch(() => undefined);
						if (latest) {
							const paused = await this.pauseForSourceRead(latest);
							if (paused) result = paused;
						}
					}
					if (result) results.push(result);
				} else if (readFailed) {
					const paused = await this.pauseForSourceRead(current);
					if (paused) results.push(paused);
				} else {
					const resumed = await this.resumePausedSource(current);
					if (resumed) results.push(resumed);
				}
			}
			return results;
		});
	}

	recover(): Promise<'none' | 'rolled-back' | 'completed'> {
		return this.run(() => this.recoverInternal());
	}
}

export async function openMemoryStore(options: MemoryStoreOptions): Promise<MemoryStore> {
	const state = await options.journal.load() ?? {
		version: 1 as const,
		revision: 0,
		entries: {},
		tombstones: {},
		exclusions: {},
		undo: [],
	};
	const store = new LongTermMemoryStore(options, state);
	await store.recover();
	return store;
}
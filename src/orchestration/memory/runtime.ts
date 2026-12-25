import { randomUUID } from 'node:crypto';
import { Buffer } from 'node:buffer';
import type { Message, TaskMemoryGrant } from '../../types';
import { createFileMemoryJournal, type MemoryJournalStore } from './journal';
import { createMemoryFileDrive, type MemoryDrive } from './drive';
import { DEFAULT_MEMORY_ROOT, normalizeMemoryRootList, normalizeWorkspacePath, validateMemoryRoot, workspaceScopeId } from './paths';
import {
	buildResidentMemory,
	fitMemoryReminder,
	memoryRef,
	memoryTrace,
	type FitReminderResult,
	type FitReminderOptions,
	type MemoryEntryRef,
	type MemoryTrace,
	type ResidentMemoryResult,
} from './render';
import { rankMemoryEntries, RECALL_ABSOLUTE, RECALL_RELATIVE, type ScoredMemory } from './search';
import { openMemoryStore, pendingMemoryJournalWrites, type MemoryStore } from './store';
import { checkConversationSource, createConversationSourceRef, type ConversationSourceStore } from './sources';
import type { MemorySourceAuthorizer, MemorySourceDecision, MemorySourceSnapshot } from './sourceAccess';
import type { MemoryCategory, MemoryEntry, MemoryScope } from './types';
import { MissingConversationError } from '../../types';
import { MemoryError } from './types';
import { performExplicitMemoryWrite, type ExplicitMemoryWriteInput, type ExplicitMemoryWriteResult } from './writes';
import { collectUserFragments, latestUserFragment } from './userText';
import { MemoryVectorIndex, memoryVectorKey, type MemoryEmbedder } from './vector';

const SEARCH_ABSOLUTE = 0.15;
const SEARCH_RELATIVE = 0.25;
const SEARCH_LIMIT = 6;
const TOOL_RESULT_BYTES = 8_000;
const MAX_TEMP_SESSIONS = 32;
const MAX_TEMP_ANCHORS = 16;

type ConversationSourceReader = Pick<ConversationSourceStore, 'load'>;

export interface MemoryRecallInput {
	key: string;
	query: string;
	conversationId: string;
	/** 模型身份属于缓存与发送前复核的一部分。 */
	modelKey?: string;
	signal?: AbortSignal;
}

export interface MemoryValidationOptions {
	workspacePath?: string;
}

export interface MemorySearchProjection {
	messages: Message[];
	trace: MemoryTrace[];
	hasEvidence: boolean;
	/** 本次实际展开的 SearchMemory 回执引用（只含编号、版本、来源指纹与形态）。 */
	receipts?: { token: string; refs: MemoryEntryRef[]; brief?: boolean }[];
}

/** 临时表只保存已发送条目的引用/版本、原始输入锚点与必要分数，不保存正文。 */
export interface StoredMemoryAnchor {
	refs: MemoryEntryRef[];
	scores: number[];
	distilled: boolean;
}

export interface MaterializedMemoryAnchor {
	anchorKey: string;
	entries: MemoryEntry[];
	scores: number[];
	distilled: boolean;
}

export interface ExplicitMemoryReadRequest {
	workspacePaths: readonly string[];
	query?: string;
	categories?: readonly MemoryCategory[];
	limit?: number;
	signal?: AbortSignal;
	/** 界面对每个用户显式选择的工作区进行授权核对；模型工具不得调用此接口。 */
	authorize: (workspacePath: string) => boolean | Promise<boolean>;
}

export interface ExplicitMemoryReadResult {
	entries: MemoryEntry[];
	refs: MemoryEntryRef[];
	workspacePaths: string[];
}

export interface MemoryRecallFeedbackGroup {
	taskId: string;
	entries: { id: string; version: number }[];
}

export interface MemoryRun {
	enabled(): boolean;
	readonly workspacePath: string;
	readonly conversationId: string;
	beginBuild?(): void;
	endBuild?(): void;
	resident(): Promise<ResidentMemoryResult>;
	recall(input: MemoryRecallInput): Promise<ScoredMemory[]>;
	fit(candidates: readonly ScoredMemory[], options: FitReminderOptions): FitReminderResult;
/** saved 是会话记录里实际交付过的提醒（同一工作区与接收方）：内存里的临时表淘汰或重启丢失后据此在原位置恢复。 */
	anchors(recipientKey: string, visibleAnchorKeys: readonly string[], saved?: readonly (StoredMemoryAnchor & { anchorKey: string })[]): Promise<MaterializedMemoryAnchor[]>;
	saveAnchor(recipientKey: string, anchorKey: string, selected: readonly ScoredMemory[], distilled: boolean): void;
	/** 每轮自动召回的经验条数上限。 */
	maxRecallEntries(): number;
	/** 所有临时 memories 提示共用的整轮经验 token 预算。 */
	experienceBudgetTokens(): number;
	clearTemporary(): void;
	validate(refs: readonly MemoryEntryRef[], options?: MemoryValidationOptions): Promise<boolean>;
	/** 仅处理当前用户明确要求的记住、更正、停用、忘记等操作；来源从已提交记录读取。 */
	explicit(input: ExplicitMemoryWriteInput): Promise<ExplicitMemoryWriteResult>;
	lookup(query: string, signal?: AbortSignal): Promise<string>;
	project(messages: readonly Message[], maxBytes: number, saved?: ReadonlyMap<string, { refs: readonly MemoryEntryRef[]; brief?: boolean }>): Promise<MemorySearchProjection>;
	refresh(): Promise<void>;
	/** 请求实际派发成功后上报本次采用的召回条目（仅编号与版本，不含正文）。 */
	recordRecall?(trace: readonly MemoryTrace[]): void;
	dispose(): void;
}

export interface LongTermMemoryService {
	readonly memoryRoot: string;
	enabled(): boolean;
	createRun(input: { workspacePath: string; conversationId: string; taskId: string }): MemoryRun;
	storeFor(workspacePath: string): Promise<MemoryStore>;
	/** 仅由用户显式选择跨工作区范围并验证授权后使用；普通模型工具只查当前工作区。 */
	readExplicit(request: ExplicitMemoryReadRequest): Promise<ExplicitMemoryReadResult>;
	pruneVectors(): Promise<void>;
	clearTemporary(): void;
	/** 供聊天轻量反馈读取的会话级召回条目（仅编号与版本）。 */
	recallFeedback?(conversationId: string): MemoryRecallFeedbackGroup[];
	subscribeFeedback?(listener: (conversationId?: string) => void): () => void;
	dispose(): void;
	whenStopped?(): Promise<void>;
}

export interface MemoryRecallBudget {
	budgetTokens: number;
	experienceBudgetTokens: number;
	limit: number;
}

export interface LongTermMemoryServiceOptions {
	/** 与用户总开关分离。管线退出后旧管理对象也无权打开或改动文件。 */
	runtimeActive?: () => boolean;
	vaultRoot: string;
	drive?: MemoryDrive;
	journal?: MemoryJournalStore | ((memoryRoot: string) => MemoryJournalStore);
	enabled: () => boolean;
	/** 已提交会话存储，用于核对记忆来源是否存在、变化或删除。 */
	conversationStore?: ConversationSourceReader;
	/** 原话检索配置维护的排除/删除判定；与检索服务是否启用、向量化无关。 */
	authorizeSource?: MemorySourceAuthorizer;
	embedder?: MemoryEmbedder;
	/** 记忆根目录；可传 getter，在设置里切换目录后立即生效而不迁移或自动重学旧记忆。 */
	memoryRoot?: string | (() => string);
	/** 当前与历史记忆根目录，供向量清理保留已配置目录的条目。 */
	configuredRoots?: () => readonly string[];
	/** 召回预算与数量设置；缺省 1600 token / 3 条。 */
	recallSettings?: () => MemoryRecallBudget;
	now?: () => number;
	/** 真实显式记忆写入完成后异步通知整理，不阻塞主任务。 */
	onMemoryWrite?: (event: { workspacePath: string }) => void;
	/** 记忆被删除或彻底清除后异步通知整理清理与重算。 */
	onMemoryRemoved?: (event: { workspacePath: string; entryIds: string[] }) => void;
}

interface TemporaryAnchor extends StoredMemoryAnchor {
	updatedAt: number;
}

interface TemporarySession {
	anchors: Map<string, TemporaryAnchor>;
	updatedAt: number;
}

function sameScope(a: MemoryScope, b: MemoryScope): boolean {
	return a.kind === b.kind && (a.kind === 'global' || (b.kind === 'workspace' && a.workspaceId === b.workspaceId));
}

function workspaceIdOf(path: string): string {
	try {
		return workspaceScopeId(normalizeWorkspacePath(path));
	} catch {
		return '';
	}
}

function copyRef(ref: MemoryEntryRef): MemoryEntryRef {
	return {
		id: ref.id,
		version: ref.version,
		fileHash: ref.fileHash,
		category: ref.category,
		scope: ref.scope.kind === 'global' ? { kind: 'global' } : { kind: 'workspace', workspaceId: ref.scope.workspaceId },
	};
}

function isVerifiedExperience(entry: MemoryEntry, conversationId: string): boolean {
	if (entry.category !== 'experience' || entry.status !== 'active') return false;
	// 必须保留真实结果和验证说明；只有 active 和来源的经验不算已验证。
	if (!entry.result.trim() || !entry.verification.trim()) return false;
	const active = entry.evidence.filter(item => item.active);
	if (!active.length) return false;
	const current = conversationId.trim().toLowerCase();
	if (active.some(item => item.source.conversationId.trim().toLowerCase() === current)) return false;
	// 经验只来自其他已提交会话；没有来源或来源全在当前会话的条目不自动召回。
	return active.some(item => item.source.conversationId.trim().toLowerCase() !== current);
}

function toolEntry(entry: MemoryEntry, brief = false): Record<string, unknown> {
	if (brief) return { id: entry.id, version: entry.version, title: entry.title, conclusion: entry.summary || entry.experience.success || entry.result };
	return {
		id: entry.id, version: entry.version, category: entry.category, title: entry.title,
		summary: entry.summary, tags: entry.tags, conditions: entry.conditions,
		experience: entry.experience, failures: entry.failures, result: entry.result, verification: entry.verification,
	};
}

type Snapshot = { entries: MemoryEntry[]; cursor: string };

class RuntimeMemoryRun implements MemoryRun {
	private storePromise?: Promise<MemoryStore>;
	private unsubscribeStore?: () => void;
	private snapshotState?: Snapshot;
	private snapshotPromise?: Promise<Snapshot | undefined>;
	private dirty = true;
	private disposed = false;
	private readonly recalls = new Map<string, Promise<ScoredMemory[]>>();
	private readonly receipts = new Map<string, ScoredMemory[]>();
	private readonly temporaryBlocked = new Set<string>();
	private buildDepth = 0;
	private buildSource?: {
		config?: { exclude?: readonly string[]; excludedMessages?: readonly string[]; deleted?: readonly string[] };
		authorizer?: MemorySourceAuthorizer;
		reader?: ConversationSourceReader;
		entries: Map<string, Promise<boolean>>;
		sources: Map<string, Promise<boolean>>;
	};
	private readonly workspaceId: string;
	private readonly rootAtStart: string;

	constructor(
		private readonly service: LongTermMemoryServiceImpl,
		readonly workspacePath: string,
		readonly conversationId: string,
		readonly taskId: string,
	) {
		this.workspaceId = workspaceIdOf(workspacePath);
		this.rootAtStart = service.memoryRoot;
	}

	private rootAlive(): boolean {
		if (this.disposed) return false;
		try { return this.service.memoryRoot === this.rootAtStart; } catch { return false; }
	}

	private assertRoot(): void {
		if (!this.rootAlive()) {
			this.dispose();
			throw new MemoryError('invalid', '记忆根目录已切换，当前运行已失效。');
		}
	}

	enabled(): boolean {
		return this.rootAlive() && this.service.enabled();
	}

	private store(): Promise<MemoryStore> {
		this.assertRoot();
		if (!this.storePromise) {
			this.storePromise = this.service.storeFor(this.workspacePath).then(store => {
				if (!this.rootAlive()) return store;
				this.unsubscribeStore = store.subscribe(() => this.markDirty());
				if (this.disposed) {
					this.unsubscribeStore();
					this.unsubscribeStore = undefined;
				}
				return store;
			});
		}
		return this.storePromise;
	}

	private markDirty() {
		this.dirty = true;
		this.snapshotState = undefined;
		this.snapshotPromise = undefined;
	}

	private async ensureSnapshot(force = false): Promise<Snapshot | undefined> {
		if (!this.rootAlive() || !this.enabled()) return undefined;
		if (!force && !this.dirty && this.snapshotState) return this.snapshotState;
		if (!force && this.snapshotPromise) return this.snapshotPromise;
		const promise = (async (): Promise<Snapshot | undefined> => {
			const store = await this.store();
			await store.refresh();
			const entries = await store.list({ statuses: ['active'] });
			const cursor = await store.cursor();
			const snapshot: Snapshot = { entries, cursor };
			this.snapshotState = snapshot;
			this.dirty = false;
			return snapshot;
		})().catch(() => undefined).finally(() => {
			if (this.snapshotPromise === promise) this.snapshotPromise = undefined;
		});
		this.snapshotPromise = promise;
		return promise;
	}

	async refresh(): Promise<void> {
		this.markDirty();
		await this.ensureSnapshot(true);
	}

	recordRecall(trace: readonly MemoryTrace[]): void {
		if (!this.rootAlive() || !this.enabled()) return;
		this.service.recordRecallFeedback(this.conversationId, this.taskId, trace);
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.unsubscribeStore?.();
		this.unsubscribeStore = undefined;
		this.storePromise = undefined;
		this.snapshotState = undefined;
		this.snapshotPromise = undefined;
		this.recalls.clear();
		this.receipts.clear();
		this.temporaryBlocked.clear();
	}

	beginBuild(): void {
		this.buildDepth++;
		if (this.buildDepth === 1) this.buildSource = undefined;
	}

	endBuild(): void {
		if (this.buildDepth > 0) this.buildDepth--;
		if (this.buildDepth === 0) this.buildSource = undefined;
	}

	private async withSourceScope<T>(work: () => Promise<T>): Promise<T> {
		if (this.buildDepth > 0) return work();
		this.buildSource = undefined;
		try { return await work(); } finally { this.buildSource = undefined; }
	}

	private sourceScope() {
		if (this.buildSource) return this.buildSource;
		const store = this.service.sourceStore();
		if (!store) return undefined;
		const retrieval = (store as {
			retrieval?: { chats?: { config?: { exclude?: readonly string[]; excludedMessages?: readonly string[]; deleted?: readonly string[] } } };
		}).retrieval;
		const config = retrieval?.chats?.config;
		const authorizer = this.service.sourceAuthorization();
		if (!config && !authorizer) return undefined;
		this.buildSource = {
			config, authorizer,
			reader: authorizer ? memoizedSourceStore(store) : undefined,
			entries: new Map(), sources: new Map(),
		};
		return this.buildSource;
	}

	private async entrySourceAllowed(entry: MemoryEntry): Promise<boolean> {
		const scope = this.sourceScope();
		if (!scope) return true;
		const key = `${entry.id}:${entry.version}:${entry.fileHash}`;
		let pending = scope.entries.get(key);
		if (!pending) {
			pending = this.computeEntrySourceAllowed(entry, scope).catch(() => false);
			scope.entries.set(key, pending);
		}
		return pending;
	}

	private async computeEntrySourceAllowed(
		entry: MemoryEntry,
		scope: NonNullable<RuntimeMemoryRun['buildSource']>,
	): Promise<boolean> {
		if (!entry.evidence.length) return true;
		const active = entry.evidence.filter(item => item.active);
		if (!active.length) return false;
		for (const item of active) {
			const source = item.source;
			if (scope.config) {
				if (scope.config.exclude?.includes(source.conversationId)) return false;
				const hasMessagePolicy = Boolean(scope.config.excludedMessages?.length || scope.config.deleted?.length);
				// 没有消息级排除时不必加载会话正文或写入任何状态。
				if (!hasMessagePolicy) continue;
			}
			if (!scope.authorizer || !scope.reader) {
				if (scope.config) return false;
				continue;
			}
			const sourceKey = JSON.stringify(source);
			let pending = scope.sources.get(sourceKey);
			if (!pending) {
				pending = (async () => {
					let snapshot: MemorySourceSnapshot;
					try {
						snapshot = await scope.reader!.load(source.conversationId);
					} catch { return false; }
					const checked = await checkConversationSource(scope.reader!, source);
					if (!checked.valid) return false;
					let decision: MemorySourceDecision | undefined;
					try { decision = await scope.authorizer!(source, snapshot); } catch { return false; }
					return decision?.allowed === true;
				})().catch(() => false);
				scope.sources.set(sourceKey, pending);
			}
			if (!await pending) return false;
		}
		return true;
	}

	private async filterSourceAllowed<T extends MemoryEntry>(entries: readonly T[]): Promise<T[]> {
		if (!this.service.sourceStore()) return [...entries];
		const allowed: T[] = [];
		for (const entry of entries) if (await this.entrySourceAllowed(entry)) allowed.push(entry);
		return allowed;
	}

	async resident(): Promise<ResidentMemoryResult> {
		return this.withSourceScope(async () => {
			if (!this.rootAlive() || !this.enabled()) return { refs: [], trace: [] };
			const snapshot = await this.ensureSnapshot(this.snapshotState === undefined);
			if (!snapshot) return { refs: [], trace: [] };
			const entries = await this.filterSourceAllowed(snapshot.entries.filter(entry => !this.temporaryBlocked.has(entry.id)));
			if (!this.rootAlive()) return { refs: [], trace: [] };
			return buildResidentMemory(entries, { budgetTokens: this.service.recallBudget().budgetTokens });
		});
	}

	private async computeRecall(input: MemoryRecallInput): Promise<ScoredMemory[]> {
		const snapshot = await this.ensureSnapshot(this.snapshotState === undefined);
		if (!snapshot) return [];
		const base = snapshot.entries.filter(entry => !this.temporaryBlocked.has(entry.id) && isVerifiedExperience(entry, input.conversationId));
		const candidates = await this.filterSourceAllowed(base);
		if (!candidates.length) return [];
		const signal = input.signal ?? new AbortController().signal;
		const semantic = await this.service.similarities(candidates, input.query, signal);
		if (signal.aborted) return [];
		const limit = this.service.recallBudget().limit;
		return rankMemoryEntries(input.query, candidates, {
			semantic,
			absolute: RECALL_ABSOLUTE,
			relative: RECALL_RELATIVE,
			limit: Math.min(20, Math.max(4, limit * 2)),
		});
	}

	async recall(input: MemoryRecallInput): Promise<ScoredMemory[]> {
		return this.withSourceScope(async () => {
			if (!this.rootAlive() || !this.enabled()) return [];
			const key = JSON.stringify([input.modelKey ?? '', input.conversationId, input.key]);
			let pending = this.recalls.get(key);
			if (!pending) {
				pending = this.computeRecall(input).catch(() => []);
				this.recalls.set(key, pending);
			}
			const ranked = await pending;
			if (!ranked.length || !this.rootAlive()) return [];
			const snapshot = await this.ensureSnapshot(false);
			if (!snapshot) return [];
			const live = new Map(snapshot.entries.map(entry => [entry.id, entry]));
			const result: ScoredMemory[] = [];
			for (const item of ranked) {
				if (this.temporaryBlocked.has(item.entry.id)) continue;
				const current = live.get(item.entry.id);
				if (!current || current.version !== item.entry.version || current.fileHash !== item.entry.fileHash) continue;
				if (await this.entrySourceAllowed(current)) result.push({ ...item, entry: current });
			}
			return this.rootAlive() ? result : [];
		});
	}

	anchors(recipientKey: string, visibleAnchorKeys: readonly string[], saved: readonly (StoredMemoryAnchor & { anchorKey: string })[] = []): Promise<MaterializedMemoryAnchor[]> {
		return this.withSourceScope(() => this.materializeAnchors(recipientKey, visibleAnchorKeys, saved));
	}

	private async materializeAnchors(recipientKey: string, visibleAnchorKeys: readonly string[],
		saved: readonly (StoredMemoryAnchor & { anchorKey: string })[] = []): Promise<MaterializedMemoryAnchor[]> {
		if (!this.rootAlive() || !this.enabled()) return [];
		const stored = this.service.getStoredAnchors(this.workspaceId, this.conversationId, recipientKey, new Set(visibleAnchorKeys));
		const visible = new Set(visibleAnchorKeys);
		// 内存里的记录更新，优先于会话记录；会话记录只补内存里没有且仍可见的锚点，不写回临时表。
		const records = [...stored].map(([anchorKey, record]) => ({ anchorKey, record, inMemory: true }));
		for (const record of saved) {
			if (visible.has(record.anchorKey) && !stored.has(record.anchorKey)) records.push({ anchorKey: record.anchorKey, record, inMemory: false });
		}
		if (!records.length) return [];
		const snapshot = await this.ensureSnapshot(false);
		if (!snapshot) return [];
		const live = new Map(snapshot.entries.map(entry => [entry.id, entry]));
		const result: MaterializedMemoryAnchor[] = [];
		for (const { anchorKey, record, inMemory } of records) {
			// 临时不可读时保留引用但不发送；恢复后再重建，避免丢失锚点关联。
			if (record.refs.some(ref => this.temporaryBlocked.has(ref.id))) {
				result.push({ anchorKey, entries: [], scores: [], distilled: record.distilled });
				continue;
			}
			const entries: MemoryEntry[] = [];
			const scores: number[] = [];
			const refs: MemoryEntryRef[] = [];
			record.refs.forEach((ref, index) => {
				const current = live.get(ref.id);
				if (!current || current.status !== 'active' || current.version !== ref.version || current.fileHash !== ref.fileHash
					|| current.category !== ref.category || !sameScope(current.scope, ref.scope)) return;
				entries.push(current);
				scores.push(record.scores[index] ?? 1);
				refs.push(ref);
			});
			if (!entries.length) {
				if (inMemory) this.service.saveStoredAnchor(this.workspaceId, this.conversationId, recipientKey, anchorKey, [], [], record.distilled);
				continue;
			}
			if (inMemory && refs.length !== record.refs.length) {
				this.service.saveStoredAnchor(this.workspaceId, this.conversationId, recipientKey, anchorKey, refs, scores, record.distilled);
			}
			const allowedEntries: MemoryEntry[] = [];
			const allowedScores: number[] = [];
			for (let index = 0; index < entries.length; index++) {
				if (await this.entrySourceAllowed(entries[index]!)) {
					allowedEntries.push(entries[index]!);
					allowedScores.push(scores[index]!);
				}
			}
			// 可撤销排除只过滤本次重建，不改写锚点记录；恢复排除后可重新使用。
			result.push({ anchorKey, entries: allowedEntries, scores: allowedScores, distilled: record.distilled });
		}
		return this.rootAlive() ? result : [];
	}

	saveAnchor(recipientKey: string, anchorKey: string, selected: readonly ScoredMemory[], distilled: boolean): void {
		if (!this.rootAlive()) return;
		this.service.saveStoredAnchor(this.workspaceId, this.conversationId, recipientKey, anchorKey,
			selected.map(item => memoryRef(item.entry)), selected.map(item => item.score), distilled);
	}

	maxRecallEntries(): number {
		return this.service.recallBudget().limit;
	}

	experienceBudgetTokens(): number {
		return this.service.recallBudget().experienceBudgetTokens;
	}

	clearTemporary(): void {
		this.service.clearTemporary();
	}

	fit(candidates: readonly ScoredMemory[], options: FitReminderOptions): FitReminderResult {
		return fitMemoryReminder(candidates, options);
	}

	async validate(refs: readonly MemoryEntryRef[], options: MemoryValidationOptions = {}): Promise<boolean> {
		if (!this.rootAlive() || !this.enabled()) {
			this.markDirty();
			return false;
		}
		if (options.workspacePath !== undefined && workspaceIdOf(options.workspacePath) !== this.workspaceId) {
			this.markDirty();
			return false;
		}
		if (!refs.length) return true;
		let store: MemoryStore;
		try {
			store = await this.store();
		} catch {
			this.markDirty();
			return false;
		}
		const sourceStore = this.service.sourceStore();
		const memo = sourceStore ? memoizedSourceStore(sourceStore) : undefined;
		let failed = false;
		const temporaryIds = new Set<string>();
		for (const ref of refs) {
			if ((ref.scope.kind === 'workspace' && ref.scope.workspaceId !== this.workspaceId)
				|| (ref.scope.kind === 'global' && ref.category !== 'preference')) {
				this.markDirty();
				return false;
			}
			const current = await store.get(ref.id).catch(() => undefined);
			if (!current || current.status !== 'active' || current.version !== ref.version
				|| current.fileHash !== ref.fileHash || current.category !== ref.category
				|| !sameScope(current.scope, ref.scope)) {
				failed = true;
				continue;
			}
			if (!current.evidence.length) continue;
			const active = current.evidence.filter(item => item.active);
			if (!active.length) {
				failed = true;
				continue;
			}
			if (!memo) continue;
			const authorizer = this.service.sourceAuthorization();
			for (const item of active) {
				let snapshot: MemorySourceSnapshot | undefined;
				try {
					snapshot = await memo.load(item.source.conversationId);
				} catch { snapshot = undefined; }
				const checked = await checkConversationSource(memo, item.source);
				if (!checked.valid) {
					if (checked.reason === 'read-failed') {
						// 临时读取失败：只阻止本次发送，不持久撤销来源。
						temporaryIds.add(ref.id);
						failed = true;
						continue;
					}
					failed = true;
					await store.withdrawSource(item.source, checked.reason).catch(() => undefined);
					continue;
				}
				if (!authorizer || !snapshot) continue;
				let decision: MemorySourceDecision | undefined;
				try {
					decision = await authorizer(item.source, snapshot);
				} catch { decision = undefined; }
				if (!decision) {
					// 授权判定暂时不可用：本次阻止发送，不持久撤销。
					temporaryIds.add(ref.id);
					failed = true;
					continue;
				}
				if (decision.allowed) continue;
				failed = true;
				if (decision.permanent) {
					// 永久删除/明确失效：只撤回该条来源证据，重新核算其他有效证据。
					await store.withdrawSource(item.source, decision.reason ?? 'source-deleted').catch(() => undefined);
				}
				// 可撤销排除不改写条目，撤销排除后仍可继续使用。
			}
		}
		for (const id of temporaryIds) this.temporaryBlocked.add(id);
		if (failed) {
			this.markDirty();
			return false;
		}
		for (const ref of refs) this.temporaryBlocked.delete(ref.id);
		return true;
	}

	async explicit(input: ExplicitMemoryWriteInput): Promise<ExplicitMemoryWriteResult> {
		if (!this.rootAlive() || !this.enabled()) throw new MemoryError('invalid', this.disposed ? '长期记忆未启用。' : '记忆根目录已切换，当前运行已失效。');
		const conversationStore = this.service.sourceStore();
		if (!conversationStore) throw new MemoryError('invalid', '找不到已提交的会话存储，无法核对用户原始指令。');
		let snapshot: MemorySourceSnapshot;
		try {
			snapshot = await conversationStore.load(this.conversationId);
		} catch {
			throw new MemoryError('invalid', '找不到已提交的会话记录。');
		}
		const run = snapshot.runs.find(item => item.state.taskId === this.taskId);
		if (!run) throw new MemoryError('invalid', '找不到当前任务的已提交记录。');
		const request = (run.request ?? {}) as {
			instruction?: string; approvedPlanTaskId?: string; imageLinkEnd?: number; memoryGrant?: TaskMemoryGrant;
		};
		const fragments = collectUserFragments(
			{
				instruction: typeof request.instruction === 'string' ? request.instruction : '',
				...(request.approvedPlanTaskId ? { approvedPlanTaskId: request.approvedPlanTaskId } : {}),
				...(request.imageLinkEnd !== undefined ? { imageLinkEnd: request.imageLinkEnd } : {}),
			},
			run.state.messages as Message[],
		);
		const latest = latestUserFragment(fragments);
		if (!latest || !latest.text.trim()) throw new MemoryError('invalid', '当前任务没有可核对的用户原始指令。');
		const taskGrant = request.memoryGrant;
		if (taskGrant && taskGrant.allowed !== true) throw new MemoryError('invalid', '当前任务未授权长期记忆。');
		if (latest.memoryGrant && latest.memoryGrant.allowed !== true) throw new MemoryError('invalid', '最新用户插话未授权长期记忆。');
		const instruction = latest.text;
		const source = await createConversationSourceRef(conversationStore, {
			conversationId: this.conversationId, taskId: this.taskId, kind: 'message',
			...(latest.messageId ? { messageId: latest.messageId } : {}),
		});
		const authorizer = this.service.sourceAuthorization();
		if (authorizer) {
			let decision: MemorySourceDecision | undefined;
			try { decision = await authorizer(source, snapshot); } catch { decision = undefined; }
			if (!decision || decision.allowed !== true) throw new MemoryError('invalid', '当前对话来源未授权用于长期记忆。');
		}
		this.assertRoot();
		const store = await this.store();
		await store.refresh().catch(() => undefined);
		this.assertRoot();
		const result = await performExplicitMemoryWrite({ ...input, instruction, source, store });
		this.assertRoot();
		this.markDirty();
		try { this.service.notifyMemoryWrite(this.workspacePath); } catch { /* 整理触发失败不能影响显式写入。 */ }
		return result;
	}

	async lookup(query: string, signal?: AbortSignal): Promise<string> {
		return this.withSourceScope(async () => {
			if (!this.rootAlive() || !this.enabled()) throw new Error('Long-term memory is not enabled.');
			const snapshot = await this.ensureSnapshot(this.snapshotState === undefined);
			const entries = await this.filterSourceAllowed((snapshot?.entries ?? []).filter(entry => !this.temporaryBlocked.has(entry.id)));
			const semantic = await this.service.similarities(entries, query, signal ?? new AbortController().signal);
			const ranked = rankMemoryEntries(query, entries, {
				semantic,
				absolute: SEARCH_ABSOLUTE,
				relative: SEARCH_RELATIVE,
				limit: SEARCH_LIMIT,
			});
			const token = '<!--scribe-memory-recall:' + randomUUID() + '-->';
			this.receipts.set(token, ranked);
			return token;
		});
	}

	async project(messages: readonly Message[], maxBytes: number,
		saved?: ReadonlyMap<string, { refs: readonly MemoryEntryRef[]; brief?: boolean }>): Promise<MemorySearchProjection> {
		return this.withSourceScope(() => this.projectInternal(messages, maxBytes, saved));
	}

	private async projectInternal(messages: readonly Message[], maxBytes: number,
		saved?: ReadonlyMap<string, { refs: readonly MemoryEntryRef[]; brief?: boolean }>): Promise<MemorySearchProjection> {
		if (!this.rootAlive() || !this.enabled()) return { messages: [...messages], trace: [], hasEvidence: false };
		const output: Message[] = [];
		const trace: MemoryTrace[] = [];
		const delivered: { token: string; refs: MemoryEntryRef[]; brief?: boolean }[] = [];
		let hasEvidence = false;
		let changed = false;
		let remaining = Math.max(0, maxBytes);
		for (const message of messages) {
			if (message.role !== 'tool' || message.toolName !== 'SearchMemory' || !message.content.startsWith('<!--scribe-memory-recall:')) {
				output.push(message);
				continue;
			}
			changed = true;
			const liveReceipt = this.receipts.get(message.content);
			const savedReceipt = liveReceipt ? undefined : saved?.get(message.content);
			if (!liveReceipt && !savedReceipt) {
				output.push({ ...message, content: 'Historical memory search results omitted: they cannot be verified under current authorization or changed. Search again if needed.' });
				continue;
			}
			const snapshot = await this.ensureSnapshot(false);
			const live = new Map(snapshot?.entries.map(entry => [entry.id, entry]) ?? []);
			const ranked: ScoredMemory[] = [];
			if (liveReceipt) {
				for (const item of liveReceipt) {
					if (this.temporaryBlocked.has(item.entry.id)) continue;
					const current = live.get(item.entry.id);
					if (!current || current.version !== item.entry.version || current.fileHash !== item.entry.fileHash) continue;
					if (await this.entrySourceAllowed(current)) ranked.push({ ...item, entry: current });
				}
			} else if (savedReceipt) {
				for (const ref of savedReceipt.refs) {
					if (this.temporaryBlocked.has(ref.id)) continue;
					const current = live.get(ref.id);
					if (!current || current.version !== ref.version || current.fileHash !== ref.fileHash
						|| current.category !== ref.category || !sameScope(current.scope, ref.scope)) continue;
					if (await this.entrySourceAllowed(current)) ranked.push({ entry: current, score: 1, lexical: 0 });
				}
			}
			if (!ranked.length) {
				output.push({ ...message, content: liveReceipt
					? 'No authorized matching long-term memories.'
					: 'Historical memory search results omitted: they are no longer authorized or changed. Search again if needed.' });
				continue;
			}
			const limit = Math.max(0, Math.min(TOOL_RESULT_BYTES, Math.floor(Math.min(remaining, maxBytes) / 2)));
			const note = 'Historical memory reference only; check dates, conditions and later corrections.';
			const serialize = (items: readonly ScoredMemory[], brief: boolean) => JSON.stringify({
				note, memories: items.map(item => toolEntry(item.entry, brief)),
			});
			let selected: ScoredMemory[] = [];
			let content = '';
			let brief = savedReceipt?.brief === true;
			const fill = (useBrief: boolean) => {
				for (const item of ranked) {
					const candidate = serialize([...selected, item], useBrief);
					if (Buffer.byteLength(candidate) > limit) break;
					selected.push(item);
					content = candidate;
				}
			};
			if (brief) fill(true);
			else {
				fill(false);
				if (!selected.length) { brief = true; fill(true); }
			}
			if (!selected.length) {
				output.push({ ...message, content: 'Memory search results exceed the available context; narrow the query or retry.' });
				continue;
			}
			output.push({ ...message, content });
			if (liveReceipt) delivered.push({ token: message.content, refs: selected.map(item => memoryRef(item.entry)), ...(brief && { brief: true }) });
			remaining = Math.max(0, remaining - Buffer.byteLength(content));
			hasEvidence = true;
			const chosen = new Set(selected);
			for (const item of ranked) {
				trace.push(memoryTrace('search', item.entry, chosen.has(item), {
					score: item.score,
					...(chosen.has(item) ? {} : { reason: 'budget' as const }),
				}));
			}
		}
		if (!this.rootAlive()) return { messages: [...messages], trace: [], hasEvidence: false };
		return { messages: changed ? output : [...messages], trace, hasEvidence, ...(delivered.length && { receipts: delivered }) };
	}
}

function memoizedSourceStore(source: ConversationSourceReader): ConversationSourceReader {
	const cache = new Map<string, ReturnType<ConversationSourceStore['load']>>();
	return {
		load(id: string) {
			let pending = cache.get(id);
			if (!pending) {
				pending = Promise.resolve().then(() => source.load(id));
				cache.set(id, pending);
			}
			return pending;
		},
	};
}

class LongTermMemoryServiceImpl implements LongTermMemoryService {
	private readonly vaultRoot: string;
	private readonly drive: MemoryDrive;
	private readonly journalOption?: MemoryJournalStore | ((memoryRoot: string) => MemoryJournalStore);
	private readonly journalByRoot = new Map<string, MemoryJournalStore>();
	private readonly vectors: MemoryVectorIndex;
	private readonly stores = new Map<string, Promise<MemoryStore>>();
	private readonly globalStores = new Map<string, Promise<MemoryStore>>();
	private readonly enabledFn: () => boolean;
	private readonly now?: () => number;
	private readonly conversationStore?: ConversationSourceReader;
	private readonly sourceAuthorizer?: MemorySourceAuthorizer;
	private readonly onMemoryWrite?: (event: { workspacePath: string }) => void;
	private readonly onMemoryRemoved?: (event: { workspacePath: string; entryIds: string[] }) => void;
	private readonly rootGetter: () => string;
	private readonly configuredRoots?: () => readonly string[];
	private readonly recallSettings?: () => MemoryRecallBudget;
	private disposed = false;
	private readonly temporary = new Map<string, TemporarySession>();
	private readonly runtimeActive: () => boolean;
	private readonly subscriptions = new Set<() => void>();
	private stopped?: Promise<void>;
	/** 轻量会话反馈索引：只保存已采用条目的编号与版本，按会话限量并有界淘汰。 */
	private readonly recallFeedbackByConversation = new Map<string, Map<string, Map<string, { id: string; version: number }>>>();
	private readonly feedbackListeners = new Set<(conversationId?: string) => void>();
	private vectorDirty = false;
	private vectorPruned = false;
	private lastRoot?: string;
	private vectorPruning?: Promise<void>;

	constructor(options: LongTermMemoryServiceOptions) {
		const rootOption = options.memoryRoot ?? DEFAULT_MEMORY_ROOT;
		this.rootGetter = typeof rootOption === 'function' ? rootOption : () => rootOption;
		this.vaultRoot = options.vaultRoot;
		this.drive = options.drive ?? createMemoryFileDrive(options.vaultRoot);
		this.journalOption = options.journal;
		this.enabledFn = options.enabled;
		this.runtimeActive = options.runtimeActive ?? (() => true);
		this.now = options.now;
		this.conversationStore = options.conversationStore;
		this.sourceAuthorizer = options.authorizeSource;
		this.onMemoryWrite = options.onMemoryWrite;
		this.onMemoryRemoved = options.onMemoryRemoved;
		this.configuredRoots = options.configuredRoots;
		this.recallSettings = options.recallSettings;
		this.vectors = new MemoryVectorIndex(options.vaultRoot, options.embedder);
	}

	get memoryRoot(): string {
		return validateMemoryRoot(this.rootGetter());
	}

	private syncRoot(): void {
		const root = this.memoryRoot;
		if (this.lastRoot !== undefined && root !== this.lastRoot) {
			this.clearTemporary();
			this.recallFeedbackByConversation.clear();
			this.vectorPruned = false;
		}
		this.lastRoot = root;
	}

	recallBudget(): MemoryRecallBudget {
		const value = this.recallSettings?.();
		const limit = value && Number.isSafeInteger(value.limit) && value.limit >= 1 ? Math.min(value.limit, 10) : 3;
		const budgetTokens = value && Number.isSafeInteger(value.budgetTokens) && value.budgetTokens >= 200
			? Math.min(value.budgetTokens, 20_000) : 1_600;
		const experienceBudgetTokens = value && Number.isSafeInteger(value.experienceBudgetTokens) && value.experienceBudgetTokens >= 200
			? Math.min(value.experienceBudgetTokens, 50_000) : 2_400;
		return { budgetTokens, experienceBudgetTokens, limit };
	}

	private journalFor(memoryRoot: string): MemoryJournalStore {
		const option = this.journalOption;
		if (option && typeof option !== 'function') return option;
		let journal = this.journalByRoot.get(memoryRoot);
		if (!journal) {
			journal = option ? option(memoryRoot) : createFileMemoryJournal(this.vaultRoot, memoryRoot);
			this.journalByRoot.set(memoryRoot, journal);
		}
		return journal;
	}

	private allRoots(): string[] {
		let configured: readonly string[] = [];
		try { configured = this.configuredRoots?.() ?? []; } catch { configured = []; }
		const roots = normalizeMemoryRootList({ memoryRoots: [...configured, this.memoryRoot] });
		return roots.length ? roots : [this.memoryRoot];
	}

	enabled(): boolean {
		let result = false;
		try {
			result = !this.disposed && this.runtimeActive() && this.enabledFn() === true;
		} catch {
			result = false;
		}
		if (!result) this.clearTemporary();
		return result;
	}

	sourceStore(): ConversationSourceReader | undefined {
		return this.conversationStore;
	}

	notifyMemoryWrite(workspacePath: string): void {
		if (this.disposed || !this.enabled()) return;
		try { this.onMemoryWrite?.({ workspacePath }); } catch { /* 整理触发失败不影响主流程。 */ }
	}

	notifyMemoryRemoved(workspacePath: string, entryIds: string[]): void {
		if (this.disposed || !this.runtimeActive()) return;
		try { this.onMemoryRemoved?.({ workspacePath, entryIds }); } catch { /* 整理清理触发失败不影响记忆删除。 */ }
	}

	sourceAuthorization(): MemorySourceAuthorizer | undefined {
		if (this.sourceAuthorizer) return this.sourceAuthorizer;
		// 兼容未显式注入但已挂载原话检索配置的真实会话存储；仍只读其判定。
		const retrieval = (this.conversationStore as { retrieval?: { authorizeMemorySource?: MemorySourceAuthorizer } } | undefined)?.retrieval;
		return typeof retrieval?.authorizeMemorySource === 'function'
			? retrieval.authorizeMemorySource.bind(retrieval)
			: undefined;
	}

	private sessionKey(workspaceId: string, conversationId: string, recipientKey: string): string {
		return JSON.stringify([workspaceId, conversationId.toLowerCase(), recipientKey]);
	}

	getStoredAnchors(workspaceId: string, conversationId: string, recipientKey: string, visible: ReadonlySet<string>): Map<string, StoredMemoryAnchor> {
		const key = this.sessionKey(workspaceId, conversationId, recipientKey);
		const session = this.temporary.get(key);
		const result = new Map<string, StoredMemoryAnchor>();
		if (!session) return result;
		for (const anchorKey of [...session.anchors.keys()]) {
			if (!visible.has(anchorKey)) session.anchors.delete(anchorKey);
		}
		if (!session.anchors.size) {
			this.temporary.delete(key);
			return result;
		}
		session.updatedAt = Date.now();
		for (const [anchorKey, record] of session.anchors) {
			result.set(anchorKey, {
				refs: record.refs.map(copyRef),
				scores: [...record.scores],
				distilled: record.distilled,
			});
		}
		return result;
	}

	saveStoredAnchor(workspaceId: string, conversationId: string, recipientKey: string, anchorKey: string,
		refs: readonly MemoryEntryRef[], scores: readonly number[], distilled: boolean): void {
		if (!this.enabled()) return;
		const key = this.sessionKey(workspaceId, conversationId, recipientKey);
		const now = Date.now();
		if (!refs.length) {
			const session = this.temporary.get(key);
			if (!session) return;
			session.anchors.delete(anchorKey);
			if (!session.anchors.size) this.temporary.delete(key);
			return;
		}
		let session = this.temporary.get(key);
		if (!session) {
			this.evictSessions(MAX_TEMP_SESSIONS - 1);
			session = { anchors: new Map(), updatedAt: now };
			this.temporary.set(key, session);
		}
		session.updatedAt = now;
		session.anchors.set(anchorKey, {
			refs: refs.map(copyRef),
			scores: refs.map((_, index) => scores[index] ?? 1),
			distilled,
			updatedAt: now,
		});
		if (session.anchors.size > MAX_TEMP_ANCHORS) {
			const oldest = [...session.anchors.entries()].sort((a, b) => a[1].updatedAt - b[1].updatedAt)[0];
			if (oldest && oldest[0] !== anchorKey) session.anchors.delete(oldest[0]);
		}
	}

	private evictSessions(limit: number) {
		while (this.temporary.size > Math.max(0, limit)) {
			const oldest = [...this.temporary.entries()].sort((a, b) => a[1].updatedAt - b[1].updatedAt)[0];
			if (!oldest) break;
			this.temporary.delete(oldest[0]);
		}
	}

	clearTemporary(): void {
		this.temporary.clear();
	}

	private scheduleVectorPrune(): Promise<void> {
		if (this.disposed || !this.runtimeActive()) return Promise.resolve();
		this.vectorDirty = true;
		if (!this.vectorPruning) {
			this.vectorPruning = (async () => {
				try {
					while (this.vectorDirty && !this.disposed) {
						this.vectorDirty = false;
						await this.pruneVectorsNow();
					}
				} catch { /* 索引清理失败不阻断记忆检索。 */ } finally {
					this.vectorPruning = undefined;
					if (this.vectorDirty && !this.disposed) void this.scheduleVectorPrune();
				}
			})();
		}
		return this.vectorPruning;
	}

	private globalStore(memoryRoot = this.memoryRoot): Promise<MemoryStore> {
		if (this.disposed || !this.runtimeActive()) return Promise.reject(new MemoryError('invalid', '旧记忆服务已停用。'));
		let store = this.globalStores.get(memoryRoot);
		if (!store) {
			store = openMemoryStore({
				drive: this.drive,
				journal: this.journalFor(memoryRoot),
				memoryRoot,
				isRootCurrent: () => !this.disposed && this.runtimeActive(),
				...(this.now && { now: this.now }),
			});
			this.globalStores.set(memoryRoot, store);
		}
		return store;
	}

	private async activeVectorKeys(): Promise<Set<string>> {
		const keys = new Set<string>();
		for (const root of this.allRoots()) {
			const store = await this.globalStore(root);
			await store.refresh().catch(() => undefined);
			// 只保留仍有效可用的 active 条目的向量行；失效、停用、撤回来源或删除的条目都不保留。
			const entries = await store.list({ crossScope: true, statuses: ['active'] });
			for (const entry of entries) keys.add(memoryVectorKey(entry));
		}
		return keys;
	}

	private async pruneVectorsNow(): Promise<void> {
		await this.vectors.prune(() => this.activeVectorKeys());
		this.vectorPruned = true;
	}

	async pruneVectors(): Promise<void> {
		await this.scheduleVectorPrune();
	}

	private async ensureVectorFresh(): Promise<void> {
		if (this.vectorPruning) await this.vectorPruning;
		if (!this.vectorPruned) await this.scheduleVectorPrune();
	}

	recordRecallFeedback(conversationId: string, taskId: string, trace: readonly MemoryTrace[]): void {
		if (this.disposed || !this.runtimeActive()) return;
		const selected = trace.filter(item => item.selected).map(item => ({ id: item.id, version: item.version }));
		if (!selected.length || !conversationId || !taskId) return;
		let conversation = this.recallFeedbackByConversation.get(conversationId);
		if (!conversation) {
			while (this.recallFeedbackByConversation.size >= 32) {
				const oldest = this.recallFeedbackByConversation.keys().next().value;
				if (oldest === undefined) break;
				this.recallFeedbackByConversation.delete(oldest);
			}
			conversation = new Map();
			this.recallFeedbackByConversation.set(conversationId, conversation);
		} else {
			this.recallFeedbackByConversation.delete(conversationId);
			this.recallFeedbackByConversation.set(conversationId, conversation);
		}
		let entries = conversation.get(taskId);
		if (!entries) { entries = new Map(); conversation.set(taskId, entries); }
		let changed = false;
		for (const item of selected) {
			const key = item.id + ':' + item.version;
			if (entries.has(key)) continue;
			entries.set(key, item);
			changed = true;
		}
		while (entries.size > 50) {
			const first = entries.keys().next().value;
			if (first === undefined) break;
			entries.delete(first);
		}
		while (conversation.size > 20) {
			const first = conversation.keys().next().value;
			if (first === undefined) break;
			conversation.delete(first);
		}
		if (changed) for (const listener of [...this.feedbackListeners]) { try { listener(conversationId); } catch { /* 反馈通知失败不影响主流程。 */ } }
	}

	recallFeedback(conversationId: string): MemoryRecallFeedbackGroup[] {
		const conversation = this.recallFeedbackByConversation.get(conversationId);
		if (!conversation) return [];
		return [...conversation.entries()].map(([taskId, entries]) => ({ taskId, entries: [...entries.values()].map(item => ({ ...item })) }));
	}

	subscribeFeedback(listener: (conversationId?: string) => void): () => void {
		this.feedbackListeners.add(listener);
		return () => { this.feedbackListeners.delete(listener); };
	}

	storeFor(workspacePath: string): Promise<MemoryStore> {
		if (this.disposed || !this.runtimeActive()) return Promise.reject(new MemoryError('invalid', '旧记忆服务已停用。'));
		this.syncRoot();
		const memoryRoot = this.memoryRoot;
		const isRootCurrent = () => { try { return !this.disposed && this.runtimeActive() && this.memoryRoot === memoryRoot; } catch { return false; } };
		const sourceCheck = this.conversationStore ? (entry: MemoryEntry) => this.checkEntrySources(entry) : undefined;
		const key = memoryRoot + '\0' + (workspaceIdOf(workspacePath) || workspacePath);
		let store = this.stores.get(key);
		if (!store) {
			const opening = openMemoryStore({
				drive: this.drive,
				journal: this.journalFor(memoryRoot),
				memoryRoot,
				workspacePath,
				isRootCurrent,
				...(sourceCheck ? { sourceCheck } : {}),
				...(this.now && { now: this.now }),
			});
			const ready = opening.then(opened => {
				if (!isRootCurrent()) throw new MemoryError('invalid', '旧记忆服务或目录已切换。');
				const originalDelete = opened.delete.bind(opened);
				const originalPurge = opened.purge.bind(opened);
				opened.delete = async (...args) => {
					await originalDelete(...args);
					await this.pruneVectors();
					this.notifyMemoryRemoved(workspacePath, [args[0]]);
				};
				opened.purge = async (...args) => {
					await originalPurge(...args);
					await this.pruneVectors();
					this.notifyMemoryRemoved(workspacePath, [args[0]]);
				};
				this.subscriptions.add(opened.subscribe(change => {
					if (change.added.length || change.updated.length || change.moved.length || change.deleted.length) {
						void this.scheduleVectorPrune();
					}
				}));
				return opened;
			});
			this.stores.set(key, ready);
			store = ready;
		}
		return store;
	}

	async similarities(entries: readonly MemoryEntry[], query: string, signal: AbortSignal): Promise<Map<string, number>> {
		await this.ensureVectorFresh();
		return this.vectors.similarities(entries, query, signal);
	}

	private async checkEntrySources(entry: MemoryEntry): Promise<{ ok: boolean; temporary?: boolean; reason?: string }> {
		if (!entry.evidence.length) return { ok: true };
		const active = entry.evidence.filter(item => item.active);
		if (!active.length) return { ok: false, reason: 'source-withdrawn' };
		const memo = this.conversationStore;
		if (!memo) return { ok: true };
		const authorizer = this.sourceAuthorization();
		for (const item of active) {
			let snapshot: MemorySourceSnapshot;
			try { snapshot = await memo.load(item.source.conversationId); }
			catch (error) {
				if (error instanceof MissingConversationError || (error instanceof Error && error.name === 'MissingConversationError')) {
					return { ok: false, reason: 'source-missing' };
				}
				return { ok: false, temporary: true, reason: 'source-unavailable' };
			}
			const checked = await checkConversationSource(memo, item.source);
			if (!checked.valid) {
				return checked.reason === 'read-failed'
					? { ok: false, temporary: true, reason: 'source-unavailable' }
					: { ok: false, reason: checked.reason };
			}
			if (authorizer) {
				let decision: MemorySourceDecision | undefined;
				try { decision = await authorizer(item.source, snapshot); } catch { decision = undefined; }
				if (!decision || typeof decision.allowed !== 'boolean') return { ok: false, temporary: true, reason: 'authorization-unavailable' };
				if (!decision.allowed) return { ok: false, reason: decision.reason ?? 'source-excluded' };
			}
		}
		return { ok: true };
	}

	createRun(input: { workspacePath: string; conversationId: string; taskId: string }): MemoryRun {
		this.syncRoot();
		this.enabled();
		return new RuntimeMemoryRun(this, input.workspacePath, input.conversationId, input.taskId);
	}

	private async entrySourcesUsable(
		entry: MemoryEntry,
		memo: ConversationSourceReader | undefined,
		authorizer: MemorySourceAuthorizer | undefined,
	): Promise<boolean> {
		if (!entry.evidence.length) return true;
		const active = entry.evidence.filter(item => item.active);
		if (!active.length) return false;
		if (!memo) return true;
		for (const item of active) {
			let snapshot: MemorySourceSnapshot | undefined;
			try {
				snapshot = await memo.load(item.source.conversationId);
			} catch { return false; }
			const checked = await checkConversationSource(memo, item.source);
			if (!checked.valid) return false;
			if (!authorizer) continue;
			let decision: MemorySourceDecision | undefined;
			try {
				decision = await authorizer(item.source, snapshot);
			} catch { return false; }
			if (!decision?.allowed) return false;
		}
		return true;
	}

	async readExplicit(request: ExplicitMemoryReadRequest): Promise<ExplicitMemoryReadResult> {
		if (!this.enabled()) throw new Error('长期记忆未启用。');
		this.syncRoot();
		const rootAtStart = this.memoryRoot;
		const assertSameRoot = () => { if (!this.enabled() || this.memoryRoot !== rootAtStart) throw new Error('记忆根目录已切换，读取已失效。'); };
		if (!request || !Array.isArray(request.workspacePaths) || !request.workspacePaths.length) {
			throw new Error('必须显式选择工作区范围。');
		}
		const paths: string[] = [];
		for (const raw of request.workspacePaths) {
			if (typeof raw !== 'string' || !raw.trim()) throw new Error('工作区范围无效。');
			const path = normalizeWorkspacePath(raw);
			if (!paths.includes(path)) paths.push(path);
		}
		for (const path of paths) {
			let allowed = false;
			try {
				allowed = await request.authorize(path) === true;
			} catch {
				allowed = false;
			}
			if (!allowed) throw new Error('未授权访问所选工作区的记忆。');
		}
		const collected = new Map<string, MemoryEntry>();
		for (const path of paths) {
			assertSameRoot();
			const store = await this.storeFor(path);
			const rows = await store.list({
				statuses: ['active'],
				...(request.categories?.length ? { categories: [...request.categories] } : {}),
			});
			assertSameRoot();
			for (const row of rows) collected.set(row.id, row);
		}
		// 显式读取也核对最新来源与排除状态，过滤过期、删除或已排除的正文。
		const sourceStore = this.conversationStore;
		const memo = sourceStore ? memoizedSourceStore(sourceStore) : undefined;
		const authorizer = this.sourceAuthorization();
		const usable: MemoryEntry[] = [];
		for (const entry of collected.values()) {
			assertSameRoot();
			if (await this.entrySourcesUsable(entry, memo, authorizer)) usable.push(entry);
		}
		assertSameRoot();
		const limit = request.limit !== undefined && Number.isSafeInteger(request.limit) && request.limit > 0
			? Math.min(request.limit, 100) : 50;
		let entries = usable;
		const query = request.query?.trim() ?? '';
		if (query) {
			const signal = request.signal ?? new AbortController().signal;
			const semantic = await this.similarities(entries, query, signal);
			entries = rankMemoryEntries(query, entries, {
				semantic, absolute: SEARCH_ABSOLUTE, relative: SEARCH_RELATIVE, limit,
			}).map(item => item.entry);
		} else {
			entries = entries.sort((a, b) => b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : 1)).slice(0, limit);
		}
		assertSameRoot();
		return { entries, refs: entries.map(memoryRef), workspacePaths: paths };
	}

	whenStopped(): Promise<void> {
		return this.stopped ?? Promise.resolve();
	}

	dispose() {
		if (this.disposed) return;
		this.disposed = true;
		this.vectorDirty = false;
		for (const unsubscribe of this.subscriptions) unsubscribe();
		this.subscriptions.clear();
		const journals = new Set(this.journalByRoot.values());
		if (this.journalOption && typeof this.journalOption !== 'function') journals.add(this.journalOption);
		this.stopped = Promise.all([
			this.vectors.dispose(), this.vectorPruning, ...Array.from(journals, pendingMemoryJournalWrites),
		]).then(() => undefined);
		this.clearTemporary();
		this.recallFeedbackByConversation.clear();
		this.feedbackListeners.clear();
		this.stores.clear();
		this.globalStores.clear();
		this.journalByRoot.clear();
	}
}

export function memoryWorkspacePath(ctx: {
	task: { request: { workspace?: { path: string } } };
	cwd: string;
	vaultRoot?: string;
}): string {
	return ctx.task.request.workspace?.path ?? ctx.vaultRoot ?? ctx.cwd;
}

export function createLongTermMemoryService(options: LongTermMemoryServiceOptions): LongTermMemoryService {
	return new LongTermMemoryServiceImpl(options);
}
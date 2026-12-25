import { createHash, randomUUID } from 'node:crypto';
import { MissingConversationError } from '../../types';
import { MemoryError, MemoryConflictError, type MemoryEntry, type MemoryScope, type MemorySourceRef, type MemoryStatus, type MemoryWithdrawResult } from './types';
import { normalizeWorkspacePath, validateMemoryRoot as normalizeMemoryRoot, workspaceScope } from './paths';
import { checkConversationSource, evidenceKey, sanitizeSourceRef, type ConversationSourceStore } from './sources';
import type { MemorySourceAuthorizer } from './sourceAccess';
import type { MemoryStore } from './store';
import { collectRetrospectiveEvidence, conclusionSupportForRun, retrospectiveRunEligibility, type RetrospectiveRun } from './retrospectiveInput';
import {
	CHANGE_ENTRY_IDS_LIMIT,
	CONSOLIDATION_CHANGE_LIMIT,
	MERGE_RECORD_MAX_ENTRIES,
	INDUCTION_MIN_INDEPENDENT_SOURCES,
	SKILL_SUGGESTION_MIN_INDEPENDENT_SOURCES,
	SUGGESTION_TTL_MS,
	createFileConsolidationStateStore,
	emptyConsolidationState,
	pruneConsolidationState,
	validateConsolidationState,
	type MemoryChangeEvent,
	type MemoryChangeType,
	type MemoryConsolidationState,
	type MemoryConsolidationStateStore,
	type MemoryDraft,
	type MemoryEntryRef,
	type MemoryMergeRecord,
	type MemorySuggestion,
	type MemorySuggestionKind,
	type MemorySuggestionStatus,
	type SkillSuggestionTarget,
} from './consolidationState';
import {
	combineEvidence,
	entryRef,
	memoryContentHash,
	memoryDraftFromEntry,
	memoryDraftHash,
	mergeInductionDraft,
	planConflicts,
	planDistillations,
	planExactMerges,
	planInductions,
	planSkillSuggestions,
	skillDiff,
	skillDraftForCreate,
	skillDraftForUpdate,
	skillDraftHash,
	suggestSkillName,
	validateDistillDraft,
	validateInductionDraft,
	validateSkillDraft,
	validateSkillName,
	sameMemoryScope,
	memoryScopeKey,
	type ConsolidationEntryView,
	type ConflictPlan,
	type DistillPlan,
	type InductionPlan,
	type SkillPlan,
} from './consolidationRules';
import { MemorySkillPortConflictError, type MemorySkillPort, type MemorySkillReviewResult, type MemorySkillTargetSummary } from './skillPort';

export interface MemoryConsolidationServiceOptions {
	vaultRoot: string;
	memory: { storeFor(workspacePath: string): Promise<MemoryStore> };
	/** 只通过已提交会话存储核对来源、授权与真实成功验证事实。 */
	conversationStore?: Pick<ConversationSourceStore, 'load'>;
	authorizeSource?: MemorySourceAuthorizer;
	skills?: MemorySkillPort;
	state?: MemoryConsolidationStateStore;
	now?: () => number;
	/** 长期记忆与整理总开关；关闭时保留待恢复状态，不做永久失效。 */
	enabled?: () => boolean;
	/** 技能建议独立开关。 */
	skillsEnabled?: () => boolean;
	/** 当前记忆根目录 getter；用于在目录切换时弃用旧目录的进行中操作。 */
	memoryRoot?: () => string;
	suggestionTtlMs?: number;
}

export interface ConsolidationRunResult {
	workspacePath: string;
	merged: MemoryMergeRecord[];
	suggestions: MemorySuggestion[];
	invalidated: MemorySuggestion[];
	revision: number;
	skipped?: string;
}

export interface SuggestionListOptions {
	workspacePath?: string;
	statuses?: readonly MemorySuggestionStatus[];
	kinds?: readonly MemorySuggestionKind[];
}

export interface SuggestionListResult {
	revision: number;
	suggestions: MemorySuggestion[];
	merges: MemoryMergeRecord[];
}

export interface ConsolidationCleanupResult {
	workspacePath: string;
	removed: string[];
	revision: number;
}

export type SuggestionConfirmFailureReason =
	| 'not-found' | 'not-confirmable' | 'expired' | 'revision-conflict' | 'draft-conflict' | 'basis-changed'
	| 'invalidated' | 'scope-conflict' | 'target-conflict' | 'skill-version-conflict' | 'skill-conflict'
	| 'skill-unavailable' | 'invalid-draft' | 'invalid-target' | 'conflict' | 'save-cancelled' | 'skill-save-failed' | 'disabled';

export interface SuggestionConfirmRequest {
	workspacePath?: string;
	expectedRevision: number;
	expectedDraftHash?: string;
	memoryDraft?: MemoryDraft;
	skillContent?: string;
	expectedSkillVersion?: string;
	expectedTarget?: { mode: 'create' | 'update'; name: string; destination: string };
	signal?: AbortSignal;
}

export type SuggestionConfirmResult =
	| { ok: true; suggestion: MemorySuggestion; appliedEntryId?: string; skill?: MemorySkillReviewResult }
	| {
		ok: false;
		reason: SuggestionConfirmFailureReason;
		message: string;
		currentRevision?: number;
		currentDraftHash?: string;
		currentSkillVersion?: string;
	};

export type SuggestionActionResult =
	| { ok: true; suggestion: MemorySuggestion }
	| { ok: false; reason: SuggestionConfirmFailureReason; message: string; currentRevision?: number };

export interface UndoMergeResult {
	ok: boolean;
	reason?: 'not-found' | 'already-undone' | 'conflict' | 'disabled';
	message?: string;
	merge?: MemoryMergeRecord;
}

export interface ConsolidationChangesOptions {
	sinceRevision?: number;
	limit?: number;
	workspacePath?: string;
}

export interface ConsolidationChangesResult {
	revision: number;
	changes: MemoryChangeEvent[];
}

export interface ConsolidationStatus {
	revision: number;
	pending: number;
	confirmed: number;
	ignored: number;
	invalidated: number;
	expired: number;
	merges: number;
}

export interface MemoryConsolidationService {
	run(input?: { workspacePath?: string }): Promise<ConsolidationRunResult>;
	reconcile(input?: { workspacePath?: string }): Promise<{ workspacePath: string; results: MemoryWithdrawResult[]; invalidated: MemorySuggestion[]; revision: number }>;
	listSuggestions(options?: SuggestionListOptions): Promise<SuggestionListResult>;
	getSuggestion(id: string, options?: { workspacePath?: string }): Promise<MemorySuggestion | undefined>;
	cleanup(options?: { workspacePath?: string; entryIds?: readonly string[] }): Promise<ConsolidationCleanupResult>;
	listMerges(options?: { workspacePath?: string }): Promise<MemoryMergeRecord[]>;
	editDraft(id: string, request: { memoryDraft?: MemoryDraft; skillContent?: string }, expectedRevision: number, workspacePath?: string): Promise<SuggestionActionResult>;
	setSkillTarget(id: string, request: { mode: 'create' | 'update'; name?: string; destination?: string }, expectedRevision: number, workspacePath?: string): Promise<SuggestionActionResult>;
	ignoreSuggestion(id: string, expectedRevision: number, workspacePath?: string): Promise<SuggestionActionResult>;
	confirmSuggestion(id: string, request: SuggestionConfirmRequest): Promise<SuggestionConfirmResult>;
	undoMerge(id: string, options?: { workspacePath?: string }): Promise<UndoMergeResult>;
	changes(options?: ConsolidationChangesOptions): Promise<ConsolidationChangesResult>;
	status(options?: { workspacePath?: string }): Promise<ConsolidationStatus>;
	skillTargets(): Promise<MemorySkillTargetSummary[]>;
	dispose(): void;
	whenStopped?(): Promise<void>;
}

function sha256(value: string): string {
	return createHash('sha256').update(value, 'utf8').digest('hex');
}

function clone<T>(value: T): T {
	return structuredClone(value);
}

function evidenceFingerprint(sources: readonly MemorySourceRef[]): string {
	return JSON.stringify(sources.map(source => {
		const valid = sanitizeSourceRef(source);
		return [evidenceKey(valid), valid.sourceVersion];
	}).sort((a, b) => a.join('\0') < b.join('\0') ? -1 : a.join('\0') > b.join('\0') ? 1 : 0));
}

function evidenceKeySet(sources: readonly MemorySourceRef[]): Set<string> {
	return new Set(sources.map(source => {
		const valid = sanitizeSourceRef(source);
		return JSON.stringify([evidenceKey(valid), valid.sourceVersion]);
	}));
}

function basisHashOf(
	kind: MemorySuggestionKind,
	scope: MemoryScope,
	originEntries: readonly MemoryEntryRef[],
	evidence: readonly MemorySourceRef[],
	lineages: readonly string[],
): string {
	const origins = originEntries.map(ref => [ref.id, ref.contentHash]).sort((a, b) => String(a[0]) < String(b[0]) ? -1 : String(a[0]) > String(b[0]) ? 1 : 0);
	const sources = evidence.map(source => {
		const valid = sanitizeSourceRef(source);
		return [evidenceKey(valid), valid.sourceVersion];
	}).sort((a, b) => a.join('\0') < b.join('\0') ? -1 : a.join('\0') > b.join('\0') ? 1 : 0);
	return sha256(JSON.stringify([kind, memoryScopeKey(scope), origins, sources, [...new Set(lineages)].sort()]));
}

function shortKey(prefix: string, scope: MemoryScope, value: string): string {
	return `${prefix}|${memoryScopeKey(scope)}|${sha256(value).slice(0, 32)}`;
}

function isMissingConversationError(error: unknown): boolean {
	return error instanceof MissingConversationError || (error instanceof Error && error.name === 'MissingConversationError');
}

function metadataOnly(suggestion: MemorySuggestion, overrides: Partial<MemorySuggestion> = {}): MemorySuggestion {
	const base: MemorySuggestion = {
		id: suggestion.id,
		key: suggestion.key,
		revision: suggestion.revision,
		kind: suggestion.kind,
		status: suggestion.status,
		scope: { ...suggestion.scope },
		title: '',
		originEntries: suggestion.originEntries.map(ref => ({ id: ref.id, version: ref.version, contentHash: ref.contentHash })),
		evidence: [],
		independentSources: suggestion.independentSources,
		basisHash: suggestion.basisHash,
		createdAt: suggestion.createdAt,
		updatedAt: suggestion.updatedAt,
		expiresAt: suggestion.expiresAt,
		...(suggestion.reason ? { reason: suggestion.reason } : {}),
		...(suggestion.confirmedAt !== undefined ? { confirmedAt: suggestion.confirmedAt } : {}),
		...(suggestion.ignoredAt !== undefined ? { ignoredAt: suggestion.ignoredAt } : {}),
		...(suggestion.invalidatedAt !== undefined ? { invalidatedAt: suggestion.invalidatedAt } : {}),
		...(suggestion.invalidatedReason ? { invalidatedReason: suggestion.invalidatedReason } : {}),
	};
	return { ...base, ...overrides };
}

function clearDraftPayload(suggestion: MemorySuggestion): void {
	delete suggestion.memoryDraft;
	delete suggestion.diff;
	delete suggestion.draftHash;
	delete suggestion.skillDraft;
	delete suggestion.skillDiff;
	delete suggestion.skillTarget;
}

interface VerifiedSource {
	source: MemorySourceRef;
	/** 真实已提交任务 ID 谱系；同一任务的整会话与任务/消息来源会归一到相同集合。 */
	lineages: string[];
	/** 同时通过第三阶段结论相关性验证的任务谱系。 */
	qualifiedLineages: string[];
}

type SourceFailureKind = 'temporary' | 'ineligible' | 'permanent';

type SourceCheck =
	| { ok: true; verified: VerifiedSource }
	| { ok: false; kind: SourceFailureKind; reason: string; missing?: boolean };

interface EntryCheck {
	usable: VerifiedSource[];
	permanentInvalid: { source: MemorySourceRef; reason: string }[];
	ineligibleInvalid: { source: MemorySourceRef; reason: string }[];
	temporaryInvalid: { source: MemorySourceRef; reason: string }[];
}

interface LiveBasis {
	views: ConsolidationEntryView[];
	entries: MemoryEntry[];
	originEntries: MemoryEntryRef[];
	evidence: MemorySourceRef[];
	lineages: string[];
	independentSources: number;
	basisHash: string;
	temporaryUnavailable: boolean;
	permanentSourcesDropped: boolean;
}

type LiveBasisResult =
	| { ok: true; live: LiveBasis }
	| { ok: false; reason: string; permanent: boolean; missing?: boolean; temporary?: boolean };

type RefreshResult =
	| { outcome: 'unchanged' }
	| { outcome: 'updated'; changed: boolean }
	| { outcome: 'hidden'; updated?: boolean }
	| { outcome: 'removed'; removed: MemorySuggestion };

type Snapshot = Awaited<ReturnType<ConversationSourceStore['load']>>;
type SnapshotRuns = { forkRoot?: string; id?: string; runs?: readonly RetrospectiveRun[] };

class MemoryConsolidationServiceImpl implements MemoryConsolidationService {
	private state?: MemoryConsolidationState;
	private stateRoot?: string;
	private queue: Promise<void> = Promise.resolve();
	private saving: Promise<void> = Promise.resolve();
	private readonly now: () => number;
	private readonly ttl: number;
	private readonly stateStore: MemoryConsolidationStateStore;
	private disposed = false;

	constructor(private readonly options: MemoryConsolidationServiceOptions) {
		this.now = options.now ?? Date.now;
		this.ttl = Math.max(1, options.suggestionTtlMs ?? SUGGESTION_TTL_MS);
		this.stateStore = options.state ?? createFileConsolidationStateStore(options.vaultRoot);
	}

	private enabled(): boolean {
		try { return this.options.enabled ? this.options.enabled() === true : true; } catch { return false; }
	}

	private skillsEnabled(): boolean {
		try {
			if (this.options.enabled && this.options.enabled() !== true) return false;
			return this.options.skillsEnabled ? this.options.skillsEnabled() === true : true;
		} catch { return false; }
	}

	whenStopped(): Promise<void> { return this.saving; }

	private saveState(snapshot: MemoryConsolidationState, root: string): Promise<void> {
		if (this.disposed) return Promise.resolve();
		const write = this.stateStore.save(snapshot, root);
		this.saving = write.catch(() => undefined);
		return write;
	}

	dispose(): void {
		this.disposed = true;
	}

	private exclusive<T>(work: () => Promise<T>): Promise<T> {
		const next = this.queue.catch(() => undefined).then(() => work());
		this.queue = next.then(() => undefined, () => undefined);
		return next;
	}

	private async useRoot(memoryRoot: string): Promise<void> {
		const root = normalizeMemoryRoot(memoryRoot);
		if (this.stateRoot === root && this.state) return;
		if (this.state && this.stateRoot) {
			const previous = structuredClone(pruneConsolidationState(this.state));
			await this.saveState(previous, this.stateRoot).catch(() => undefined);
		}
		this.stateRoot = root;
		let loaded: MemoryConsolidationState | undefined;
		try { loaded = await this.stateStore.load(root); } catch { loaded = undefined; }
		this.state = loaded ? validateConsolidationState(loaded) : emptyConsolidationState();
	}

	private rootChanged(): boolean {
		if (!this.stateRoot || !this.options.memoryRoot) return false;
		try { return normalizeMemoryRoot(this.options.memoryRoot()) !== this.stateRoot; } catch { return true; }
	}

	private async persist(): Promise<void> {
		if (this.disposed || !this.state || !this.stateRoot) return;
		if (this.rootChanged()) throw new MemoryError('conflict', '记忆根目录已切换，当前整理操作已失效。');
		const snapshot = structuredClone(pruneConsolidationState(this.state));
		await this.saveState(snapshot, this.stateRoot);
	}

	private workspacePathOf(input?: string): string {
		return normalizeWorkspacePath(input ?? this.options.vaultRoot);
	}

	private scopeAllowed(store: MemoryStore, scope: MemoryScope): boolean {
		if (scope.kind === 'global') return true;
		return store.workspaceScope?.kind === 'workspace' && store.workspaceScope.workspaceId === scope.workspaceId;
	}

	private visibleScopes(store: MemoryStore, workspacePath: string): Set<string> {
		const scope = store.workspaceScope ?? workspaceScope(workspacePath);
		return new Set(['global', scope.kind === 'workspace' ? `workspace:${scope.workspaceId}` : 'global']);
	}

	private recordChange(type: MemoryChangeType, scope: MemoryScope, extra: {
		suggestionId?: string; mergeId?: string; entryIds?: string[]; status?: MemorySuggestionStatus | MemoryMergeRecord['status']; reason?: string;
	} = {}, at = this.now()): void {
		if (!this.state) return;
		if (extra.entryIds && extra.entryIds.length > CHANGE_ENTRY_IDS_LIMIT) {
			for (let index = 0; index < extra.entryIds.length; index += CHANGE_ENTRY_IDS_LIMIT) {
				this.recordChange(type, scope, { ...extra, entryIds: extra.entryIds.slice(index, index + CHANGE_ENTRY_IDS_LIMIT) }, at);
			}
			return;
		}
		this.state.revision += 1;
		const event: MemoryChangeEvent = {
			id: 'chg-' + randomUUID(),
			revision: this.state.revision,
			at,
			type,
			scope: { ...scope },
			...(extra.suggestionId ? { suggestionId: extra.suggestionId } : {}),
			...(extra.mergeId ? { mergeId: extra.mergeId } : {}),
			...(extra.entryIds?.length ? { entryIds: [...extra.entryIds] } : {}),
			...(extra.status ? { status: extra.status } : {}),
			...(extra.reason ? { reason: extra.reason.slice(0, 240) } : {}),
		};
		this.state.changes.push(event);
		if (this.state.changes.length > CONSOLIDATION_CHANGE_LIMIT) {
			this.state.changes.splice(0, this.state.changes.length - CONSOLIDATION_CHANGE_LIMIT);
		}
	}

	private async loadSnapshot(reader: Pick<ConversationSourceStore, 'load'>, conversationId: string, cache: Map<string, Promise<Snapshot | Error>>): Promise<Snapshot | Error> {
		let pending = cache.get(conversationId);
		if (!pending) {
			pending = Promise.resolve().then(() => reader.load(conversationId)).catch((error: unknown) => error instanceof Error ? error : new Error(String(error)));
			cache.set(conversationId, pending);
		}
		return pending;
	}

	private async classifyRunForExperience(run: RetrospectiveRun, entry: MemoryEntry): Promise<
		| { ok: true; taskId: string; qualified: boolean }
		| { ok: false; kind: 'temporary' | 'ineligible'; reason: string }
	> {
		const status = run.state?.status;
		if (status !== 'done' && status !== 'file-changes-done') {
			if (status === undefined || status === 'pending' || status === 'running' || status === 'idle' || status === 'awaiting-approval' || status === 'interrupted') {
				return { ok: false, kind: 'temporary', reason: 'task-not-finished' };
			}
			return { ok: false, kind: 'ineligible', reason: 'task-failed' };
		}
		let eligibility: ReturnType<typeof retrospectiveRunEligibility>;
		try { eligibility = retrospectiveRunEligibility(run, { selection: 'history' }); } catch { eligibility = { eligible: false, reason: 'task-ineligible' }; }
		if (!eligibility.eligible) return { ok: false, kind: 'ineligible', reason: eligibility.reason ?? 'task-ineligible' };
		let evidence: ReturnType<typeof collectRetrospectiveEvidence>;
		try { evidence = collectRetrospectiveEvidence(run); } catch { return { ok: false, kind: 'ineligible', reason: 'verification-missing' }; }
		const verifiedFacts = evidence.facts.filter(fact => fact.kind === 'command' || fact.kind === 'reread' || fact.kind === 'acceptance');
		if (!evidence.qualifies || !verifiedFacts.length || evidence.toolActivity.successCount <= 0) {
			return { ok: false, kind: 'ineligible', reason: 'verification-failed' };
		}
		const taskId = run.state?.taskId;
		if (!taskId) return { ok: false, kind: 'ineligible', reason: 'missing-identity' };
		const support = conclusionSupportForRun(run, {
			title: entry.title, summary: entry.summary, conditions: entry.conditions,
			success: entry.experience.success, steps: entry.experience.steps,
			failures: entry.failures, result: entry.result, verification: entry.verification,
		});
		return { ok: true, taskId, qualified: support === 'strong' };
	}

	/**
	 * 反查真实已提交任务：区分“经验不满足成功资格”“来源暂不可用/任务未结束”“来源永久删除或真实变更”。
	 * 来源谱系按真实任务 ID 集合计算，整会话来源与任务来源共享同一任务身份。
	 */
	private async verifySource(source: MemorySourceRef, entry: MemoryEntry, cache: Map<string, Promise<Snapshot | Error>>): Promise<SourceCheck> {
		const reader = this.options.conversationStore;
		if (!reader) return { ok: false, kind: 'temporary', reason: 'conversation-store-unavailable' };
		const valid = sanitizeSourceRef(source);
		const loaded = await this.loadSnapshot(reader, valid.conversationId, cache);
		if (loaded instanceof Error) {
			if (isMissingConversationError(loaded)) return { ok: false, kind: 'permanent', reason: 'source-missing', missing: true };
			return { ok: false, kind: 'temporary', reason: 'read-failed' };
		}
		const snapshot = loaded;
		const cast = snapshot as unknown as SnapshotRuns;
		const runs: readonly RetrospectiveRun[] = Array.isArray(cast.runs) ? cast.runs : [];
		const wrapped = {
			load: async (id: string) => {
				if (id !== valid.conversationId) throw new MissingConversationError('对话不存在。');
				return snapshot;
			},
		};
		const checked = await checkConversationSource(wrapped, valid);
		if (!checked.valid) {
			if (checked.reason === 'read-failed') return { ok: false, kind: 'temporary', reason: 'read-failed' };
			if (checked.reason === 'source-changed') {
				const taskRun = valid.taskId ? runs.find((item: RetrospectiveRun) => item.state?.taskId === valid.taskId) : undefined;
				const isFinal = (run: RetrospectiveRun | undefined) => !run || ['done', 'file-changes-done', 'failed', 'cancelled', 'partial', 'limit'].includes(String(run.state?.status));
				if (valid.kind === 'task' && taskRun && !isFinal(taskRun)) return { ok: false, kind: 'temporary', reason: 'task-not-finished' };
				if (valid.kind === 'conversation' && runs.some((run: RetrospectiveRun) => !isFinal(run))) return { ok: false, kind: 'temporary', reason: 'task-not-finished' };
			}
			return { ok: false, kind: 'permanent', reason: checked.reason, ...(checked.reason === 'source-missing' ? { missing: true } : {}) };
		}
		const authorizer = this.options.authorizeSource;
		if (authorizer) {
			let decision: Awaited<ReturnType<MemorySourceAuthorizer>> | undefined;
			try { decision = await authorizer(valid, snapshot); } catch { return { ok: false, kind: 'temporary', reason: 'authorization-unavailable' }; }
			if (!decision || typeof decision.allowed !== 'boolean') return { ok: false, kind: 'temporary', reason: 'authorization-unavailable' };
			if (!decision.allowed) {
				return decision.permanent
					? { ok: false, kind: 'permanent', reason: decision.reason ?? 'source-deleted' }
					: { ok: false, kind: 'temporary', reason: decision.reason ?? 'source-excluded' };
			}
		}
		if (entry.category !== 'experience') {
			// 偏好/决定来自用户明确指令，任务未结束或后续失败都不应让来源失效；只认真实的来源删除/变更。
			if (valid.kind === 'task' || valid.kind === 'message') {
				if (!valid.taskId) return { ok: false, kind: 'permanent', reason: 'task-missing' };
				const run = runs.find((item: RetrospectiveRun) => item.state?.taskId === valid.taskId);
				if (!run) return { ok: false, kind: 'permanent', reason: 'task-missing' };
				const lineage = 'task:' + run.state.taskId;
				return { ok: true, verified: { source: valid, lineages: [lineage], qualifiedLineages: [lineage] } };
			}
			const lineage = 'conversation:' + String(cast.forkRoot ?? cast.id ?? valid.conversationId);
			return { ok: true, verified: { source: valid, lineages: [lineage], qualifiedLineages: [lineage] } };
		}
		if (valid.kind === 'task' || valid.kind === 'message') {
			if (!valid.taskId) return { ok: false, kind: 'permanent', reason: 'task-missing' };
			const run = runs.find((item: RetrospectiveRun) => item.state?.taskId === valid.taskId);
			if (!run) return { ok: false, kind: 'permanent', reason: 'task-missing' };
			const classified = await this.classifyRunForExperience(run, entry);
			if (!classified.ok) return { ok: false, kind: classified.kind, reason: classified.reason };
			const lineage = 'task:' + classified.taskId;
			return {
				ok: true,
				verified: { source: valid, lineages: [lineage], qualifiedLineages: classified.qualified ? [lineage] : [] },
			};
		}
		// 整会话来源按内部真实验证成功的任务 ID 集合计数；无法确定任何真实验证任务时不得充作独立成功。
		const verifiedTasks: { taskId: string; qualified: boolean }[] = [];
		let hasTemporary = false;
		for (const run of runs) {
			const classified = await this.classifyRunForExperience(run, entry);
			if (classified.ok) verifiedTasks.push({ taskId: classified.taskId, qualified: classified.qualified });
			else if (classified.kind === 'temporary') hasTemporary = true;
		}
		if (!verifiedTasks.length) {
			if (hasTemporary) return { ok: false, kind: 'temporary', reason: 'task-not-finished' };
			return { ok: false, kind: 'ineligible', reason: 'conversation-no-verified-task' };
		}
		const lineages = [...new Set(verifiedTasks.map(item => 'task:' + item.taskId))];
		const qualifiedLineages = [...new Set(verifiedTasks.filter(item => item.qualified).map(item => 'task:' + item.taskId))];
		return { ok: true, verified: { source: valid, lineages, qualifiedLineages } };
	}

	private async verifyEntrySources(entry: MemoryEntry, cache: Map<string, Promise<Snapshot | Error>>): Promise<EntryCheck> {
		const usable: VerifiedSource[] = [];
		const permanentInvalid: { source: MemorySourceRef; reason: string }[] = [];
		const ineligibleInvalid: { source: MemorySourceRef; reason: string }[] = [];
		const temporaryInvalid: { source: MemorySourceRef; reason: string }[] = [];
		for (const item of entry.evidence.filter(evidence => evidence.active)) {
			const source = sanitizeSourceRef(item.source);
			const check = await this.verifySource(source, entry, cache);
			if (check.ok) usable.push(check.verified);
			else if (check.kind === 'permanent') permanentInvalid.push({ source, reason: check.reason });
			else if (check.kind === 'ineligible') ineligibleInvalid.push({ source, reason: check.reason });
			else temporaryInvalid.push({ source, reason: check.reason });
		}
		return { usable, permanentInvalid, ineligibleInvalid, temporaryInvalid };
	}

	private async collectViews(
		store: MemoryStore,
		statuses: readonly MemoryStatus[] | undefined,
		withdrawInvalid: boolean,
		cache = new Map<string, Promise<Snapshot | Error>>(),
	): Promise<{ views: ConsolidationEntryView[]; temporary: boolean }> {
		let entries = await store.list(statuses ? { statuses: [...statuses] } : {});
		let checks = new Map<string, EntryCheck>();
		const evaluate = async () => {
			checks = new Map();
			for (const entry of entries) checks.set(entry.id, await this.verifyEntrySources(entry, cache));
		};
		await evaluate();
		if (withdrawInvalid) {
			// 只有永久删除/真实变更才允许全局撤回来源；资格不足或临时不可用都不做全局撤回。
			const invalidSources = new Map<string, { source: MemorySourceRef; reason: string }>();
			for (const check of checks.values()) {
				for (const item of check.permanentInvalid) {
					const key = evidenceKey(item.source);
					if (!invalidSources.has(key)) invalidSources.set(key, item);
				}
			}
			let reloaded = false;
			if (invalidSources.size) {
				for (const item of invalidSources.values()) {
					await store.withdrawSource(item.source, item.reason).catch(() => undefined);
				}
				reloaded = true;
			}
			if (!reloaded) {
				// 不满足经验成功资格时只让该条经验失效，不撤回共享来源，避免连带偏好/决定。
				for (const entry of entries) {
					const check = checks.get(entry.id);
					if (!check || entry.status !== 'active') continue;
					if (check.usable.length === 0 && check.temporaryInvalid.length === 0 && check.ineligibleInvalid.length > 0) {
						await store.invalidate(entry.id, check.ineligibleInvalid[0]!.reason).catch(() => undefined);
					}
				}
			} else {
				entries = await store.list(statuses ? { statuses: [...statuses] } : {});
				await evaluate();
				for (const entry of entries) {
					const check = checks.get(entry.id);
					if (!check || entry.status !== 'active') continue;
					if (check.usable.length === 0 && check.temporaryInvalid.length === 0 && check.ineligibleInvalid.length > 0) {
						await store.invalidate(entry.id, check.ineligibleInvalid[0]!.reason).catch(() => undefined);
					}
				}
			}
		}
		let temporary = false;
		const views: ConsolidationEntryView[] = [];
		for (const entry of entries) {
			const check = checks.get(entry.id);
			if (!check) continue;
			if (check.temporaryInvalid.length) temporary = true;
			if (!check.usable.length) continue;
			const lineages = [...new Set(check.usable.flatMap(item => item.lineages))];
			const qualifiedLineages = [...new Set(check.usable.flatMap(item => item.qualifiedLineages))];
			views.push({
				entry,
				evidence: check.usable.map(item => sanitizeSourceRef(item.source)),
				lineages,
				qualifiedLineages,
				independentSources: lineages.length,
			});
		}
		return { views, temporary };
	}

	private async loadLiveBasis(suggestion: MemorySuggestion, store: MemoryStore): Promise<LiveBasisResult> {
		const cache = new Map<string, Promise<Snapshot | Error>>();
		const views: ConsolidationEntryView[] = [];
		const entries: MemoryEntry[] = [];
		let temporaryUnavailable = false;
		let permanentSourcesDropped = false;
		for (const ref of suggestion.originEntries) {
			const entry = await store.get(ref.id, { scope: suggestion.scope });
			if (!entry) return { ok: false, reason: 'origin-missing', permanent: true, missing: true };
			if (!sameMemoryScope(entry.scope, suggestion.scope)) return { ok: false, reason: 'scope-mismatch', permanent: true };
			let allowed = entry.status === 'active';
			if (suggestion.kind === 'conflict') {
				allowed = ['active', 'pending', 'pending-validation', 'conflict'].includes(entry.status);
			} else if (suggestion.kind === 'induction' && suggestion.appliedEntryId && entry.status === 'superseded' && entry.supersededBy === suggestion.appliedEntryId) {
				allowed = true;
			}
			if (!allowed) {
				if (entry.status === 'disabled') return { ok: false, reason: 'origin-disabled', permanent: false, temporary: true };
				return { ok: false, reason: 'origin-inactive', permanent: true };
			}
			if (memoryContentHash(entry) !== ref.contentHash) return { ok: false, reason: 'content-changed', permanent: true };
			const check = await this.verifyEntrySources(entry, cache);
			if (check.temporaryInvalid.length) temporaryUnavailable = true;
			if (check.permanentInvalid.length) permanentSourcesDropped = true;
			if (!check.usable.length) {
				if (check.temporaryInvalid.length > 0) return { ok: false, reason: check.temporaryInvalid[0]!.reason, permanent: false, temporary: true };
				if (check.permanentInvalid.length > 0) return { ok: false, reason: check.permanentInvalid[0]!.reason, permanent: true };
				if (check.ineligibleInvalid.length > 0) return { ok: false, reason: check.ineligibleInvalid[0]!.reason, permanent: true };
				return { ok: false, reason: 'source-unavailable', permanent: true };
			}
			const lineages = [...new Set(check.usable.flatMap(item => item.lineages))];
			const qualifiedLineages = [...new Set(check.usable.flatMap(item => item.qualifiedLineages))];
			entries.push(entry);
			views.push({
				entry,
				evidence: check.usable.map(item => sanitizeSourceRef(item.source)),
				lineages,
				qualifiedLineages,
				independentSources: lineages.length,
			});
		}
		const combined = combineEvidence(views, suggestion.kind === 'skill');
		const originEntries = entries.map(entryRef);
		const basisHash = basisHashOf(suggestion.kind, suggestion.scope, originEntries, combined.evidence, combined.lineages);
		return {
			ok: true,
			live: {
				views,
				entries,
				originEntries,
				evidence: combined.evidence,
				lineages: combined.lineages,
				independentSources: combined.independentSources,
				basisHash,
				temporaryUnavailable,
				permanentSourcesDropped,
			},
		};
	}

	private qualificationFailure(kind: MemorySuggestionKind, live: LiveBasis): string | undefined {
		if (kind === 'conflict') {
			if (live.views.length < 2) return 'conflict-members-lost';
			return live.independentSources >= 1 ? undefined : 'origin-evidence-unavailable';
		}
		if (kind === 'distill') {
			if (live.views.length !== 1) return 'origin-evidence-unavailable';
			if (!live.views[0]!.evidence.length) return 'origin-evidence-unavailable';
			if (!live.views[0]!.entry.title.trim()) return 'content-changed';
			return undefined;
		}
		if (kind === 'induction') {
			if (live.views.length < 2) return 'threshold-not-met';
			return live.independentSources >= INDUCTION_MIN_INDEPENDENT_SOURCES ? undefined : 'threshold-not-met';
		}
		if (kind === 'skill') {
			if (live.views.length < 1) return 'threshold-not-met';
			if (live.independentSources < SKILL_SUGGESTION_MIN_INDEPENDENT_SOURCES) return 'threshold-not-met';
			for (const view of live.views) {
				const entry = view.entry;
				if (!entry.conditions.length || !entry.experience.steps.length || !entry.result.trim() || !entry.verification.trim()) return 'criteria-incomplete';
			}
			return undefined;
		}
		return 'invalid-kind';
	}private invalidateSuggestion(suggestion: MemorySuggestion, reason: string): MemorySuggestion {
		if (this.state) delete this.state.suggestions[suggestion.id];
		const now = this.now();
		this.recordChange('suggestion-invalidated', suggestion.scope, {
			suggestionId: suggestion.id, status: 'invalidated', reason, entryIds: suggestion.originEntries.map(ref => ref.id),
		}, now);
		return metadataOnly({ ...suggestion, status: 'invalidated', invalidatedReason: reason, invalidatedAt: now });
	}

	private markUnavailable(suggestion: MemorySuggestion, reason: string): boolean {
		if (suggestion.unavailableReason === reason) return false;
		const now = this.now();
		suggestion.unavailableReason = reason.slice(0, 240);
		suggestion.revision += 1;
		suggestion.updatedAt = now;
		this.recordChange('suggestion-updated', suggestion.scope, {
			suggestionId: suggestion.id, status: suggestion.status, reason: 'temporarily-unavailable',
		}, now);
		return true;
	}

	private clearUnavailable(suggestion: MemorySuggestion): boolean {
		if (!suggestion.unavailableReason) return false;
		const now = this.now();
		delete suggestion.unavailableReason;
		suggestion.revision += 1;
		suggestion.updatedAt = now;
		suggestion.expiresAt = now + this.ttl;
		this.recordChange('suggestion-updated', suggestion.scope, {
			suggestionId: suggestion.id, status: suggestion.status, reason: 'restored',
		}, now);
		return true;
	}

	private expireSuggestion(suggestion: MemorySuggestion): void {
		const now = this.now();
		suggestion.status = 'expired';
		clearDraftPayload(suggestion);
		delete suggestion.unavailableReason;
		suggestion.revision += 1;
		suggestion.updatedAt = now;
		this.recordChange('suggestion-expired', suggestion.scope, { suggestionId: suggestion.id, status: 'expired' }, now);
	}

	private async refreshPendingSuggestion(suggestion: MemorySuggestion, store: MemoryStore): Promise<RefreshResult> {
		if (!suggestion.unavailableReason && this.now() > suggestion.expiresAt) {
			this.expireSuggestion(suggestion);
			return { outcome: 'updated', changed: true };
		}
		const liveResult = await this.loadLiveBasis(suggestion, store);
		if (!liveResult.ok) {
			if (!liveResult.permanent) {
				const changed = this.markUnavailable(suggestion, liveResult.reason);
				return changed ? { outcome: 'hidden', updated: true } : { outcome: 'hidden' };
			}
			return { outcome: 'removed', removed: this.invalidateSuggestion(suggestion, liveResult.reason) };
		}
		const live = liveResult.live;
		const storedKeys = evidenceKeySet(suggestion.evidence);
		const liveKeys = evidenceKeySet(live.evidence);
		const lost = [...storedKeys].some(key => !liveKeys.has(key));
		const qualification = this.qualificationFailure(suggestion.kind, live);
		if (live.temporaryUnavailable && (qualification || lost)) {
			const changed = this.markUnavailable(suggestion, 'sources-temporarily-unavailable');
			return changed ? { outcome: 'hidden', updated: true } : { outcome: 'hidden' };
		}
		if (qualification) return { outcome: 'removed', removed: this.invalidateSuggestion(suggestion, qualification) };
		if (lost) {
			if (live.temporaryUnavailable) {
				const changed = this.markUnavailable(suggestion, 'source-excluded');
				return changed ? { outcome: 'hidden', updated: true } : { outcome: 'hidden' };
			}
			return { outcome: 'removed', removed: this.invalidateSuggestion(suggestion, 'evidence-changed') };
		}
		if (live.permanentSourcesDropped) {
			return { outcome: 'removed', removed: this.invalidateSuggestion(suggestion, 'source-invalid') };
		}
		const added = [...liveKeys].some(key => !storedKeys.has(key));
		let changed = false;
		const now = this.now();
		if (added) {
			suggestion.originEntries = live.originEntries;
			suggestion.evidence = live.evidence.map(source => sanitizeSourceRef(source));
			suggestion.independentSources = live.independentSources;
			suggestion.basisHash = live.basisHash;
			suggestion.revision += 1;
			suggestion.updatedAt = now;
			suggestion.expiresAt = now + this.ttl;
			this.recordChange('suggestion-updated', suggestion.scope, { suggestionId: suggestion.id, status: suggestion.status, reason: 'evidence-updated' }, now);
			changed = true;
		} else {
			const originsChanged = JSON.stringify(suggestion.originEntries.map(ref => [ref.id, ref.version, ref.contentHash]))
				!== JSON.stringify(live.originEntries.map(ref => [ref.id, ref.version, ref.contentHash]));
			if (originsChanged) {
				suggestion.originEntries = live.originEntries;
				changed = true;
			}
			if (suggestion.basisHash !== live.basisHash) {
				suggestion.basisHash = live.basisHash;
				suggestion.evidence = live.evidence.map(source => sanitizeSourceRef(source));
				suggestion.independentSources = live.independentSources;
				suggestion.revision += 1;
				suggestion.updatedAt = now;
				suggestion.expiresAt = now + this.ttl;
				this.recordChange('suggestion-updated', suggestion.scope, { suggestionId: suggestion.id, status: suggestion.status, reason: 'basis-updated' }, now);
				changed = true;
			}
		}
		if (suggestion.unavailableReason) {
			this.clearUnavailable(suggestion);
			changed = true;
		}
		return changed ? { outcome: 'updated', changed: true } : { outcome: 'unchanged' };
	}

	private async refreshRetainedSuggestion(suggestion: MemorySuggestion, store: MemoryStore): Promise<RefreshResult> {
		const liveResult = await this.loadLiveBasis(suggestion, store);
		if (!liveResult.ok) {
			if (!liveResult.permanent) {
				const changed = this.markUnavailable(suggestion, liveResult.reason);
				return changed ? { outcome: 'hidden', updated: true } : { outcome: 'hidden' };
			}
			return { outcome: 'removed', removed: this.invalidateSuggestion(suggestion, liveResult.reason) };
		}
		const live = liveResult.live;
		const storedKeys = evidenceKeySet(suggestion.evidence);
		const liveKeys = evidenceKeySet(live.evidence);
		const lost = [...storedKeys].some(key => !liveKeys.has(key));
		if (lost) {
			if (live.temporaryUnavailable) {
				const changed = this.markUnavailable(suggestion, 'source-excluded');
				return changed ? { outcome: 'hidden', updated: true } : { outcome: 'hidden' };
			}
			return { outcome: 'removed', removed: this.invalidateSuggestion(suggestion, 'evidence-changed') };
		}
		if (live.permanentSourcesDropped) {
			return { outcome: 'removed', removed: this.invalidateSuggestion(suggestion, 'source-invalid') };
		}
		let changed = false;
		if (suggestion.unavailableReason) {
			this.clearUnavailable(suggestion);
			changed = true;
		}
		return changed ? { outcome: 'updated', changed: true } : { outcome: 'unchanged' };
	}

	private scrubDraft(views: readonly ConsolidationEntryView[]): MemoryDraft {
		if (views.length === 1) return memoryDraftFromEntry(views[0]!.entry);
		if (views.length > 1) return mergeInductionDraft(views);
		return {
			title: '已失效的归纳记忆', summary: '', tags: [], conditions: [],
			experience: { success: '', steps: [] }, failures: [], result: '', verification: '', notes: '',
		};
	}

	private async deactivateDerived(store: MemoryStore, entry: MemoryEntry, reason: string): Promise<boolean> {
		if (entry.status !== 'active' && entry.status !== 'pending-validation') return true;
		try {
			await store.invalidate(entry.id, reason, { expectedVersion: entry.version, expectedHash: entry.fileHash });
			return true;
		} catch {
			return false;
		}
	}

	private async reconcileInductionDerivation(suggestion: MemorySuggestion, store: MemoryStore): Promise<RefreshResult> {
		const appliedId = suggestion.appliedEntryId;
		if (!appliedId) return { outcome: 'removed', removed: this.invalidateSuggestion(suggestion, 'missing-derived-entry') };
		const applied = await store.get(appliedId, { scope: suggestion.scope });
		if (!applied) return { outcome: 'removed', removed: this.invalidateSuggestion(suggestion, 'derived-missing') };
		if (applied.status === 'deleted' || applied.status === 'disabled' || applied.status === 'invalid') {
			return { outcome: 'removed', removed: this.invalidateSuggestion(suggestion, 'derived-inactive') };
		}
		const cache = new Map<string, Promise<Snapshot | Error>>();
		const remaining: ConsolidationEntryView[] = [];
		const remainingRefs: MemoryEntryRef[] = [];
		let missingOrigin = false;
		let permanentLoss = false;
		let temporaryUnavailable = false;
		for (const ref of suggestion.originEntries) {
			const entry = await store.get(ref.id, { scope: suggestion.scope });
			if (!entry) { missingOrigin = true; continue; }
			if (!sameMemoryScope(entry.scope, suggestion.scope)) { missingOrigin = true; continue; }
			if (entry.status === 'disabled') { temporaryUnavailable = true; continue; }
			const allowed = entry.status === 'active' || (entry.status === 'superseded' && entry.supersededBy === appliedId);
			if (!allowed) { missingOrigin = true; continue; }
			if (memoryContentHash(entry) !== ref.contentHash) { permanentLoss = true; continue; }
			const check = await this.verifyEntrySources(entry, cache);
			if (check.temporaryInvalid.length) temporaryUnavailable = true;
			if (!check.usable.length) {
				if (check.temporaryInvalid.length > 0 && check.permanentInvalid.length === 0 && check.ineligibleInvalid.length === 0) {
					temporaryUnavailable = true;
				} else {
					permanentLoss = true;
				}
				continue;
			}
			if (check.permanentInvalid.length > 0 || check.ineligibleInvalid.length > 0) permanentLoss = true;
			const lineages = [...new Set(check.usable.flatMap(item => item.lineages))];
			const qualifiedLineages = [...new Set(check.usable.flatMap(item => item.qualifiedLineages))];
			remaining.push({
				entry,
				evidence: check.usable.map(item => sanitizeSourceRef(item.source)),
				lineages,
				qualifiedLineages,
				independentSources: lineages.length,
			});
			remainingRefs.push(entryRef(entry));
		}
		if (temporaryUnavailable && !missingOrigin && !permanentLoss) {
			const changed = this.markUnavailable(suggestion, 'sources-temporarily-unavailable');
			return changed ? { outcome: 'hidden', updated: true } : { outcome: 'hidden' };
		}
		const combined = combineEvidence(remaining);
		const sufficient = remaining.length > 0 && combined.independentSources >= INDUCTION_MIN_INDEPENDENT_SOURCES;
		const basis = basisHashOf('induction', suggestion.scope, remainingRefs, combined.evidence, combined.lineages);
		const originsSame = remaining.length === suggestion.originEntries.length
			&& remainingRefs.every((ref, index) => ref.id === suggestion.originEntries[index]?.id && ref.contentHash === suggestion.originEntries[index]?.contentHash);
		const evidenceSame = evidenceFingerprint(suggestion.evidence) === evidenceFingerprint(combined.evidence);
		const basisSame = suggestion.basisHash === basis;
		const stateChanged = !originsSame || !evidenceSame || !basisSame || missingOrigin || permanentLoss;
		const appliedDraft = memoryDraftFromEntry(applied);
		const confirmedDraft = suggestion.memoryDraft;
		const appliedMatchesConfirmed = !confirmedDraft || memoryDraftHash(appliedDraft) === memoryDraftHash(confirmedDraft);
		const userEdited = Boolean(suggestion.draftEdited) || !appliedMatchesConfirmed;
		if (!stateChanged) {
			// 查询只做复核：不改写已确认稿或用户 Markdown。
			if (suggestion.unavailableReason) {
				this.clearUnavailable(suggestion);
				return { outcome: 'updated', changed: true };
			}
			return { outcome: 'unchanged' };
		}
		const now = this.now();
		if (userEdited) {
			if (sufficient) {
				// 剩余证据仍足够时保留用户编辑与剩余来源追溯，不因原条目缺失删除关联。
				suggestion.originEntries = remainingRefs.map(ref => ({ ...ref }));
				suggestion.evidence = combined.evidence.map(source => sanitizeSourceRef(source));
				suggestion.independentSources = combined.independentSources;
				suggestion.basisHash = basis;
				if (!suggestion.memoryDraft) {
					suggestion.memoryDraft = clone(appliedDraft);
					suggestion.draftHash = memoryDraftHash(appliedDraft);
				}
				delete suggestion.unavailableReason;
				suggestion.revision += 1;
				suggestion.updatedAt = now;
				this.recordChange('suggestion-updated', suggestion.scope, {
					suggestionId: suggestion.id, status: suggestion.status, reason: 'derived-recomputed', entryIds: remainingRefs.map(ref => ref.id),
				}, now);
				return { outcome: 'updated', changed: true };
			}
			if (!await this.deactivateDerived(store, applied, '归纳来源不足')) return { outcome: 'unchanged' };
			return { outcome: 'removed', removed: this.invalidateSuggestion(suggestion, 'induction-sources-insufficient') };
		}
		const draft = this.scrubDraft(remaining);
		let writeFailed = false;
		try {
			if (memoryDraftHash(appliedDraft) !== memoryDraftHash(draft)) {
				let updated = await store.update(applied.id, {
					title: draft.title, summary: draft.summary, tags: draft.tags, conditions: draft.conditions,
					experience: draft.experience, failures: draft.failures, result: draft.result,
					verification: draft.verification, notes: draft.notes,
				}, { expectedVersion: applied.version, expectedHash: applied.fileHash });
				if (!sufficient) {
					if (updated.status !== 'deleted' && updated.status !== 'disabled' && updated.status !== 'invalid') {
						await store.invalidate(updated.id, '归纳来源不足', { expectedVersion: updated.version, expectedHash: updated.fileHash });
					}
				} else if (updated.status === 'pending-validation') {
					await store.confirm(updated.id, { expectedVersion: updated.version, expectedHash: updated.fileHash }, { allowHistoricalSupersedes: true });
				}
			} else if (!sufficient && applied.status === 'active') {
				await store.invalidate(applied.id, '归纳来源不足', { expectedVersion: applied.version, expectedHash: applied.fileHash });
			}
		} catch {
			// 派生写失败时保留建议与溯源，下一轮清理/整理再重试，不能丢弃关联导致孤儿派生。
			writeFailed = true;
		}
		if (writeFailed) return { outcome: 'unchanged' };
		if (!sufficient) {
			return { outcome: 'removed', removed: this.invalidateSuggestion(suggestion, 'induction-sources-insufficient') };
		}
		const storedDraft = suggestion.memoryDraft ? memoryDraftHash(suggestion.memoryDraft) : '';
		const changed = evidenceFingerprint(suggestion.evidence) !== evidenceFingerprint(combined.evidence)
			|| JSON.stringify(suggestion.originEntries.map(ref => [ref.id, ref.contentHash]))
				!== JSON.stringify(remainingRefs.map(ref => [ref.id, ref.contentHash]))
			|| suggestion.basisHash !== basis
			|| storedDraft !== memoryDraftHash(draft)
			|| Boolean(suggestion.unavailableReason);
		if (changed) {
			suggestion.originEntries = remainingRefs.map(ref => ({ ...ref }));
			suggestion.evidence = combined.evidence.map(source => sanitizeSourceRef(source));
			suggestion.independentSources = combined.independentSources;
			suggestion.basisHash = basis;
			suggestion.memoryDraft = clone(draft);
			suggestion.draftHash = memoryDraftHash(draft);
			delete suggestion.unavailableReason;
			suggestion.revision += 1;
			suggestion.updatedAt = now;
			this.recordChange('suggestion-updated', suggestion.scope, {
				suggestionId: suggestion.id, status: suggestion.status, reason: 'derived-recomputed', entryIds: remainingRefs.map(ref => ref.id),
			}, now);
		}
		// 剩余来源仍足够时保留清理后的关联与追溯记录；不足时已在上方失效并删除关联。
		return changed ? { outcome: 'updated', changed: true } : { outcome: 'unchanged' };
	}

	private async refreshSuggestion(suggestion: MemorySuggestion, store: MemoryStore, forceCleanup: boolean): Promise<RefreshResult> {
		if (suggestion.status === 'invalidated') {
			return { outcome: 'removed', removed: this.invalidateSuggestion(suggestion, suggestion.invalidatedReason ?? 'invalidated') };
		}
		if (!forceCleanup && suggestion.kind === 'skill' && !this.skillsEnabled()) return { outcome: 'unchanged' };
		if (suggestion.kind === 'induction' && suggestion.status === 'confirmed' && suggestion.appliedEntryId) {
			return this.reconcileInductionDerivation(suggestion, store);
		}
		if (suggestion.status === 'pending') return this.refreshPendingSuggestion(suggestion, store);
		return this.refreshRetainedSuggestion(suggestion, store);
	}

	private async refreshScopeSuggestions(store: MemoryStore, workspacePath: string, forceCleanup: boolean): Promise<{ removed: MemorySuggestion[]; changed: boolean }> {
		const scopes = this.visibleScopes(store, workspacePath);
		const removed: MemorySuggestion[] = [];
		let changed = false;
		for (const suggestion of [...Object.values(this.state!.suggestions)]) {
			if (!scopes.has(memoryScopeKey(suggestion.scope))) continue;
			if (!forceCleanup && !this.enabled()) continue;
			const result = await this.refreshSuggestion(suggestion, store, forceCleanup);
			if (result.outcome === 'removed') {
				removed.push(result.removed);
				changed = true;
			} else if (result.outcome === 'updated' && result.changed) {
				changed = true;
			} else if (result.outcome === 'hidden' && result.updated) {
				changed = true;
			}
		}
		return { removed, changed };
	}

	private async scrubMerges(store: MemoryStore, workspacePath: string, entryIds?: readonly string[]): Promise<boolean> {
		const scopes = this.visibleScopes(store, workspacePath);
		let changed = false;
		const explicit = new Set(entryIds ?? []);
		const cache = new Map<string, Promise<Snapshot | Error>>();
		for (const merge of Object.values(this.state!.merges)) {
			if (!scopes.has(memoryScopeKey(merge.scope))) continue;
			let purged = explicit.has(merge.targetEntryId) || merge.mergedEntryIds.some(id => explicit.has(id));
			if (!purged) {
				for (const id of [merge.targetEntryId, ...merge.mergedEntryIds]) {
					const entry = await store.get(id, { scope: merge.scope });
					if (!entry || entry.status === 'deleted' || entry.status === 'disabled' || entry.status === 'invalid') {
						purged = true;
						break;
					}
					const check = await this.verifyEntrySources(entry, cache);
					// 永久删除/真实变更/永久撤权后清除合并记录里的标题与来源副本；临时权限问题不清除。
					if (check.permanentInvalid.length > 0
						|| (entry.evidence.length > 0 && check.usable.length === 0 && check.temporaryInvalid.length === 0)) {
						purged = true;
						break;
					}
				}
			}
			if (purged && (merge.title !== '已清除的合并记录' || merge.evidence.length || merge.independentSources !== 0)) {
				merge.title = '已清除的合并记录';
				merge.evidence = [];
				merge.independentSources = 0;
				changed = true;
			}
		}
		return changed;
	}

	private async planToSuggestion(plan: ConflictPlan | DistillPlan | InductionPlan | SkillPlan): Promise<SuggestionPlanInput> {
		const scope = plan.scope;
		const combined = { evidence: plan.evidence, independentSources: plan.independentSources, lineages: plan.lineages };
		const originEntries = plan.entries.map(view => entryRef(view.entry));
		if (plan.kind === 'conflict') {
			return {
				kind: 'conflict',
				scope,
				key: shortKey('conflict', scope, originEntries.map(ref => ref.id).sort().join('\0')),
				title: `待确认：${plan.entries[0]!.entry.title}`.slice(0, 240),
				originEntries,
				evidence: combined.evidence,
				independentSources: combined.independentSources,
				basisHash: basisHashOf('conflict', scope, originEntries, combined.evidence, combined.lineages),
				reason: plan.reason,
				diff: plan.diff,
			};
		}
		if (plan.kind === 'distill') {
			return {
				kind: 'distill',
				scope,
				key: 'distill|' + memoryScopeKey(scope) + '|' + originEntries[0]!.id,
				title: plan.draft.title.slice(0, 240),
				originEntries,
				evidence: combined.evidence,
				independentSources: combined.independentSources,
				basisHash: basisHashOf('distill', scope, originEntries, combined.evidence, combined.lineages),
				memoryDraft: plan.draft,
			};
		}
		if (plan.kind === 'induction') {
			return {
				kind: 'induction',
				scope,
				key: shortKey('induction', scope, plan.key),
				title: plan.draft.title.slice(0, 240),
				originEntries,
				evidence: combined.evidence,
				independentSources: combined.independentSources,
				basisHash: basisHashOf('induction', scope, originEntries, combined.evidence, combined.lineages),
				memoryDraft: plan.draft,
			};
		}
		const targets = this.options.skills ? await this.options.skills.list().catch(() => []) : [];
		const existingNames = new Set(targets.map(item => item.name.toLocaleLowerCase()));
		const baseName = suggestSkillName(plan.title, plan.key);
		const name = this.uniqueSkillName(baseName, plan.key, existingNames);
		const draft = skillDraftForCreate(name, plan);
		return {
			kind: 'skill',
			scope,
			key: shortKey('skill', scope, plan.key),
			title: plan.title.slice(0, 240),
			originEntries,
			evidence: combined.evidence,
			independentSources: combined.independentSources,
			basisHash: basisHashOf('skill', scope, originEntries, combined.evidence, combined.lineages),
			skill: { target: { mode: 'create', name, destination: '' }, draft, diff: skillDiff(name, '', draft) },
		};
	}

	private uniqueSkillName(base: string, key: string, existing: ReadonlySet<string>): string {
		if (!existing.has(base.toLocaleLowerCase())) return base;
		for (const length of [4, 6, 8, 12]) {
			const suffix = sha256(key).slice(0, length);
			const prefix = base.slice(0, 64 - suffix.length - 1).replace(/-+$/u, '');
			const candidate = `${prefix}-${suffix}`;
			if (!existing.has(candidate.toLocaleLowerCase())) return candidate;
		}
		return 'skill-' + sha256(key).slice(0, 16);
	}

	private async createSuggestion(input: SuggestionPlanInput): Promise<{ suggestion: MemorySuggestion; created: boolean; updated: boolean }> {
		const state = this.state!;
		const now = this.now();
		const id = 'sug-' + randomUUID();
		const suggestion: MemorySuggestion = {
			id,
			key: input.key,
			revision: 1,
			kind: input.kind,
			status: 'pending',
			scope: { ...input.scope },
			title: input.title.slice(0, 240),
			...(input.reason ? { reason: input.reason } : {}),
			originEntries: input.originEntries.map(ref => ({ ...ref })),
			evidence: input.evidence.map(source => sanitizeSourceRef(source)),
			independentSources: input.independentSources,
			basisHash: input.basisHash,
			...(input.memoryDraft ? { memoryDraft: clone(input.memoryDraft), draftHash: memoryDraftHash(input.memoryDraft) } : {}),
			...(input.diff ? { diff: clone(input.diff) } : {}),
			...(input.skill ? {
				skillTarget: { ...input.skill.target },
				skillDraft: input.skill.draft,
				skillDiff: input.skill.diff,
				draftHash: skillDraftHash(input.skill.draft),
			} : {}),
			createdAt: now,
			updatedAt: now,
			expiresAt: now + this.ttl,
		};
		state.suggestions[id] = suggestion;
		this.recordChange('suggestion-created', suggestion.scope, { suggestionId: id, status: 'pending', ...(input.reason ? { reason: input.reason } : {}) }, now);
		return { suggestion, created: true, updated: false };
	}

	private async syncPlannedSuggestion(input: SuggestionPlanInput): Promise<{ suggestion: MemorySuggestion; invalidated?: MemorySuggestion; created: boolean; updated: boolean }> {
		const state = this.state!;
		const now = this.now();
		const existingAll = Object.values(state.suggestions)
			.filter(item => item.kind === input.kind && sameMemoryScope(item.scope, input.scope) && item.key === input.key)
			.sort((a, b) => b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : 1));
		const pendingExisting = existingAll.find(item => item.status === 'pending');
		if (pendingExisting) {
			const sameOrigins = pendingExisting.originEntries.length === input.originEntries.length
				&& pendingExisting.originEntries.every((ref, index) => ref.id === input.originEntries[index]?.id && ref.contentHash === input.originEntries[index]?.contentHash);
			const sameBasis = pendingExisting.basisHash === input.basisHash && evidenceFingerprint(pendingExisting.evidence) === evidenceFingerprint(input.evidence);
			if (sameOrigins && sameBasis) return { suggestion: pendingExisting, created: false, updated: false };
			if (sameOrigins) {
				pendingExisting.originEntries = input.originEntries.map(ref => ({ ...ref }));
				pendingExisting.evidence = input.evidence.map(source => sanitizeSourceRef(source));
				pendingExisting.independentSources = input.independentSources;
				pendingExisting.basisHash = input.basisHash;
				pendingExisting.revision += 1;
				pendingExisting.updatedAt = now;
				pendingExisting.expiresAt = now + this.ttl;
				delete pendingExisting.unavailableReason;
				this.recordChange('suggestion-updated', input.scope, { suggestionId: pendingExisting.id, status: 'pending', reason: 'evidence-updated' }, now);
				return { suggestion: pendingExisting, created: false, updated: true };
			}
			const invalidated = this.invalidateSuggestion(pendingExisting, 'basis-changed');
			const created = await this.createSuggestion(input);
			return { ...created, invalidated };
		}
		const matching = existingAll.find(item => item.basisHash === input.basisHash
			&& (item.status === 'ignored' || item.status === 'confirmed'));
		if (matching) return { suggestion: matching, created: false, updated: false };
		return this.createSuggestion(input);
	}

	async run(input: { workspacePath?: string } = {}): Promise<ConsolidationRunResult> {
		return this.exclusive(async () => {
			const workspacePath = this.workspacePathOf(input.workspacePath);
			const store = await this.options.memory.storeFor(workspacePath);
			await this.useRoot(store.memoryRoot);
			const revision = () => this.state!.revision;
			if (this.disposed) return { workspacePath, merged: [], suggestions: [], invalidated: [], revision: revision(), skipped: 'disposed' };
			if (!this.enabled()) return { workspacePath, merged: [], suggestions: [], invalidated: [], revision: revision(), skipped: 'memory-disabled' };
			await store.refresh().catch(() => undefined);
			const refresh = await this.refreshScopeSuggestions(store, workspacePath, false);
			const invalidated: MemorySuggestion[] = [...refresh.removed];
			let changed = refresh.changed;
			const active = await this.collectViews(store, ['active'], true);
			const mergedRecords: MemoryMergeRecord[] = [];
			for (const plan of planExactMerges(active.views)) {
				if (plan.duplicates.length > MERGE_RECORD_MAX_ENTRIES || plan.evidence.length > 500) continue;
				const ids = [plan.target.entry.id, ...plan.duplicates.map(view => view.entry.id)];
				const operationId = 'merge-' + randomUUID();
				const expectations = Object.fromEntries([plan.target, ...plan.duplicates].map(view => [view.entry.id, {
					expectedVersion: view.entry.version, expectedHash: view.entry.fileHash,
				}]));
				try {
					const merged = await store.merge(ids, { preserveContent: true, operationId, expectations });
					const now = this.now();
					const record: MemoryMergeRecord = {
						id: 'merge-' + randomUUID(),
						operationId,
						scope: { ...plan.scope },
						title: plan.target.entry.title.slice(0, 240),
						targetEntryId: plan.target.entry.id,
						mergedEntryIds: plan.duplicates.map(view => view.entry.id),
						evidence: plan.evidence.map(source => sanitizeSourceRef(source)),
						independentSources: plan.independentSources,
						status: 'applied',
						createdAt: now,
					};
					this.state!.merges[record.id] = record;
					this.recordChange('merge-applied', plan.scope, {
						mergeId: record.id, entryIds: [merged.id, ...record.mergedEntryIds], status: 'applied', reason: 'exact-duplicate',
					}, now);
					mergedRecords.push(record);
					changed = true;
				} catch {
					// 合并前条目被并发改动或不再满足条件时跳过，不覆盖新内容。
				}
			}
			if (mergedRecords.length) {
				await store.refresh().catch(() => undefined);
				const afterMerge = await this.refreshScopeSuggestions(store, workspacePath, false);
				if (afterMerge.changed) changed = true;
				invalidated.push(...afterMerge.removed);
			}
			if (await this.scrubMerges(store, workspacePath)) changed = true;
			const activeViews = (mergedRecords.length ? await this.collectViews(store, ['active'], true) : active).views;
			const conflictViews = (await this.collectViews(store, ['active', 'pending', 'pending-validation', 'conflict'], true)).views;
			const conflictPlans = planConflicts(conflictViews);
			const blocked = new Set(conflictPlans.flatMap(plan => plan.entries.map(view => view.entry.id)));
			for (const suggestion of [...Object.values(this.state!.suggestions)]) {
				if (suggestion.status !== 'pending' || suggestion.kind === 'conflict') continue;
				if (suggestion.originEntries.some(ref => blocked.has(ref.id))) {
					invalidated.push(this.invalidateSuggestion(suggestion, 'conflict-pending'));
					changed = true;
				}
			}
			const distillPlans = planDistillations(activeViews, blocked);
			const usableActive = activeViews.filter(view => !blocked.has(view.entry.id));
			const inductionPlans = planInductions(usableActive);
			const skillPlans = this.skillsEnabled() ? planSkillSuggestions(usableActive) : [];
			const plans: (ConflictPlan | DistillPlan | InductionPlan | SkillPlan)[] = [
				...conflictPlans, ...distillPlans, ...inductionPlans, ...skillPlans,
			];
			const touched: MemorySuggestion[] = [];
			for (const plan of plans) {
				const suggestionInput = await this.planToSuggestion(plan);
				const synced = await this.syncPlannedSuggestion(suggestionInput);
				if (synced.invalidated) invalidated.push(synced.invalidated);
				if (synced.created || synced.updated) {
					touched.push(synced.suggestion);
					changed = true;
				}
			}
			if (changed) await this.persist();
			return {
				workspacePath,
				merged: mergedRecords,
				suggestions: touched.map(clone),
				invalidated,
				revision: revision(),
			};
		});
	}

	private async reconcilePermanentSources(store: MemoryStore): Promise<MemoryWithdrawResult[]> {
		const entries = await store.list({ statuses: ['active', 'pending', 'pending-validation', 'conflict'] });
		const cache = new Map<string, Promise<Snapshot | Error>>();
		const invalid = new Map<string, { source: MemorySourceRef; reason: string }>();
		for (const entry of entries) {
			const check = await this.verifyEntrySources(entry, cache);
			for (const item of check.permanentInvalid) {
				const key = evidenceKey(item.source);
				if (!invalid.has(key)) invalid.set(key, item);
			}
		}
		const results: MemoryWithdrawResult[] = [];
		for (const item of invalid.values()) {
			const withdrawn = await store.withdrawSource(item.source, item.reason).catch(() => []);
			results.push(...withdrawn);
		}
		return results;
	}

	async reconcile(input: { workspacePath?: string } = {}): Promise<{ workspacePath: string; results: MemoryWithdrawResult[]; invalidated: MemorySuggestion[]; revision: number }> {
		return this.exclusive(async () => {
			const workspacePath = this.workspacePathOf(input.workspacePath);
			const store = await this.options.memory.storeFor(workspacePath);
			await this.useRoot(store.memoryRoot);
			if (this.disposed || !this.enabled()) {
				return { workspacePath, results: [], invalidated: [], revision: this.state!.revision };
			}
			await store.refresh().catch(() => undefined);
			const results = await this.reconcilePermanentSources(store);
			await this.collectViews(store, ['active'], true);
			const refreshed = await this.refreshScopeSuggestions(store, workspacePath, false);
			const mergesChanged = await this.scrubMerges(store, workspacePath);
			if (refreshed.changed || mergesChanged) await this.persist();
			return { workspacePath, results, invalidated: refreshed.removed, revision: this.state!.revision };
		});
	}

	async listSuggestions(options: SuggestionListOptions = {}): Promise<SuggestionListResult> {
		return this.exclusive(async () => {
			const workspacePath = this.workspacePathOf(options.workspacePath);
			const store = await this.options.memory.storeFor(workspacePath);
			await this.useRoot(store.memoryRoot);
			if (this.disposed || !this.enabled()) return { revision: this.state!.revision, suggestions: [], merges: [] };
			const refreshed = await this.refreshScopeSuggestions(store, workspacePath, false);
			const mergesChanged = await this.scrubMerges(store, workspacePath);
			if (refreshed.changed || mergesChanged) await this.persist();
			const scopes = this.visibleScopes(store, workspacePath);
			const skillAllowed = this.skillsEnabled();
			const suggestions = Object.values(this.state!.suggestions)
				.filter(item => scopes.has(memoryScopeKey(item.scope)))
				.filter(item => !item.unavailableReason)
				.filter(item => skillAllowed || item.kind !== 'skill')
				.filter(item => !options.statuses?.length || options.statuses.includes(item.status))
				.filter(item => !options.kinds?.length || options.kinds.includes(item.kind))
				.sort((a, b) => b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : 1))
				.map(clone);
			const merges = Object.values(this.state!.merges)
				.filter(item => scopes.has(memoryScopeKey(item.scope)))
				.sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? -1 : 1))
				.map(clone);
			return { revision: this.state!.revision, suggestions, merges };
		});
	}

	async getSuggestion(id: string, options: { workspacePath?: string } = {}): Promise<MemorySuggestion | undefined> {
		return this.exclusive(async () => {
			if (this.disposed || !this.enabled()) return undefined;
			const workspacePath = this.workspacePathOf(options.workspacePath);
			const store = await this.options.memory.storeFor(workspacePath);
			await this.useRoot(store.memoryRoot);
			const suggestion = this.state!.suggestions[id];
			if (!suggestion) return undefined;
			if (suggestion.kind === 'skill' && !this.skillsEnabled()) return undefined;
			if (!this.scopeAllowed(store, suggestion.scope)) return undefined;
			const result = await this.refreshSuggestion(suggestion, store, false);
			if (result.outcome === 'removed' || result.outcome === 'updated' || (result.outcome === 'hidden' && result.updated)) await this.persist();
			const current = this.state!.suggestions[id];
			if (!current || current.unavailableReason) return undefined;
			if (current.kind === 'skill' && !this.skillsEnabled()) return undefined;
			return clone(current);
		});
	}

	async cleanup(options: { workspacePath?: string; entryIds?: readonly string[] } = {}): Promise<ConsolidationCleanupResult> {
		return this.exclusive(async () => {
			const workspacePath = this.workspacePathOf(options.workspacePath);
			const store = await this.options.memory.storeFor(workspacePath);
			await this.useRoot(store.memoryRoot);
			await store.refresh().catch(() => undefined);
			const refreshed = await this.refreshScopeSuggestions(store, workspacePath, true);
			const mergesChanged = await this.scrubMerges(store, workspacePath, options.entryIds);
			if (refreshed.changed || mergesChanged) await this.persist();
			return { workspacePath, removed: refreshed.removed.map(item => item.id), revision: this.state!.revision };
		});
	}

	async listMerges(options: { workspacePath?: string } = {}): Promise<MemoryMergeRecord[]> {
		return this.exclusive(async () => {
			if (this.disposed || !this.enabled()) return [];
			const workspacePath = this.workspacePathOf(options.workspacePath);
			const store = await this.options.memory.storeFor(workspacePath);
			await this.useRoot(store.memoryRoot);
			if (await this.scrubMerges(store, workspacePath)) await this.persist();
			const scopes = this.visibleScopes(store, workspacePath);
			return Object.values(this.state!.merges)
				.filter(item => scopes.has(memoryScopeKey(item.scope)))
				.sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? -1 : 1))
				.map(clone);
		});
	}

	private async loadSuggestionForAction(id: string, workspacePath: string, expectedRevision?: number): Promise<
		| { ok: true; suggestion: MemorySuggestion; store: MemoryStore }
		| { ok: false; result: SuggestionActionResult }
	> {
		const normalized = this.workspacePathOf(workspacePath);
		const store = await this.options.memory.storeFor(normalized).catch(() => undefined);
		if (!store) return { ok: false, result: { ok: false, reason: 'not-found', message: '找不到指定的记忆整理建议。' } };
		await this.useRoot(store.memoryRoot);
		const suggestion = this.state!.suggestions[id];
		if (!suggestion) return { ok: false, result: { ok: false, reason: 'not-found', message: '找不到指定的记忆整理建议。' } };
		if (!this.scopeAllowed(store, suggestion.scope)) {
			// 越界与不存在统一返回通用失败，不携带任何其他工作区信息。
			return { ok: false, result: { ok: false, reason: 'not-found', message: '找不到指定的记忆整理建议。' } };
		}
		if (expectedRevision !== undefined && suggestion.revision !== expectedRevision) {
			return { ok: false, result: {
				ok: false, reason: 'revision-conflict', message: '建议已被修改，请刷新后重试。', currentRevision: suggestion.revision,
			} };
		}
		return { ok: true, suggestion, store };
	}

	private async liveCheckForEdit(suggestion: MemorySuggestion, store: MemoryStore, persistOnChange: boolean): Promise<
		| { ok: true; live: LiveBasis }
		| { ok: false; result: SuggestionActionResult }
	> {
		const liveResult = await this.loadLiveBasis(suggestion, store);
		if (!liveResult.ok) {
			if (!liveResult.permanent) {
				const changed = this.markUnavailable(suggestion, liveResult.reason);
				if (changed && persistOnChange) await this.persist();
				return { ok: false, result: { ok: false, reason: 'disabled', message: '建议来源暂时不可用，请稍后重试。' } };
			}
			this.invalidateSuggestion(suggestion, liveResult.reason);
			await this.persist();
			return { ok: false, result: { ok: false, reason: 'invalidated', message: '建议依据已失效。' } };
		}
		const failure = this.qualificationFailure(suggestion.kind, liveResult.live);
		if (failure) {
			if (liveResult.live.temporaryUnavailable) {
				const changed = this.markUnavailable(suggestion, 'sources-temporarily-unavailable');
				if (changed && persistOnChange) await this.persist();
				return { ok: false, result: { ok: false, reason: 'disabled', message: '建议来源暂时不可用，请稍后重试。' } };
			}
			this.invalidateSuggestion(suggestion, failure);
			await this.persist();
			return { ok: false, result: { ok: false, reason: 'invalidated', message: '建议依据已不满足条件。' } };
		}
		return { ok: true, live: liveResult.live };
	}

	async editDraft(id: string, request: { memoryDraft?: MemoryDraft; skillContent?: string }, expectedRevision: number, workspacePath?: string): Promise<SuggestionActionResult> {
		return this.exclusive(async () => {
			const loaded = await this.loadSuggestionForAction(id, workspacePath ?? this.options.vaultRoot, expectedRevision);
			if (!loaded.ok) return loaded.result;
			const { suggestion, store } = loaded;
			if (this.disposed || !this.enabled()) return { ok: false, reason: 'disabled', message: '长期记忆整理未启用。' };
			if (suggestion.kind === 'skill' && !this.skillsEnabled()) return { ok: false, reason: 'disabled', message: '技能建议未启用。' };
			if (suggestion.status !== 'pending') return { ok: false, reason: 'not-confirmable', message: '当前建议不能编辑草稿。' };
			if (suggestion.kind === 'conflict') return { ok: false, reason: 'invalid-draft', message: '冲突建议没有可编辑草稿。' };
			const liveCheck = await this.liveCheckForEdit(suggestion, store, true);
			if (!liveCheck.ok) return liveCheck.result;
			const live = liveCheck.live;
			if (suggestion.kind === 'distill' || suggestion.kind === 'induction') {
				if (!request.memoryDraft || request.skillContent !== undefined) return { ok: false, reason: 'invalid-draft', message: '请提供结构化记忆草稿。' };
				const error = suggestion.kind === 'distill'
					? validateDistillDraft(live.entries[0]!, request.memoryDraft)
					: validateInductionDraft(live.entries, request.memoryDraft);
				if (error) return { ok: false, reason: 'invalid-draft', message: '草稿内容无效：' + error };
				suggestion.memoryDraft = clone(request.memoryDraft);
				suggestion.draftHash = memoryDraftHash(request.memoryDraft);
			} else {
				if (typeof request.skillContent !== 'string' || request.memoryDraft !== undefined) return { ok: false, reason: 'invalid-draft', message: '请提供技能草稿文本。' };
				const target = suggestion.skillTarget;
				if (!target) return { ok: false, reason: 'invalid-target', message: '技能建议缺少目标。' };
				const error = validateSkillDraft(request.skillContent, target.name);
				if (error) return { ok: false, reason: 'invalid-draft', message: '技能草稿无效：' + error };
				let baseContent = '';
				if (target.mode === 'update') {
					if (!this.options.skills) return { ok: false, reason: 'skill-unavailable', message: '技能库不可用。' };
					const current = await this.options.skills.read(target.name);
					if (!current) return { ok: false, reason: 'target-conflict', message: '目标技能不存在。' };
					if (current.version !== target.baseVersion || sha256(current.content) !== target.baseContentHash) {
						return { ok: false, reason: 'skill-version-conflict', message: '既有技能已修改，请重新生成草稿。' };
					}
					baseContent = current.content;
				}
				suggestion.skillDraft = request.skillContent;
				suggestion.skillDiff = skillDiff(target.name, baseContent, request.skillContent);
				suggestion.draftHash = skillDraftHash(request.skillContent);
			}
			const now = this.now();
			suggestion.draftEdited = true;
			suggestion.revision += 1;
			suggestion.updatedAt = now;
			suggestion.expiresAt = now + this.ttl;
			delete suggestion.unavailableReason;
			this.recordChange('suggestion-updated', suggestion.scope, { suggestionId: suggestion.id, status: 'pending', reason: 'draft-edited' }, now);
			await this.persist();
			return { ok: true, suggestion: clone(suggestion) };
		});
	}

	private skillPlanFromSuggestion(suggestion: MemorySuggestion, live: LiveBasis): SkillPlan {
		const first = live.views[0]?.entry;
		const key = first ? processKeyOf(first) : suggestion.key;
		return {
			kind: 'skill',
			category: first?.category ?? 'experience',
			scope: { ...suggestion.scope },
			key: key ?? suggestion.key,
			entries: live.views,
			title: first?.title ?? suggestion.title,
			evidence: live.evidence,
			independentSources: live.independentSources,
			lineages: live.lineages,
		};
	}

	private portReason(error: unknown): { reason: SuggestionConfirmFailureReason; message: string } {
		if (error instanceof MemorySkillPortConflictError) return { reason: error.code, message: error.message };
		const message = error instanceof Error ? error.message : '技能操作失败。';
		return { reason: 'skill-save-failed', message: message.slice(0, 240) };
	}

	async setSkillTarget(id: string, request: { mode: 'create' | 'update'; name?: string; destination?: string }, expectedRevision: number, workspacePath?: string): Promise<SuggestionActionResult> {
		return this.exclusive(async () => {
			const loaded = await this.loadSuggestionForAction(id, workspacePath ?? this.options.vaultRoot, expectedRevision);
			if (!loaded.ok) return loaded.result;
			const { suggestion, store } = loaded;
			if (this.disposed || !this.enabled()) return { ok: false, reason: 'disabled', message: '长期记忆整理未启用。' };
			if (!this.skillsEnabled()) return { ok: false, reason: 'disabled', message: '技能建议未启用。' };
			if (suggestion.kind !== 'skill') return { ok: false, reason: 'not-confirmable', message: '只有技能建议可以选择技能目标。' };
			if (suggestion.status !== 'pending') return { ok: false, reason: 'not-confirmable', message: '当前建议不能修改目标。' };
			if (!this.options.skills) return { ok: false, reason: 'skill-unavailable', message: '技能库不可用。' };
			if (request.mode !== 'create' && request.mode !== 'update') return { ok: false, reason: 'invalid-target', message: '技能目标模式无效。' };
			const liveCheck = await this.liveCheckForEdit(suggestion, store, true);
			if (!liveCheck.ok) return liveCheck.result;
			const plan = this.skillPlanFromSuggestion(suggestion, liveCheck.live);
			const previous = suggestion.skillTarget;
			const destination = request.destination ?? previous?.destination ?? '';
			try {
				await this.options.skills.validateDestination(destination);
			} catch (error) {
				const mapped = this.portReason(error);
				return { ok: false, reason: mapped.reason, message: mapped.message };
			}
			let target: SkillSuggestionTarget;
			let content: string;
			let diff: string;
			if (request.mode === 'update') {
				if (destination) return { ok: false, reason: 'target-conflict', message: '更新既有技能只能保存到技能库。' };
				const name = request.name?.trim() || (previous?.mode === 'update' ? previous.name : '');
				if (!name || !validateSkillName(name)) return { ok: false, reason: 'invalid-target', message: '请指定要更新的技能名称。' };
				const summary = (await this.options.skills.list().catch(() => [])).find(item => item.name === name);
				if (!summary || !summary.editable) return { ok: false, reason: 'skill-conflict', message: '目标技能不存在或不可编辑。' };
				const current = await this.options.skills.read(name);
				if (!current) return { ok: false, reason: 'skill-conflict', message: '目标技能不存在或无法读取。' };
				const currentVersion = current.version || summary.version;
				try {
					content = skillDraftForUpdate(name, current.content, plan);
				} catch {
					return { ok: false, reason: 'skill-conflict', message: '目标技能内容无法生成更新草稿。' };
				}
				diff = skillDiff(name, current.content, content);
				target = { mode: 'update', name, destination: '', baseVersion: currentVersion, baseContentHash: sha256(current.content) };
			} else {
				const name = request.name?.trim() || previous?.name || suggestSkillName(plan.title, plan.key);
				if (!validateSkillName(name)) return { ok: false, reason: 'invalid-target', message: '技能名称只能包含小写字母、数字和连字符。' };
				const existing = await this.options.skills.list().catch(() => []);
				if (existing.some(item => item.name.toLocaleLowerCase() === name.toLocaleLowerCase())) {
					return { ok: false, reason: 'skill-conflict', message: '同名技能已存在，请选择更新或换一个名称。' };
				}
				try {
					content = skillDraftForCreate(name, plan);
				} catch {
					return { ok: false, reason: 'invalid-target', message: '无法生成技能草稿。' };
				}
				diff = skillDiff(name, '', content);
				target = { mode: 'create', name, destination };
			}
			const now = this.now();
			suggestion.skillTarget = target;
			suggestion.skillDraft = content;
			suggestion.skillDiff = diff;
			suggestion.draftHash = skillDraftHash(content);
			suggestion.revision += 1;
			suggestion.updatedAt = now;
			suggestion.expiresAt = now + this.ttl;
			delete suggestion.unavailableReason;
			this.recordChange('suggestion-updated', suggestion.scope, { suggestionId: suggestion.id, status: 'pending', reason: 'target-generated' }, now);
			await this.persist();
			return { ok: true, suggestion: clone(suggestion) };
		});
	}

	async ignoreSuggestion(id: string, expectedRevision: number, workspacePath?: string): Promise<SuggestionActionResult> {
		return this.exclusive(async () => {
			const initial = await this.loadSuggestionForAction(id, workspacePath ?? this.options.vaultRoot);
			if (!initial.ok) return initial.result;
			const { suggestion } = initial;
			if (suggestion.status === 'ignored') return { ok: true, suggestion: clone(suggestion) };
			if (this.disposed) return { ok: false, reason: 'disabled', message: '长期记忆整理未启用。' };
			if (suggestion.revision !== expectedRevision) {
				return { ok: false, reason: 'revision-conflict', message: '建议已被修改，请刷新后重试。', currentRevision: suggestion.revision };
			}
			if (suggestion.status !== 'pending') return { ok: false, reason: 'not-confirmable', message: '当前建议不能忽略。' };
			const now = this.now();
			suggestion.status = 'ignored';
			suggestion.ignoredAt = now;
			clearDraftPayload(suggestion);
			suggestion.revision += 1;
			suggestion.updatedAt = now;
			this.recordChange('suggestion-ignored', suggestion.scope, { suggestionId: suggestion.id, status: 'ignored' }, now);
			await this.persist();
			return { ok: true, suggestion: clone(suggestion) };
		});
	}private fail(suggestion: MemorySuggestion, reason: SuggestionConfirmFailureReason, message: string, extra: { currentSkillVersion?: string } = {}): SuggestionConfirmResult {
		return {
			ok: false,
			reason,
			message,
			...(suggestion.draftHash ? { currentDraftHash: suggestion.draftHash } : {}),
			...(extra.currentSkillVersion ? { currentSkillVersion: extra.currentSkillVersion } : {}),
		};
	}

	private async conflictGroupBlock(store: MemoryStore, suggestion: MemorySuggestion): Promise<{ reason: 'conflict' | 'invalidated'; message: string } | undefined> {
		const views = (await this.collectViews(store, ['active', 'pending', 'pending-validation', 'conflict'], false)).views;
		const plans = planConflicts(views);
		if (suggestion.kind === 'conflict') {
			const expected = new Set(suggestion.originEntries.map(ref => ref.id));
			const matching = plans.some(plan => {
				const ids = new Set(plan.entries.map(view => view.entry.id));
				return ids.size === expected.size && [...expected].every(id => ids.has(id));
			});
			return matching ? undefined : { reason: 'invalidated', message: '冲突组已变化，请刷新后重新确认。' };
		}
		const origins = new Set(suggestion.originEntries.map(ref => ref.id));
		const hit = plans.some(plan => plan.entries.some(view => origins.has(view.entry.id)));
		return hit ? { reason: 'conflict', message: '相关记忆出现待确认冲突，不能确认。' } : undefined;
	}

	private async confirmSkill(
		suggestion: MemorySuggestion,
		request: SuggestionConfirmRequest,
		store: MemoryStore,
		live: LiveBasis,
		contentInput: string | undefined,
		baseContentInput: string | undefined,
	): Promise<SuggestionConfirmResult> {
		if (!this.options.skills) return this.fail(suggestion, 'skill-unavailable', '技能库不可用，无法保存技能。');
		const target = suggestion.skillTarget;
		const content = contentInput ?? suggestion.skillDraft;
		if (!target || typeof content !== 'string') return this.fail(suggestion, 'invalid-target', '技能建议缺少目标或草稿。');
		if (request.expectedTarget && (target.mode !== request.expectedTarget.mode || target.name !== request.expectedTarget.name || target.destination !== request.expectedTarget.destination)) {
			return this.fail(suggestion, 'target-conflict', '技能目标或接收范围已变化。');
		}
		const draftError = validateSkillDraft(content, target.name);
		if (draftError) return this.fail(suggestion, 'invalid-draft', '技能草稿无效：' + draftError);
		try {
			await this.options.skills.validateDestination(target.destination);
		} catch (error) {
			const mapped = this.portReason(error);
			return this.fail(suggestion, mapped.reason, mapped.message);
		}
		if (target.mode === 'update') {
			if (target.destination) return this.fail(suggestion, 'target-conflict', '更新既有技能只能保存到技能库。');
			const current = await this.options.skills.read(target.name);
			if (!current) return this.fail(suggestion, 'target-conflict', '目标技能已不存在。');
			if (request.expectedSkillVersion !== undefined && request.expectedSkillVersion !== current.version) {
				return this.fail(suggestion, 'skill-version-conflict', '既有技能版本已变化。', { currentSkillVersion: current.version });
			}
			if (current.version !== target.baseVersion || sha256(current.content) !== target.baseContentHash) {
				return this.fail(suggestion, 'skill-version-conflict', '既有技能已修改，请重新生成建议草稿。', { currentSkillVersion: current.version });
			}
		} else {
			const existing = await this.options.skills.list().catch(() => []);
			if (existing.some(item => item.name.toLocaleLowerCase() === target.name.toLocaleLowerCase())) {
				return this.fail(suggestion, 'skill-conflict', '同名技能已存在，请改选更新或重命名。');
			}
		}
		const mode = target.mode;
		const name = target.name;
		const destination = target.destination;
		const expectedVersion = target.baseVersion;
		const expectedContentHash = target.baseContentHash;
		const baseContent = mode === 'update'
			? (baseContentInput ?? (await this.options.skills.read(name))?.content ?? '')
			: '';
		const validateBeforeSave = async (input: { content: string; destination: string }): Promise<void> => {
			if (this.disposed || !this.enabled()) throw new MemorySkillPortConflictError('disabled', '长期记忆整理未启用。');
			if (!this.skillsEnabled()) throw new MemorySkillPortConflictError('disabled', '技能建议未启用。');
			if (request.signal?.aborted) throw new MemorySkillPortConflictError('save-cancelled', '已取消保存。');
			if (this.now() > suggestion.expiresAt) throw new MemorySkillPortConflictError('expired', '建议已过期。');
			if (input.destination !== destination) throw new MemorySkillPortConflictError('target-conflict', '接收范围与确认时不一致。');
			const finalDraftError = validateSkillDraft(input.content, name);
			if (finalDraftError) throw new MemorySkillPortConflictError('invalid-draft', '最终审核草稿无效：' + finalDraftError);
			if (this.state!.suggestions[suggestion.id] !== suggestion || suggestion.status !== 'pending') {
				throw new MemorySkillPortConflictError('invalidated', '建议已失效。');
			}
			const groupConflict = await this.conflictGroupBlock(store, suggestion);
			if (groupConflict) throw new MemorySkillPortConflictError(groupConflict.reason, groupConflict.message);
			if (request.signal?.aborted) throw new MemorySkillPortConflictError('save-cancelled', '已取消保存。');
			const fresh = await this.loadLiveBasis(suggestion, store);
			if (!fresh.ok) throw new MemorySkillPortConflictError(fresh.permanent ? 'invalidated' : 'disabled', fresh.permanent ? '建议来源已失效。' : '建议来源暂时不可用。');
			const q = this.qualificationFailure(suggestion.kind, fresh.live);
			if (q) throw new MemorySkillPortConflictError('invalidated', '建议依据不再满足条件。');
			if (evidenceFingerprint(fresh.live.evidence) !== evidenceFingerprint(suggestion.evidence) || fresh.live.basisHash !== suggestion.basisHash) {
				throw new MemorySkillPortConflictError('invalidated', '建议依据或证据已变化。');
			}
			if (mode === 'update') {
				const latest = await this.options.skills!.read(name);
				if (!latest) throw new MemorySkillPortConflictError('target-conflict', '目标技能已不存在。');
				if (request.expectedSkillVersion !== undefined && request.expectedSkillVersion !== latest.version) {
					throw new MemorySkillPortConflictError('skill-version-conflict', '既有技能版本已变化。');
				}
				if (latest.version !== target.baseVersion || sha256(latest.content) !== target.baseContentHash) {
					throw new MemorySkillPortConflictError('skill-version-conflict', '既有技能已修改。');
				}
			} else {
				const existing = await this.options.skills!.list().catch(() => []);
				if (existing.some(item => item.name.toLocaleLowerCase() === name.toLocaleLowerCase())) {
					throw new MemorySkillPortConflictError('skill-conflict', '同名技能已存在。');
				}
			}
			await this.options.skills!.validateDestination(input.destination);
		};
		try {
			const preview = await this.options.skills.reviewAndSave({
				mode, name, content, destination,
				...(mode === 'update' ? {
					expectedVersion, expectedContentHash, expectedContent: baseContent,
				} : {}),
				validateBeforeSave,
			}, request.signal);
			if (!preview.saved) return this.fail(suggestion, 'save-cancelled', '已取消既有技能审核保存。');
			const finalContent = preview.content ?? content;
			suggestion.skillDraft = finalContent;
			suggestion.skillDiff = skillDiff(name, mode === 'update' ? baseContent : '', finalContent);
			suggestion.draftHash = skillDraftHash(finalContent);
			const now = this.now();
			suggestion.status = 'confirmed';
			suggestion.confirmedAt = now;
			suggestion.appliedSkill = { name: preview.name ?? name, version: preview.version ?? skillDraftHash(finalContent) };
			suggestion.revision += 1;
			suggestion.updatedAt = now;
			delete suggestion.unavailableReason;
			this.recordChange('skill-confirmed', suggestion.scope, {
				suggestionId: suggestion.id, status: 'confirmed', entryIds: suggestion.originEntries.map(ref => ref.id),
			}, now);
			await this.persist();
			return { ok: true, suggestion: clone(suggestion), skill: preview };
		} catch (cause) {
			const mapped = this.portReason(cause);
			return this.fail(suggestion, mapped.reason, mapped.message);
		}
	}

	async confirmSuggestion(id: string, request: SuggestionConfirmRequest): Promise<SuggestionConfirmResult> {
		return this.exclusive(async () => {
			const workspacePath = this.workspacePathOf(request.workspacePath);
			const store = await this.options.memory.storeFor(workspacePath).catch(() => undefined);
			if (!store) return { ok: false, reason: 'not-found', message: '找不到指定的记忆整理建议。' };
			await this.useRoot(store.memoryRoot);
			const suggestion = this.state!.suggestions[id];
			if (!suggestion) return { ok: false, reason: 'not-found', message: '找不到指定的记忆整理建议。' };
			if (this.rootChanged()) return this.fail(suggestion, 'conflict', '记忆根目录已切换，请重新确认。');
			if (!this.scopeAllowed(store, suggestion.scope)) {
				// 跨区/越界与不存在统一返回通用失败，绝不携带任何草稿、标题、来源或差异。
				return { ok: false, reason: 'not-found', message: '找不到指定的记忆整理建议。' };
			}
			if (this.disposed || !this.enabled()) return this.fail(suggestion, 'disabled', '长期记忆整理未启用。');
			if (suggestion.kind === 'skill' && !this.skillsEnabled()) return this.fail(suggestion, 'disabled', '技能建议未启用。');
			if (request.signal?.aborted) return this.fail(suggestion, 'save-cancelled', '已取消确认。');
			if (suggestion.status === 'expired') return this.fail(suggestion, 'expired', '建议已过期，请重新整理。');
			if (suggestion.status !== 'pending') return this.fail(suggestion, 'not-confirmable', '当前建议已处理，不能重复确认。');
			if (suggestion.unavailableReason) {
				const probe = await this.loadLiveBasis(suggestion, store);
				if (!probe.ok || probe.live.temporaryUnavailable) {
					if (!probe.ok && probe.permanent) {
						this.invalidateSuggestion(suggestion, probe.reason);
						await this.persist();
						return this.fail(suggestion, 'invalidated', '建议依据已失效。');
					}
					return this.fail(suggestion, 'disabled', '建议来源暂时不可用，请稍后重试。');
				}
				this.clearUnavailable(suggestion);
				await this.persist();
			}
			if (request.expectedRevision !== suggestion.revision) return this.fail(suggestion, 'revision-conflict', '建议已被修改，请刷新后重新确认。');
			if (request.expectedDraftHash !== undefined && request.expectedDraftHash !== suggestion.draftHash) {
				return this.fail(suggestion, 'draft-conflict', '草稿已被修改，请刷新后重新确认。');
			}
			if (request.expectedTarget && suggestion.kind === 'skill') {
				const target = suggestion.skillTarget;
				if (!target || target.mode !== request.expectedTarget.mode || target.name !== request.expectedTarget.name || target.destination !== request.expectedTarget.destination) {
					return this.fail(suggestion, 'target-conflict', '技能目标或接收范围已变化。');
				}
			}
			const liveResult = await this.loadLiveBasis(suggestion, store);
			if (!liveResult.ok) {
				if (!liveResult.permanent) {
					const changed = this.markUnavailable(suggestion, liveResult.reason);
					if (changed) await this.persist();
					return this.fail(suggestion, 'disabled', '建议来源暂时不可用，请稍后重试。');
				}
				this.invalidateSuggestion(suggestion, liveResult.reason);
				await this.persist();
				return this.fail(suggestion, 'invalidated', '建议依据已失效。');
			}
			const live = liveResult.live;
			const qualification = this.qualificationFailure(suggestion.kind, live);
			if (qualification) {
				this.invalidateSuggestion(suggestion, qualification);
				await this.persist();
				return this.fail(suggestion, 'invalidated', '建议依据已不满足条件。');
			}
			const storedKeys = evidenceKeySet(suggestion.evidence);
			const liveKeys = evidenceKeySet(live.evidence);
			const lost = [...storedKeys].some(key => !liveKeys.has(key));
			if (lost) {
				if (live.temporaryUnavailable) {
					const changed = this.markUnavailable(suggestion, 'source-excluded');
					if (changed) await this.persist();
					return this.fail(suggestion, 'disabled', '建议来源暂时不可用，请稍后重试。');
				}
				this.invalidateSuggestion(suggestion, 'evidence-changed');
				await this.persist();
				return this.fail(suggestion, 'invalidated', '建议证据已变化或已撤回。');
			}
			if (live.permanentSourcesDropped) {
				this.invalidateSuggestion(suggestion, 'source-invalid');
				await this.persist();
				return this.fail(suggestion, 'invalidated', '建议来源验证已失效。');
			}
			const added = [...liveKeys].some(key => !storedKeys.has(key));
			if (added || suggestion.basisHash !== live.basisHash) {
				suggestion.originEntries = live.originEntries;
				suggestion.evidence = live.evidence.map(source => sanitizeSourceRef(source));
				suggestion.independentSources = live.independentSources;
				suggestion.basisHash = live.basisHash;
				suggestion.revision += 1;
				suggestion.updatedAt = this.now();
				suggestion.expiresAt = this.now() + this.ttl;
				this.recordChange('suggestion-updated', suggestion.scope, { suggestionId: suggestion.id, status: 'pending', reason: 'basis-updated' }, this.now());
				await this.persist();
				return this.fail(suggestion, 'basis-changed', '建议依据已变化，请刷新后重新确认。');
			}
			if (suggestion.unavailableReason) {
				this.clearUnavailable(suggestion);
				await this.persist();
				if (request.expectedRevision !== suggestion.revision) return this.fail(suggestion, 'revision-conflict', '建议已恢复，请刷新后重新确认。');
			}
			if (this.now() > suggestion.expiresAt) {
				this.expireSuggestion(suggestion);
				await this.persist();
				return this.fail(suggestion, 'expired', '建议已过期，请重新整理。');
			}
			const conflictBlock = await this.conflictGroupBlock(store, suggestion);
			if (conflictBlock) return this.fail(suggestion, conflictBlock.reason, conflictBlock.message);
			let skillContentInput: string | undefined;
			let skillBaseContentInput: string | undefined;
			let draftChanged = false;
			if (request.memoryDraft !== undefined || request.skillContent !== undefined) {
				if (suggestion.kind === 'distill' || suggestion.kind === 'induction') {
					if (!request.memoryDraft || request.skillContent !== undefined) return this.fail(suggestion, 'invalid-draft', '请提供结构化记忆草稿。');
					const error = suggestion.kind === 'distill'
						? validateDistillDraft(live.entries[0]!, request.memoryDraft)
						: validateInductionDraft(live.entries, request.memoryDraft);
					if (error) return this.fail(suggestion, 'invalid-draft', '草稿内容无效：' + error);
					if (memoryDraftHash(suggestion.memoryDraft ?? memoryDraftFromEntry(live.entries[0]!)) !== memoryDraftHash(request.memoryDraft)) draftChanged = true;
					suggestion.memoryDraft = clone(request.memoryDraft);
					suggestion.draftHash = memoryDraftHash(request.memoryDraft);
				} else if (suggestion.kind === 'skill') {
					if (typeof request.skillContent !== 'string' || request.memoryDraft !== undefined) return this.fail(suggestion, 'invalid-draft', '请提供技能草稿文本。');
					const target = suggestion.skillTarget;
					if (!target) return this.fail(suggestion, 'invalid-target', '技能建议缺少目标。');
					const error = validateSkillDraft(request.skillContent, target.name);
					if (error) return this.fail(suggestion, 'invalid-draft', '技能草稿无效：' + error);
					if (!this.options.skills) return this.fail(suggestion, 'skill-unavailable', '技能库不可用。');
					if (target.mode === 'update') {
						const current = await this.options.skills.read(target.name);
						if (!current) return this.fail(suggestion, 'target-conflict', '目标技能不存在。');
						if (current.version !== target.baseVersion || sha256(current.content) !== target.baseContentHash) {
							return this.fail(suggestion, 'skill-version-conflict', '既有技能已修改，请重新生成草稿。', { currentSkillVersion: current.version });
						}
						skillBaseContentInput = current.content;
					}
					skillContentInput = request.skillContent;
					if (suggestion.skillDraft !== request.skillContent) draftChanged = true;
					suggestion.skillDraft = request.skillContent;
					suggestion.draftHash = skillDraftHash(request.skillContent);
					suggestion.skillDiff = skillDiff(target.name, target.mode === 'update' ? skillBaseContentInput ?? '' : '', request.skillContent);
				} else {
					return this.fail(suggestion, 'invalid-draft', '冲突建议没有可编辑草稿。');
				}
				if (draftChanged) {
					suggestion.draftEdited = true;
					suggestion.revision += 1;
					suggestion.updatedAt = this.now();
					suggestion.expiresAt = this.now() + this.ttl;
					this.recordChange('suggestion-updated', suggestion.scope, { suggestionId: suggestion.id, status: 'pending', reason: 'draft-submitted' }, this.now());
				}
				await this.persist();
			}
			if (suggestion.kind === 'conflict') {
				if (request.signal?.aborted) return this.fail(suggestion, 'save-cancelled', '已取消确认。');
				if (this.now() > suggestion.expiresAt) {
					this.expireSuggestion(suggestion);
					await this.persist();
					return this.fail(suggestion, 'expired', '建议已过期，请重新整理。');
				}
				const now = this.now();
				suggestion.status = 'confirmed';
				suggestion.resolution = 'keep-separate';
				suggestion.confirmedAt = now;
				suggestion.revision += 1;
				suggestion.updatedAt = now;
				delete suggestion.unavailableReason;
				this.recordChange('suggestion-confirmed', suggestion.scope, {
					suggestionId: suggestion.id, status: 'confirmed', entryIds: suggestion.originEntries.map(ref => ref.id),
				}, now);
				await this.persist();
				return { ok: true, suggestion: clone(suggestion) };
			}
			if (suggestion.kind === 'distill') {
				const draft = suggestion.memoryDraft;
				if (!draft) return this.fail(suggestion, 'invalid-draft', '缺少提炼草稿。');
				const entry = live.entries[0];
				if (!entry) return this.fail(suggestion, 'invalidated', '来源记忆已不可用。');
				const error = validateDistillDraft(entry, draft);
				if (error) return this.fail(suggestion, 'invalid-draft', '草稿内容无效：' + error);
				if (request.signal?.aborted) return this.fail(suggestion, 'save-cancelled', '已取消确认。');
				if (this.now() > suggestion.expiresAt) {
					this.expireSuggestion(suggestion);
					await this.persist();
					return this.fail(suggestion, 'expired', '建议已过期，请重新整理。');
				}
				const lateConflict = await this.conflictGroupBlock(store, suggestion);
				if (lateConflict) return this.fail(suggestion, lateConflict.reason, lateConflict.message);
				try {
					const updated = await store.update(entry.id, {
						title: draft.title, summary: draft.summary, tags: draft.tags, conditions: draft.conditions,
						experience: draft.experience, failures: draft.failures, result: draft.result,
						verification: draft.verification, notes: draft.notes,
					}, { expectedVersion: entry.version, expectedHash: entry.fileHash });
					const now = this.now();
					const updatedRefs = [entryRef(updated)];
					suggestion.originEntries = updatedRefs;
					suggestion.basisHash = basisHashOf('distill', suggestion.scope, updatedRefs, live.evidence, live.lineages);
					suggestion.status = 'confirmed';
					suggestion.confirmedAt = now;
					suggestion.appliedEntryId = updated.id;
					suggestion.revision += 1;
					suggestion.updatedAt = now;
					delete suggestion.unavailableReason;
					this.recordChange('suggestion-confirmed', suggestion.scope, { suggestionId: suggestion.id, status: 'confirmed', entryIds: [updated.id] }, now);
					await this.persist();
					return { ok: true, suggestion: clone(suggestion), appliedEntryId: updated.id };
				} catch (cause) {
					if (cause instanceof MemoryConflictError || cause instanceof MemoryError) {
						this.invalidateSuggestion(suggestion, 'entry-conflict');
						await this.persist();
						return this.fail(suggestion, 'conflict', '来源记忆已被修改，未覆盖。');
					}
					throw cause;
				}
			}
			if (suggestion.kind === 'induction') {
				const draft = suggestion.memoryDraft;
				if (!draft) return this.fail(suggestion, 'invalid-draft', '缺少归纳草稿。');
				const error = validateInductionDraft(live.entries, draft);
				if (error) return this.fail(suggestion, 'invalid-draft', '草稿内容无效：' + error);
				const entries = live.entries;
				if (entries.length < 2) return this.fail(suggestion, 'invalidated', '归纳来源不足。');
				if (request.signal?.aborted) return this.fail(suggestion, 'save-cancelled', '已取消确认。');
				if (this.now() > suggestion.expiresAt) {
					this.expireSuggestion(suggestion);
					await this.persist();
					return this.fail(suggestion, 'expired', '建议已过期，请重新整理。');
				}
				const lateConflict = await this.conflictGroupBlock(store, suggestion);
				if (lateConflict) return this.fail(suggestion, lateConflict.reason, lateConflict.message);
				const expectations = Object.fromEntries(entries.map(entry => [entry.id, { expectedVersion: entry.version, expectedHash: entry.fileHash }]));
				try {
					const replaced = await store.replace(entries.map(entry => entry.id), {
						category: entries[0]!.category,
						scope: { ...suggestion.scope },
						status: 'active',
						title: draft.title, summary: draft.summary, tags: draft.tags, conditions: draft.conditions,
						experience: draft.experience, failures: draft.failures, result: draft.result,
						verification: draft.verification, notes: draft.notes,
						sources: live.evidence,
					}, { expectations, label: '归纳记忆经验' });
					const now = this.now();
					suggestion.status = 'confirmed';
					suggestion.confirmedAt = now;
					suggestion.appliedEntryId = replaced.next.id;
					suggestion.revision += 1;
					suggestion.updatedAt = now;
					delete suggestion.unavailableReason;
					this.recordChange('suggestion-confirmed', suggestion.scope, {
						suggestionId: suggestion.id, status: 'confirmed', entryIds: [replaced.next.id, ...entries.map(entry => entry.id)],
					}, now);
					await this.persist();
					return { ok: true, suggestion: clone(suggestion), appliedEntryId: replaced.next.id };
				} catch (cause) {
					if (cause instanceof MemoryConflictError || cause instanceof MemoryError) {
						this.invalidateSuggestion(suggestion, 'entry-conflict');
						await this.persist();
						return this.fail(suggestion, 'conflict', '来源记忆已被修改或不可合并，未覆盖。');
					}
					throw cause;
				}
			}
			if (suggestion.kind === 'skill') {
				return this.confirmSkill(suggestion, request, store, live, skillContentInput, skillBaseContentInput);
			}
			return this.fail(suggestion, 'invalid-draft', '未知的建议类型。');
		});
	}

	async undoMerge(id: string, options: { workspacePath?: string } = {}): Promise<UndoMergeResult> {
		return this.exclusive(async () => {
			const workspacePath = this.workspacePathOf(options.workspacePath);
			const store = await this.options.memory.storeFor(workspacePath).catch(() => undefined);
			if (!store) return { ok: false, reason: 'not-found', message: '找不到指定的合并记录。' };
			await this.useRoot(store.memoryRoot);
			const merge = this.state!.merges[id];
			if (!merge) return { ok: false, reason: 'not-found', message: '找不到指定的合并记录。' };
			if (!this.scopeAllowed(store, merge.scope)) {
				// 越界撤销只返回通用失败，不暴露合并标题、来源或条目信息。
				return { ok: false, reason: 'not-found', message: '找不到指定的合并记录。' };
			}
			if (this.disposed || !this.enabled()) return { ok: false, reason: 'disabled', message: '长期记忆整理未启用。' };
			if (merge.status === 'undone') return { ok: false, reason: 'already-undone', message: '该合并已撤销。' };
			try {
				const versions = await store.undoVersions(merge.operationId);
				if (!versions) return { ok: false, reason: 'not-found', message: '原始合并撤销记录已不存在。' };
				await store.undo({ operationId: merge.operationId, versions });
			} catch (cause) {
				if (cause instanceof MemoryConflictError) return { ok: false, reason: 'conflict', message: '合并后的记忆已被修改，未撤销。' };
				if (cause instanceof MemoryError && cause.code === 'not-found') return { ok: false, reason: 'not-found', message: '原始合并撤销记录已不存在。' };
				return { ok: false, reason: 'conflict', message: '撤销合并失败。' };
			}
			const now = this.now();
			merge.status = 'undone';
			merge.undoneAt = now;
			this.recordChange('merge-undone', merge.scope, {
				mergeId: merge.id, entryIds: [merge.targetEntryId, ...merge.mergedEntryIds], status: 'undone',
			}, now);
			await this.persist();
			return { ok: true, merge: clone(merge) };
		});
	}

	async changes(options: ConsolidationChangesOptions = {}): Promise<ConsolidationChangesResult> {
		return this.exclusive(async () => {
			const since = typeof options.sinceRevision === 'number' && Number.isFinite(options.sinceRevision) ? Math.floor(options.sinceRevision) : 0;
			const limit = typeof options.limit === 'number' && Number.isSafeInteger(options.limit) && options.limit > 0 ? Math.min(options.limit, CONSOLIDATION_CHANGE_LIMIT) : CONSOLIDATION_CHANGE_LIMIT;
			let scopes: Set<string> | undefined;
			if (options.workspacePath !== undefined) {
				const workspacePath = this.workspacePathOf(options.workspacePath);
				const store = await this.options.memory.storeFor(workspacePath);
				await this.useRoot(store.memoryRoot);
				scopes = this.visibleScopes(store, workspacePath);
			} else {
				const store = await this.options.memory.storeFor(this.options.vaultRoot);
				await this.useRoot(store.memoryRoot);
			}
			const changes = this.state!.changes
				.filter(event => event.revision > since)
				.filter(event => !scopes || scopes.has(memoryScopeKey(event.scope)))
				.slice(0, limit)
				.map(clone);
			return { revision: this.state!.revision, changes };
		});
	}

	async status(options: { workspacePath?: string } = {}): Promise<ConsolidationStatus> {
		return this.exclusive(async () => {
			const workspacePath = this.workspacePathOf(options.workspacePath);
			const store = await this.options.memory.storeFor(workspacePath);
			await this.useRoot(store.memoryRoot);
			if (this.disposed || !this.enabled()) {
				return { revision: this.state!.revision, pending: 0, confirmed: 0, ignored: 0, invalidated: 0, expired: 0, merges: 0 };
			}
			const refreshed = await this.refreshScopeSuggestions(store, workspacePath, false);
			if (refreshed.changed) await this.persist();
			const scopes = this.visibleScopes(store, workspacePath);
			const skillAllowed = this.skillsEnabled();
			const suggestions = Object.values(this.state!.suggestions)
				.filter(item => scopes.has(memoryScopeKey(item.scope)))
				.filter(item => !item.unavailableReason)
				.filter(item => skillAllowed || item.kind !== 'skill');
			const count = (status: MemorySuggestionStatus) => suggestions.filter(item => item.status === status).length;
			return {
				revision: this.state!.revision,
				pending: count('pending'),
				confirmed: count('confirmed'),
				ignored: count('ignored'),
				invalidated: count('invalidated'),
				expired: count('expired'),
				merges: Object.values(this.state!.merges).filter(item => scopes.has(memoryScopeKey(item.scope))
					&& item.title !== '已清除的合并记录' && item.evidence.length > 0).length,
			};
		});
	}

	async skillTargets(): Promise<MemorySkillTargetSummary[]> {
		if (this.disposed || !this.skillsEnabled() || !this.options.skills) return [];
		return this.options.skills.list().catch(() => []);
	}
}

interface SuggestionPlanInput {
	kind: MemorySuggestionKind;
	scope: MemoryScope;
	key: string;
	title: string;
	originEntries: MemoryEntryRef[];
	evidence: MemorySourceRef[];
	independentSources: number;
	basisHash: string;
	reason?: string;
	memoryDraft?: MemoryDraft;
	diff?: MemorySuggestion['diff'];
	skill?: { target: SkillSuggestionTarget; draft: string; diff: string };
}

function processKeyOf(entry: MemoryEntry): string | undefined {
	if (entry.category !== 'experience' || !entry.conditions.length || !entry.experience.steps.length || !entry.result.trim() || !entry.verification.trim()) return undefined;
	const exact = (value: string) => value.trim();
	return JSON.stringify([
		entry.conditions.map(exact).filter(Boolean),
		entry.experience.steps.map(exact).filter(Boolean),
	]);
}

export function createMemoryConsolidationService(options: MemoryConsolidationServiceOptions): MemoryConsolidationService {
	return new MemoryConsolidationServiceImpl(options);
}
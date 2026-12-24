import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { ensureStoredDirectory, readStoredJson, writeStoredJson } from '../storage/jsonFile';
import { DEFAULT_MEMORY_ROOT, MEMORY_PRIVATE_DIRECTORY, validateMemoryRoot, validateScope } from './paths';
import { sanitizeSourceRef } from './sources';
import type { MemoryScope, MemorySourceRef } from './types';

/** 技能建议门槛：至少 3 个互不相同的独立成功来源。 */
export const SKILL_SUGGESTION_MIN_INDEPENDENT_SOURCES = 3;
/** 多条经验归纳门槛：至少 2 个独立来源。 */
export const INDUCTION_MIN_INDEPENDENT_SOURCES = 2;
/** 建议从最近一次编辑起多久内可确认。 */
export const SUGGESTION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const CONSOLIDATION_CHANGE_LIMIT = 500;
export const SUGGESTION_MAX_ORIGIN_ENTRIES = 50;
export const CHANGE_ENTRY_IDS_LIMIT = 100;
export const MERGE_RECORD_MAX_ENTRIES = 500;

export type MemorySuggestionKind = 'conflict' | 'distill' | 'induction' | 'skill';
export type MemorySuggestionStatus = 'pending' | 'confirmed' | 'ignored' | 'invalidated' | 'expired';

export interface MemoryEntryRef {
	id: string;
	version: number;
	contentHash: string;
	title?: string;
}

export interface MemoryDraft {
	title: string;
	summary: string;
	tags: string[];
	conditions: string[];
	experience: { success: string; steps: string[] };
	failures: string[];
	result: string;
	verification: string;
	notes: string;
}

export interface MemoryDiffField {
	field: string;
	values: { entryId: string; value: string }[];
	differs: boolean;
}

export interface MemoryDiffPreview {
	fields: MemoryDiffField[];
}

export interface SkillSuggestionTarget {
	mode: 'create' | 'update';
	name: string;
	/** 接收范围：空表示库内技能目录，否则为已授权的共享目录。 */
	destination: string;
	/** 更新时建议生成所依据的技能版本。 */
	baseVersion?: string;
	baseContentHash?: string;
}

export interface MemorySuggestion {
	id: string;
	key: string;
	revision: number;
	kind: MemorySuggestionKind;
	status: MemorySuggestionStatus;
	scope: MemoryScope;
	title: string;
	reason?: string;
	originEntries: MemoryEntryRef[];
	evidence: MemorySourceRef[];
	independentSources: number;
	basisHash: string;
	memoryDraft?: MemoryDraft;
	diff?: MemoryDiffPreview;
	draftHash?: string;
	skillTarget?: SkillSuggestionTarget;
	skillDraft?: string;
	skillDiff?: string;
	appliedEntryId?: string;
	appliedSkill?: { name: string; version: string };
	resolution?: 'keep-separate';
	createdAt: number;
	updatedAt: number;
	expiresAt: number;
	confirmedAt?: number;
	ignoredAt?: number;
	invalidatedAt?: number;
	invalidatedReason?: string;
	/** 暂时不可用（权限/停用/来源临时排除）时保留记录但对调用方隐藏且不可确认。 */
	unavailableReason?: string;
	/** 草稿是否经过用户编辑；来源变化重算时不得静默覆盖用户编辑。 */
	draftEdited?: boolean;
}

export interface MemoryMergeRecord {
	id: string;
	operationId: string;
	scope: MemoryScope;
	title: string;
	targetEntryId: string;
	mergedEntryIds: string[];
	evidence: MemorySourceRef[];
	independentSources: number;
	status: 'applied' | 'undone';
	createdAt: number;
	undoneAt?: number;
}

export type MemoryChangeType =
	| 'suggestion-created'
	| 'suggestion-updated'
	| 'suggestion-confirmed'
	| 'suggestion-ignored'
	| 'suggestion-invalidated'
	| 'suggestion-expired'
	| 'merge-applied'
	| 'merge-undone'
	| 'skill-confirmed';

export interface MemoryChangeEvent {
	id: string;
	revision: number;
	at: number;
	type: MemoryChangeType;
	scope: MemoryScope;
	suggestionId?: string;
	mergeId?: string;
	entryIds?: string[];
	status?: MemorySuggestionStatus | MemoryMergeRecord['status'];
	reason?: string;
}

export interface MemoryConsolidationState {
	version: 1;
	revision: number;
	suggestions: Record<string, MemorySuggestion>;
	merges: Record<string, MemoryMergeRecord>;
	changes: MemoryChangeEvent[];
}

export function emptyConsolidationState(): MemoryConsolidationState {
	return { version: 1, revision: 0, suggestions: {}, merges: {}, changes: [] };
}

function record(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function limitedString(value: unknown, limit: number): value is string {
	return typeof value === 'string' && value.length <= limit;
}

function nonEmptyString(value: unknown, limit: number): value is string {
	return typeof value === 'string' && value.length > 0 && value.length <= limit;
}

function timestamp(value: unknown): value is number {
	return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function stringList(value: unknown, limit: number, itemLimit: number): value is string[] {
	return Array.isArray(value) && value.length <= limit && value.every(item => typeof item === 'string' && item.length <= itemLimit);
}

function validScope(value: unknown): value is MemoryScope {
	if (!record(value)) return false;
	try {
		validateScope(value as unknown as MemoryScope);
		return true;
	} catch {
		return false;
	}
}

function validSourceRefs(value: unknown): value is MemorySourceRef[] {
	if (!Array.isArray(value) || value.length > 500) return false;
	for (const item of value) {
		try { sanitizeSourceRef(item); } catch { return false; }
	}
	return true;
}

function validEntryRef(value: unknown): value is MemoryEntryRef {
	return record(value) && nonEmptyString(value.id, 128) && typeof value.version === 'number' && Number.isSafeInteger(value.version) && value.version >= 1
		&& nonEmptyString(value.contentHash, 128) && (value.title === undefined || limitedString(value.title, 240));
}

function validDraft(value: unknown): value is MemoryDraft {
	if (!record(value) || !nonEmptyString(value.title, 200) || typeof value.summary !== 'string' || value.summary.length > 8_000
		|| !stringList(value.tags, 50, 100) || !stringList(value.conditions, 50, 500)
		|| !record(value.experience) || typeof value.experience.success !== 'string' || value.experience.success.length > 8_000
		|| !stringList(value.experience.steps, 100, 1_000) || !stringList(value.failures, 50, 1_000)
		|| typeof value.result !== 'string' || value.result.length > 8_000
		|| typeof value.verification !== 'string' || value.verification.length > 8_000
		|| typeof value.notes !== 'string' || value.notes.length > 16_000) return false;
	return true;
}

function validDiff(value: unknown): value is MemoryDiffPreview {
	if (!record(value) || !Array.isArray(value.fields) || value.fields.length > 20) return false;
	return value.fields.every(field => record(field) && nonEmptyString(field.field, 64) && Array.isArray(field.values)
		&& field.values.length <= SUGGESTION_MAX_ORIGIN_ENTRIES && field.values.every(item => record(item) && nonEmptyString(item.entryId, 128) && typeof item.value === 'string' && item.value.length <= 16_000)
		&& typeof field.differs === 'boolean');
}

function validSkillTarget(value: unknown): value is SkillSuggestionTarget {
	if (!record(value) || (value.mode !== 'create' && value.mode !== 'update') || !nonEmptyString(value.name, 64)
		|| typeof value.destination !== 'string' || value.destination.length > 1_024) return false;
	return (value.baseVersion === undefined || limitedString(value.baseVersion, 512))
		&& (value.baseContentHash === undefined || limitedString(value.baseContentHash, 128));
}

function validSuggestion(value: unknown): value is MemorySuggestion {
	if (!record(value)) return false;
	if (!nonEmptyString(value.id, 128) || !nonEmptyString(value.key, 1_024) || typeof value.revision !== 'number' || !Number.isSafeInteger(value.revision) || value.revision < 1
		|| !['conflict', 'distill', 'induction', 'skill'].includes(String(value.kind))
		|| !['pending', 'confirmed', 'ignored', 'invalidated', 'expired'].includes(String(value.status))
		|| !validScope(value.scope) || !nonEmptyString(value.title, 240)
		|| !Array.isArray(value.originEntries) || value.originEntries.length > SUGGESTION_MAX_ORIGIN_ENTRIES || !value.originEntries.every(validEntryRef)
		|| !validSourceRefs(value.evidence)
		|| typeof value.independentSources !== 'number' || !Number.isSafeInteger(value.independentSources) || value.independentSources < 0
		|| !nonEmptyString(value.basisHash, 128)
		|| !timestamp(value.createdAt) || !timestamp(value.updatedAt) || !timestamp(value.expiresAt)) return false;
	if (value.reason !== undefined && !limitedString(value.reason, 256)) return false;
	if (value.memoryDraft !== undefined && !validDraft(value.memoryDraft)) return false;
	if (value.diff !== undefined && !validDiff(value.diff)) return false;
	if (value.draftHash !== undefined && !nonEmptyString(value.draftHash, 128)) return false;
	if (value.skillTarget !== undefined && !validSkillTarget(value.skillTarget)) return false;
	if (value.skillDraft !== undefined && (typeof value.skillDraft !== 'string' || value.skillDraft.length > 200_000)) return false;
	if (value.skillDiff !== undefined && (typeof value.skillDiff !== 'string' || value.skillDiff.length > 400_000)) return false;
	if (value.appliedEntryId !== undefined && !nonEmptyString(value.appliedEntryId, 128)) return false;
	if (value.appliedSkill !== undefined && (!record(value.appliedSkill) || !nonEmptyString(value.appliedSkill.name, 64) || !nonEmptyString(value.appliedSkill.version, 512))) return false;
	if (value.resolution !== undefined && value.resolution !== 'keep-separate') return false;
	for (const key of ['confirmedAt', 'ignoredAt', 'invalidatedAt'] as const) {
		if (value[key] !== undefined && !timestamp(value[key])) return false;
	}
	return (value.invalidatedReason === undefined || limitedString(value.invalidatedReason, 256))
		&& (value.unavailableReason === undefined || limitedString(value.unavailableReason, 256))
		&& (value.draftEdited === undefined || typeof value.draftEdited === 'boolean');
}

function validMerge(value: unknown): value is MemoryMergeRecord {
	if (!record(value)) return false;
	return nonEmptyString(value.id, 128) && nonEmptyString(value.operationId, 128) && validScope(value.scope)
		&& nonEmptyString(value.title, 240) && nonEmptyString(value.targetEntryId, 128)
		&& Array.isArray(value.mergedEntryIds) && value.mergedEntryIds.length > 0 && value.mergedEntryIds.length <= MERGE_RECORD_MAX_ENTRIES && value.mergedEntryIds.every(item => nonEmptyString(item, 128))
		&& validSourceRefs(value.evidence)
		&& typeof value.independentSources === 'number' && Number.isSafeInteger(value.independentSources) && value.independentSources >= 0
		&& (value.status === 'applied' || value.status === 'undone') && timestamp(value.createdAt)
		&& (value.undoneAt === undefined || timestamp(value.undoneAt));
}

function validChange(value: unknown): value is MemoryChangeEvent {
	if (!record(value)) return false;
	const types: readonly MemoryChangeType[] = ['suggestion-created', 'suggestion-updated', 'suggestion-confirmed', 'suggestion-ignored',
		'suggestion-invalidated', 'suggestion-expired', 'merge-applied', 'merge-undone', 'skill-confirmed'];
	return nonEmptyString(value.id, 128) && typeof value.revision === 'number' && Number.isSafeInteger(value.revision) && value.revision >= 1
		&& timestamp(value.at) && types.includes(value.type as MemoryChangeType) && validScope(value.scope)
		&& (value.suggestionId === undefined || nonEmptyString(value.suggestionId, 128))
		&& (value.mergeId === undefined || nonEmptyString(value.mergeId, 128))
		&& (value.entryIds === undefined || (Array.isArray(value.entryIds) && value.entryIds.length <= CHANGE_ENTRY_IDS_LIMIT && value.entryIds.every(item => nonEmptyString(item, 128))))
		&& (value.status === undefined || (typeof value.status === 'string' && ['pending', 'confirmed', 'ignored', 'invalidated', 'expired', 'applied', 'undone'].includes(value.status)))
		&& (value.reason === undefined || limitedString(value.reason, 256));
}

export function validateConsolidationState(value: unknown): MemoryConsolidationState {
	if (!record(value) || value.version !== 1 || typeof value.revision !== 'number' || !Number.isSafeInteger(value.revision) || value.revision < 0
		|| !record(value.suggestions) || !record(value.merges) || !Array.isArray(value.changes)) {
		throw new Error('记忆整理状态格式无效。');
	}
	if (Object.keys(value.suggestions).length > 2_000 || Object.keys(value.merges).length > 2_000 || value.changes.length > CONSOLIDATION_CHANGE_LIMIT * 2) {
		throw new Error('记忆整理状态超过限制。');
	}
	const suggestions: Record<string, MemorySuggestion> = {};
	for (const [key, item] of Object.entries(value.suggestions)) {
		if (!validSuggestion(item) || item.id !== key) throw new Error('记忆整理建议格式无效。');
		suggestions[key] = { ...item, evidence: item.evidence.map(source => sanitizeSourceRef(source)), originEntries: item.originEntries.map(ref => ({ ...ref })) };
	}
	const merges: Record<string, MemoryMergeRecord> = {};
	for (const [key, item] of Object.entries(value.merges)) {
		if (!validMerge(item) || item.id !== key) throw new Error('记忆合并记录格式无效。');
		merges[key] = { ...item, evidence: item.evidence.map(source => sanitizeSourceRef(source)) };
	}
	const changes: MemoryChangeEvent[] = [];
	for (const item of value.changes) {
		if (!validChange(item)) throw new Error('记忆整理变更记录格式无效。');
		changes.push({ ...item, ...(item.entryIds ? { entryIds: [...item.entryIds] } : {}) });
	}
	return { version: 1, revision: value.revision, suggestions, merges, changes };
}

export function pruneConsolidationState(state: MemoryConsolidationState): MemoryConsolidationState {
	return { ...state, changes: state.changes.slice(-CONSOLIDATION_CHANGE_LIMIT) };
}

export interface MemoryConsolidationStateStore {
	/** 不传目录时使用默认记忆根目录；不同记忆根目录的状态相互隔离。 */
	load(memoryRoot?: string): Promise<MemoryConsolidationState | undefined>;
	save(state: MemoryConsolidationState, memoryRoot?: string): Promise<void>;
}

function stateRootOf(memoryRoot?: string): string {
	return memoryRoot === undefined ? DEFAULT_MEMORY_ROOT : validateMemoryRoot(memoryRoot);
}

function fileForRoot(vaultRoot: string, memoryRoot: string): string {
	const directory = join(vaultRoot, ...MEMORY_PRIVATE_DIRECTORY.split('/'));
	if (memoryRoot === DEFAULT_MEMORY_ROOT) return join(directory, 'consolidation.json');
	const hash = createHash('sha256').update(memoryRoot, 'utf8').digest('hex').slice(0, 16);
	return join(directory, `consolidation-${hash}.json`);
}

export function createFileConsolidationStateStore(vaultRoot: string): MemoryConsolidationStateStore {
	const directory = join(vaultRoot, ...MEMORY_PRIVATE_DIRECTORY.split('/'));
	return {
		async load(memoryRoot) {
			const raw = await readStoredJson(fileForRoot(vaultRoot, stateRootOf(memoryRoot)));
			if (raw === undefined) return undefined;
			return validateConsolidationState(raw);
		},
		async save(state, memoryRoot) {
			const valid = validateConsolidationState(pruneConsolidationState(state));
			await ensureStoredDirectory(join(vaultRoot, '.scribe-ai'));
			await ensureStoredDirectory(directory);
			await writeStoredJson(fileForRoot(vaultRoot, stateRootOf(memoryRoot)), valid);
		},
	};
}

export function createMemoryConsolidationStateStore(initial?: MemoryConsolidationState): MemoryConsolidationStateStore {
	const states = new Map<string, MemoryConsolidationState>();
	if (initial) states.set(DEFAULT_MEMORY_ROOT, structuredClone(validateConsolidationState(initial)));
	return {
		async load(memoryRoot) {
			const current = states.get(stateRootOf(memoryRoot));
			return current ? structuredClone(current) : undefined;
		},
		async save(state, memoryRoot) {
			states.set(stateRootOf(memoryRoot), structuredClone(validateConsolidationState(pruneConsolidationState(state))));
		},
	};
}
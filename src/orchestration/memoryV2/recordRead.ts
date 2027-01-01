import { documentVisible } from './wikiDocuments';
import { currentWiki } from './wikiStore';
import { assertStorable } from './materialPolicy';
import type { SqliteDatabase } from '../knowledge/sqlite';
import { inTransaction } from './db';
import { compareResidents, recordBudgetCard, estimateTextTokens, planRecallBlock, planResidentBlock, type BudgetCard } from './budget';
import {
	actorOf, metaNumber, assertContextWritable, normalizeSummary, recordScopeAccess, registerScopeBinding, resolveScope, settingsViewFor,
	titleFromContent, workspaceBindingFor, workspaceKeyOf,
} from './internal';
import { entryPolicy } from './grants';
import {
	assertPinPrerequisites, assertScopePromotionEligible, dependenciesReady, dependencyReaches, directSourcesReady,
} from './dependencies';
import { isEffectiveRecord, isWithinValidity, normalizeValidity } from './rules';
import { assertLiveSourcesReadyForPin, createLiveSourceCheckCache, recordAndDependenciesLiveReady } from './sourcesOps';
import { newId, normalizeEventDate } from './recordShared';
import { getRecordRow, getVersionRow, loadAllVersions, loadDerived, loadRecord, mapInvalidation, mapRelation, rowNumber, rowString } from './rows';
import { conversationScopeKey, taskScopeKey, sha256 } from './scope';
import type { MemoryV2Internal } from './internal';
import {
	MemoryV2Error, type MemoryV2BudgetOverflow, type MemoryV2Context, type MemoryV2DerivedItem, type MemoryV2FormDraft,
	type MemoryV2FormPreview, type MemoryV2Invalidation, type MemoryV2Record, type MemoryV2RecordVersion, type MemoryV2Relation,
	type MemoryV2ScopeType,
} from './types';

type Row = Record<string, unknown>;
const MAX_SHORT_TEXT = 240;
const MAX_CONDITIONS = 100;

function canReadRecord(db: SqliteDatabase, ctx: MemoryV2Context | undefined, record: Pick<MemoryV2Record, 'scope'>, currentWorkspaceKey: string | null): boolean {
	return recordScopeAccess(db, ctx, record, currentWorkspaceKey, 'read').allowed;
}

export async function listRecords(rt: MemoryV2Internal, ctx: MemoryV2Context | undefined, filter: {
	includeForgotten?: boolean; includePurged?: boolean; pinned?: boolean; search?: string; status?: string; scopeType?: MemoryV2ScopeType;
} = {}): Promise<MemoryV2Record[]> {
	if (!ctx) return [];
	actorOf(rt, ctx);
	const currentWorkspaceKey = await workspaceKeyOf(rt, ctx);
	const db = await rt.db.readDb();
	if (!db) return [];
	const rows = db.prepare('SELECT id FROM records ORDER BY updated_at DESC, id').all() as Row[];
	const needle = filter.search?.trim().toLowerCase();
	const result: MemoryV2Record[] = [];
	for (const row of rows) {
		const record = loadRecord(db, rowString(row, 'id'), { includeForgotten: filter.includeForgotten, includePurged: filter.includePurged });
		if (!record) continue;
		if (!canReadRecord(db, ctx, record, currentWorkspaceKey)||(rt&&!documentVisible(rt,db,record.id))) continue;
		if (filter.pinned === true && !record.pinned) continue;
		if (filter.pinned === false && record.pinned) continue;
		if (filter.status && record.status !== filter.status) continue;
		if (filter.scopeType && record.scope.type !== filter.scopeType) continue;
		if (needle) {
			const haystack = [record.title, record.summary, record.body, record.conditions].join('\n').toLowerCase();
			if (!haystack.includes(needle)) continue;
		}
		result.push(record);
	}
	return result.sort((a, b) => {
		if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
		if (a.pinned && b.pinned) return (a.pinOrder ?? Number.MAX_SAFE_INTEGER) - (b.pinOrder ?? Number.MAX_SAFE_INTEGER) || a.id.localeCompare(b.id);
		return b.updatedAt - a.updatedAt || a.id.localeCompare(b.id);
	});
}

export async function getRecord(rt: MemoryV2Internal, ctx: MemoryV2Context | undefined, id: string, options: { includeForgotten?: boolean; includePurged?: boolean } = {}): Promise<MemoryV2Record | undefined> {
	if (!ctx) return undefined;
	actorOf(rt, ctx);
	const currentWorkspaceKey = await workspaceKeyOf(rt, ctx);
	const db = await rt.db.readDb();
	if (!db) return undefined;
	const row = db.prepare('SELECT scope_type, scope_key FROM records WHERE id = ?').get(id);
	if (!row) return undefined;
	if (!canReadRecord(db, ctx, { scope: { type: rowString(row, 'scope_type') as MemoryV2ScopeType, key: rowString(row, 'scope_key') } }, currentWorkspaceKey)) return undefined;
	return documentVisible(rt,db,id)?loadRecord(db, id, options):undefined;
}

export async function getVersions(rt: MemoryV2Internal, ctx: MemoryV2Context | undefined, id: string): Promise<MemoryV2RecordVersion[]> {
	if (!ctx) return [];
	actorOf(rt, ctx);
	const currentWorkspaceKey = await workspaceKeyOf(rt, ctx);
	const db = await rt.db.readDb();
	if (!db) return [];
	const row = db.prepare('SELECT scope_type, scope_key FROM records WHERE id = ?').get(id);
	if (!row) return [];
	if (!canReadRecord(db, ctx, { scope: { type: rowString(row, 'scope_type') as MemoryV2ScopeType, key: rowString(row, 'scope_key') } }, currentWorkspaceKey)) return [];
	return documentVisible(rt,db,id)?loadAllVersions(db, id):[];
}

/** 预览占位编号与实际落盘编号长度一致：记录号 18 字符、手工来源号 27 字符。 */
const DRAFT_RECORD_ID = 'draft:' + '0'.repeat(12);
const DRAFT_MANUAL_SOURCE_ID = 'src_manual_' + '0'.repeat(16);

function candidateCard(
	draft: MemoryV2FormDraft,
	scopeType: MemoryV2ScopeType,
	title: string,
	summary: string,
	editing: MemoryV2Record | undefined,
	conclusionChanged: boolean,
): BudgetCard {
	const at = (draft.eventDate === undefined ? editing?.eventDate : normalizeEventDate(draft.eventDate)) ?? null;
	const keepsExistingSources = editing !== undefined && editing.sourceIds.length > 0
		&& (!conclusionChanged || editing.evidenceKind === 'unverified');
	const refs = keepsExistingSources ? editing.sourceIds.slice(0, 6) : [DRAFT_MANUAL_SOURCE_ID];
	return {
		id: editing ? editing.id : DRAFT_RECORD_ID, version: editing ? editing.version + (draft.pinOnly ? 0 : 1) : 1,
		scope: scopeType, text: summary, when: draft.conditions?.trim() ?? editing?.conditions ?? '', at, refs,
		title: title || summary.slice(0, 40), pinnedGroup: editing?.pinGroup ?? 'manual', rank: editing?.pinOrder ?? Number.MAX_SAFE_INTEGER,
	};
}

function visibleForContext(db: SqliteDatabase, ctx: MemoryV2Context | undefined, currentWorkspaceKey: string | null, now: number,rt?:MemoryV2Internal): MemoryV2Record[] {
	if (!ctx) return [];
	const rows = db.prepare("SELECT id FROM records WHERE status = 'active' AND verification = 'ok' ORDER BY id").all() as Row[];
	const result: MemoryV2Record[] = [];
	for (const row of rows) {
		const record = loadRecord(db, rowString(row, 'id'));
		if (!record || !isEffectiveRecord(record, now)) continue;
		if (!directSourcesReady(db, record.id, record.version, record.evidenceKind)) continue;
		if (!dependenciesReady(db, record.id, now)) continue;
		if (!canReadRecord(db, ctx, record, currentWorkspaceKey)||(rt&&!documentVisible(rt,db,record.id))) continue;
		result.push(record);
	}
	return result;
}

// 只比较当前范围内实际参与常驻预算的版本、顺序和资格，不向界面暴露其他条目的正文。
export function residentBasis(records: MemoryV2Record[]): string {
	return sha256(JSON.stringify(records.filter(r=>r.pinned).map(r=>[r.id,r.version,r.pinGroup,r.pinOrder])));
}
export function currentResidentBasis(db:SqliteDatabase,ctx:MemoryV2Context|undefined,key:string|null,now:number) {
	return residentBasis(visibleForContext(db,ctx,key,now));
}

/** 导出预览与确认使用同一条读取路径。异步核实真实来源之后再按当前版本、时间及依赖筛选。 */
export async function snapshotRecords(rt:MemoryV2Internal,ctx:MemoryV2Context):Promise<MemoryV2Record[]> {
	actorOf(rt,ctx);
	const key=await workspaceKeyOf(rt,ctx);
	const db=await rt.db.readDb();
	if(!db)return [];
	const now=rt.now();
	const cache=createLiveSourceCheckCache();
	const verified=new Map<string,number>();
	const allowed=(record:MemoryV2Record)=>canReadRecord(db,ctx,record,key);
	for(const record of visibleForContext(db,ctx,key,now)){
		if(await recordAndDependenciesLiveReady(rt,db,record,now,cache,allowed))verified.set(record.id,record.version);
	}
	if(await workspaceKeyOf(rt,ctx)!==key)throw new MemoryV2Error('conflict','工作区已变化。');
	actorOf(rt,ctx);
	return visibleForContext(db,ctx,key,rt.now()).filter(record=>verified.get(record.id)===record.version);
}

export async function previewForm(rt: MemoryV2Internal, ctx: MemoryV2Context | undefined, draft: MemoryV2FormDraft): Promise<MemoryV2FormPreview> {
	actorOf(rt, ctx);
	assertStorable(draft);
	const resolved = await resolveScope(rt, ctx, { scopeType: draft.scopeType });
	const currentWorkspaceKey = await workspaceKeyOf(rt, ctx);
	const summary = normalizeSummary(draft.summary);
	if (!summary) throw new MemoryV2Error('invalid', '记忆内容不能为空。');
	if (Array.from(summary).length > MAX_SHORT_TEXT) throw new MemoryV2Error('invalid', '记忆短文最多 240 字，请调整后再保存。');
	const conditions = typeof draft.conditions === 'string' ? draft.conditions.trim() : '';
	if (Array.from(conditions).length > MAX_CONDITIONS) throw new MemoryV2Error('invalid', '适用条件最多 100 字，请调整后再保存。');
	const validity = normalizeValidity(draft.validity);
	const title = titleFromContent(summary, draft.body ?? '', draft.title);
	const now = rt.now();
	const db = await rt.db.readDb();
	const settings = settingsViewFor(rt, db, ctx?.conversationKind === 'dialog' ? null : currentWorkspaceKey);
	const effective = settings.effective;
	const existing = db ? visibleForContext(db, ctx, currentWorkspaceKey, now,rt) : [];
	// 编辑时也要识别尚未通过核验、直接来源失效或依赖失效的原记录，才能共用前提判定并正确替换预算候选。
	const editingRecord = db && draft.recordId ? loadRecord(db, draft.recordId, { includeForgotten: true, includePurged: true }) : undefined;
	const editingWritable = editingRecord && db && recordScopeAccess(db, ctx, editingRecord, currentWorkspaceKey, 'write').allowed
		? editingRecord : undefined;
	const editing = editingWritable && editingWritable.scope.type === resolved.scope.type && editingWritable.scope.key === resolved.scope.key
		? editingWritable : undefined;
	const editingScopeChanging = Boolean(editingWritable && !editing);
	if (editingScopeChanging && editingWritable && db) {
		assertScopePromotionEligible(db, editingWritable, now);
		await assertLiveSourcesReadyForPin(rt, ctx, editingWritable);
	}
	const others = editing ? existing.filter(record => record.id !== editing.id) : existing;
	const residentExisting = others.filter(record => record.pinned
		&& !(record.kind === 'experience' && record.evidenceKind !== 'verified'));
	const recallExisting = others.filter(record => !record.pinned);
	const bodyNext = editing
		? (draft.body !== undefined ? (draft.body.trim() || summary) : editing.body)
		: (typeof draft.body === 'string' && draft.body.trim() ? draft.body.trim() : summary);
	const conditionsNext = editing
		? (draft.conditions !== undefined ? draft.conditions.trim() : editing.conditions)
		: conditions;
	const conclusionChanged = editing !== undefined
		&& (editing.summary !== summary || editing.body !== bodyNext || editing.conditions !== conditionsNext);
	const candidate = candidateCard({ ...draft, validity }, resolved.scope.type, title, summary, editing, conclusionChanged);
	const editingDemotesResident = Boolean(editing && editing.pinned && editing.kind === 'experience'
		&& editing.evidenceKind === 'verified' && conclusionChanged);
	const candidatePinned = draft.pinned === true && !editingDemotesResident;
	// 编辑现有记录时统一核验条目自身状态、直接来源与完整依赖；失效或待核验条目不得显示可生效的常驻预览。
	if (candidatePinned && editing && db) {
		assertPinPrerequisites(db, editing, now, { nextValidity: validity });
		await assertLiveSourcesReadyForPin(rt, ctx, editing);
	}
	const eligibleNow=isWithinValidity(validity,now);
	const validityNotice=eligibleNow ? undefined : validity.from!==undefined && now<validity.from ? 'future' : 'expired';
	const editingCanLoadInRecall = !editing || !db || (
		editing.status === 'active'
		&& editing.verification === 'ok'
		&& directSourcesReady(db, editing.id, editing.version, editing.evidenceKind)
		&& dependenciesReady(db, editing.id, now)
	);
	const residentCards = [...residentExisting.map(recordBudgetCard), ...(candidatePinned && eligibleNow ? [candidate] : [])].sort(compareResidents);
	const recallCards = [...recallExisting.map(recordBudgetCard), ...(!candidatePinned && eligibleNow && editingCanLoadInRecall ? [candidate] : [])];
	const resident = planResidentBlock(residentCards, effective.residentBudgetTokens, effective.residentEnabled);
	const recall = planRecallBlock(recallCards, effective.recallBudgetTokens, effective.recallEnabled, effective.recallLimit);
	const overflow: MemoryV2BudgetOverflow[] = [...resident.overflow, ...recall.overflow];
	const visibilityWorkspaceKeys = resolved.scope.type === 'workspace' ? [resolved.scope.key] : [];
	return {
		...(validityNotice && {validityNotice}),
		guard: { expectedResidents:residentBasis(existing),
			previewExpiresAt:validityNotice==='future'?validity.from:eligibleNow?validity.until:undefined,
			expectedConfigVersion: db ? metaNumber(db, 'pin_config_version') : 0,
			expectedSettingsVersion: settings.configVersion, expectedVerification: editingWritable?.verification, expectedPinned: editingWritable?.pinned },
		scopeType: resolved.scope.type,
		visibility: {
			scopeType: resolved.scope.type,
			sharedWithAllWorkspaces: resolved.scope.type === 'personal',
			workspaceKeys: visibilityWorkspaceKeys,
			conversationIds: resolved.scope.type === 'conversation' && ctx?.conversationId ? [ctx.conversationId] : [],
		},
		title,
		shortText: summary,
		estimatedTokens: estimateTextTokens(summary + '\n' + conditions),
		budget: { resident, recall },
		overflow,
		requiresConfirmation: { scopeExpansion: resolved.scope.type === 'personal', pin: draft.pinned === true },
	};
}

export async function addRelation(rt: MemoryV2Internal, ctx: MemoryV2Context | undefined, input: {
	fromId: string; toId: string; kind?: MemoryV2Relation['kind']; fromVersion?: number; toVersion?: number;
}): Promise<MemoryV2Relation> {
	const actor = actorOf(rt, ctx);
	await assertContextWritable(rt, ctx);
	const currentWorkspaceKey = await workspaceKeyOf(rt, ctx);
	const db = await rt.db.writeDb();
	return inTransaction(db, () => {
		actorOf(rt, ctx);
		const from = loadRecord(db, input.fromId, { includeForgotten: true, includePurged: true });
		const to = loadRecord(db, input.toId, { includeForgotten: true, includePurged: true });
		if (!from || !to) throw new MemoryV2Error('not-found', '关联的记忆条目不存在。');
		if (!recordScopeAccess(db, ctx, from, currentWorkspaceKey, 'write').allowed) throw new MemoryV2Error('denied', '不能关联其他作用范围的记忆。', { reason: 'scope-mismatch' });
		if (!recordScopeAccess(db, ctx, to, currentWorkspaceKey, 'write').allowed) throw new MemoryV2Error('denied', '不能关联其他作用范围的记忆。', { reason: 'scope-mismatch' });
		if (from.status === 'purged' || to.status === 'purged') throw new MemoryV2Error('invalid', '已彻底清除的条目不能建立关联。');
		const kind = input.kind ?? 'supplement';
		if (!['source', 'supplement', 'depends', 'conflict', 'supersedes'].includes(kind)) throw new MemoryV2Error('invalid', '关联类型无效。');
		const now = rt.now();
		// 同一事务内核验关系两端引用的版本必须存在且等于记录当前版本，迟到或无效版本不得落盘。
		const assertRelationVersion = (record: MemoryV2Record, supplied: number | undefined): number => {
			const version = supplied === undefined ? record.version : supplied;
			if (!Number.isSafeInteger(version) || !getVersionRow(db, record.id, version)) {
				throw new MemoryV2Error('invalid', '关联引用的记忆版本不存在。', { reason: 'relation-version-missing', recordId: record.id });
			}
			if (version !== record.version) {
				throw new MemoryV2Error('conflict', '关联引用的记忆版本已变化，请刷新核对后重试。', {
					reason: 'relation-version-stale', recordId: record.id, currentVersion: record.version,
				});
			}
			return version;
		};
		const fromVersion = assertRelationVersion(from, input.fromVersion);
		const toVersion = assertRelationVersion(to, input.toVersion);
		if (kind === 'depends') {
			// 依赖必须指向当前有效版本，且完整前提链有效、不能形成真实循环。
			if (to.status !== 'active' || to.verification !== 'ok' || !isEffectiveRecord(to, now) || !dependenciesReady(db, to.id, now)) {
				throw new MemoryV2Error('invalid', '依赖前提当前未生效、已过期或链路不完整。', { reason: 'dependency-invalidated' });
			}
			if (dependencyReaches(db, input.toId, input.fromId)) {
				throw new MemoryV2Error('invalid', '依赖关系不能形成循环。', { reason: 'dependency-cycle' });
			}
		}
		const id = newId('rel');
		db.prepare(`INSERT INTO relations(id, kind, from_id, from_version, to_id, to_version, created_at, created_by)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
			.run(id, kind, input.fromId, fromVersion, input.toId, toVersion, now, actor);
		const row = db.prepare('SELECT * FROM relations WHERE id = ?').get(id) as Row;
		return mapRelation(row);
	});
}

function scopeCompatibleWithDerived(db: SqliteDatabase, inputScope: MemoryV2Record['scope'], target: MemoryV2Record['scope'], targetBindingWorkspaceKey: string | null): boolean {
	if (target.type === 'personal') return inputScope.type === 'personal';
	if (target.type === 'workspace') {
		// 对话与任务范围的证据不能提升汇总为更宽的工作区主题。
		if (inputScope.type === 'personal') return true;
		if (inputScope.type === 'workspace') return inputScope.key === target.key;
		return false;
	}
	const targetBinding = db.prepare('SELECT workspace_key, conversation_id, task_id, target_version FROM scope_bindings WHERE scope_type = ? AND scope_key = ?').get(target.type, target.key);
	if (!targetBinding) return false;
	if (inputScope.type === 'personal') return true;
	if (inputScope.type === 'workspace') return false;
	const binding = db.prepare('SELECT workspace_key, conversation_id, task_id, target_version FROM scope_bindings WHERE scope_type = ? AND scope_key = ?').get(inputScope.type, inputScope.key);
	if (!binding) return false;
	if (binding.conversation_id !== targetBinding.conversation_id) return false;
	if ((binding.workspace_key ?? null) !== (targetBinding.workspace_key ?? null)) return false;
	if (target.type === 'conversation') return true;
	if (binding.task_id !== targetBinding.task_id) return false;
	if ((targetBinding.target_version ?? null) !== null && binding.target_version !== targetBinding.target_version) return false;
	void targetBindingWorkspaceKey;
	return true;
}

export async function createDerivedItem(rt: MemoryV2Internal, ctx: MemoryV2Context | undefined, input: {
	id?: string; kind: string; scopeType?: MemoryV2ScopeType; inputs: { recordId: string; version: number }[]; content?: string;
}, commit?: (db: SqliteDatabase) => void): Promise<MemoryV2DerivedItem> {
	actorOf(rt, ctx);
	await assertContextWritable(rt, ctx);
	const currentWorkspaceKey = await workspaceKeyOf(rt, ctx);
	const resolved = await resolveScope(rt, ctx, { scopeType: input.scopeType ?? 'personal' });
	const binding = await workspaceBindingFor(rt, ctx);
	const db = await rt.db.writeDb();
	return inTransaction(db, () => {
		actorOf(rt, ctx);
		if (!input.inputs.length) throw new MemoryV2Error('invalid', '派生项至少需要一个输入版本。');
		const id = input.id ?? newId('D');
		const now = rt.now();
		for (const item of input.inputs) {
			const row = db.prepare('SELECT current_version, status, verification, kind FROM records WHERE id = ?').get(item.recordId);
			if (!row) throw new MemoryV2Error('not-found', '派生输入的记录不存在。');
			if (rowNumber(row, 'current_version') !== item.version) throw new MemoryV2Error('conflict', '派生输入版本不是当前版本。');
			if (rowString(row, 'status') === 'purged' || rowString(row, 'status') === 'forgotten') throw new MemoryV2Error('invalid', '失效记录不能生成派生结果。');
			if (rowString(row, 'status') !== 'active' || (rowString(row, 'verification') || 'ok') !== 'ok') {
				throw new MemoryV2Error('invalid', '只有仍有效的记录才能生成派生结果。');
			}
			if (rowString(row, 'kind') === 'topic' || rowString(row, 'kind') === 'task') {
				throw new MemoryV2Error('invalid', '主题与任务进度不能作为独立证据生成派生结果。');
			}
			const record = loadRecord(db, item.recordId);
			if (!record) throw new MemoryV2Error('not-found', '派生输入的记录不存在。');
			if (record.evidenceKind === 'derived' || record.kind === 'topic') {
				throw new MemoryV2Error('invalid', '派生结果不能作为独立证据继续生成派生。');
			}
			if (!isEffectiveRecord(record, now)) throw new MemoryV2Error('invalid', '已过期的记录不能生成派生结果。');
			if (!directSourcesReady(db, record.id, record.version, record.evidenceKind)) {
				throw new MemoryV2Error('invalid', '直接来源已失效或待核验，不能生成派生结果。', { reason: 'source-invalidated' });
			}
			if (!dependenciesReady(db, record.id, now)) {
				throw new MemoryV2Error('invalid', '依赖前提当前未生效或已过期，不能生成派生结果。', { reason: 'dependency-invalidated' });
			}
			if (!recordScopeAccess(db, ctx, record, currentWorkspaceKey, 'read').allowed) {
				throw new MemoryV2Error('denied', '不能使用其他作用范围的记录生成派生结果。', { reason: 'scope-mismatch' });
			}
			if (!scopeCompatibleWithDerived(db, record.scope, resolved.scope, resolved.bindingWorkspaceKey)) {
				throw new MemoryV2Error('denied', '不同作用范围的证据不能汇总为更宽范围的主题页。', { reason: 'scope-expansion' });
			}
		}
		if (binding) {
			db.prepare(`INSERT INTO workspaces(key, kind, canonical_path, device_binding, library_id, created_at)
				VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET canonical_path = excluded.canonical_path, kind = excluded.kind`)
				.run(binding.key, binding.kind, binding.canonicalPath, binding.deviceBinding, binding.libraryId, now);
		}
		registerScopeBinding(db, resolved, resolved.bindingWorkspaceKey, binding);
		db.prepare(`INSERT INTO derived_items(id, kind, scope_type, scope_key, status, content, updated_at)
			VALUES (?, ?, ?, ?, 'valid', ?, ?)
			ON CONFLICT(id) DO UPDATE SET kind = excluded.kind, scope_type = excluded.scope_type, scope_key = excluded.scope_key,
				status = 'valid', content = excluded.content, updated_at = excluded.updated_at, invalidated_at = NULL, reason = NULL`)
			.run(id, input.kind, resolved.scope.type, resolved.scope.key, input.content ?? null, now);
		db.prepare('DELETE FROM derived_inputs WHERE derived_id = ?').run(id);
		const insertInput = db.prepare('INSERT INTO derived_inputs(derived_id, record_id, version) VALUES (?, ?, ?)');
		for (const item of input.inputs) insertInput.run(id, item.recordId, item.version);
		commit?.(db);
		return loadDerived(db, id)!;
	});
}

function derivedVisible(db: SqliteDatabase, ctx: MemoryV2Context | undefined, item: MemoryV2DerivedItem, currentWorkspaceKey: string | null): boolean {
	if (!ctx) return false;
	if (ctx.entry) {
		const policy = entryPolicy(ctx.entry);
		const allowed = [...policy.residentScopes, ...policy.recallScopes, ...policy.writeScopes];
		if (!allowed.includes(item.scope.type)) return false;
	}
	if (ctx.managementViewWorkspaceKey !== undefined) {
		const viewKey = ctx.managementViewWorkspaceKey;
		if (item.scope.type === 'personal') return true;
		if (item.scope.type === 'workspace') return item.scope.key === viewKey;
		const binding = db.prepare('SELECT workspace_key, conversation_id, task_id, target_version FROM scope_bindings WHERE scope_type = ? AND scope_key = ?')
			.get(item.scope.type, item.scope.key);
		if (!binding || (binding.workspace_key ?? null) !== viewKey) return false;
		if (item.scope.type === 'conversation') return Boolean(ctx.conversationId) && binding.conversation_id === ctx.conversationId;
		return Boolean(ctx.conversationId) && binding.conversation_id === ctx.conversationId
			&& Boolean(ctx.taskId) && binding.task_id === ctx.taskId
			&& (binding.target_version ?? null) === (ctx.targetVersion ?? null);
	}
	const effectiveWorkspace = ctx.conversationKind === 'dialog' ? null : currentWorkspaceKey;
	if (item.scope.type === 'personal') return true;
	if (item.scope.type === 'workspace') return item.scope.key === effectiveWorkspace;
	if (!ctx.conversationId) return false;
	if (item.scope.type === 'conversation') {
		return item.scope.key === conversationScopeKey(ctx.scopeConversationId ?? ctx.conversationId, effectiveWorkspace);
	}
	if (item.scope.type === 'task') {
		if (!ctx.taskId || !ctx.targetVersion) return false;
		const conversationKey = conversationScopeKey(ctx.conversationId, effectiveWorkspace);
		return item.scope.key === taskScopeKey(conversationKey, ctx.taskId, ctx.targetVersion);
	}
	return false;
}

function derivedInputsStillValid(db: SqliteDatabase, item: MemoryV2DerivedItem, now: number): boolean {
	for (const input of item.inputs) {
		const row = getRecordRow(db, input.recordId);
		if (!row) return false;
		if (rowNumber(row, 'current_version') !== input.version) return false;
		if (rowString(row, 'status') !== 'active' || (rowString(row, 'verification') || 'ok') !== 'ok') return false;
		const record = loadRecord(db, input.recordId);
		if (!record || !isEffectiveRecord(record, now)) return false;
		if (!directSourcesReady(db, input.recordId, input.version, record.evidenceKind)) return false;
		if (!dependenciesReady(db, input.recordId, now)) return false;
		if (record.kind === 'topic' || record.evidenceKind === 'derived') return false;
	}
	return true;
}

export async function getDerivedItem(rt: MemoryV2Internal, target: string | MemoryV2Context | undefined, maybe?: string | MemoryV2Context): Promise<MemoryV2DerivedItem | undefined> {
	const { id, ctx } = derivedArguments(target, maybe);
	if (!ctx || !id) return undefined;
	actorOf(rt, ctx);
	const currentWorkspaceKey = await workspaceKeyOf(rt, ctx);
	const db = await rt.db.readDb();
	if (!db) return undefined;
	const item = loadDerived(db, id);
	if (!item || item.kind === 'wiki-build') return undefined;
	if (!derivedVisible(db, ctx, item, currentWorkspaceKey)) return undefined;
	if (item.kind==='wiki' && item.status==='valid') {
		const cache=createLiveSourceCheckCache();
		const invalid={...item,status:'invalid' as const,content:undefined,reason:'inputs-invalid'};
		for(const input of item.inputs) {
			const record=loadRecord(db,input.recordId);
			if(!record || record.version!==input.version || !await recordAndDependenciesLiveReady(rt,db,record,rt.now(),cache)) return invalid;
		}
		const current=currentWiki(db,id.slice('wiki-'.length));
		if(!current || JSON.stringify(current.page)!==item.content) return invalid;
	}
	if (item.status === 'valid' && !derivedInputsStillValid(db, item, rt.now())) {
		return { ...item, status: 'invalid', content: undefined, reason: 'inputs-invalid' };
	}
	return item;
}

function derivedArguments(first: string | MemoryV2Context | undefined, second?: string | MemoryV2Context): { id: string; ctx?: MemoryV2Context } {
	if (typeof first === 'string') return { id: first, ...(second && typeof second === 'object' ? { ctx: second } : {}) };
	return { id: typeof second === 'string' ? second : '', ...(first && typeof first === 'object' ? { ctx: first } : {}) };
}

export async function listInvalidations(rt: MemoryV2Internal, first?: string | MemoryV2Context, second?: string | MemoryV2Context): Promise<MemoryV2Invalidation[]> {
	const targetId = typeof first === 'string' ? first : (typeof second === 'string' ? second : undefined);
	const ctx = typeof first === 'string' ? (second && typeof second === 'object' ? second : undefined) : (first && typeof first === 'object' ? first : undefined);
	if (!ctx) return [];
	actorOf(rt, ctx);
	const currentWorkspaceKey = await workspaceKeyOf(rt, ctx);
	const db = await rt.db.readDb();
	if (!db) return [];
	const accessible = (id: string): boolean => {
		const recordRow = db.prepare('SELECT scope_type, scope_key FROM records WHERE id = ?').get(id);
		if (recordRow) {
			return canReadRecord(db, ctx, { scope: { type: rowString(recordRow, 'scope_type') as MemoryV2ScopeType, key: rowString(recordRow, 'scope_key') } }, currentWorkspaceKey);
		}
		const derived = loadDerived(db, id);
		return Boolean(derived && derivedVisible(db, ctx, derived, currentWorkspaceKey));
	};
	if (targetId !== undefined && !accessible(targetId)) return [];
	const rows = targetId
		? db.prepare('SELECT * FROM invalidations WHERE target_id = ? ORDER BY created_at, id').all(targetId) as Row[]
		: db.prepare('SELECT * FROM invalidations ORDER BY created_at, id').all() as Row[];
	return rows.filter(row => targetId !== undefined || accessible(rowString(row, 'target_id'))).map(mapInvalidation);
}

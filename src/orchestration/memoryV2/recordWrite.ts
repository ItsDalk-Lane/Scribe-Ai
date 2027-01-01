import { sha256 } from './scope';
import { currentResidentBasis } from './recordRead';
import { assertStorable } from './materialPolicy';
import { randomUUID } from 'node:crypto';
import type { SqliteDatabase } from '../knowledge/sqlite';
import { inTransaction } from './db';
import { MemoryV2Error } from './types';
import {
	actorOf, assertContextWritable, assertMasterEnabled, assertRecordAccess, contentHashes, libraryIdOf, metaNumber,
	normalizeSummary, readLibrarySettings, recordScopeAccess, registerScopeBinding, registerWorkspace, resolveScope,
	setMetaNumber, settingsConfigVersion, workspaceBindingFor, workspaceKeyOf,
} from './internal';
import { discardLegacyProgress } from './backgroundProgress';
import { addForgottenBlocks, releaseForgottenSource, assertNotBlockedForCreation, invalidateDependents, scopedContentBlockKeyFor, scopedContentHashFor, sourceContentHash } from './invalidation';
import {
	advanceDependencyVersions, assertPinEligible, assertScopePromotionEligible, dependenciesReady,
	evaluateDirectSources, isSourceRowBlocked,
} from './dependencies';
import { normalizeValidity } from './rules';
import {
	copyVersionSources, currentVersionFields, dedupeKeyOf, fieldsFromVersionRow, insertManualSource,
	insertRecordSources, insertVersionRow, newId, newRecordId, nextPinRank, normalizeEventDate, operationIdFor, type NewVersionFields,
} from './recordShared';
import {
	ensureRecordExists, getOperationByDedupe, getOperationById, getRecordRow, getSourceRow, getVersionRow,
	insertOperation, listOperationsByDedupe, loadRecord, rowNumber, rowString, sourceIdsForVersion,
} from './rows';
import type { MemoryV2Internal } from './internal';
import { assertLiveSourcesReadyForPin, revalidateSourceForRestore, verifySource } from './sourcesOps';
import type {
	MemoryV2Context, MemoryV2CorrectRecordInput, MemoryV2CreateRecordInput, MemoryV2EvidenceKind, MemoryV2Kind,
	MemoryV2MutationResult, MemoryV2Operation, MemoryV2OperationTarget, MemoryV2PinInput, MemoryV2PurgePreview, MemoryV2PurgeResult,
	MemoryV2Record, MemoryV2ReorderInput, MemoryV2ReorderResult, MemoryV2Scope, MemoryV2Status, MemoryV2SupersedeRecordInput,
	MemoryV2SupersedeResult, MemoryV2UndoPreview, MemoryV2UndoResult, MemoryV2VersionMutationInput,
} from './types';

type Row = Record<string, unknown>;

/** 事务内提交钩子：用于把待办终态、撤销资格与实际变更放进同一事务。 */
type MutationCommit<T> = (db: SqliteDatabase, result: T) => void;

const MAX_SHORT_TEXT = 240;
const MAX_CONDITIONS = 100;

function charLength(value: string): number {
	return Array.from(value).length;
}

function validateTextLimits(summary: string, conditions: string): void {
	if (charLength(summary) > MAX_SHORT_TEXT) throw new MemoryV2Error('invalid', '记忆短文最多 240 字，请调整后再保存。');
	if (charLength(conditions) > MAX_CONDITIONS) throw new MemoryV2Error('invalid', '适用条件最多 100 字，请调整后再保存。');
}

function validateKindScope(kind: MemoryV2Kind, scope: MemoryV2Scope, ctx: MemoryV2Context | undefined): void {
	if (kind === 'task' && scope.type !== 'task') throw new MemoryV2Error('invalid', '任务状态只能保存在当前任务范围。');
	if (scope.type === 'task' && kind !== 'task') throw new MemoryV2Error('invalid', '本任务范围只保存临时任务状态。');
	if ((ctx?.entry === 'dialog' || (!ctx?.entry && ctx?.conversationKind === 'dialog')) && (scope.type === 'workspace' || scope.type === 'task')) {
		throw new MemoryV2Error('denied', '普通对话只能写本对话或经确认的个人共享记忆。', { reason: 'entry-scope' });
	}
}

function recordWritable(db: SqliteDatabase, ctx: MemoryV2Context | undefined, record: MemoryV2Record, currentWorkspaceKey: string | null): void {
	assertRecordAccess(db, ctx, record, currentWorkspaceKey, 'write');
}

function assertEditableEvidence(db:SqliteDatabase,id:string) {
	if(db.prepare('SELECT 1 FROM wiki_documents WHERE record=?').get(id))
		throw new MemoryV2Error('denied','文档依据只能来自获准的原文行。请在原文更新后重新核对。');
}

function checkDuplicateAccess(db: SqliteDatabase, ctx: MemoryV2Context | undefined, currentWorkspaceKey: string | null, operation: MemoryV2Operation): MemoryV2Record {
	const records: MemoryV2Record[] = [];
	for (const target of operation.targets) {
		const record = loadRecord(db, target.recordId, { includeForgotten: true, includePurged: true });
		if (!record) throw new MemoryV2Error('invalid', '无法还原重复操作的结果。');
		assertRecordAccess(db, ctx, record, currentWorkspaceKey, 'write');
		records.push(record);
	}
	return records.find(record => record.id === (operation.result as { recordId?: string } | undefined)?.recordId) ?? records[0]!;
}

function duplicateMutation(db: SqliteDatabase, ctx: MemoryV2Context | undefined, currentWorkspaceKey: string | null,
	operation: MemoryV2Operation, extra?: (op: MemoryV2Operation) => unknown): MemoryV2MutationResult {
	const record = checkDuplicateAccess(db, ctx, currentWorkspaceKey, operation);
	const base = { record, operationId: operation.id, duplicate: true };
	const extension = extra?.(operation);
	return extension ? { ...base, ...extension } : base;
}

function operationAttempt(db: SqliteDatabase, base: string, operationId: string | undefined, actor: string, action: string, explicitBase = base): {
	key: string;
	operation?: MemoryV2Operation;
	explicit: boolean;
} {
	if (operationId) {
		const trimmed = operationId.trim();
		// 显式操作号同时绑定动作、目标与归一化内容；同一操作号用于不同内容或目标必须冲突，不能返回旧结果。
		const key = dedupeKeyOf([actor, action, 'op', trimmed, explicitBase]);
		const existingById = getOperationById(db, trimmed);
		if (existingById) {
			if (existingById.dedupeKey !== key) {
				throw new MemoryV2Error('conflict', '该操作号已用于其他内容或目标。', { operationId: trimmed, reason: 'operation-id-conflict' });
			}
			return { key, operation: existingById, explicit: true };
		}
		return { key, operation: getOperationByDedupe(db, key), explicit: true };
	}
	const operations = listOperationsByDedupe(db, base);
	if (!operations.length) return { key: base, explicit: false };
	let max = 0;
	for (const operation of operations) {
		const key = operation.dedupeKey;
		if (key === base) continue;
		const suffix = Number(key.slice(base.length + 1));
		if (Number.isSafeInteger(suffix) && suffix > max) max = suffix;
	}
	return { key: base + '#' + (max + 1), operation: operations[0], explicit: false };
}

function normalizedOptional(value: string | undefined): string | null {
	return value === undefined ? null : value.trim();
}

function normalizedText(value: string | undefined): string | null {
	return value === undefined ? null : value.trim() || null;
}

function stateSnapshot(record: Pick<MemoryV2Record, 'verification' | 'scope' | 'status' | 'kind'>): { verification: string; scopeType: string; scopeKey: string; status: string; kind: MemoryV2Kind } {
	return { verification: record.verification, scopeType: record.scope.type, scopeKey: record.scope.key, status: record.status, kind: record.kind };
}

function latestOperationId(db: SqliteDatabase, action: string, recordId: string): string | undefined {
	const row = db.prepare('SELECT id FROM operations WHERE action = ? AND result_json LIKE ? ORDER BY applied_at DESC, id DESC LIMIT 1')
		.get(action, '%"recordId":"' + recordId + '"%') as { id?: string } | undefined;
	return typeof row?.id === 'string' ? row.id : undefined;
}

function validateCreateFields(db: SqliteDatabase, input: MemoryV2CreateRecordInput, kind: MemoryV2Kind, evidenceKindInput: MemoryV2EvidenceKind | undefined) {
	const summary = normalizeSummary(input.summary);
	if (!summary) throw new MemoryV2Error('invalid', '记忆内容不能为空。');
	const body = typeof input.body === 'string' && input.body.trim() ? input.body.trim() : summary;
	const title = titleFromContentSafe(summary, body, input.title);
	const conditions = typeof input.conditions === 'string' ? input.conditions : '';
	const validity = normalizeValidity(input.validity);
	const eventDate = normalizeEventDate(input.eventDate);
	assertStorable(input, kind === 'task');
	validateTextLimits(summary, conditions);
	const sourceIds = [...new Set((input.sourceIds ?? []).map(id => typeof id === 'string' ? id.trim() : '').filter(Boolean))];
	void db;
	return { summary, body, title, conditions, validity, eventDate, sourceIds, evidenceKindInput };
}

function titleFromContentSafe(summary: string, body: string, title?: string): string {
	const explicit = typeof title === 'string' ? title.trim() : '';
	if (explicit) return explicit;
	const source = body.trim() || summary.trim();
	return (source.split(/\r?\n/u)[0] ?? '').trim().slice(0, 120) || summary.trim().slice(0, 120);
}

// 未另写正文时建档会复制短文。更正后只同步这一份默认副本，独立正文和显式传值保留。
function correctedBody(previous:{summary:string;body:string},summary:string,body?:string) {
	if(body!==undefined) return body.trim() || summary;
	return previous.body===previous.summary ? summary : previous.body;
}

function sourceRowsAndValidate(db: SqliteDatabase, ctx: MemoryV2Context | undefined, currentWorkspaceKey: string | null,
	sourceIds: readonly string[], summary: string, kind: MemoryV2Kind, scope: MemoryV2Scope, bindingWorkspaceKey: string | null) {
	const rows = sourceIds.map(id => {
		const row = getSourceRow(db, id);
		if (!row) throw new MemoryV2Error('not-found', '引用的来源不存在。');
		return row;
	});
	assertNotBlockedForCreation(db, rows, summary, { type: scope.type, key: scope.key });
	for (const row of rows) {
		if (rowString(row, 'status') !== 'active') {
			throw new MemoryV2Error('source-invalid', '来源已失效、被排除或未通过核验。', { reason: rowString(row, 'status') });
		}
		if (rowString(row, 'kind') === 'document') throw new MemoryV2Error('source-invalid','文档授权只适用于已确认的原文行。');
		if (rowString(row, 'kind') === 'receipt' && rowString(row, 'verification') === 'excluded') {
			throw new MemoryV2Error('source-invalid', '被排除或来自记忆工具的回执不能作为证据。');
		}
		const sourceWorkspace = rowString(row, 'workspace_key') || null;
		if (rowString(row, 'kind') === 'manual') {
			// 手工来源继承所属记录的作用范围与权限，不能被其他作用域借用。
			const owners = db.prepare(`SELECT DISTINCT r.scope_type, r.scope_key FROM record_sources rs
				JOIN records r ON r.id = rs.record_id WHERE rs.source_id = ?`).all(rowString(row, 'id')) as Row[];
			if (!owners.length) throw new MemoryV2Error('source-invalid', '手工来源缺少所属记录，不能引用。');
			for (const owner of owners) {
				if (rowString(owner, 'scope_type') !== scope.type || rowString(owner, 'scope_key') !== scope.key) {
					throw new MemoryV2Error('source-invalid', '手工来源与目标记录的作用范围不一致。');
				}
				if (!recordScopeAccess(db, ctx, { scope: { type: rowString(owner, 'scope_type') as never, key: rowString(owner, 'scope_key') } }, currentWorkspaceKey, 'read').allowed) {
					throw new MemoryV2Error('denied', '不能引用其他作用范围的手工来源。', { reason: 'scope-mismatch' });
				}
			}
			continue;
		}
		if (scope.type === 'personal') {
			throw new MemoryV2Error('source-invalid', '提升为个人共享只能使用独立确认的摘要，不能附带原工作区来源。');
		}
		if (!sourceWorkspace) {
			throw new MemoryV2Error('source-invalid', '来源缺少事件工作区归属，不能作为有效证据。');
		}
		const targetWorkspace = scope.type === 'workspace' ? scope.key : bindingWorkspaceKey;
		if (!targetWorkspace || sourceWorkspace !== targetWorkspace) {
			throw new MemoryV2Error('source-invalid', '来源属于其他工作区，不能用于当前记忆。');
		}
	}
	void kind;
	return rows;
}

function resolveEvidenceKind(kind: MemoryV2Kind, requested: MemoryV2EvidenceKind | undefined, sourceIds: readonly string[], rows: Row[]): MemoryV2EvidenceKind {
	if (kind === 'topic') return 'derived';
	if (requested === 'verified') {
		if (!sourceIds.length) throw new MemoryV2Error('source-invalid', '没有已核验来源，不能标记为已验证经验。');
		const verifiedReceipt = rows.some(row => rowString(row, 'kind') === 'receipt' && rowString(row, 'verification') === 'verified');
		if (!verifiedReceipt) throw new MemoryV2Error('source-invalid', '缺少完整成功的工具回执，不能升级为已验证经验。');
		for (const row of rows) {
			if (rowString(row, 'status') !== 'active') throw new MemoryV2Error('source-invalid', '来源已失效或被排除，不能证明成功。');
			if (rowString(row, 'kind') === 'receipt' && rowString(row, 'verification') !== 'verified') {
				throw new MemoryV2Error('source-invalid', '工具回执不完整、失败或被排除，不能证明成功。');
			}
		}
		return 'verified';
	}
	if (requested === 'derived') return 'derived';
	if (requested === 'manual') return sourceIds.length ? 'unverified' : 'manual';
	if (requested === 'unverified') return 'unverified';
	return sourceIds.length ? 'unverified' : 'manual';
}

function validatePinInput(db: SqliteDatabase, kind: MemoryV2Kind, evidenceKind: MemoryV2EvidenceKind, scope: MemoryV2Scope, input: { pinned?: boolean; confirmations?: { pin?: boolean } }): void {
	if (!input.pinned) return;
	assertPinEligible(db, { kind, evidenceKind, scope, status: 'active' }, 0);
	if (input.confirmations?.pin !== true) throw new MemoryV2Error('confirmation-required', '设为常驻前需要预览确认。');
}

/** 手工新建不能伪装成经验；已有已验证经验修改内容后仍保留经验类别，但失去验证资格。 */
function assertManualExperienceAllowed(kind: MemoryV2Kind, evidenceKind: MemoryV2EvidenceKind): void {
	if (kind === 'experience' && evidenceKind !== 'verified') {
		throw new MemoryV2Error('invalid', '新建经验必须有已核验的成功凭据；手工方法请保存为认知。', { reason: 'manual-experience-requires-receipt' });
	}
}

function insertNewRecord(db: SqliteDatabase, rt: MemoryV2Internal, input: {
	actor: string; libraryId: string; scope: MemoryV2Scope; kind: MemoryV2Kind; title: string; summary: string; body: string;
	conditions: string; validity: MemoryV2CreateRecordInput['validity']; eventDate?: string; evidenceKind: MemoryV2EvidenceKind;
	subject?: string; topic?: string; sourceIds: string[]; pinned: boolean; pinGroup: 'manual' | 'confirmed' | 'topic'; now: number;
	manualLocked?: boolean; status?: MemoryV2Status; verification?: 'ok' | 'pending' | 'invalid';
}): string {
	const id = newRecordId();
	const now = input.now;
	const manualLocked = input.manualLocked ?? true;
	const status = input.status ?? 'active';
	const verification = input.verification ?? 'ok';
	db.prepare(`INSERT INTO records(id, library_id, kind, scope_type, scope_key, subject, topic, status, current_version,
		manual_locked, created_at, updated_at, verification)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`)
		.run(id, input.libraryId, input.kind, input.scope.type, input.scope.key, input.subject ?? null, input.topic ?? null, status,
		manualLocked ? 1 : 0, now, now, verification);
	let sourceIds = input.sourceIds;
	if (!sourceIds.length || input.evidenceKind === 'manual') {
		if (!sourceIds.length) {
			const manual = insertManualSource(db, id, 1, input.summary, input.actor, now);
			sourceIds = [manual];
		}
	}
	insertVersionRow(db, id, 1, {
		title: input.title, summary: input.summary, body: input.body, conditions: input.conditions,
		validity: input.validity ?? {}, evidenceKind: input.evidenceKind, status, manualLocked,
		...(input.eventDate ? { eventDate: input.eventDate } : {}),
		...(input.subject ? { subject: input.subject } : {}), ...(input.topic ? { topic: input.topic } : {}),
	}, now);
	insertRecordSources(db, id, 1, sourceIds);
	if (input.pinned) {
		const current = metaNumber(db, 'pin_config_version');
		const next = current + 1;
		db.prepare('INSERT OR REPLACE INTO pins(record_id, pinned, pin_group, rank, config_version, updated_at) VALUES (?, 1, ?, ?, ?, ?)')
			.run(id, input.pinGroup, nextPinRank(db, input.pinGroup), next, now);
		setMetaNumber(db, 'pin_config_version', next);
	}
	void rt;
	return id;
}

function precheckSourceBlocks(db: SqliteDatabase, sourceIds: readonly string[], summary: string, scope: MemoryV2Scope): void {
	if (!scope.type || !scope.key) return;
	const rows = sourceIds.map(id => getSourceRow(db, id)).filter((row): row is Row => Boolean(row));
	if (!rows.length) return;
	assertNotBlockedForCreation(db, rows, summary, { type: scope.type, key: scope.key });
}

function assertPreviewCurrent(db: SqliteDatabase, ctx:MemoryV2Context|undefined, key:string|null, now:number, input: import('./types').MemoryV2PreviewGuard & { id?: string; expectedVersion?: number }) {
	const record = input.id ? loadRecord(db, input.id, { includeForgotten: true, includePurged: true }) : undefined;
	if ((input.expectedResidents !== undefined && input.expectedResidents !== currentResidentBasis(db,ctx,key,now))
		|| (input.previewExpiresAt !== undefined && now>=input.previewExpiresAt)
		|| (input.expectedConfigVersion !== undefined && input.expectedConfigVersion !== metaNumber(db, 'pin_config_version'))
		|| (input.expectedSettingsVersion !== undefined && input.expectedSettingsVersion !== settingsConfigVersion(db))
		|| (input.expectedVerification !== undefined && input.expectedVerification !== record?.verification)
		|| (input.expectedPinned !== undefined && input.expectedPinned !== record?.pinned)
		|| (input.expectedPinned !== undefined && input.expectedVersion !== undefined && input.expectedVersion !== record?.version)) {
		throw new MemoryV2Error('conflict', '条目或预览配置已变更，请重新核对。');
	}
}

export async function createRecord(rt: MemoryV2Internal, ctx: MemoryV2Context | undefined, input: MemoryV2CreateRecordInput, commit?: MutationCommit<MemoryV2MutationResult>): Promise<MemoryV2MutationResult> {
	const {db,apply}=await prepareRecordCreation(rt,ctx,input,commit);
	return inTransaction(db,apply);
}

// 异步授权与同步写入分开。一次文档确认可以复用完整的创建校验并在同一事务落地。
export async function prepareRecordCreation(rt: MemoryV2Internal, ctx: MemoryV2Context | undefined, input: MemoryV2CreateRecordInput, commit?: MutationCommit<MemoryV2MutationResult>) {
	const actor = actorOf(rt, ctx);
	const summaryPreview = normalizeSummary(input.summary);
	if (!summaryPreview) throw new MemoryV2Error('invalid', '记忆内容不能为空。');
	// 写入路径先确认主存可用，避免在过新或故障库上因其他校验掩盖存储错误。
	await rt.db.writeDb();
	const currentWorkspaceKey = await assertContextWritable(rt, ctx);
	const resolved = await resolveScope(rt, ctx, { scope: input.scope, scopeType: input.scopeType });
	const binding = await workspaceBindingFor(rt, ctx);
	const libraryId = await libraryIdOf(rt);
	const kind = input.kind ?? 'cognition';
	validateKindScope(kind, resolved.scope, ctx);
	const prepared = validateCreateFields(await rt.db.writeDb(), input, kind, input.evidenceKind);
	precheckSourceBlocks(await rt.db.writeDb(), prepared.sourceIds, prepared.summary, resolved.scope);
	for (const sourceId of prepared.sourceIds) {
		const verified = await verifySource(rt, ctx, sourceId);
		if (verified.status !== 'active' && verified.status !== 'blocked') {
			throw new MemoryV2Error('source-invalid', '来源当前未通过核验或已被排除。', { reason: verified.status });
		}
	}
	const evidenceKey = kind === 'topic' ? 'derived'
		: input.evidenceKind ?? (prepared.sourceIds.length ? 'unverified' : 'manual');
	const dedupeBase = dedupeKeyOf([actor, 'create', resolved.scope.type, resolved.scope.key, kind, prepared.title, prepared.summary,
		prepared.body, prepared.conditions, prepared.validity.from ?? null, prepared.validity.until ?? null, prepared.eventDate ?? null,
		input.pinned === true, input.pinned === true ? (input.pinGroup ?? 'manual') : null,
		normalizedText(input.subject), normalizedText(input.topic),
		evidenceKey, prepared.sourceIds]);
	const db = await rt.db.writeDb();
	const apply=()=>{
		actorOf(rt, ctx);
		assertPreviewCurrent(db, ctx, currentWorkspaceKey, rt.now(), input);
		const finish = (value: MemoryV2MutationResult): MemoryV2MutationResult => { commit?.(db, value); return value; };
		const attempt = operationAttempt(db, dedupeBase, input.operationId, actor, 'create');
		if (attempt.operation) {
			assertMasterEnabled(db);
			const result = attempt.operation.result as { recordId?: string } | undefined;
			const duplicateRecord = result?.recordId ? loadRecord(db, result.recordId, { includeForgotten: true, includePurged: true }) : undefined;
			if (duplicateRecord) assertRecordAccess(db, ctx, duplicateRecord, currentWorkspaceKey, 'write');
			const reusable = duplicateRecord !== undefined && duplicateRecord.status === 'active' && duplicateRecord.version === 1;
			if (reusable) return finish(duplicateMutation(db, ctx, currentWorkspaceKey, attempt.operation));
			if (attempt.explicit) throw new MemoryV2Error('conflict', '该操作结果已变化，不能按原结果重复提交。', { currentVersion: duplicateRecord?.version ?? null });
		}
		assertMasterEnabled(db);
		if (resolved.scope.type === 'personal' && input.confirmations?.scopeExpansion !== true) {
			throw new MemoryV2Error('confirmation-required', '共享到本库全部工作区前需要确认。');
		}
		const rows = sourceRowsAndValidate(db, ctx, currentWorkspaceKey, prepared.sourceIds, prepared.summary, kind, resolved.scope, resolved.bindingWorkspaceKey);
		const evidenceKind = resolveEvidenceKind(kind, prepared.evidenceKindInput, prepared.sourceIds, rows);
		assertManualExperienceAllowed(kind, evidenceKind);
		validatePinInput(db, kind, evidenceKind, resolved.scope, input);
		const now = rt.now();
		if (binding) registerWorkspace(db,binding,now,ctx?.workspace);
		registerScopeBinding(db, resolved, resolved.bindingWorkspaceKey, binding);
		const id = insertNewRecord(db, rt, {
			actor, libraryId, scope: resolved.scope, kind, title: prepared.title, summary: prepared.summary, body: prepared.body,
			conditions: prepared.conditions, validity: prepared.validity, ...(prepared.eventDate ? { eventDate: prepared.eventDate } : {}), evidenceKind,
			...(typeof input.subject === 'string' ? { subject: input.subject } : {}),
			...(typeof input.topic === 'string' ? { topic: input.topic } : {}),
			sourceIds: prepared.sourceIds, pinned: input.pinned === true, pinGroup: input.pinGroup ?? 'manual', now,
		});
		const operationId = operationIdFor(input, attempt.key);
		insertOperation(db, {
			id: operationId, dedupeKey: attempt.key, action: 'create', actor,
			targets: [{ recordId: id, beforeVersion: null, afterVersion: 1 }],
			result: { recordId: id, states: { [id]: stateSnapshot({ verification: 'ok', scope: resolved.scope, status: 'active', kind }) } }, appliedAt: now, undoable: true,
		});
		db.prepare('INSERT INTO change_log(at, action, actor, record_id, detail_json) VALUES (?, ?, ?, ?, ?)')
			.run(now, 'create', actor, id, JSON.stringify({ version: 1 }));
		const record = loadRecord(db, id)!;
		return finish({ record, operationId, duplicate: false });
	};
	return {db,apply};
}

/** 后台自动候选写入：非人工锁定，可指定待确认/冲突状态；不写个人共享、不常驻、不伪造验证。
 *  复用手工新建的来源核验与去重，但允许后续人工更正取代自动推测。 */
export async function createAutoCandidate(rt: MemoryV2Internal, ctx: MemoryV2Context | undefined, input: MemoryV2CreateRecordInput & {
	autoStatus?: MemoryV2Status; autoVerification?: 'ok' | 'pending' | 'invalid'; backgroundJobId?: string;
}, commit?: (db: SqliteDatabase, result: MemoryV2MutationResult) => void): Promise<MemoryV2MutationResult> {
	const actor = actorOf(rt, ctx);
	const summaryPreview = normalizeSummary(input.summary);
	if (!summaryPreview) throw new MemoryV2Error('invalid', '记忆内容不能为空。');
	await rt.db.writeDb();
	const currentWorkspaceKey = await assertContextWritable(rt, ctx);
	const resolved = await resolveScope(rt, ctx, { scope: input.scope, scopeType: input.scopeType });
	if (resolved.scope.type === 'personal') throw new MemoryV2Error('denied', '自动候选不能直接写入个人共享。', { reason: 'auto-personal' });
	const binding = await workspaceBindingFor(rt, ctx);
	const libraryId = await libraryIdOf(rt);
	const kind = input.kind ?? 'cognition';
	validateKindScope(kind, resolved.scope, ctx);
	const prepared = validateCreateFields(await rt.db.writeDb(), input, kind, input.evidenceKind);
	precheckSourceBlocks(await rt.db.writeDb(), prepared.sourceIds, prepared.summary, resolved.scope);
	for (const sourceId of prepared.sourceIds) {
		const verified = await verifySource(rt, ctx, sourceId);
		if (verified.status !== 'active' && verified.status !== 'blocked') {
			throw new MemoryV2Error('source-invalid', '来源当前未通过核验或已被排除。', { reason: verified.status });
		}
	}
	const evidenceKey = kind === 'topic' ? 'derived' : input.evidenceKind ?? (prepared.sourceIds.length ? 'unverified' : 'manual');
	const autoStatus = input.autoStatus ?? 'active';
	const autoVerification = input.autoVerification ?? 'ok';
	const dedupeBase = dedupeKeyOf([actor, 'auto-create', resolved.scope.type, resolved.scope.key, kind, prepared.title, prepared.summary,
		prepared.body, prepared.conditions, prepared.validity.from ?? null, prepared.validity.until ?? null, prepared.eventDate ?? null,
		normalizedText(input.subject), normalizedText(input.topic), evidenceKey, prepared.sourceIds, autoStatus]);
	const db = await rt.db.writeDb();
	return inTransaction(db, () => {
		actorOf(rt, ctx);
		const attempt = operationAttempt(db, dedupeBase, input.operationId, actor, 'auto-create');
		if (attempt.operation) {
			assertMasterEnabled(db);
			const result = attempt.operation.result as { recordId?: string } | undefined;
			const duplicateRecord = result?.recordId ? loadRecord(db, result.recordId, { includeForgotten: true, includePurged: true }) : undefined;
			if (duplicateRecord) assertRecordAccess(db, ctx, duplicateRecord, currentWorkspaceKey, 'write');
			if (duplicateRecord && duplicateRecord.status === autoStatus && duplicateRecord.version === 1) {
				return { record: duplicateRecord, operationId: attempt.operation.id, duplicate: true };
			}
			if (attempt.explicit) throw new MemoryV2Error('conflict', '该操作结果已变化，不能按原结果重复提交。');
		}
		assertMasterEnabled(db);
		const rows = sourceRowsAndValidate(db, ctx, currentWorkspaceKey, prepared.sourceIds, prepared.summary, kind, resolved.scope, resolved.bindingWorkspaceKey);
		const evidenceKind = resolveEvidenceKind(kind, prepared.evidenceKindInput, prepared.sourceIds, rows);
		const now = rt.now();
		if (binding) registerWorkspace(db,binding,now,ctx?.workspace);
		registerScopeBinding(db, resolved, resolved.bindingWorkspaceKey, binding);
		const id = insertNewRecord(db, rt, {
			actor, libraryId, scope: resolved.scope, kind, title: prepared.title, summary: prepared.summary, body: prepared.body,
			conditions: prepared.conditions, validity: prepared.validity, ...(prepared.eventDate ? { eventDate: prepared.eventDate } : {}), evidenceKind,
			...(typeof input.subject === 'string' ? { subject: input.subject } : {}),
			...(typeof input.topic === 'string' ? { topic: input.topic } : {}),
			sourceIds: prepared.sourceIds, pinned: false, pinGroup: 'manual', now,
			manualLocked: false, status: autoStatus, verification: autoVerification,
		});
		const operationId = operationIdFor(input, attempt.key);
		insertOperation(db, {
			id: operationId, dedupeKey: attempt.key, action: 'auto-create', actor,
			targets: [{ recordId: id, beforeVersion: null, afterVersion: 1 }],
			result: { recordId: id, states: { [id]: stateSnapshot({ verification: autoVerification, scope: resolved.scope, status: autoStatus, kind }) } }, appliedAt: now, undoable: true,
			...(input.backgroundJobId ? { jobId: input.backgroundJobId } : {}),
		});
		db.prepare('INSERT INTO change_log(at, action, actor, record_id, detail_json) VALUES (?, ?, ?, ?, ?)')
			.run(now, 'auto-create', actor, id, JSON.stringify({ version: 1, auto: true }));
		const record = loadRecord(db, id)!;
		const result = { record, operationId, duplicate: false };
		// 冲突候选与旧版本状态、关系必须在同一事务完成；回调失败则整笔回滚。
		commit?.(db, result);
		return result;
	});
}

/** 与新候选一起提交冲突版本、依赖失效和操作目标。旧版本仍代表当时有效的原事实。 */
export function conflictVersion(db: SqliteDatabase, target: { id: string; v: number }, operationId: string, now: number): number {
	const previous = loadRecord(db, target.id);
	const before = getVersionRow(db, target.id, target.v);
	const next = target.v + 1;
	if (!previous || !before || !db.prepare("UPDATE records SET status='conflict', verification='pending', current_version=?, updated_at=? WHERE id=? AND current_version=? AND status='active' AND manual_locked=0")
		.run(next, now, target.id, target.v).changes) throw new MemoryV2Error('conflict','冲突目标已变化。');
	insertVersionRow(db, target.id, next, { ...fieldsFromVersionRow(before), status: 'conflict' }, now, operationId);
	copyVersionSources(db, target.id, target.v, next);
	advanceDependencyVersions(db, target.id, target.v, next);
	invalidateDependents(db, target.id, 'record-conflict', now);
	const op = getOperationById(db, operationId)!;
	const targets = [...op.targets, { recordId: target.id, beforeVersion: target.v, afterVersion: next }];
	const priorResult = op.result as { recordId: string; states: Record<string, ReturnType<typeof stateSnapshot>> };
	const states = { ...priorResult.states, [target.id]: stateSnapshot(previous) };
	db.prepare('UPDATE operations SET targets_json=?,result_json=? WHERE id=?')
		.run(JSON.stringify(targets), JSON.stringify({ ...priorResult, states }), operationId);
	return next;
}

export async function correctRecord(rt: MemoryV2Internal, ctx: MemoryV2Context | undefined, input: MemoryV2CorrectRecordInput, commit?: MutationCommit<MemoryV2MutationResult>, auto?: { jobId?: string; sourceIds: string[] }): Promise<MemoryV2MutationResult> {
	const actor = actorOf(rt, ctx);
	await assertContextWritable(rt, ctx);
	const currentWorkspaceKey = await workspaceKeyOf(rt, ctx);
	const binding = await workspaceBindingFor(rt, ctx);
	const libraryId = await libraryIdOf(rt);
	const scopeRequested = input.scope || input.scopeType ? true : false;
	const newScope = scopeRequested ? await resolveScope(rt, ctx, { scope: input.scope, scopeType: input.scopeType }) : undefined;
	const nextSummary = input.summary !== undefined ? normalizeSummary(input.summary) : undefined;
	assertStorable(input);
	if (nextSummary !== undefined && !nextSummary) throw new MemoryV2Error('invalid', '记忆内容不能为空。');
	if (nextSummary !== undefined) validateTextLimits(nextSummary, input.conditions ?? '');
	if (input.conditions !== undefined) validateTextLimits(nextSummary ?? '', input.conditions);
	const normalizedValidity = input.validity !== undefined ? normalizeValidity(input.validity) : undefined;
	const eventDateProvided = input.eventDate !== undefined;
	const normalizedEventDate = eventDateProvided ? normalizeEventDate(input.eventDate) : undefined;
	if (input.kind !== undefined && !['episode', 'cognition', 'experience'].includes(input.kind)) {
		throw new MemoryV2Error('invalid', '编辑时只能切换经历、认知或经验类别。');
	}
	const dedupeBase = dedupeKeyOf([actor, 'correct', input.id, input.expectedVersion, normalizedOptional(input.title), nextSummary ?? null,
		normalizedOptional(input.body), normalizedOptional(input.conditions), normalizedText(input.subject), normalizedText(input.topic),
		normalizedValidity ?? null, eventDateProvided ? normalizedEventDate ?? null : undefined,
		scopeRequested ? [newScope!.scope.type, newScope!.scope.key] : null,
		input.kind ?? null, input.pinned ?? null, input.pinned === true ? (input.pinGroup ?? 'manual') : null,
		auto ? ['auto', auto.jobId ?? '', auto.sourceIds] : null]);
	// 设为常驻或跨范围扩大前实时复核已提交来源，阻断预览到提交之间尚未落库的撤权或原话变化。
	{
		const preDb = await rt.db.readDb();
		if (preDb && readLibrarySettings(preDb).masterEnabled) {
			const preRecord = loadRecord(preDb, input.id, { includeForgotten: true, includePurged: true });
			if (preRecord && preRecord.version === input.expectedVersion && preRecord.status === 'active' && preRecord.verification === 'ok'
				&& recordScopeAccess(preDb, ctx, preRecord, currentWorkspaceKey, 'write').allowed) {
				const preScopeChanging = Boolean(newScope && (newScope.scope.type !== preRecord.scope.type || newScope.scope.key !== preRecord.scope.key));
				const preSummary = nextSummary ?? preRecord.summary;
				const preBody = correctedBody(preRecord,preSummary,input.body);
				const preConditions = input.conditions !== undefined ? input.conditions.trim() : preRecord.conditions;
				const preSubject = input.subject !== undefined ? input.subject.trim() : (preRecord.subject ?? '');
				const preTopic = input.topic !== undefined ? input.topic.trim() : (preRecord.topic ?? '');
				const preConclusionChanged = preSummary !== preRecord.summary || preBody !== preRecord.body
					|| preConditions !== preRecord.conditions || preSubject !== (preRecord.subject ?? '') || preTopic !== (preRecord.topic ?? '');
				const preDemotes = preRecord.evidenceKind === 'verified' && preConclusionChanged && preRecord.pinned;
				const preDesiredPin = (input.pinned !== undefined ? input.pinned === true : preRecord.pinned) && !preDemotes;
				if (preScopeChanging || preDesiredPin) {
					await assertLiveSourcesReadyForPin(rt, ctx, preRecord);
				}
			}
		}
	}
	const db = await rt.db.writeDb();
	return inTransaction(db, () => {
		actorOf(rt, ctx);
		assertPreviewCurrent(db, ctx, currentWorkspaceKey, rt.now(), input);
		const finish = (value: MemoryV2MutationResult): MemoryV2MutationResult => { commit?.(db, value); return value; };
		const attempt = operationAttempt(db, dedupeBase, input.operationId, actor, 'correct');
		const row = ensureRecordExists(db, input.id);
		const record = loadRecord(db, input.id, { includeForgotten: true, includePurged: true })!;
		recordWritable(db, ctx, record, currentWorkspaceKey);
		assertEditableEvidence(db,record.id);
		const currentVersion = rowNumber(row, 'current_version');
		if (attempt.operation) {
			assertMasterEnabled(db);
			const after = attempt.operation.targets.find(target => target.recordId === input.id)?.afterVersion;
			const resultInfo = attempt.operation.result as { recordId?: string; sourceRecordId?: string; sourceVersion?: number; crossScope?: boolean } | undefined;
			const resultId = resultInfo?.recordId ?? input.id;
			const resultRecord = loadRecord(db, resultId, { includeForgotten: true, includePurged: true });
			if (!resultRecord) throw new MemoryV2Error('invalid', '无法还原重复操作的结果。');
			assertRecordAccess(db, ctx, resultRecord, currentWorkspaceKey, 'write');
			const crossScope = resultInfo?.crossScope === true && resultInfo.sourceRecordId === input.id;
			const sourceRecord = crossScope ? loadRecord(db, input.id, { includeForgotten: true, includePurged: true }) : undefined;
			const reusable = resultRecord.status === 'active' && (resultId !== input.id
				? resultRecord.version === 1 && (!crossScope || (sourceRecord?.status === 'active' && sourceRecord.version === resultInfo?.sourceVersion))
				: currentVersion === after);
			if (reusable) return finish(duplicateMutation(db, ctx, currentWorkspaceKey, attempt.operation));
			if (attempt.explicit) throw new MemoryV2Error('conflict', '目标版本已变化，不能重复提交原操作。', { currentVersion, recordId: input.id });
		}
		if (['forgotten', 'purged', 'superseded'].includes(record.status)) throw new MemoryV2Error('invalid', '此状态的记忆不能更正。');
		// 后台自动更正不得改写人工锁定内容。
		if (auto && record.manualLocked) throw new MemoryV2Error('denied', '人工锁定内容不能被自动更正。', { reason: 'manual-locked' });
		if (currentVersion !== input.expectedVersion) {
			throw new MemoryV2Error('conflict', '这条记忆已在别处变化，请刷新核对后重试。', {
				currentVersion, recordId: input.id,
				current: { title: record.title, summary: record.summary, conditions: record.conditions },
			});
		}
		assertMasterEnabled(db);
		const now = rt.now();
		const versionRow = getVersionRow(db, input.id, currentVersion)!;
		const previous = fieldsFromVersionRow(versionRow);
		const scopeChanging = Boolean(newScope && (newScope.scope.type !== record.scope.type || newScope.scope.key !== record.scope.key));
		if (scopeChanging && newScope) {
			assertScopePromotionEligible(db, record, now);
			if (input.confirmations?.scopeExpansion !== true) {
				throw new MemoryV2Error('confirmation-required', '改变作用范围前需要预览确认。');
			}
			// 跨范围提升只生成用户确认过的独立短摘要：忽略标题、正文、条件、有效期、来源与历史，原记录保持独立。
			const sharedSummary = nextSummary ?? previous.summary;
			const sharedBody = sharedSummary;
			const sharedTitle = titleFromContentSafe(sharedSummary, sharedSummary, undefined);
			const sharedConditions = '';
			assertStorable({ summary: sharedSummary });
			validateTextLimits(sharedSummary, sharedConditions);
			const sharedValidity = {};
			const kind = input.kind ?? record.kind;
			validateKindScope(kind, newScope.scope, ctx);
			const evidenceKind: MemoryV2EvidenceKind = kind === 'topic' ? 'derived' : 'manual';
			assertManualExperienceAllowed(kind, evidenceKind);
			const pinned = input.pinned === true;
			validatePinInput(db, kind, evidenceKind, newScope.scope, { pinned, confirmations: input.confirmations });
			if (binding) registerWorkspace(db,binding,now,ctx?.workspace);
			registerScopeBinding(db, newScope, newScope.bindingWorkspaceKey, binding);
			const newIdValue = insertNewRecord(db, rt, {
				actor, libraryId, scope: newScope.scope, kind, title: sharedTitle, summary: sharedSummary, body: sharedBody,
				conditions: sharedConditions, validity: sharedValidity, evidenceKind,
				sourceIds: [], pinned, pinGroup: input.pinGroup ?? 'manual', now,
			});
			const operationId = operationIdFor(input, attempt.key);
			insertOperation(db, {
				id: operationId, dedupeKey: attempt.key, action: 'correct', actor,
				targets: [{ recordId: newIdValue, beforeVersion: null, afterVersion: 1 }],
				result: { recordId: newIdValue, sourceRecordId: input.id, sourceVersion: currentVersion, crossScope: true,
					states: { [newIdValue]: stateSnapshot({ verification: 'ok', scope: newScope.scope, status: 'active', kind }), [input.id]: stateSnapshot(record) } }, appliedAt: now, undoable: true,
			});
			db.prepare('INSERT INTO change_log(at, action, actor, record_id, detail_json) VALUES (?, ?, ?, ?, ?)')
				.run(now, 'correct', actor, input.id, JSON.stringify({ version: currentVersion, newRecordId: newIdValue }));
			return finish({ record: loadRecord(db, newIdValue)!, operationId, duplicate: false });
		}
		const nextVersion = currentVersion + 1;
		let scope = record.scope;
		if (newScope) {
			scope = newScope.scope;
			if (binding) registerWorkspace(db,binding,now,ctx?.workspace);
			registerScopeBinding(db, newScope, newScope.bindingWorkspaceKey, binding);
			db.prepare('UPDATE records SET scope_type = ?, scope_key = ? WHERE id = ?').run(scope.type, scope.key, input.id);
		}
		const kind = input.kind ?? record.kind;
		validateKindScope(kind, scope, ctx);
		const summaryNext = nextSummary ?? previous.summary;
		const bodyNext = correctedBody(previous,summaryNext,input.body);
		const generatedTitle=previous.title===titleFromContentSafe(previous.summary,previous.body);
		const titleNext = titleFromContentSafe(summaryNext,bodyNext,input.title??(generatedTitle?undefined:previous.title));
		const conditionsNext = input.conditions !== undefined ? input.conditions.trim() : previous.conditions;
		const subjectNext = input.subject !== undefined ? input.subject.trim() : (previous.subject ?? '');
		const topicNext = input.topic !== undefined ? input.topic.trim() : (previous.topic ?? '');
		const eventDateNext = eventDateProvided ? normalizedEventDate : previous.eventDate;
		assertStorable({ title: titleNext, summary: summaryNext, body: bodyNext, conditions: conditionsNext,
			subject: subjectNext, topic: topicNext }, kind === 'task');
		validateTextLimits(summaryNext, conditionsNext);
		// 比较归一化后的真实结论内容：仅改常驻、取消常驻、改标题或未改变结论的保存不得改变证据性质或替换原证据。
		const conclusionChanged = summaryNext !== previous.summary || bodyNext !== previous.body
			|| conditionsNext !== previous.conditions || subjectNext !== (previous.subject ?? '') || topicNext !== (previous.topic ?? '')
			|| (eventDateNext ?? '') !== (previous.eventDate ?? '');
		const previousDirect = evaluateDirectSources(db, input.id, currentVersion, previous.evidenceKind);
		const directSourceRestricted = previousDirect.status !== 'ok';
		let evidenceKind = previous.evidenceKind;
		if (evidenceKind === 'verified' && conclusionChanged) evidenceKind = 'manual';
		if (kind === 'experience' && record.kind !== 'experience' && evidenceKind !== 'verified') {
			throw new MemoryV2Error('invalid', '新建经验必须有已核验的成功凭据；手工方法请保存为认知。', { reason: 'manual-experience-requires-receipt' });
		}
		const nextFields: NewVersionFields = {
			title: titleNext,
			summary: summaryNext,
			body: bodyNext,
			conditions: conditionsNext,
			validity: normalizedValidity !== undefined ? normalizedValidity : previous.validity,
			...(eventDateNext ? { eventDate: eventDateNext } : {}),
			evidenceKind,
			status: previous.status,
			manualLocked: auto ? false : true,
			...(subjectNext ? { subject: subjectNext } : {}),
			...(topicNext ? { topic: topicNext } : {}),
		};
		const wasPinned = record.pinned;
		const requestedPinned = input.pinned !== undefined ? input.pinned === true : wasPinned;
		let desiredPinned = requestedPinned;
		// 已验证经验修改结论后失去验证资格，不能继续以未验证经验常驻，自动取消常驻。
		if (previous.evidenceKind === 'verified' && evidenceKind !== 'verified' && wasPinned) desiredPinned = false;
		// 编辑新增或保留常驻时，与直接设置常驻共用完整资格判定，并在写事务内重新核验条目状态、直接来源与完整依赖。
		if (desiredPinned) {
			assertPinEligible(db, {
				id: input.id, kind, evidenceKind, scope, status: record.status,
				verification: record.verification, validity: record.validity,
			}, now, { nextValidity: nextFields.validity });
			if (!wasPinned && input.confirmations?.pin !== true) {
				throw new MemoryV2Error('confirmation-required', '设为常驻前需要预览确认。');
			}
		}
		const previousPin = db.prepare('SELECT pin_group, rank FROM pins WHERE record_id = ? AND pinned = 1').get(input.id);
		const pinChanged = desiredPinned !== wasPinned;
		let sources: string[];
		if (auto) {
			// 后台更正必须关联本次获准的新来源，而不是沿用旧任务证据。
			sources = [...auto.sourceIds];
			insertRecordSources(db, input.id, nextVersion, sources);
		} else if ((evidenceKind === 'manual' || evidenceKind === 'derived') && conclusionChanged && !directSourceRestricted) {
			const manual = insertManualSource(db, input.id, nextVersion, nextFields.summary, actor, now);
			sources = [manual];
			insertRecordSources(db, input.id, nextVersion, sources);
		} else {
			sources = copyVersionSources(db, input.id, currentVersion, nextVersion);
		}
		insertVersionRow(db, input.id, nextVersion, nextFields, now);
		// 普通编辑不改变原有核验状态；失效记录不能因为改标题或改字就恢复。
		db.prepare('UPDATE records SET current_version = ?, updated_at = ?, kind = ?, verification = ? WHERE id = ?')
			.run(nextVersion, now, kind, record.verification, input.id);
		advanceDependencyVersions(db, input.id, currentVersion, nextVersion);
		let pinConfigVersionAfter: number | undefined;
		if (pinChanged) {
			const currentConfig = metaNumber(db, 'pin_config_version');
			const nextConfig = currentConfig + 1;
			if (desiredPinned) {
				db.prepare('INSERT OR REPLACE INTO pins(record_id, pinned, pin_group, rank, config_version, updated_at) VALUES (?, 1, ?, ?, ?, ?)')
					.run(input.id, input.pinGroup ?? 'manual', nextPinRank(db, input.pinGroup ?? 'manual'), nextConfig, now);
			} else {
				db.prepare('DELETE FROM pins WHERE record_id = ?').run(input.id);
			}
			setMetaNumber(db, 'pin_config_version', nextConfig);
			pinConfigVersionAfter = nextConfig;
		}
		invalidateDependents(db, input.id, 'record-corrected', now);
		const operationId = operationIdFor(input, attempt.key);
		const pinState = pinChanged
			? { [input.id]: previousPin
				? { pinned: true, pinGroup: rowString(previousPin, 'pin_group') || 'manual', rank: rowNumber(previousPin, 'rank') }
				: { pinned: false } }
			: undefined;
		insertOperation(db, {
			id: operationId, dedupeKey: attempt.key, action: 'correct', actor,
			targets: [{ recordId: input.id, beforeVersion: currentVersion, afterVersion: nextVersion }],
			result: { recordId: input.id, states: { [input.id]: stateSnapshot(record) }, ...(pinState ? { pins: pinState } : {}),
				...(pinConfigVersionAfter !== undefined ? { pinConfigVersionAfter } : {}) }, appliedAt: now, undoable: true,
			...(auto?.jobId ? { jobId: auto.jobId } : {}),
		});
		db.prepare('INSERT INTO change_log(at, action, actor, record_id, detail_json) VALUES (?, ?, ?, ?, ?)')
			.run(now, 'correct', actor, input.id, JSON.stringify({ version: nextVersion }));
		return finish({ record: loadRecord(db, input.id)!, operationId, duplicate: false });
	});
}

export async function supersedeRecord(rt: MemoryV2Internal, ctx: MemoryV2Context | undefined, input: MemoryV2SupersedeRecordInput, commit?: MutationCommit<MemoryV2SupersedeResult>, auto?: { jobId?: string }): Promise<MemoryV2SupersedeResult> {
	const actor = actorOf(rt, ctx);
	await assertContextWritable(rt, ctx);
	const currentWorkspaceKey = await workspaceKeyOf(rt, ctx);
	const binding = await workspaceBindingFor(rt, ctx);
	const libraryId = await libraryIdOf(rt);
	const requestedScope = input.scope || input.scopeType ? await resolveScope(rt, ctx, { scope: input.scope, scopeType: input.scopeType }) : undefined;
	const kindInput = input.kind;
	const prepared = validateCreateFields(await rt.db.writeDb(), input, kindInput ?? 'cognition', input.evidenceKind);
	let scopeChangingPreview = false;
	{
		const dbCheck = await rt.db.writeDb();
		const existingRow = getRecordRow(dbCheck, input.id);
		const existingScope = existingRow
			? { type: rowString(existingRow, 'scope_type') as MemoryV2Scope['type'], key: rowString(existingRow, 'scope_key') }
			: undefined;
		const preScope = requestedScope?.scope ?? existingScope;
		scopeChangingPreview = Boolean(requestedScope && existingScope
			&& (requestedScope.scope.type !== existingScope.type || requestedScope.scope.key !== existingScope.key));
		if (preScope && !scopeChangingPreview) precheckSourceBlocks(dbCheck, prepared.sourceIds, prepared.summary, preScope);
	}
	if (!scopeChangingPreview) {
		for (const sourceId of prepared.sourceIds) {
			const verified = await verifySource(rt, ctx, sourceId);
			if (verified.status !== 'active' && verified.status !== 'blocked') {
				throw new MemoryV2Error('source-invalid', '来源当前未通过核验或被排除。', { reason: verified.status });
			}
		}
	}
	const dedupeBase = dedupeKeyOf([actor, 'supersede', input.id, input.expectedVersion, kindInput ?? '', prepared.title,
		prepared.summary, prepared.body, prepared.conditions, prepared.validity.from ?? null, prepared.validity.until ?? null, prepared.eventDate ?? null,
		requestedScope ? [requestedScope.scope.type, requestedScope.scope.key] : null, prepared.sourceIds, input.pinned === true,
		input.pinned === true ? (input.pinGroup ?? 'manual') : null, normalizedText(input.subject), normalizedText(input.topic),
		input.evidenceKind ?? '']);
	const db = await rt.db.writeDb();
	return inTransaction(db, () => {
		actorOf(rt, ctx);
		assertPreviewCurrent(db, ctx, currentWorkspaceKey, rt.now(), input);
		const finish = (value: MemoryV2SupersedeResult): MemoryV2SupersedeResult => { commit?.(db, value); return value; };
		const attempt = operationAttempt(db, dedupeBase, input.operationId, actor, 'supersede');
		const row = ensureRecordExists(db, input.id);
		const record = loadRecord(db, input.id, { includeForgotten: true, includePurged: true })!;
		recordWritable(db, ctx, record, currentWorkspaceKey);
		assertEditableEvidence(db,record.id);
		if (auto && record.manualLocked) throw new MemoryV2Error('denied','人工锁定内容不能被自动取代。',{reason:'manual-locked'});
		const currentVersion = rowNumber(row, 'current_version');
		if (attempt.operation) {
			assertMasterEnabled(db);
			const oldAfter = attempt.operation.targets.find(target => target.recordId === input.id)?.afterVersion;
			const resultInfo = attempt.operation.result as { recordId?: string; sourceRecordId?: string; sourceVersion?: number; crossScope?: boolean } | undefined;
			const newIdResult = resultInfo?.recordId;
			const newRecord = newIdResult ? loadRecord(db, newIdResult, { includeForgotten: true, includePurged: true }) : undefined;
			const oldRecord = loadRecord(db, input.id, { includeForgotten: true, includePurged: true });
			if (newRecord) assertRecordAccess(db, ctx, newRecord, currentWorkspaceKey, 'write');
			if (oldRecord) assertRecordAccess(db, ctx, oldRecord, currentWorkspaceKey, 'write');
			const crossScope = resultInfo?.crossScope === true && resultInfo.sourceRecordId === input.id;
			const reusable = Boolean(newRecord && oldRecord && newRecord.status === 'active' && newRecord.version === 1
				&& (crossScope
					? oldRecord.status === 'active' && oldRecord.version === resultInfo?.sourceVersion
					: oldRecord.status === 'superseded' && oldRecord.version === oldAfter));
			if (reusable) {
				return finish({ ...duplicateMutation(db, ctx, currentWorkspaceKey, attempt.operation, () => ({ superseded: oldRecord! })), superseded: oldRecord! });
			}
			if (attempt.explicit) throw new MemoryV2Error('conflict', '目标版本已变化，不能重复提交原操作。', { currentVersion, recordId: input.id });
		}
		if (['forgotten', 'purged', 'superseded'].includes(record.status)) throw new MemoryV2Error('invalid', '此状态的记忆不能被取代。');
		if (currentVersion !== input.expectedVersion) {
			throw new MemoryV2Error('conflict', '这条记忆已在别处变化，请刷新核对后重试。', { currentVersion, recordId: input.id });
		}
		assertMasterEnabled(db);
		const now = rt.now();
		const scope = requestedScope ? requestedScope.scope : record.scope;
		const kind = kindInput ?? record.kind;
		validateKindScope(kind, scope, ctx);
		const changed = scope.type !== record.scope.type || scope.key !== record.scope.key;
		if (changed) {
			assertScopePromotionEligible(db, record, now);
			if (input.confirmations?.scopeExpansion !== true) throw new MemoryV2Error('confirmation-required', '改变作用范围前需要预览确认。');
			// 跨范围取代只生成独立确认短摘要：不携带原标题、正文、条件、来源与历史，也不建立指向旧记录的关系。
			const sharedSummary = prepared.summary;
			validateTextLimits(sharedSummary, '');
			const evidenceKind: MemoryV2EvidenceKind = kind === 'topic' ? 'derived' : 'manual';
			assertManualExperienceAllowed(kind, evidenceKind);
			const pinned = input.pinned === true;
			validatePinInput(db, kind, evidenceKind, scope, { pinned, confirmations: input.confirmations });
			if (binding) registerWorkspace(db,binding,now,ctx?.workspace);
			registerScopeBinding(db, requestedScope!, requestedScope!.bindingWorkspaceKey, binding);
			const newIdValue = insertNewRecord(db, rt, {
				actor, libraryId, scope, kind, title: titleFromContentSafe(sharedSummary, sharedSummary), summary: sharedSummary,
				body: sharedSummary, conditions: '', validity: {}, evidenceKind, sourceIds: [], pinned,
				pinGroup: input.pinGroup ?? 'manual', now,
			});
			const operationId = operationIdFor(input, attempt.key);
			insertOperation(db, {
				id: operationId, dedupeKey: attempt.key, action: 'supersede', actor,
				targets: [{ recordId: newIdValue, beforeVersion: null, afterVersion: 1 }],
				result: { recordId: newIdValue, sourceRecordId: input.id, sourceVersion: currentVersion, crossScope: true,
					states: { [newIdValue]: stateSnapshot({ verification: 'ok', scope, status: 'active', kind }) } }, appliedAt: now, undoable: true,
				...(auto?.jobId ? { jobId: auto.jobId } : {}),
			});
			db.prepare('INSERT INTO change_log(at, action, actor, record_id, detail_json) VALUES (?, ?, ?, ?, ?)')
				.run(now, 'supersede', actor, input.id, JSON.stringify({ newRecordId: newIdValue }));
			return finish({ record: loadRecord(db, newIdValue)!, superseded: loadRecord(db, input.id)!, operationId, duplicate: false });
		}
		if (requestedScope) {
			if (binding) registerWorkspace(db,binding,now,ctx?.workspace);
			registerScopeBinding(db, requestedScope, requestedScope.bindingWorkspaceKey, binding);
		}
		const effectiveBindingWorkspace = scope.type === 'workspace' ? scope.key : scope.type === 'personal' ? null : currentWorkspaceKey;
		const rows = sourceRowsAndValidate(db, ctx, currentWorkspaceKey, prepared.sourceIds, prepared.summary, kind, scope, effectiveBindingWorkspace);
		const evidenceKind = resolveEvidenceKind(kind, prepared.evidenceKindInput, prepared.sourceIds, rows);
		assertManualExperienceAllowed(kind, evidenceKind);
		const effectiveInput: MemoryV2CreateRecordInput = { ...input, pinned: input.pinned === true };
		validatePinInput(db, kind, evidenceKind, scope, effectiveInput);
		invalidateDependents(db, input.id, 'record-superseded', now);
		const newIdValue = insertNewRecord(db, rt, {
			actor, libraryId, scope, kind, title: prepared.title, summary: prepared.summary, body: prepared.body,
			conditions: prepared.conditions, validity: prepared.validity, ...(prepared.eventDate ? { eventDate: prepared.eventDate } : {}), evidenceKind,
			...(typeof input.subject === 'string' ? { subject: input.subject } : {}),
			...(typeof input.topic === 'string' ? { topic: input.topic } : {}),
			sourceIds: prepared.sourceIds, pinned: input.pinned === true, pinGroup: input.pinGroup ?? 'manual', now, manualLocked: !auto,
		});
		const oldFields = fieldsFromVersionRow(getVersionRow(db, input.id, currentVersion)!);
		const oldNextVersion = currentVersion + 1;
		insertVersionRow(db, input.id, oldNextVersion, { ...oldFields, status: 'superseded' }, now);
		copyVersionSources(db, input.id, currentVersion, oldNextVersion);
		db.prepare("UPDATE records SET status = 'superseded', current_version = ?, updated_at = ? WHERE id = ?")
			.run(oldNextVersion, now, input.id);
		advanceDependencyVersions(db, input.id, currentVersion, oldNextVersion);
		db.prepare(`INSERT INTO relations(id, kind, from_id, from_version, to_id, to_version, created_at, created_by)
			VALUES (?, 'supersedes', ?, 1, ?, ?, ?, ?)`)
			.run(newId('rel'), newIdValue, input.id, oldNextVersion, now, actor);
		const operationId = operationIdFor(input, attempt.key);
		insertOperation(db, {
			id: operationId, dedupeKey: attempt.key, action: 'supersede', actor,
			targets: [
				{ recordId: input.id, beforeVersion: currentVersion, afterVersion: oldNextVersion },
				{ recordId: newIdValue, beforeVersion: null, afterVersion: 1 },
			],
			result: { recordId: newIdValue, supersededId: input.id, states: { [newIdValue]: stateSnapshot({ verification: 'ok', scope, status: 'active', kind }), [input.id]: stateSnapshot(record) } }, appliedAt: now, undoable: true,
			...(auto?.jobId ? { jobId: auto.jobId } : {}),
		});
		db.prepare('INSERT INTO change_log(at, action, actor, record_id, detail_json) VALUES (?, ?, ?, ?, ?)')
			.run(now, 'supersede', actor, input.id, JSON.stringify({ newRecordId: newIdValue }));
		return finish({
			record: loadRecord(db, newIdValue)!, superseded: loadRecord(db, input.id)!, operationId, duplicate: false,
		});
	});
}

function assertRestoreEligible(db: SqliteDatabase, recordId: string, version: number, now: number): void {
	const versionRow = getVersionRow(db, recordId, version);
	if (!versionRow) throw new MemoryV2Error('not-found', '找不到当前记忆版本。');
	const evidenceKind = rowString(versionRow, 'evidence_kind');
	const rows = sourceIdsForVersion(db, recordId, version).map(id => getSourceRow(db, id)).filter((item): item is Row => Boolean(item));
	let usable = 0;
	let verifiedReceipt = false;
	for (const row of rows) {
		const status = rowString(row, 'status');
		if (isSourceRowBlocked(db, row) || status !== 'active') throw new MemoryV2Error('source-invalid', '来源已失效或被排除，不能恢复。', { reason: `source-${isSourceRowBlocked(db, row) ? 'blocked' : status}` });
		const kind = rowString(row, 'kind');
		const verification = rowString(row, 'verification') || undefined;
		if (kind === 'receipt' && verification !== 'verified') {
			throw new MemoryV2Error('source-invalid', '工具回执未完整成功，不能恢复。', { reason: verification ?? 'receipt-missing' });
		}
		if (kind !== 'manual' && verification !== undefined && verification !== 'verified') {
			throw new MemoryV2Error('source-invalid', '来源核验不完整，不能恢复。', { reason: verification });
		}
		if (kind === 'receipt' && verification === 'verified') verifiedReceipt = true;
		usable += 1;
	}
	if (evidenceKind === 'verified' && !verifiedReceipt) {
		throw new MemoryV2Error('source-invalid', '已验证经验缺少完整成功回执，不能恢复。', { reason: 'missing-verified-receipt' });
	}
	if (!usable) throw new MemoryV2Error('source-invalid', '缺少有效来源，不能恢复。');
	if (!dependenciesReady(db, recordId, now)) {
		throw new MemoryV2Error('invalid', '依赖前提尚未有效，不能恢复。', { reason: 'dependency-invalidated' });
	}
}

async function lifecycleMutation(rt: MemoryV2Internal, ctx: MemoryV2Context | undefined, input: MemoryV2VersionMutationInput & {
	action: 'disable' | 'restore' | 'forget';
}, commit?: MutationCommit<MemoryV2MutationResult>): Promise<MemoryV2MutationResult> {
	const actor = actorOf(rt, ctx);
	await assertContextWritable(rt, ctx);
	const currentWorkspaceKey = await workspaceKeyOf(rt, ctx);
	if (input.action === 'restore') {
		const preDb = await rt.db.readDb();
		if (preDb) {
			const preRow = getRecordRow(preDb, input.id);
			const preRecord = preRow ? loadRecord(preDb, input.id, { includeForgotten: true, includePurged: true }) : undefined;
			if (preRow && preRecord && preRecord.status === 'disabled') {
				recordWritable(preDb, ctx, preRecord, currentWorkspaceKey);
				const version = rowNumber(preRow, 'current_version');
				assertRestoreEligible(preDb, input.id, version, rt.now());
				for (const sourceId of sourceIdsForVersion(preDb, input.id, version)) {
					const source = getSourceRow(preDb, sourceId);
					if (!source) throw new MemoryV2Error('source-invalid', '恢复目标的来源已不存在。');
					await revalidateSourceForRestore(rt, ctx, source, preRecord.scope);
				}
			}
		}
	}
	const dedupeBase = dedupeKeyOf([actor, input.action, input.id, input.expectedVersion]);
	const db = await rt.db.writeDb();
	return inTransaction(db, () => {
		actorOf(rt, ctx);
		const finish = (value: MemoryV2MutationResult): MemoryV2MutationResult => { commit?.(db, value); return value; };
		const attempt = operationAttempt(db, dedupeBase, input.operationId, actor, input.action);
		const row = ensureRecordExists(db, input.id);
		const record = loadRecord(db, input.id, { includeForgotten: true, includePurged: true })!;
		recordWritable(db, ctx, record, currentWorkspaceKey);
		const currentVersion = rowNumber(row, 'current_version');
		if (attempt.operation) {
			const after = attempt.operation.targets.find(target => target.recordId === input.id)?.afterVersion;
			const expectedStatus = input.action === 'disable' ? 'disabled' : input.action === 'restore' ? 'active' : 'forgotten';
			const reusable = currentVersion === after && record.status === expectedStatus;
			if (reusable) return finish(duplicateMutation(db, ctx, currentWorkspaceKey, attempt.operation));
			if (attempt.explicit) throw new MemoryV2Error('conflict', '目标版本已变化，不能重复提交原操作。', { currentVersion, recordId: input.id });
		}
		if (currentVersion !== input.expectedVersion) {
			throw new MemoryV2Error('conflict', '这条记忆已在别处变化，请刷新核对后重试。', { currentVersion, recordId: input.id });
		}
		if (input.action === 'disable') {
			if (['disabled', 'forgotten', 'purged', 'superseded'].includes(record.status)) throw new MemoryV2Error('invalid', '此状态的记忆不能停用。');
		} else if (input.action === 'restore') {
			if (record.status !== 'disabled') throw new MemoryV2Error('invalid', '只有已停用的记忆可以恢复。');
			// 写入事务内再次核验来源与完整依赖链，防止预检后状态变化。
			assertRestoreEligible(db, input.id, currentVersion, rt.now());
		} else if (['forgotten', 'purged', 'superseded'].includes(record.status)) {
			throw new MemoryV2Error('invalid', '此状态的记忆不能再次忘记。');
		}
		const now = rt.now();
		const versionRow = getVersionRow(db, input.id, currentVersion)!;
		const previous = fieldsFromVersionRow(versionRow);
		const nextStatus = input.action === 'disable' ? 'disabled' : input.action === 'restore' ? 'active' : 'forgotten';
		const nextVersion = currentVersion + 1;
		insertVersionRow(db, input.id, nextVersion, { ...previous, status: nextStatus }, now);
		copyVersionSources(db, input.id, currentVersion, nextVersion);
		let forgottenPin: { pinGroup: string; rank: number } | undefined;
		if (input.action === 'forget') {
			db.prepare("UPDATE records SET status = 'forgotten', current_version = ?, updated_at = ?, deleted_at = ? WHERE id = ?")
				.run(nextVersion, now, now, input.id);
			const pinRow = db.prepare('SELECT pin_group, rank FROM pins WHERE record_id = ? AND pinned = 1').get(input.id);
			if (pinRow) {
				forgottenPin = { pinGroup: rowString(pinRow, 'pin_group') || 'manual', rank: rowNumber(pinRow, 'rank') };
				const nextConfig = metaNumber(db, 'pin_config_version') + 1;
				db.prepare('DELETE FROM pins WHERE record_id = ?').run(input.id);
				setMetaNumber(db, 'pin_config_version', nextConfig);
			}
			const sourceIds = sourceIdsForVersion(db, input.id, currentVersion);
			const sourceRows = sourceIds.map(id => getSourceRow(db, id)).filter((item): item is Row => Boolean(item));
			addForgottenBlocks(db, {
				recordId: input.id,
				summary: previous.summary, body: previous.body, conditions: previous.conditions, title: previous.title, now,
				scope: record.scope,
				sources: sourceRows.map(item => ({ identityKey: rowString(item, 'identity_key'), blockKey: rowString(item, 'block_key') })),
			});
			invalidateDependents(db, input.id, 'record-forgotten', now);
		} else {
			db.prepare('UPDATE records SET status = ?, current_version = ?, updated_at = ? WHERE id = ?')
				.run(nextStatus, nextVersion, now, input.id);
			if (input.action === 'disable') invalidateDependents(db, input.id, 'record-disabled', now);
		}
		advanceDependencyVersions(db, input.id, currentVersion, nextVersion);
		const operationId = operationIdFor(input, attempt.key);
		insertOperation(db, {
			id: operationId, dedupeKey: attempt.key, action: input.action, actor,
			targets: [{ recordId: input.id, beforeVersion: currentVersion, afterVersion: nextVersion }],
			result: { recordId: input.id, ...(forgottenPin ? { forgottenPin } : {}), states: { [input.id]: stateSnapshot(record) } }, appliedAt: now, undoable: true,
		});
		db.prepare('INSERT INTO change_log(at, action, actor, record_id, detail_json) VALUES (?, ?, ?, ?, ?)')
			.run(now, input.action, actor, input.id, JSON.stringify({ version: nextVersion }));
		return finish({ record: loadRecord(db, input.id, { includeForgotten: true })!, operationId, duplicate: false });
	});
}

export async function disableRecord(rt: MemoryV2Internal, ctx: MemoryV2Context | undefined, input: MemoryV2VersionMutationInput, commit?: MutationCommit<MemoryV2MutationResult>): Promise<MemoryV2MutationResult> {
	return lifecycleMutation(rt, ctx, { ...input, action: 'disable' }, commit);
}

export async function restoreRecord(rt: MemoryV2Internal, ctx: MemoryV2Context | undefined, input: MemoryV2VersionMutationInput): Promise<MemoryV2MutationResult> {
	return lifecycleMutation(rt, ctx, { ...input, action: 'restore' });
}

export async function forgetRecord(rt: MemoryV2Internal, ctx: MemoryV2Context | undefined, input: MemoryV2VersionMutationInput, commit?: MutationCommit<MemoryV2MutationResult>): Promise<MemoryV2MutationResult> {
	return lifecycleMutation(rt, ctx, { ...input, action: 'forget' }, commit);
}

export async function preparePurge(rt: MemoryV2Internal, ctx: MemoryV2Context | undefined, id: string): Promise<MemoryV2PurgePreview> {
	const actor = actorOf(rt, ctx);
	await assertContextWritable(rt, ctx);
	const currentWorkspaceKey = await workspaceKeyOf(rt, ctx);
	const db = await rt.db.writeDb();
	return inTransaction(db, () => {
		actorOf(rt, ctx);
		const row = ensureRecordExists(db, id);
		const record = loadRecord(db, id, { includeForgotten: true, includePurged: true })!;
		recordWritable(db, ctx, record, currentWorkspaceKey);
		const versions = rowNumber(db.prepare('SELECT COUNT(*) AS c FROM record_versions WHERE record_id = ?').get(id), 'c');
		const operations = db.prepare('SELECT targets_json FROM operations WHERE undoable = 1 AND undone_by IS NULL').all() as Row[];
		const undoOperations = operations.filter(op => {
			try { return (JSON.parse(rowString(op, 'targets_json')) as MemoryV2OperationTarget[]).some(target => target.recordId === id); } catch { return false; }
		}).length;
		const derivedItems = rowNumber(db.prepare('SELECT COUNT(DISTINCT derived_id) AS c FROM derived_inputs WHERE record_id = ?').get(id), 'c');
		const relations = rowNumber(db.prepare('SELECT COUNT(*) AS c FROM relations WHERE from_id = ? OR to_id = ?').get(id, id), 'c');
		const sources = rowNumber(db.prepare('SELECT COUNT(DISTINCT source_id) AS c FROM record_sources WHERE record_id = ?').get(id), 'c');
		const token = 'purge_' + randomUUID();
		db.prepare('INSERT INTO purge_requests(token, record_id, expected_version, owner_context, created_at) VALUES (?, ?, ?, ?, ?)')
			.run(token, id, rowNumber(row, 'current_version'), actor, rt.now());
		return {
			recordId: id, token, versions, undoOperations, derivedItems, relations, sources, requiresSecondConfirmation: true,
		};
	});
}

export async function purgeRecord(rt: MemoryV2Internal, ctx: MemoryV2Context | undefined, input: { id: string; token: string }): Promise<MemoryV2PurgeResult> {
	const actor = actorOf(rt, ctx);
	await assertContextWritable(rt, ctx);
	const currentWorkspaceKey = await workspaceKeyOf(rt, ctx);
	const db = await rt.db.writeDb();
	return inTransaction(db, () => {
		actorOf(rt, ctx);
		const row = ensureRecordExists(db, input.id);
		const record = loadRecord(db, input.id, { includeForgotten: true, includePurged: true })!;
		recordWritable(db, ctx, record, currentWorkspaceKey);
		const now = rt.now();
		if (record.status === 'purged' || rowString(row, 'purged_at')) {
			const blocks = rowNumber(db.prepare('SELECT COUNT(*) AS c FROM source_blocks').get(), 'c');
			const tombstone = db.prepare('SELECT versions FROM purge_tombstones WHERE record_id = ?').get(input.id);
			return { purged: true, alreadyPurged: true, recordId: input.id, clearedVersions: rowNumber(tombstone, 'versions'), retainedSourceBlocks: blocks };
		}
		const request = db.prepare('SELECT * FROM purge_requests WHERE token = ?').get(input.token);
		if (!request || rowString(request, 'record_id') !== input.id || rowString(request, 'owner_context') !== actor
			|| (request.consumed_at !== null && request.consumed_at !== undefined)) {
			throw new MemoryV2Error('denied', '彻底清除确认无效或已过期。', { reason: 'purge-token' });
		}
		const currentVersion = rowNumber(row, 'current_version');
		const expectedVersion = rowNumber(request, 'expected_version', -1);
		// 同一事务内复核确认主体、目标与版本；预览后发生过修改就必须重新确认。
		if (expectedVersion !== currentVersion) {
			throw new MemoryV2Error('conflict', '彻底清除预览后这条记忆已变化，请重新核对并确认。', {
				reason: 'purge-token-stale', currentVersion, expectedVersion,
			});
		}
		const scope = record.scope;
		const versions = db.prepare('SELECT * FROM record_versions WHERE record_id = ? ORDER BY version').all(input.id) as Row[];
		const sourceIds = new Set<string>();
		for (const version of versions) {
			for (const id of sourceIdsForVersion(db, input.id, rowNumber(version, 'version'))) sourceIds.add(id);
		}
		const sourceRows = [...sourceIds].map(id => getSourceRow(db, id)).filter((item): item is Row => Boolean(item));
		discardLegacyProgress(db, rt.ownerContext);
		const purgedContentHashes: string[] = [];
		for (const version of versions) {
			purgedContentHashes.push(...contentHashes(rowString(version, 'summary'), rowString(version, 'body'),
				rowString(version, 'conditions'), rowString(version, 'title')));
			addForgottenBlocks(db, {
				recordId: input.id,
				summary: rowString(version, 'summary'), body: rowString(version, 'body'),
				conditions: rowString(version, 'conditions'), title: rowString(version, 'title'), now,
				scope,
				sources: sourceRows.map(item => ({ identityKey: rowString(item, 'identity_key'), blockKey: rowString(item, 'block_key') })),
			});
		}
		if(db.prepare("SELECT 1 FROM sqlite_master WHERE name='wiki_sources'").get()) {
			const doc=db.prepare(`SELECT d.scope,d.path,v.summary FROM wiki_documents d JOIN record_versions v ON v.record_id=d.record
				WHERE d.record=? AND v.version=1`).get(input.id);
			if(doc) {
				const ref=JSON.parse(String(doc.path)) as {path:string;chunk:number;line:number};
				db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES('prune_document_vectors',?)").run(randomUUID());
				const key='wiki-doc:'+sha256(JSON.stringify([doc.scope,ref.path,ref.chunk,ref.line,String(doc.summary).trim()]));
				db.prepare("INSERT OR IGNORE INTO source_blocks VALUES(?,'document','record-purged',?)").run(key,now);
			}
			db.prepare('DELETE FROM wiki_questions WHERE record=?').run(input.id);
			db.prepare(`DELETE FROM wiki_gaps WHERE NOT EXISTS(SELECT 1 FROM wiki_questions q
				WHERE q.topic=wiki_gaps.topic AND q.question=wiki_gaps.question AND q.role='question')`).run();
			db.prepare('DELETE FROM wiki_links WHERE proof=?').run(input.id);
			db.prepare('DELETE FROM wiki_support WHERE record=?').run(input.id);
		}
		invalidateDependents(db, input.id, 'record-purged', now);
		db.prepare('DELETE FROM record_versions WHERE record_id = ?').run(input.id);
		db.prepare('DELETE FROM record_sources WHERE record_id = ?').run(input.id);
		const ownedSourceIds = sourceRows.map(row => rowString(row, 'id')).filter(Boolean);
		if (ownedSourceIds.length) {
			// 只把没有其他条目再引用的独占来源转为无正文屏蔽标记；绝不再保留有效状态。
			const exclusive = db.prepare(`SELECT id, block_key FROM sources
				WHERE id IN (${ownedSourceIds.map(() => '?').join(',')})
				AND NOT EXISTS (SELECT 1 FROM record_sources rs WHERE rs.source_id = sources.id)`).all(...ownedSourceIds) as Row[];
			for (const source of exclusive) {
				const sourceId = rowString(source, 'id');
				const blockKey = rowString(source, 'block_key');
				db.prepare(`UPDATE sources SET status = 'blocked', block_reason = 'record-purged', verification = 'excluded',
					conversation_id = NULL, task_id = NULL, message_id = NULL, call_id = NULL, branch_key = NULL, ordinal = NULL,
					instruction_fingerprint = NULL, content_fingerprint = NULL, workspace_key = NULL, locator_json = '{}'
					WHERE id = ?`).run(sourceId);
				if (blockKey) {
					db.prepare('INSERT OR IGNORE INTO source_blocks(key, kind, reason, created_at) VALUES (?, ?, ?, ?)')
						.run(blockKey, 'source', 'record-purged', now);
				}
			}
		}
		db.prepare('DELETE FROM pins WHERE record_id = ?').run(input.id);
		// 彻底清除要删除可还原正文与关系，但保留指向被清除上游的无正文依赖事实，防止下游复核绕过前提缺失。
		db.prepare("DELETE FROM relations WHERE from_id = ? OR (to_id = ? AND kind != 'depends')").run(input.id, input.id);
		db.prepare('DELETE FROM derived_inputs WHERE record_id = ?').run(input.id);
		if(db.prepare("SELECT 1 FROM sqlite_master WHERE name='wiki_documents'").get()) {
			db.prepare('DELETE FROM wiki_documents WHERE record=?').run(input.id);
			db.prepare('DELETE FROM wiki_assignment WHERE record=?').run(input.id);
			db.prepare('DELETE FROM wiki_actions WHERE instr(previous,?)>0 OR EXISTS(SELECT 1 FROM wiki_members m WHERE m.record_id=? AND instr(previous,m.topic_id)>0)').run(input.id,input.id);
		}
		db.prepare('UPDATE records SET subject = NULL, topic = NULL, status = ?, purged_at = ?, updated_at = ?, verification = ?, invalidation_reason = ? WHERE id = ?')
			.run('purged', now, now, 'invalid', 'purged', input.id);
		db.prepare('UPDATE purge_requests SET consumed_at = ? WHERE token = ?').run(now, input.token);
		db.prepare("UPDATE operations SET undoable = 0, undone_by = COALESCE(undone_by, 'purged'), result_json = ? WHERE targets_json LIKE ?")
			.run(JSON.stringify({ recordId: input.id, purged: true }), '%' + input.id + '%');
		db.prepare('INSERT OR REPLACE INTO purge_tombstones(record_id, versions, purged_at) VALUES (?, ?, ?)').run(input.id, versions.length, now);
		// 彻底清除关联待办与撤销副本中的原话、正文和成功凭据；已终结待办只保留无正文状态。
		const resultNeedle = '%"id":' + JSON.stringify(input.id) + '%';
		db.prepare(`UPDATE pending_writes SET status = CASE WHEN status = 'preview' THEN 'stale' ELSE status END,
			reason = CASE WHEN status = 'preview' THEN 'purged' ELSE reason END, quote = '', text = NULL, result_json = NULL
			WHERE target_id = ? OR operation_id IN (SELECT id FROM operations WHERE targets_json LIKE ?) OR result_json LIKE ?`)
			.run(input.id, '%' + input.id + '%', resultNeedle);
		db.prepare("UPDATE write_undo_tokens SET quote = '', consumed_at = COALESCE(consumed_at, ?) WHERE record_ids_json LIKE ? OR operation_id IN (SELECT id FROM operations WHERE targets_json LIKE ?)")
			.run(now, '%' + JSON.stringify(input.id) + '%', '%' + input.id + '%');
		db.prepare("UPDATE pending_writes SET quote = '', text = NULL WHERE status IN ('applied', 'cancelled', 'stale')").run();
		db.prepare("UPDATE write_undo_tokens SET quote = '' WHERE quote != ''").run();
		db.prepare('INSERT INTO change_log(at, action, actor, record_id, detail_json) VALUES (?, ?, ?, ?, ?)')
			.run(now, 'purge', actor, input.id, JSON.stringify({ versions: versions.length, contentHashes: [...new Set(purgedContentHashes)] }));
		const blocks = rowNumber(db.prepare('SELECT COUNT(*) AS c FROM source_blocks').get(), 'c');
		return { purged: true, alreadyPurged: false, recordId: input.id, clearedVersions: versions.length, retainedSourceBlocks: blocks };
	});
}

export async function setPin(rt: MemoryV2Internal, ctx: MemoryV2Context | undefined, input: MemoryV2PinInput, commit?: MutationCommit<MemoryV2MutationResult & { configVersion: number }>): Promise<MemoryV2MutationResult & { configVersion: number }> {
	const actor = actorOf(rt, ctx);
	await assertContextWritable(rt, ctx);
	const currentWorkspaceKey = await workspaceKeyOf(rt, ctx);
	if (input.pinned === true) {
		const preDb = await rt.db.readDb();
		if (preDb && readLibrarySettings(preDb).masterEnabled) {
			const preRecord = loadRecord(preDb, input.id, { includeForgotten: true, includePurged: true });
			if (preRecord && !preRecord.pinned && preRecord.status === 'active' && preRecord.verification === 'ok'
				&& recordScopeAccess(preDb, ctx, preRecord, currentWorkspaceKey, 'write').allowed) {
				await assertLiveSourcesReadyForPin(rt, ctx, preRecord);
			}
		}
	}
	const db = await rt.db.writeDb();
	return inTransaction(db, () => {
		actorOf(rt, ctx);
		assertPreviewCurrent(db, ctx, currentWorkspaceKey, rt.now(), input);
		const finish = (value: MemoryV2MutationResult & { configVersion: number }): MemoryV2MutationResult & { configVersion: number } => { commit?.(db, value); return value; };
		const record = loadRecord(db, input.id, { includeForgotten: true, includePurged: true });
		if (!record) throw new MemoryV2Error('not-found', '找不到该记忆条目。');
		recordWritable(db, ctx, record, currentWorkspaceKey);
		if(input.pinned)assertEditableEvidence(db,record.id);
		if(input.expectedVersion!==undefined && record.version!==input.expectedVersion) throw new MemoryV2Error('conflict','所选的常驻条目已经变更。');
		const currentConfig = metaNumber(db, 'pin_config_version');
		const dedupeBase = dedupeKeyOf([actor, 'pin', input.id, input.pinned === true, currentConfig]);
		const explicitBase = dedupeKeyOf([input.id, input.pinned === true]);
		const attempt = operationAttempt(db, dedupeBase, input.operationId, actor, input.pinned ? 'pin' : 'unpin', explicitBase);
		if (attempt.operation) {
			const result = attempt.operation.result as { recordId?: string; configVersion?: number };
			checkDuplicateAccess(db, ctx, currentWorkspaceKey, attempt.operation);
			if (record.pinned === (input.pinned === true)) {
				return finish({ record, operationId: attempt.operation.id, duplicate: true, configVersion: Number(result.configVersion ?? currentConfig) });
			}
			if (attempt.explicit) throw new MemoryV2Error('conflict', '常驻状态已变化，不能重复提交原操作。', { currentConfigVersion: currentConfig });
		}
		if (input.pinned === true && record.pinned) {
			const last = attempt.operation?.id ?? latestOperationId(db, 'pin', input.id) ?? operationIdFor(input, attempt.key);
			return finish({ record, operationId: last, duplicate: true, configVersion: currentConfig });
		}
		if (input.pinned === false && !record.pinned) {
			return finish({ record, operationId: attempt.operation?.id ?? latestOperationId(db, 'unpin', input.id) ?? operationIdFor(input, attempt.key), duplicate: true, configVersion: currentConfig });
		}
		if (['forgotten', 'purged', 'superseded'].includes(record.status)) throw new MemoryV2Error('invalid', '此状态的记忆不能设为常驻。');
		assertMasterEnabled(db);
		if (input.expectedConfigVersion !== undefined && input.expectedConfigVersion !== currentConfig) {
			throw new MemoryV2Error('conflict', '常驻顺序已变化，请刷新后重试。', { currentConfigVersion: currentConfig });
		}
		const now = rt.now();
		if (input.pinned) {
			assertPinEligible(db, record, now);
			if (input.confirmations?.pin !== true) throw new MemoryV2Error('confirmation-required', '设为常驻前需要预览确认。');
		}
		const nextConfig = currentConfig + 1;
		if (input.pinned) {
			db.prepare('INSERT OR REPLACE INTO pins(record_id, pinned, pin_group, rank, config_version, updated_at) VALUES (?, 1, ?, ?, ?, ?)')
				.run(input.id, 'manual', nextPinRank(db, 'manual'), nextConfig, now);
		} else {
			db.prepare('DELETE FROM pins WHERE record_id = ?').run(input.id);
		}
		setMetaNumber(db, 'pin_config_version', nextConfig);
		const operationId = operationIdFor(input, attempt.key);
		insertOperation(db, {
			id: operationId, dedupeKey: attempt.key, action: input.pinned ? 'pin' : 'unpin', actor, targets: [],
			result: { recordId: input.id, configVersion: nextConfig }, appliedAt: now, undoable: false,
		});
		db.prepare('INSERT INTO change_log(at, action, actor, record_id, detail_json) VALUES (?, ?, ?, ?, ?)')
			.run(now, input.pinned ? 'pin' : 'unpin', actor, input.id, JSON.stringify({ configVersion: nextConfig }));
		return finish({ record: loadRecord(db, input.id)!, operationId, duplicate: false, configVersion: nextConfig });
	});
}

function visiblePinnedIds(db: SqliteDatabase, ctx: MemoryV2Context | undefined, currentWorkspaceKey: string | null): string[] {
	const rows = db.prepare("SELECT p.record_id FROM pins p JOIN records r ON r.id=p.record_id WHERE p.pinned=1 AND r.status='active' AND r.kind NOT IN ('topic','task') ORDER BY p.rank,p.record_id").all();
	const visible: string[] = [];
	for (const row of rows) {
		const record = loadRecord(db,rowString(row,'record_id'));
		if (record && recordScopeAccess(db,ctx,record,currentWorkspaceKey,'read').allowed) visible.push(record.id);
	}
	return visible;
}

export async function getPinOrder(rt: MemoryV2Internal, ctx: MemoryV2Context) {
	actorOf(rt,ctx);
	const key = await workspaceKeyOf(rt,ctx);
	const db = await rt.db.readDb();
	if (!db) return {configVersion:0,orderedIds:[]};
	return {configVersion:metaNumber(db,'pin_config_version'),orderedIds:visiblePinnedIds(db,ctx,key)};
}

export async function reorderPins(rt: MemoryV2Internal, ctx: MemoryV2Context | undefined, input: MemoryV2ReorderInput): Promise<MemoryV2ReorderResult> {
	const actor = actorOf(rt, ctx);
	await assertContextWritable(rt, ctx);
	const currentWorkspaceKey = await workspaceKeyOf(rt, ctx);
	const db = await rt.db.writeDb();
	return inTransaction(db, () => {
		actorOf(rt, ctx);
		const currentConfig = metaNumber(db, 'pin_config_version');
		const visible = visiblePinnedIds(db, ctx, currentWorkspaceKey);
		if (input.orderedIds.length === visible.length && input.orderedIds.every((id, index) => id === visible[index])) {
			const last = db.prepare("SELECT id FROM operations WHERE action = 'reorder' ORDER BY applied_at DESC, id DESC LIMIT 1").get() as { id?: string } | undefined;
			return { order: [...visible], configVersion: currentConfig, operationId: last?.id ?? dedupeKeyOf([actor, 'reorder', input.orderedIds]), duplicate: true };
		}
		const dedupeBase = dedupeKeyOf([actor, 'reorder', input.orderedIds, currentConfig]);
		const explicitBase = dedupeKeyOf([input.orderedIds]);
		const attempt = operationAttempt(db, dedupeBase, input.operationId, actor, 'reorder', explicitBase);
		if (attempt.operation) {
			const result = attempt.operation.result as { order?: string[]; configVersion?: number };
			const currentVisible = visiblePinnedIds(db, ctx, currentWorkspaceKey);
			const matches = JSON.stringify(currentVisible) === JSON.stringify(input.orderedIds);
			if (matches) return { order: [...input.orderedIds], configVersion: Number(result.configVersion ?? currentConfig), operationId: attempt.operation.id, duplicate: true };
			if (attempt.explicit) throw new MemoryV2Error('conflict', '常驻顺序已变化，不能重复提交原操作。', { currentConfigVersion: currentConfig });
		}
		assertMasterEnabled(db);
		if (input.expectedConfigVersion !== undefined && input.expectedConfigVersion !== currentConfig) {
			throw new MemoryV2Error('conflict', '常驻顺序已变化，请刷新后重试。', { currentConfigVersion: currentConfig });
		}
		if (input.orderedIds.length !== visible.length || new Set(input.orderedIds).size !== input.orderedIds.length
			|| input.orderedIds.some(id => !visible.includes(id))) {
			throw new MemoryV2Error('invalid', '只能排列当前视图内的常驻条目。');
		}
		const now = rt.now();
		const nextConfig = currentConfig + 1;
		const update = db.prepare('UPDATE pins SET rank = ?, config_version = ?, updated_at = ? WHERE record_id = ?');
		input.orderedIds.forEach((id, index) => update.run((index + 1) * 1000, nextConfig, now, id));
		setMetaNumber(db, 'pin_config_version', nextConfig);
		const operationId = operationIdFor(input, attempt.key);
		insertOperation(db, {
			id: operationId, dedupeKey: attempt.key, action: 'reorder', actor, targets: [],
			result: { order: input.orderedIds, configVersion: nextConfig }, appliedAt: now, undoable: false,
		});
		return { order: [...input.orderedIds], configVersion: nextConfig, operationId, duplicate: false };
	});
}

export async function listUndoableOperations(rt: MemoryV2Internal, ctx: MemoryV2Context | undefined): Promise<{ operationId: string; action: string; appliedAt: number; targetIds: string[] }[]> {
	actorOf(rt, ctx);
	const currentWorkspaceKey = await workspaceKeyOf(rt, ctx);
	const db = await rt.db.readDb();
	if (!db) return [];
	const rows = db.prepare('SELECT * FROM operations WHERE undoable = 1 AND undone_by IS NULL ORDER BY applied_at DESC, id DESC LIMIT 50').all() as Row[];
	const result: { operationId: string; action: string; appliedAt: number; targetIds: string[] }[] = [];
	for (const row of rows) {
		const operation = parseOperationRow(row);
		if (operation.actor !== (ctx?.actor ?? rt.ownerContext)) continue;
		let eligible = true;
		for (const target of operation.targets) {
			const recordRow = getRecordRow(db, target.recordId);
			if (!recordRow || rowString(recordRow, 'status') === 'purged' || rowNumber(recordRow, 'current_version') !== target.afterVersion) { eligible = false; break; }
			const record = loadRecord(db, target.recordId, { includeForgotten: true, includePurged: true });
			if (!record || !recordScopeAccess(db, ctx, record, currentWorkspaceKey, 'write').allowed) { eligible = false; break; }
		}
		if (eligible) result.push({ operationId: operation.id, action: operation.action, appliedAt: operation.appliedAt, targetIds: operation.targets.map(target => target.recordId) });
	}
	return result;
}

function parseOperationRow(row: Row): MemoryV2Operation {
	const targets = (() => { try { return JSON.parse(rowString(row, 'targets_json') || '[]') as MemoryV2OperationTarget[]; } catch { return []; } })();
	const result: unknown = (() => { try { return JSON.parse(rowString(row, 'result_json') || 'null') as unknown; } catch { return undefined; } })();
	return {
		id: rowString(row, 'id'), dedupeKey: rowString(row, 'dedupe_key'), action: rowString(row, 'action'),
		actor: rowString(row, 'actor'), targets, result, appliedAt: rowNumber(row, 'applied_at'),
		undoable: rowNumber(row, 'undoable') === 1,
	};
}

export async function previewUndo(rt: MemoryV2Internal, ctx: MemoryV2Context | undefined, operationId: string): Promise<MemoryV2UndoPreview> {
	const actor = actorOf(rt, ctx);
	const currentWorkspaceKey = await workspaceKeyOf(rt, ctx);
	const db = await rt.db.readDb();
	if (!db) throw new MemoryV2Error('not-found', '找不到可撤销的操作。');
	const operation = getOperationById(db, operationId);
	if (!operation) throw new MemoryV2Error('not-found', '找不到可撤销的操作。');
	const versions: Record<string, number | null> = {};
	for (const target of operation.targets) versions[target.recordId] = target.afterVersion;
	const reason = (() => {
		if (operation.actor !== actor) return 'actor';
		if (operation.undoneBy) return 'undone';
		if (!operation.undoable) return 'not-undoable';
		for (const target of operation.targets) {
			const row = getRecordRow(db, target.recordId);
			if (!row) return 'missing-record';
			if (rowString(row, 'status') === 'purged') return 'purged';
			if (rowNumber(row, 'current_version') !== target.afterVersion) return 'version-changed';
			const record = loadRecord(db, target.recordId, { includeForgotten: true, includePurged: true });
			if (!record) return 'missing-record';
			if (!recordScopeAccess(db, ctx, record, currentWorkspaceKey, 'write').allowed) return 'permission-denied';
		}
		return '';
	})();
	return { operationId, eligible: reason === '', ...(reason ? { reason } : {}), versions };
}

export async function undoOperation(
	rt: MemoryV2Internal,
	ctx: MemoryV2Context | undefined,
	input: { operationId: string; versions?: Record<string, number | null> },
	commit?: MutationCommit<MemoryV2UndoResult>,
): Promise<MemoryV2UndoResult> {
	const actor = actorOf(rt, ctx);
	await assertContextWritable(rt, ctx);
	const currentWorkspaceKey = await workspaceKeyOf(rt, ctx);
	const validateTargets = (readDb: SqliteDatabase, operation: MemoryV2Operation) => operation.targets.map(target => {
		const row = getRecordRow(readDb, target.recordId);
		if (!row) throw new MemoryV2Error('undo-invalid', '目标记录已不存在。');
		if (rowString(row, 'status') === 'purged') throw new MemoryV2Error('undo-invalid', '彻底清除后撤销失效。');
		const record = loadRecord(readDb, target.recordId, { includeForgotten: true, includePurged: true })!;
		recordWritable(readDb, ctx, record, currentWorkspaceKey);
		const currentVersion = rowNumber(row, 'current_version');
		if (input.versions && Object.prototype.hasOwnProperty.call(input.versions, target.recordId)
			&& input.versions[target.recordId] !== currentVersion) {
			throw new MemoryV2Error('conflict', '目标版本已变化，不能撤销。', { currentVersion, recordId: target.recordId });
		}
		if (currentVersion !== target.afterVersion) {
			throw new MemoryV2Error('conflict', '目标版本已变化，不能撤销。', { currentVersion, recordId: target.recordId });
		}
		return { target, row, record, currentVersion };
	});
	// 异步重新核实真实来源与当前权限，再进入写事务提交。
	const preDb = await rt.db.readDb();
	if (preDb) {
		const preOperation = getOperationById(preDb, input.operationId);
		if (!preOperation) throw new MemoryV2Error('not-found', '找不到可撤销的操作。');
		if (preOperation.actor !== actor) throw new MemoryV2Error('denied', '只能撤销自己执行的操作。', { reason: 'actor' });
		if (preOperation.undoneBy || !preOperation.undoable) throw new MemoryV2Error('undo-invalid', '该操作已撤销、已失效或不可撤销。');
		// 预检仅在本次撤销核验中忽略自动遗忘标记，不提前解除原文保护。
		const preTargets = validateTargets(preDb, preOperation);
		const preStates = (preOperation.result as { states?: Record<string, { scopeType?: string; scopeKey?: string }> } | undefined)?.states;
		for (const { target, record } of preTargets) {
			if (target.beforeVersion === null) continue;
			const beforeRow = getVersionRow(preDb, target.recordId, target.beforeVersion);
			if (!beforeRow) throw new MemoryV2Error('undo-invalid', '原版本正文已被清除，无法撤销。');
			const saved = preStates?.[target.recordId];
			const restoreScope = { type: saved?.scopeType ?? record.scope.type, key: saved?.scopeKey ?? record.scope.key };
			if (!recordScopeAccess(preDb, ctx, { scope: restoreScope as never }, currentWorkspaceKey, 'write').allowed) {
				throw new MemoryV2Error('denied', '恢复目标的作用范围当前不可写。', { reason: 'restore-scope' });
			}
			if (rowString(beforeRow, 'status') === 'active' && !dependenciesReady(preDb, target.recordId, rt.now())) {
				throw new MemoryV2Error('invalid', '依赖前提当前无效，不能撤销恢复。', { reason: 'dependency-invalidated' });
			}
			for (const sourceId of sourceIdsForVersion(preDb, target.recordId, target.beforeVersion)) {
				const source = getSourceRow(preDb, sourceId);
				if (!source) throw new MemoryV2Error('source-invalid', '撤销目标的来源已不存在。');
				await revalidateSourceForRestore(rt, ctx, source, restoreScope, preOperation.action === 'forget');
			}
		}
	}
	const db = await rt.db.writeDb();
	return inTransaction(db, () => {
		actorOf(rt, ctx);
		const operation = getOperationById(db, input.operationId);
		if (!operation) throw new MemoryV2Error('not-found', '找不到可撤销的操作。');
		if (operation.actor !== actor) throw new MemoryV2Error('denied', '只能撤销自己执行的操作。', { reason: 'actor' });
		if (operation.undoneBy || !operation.undoable) throw new MemoryV2Error('undo-invalid', '该操作已撤销、已失效或不可撤销。');
		const targetRows = validateTargets(db, operation);
		const operationPinAfter = (operation.result as { pinConfigVersionAfter?: number } | undefined)?.pinConfigVersionAfter;
		if (operation.action === 'correct' && operationPinAfter !== undefined) {
			const currentConfig = metaNumber(db, 'pin_config_version');
			if (currentConfig !== operationPinAfter) {
				throw new MemoryV2Error('conflict', '常驻配置已变化，撤销旧编辑会覆盖后续独立操作，已拒绝。', {
					currentConfigVersion: currentConfig, expectedConfigVersion: operationPinAfter,
				});
			}
		}
		const now = rt.now();
		// 恢复前核验来源、权限与完整依赖链：被屏蔽、删除、排除或前提失效的内容不能随撤销复活。
		for (const { target } of targetRows) {
			if (target.beforeVersion === null) continue;
			const beforeRow = getVersionRow(db, target.recordId, target.beforeVersion);
			if (!beforeRow) throw new MemoryV2Error('undo-invalid', '原版本正文已被清除，无法撤销。');
			if (rowString(beforeRow, 'status') === 'active' && !dependenciesReady(db, target.recordId, now)) {
				throw new MemoryV2Error('invalid', '依赖前提当前无效，不能撤销恢复。', { reason: 'dependency-invalidated' });
			}
			for (const sourceId of sourceIdsForVersion(db, target.recordId, target.beforeVersion)) {
				const source = getSourceRow(db, sourceId);
				if (!source) throw new MemoryV2Error('source-invalid', '撤销目标的来源已不存在。');
				const status = rowString(source, 'status');
				if (isSourceRowBlocked(db, source, operation.action === 'forget') || status !== 'active') throw new MemoryV2Error('source-invalid', '来源已失效或被屏蔽，不能撤销恢复。');
				const sourceWorkspace = rowString(source, 'workspace_key') || null;
				const scope = loadRecord(db, target.recordId, { includeForgotten: true, includePurged: true })?.scope;
				if (scope && scope.type === 'workspace' && sourceWorkspace !== null && sourceWorkspace !== scope.key) {
					throw new MemoryV2Error('source-invalid', '来源与恢复目标的作用范围不一致。');
				}
			}
		}
		const newVersions: Record<string, number | null> = {};
		const newTargets: MemoryV2OperationTarget[] = [];
		const newOperationId = 'undo_' + randomUUID();
		const forgottenPin = (operation.result as { forgottenPin?: { pinGroup: string; rank: number } } | undefined)?.forgottenPin;
		for (const { target, row, record, currentVersion } of targetRows) {
			const nextVersion = currentVersion + 1;
			if (target.beforeVersion === null) {
				const currentFields = currentVersionFields(db, target.recordId, currentVersion);
				insertVersionRow(db, target.recordId, nextVersion, { ...currentFields, status: 'disabled' }, now, newOperationId);
				copyVersionSources(db, target.recordId, currentVersion, nextVersion);
				db.prepare("UPDATE records SET status = 'disabled', current_version = ?, updated_at = ? WHERE id = ?")
					.run(nextVersion, now, target.recordId);
				advanceDependencyVersions(db, target.recordId, currentVersion, nextVersion);
				const pin = db.prepare('SELECT record_id FROM pins WHERE record_id = ?').get(target.recordId);
				if (pin) {
					const nextConfig = metaNumber(db, 'pin_config_version') + 1;
					db.prepare('DELETE FROM pins WHERE record_id = ?').run(target.recordId);
					setMetaNumber(db, 'pin_config_version', nextConfig);
				}
				invalidateDependents(db, target.recordId, 'record-undone', now);
			} else {
				const beforeRow = getVersionRow(db, target.recordId, target.beforeVersion)!;
				const before = fieldsFromVersionRow(beforeRow);
				insertVersionRow(db, target.recordId, nextVersion, { ...before, manualLocked: true }, now, newOperationId);
				copyVersionSources(db, target.recordId, target.beforeVersion, nextVersion);
				const saved = (operation.result as { states?: Record<string, { verification?: string; scopeType?: string; scopeKey?: string; kind?: MemoryV2Kind }> } | undefined)?.states?.[target.recordId];
				const restoreScopeType = saved?.scopeType ?? record.scope.type;
				const restoreScopeKey = saved?.scopeKey ?? record.scope.key;
				const restoreVerification = saved?.verification ?? (rowString(row, 'verification') || 'ok');
				const restoreKind = saved?.kind ?? record.kind;
				db.prepare('UPDATE records SET status = ?, scope_type = ?, scope_key = ?, kind = ?, current_version = ?, updated_at = ?, deleted_at = NULL, verification = ?, invalidation_reason = ? WHERE id = ?')
					.run(before.status, restoreScopeType, restoreScopeKey, restoreKind, nextVersion, now,
						restoreVerification, restoreVerification === 'ok' ? '' : 'restore-pending-verification', target.recordId);
				advanceDependencyVersions(db, target.recordId, currentVersion, nextVersion);
				if (before.status === 'active' && operation.action === 'forget') {
					const scope = { type: restoreScopeType, key: restoreScopeKey };
					const hashes = contentHashes(before.summary, before.body, before.conditions, before.title);
					const keep = new Set<string>();
					const others = db.prepare("SELECT id, status FROM records WHERE scope_type = ? AND scope_key = ? AND status IN ('forgotten','purged') AND id != ?")
						.all(scope.type, scope.key, target.recordId) as Row[];
					for (const other of others) {
						const otherId = rowString(other, 'id');
						if (rowString(other, 'status') === 'purged') {
							const purgeRow = db.prepare("SELECT detail_json FROM change_log WHERE action = 'purge' AND record_id = ? ORDER BY id DESC LIMIT 1").get(otherId);
							let purgedHashes: string[] = [];
							try {
								const detail = JSON.parse(rowString(purgeRow, 'detail_json') || '{}') as { contentHashes?: unknown };
								if (Array.isArray(detail.contentHashes)) purgedHashes = detail.contentHashes.filter((item): item is string => typeof item === 'string');
							} catch { purgedHashes = []; }
							for (const hash of hashes) if (purgedHashes.includes(hash)) keep.add(hash);
							continue;
						}
						const otherRow = getRecordRow(db, otherId);
						if (!otherRow) continue;
						const otherVersion = getVersionRow(db, otherId, rowNumber(otherRow, 'current_version'));
						if (!otherVersion) continue;
						const otherHashes = contentHashes(rowString(otherVersion, 'summary'), rowString(otherVersion, 'body'), rowString(otherVersion, 'conditions'), rowString(otherVersion, 'title'));
						for (const hash of hashes) if (otherHashes.includes(hash)) keep.add(hash);
					}
					for (const hash of hashes) {
						if (keep.has(hash)) continue;
						db.prepare("DELETE FROM forgotten_fingerprints WHERE kind = 'content' AND hash = ?").run(scopedContentHashFor(scope, hash));
						db.prepare('DELETE FROM source_blocks WHERE key = ?').run(scopedContentBlockKeyFor(scope, hash));
					}
					const beforeSourceIds = sourceIdsForVersion(db, target.recordId, target.beforeVersion);
					for (const sourceId of beforeSourceIds) {
						const source = getSourceRow(db, sourceId);
						if (!source) continue;
						const identityKey = rowString(source, 'identity_key');
						const hash = sourceContentHash(identityKey, before.summary, scope);
						let usedByOther = false;
						for (const other of others) {
							const otherId = rowString(other, 'id');
							if (rowString(other, 'status') === 'purged') continue;
							const otherRow = getRecordRow(db, otherId);
							if (!otherRow) continue;
							const otherVersion = getVersionRow(db, otherId, rowNumber(otherRow, 'current_version'));
							if (!otherVersion || rowString(otherVersion, 'summary').trim() !== before.summary.trim()) continue;
							for (const otherSourceId of sourceIdsForVersion(db, otherId, rowNumber(otherRow, 'current_version'))) {
								if (rowString(getSourceRow(db, otherSourceId), 'identity_key') === identityKey) { usedByOther = true; break; }
							}
							if (usedByOther) break;
						}
						if (!usedByOther) {
							db.prepare("DELETE FROM forgotten_fingerprints WHERE kind = 'source-content' AND hash = ?").run(hash);
						}
						releaseForgottenSource(db, rowString(source, 'block_key'), target.recordId);
					}
				}
				if (operation.action === 'forget' && forgottenPin && before.status === 'active') {
					const currentPin = db.prepare('SELECT rank FROM pins WHERE record_id = ?').get(target.recordId);
					if (!currentPin) {
						const nextConfig = metaNumber(db, 'pin_config_version') + 1;
						db.prepare('INSERT OR REPLACE INTO pins(record_id, pinned, pin_group, rank, config_version, updated_at) VALUES (?, 1, ?, ?, ?, ?)')
							.run(target.recordId, forgottenPin.pinGroup, forgottenPin.rank, nextConfig, now);
						setMetaNumber(db, 'pin_config_version', nextConfig);
					}
				}
				const savedPins = (operation.result as { pins?: Record<string, { pinned: boolean; pinGroup?: string; rank?: number }> } | undefined)?.pins;
				const savedPin = operation.action === 'correct' ? savedPins?.[target.recordId] : undefined;
				if (savedPin) {
					const currentPin = db.prepare('SELECT rank FROM pins WHERE record_id = ?').get(target.recordId);
					const nextConfig = metaNumber(db, 'pin_config_version') + 1;
					if (savedPin.pinned) {
						db.prepare('INSERT OR REPLACE INTO pins(record_id, pinned, pin_group, rank, config_version, updated_at) VALUES (?, 1, ?, ?, ?, ?)')
							.run(target.recordId, savedPin.pinGroup ?? 'manual', savedPin.rank ?? nextPinRank(db, savedPin.pinGroup ?? 'manual'), nextConfig, now);
						setMetaNumber(db, 'pin_config_version', nextConfig);
					} else if (currentPin) {
						db.prepare('DELETE FROM pins WHERE record_id = ?').run(target.recordId);
						setMetaNumber(db, 'pin_config_version', nextConfig);
					}
				}
				invalidateDependents(db, target.recordId, 'record-undone', now);
			}
			newVersions[target.recordId] = nextVersion;
			newTargets.push({ recordId: target.recordId, beforeVersion: currentVersion, afterVersion: nextVersion });
		}
		insertOperation(db, {
			id: newOperationId, dedupeKey: dedupeKeyOf([actor, 'undo', operation.id, now]), action: 'undo', actor,
			targets: newTargets, result: { newVersions }, appliedAt: now, undoOf: operation.id, undoable: false,
		});
		db.prepare('UPDATE operations SET undone_by = ?, undoable = 0 WHERE id = ?').run(newOperationId, operation.id);
		db.prepare('INSERT INTO change_log(at, action, actor, record_id, detail_json) VALUES (?, ?, ?, ?, ?)')
			.run(now, 'undo', actor, operation.id, JSON.stringify({ newOperationId }));
		const records = targetRows.map(({ target }) => loadRecord(db, target.recordId, { includeForgotten: true })!).filter(Boolean);
		const undone: MemoryV2UndoResult = { applied: true, operationId: operation.id, newOperationId, versions: newVersions, records };
		commit?.(db, undone);
		return undone;
	});
}


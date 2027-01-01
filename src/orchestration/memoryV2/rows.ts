import type { SqliteDatabase, SqliteStatement } from '../knowledge/sqlite';
import { sha256 } from './scope';
import { MemoryV2Error } from './types';
import type {
	MemoryV2DerivedItem, MemoryV2EvidenceKind, MemoryV2Invalidation, MemoryV2Kind, MemoryV2Operation,
	MemoryV2OperationTarget, MemoryV2RecipientBinding, MemoryV2Record, MemoryV2RecordVersion, MemoryV2Relation,
	MemoryV2Scope, MemoryV2ScopeType, MemoryV2Source, MemoryV2SourceLocator, MemoryV2Status, MemoryV2Verification,
} from './types';

type Row = Record<string, unknown>;

export function rowString(row: Row | undefined, key: string): string {
	const value = row?.[key];
	return typeof value === 'string' ? value : '';
}

export function rowNumber(row: Row | undefined, key: string, fallback = 0): number {
	const value = row?.[key];
	return typeof value === 'number' && Number.isFinite(value) ? value : Number(value ?? fallback) || fallback;
}

export function rowNullableNumber(row: Row | undefined, key: string): number | undefined {
	const value = row?.[key];
	if (value === null || value === undefined) return undefined;
	return typeof value === 'number' && Number.isFinite(value) ? value : Number(value);
}

export function mapSource(row: Row): MemoryV2Source {
	const locatorRaw = rowString(row, 'locator_json');
	let locator: MemoryV2SourceLocator | undefined;
	try {
		const parsed: unknown = locatorRaw ? JSON.parse(locatorRaw) : undefined;
		locator = parsed && typeof parsed === 'object' ? parsed as MemoryV2SourceLocator : undefined;
	} catch { locator = undefined; }
	return {
		id: rowString(row, 'id'),
		kind: rowString(row, 'kind') as MemoryV2Source['kind'],
		identityKey: rowString(row, 'identity_key'),
		blockKey: rowString(row, 'block_key'),
		independenceKey: rowString(row, 'independence_key'),
		fingerprint: rowString(row, 'fingerprint'),
		status: rowString(row, 'status') as MemoryV2Source['status'],
		...(rowString(row, 'verification') ? { verification: rowString(row, 'verification') as MemoryV2Source['verification'] } : {}),
		...(rowString(row, 'conversation_id') || locator?.conversationId ? { conversationId: rowString(row, 'conversation_id') || locator?.conversationId } : {}),
		...(rowString(row, 'task_id') ? { taskId: rowString(row, 'task_id') } : {}),
		...(rowString(row, 'message_id') ? { messageId: rowString(row, 'message_id') } : {}),
		...(rowString(row, 'call_id') ? { callId: rowString(row, 'call_id') } : {}),
		...(rowNullableNumber(row, 'ordinal') !== undefined ? { ordinal: rowNullableNumber(row, 'ordinal') } : {}),
		...(rowString(row, 'instruction_fingerprint') ? { instructionFingerprint: rowString(row, 'instruction_fingerprint') } : {}),
		...(rowString(row, 'content_fingerprint') ? { contentFingerprint: rowString(row, 'content_fingerprint') } : {}),
		...(rowString(row, 'branch_key') ? { branchKey: rowString(row, 'branch_key') } : {}),
		...(locator ? { locator } : {}),
		...(rowString(row, 'workspace_key') ? { workspaceKey: rowString(row, 'workspace_key') } : {}),
		...(rowNullableNumber(row, 'manual_version') !== undefined ? { manualVersion: rowNullableNumber(row, 'manual_version') } : {}),
		...(rowNullableNumber(row, 'manual_at') !== undefined ? { manualAt: rowNullableNumber(row, 'manual_at') } : {}),
		createdAt: rowNumber(row, 'created_at'),
		verifiedAt: rowNumber(row, 'verified_at'),
		...(rowString(row, 'block_reason') ? { blockReason: rowString(row, 'block_reason') } : {}),
	};
}

/** 每条固定查询在每个连接只编译一次。每次仍重新绑定参数并读取当前数据。 */
export function fixedRead(sql: string): (db: SqliteDatabase) => SqliteStatement {
	const statements = new WeakMap<SqliteDatabase, SqliteStatement>();
	return db => {
		let statement = statements.get(db);
		if (!statement) {
			statement = db.prepare(sql);
			statements.set(db, statement);
		}
		return statement;
	};
}

const hasGenerations = fixedRead("SELECT 1 FROM sqlite_master WHERE type='table' AND name='wiki_sources'");
const generationFor = fixedRead('SELECT generation FROM wiki_sources WHERE record=?');
const sourceById = fixedRead('SELECT * FROM sources WHERE id = ?');
const recordById = fixedRead('SELECT * FROM records WHERE id = ?');
const versionById = fixedRead('SELECT * FROM record_versions WHERE record_id = ? AND version = ?');
const pinById = fixedRead('SELECT pinned, pin_group, rank FROM pins WHERE record_id = ?');
const versionSourceIds = fixedRead('SELECT source_id FROM record_sources WHERE record_id = ? AND version = ? ORDER BY position');
const versionSourceKeys = fixedRead(`SELECT rs.source_id, s.independence_key, s.kind FROM record_sources rs
	LEFT JOIN sources s ON s.id = rs.source_id WHERE rs.record_id = ? AND rs.version = ? ORDER BY rs.position`);
export const versionDependencies = fixedRead("SELECT to_id, to_version FROM relations WHERE kind = 'depends' AND from_id = ? AND from_version = ?");

export function getSourceRow(db: SqliteDatabase, id: string): Row | undefined {
	return sourceById(db).get(id);
}

export function getRecordRow(db: SqliteDatabase, id: string): Row | undefined {
	return recordById(db).get(id);
}

export function getVersionRow(db: SqliteDatabase, recordId: string, version: number): Row | undefined {
	return versionById(db).get(recordId, version);
}

export function sourceFingerprintsFor(db: SqliteDatabase, recordId: string, version: number): string[] {
	return sourceIdsForVersion(db, recordId, version).map((sourceId) => {
		const row = getSourceRow(db, sourceId);
		const fingerprint = rowString(row, 'fingerprint');
		// 文档的来源指纹只标识原文。重新批准相同内容也不能让旧回执重新有效。
		if (rowString(row, 'kind') === 'document') {
			const generation = hasGenerations(db).get() ? generationFor(db).get(recordId) : undefined;
			return sha256(JSON.stringify(['document', sourceId, fingerprint, generation?.generation]));
		}
		return fingerprint || sha256('scribe-memory-v2-missing-source\0' + sourceId + '\0' + rowString(row, 'identity_key'));
	});
}

export function sourceIdsForVersion(db: SqliteDatabase, recordId: string, version: number): string[] {
	const rows = versionSourceIds(db).all(recordId, version);
	return rows.map(row => rowString(row, 'source_id'));
}

export function parseValidityRow(row: Row): { from?: number; until?: number } {
	const from = rowNullableNumber(row, 'valid_from');
	const until = rowNullableNumber(row, 'valid_until');
	return { ...(from !== undefined ? { from } : {}), ...(until !== undefined ? { until } : {}) };
}

export function loadRecord(db: SqliteDatabase, id: string, options: { includeForgotten?: boolean; includePurged?: boolean } = {}): MemoryV2Record | undefined {
	const row = getRecordRow(db, id);
	if (!row) return undefined;
	const status = rowString(row, 'status') as MemoryV2Status;
	if (status === 'forgotten' && !options.includeForgotten) return undefined;
	if (status === 'purged' && !options.includePurged) return undefined;
	const version = rowNumber(row, 'current_version');
	const versionRow = getVersionRow(db, id, version);
	if (!versionRow) {
		return {
			id, libraryId: rowString(row, 'library_id'), version, kind: rowString(row, 'kind') as MemoryV2Kind,
			scope: { type: rowString(row, 'scope_type') as MemoryV2ScopeType, key: rowString(row, 'scope_key') },
			title: '', summary: '', body: '', conditions: '', validity: {}, evidenceKind: 'manual',
			status, manualLocked: true, pinned: false, pinGroup: null, pinOrder: null, sourceIds: [],
			independentSourceCount: 0, verification: rowString(row, 'verification') as MemoryV2Verification || 'ok',
			createdAt: rowNumber(row, 'created_at'), updatedAt: rowNumber(row, 'updated_at'),
			...(rowNullableNumber(row, 'deleted_at') !== undefined ? { deletedAt: rowNullableNumber(row, 'deleted_at') } : {}),
			...(rowNullableNumber(row, 'purged_at') !== undefined ? { purgedAt: rowNullableNumber(row, 'purged_at') } : {}),
		};
	}
	const sources = versionSourceKeys(db).all(id, version);
	const sourceIds = sources.map(source => rowString(source, 'source_id'));
	const independentKeys = new Set(sources.map(source => source.independence_key).filter(key => key != null));
	const pin = pinById(db).get(id);
	const pinned = pin !== undefined && rowNumber(pin, 'pinned') === 1;
	const invalidationReason = rowString(row, 'invalidation_reason');
	return {
		id: rowString(row, 'id'),
		libraryId: rowString(row, 'library_id'),
		version,
		kind: rowString(row, 'kind') as MemoryV2Kind,
		scope: { type: rowString(row, 'scope_type') as MemoryV2ScopeType, key: rowString(row, 'scope_key') },
		title: rowString(versionRow, 'title'),
		summary: rowString(versionRow, 'summary'),
		body: rowString(versionRow, 'body'),
		conditions: rowString(versionRow, 'conditions'),
		validity: parseValidityRow(versionRow),
		...(rowString(versionRow, 'event_date') ? { eventDate: rowString(versionRow, 'event_date') } : {}),
		evidenceKind: rowString(versionRow, 'evidence_kind') as MemoryV2EvidenceKind,
		status,
		manualLocked: rowNumber(versionRow, 'manual_locked') === 1,
		...(rowString(versionRow, 'subject') ? { subject: rowString(versionRow, 'subject') } : {}),
		...(rowString(versionRow, 'topic') ? { topic: rowString(versionRow, 'topic') } : {}),
		pinned,
		pinGroup: pinned ? rowString(pin, 'pin_group') as MemoryV2Record['pinGroup'] : null,
		pinOrder: pinned ? rowNumber(pin, 'rank') : null,
		sourceIds,
		independentSourceCount: independentKeys.size,
		...(sources.some(source=>source.kind==='document') ? { documentBound: true } : {}),
		verification: (rowString(row, 'verification') || 'ok') as MemoryV2Verification,
		...(invalidationReason ? { invalidationReason } : {}),
		createdAt: rowNumber(row, 'created_at'),
		updatedAt: rowNumber(row, 'updated_at'),
		...(rowNullableNumber(row, 'deleted_at') !== undefined ? { deletedAt: rowNullableNumber(row, 'deleted_at') } : {}),
		...(rowNullableNumber(row, 'purged_at') !== undefined ? { purgedAt: rowNullableNumber(row, 'purged_at') } : {}),
	};
}

export function loadVersion(db: SqliteDatabase, recordId: string, version: number): MemoryV2RecordVersion | undefined {
	const row = getVersionRow(db, recordId, version);
	if (!row) return undefined;
	return {
		recordId, version,
		title: rowString(row, 'title'), summary: rowString(row, 'summary'), body: rowString(row, 'body'),
		conditions: rowString(row, 'conditions'), validity: parseValidityRow(row),
		...(rowString(row, 'event_date') ? { eventDate: rowString(row, 'event_date') } : {}),
		evidenceKind: rowString(row, 'evidence_kind') as MemoryV2EvidenceKind,
		status: rowString(row, 'status') as MemoryV2Status,
		manualLocked: rowNumber(row, 'manual_locked') === 1,
		...(rowString(row, 'subject') ? { subject: rowString(row, 'subject') } : {}),
		...(rowString(row, 'topic') ? { topic: rowString(row, 'topic') } : {}),
		sourceIds: sourceIdsForVersion(db, recordId, version),
		createdAt: rowNumber(row, 'created_at'),
		...(rowString(row, 'operation_id') ? { operationId: rowString(row, 'operation_id') } : {}),
	};
}

export function loadAllVersions(db: SqliteDatabase, recordId: string): MemoryV2RecordVersion[] {
	const rows = db.prepare('SELECT version FROM record_versions WHERE record_id = ? ORDER BY version').all(recordId) as Row[];
	const versions: MemoryV2RecordVersion[] = [];
	for (const row of rows) {
		const loaded = loadVersion(db, recordId, rowNumber(row, 'version'));
		if (loaded) versions.push(loaded);
	}
	return versions;
}

export function parseOperation(row: Row): MemoryV2Operation {
	let targets: MemoryV2OperationTarget[] = [];
	let result: unknown = undefined;
	try { targets = JSON.parse(rowString(row, 'targets_json') || '[]') as MemoryV2OperationTarget[]; } catch { targets = []; }
	try { result = JSON.parse(rowString(row, 'result_json') || 'null'); } catch { result = undefined; }
	return {
		id: rowString(row, 'id'), dedupeKey: rowString(row, 'dedupe_key'), action: rowString(row, 'action'),
		actor: rowString(row, 'actor'), targets, result, appliedAt: rowNumber(row, 'applied_at'),
		...(rowString(row, 'undo_of') ? { undoOf: rowString(row, 'undo_of') } : {}),
		...(rowString(row, 'undone_by') ? { undoneBy: rowString(row, 'undone_by') } : {}),
		undoable: rowNumber(row, 'undoable') === 1,
	};
}

export function getOperationByDedupe(db: SqliteDatabase, dedupeKey: string): MemoryV2Operation | undefined {
	const row = db.prepare('SELECT * FROM operations WHERE dedupe_key = ?').get(dedupeKey);
	return row ? parseOperation(row) : undefined;
}

export function getOperationById(db: SqliteDatabase, id: string): MemoryV2Operation | undefined {
	const row = db.prepare('SELECT * FROM operations WHERE id = ?').get(id);
	return row ? parseOperation(row) : undefined;
}

export function listOperationsByDedupe(db: SqliteDatabase, base: string): MemoryV2Operation[] {
	const rows = db.prepare('SELECT * FROM operations WHERE dedupe_key = ? OR dedupe_key LIKE ? ORDER BY applied_at DESC, id DESC')
		.all(base, base + '#%') as Row[];
	return rows.map(parseOperation);
}

export function insertOperation(db: SqliteDatabase, input: {
	id: string; dedupeKey: string; action: string; actor: string; targets: MemoryV2OperationTarget[];
	result: unknown; appliedAt: number; undoOf?: string; undoable: boolean; jobId?: string;
}): void {
	db.prepare(`INSERT INTO operations(id, dedupe_key, action, actor, targets_json, result_json, applied_at, undo_of, undoable, job_id)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
		.run(input.id, input.dedupeKey, input.action, input.actor, JSON.stringify(input.targets), JSON.stringify(input.result ?? null),
			input.appliedAt, input.undoOf ?? null, input.undoable ? 1 : 0, input.jobId ?? null);
}

export function loadDerived(db: SqliteDatabase, id: string): MemoryV2DerivedItem | undefined {
	const row = db.prepare('SELECT * FROM derived_items WHERE id = ?').get(id);
	if (!row) return undefined;
	const inputs = db.prepare('SELECT record_id, version FROM derived_inputs WHERE derived_id = ? ORDER BY record_id, version').all(id) as Row[];
	return {
		id: rowString(row, 'id'), kind: rowString(row, 'kind'),
		scope: { type: rowString(row, 'scope_type') as MemoryV2ScopeType, key: rowString(row, 'scope_key') },
		status: rowString(row, 'status') === 'valid' ? 'valid' : 'invalid',
		...(rowString(row, 'content') ? { content: rowString(row, 'content') } : {}),
		inputs: inputs.map(item => ({ recordId: rowString(item, 'record_id'), version: rowNumber(item, 'version') })),
		...(rowNullableNumber(row, 'invalidated_at') !== undefined ? { invalidatedAt: rowNullableNumber(row, 'invalidated_at') } : {}),
		...(rowString(row, 'reason') ? { reason: rowString(row, 'reason') } : {}),
		updatedAt: rowNumber(row, 'updated_at'),
	};
}

export function mapInvalidation(row: Row): MemoryV2Invalidation {
	return {
		id: rowString(row, 'id'), targetKind: rowString(row, 'target_kind'), targetId: rowString(row, 'target_id'),
		...(rowNullableNumber(row, 'target_version') !== undefined ? { targetVersion: rowNullableNumber(row, 'target_version') } : {}),
		reason: rowString(row, 'reason'), createdAt: rowNumber(row, 'created_at'),
		...(rowNullableNumber(row, 'resolved_at') !== undefined ? { resolvedAt: rowNullableNumber(row, 'resolved_at') } : {}),
	};
}

export function mapRelation(row: Row): MemoryV2Relation {
	return {
		id: rowString(row, 'id'), kind: rowString(row, 'kind') as MemoryV2Relation['kind'],
		fromId: rowString(row, 'from_id'), fromVersion: rowNumber(row, 'from_version'),
		toId: rowString(row, 'to_id'), toVersion: rowNumber(row, 'to_version'),
		createdAt: rowNumber(row, 'created_at'),
		...(rowString(row, 'created_by') ? { createdBy: rowString(row, 'created_by') } : {}),
	};
}

export function parseRecipient(raw: string | undefined | null): MemoryV2RecipientBinding | undefined {
	if (!raw) return undefined;
	try {
		const value = JSON.parse(raw) as Record<string, unknown>;
		if (typeof value.providerId !== 'string' || typeof value.model !== 'string') return undefined;
		return {
			providerId: value.providerId, model: value.model,
			protocol: typeof value.protocol === 'string' ? value.protocol : '',
			baseUrl: typeof value.baseUrl === 'string' ? value.baseUrl : '',
			fingerprint: typeof value.fingerprint === 'string' ? value.fingerprint : '',
		};
	} catch { return undefined; }
}

export function recordVersionRowFromInput(db: SqliteDatabase, recordId: string, version: number): MemoryV2RecordVersion {
	const loaded = loadVersion(db, recordId, version);
	if (!loaded) throw new MemoryV2Error('not-found', '找不到该记忆版本。');
	return loaded;
}

export function ensureRecordExists(db: SqliteDatabase, id: string): Row {
	const row = getRecordRow(db, id);
	if (!row) throw new MemoryV2Error('not-found', '找不到该记忆条目。');
	return row;
}

export function scopeFromRow(row: Row): MemoryV2Scope {
	return { type: rowString(row, 'scope_type') as MemoryV2ScopeType, key: rowString(row, 'scope_key') };
}

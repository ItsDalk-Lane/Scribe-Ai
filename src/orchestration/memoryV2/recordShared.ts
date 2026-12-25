import type { SqliteDatabase } from '../knowledge/sqlite';
import { manualSourceFields } from './sources';
import { loadVersion, rowNumber, rowString } from './rows';
import { sha256 } from './scope';
import { MemoryV2Error } from './types';
import type {
	MemoryV2EvidenceKind, MemoryV2Kind, MemoryV2Scope, MemoryV2Status, MemoryV2Validity,
} from './types';

type Row = Record<string, unknown>;

export function dedupeKeyOf(parts: unknown[]): string {
	return sha256('scribe-memory-v2-operation\0' + JSON.stringify(parts));
}

export function operationIdFor(input: { operationId?: string } | undefined, dedupeKey: string): string {
	return input?.operationId?.trim() || 'op_' + sha256('op\0' + dedupeKey).slice(0, 24);
}

export function newRecordId(): string {
	return 'M-' + sha256('record\0' + Math.random().toString(36) + Date.now().toString(36)).slice(0, 16);
}

export function newId(prefix: string): string {
	return prefix + '-' + sha256(prefix + '\0' + Math.random().toString(36) + Date.now().toString(36)).slice(0, 16);
}

export interface NewVersionFields {
	title: string;
	summary: string;
	body: string;
	conditions: string;
	validity: MemoryV2Validity;
	eventDate?: string;
	evidenceKind: MemoryV2EvidenceKind;
	status: MemoryV2Status;
	manualLocked: boolean;
	subject?: string;
	topic?: string;
}

const eventDatePattern = /^(\d{4})-(\d{2})-(\d{2})$/u;

/** 事件日期只接受明确日期（YYYY-MM-DD）；空值表示未知，不从正文或生效时间推测。 */
export function normalizeEventDate(value: unknown): string | undefined {
	if (value === undefined || value === null) return undefined;
	if (typeof value !== 'string') throw new MemoryV2Error('invalid', '事件日期格式应为 YYYY-MM-DD。');
	const trimmed = value.trim();
	if (!trimmed) return undefined;
	const match = eventDatePattern.exec(trimmed);
	if (!match) throw new MemoryV2Error('invalid', '事件日期格式应为 YYYY-MM-DD。');
	const year = Number(match[1]);
	const month = Number(match[2]);
	const day = Number(match[3]);
	const date = new Date(Date.UTC(year, month - 1, day));
	if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
		throw new MemoryV2Error('invalid', '事件日期不是有效日期。');
	}
	return trimmed;
}

export function insertVersionRow(db: SqliteDatabase, recordId: string, version: number, fields: NewVersionFields, now: number, operationId?: string): void {
	db.prepare(`INSERT INTO record_versions(record_id, version, title, summary, body, conditions, valid_from, valid_until, event_date,
		evidence_kind, status, manual_locked, subject, topic, created_at, operation_id)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
		.run(recordId, version, fields.title, fields.summary, fields.body, fields.conditions,
			fields.validity.from ?? null, fields.validity.until ?? null, fields.eventDate ?? null, fields.evidenceKind, fields.status,
			fields.manualLocked ? 1 : 0, fields.subject ?? null, fields.topic ?? null, now, operationId ?? null);
}

export function insertRecordSources(db: SqliteDatabase, recordId: string, version: number, sourceIds: readonly string[]): void {
	const insert = db.prepare('INSERT OR IGNORE INTO record_sources(record_id, version, source_id, position) VALUES (?, ?, ?, ?)');
	sourceIds.forEach((sourceId, index) => insert.run(recordId, version, sourceId, index));
}

export function copyVersionSources(db: SqliteDatabase, recordId: string, fromVersion: number, toVersion: number): string[] {
	const rows = db.prepare('SELECT source_id FROM record_sources WHERE record_id = ? AND version = ? ORDER BY position').all(recordId, fromVersion) as Row[];
	const ids = rows.map(row => rowString(row, 'source_id'));
	insertRecordSources(db, recordId, toVersion, ids);
	return ids;
}

export function insertManualSource(db: SqliteDatabase, recordId: string, version: number, content: string, actor: string, now: number): string {
	const fields = manualSourceFields(recordId, version, content, now, actor);
	const block = db.prepare('SELECT reason FROM source_blocks WHERE key = ?').get(fields.blockKey);
	const status = block ? 'blocked' : 'active';
	const blockReason = block ? (rowString(block, 'reason') || '来源已屏蔽') : null;
	db.prepare(`INSERT OR IGNORE INTO sources(id, kind, identity_key, block_key, independence_key, fingerprint, status,
		content_fingerprint, manual_version, manual_at, locator_json, created_at, verified_at, block_reason)
		VALUES (?, 'manual', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
		.run(fields.id, fields.identityKey, fields.blockKey, fields.independenceKey, fields.fingerprint, status,
			fields.contentFingerprint, fields.manualVersion, fields.manualAt, JSON.stringify({ conversationId: '' }), fields.createdAt, fields.verifiedAt, blockReason);
	return fields.id;
}

/** 旧库导入来源：与用户直接录入分开保留性质，记录原始格式与条目身份，不伪装成手写。 */
export function insertLegacyImportSource(db: SqliteDatabase, recordId: string, version: number, content: string, actor: string, now: number, legacy: { legacyKey: string; format: string }): string {
	const fields = manualSourceFields(recordId, version, content, now, actor);
	const block = db.prepare('SELECT reason FROM source_blocks WHERE key = ?').get(fields.blockKey);
	const status = block ? 'blocked' : 'active';
	const blockReason = block ? (rowString(block, 'reason') || '来源已屏蔽') : null;
	db.prepare(`INSERT OR IGNORE INTO sources(id, kind, identity_key, block_key, independence_key, fingerprint, status,
		content_fingerprint, manual_version, manual_at, locator_json, created_at, verified_at, block_reason)
		VALUES (?, 'manual', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
		.run(fields.id, fields.identityKey, fields.blockKey, fields.independenceKey, fields.fingerprint, status,
			fields.contentFingerprint, fields.manualVersion, fields.manualAt,
			JSON.stringify({ conversationId: '', origin: 'legacy-import', legacyKey: legacy.legacyKey, format: legacy.format }),
			fields.createdAt, fields.verifiedAt, blockReason);
	return fields.id;
}

export function fieldsFromVersionRow(row: Row): NewVersionFields {
	return {
		title: rowString(row, 'title'), summary: rowString(row, 'summary'), body: rowString(row, 'body'),
		conditions: rowString(row, 'conditions'),
		validity: {
			...(row.valid_from !== null && row.valid_from !== undefined ? { from: rowNumber(row, 'valid_from') } : {}),
			...(row.valid_until !== null && row.valid_until !== undefined ? { until: rowNumber(row, 'valid_until') } : {}),
		},
		...(rowString(row, 'event_date') ? { eventDate: rowString(row, 'event_date') } : {}),
		evidenceKind: rowString(row, 'evidence_kind') as MemoryV2EvidenceKind,
		status: rowString(row, 'status') as MemoryV2Status,
		manualLocked: rowNumber(row, 'manual_locked') === 1,
		...(rowString(row, 'subject') ? { subject: rowString(row, 'subject') } : {}),
		...(rowString(row, 'topic') ? { topic: rowString(row, 'topic') } : {}),
	};
}

export function currentVersionFields(db: SqliteDatabase, recordId: string, version: number): NewVersionFields {
	const row = loadVersion(db, recordId, version);
	if (!row) throw new Error('缺少当前版本');
	return {
		title: row.title, summary: row.summary, body: row.body, conditions: row.conditions,
		validity: row.validity,
		...(row.eventDate ? { eventDate: row.eventDate } : {}),
		evidenceKind: row.evidenceKind, status: row.status, manualLocked: row.manualLocked,
		...(row.subject ? { subject: row.subject } : {}), ...(row.topic ? { topic: row.topic } : {}),
	};
}

export function scopeKeyParts(scope: MemoryV2Scope): string[] {
	return [scope.type, scope.key];
}

export function nextPinRank(db: SqliteDatabase, group: string): number {
	const row = db.prepare('SELECT MAX(rank) AS max_rank FROM pins WHERE pin_group = ?').get(group) as { max_rank?: number | null } | undefined;
	const max = typeof row?.max_rank === 'number' ? row.max_rank : 0;
	return Math.floor(max) + 1000;
}

export function kindOfRow(row: Row): MemoryV2Kind {
	return rowString(row, 'kind') as MemoryV2Kind;
}
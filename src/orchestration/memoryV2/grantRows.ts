import type { SqliteDatabase } from '../knowledge/sqlite';
import { emptyPurposeGrants } from './grants';
import { normalizeLibrarySettings } from './settings';
import { parseRecipient, rowNumber, rowString } from './rows';
import type { MemoryV2Purpose, MemoryV2TaskGrant } from './types';

type Row = Record<string, unknown>;

const allPurposes: MemoryV2Purpose[] = ['read', 'tool-write', 'auto-extract', 'consolidate', 'deep'];

export function mapGrantRow(row: Row): MemoryV2TaskGrant {
	let sourceVersions: string[] = [];
	let purposes = emptyPurposeGrants('missing', 'grant-missing');
	let batch: MemoryV2TaskGrant['batch'];
	try {
		const parsed: unknown = JSON.parse(rowString(row, 'source_versions_json') || '[]');
		if (Array.isArray(parsed)) sourceVersions = (parsed as unknown[]).filter((item): item is string => typeof item === 'string');
	} catch { sourceVersions = []; }
	try {
		const parsed = JSON.parse(rowString(row, 'purposes_json') || '{}') as Record<string, { decision?: string; reason?: string; recipient?: unknown; history?: { policy?: string; cutoff?: number } }>;
		for (const purpose of allPurposes) {
			const item = parsed[purpose];
			if (item && (item.decision === 'allowed' || item.decision === 'denied' || item.decision === 'missing')) {
				purposes[purpose] = {
					decision: item.decision,
					...(purpose === 'read' && typeof item.history?.policy === 'string' && /^[a-f0-9]{64}$/u.test(item.history.policy)
						&& typeof item.history.cutoff === 'number' && Number.isSafeInteger(item.history.cutoff) && item.history.cutoff > 0
						? { history: { policy: item.history.policy, cutoff: item.history.cutoff } } : {}),
					...(item.reason ? { reason: item.reason } : {}),
					...(item.recipient ? { recipient: item.recipient as MemoryV2TaskGrant['purposes'][typeof purpose]['recipient'] } : {}),
				};
			}
		}
	} catch { /* 使用缺失默认值 */ }
	try {
		const parsed: unknown = JSON.parse(rowString(row, 'batch_json') || 'null');
		if (parsed && typeof parsed === 'object') batch = parsed as MemoryV2TaskGrant['batch'];
	} catch { batch = undefined; }
	const recipient = parseRecipient(row.recipient_json as string | undefined);
	let revocation: MemoryV2TaskGrant['revocation'];
	try {
		const parsed: unknown = JSON.parse(rowString(row, 'revocation_json') || 'null');
		if (parsed && typeof parsed === 'object') revocation = parsed as MemoryV2TaskGrant['revocation'];
	} catch { revocation = undefined; }
	const revokedAt = rowNumber(row, 'revoked_at');
	const revocationAll = revokedAt !== undefined && revokedAt !== null && revokedAt !== 0 && (!revocation || revocation.purposes === 'all');
	const revokedSet = new Set<MemoryV2Purpose>(revocation && revocation.purposes !== 'all' ? revocation.purposes : []);
	const effectivePurposes = { ...purposes };
	for (const purpose of allPurposes) {
		if (revocationAll || revokedSet.has(purpose)) {
			effectivePurposes[purpose] = { decision: 'denied', reason: 'revoked', ...(purposes[purpose].recipient ? { recipient: purposes[purpose].recipient } : {}) };
		}
	}
	return {
		version: 1,
		id: rowString(row, 'id'),
		ownerContext: rowString(row, 'owner_context'),
		libraryId: rowString(row, 'library_id'),
		workspaceKey: (rowString(row, 'workspace_key') || null),
		...(rowString(row, 'conversation_kind') ? { conversationKind: rowString(row, 'conversation_kind') as 'dialog' } : {}),
		conversationId: rowString(row, 'conversation_id'),
		entry: rowString(row, 'entry') as MemoryV2TaskGrant['entry'],
		...(rowString(row, 'task_id') ? { taskId: rowString(row, 'task_id') } : {}),
		targetVersion: rowString(row, 'target_version'),
		sourceVersions,
		...(recipient ? { recipient } : {}),
		purposes: effectivePurposes,
		capturedBy: rowString(row, 'captured_by'),
		capturedAt: rowNumber(row, 'captured_at'),
		...(rowString(row, 'parent_grant_id') ? { parentGrantId: rowString(row, 'parent_grant_id') } : {}),
		...(rowNumber(row, 'revoked_at') ? { revokedAt: rowNumber(row, 'revoked_at') } : {}),
		...(revocation ? { revocation } : {}),
		...(rowNumber(row, 'original_text') === 1 ? { originalText: true } : {}),
		...(rowNumber(row, 'deep_original') === 1 ? { deepOriginal: true } : {}),
		...(batch ? { batch } : {}),
	};
}

export function getGrantRow(db: SqliteDatabase, id: string): MemoryV2TaskGrant | undefined {
	const row = db.prepare('SELECT * FROM grants WHERE id = ?').get(id);
	return row ? mapGrantRow(row) : undefined;
}

export function listGrantRows(db: SqliteDatabase): MemoryV2TaskGrant[] {
	const rows = db.prepare('SELECT * FROM grants ORDER BY captured_at, id').all() as Row[];
	return rows.map(mapGrantRow);
}

export function revokeAllGrantsInDb(db: SqliteDatabase, reason: string, now: number): number {
	const rows = db.prepare('SELECT id FROM grants').all() as Row[];
	const update = db.prepare('UPDATE grants SET revoked_at = COALESCE(revoked_at, ?), revocation_json = ? WHERE id = ?');
	const revocation = JSON.stringify({ purposes: 'all', reason, at: now });
	for (const row of rows) update.run(now, revocation, rowString(row, 'id'));
	return rows.length;
}

export function invalidatePendingDeliveriesInDb(db: SqliteDatabase, reason: string, now: number): void {
	db.prepare("UPDATE pending_deliveries SET status = 'invalidated', invalidated_at = ?, reason = ? WHERE invalidated_at IS NULL").run(now, reason);
}

export function revokePurposeInDb(db: SqliteDatabase, purpose: MemoryV2Purpose, reason: string, now: number): number {
	const rows = db.prepare('SELECT id, revocation_json FROM grants').all() as Row[];
	let count = 0;
	for (const row of rows) {
		let previous: MemoryV2TaskGrant['revocation'];
		try {
			const parsed: unknown = JSON.parse(rowString(row, 'revocation_json') || 'null');
			if (parsed && typeof parsed === 'object') previous = parsed as MemoryV2TaskGrant['revocation'];
		} catch { previous = undefined; }
		let purposes: MemoryV2Purpose[] | 'all' = [purpose];
		if (previous) {
			if (previous.purposes === 'all') purposes = 'all';
			else purposes = [...new Set([...previous.purposes, purpose])];
		}
		db.prepare('UPDATE grants SET revoked_at = COALESCE(revoked_at, ?), revocation_json = ? WHERE id = ?')
			.run(now, JSON.stringify({ purposes, reason, at: now }), rowString(row, 'id'));
		count += 1;
	}
	return count;
}

/** 关闭总开关或重新绑定库归属时撤销独立模型授权，重新打开不会自动恢复。 */
export function clearModelAuthorizationsInDb(db: SqliteDatabase, now: number): void {
	db.prepare("DELETE FROM meta WHERE key IN ('consent:extract','consent:consolidate','consent:deep')").run();
	const row = db.prepare("SELECT values_json, config_version FROM settings WHERE scope_key = 'library'").get() as { values_json?: string; config_version?: number } | undefined;
	const current = (() => {
		try { return normalizeLibrarySettings(JSON.parse(row?.values_json ?? '{}')); } catch { return normalizeLibrarySettings(undefined); }
	})();
	const next = { ...current, historyEnabled: false, historyArchived: false, extractAuthorized: false, consolidateAuthorized: false, deepAuthorized: false };
	const version = Number(row?.config_version ?? 0) + 1;
	db.prepare(`INSERT INTO settings(scope_key, values_json, updated_at, config_version) VALUES ('library', ?, ?, ?)
		ON CONFLICT(scope_key) DO UPDATE SET values_json = excluded.values_json, updated_at = excluded.updated_at, config_version = excluded.config_version`)
		.run(JSON.stringify(next), now, version);
}

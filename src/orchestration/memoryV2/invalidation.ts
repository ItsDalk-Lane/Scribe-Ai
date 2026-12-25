import type { SqliteDatabase } from '../knowledge/sqlite';
import { createHash } from 'node:crypto';
import { contentHashes } from './internal';
import { rowString } from './rows';
import { MemoryV2Error, type MemoryV2Verification } from './types';

type Row = Record<string, unknown>;

export function shortContentHash(summary: string): string {
	return contentHashes(summary, '')[1]!;
}

export function sourceContentHash(identityKey: string, summary: string, scope: { type: string; key: string }): string {
	return sha256String('scribe-memory-v2-source-content\0' + JSON.stringify([identityKey, summary.trim(), scope.type, scope.key]));
}

function sha256String(value: string): string {
	return createHash('sha256').update(value, 'utf8').digest('hex');
}

function scopedContentBlockKey(scope: { type: string; key: string }, hash: string): string {
	return scopedContentBlockKeyFor(scope, hash);
}

export function scopedContentBlockKeyFor(scope: { type: string; key: string }, hash: string): string {
	return `content:${scope.type}:${scope.key}:${hash}`;
}

export function scopedContentHashFor(scope: { type: string; key: string }, hash: string): string {
	return sha256String('scribe-memory-v2-scoped-content\0' + JSON.stringify([scope.type, scope.key, hash]));
}

function scopedContentHash(scope: { type: string; key: string }, hash: string): string {
	return scopedContentHashFor(scope, hash);
}

export function invalidateDependents(db: SqliteDatabase, recordId: string, reason: string, now: number, visited = new Set<string>()): void {
	if (visited.has(recordId)) return;
	visited.add(recordId);
	db.prepare(`INSERT INTO invalidations(id, target_kind, target_id, reason, created_at) VALUES (?, 'record', ?, ?, ?)`)
		.run('inv_' + cryptoRandom(), recordId, reason, now);
	const derivedRows = db.prepare('SELECT DISTINCT derived_id FROM derived_inputs WHERE record_id = ?').all(recordId) as Row[];
	for (const row of derivedRows) {
		const derivedId = rowString(row, 'derived_id');
		db.prepare(`UPDATE derived_items SET status = 'invalid', content = NULL, invalidated_at = ?, reason = ? WHERE id = ?`)
			.run(now, reason, derivedId);
		db.prepare(`INSERT INTO invalidations(id, target_kind, target_id, reason, created_at) VALUES (?, 'derived', ?, ?, ?)`)
			.run('inv_' + cryptoRandom(), derivedId, reason, now);
	}
	// 只沿绑定在依赖方当前版本上的关系传播失效，旧版本或不存在版本的残留关系不得影响当前版本。
	const dependents = db.prepare(`SELECT DISTINCT r.from_id FROM relations r JOIN records rec ON rec.id = r.from_id
		WHERE r.kind = 'depends' AND r.to_id = ? AND rec.current_version = r.from_version AND rec.status != 'purged'`).all(recordId) as Row[];
	for (const row of dependents) {
		const fromId = rowString(row, 'from_id');
		if (visited.has(fromId)) continue;
		db.prepare(`UPDATE records SET verification = 'pending', invalidation_reason = ? WHERE id = ? AND status != 'purged'`)
			.run('dependency-invalidated', fromId);
		invalidateDependents(db, fromId, 'dependency-invalidated', now, visited);
	}
	db.prepare(`UPDATE pending_deliveries SET status = 'invalidated', invalidated_at = ?, reason = ? WHERE invalidated_at IS NULL`)
		.run(now, reason);
}

export function markRecordVerification(db: SqliteDatabase, recordId: string, verification: MemoryV2Verification, reason: string, now: number, propagate: boolean): void {
	db.prepare('UPDATE records SET verification = ?, invalidation_reason = ? WHERE id = ?').run(verification, reason, recordId);
	if (verification !== 'ok' && propagate) invalidateDependents(db, recordId, reason, now);
	if (verification === 'ok') {
		db.prepare('UPDATE invalidations SET resolved_at = ? WHERE target_kind = ? AND target_id = ? AND resolved_at IS NULL')
			.run(now, 'record', recordId);
	}
}

// 一条原文可支持多个独立事实。只保留不可还原的事实归属，以便撤销时逐一释放。
export function releaseForgottenSource(db: SqliteDatabase, blockKey: string, recordId: string): void {
	const kind = 'raw:' + sha256String(blockKey);
	db.prepare('DELETE FROM forgotten_fingerprints WHERE kind=? AND hash=?').run(kind, sha256String(recordId));
	if (!db.prepare('SELECT 1 FROM forgotten_fingerprints WHERE kind=?').get(kind)) {
		db.prepare("DELETE FROM source_blocks WHERE key=? AND kind='forgotten-source'").run(blockKey);
	}
}

export function addForgottenBlocks(db: SqliteDatabase, input: {
	recordId: string;
	summary: string; body: string; conditions: string; title: string; now: number;
	scope: { type: string; key: string };
	sources: { identityKey: string; blockKey: string }[];
}): number {
	let blocks = 0;
	const hashes = contentHashes(input.summary, input.body, input.conditions, input.title);
	for (const hash of hashes) {
		const scoped = scopedContentHash(input.scope, hash);
		db.prepare('INSERT OR IGNORE INTO forgotten_fingerprints(kind, hash, created_at) VALUES (?, ?, ?)').run('content', scoped, input.now);
		db.prepare('INSERT OR IGNORE INTO source_blocks(key, kind, reason, created_at) VALUES (?, ?, ?, ?)')
			.run(scopedContentBlockKey(input.scope, hash), 'forgotten-content', '被遗忘内容不得自动重新提炼', input.now);
		blocks += 1;
	}
	for (const source of input.sources) {
		const hash = sourceContentHash(source.identityKey, input.summary, input.scope);
		db.prepare('INSERT OR IGNORE INTO forgotten_fingerprints(kind, hash, created_at) VALUES (?, ?, ?)').run('source-content', hash, input.now);
		// 同源分叉共享来源身份键：忘记后按来源屏蔽键阻断再次提炼，避免分叉绕过。
		if (source.blockKey) {
			db.prepare('INSERT OR IGNORE INTO forgotten_fingerprints(kind, hash, created_at) VALUES (?, ?, ?)')
				.run('raw:' + sha256String(source.blockKey), sha256String(input.recordId), input.now);
			db.prepare('INSERT OR IGNORE INTO source_blocks(key, kind, reason, created_at) VALUES (?, ?, ?, ?)')
				.run(source.blockKey, 'forgotten-source', '被遗忘来源不得自动重新提炼', input.now);
		}
	}
	return blocks;
}

export function assertNotBlockedForCreation(db: SqliteDatabase, sourceRows: Row[], summary: string, scope: { type: string; key: string }): void {
	const blocked = () => new MemoryV2Error('blocked', '该来源或内容已被屏蔽，不能再次写入。');
	const shortHash = shortContentHash(summary);
	const contentBlock = db.prepare('SELECT key FROM source_blocks WHERE key = ?').get(scopedContentBlockKey(scope, shortHash));
	if (contentBlock) throw blocked();
	for (const source of sourceRows) {
		const status = rowString(source, 'status');
		if (status === 'blocked') throw blocked();
		const blockKey = rowString(source, 'block_key');
		const block = db.prepare('SELECT key FROM source_blocks WHERE key = ?').get(blockKey);
		if (block) throw blocked();
		const sourceHash = sourceContentHash(rowString(source, 'identity_key'), summary, scope);
		const forgotten = db.prepare('SELECT hash FROM forgotten_fingerprints WHERE kind = ? AND hash = ?').get('source-content', sourceHash);
		if (forgotten) throw blocked();
	}
	const shortForgotten = db.prepare('SELECT hash FROM forgotten_fingerprints WHERE kind = ? AND hash = ?').get('content', scopedContentHash(scope, shortHash));
	if (shortForgotten) throw blocked();
}


export function cryptoRandom(): string {
	return Math.random().toString(36).slice(2) + Date.now().toString(36);
}
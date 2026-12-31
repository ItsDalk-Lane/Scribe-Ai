import { invalidateDocument, liveDocument } from './wikiDocuments';
import { canTransferRecord } from './materialPolicy';
import type { SqliteDatabase } from '../knowledge/sqlite';
import { inTransaction } from './db';
import { actorOf, assertContextWritable, assertRecordAccess, libraryIdOf, recordScopeAccess, workspaceKeyOf } from './internal';
import { markRecordVerification } from './invalidation';
import { checkedDirectSources, dependenciesReady, evaluateDirectSources, isSourceRowBlocked } from './dependencies';
import { grantBindingDenied } from './grantsOps';
import {
	describeSource, isMissingConversation, legacySourceRef, runExplicitlyDeniesMemory, runsForSourceQuery,
	sourceEventWorkspace, sourceGrantBinding, verifyCommittedSource, type SourceVerifyOutcome,
} from './sources';
import { getSourceRow, loadRecord, mapSource, rowNumber, rowString, versionDependencies } from './rows';
import { isEffectiveRecord } from './rules';
import { resolveWorkspaceBinding, sha256 } from './scope';
import type { MemoryV2Internal } from './internal';
import { MemoryV2Error, type MemoryV2BlockResult, type MemoryV2Context, type MemoryV2Record, type MemoryV2Source, type MemoryV2SourceBlock, type MemoryV2SourceQuery, type MemoryV2VerificationSummary } from './types';

type Row = Record<string, unknown>;

function sourceRecordForVerify(row: Row) {
	let locator = { conversationId: rowString(row, 'conversation_id') };
	const raw = rowString(row, 'locator_json');
	try { locator = JSON.parse(raw) as typeof locator; } catch { /* 使用基础定位 */ }
	return {
		kind: rowString(row, 'kind') as 'conversation' | 'task' | 'message' | 'receipt',
		conversationId: rowString(row, 'conversation_id') || locator.conversationId || undefined,
		taskId: rowString(row, 'task_id') || undefined,
		messageId: rowString(row, 'message_id') || undefined,
		callId: rowString(row, 'call_id') || undefined,
		branchKey: rowString(row, 'branch_key') || undefined,
		fingerprint: rowString(row, 'fingerprint'),
		identityKey: rowString(row, 'identity_key'),
		verification: row.verification ? row.verification as MemoryV2Source['verification'] : undefined,
		locatorJson: locator,
	};
}

function affectedRecordIdsBySources(db: SqliteDatabase, sourceIds: readonly string[]): string[] {
	if (!sourceIds.length) return [];
	const placeholders = sourceIds.map(() => '?').join(',');
	const rows = db.prepare(`SELECT DISTINCT rs.record_id FROM record_sources rs JOIN records r ON r.id = rs.record_id
		AND rs.version = r.current_version WHERE rs.source_id IN (${placeholders})`).all(...sourceIds) as Row[];
	return rows.map(row => rowString(row, 'record_id'));
}

function affectedRecordIdsBySource(db: SqliteDatabase, sourceId: string): string[] {
	return affectedRecordIdsBySources(db, [sourceId]);
}

/** 以当前真实工作区、事件工作区和数据库授权共同复核来源；任一不成立都不能保持有效。 */
async function finalizeCommittedOutcome(rt: MemoryV2Internal, row: Row, outcome: SourceVerifyOutcome): Promise<SourceVerifyOutcome> {
	if (outcome.status !== 'active') return outcome;
	if (outcome.explicitDeny) return { status: 'excluded', reason: 'task-denied-memory', explicitDeny: true };
	let bindingKey: string | undefined;
	if (rowString(row, 'kind') !== 'manual') {
		const storedWorkspace = rowString(row, 'workspace_key') || null;
		if (!storedWorkspace || !outcome.eventWorkspace) return { status: 'changed', reason: 'workspace-missing' };
		try {
			const libraryId = await libraryIdOf(rt);
			const binding = await resolveWorkspaceBinding({
				vaultRoot: rt.options.vaultRoot, ownerContext: rt.ownerContext, deviceBinding: rt.deviceBinding,
				workspace: outcome.eventWorkspace, libraryId, verifyWorkspace: rt.verifyWorkspace,
			});
			bindingKey = binding.key;
		} catch {
			return { status: 'changed', reason: 'workspace-unavailable' };
		}
		if (bindingKey !== storedWorkspace) return { status: 'changed', reason: 'workspace-changed' };
	}
	if (outcome.grantBindings?.length) {
		const db = await rt.db.readDb();
		const libraryId = await libraryIdOf(rt);
		const denied = grantBindingDenied(db, outcome.grantBindings.map(item => ({ ...item, ...(bindingKey !== undefined ? { workspaceKey: bindingKey } : {}) })),
			'read', rt.ownerContext, libraryId);
		if (denied) return { status: denied === 'grant-unavailable' ? 'unreadable' : 'excluded', reason: denied };
	}
	return outcome;
}

function manualSourceOwners(db: SqliteDatabase, sourceId: string): Row[] {
	return db.prepare(`SELECT DISTINCT r.id, r.scope_type, r.scope_key FROM record_sources rs
		JOIN records r ON r.id = rs.record_id WHERE rs.source_id = ?`).all(sourceId);
}

function sourceAccess(db: SqliteDatabase, ctx: MemoryV2Context | undefined, row: Row, currentWorkspaceKey: string | null, mode: 'read' | 'write'): { allowed: boolean; reason?: string } {
	if (!ctx) return { allowed: false, reason: 'context-required' };
	if (rowString(row, 'kind') === 'manual') {
		const owners = manualSourceOwners(db, rowString(row, 'id'));
		if (!owners.length) return { allowed: false, reason: 'scope-unbound' };
		for (const owner of owners) {
			const access = recordScopeAccess(db, ctx, {
				scope: { type: rowString(owner, 'scope_type') as never, key: rowString(owner, 'scope_key') },
			}, currentWorkspaceKey, mode);
			if (!access.allowed) return access;
		}
		return { allowed: true };
	}
	const workspace = rowString(row, 'workspace_key') || null;
	if (!workspace) return { allowed: false, reason: 'scope-unbound' };
	return recordScopeAccess(db, ctx, { scope: { type: 'workspace', key: workspace } }, currentWorkspaceKey, mode);
}

function assertSourceAccessible(db: SqliteDatabase, ctx: MemoryV2Context | undefined, row: Row, currentWorkspaceKey: string | null, mode: 'read' | 'write'): void {
	const access = sourceAccess(db, ctx, row, currentWorkspaceKey, mode);
	if (access.allowed) return;
	if (access.reason === 'workspace-mismatch' || access.reason === 'scope-unbound') {
		throw new MemoryV2Error('denied', '不能操作其他工作区或范围的记忆来源。', { reason: access.reason });
	}
	if (access.reason === 'entry-denied') throw new MemoryV2Error('denied', '当前入口不能访问该记忆来源。', { reason: 'entry-denied' });
	if (access.reason === 'read-only-view') throw new MemoryV2Error('denied', '跨区管理视图只读，不能修改来源。', { reason: 'read-only-view' });
	throw new MemoryV2Error('denied', '记忆来源作用范围无法核验。', { reason: access.reason ?? 'scope' });
}

export async function createSource(rt: MemoryV2Internal, ctx: MemoryV2Context | undefined, query: MemoryV2SourceQuery): Promise<MemoryV2Source> {
	const currentWorkspaceKey = await assertContextWritable(rt, ctx);
	if (!rt.conversations) throw new MemoryV2Error('unavailable', '没有可读取的已提交会话存储。');
	let snapshot;
	try {
		snapshot = await rt.conversations.load(query.conversationId);
	} catch (error) {
		throw new MemoryV2Error('unlocatable', '找不到已提交的会话记录。', {
			reason: isMissingConversation(error) ? 'missing-source' : 'source-unreadable',
		});
	}
	const descriptor = describeSource(snapshot, query);
	const runs = runsForSourceQuery(snapshot, query);
	if (runs.some(runExplicitlyDeniesMemory)) {
		throw new MemoryV2Error('source-invalid', '原任务明确拒绝记忆，旧原话接口的允许结果不能登记有效来源。', { reason: 'task-denied-memory' });
	}
	const eventWorkspace = sourceEventWorkspace(snapshot, query);
	if (!eventWorkspace) {
		throw new MemoryV2Error('workspace-unavailable', '来源缺少事件发生时的真实工作区归属，不能登记为有效来源。');
	}
	const libraryId = await libraryIdOf(rt);
	const binding = await resolveWorkspaceBinding({
		vaultRoot: rt.options.vaultRoot, ownerContext: rt.ownerContext, deviceBinding: rt.deviceBinding,
		workspace: eventWorkspace, libraryId, verifyWorkspace: rt.verifyWorkspace,
	});
	if (currentWorkspaceKey === null || binding.key !== currentWorkspaceKey) {
		throw new MemoryV2Error('denied', '来源事件属于其他工作区，不能登记为当前工作区的有效来源。', { reason: 'workspace-mismatch' });
	}
	const workspaceKey = binding.key;
	const grantBindings = runs
		.map(run => sourceGrantBinding(run, query.conversationId))
		.filter((item): item is NonNullable<ReturnType<typeof sourceGrantBinding>> => Boolean(item))
		.map(item => ({ ...item, workspaceKey }));
	if (query.workspaceKey && query.workspaceKey !== workspaceKey) {
		throw new MemoryV2Error('denied', '来源工作区与事件发生时的绑定不一致。', { reason: 'workspace-mismatch' });
	}
	if (rt.authorizeSource) {
		let decision;
		try {
			decision = await rt.authorizeSource(legacySourceRef({
				kind: descriptor.kind, conversationId: descriptor.conversationId,
				...(descriptor.taskId ? { taskId: descriptor.taskId } : {}),
				...(descriptor.messageId ? { messageId: descriptor.messageId } : {}),
				...(descriptor.callId ? { callId: descriptor.callId } : {}),
				...(descriptor.branchKey ? { branchKey: descriptor.branchKey } : {}),
				fingerprint: descriptor.fingerprint,
				...(descriptor.verification ? { verification: descriptor.verification } : {}),
				locator: descriptor.locator,
			}), snapshot);
		} catch {
			throw new MemoryV2Error('unavailable', '来源授权核验暂时不可用。');
		}
		if (!decision.allowed) {
			throw new MemoryV2Error('source-invalid', '来源已明确排除、删除或未获授权。', { reason: decision.reason ?? 'source-excluded' });
		}
	}
	const db = await rt.db.writeDb();
	return inTransaction(db, () => {
		actorOf(rt, ctx);
		const grantDenied = grantBindingDenied(db, grantBindings, 'read', rt.ownerContext, libraryId);
		if (grantDenied) {
			throw new MemoryV2Error('source-invalid', '原任务授权决定或完整事件绑定与数据库不一致，不能登记有效来源。', { reason: grantDenied });
		}
		const existing = db.prepare('SELECT * FROM sources WHERE identity_key = ? AND fingerprint = ?')
			.get(descriptor.identityKey, descriptor.fingerprint);
		if (existing) {
			const identityMatches = rowString(existing, 'kind') === descriptor.kind
				&& rowString(existing, 'branch_key') === descriptor.branchKey
				&& (rowString(existing, 'task_id') || '') === (descriptor.taskId ?? '')
				&& (rowString(existing, 'message_id') || '') === (descriptor.messageId ?? '')
				&& (rowString(existing, 'call_id') || '') === (descriptor.callId ?? '')
				&& (existing.ordinal ?? null) === (descriptor.ordinal ?? null);
			if (!identityMatches) {
				throw new MemoryV2Error('source-invalid', '来源身份与既有记录不一致，不能复用旧来源。', { reason: 'source-identity-mismatch' });
			}
			if ((rowString(existing, 'workspace_key') || null) !== workspaceKey) {
				throw new MemoryV2Error('source-invalid', '来源事件工作区已变化，需重新核验后再使用。', { reason: 'workspace-changed' });
			}
			return mapSource(existing);
		}
		const block = db.prepare('SELECT reason FROM source_blocks WHERE key = ?').get(descriptor.blockKey);
		const now = rt.now();
		// 来源唯一编号同时包含真实谱系身份与版本指纹，不能只按版本指纹导致不同会话主键冲突后串用原行。
		const id = 'src_' + sha256('scribe-memory-v2-source-id\0' + JSON.stringify([descriptor.identityKey, descriptor.fingerprint])).slice(0, 24);
		const status = block ? 'blocked' : descriptor.verification === 'excluded' ? 'excluded' : 'active';
		db.prepare(`INSERT OR IGNORE INTO sources(id, kind, identity_key, block_key, independence_key, fingerprint, status,
			verification, conversation_id, task_id, message_id, call_id, branch_key, ordinal, instruction_fingerprint,
			content_fingerprint, workspace_key, locator_json, created_at, verified_at, block_reason)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
			.run(id, descriptor.kind, descriptor.identityKey, descriptor.blockKey, descriptor.independenceKey,
				descriptor.fingerprint, status, descriptor.verification ?? null, descriptor.conversationId,
				descriptor.taskId ?? null, descriptor.messageId ?? null, descriptor.callId ?? null,
				descriptor.branchKey, descriptor.ordinal ?? null, descriptor.instructionFingerprint ?? null,
				descriptor.contentFingerprint ?? null, workspaceKey, JSON.stringify(descriptor.locator),
				now, now, block ? rowString(block, 'reason') || '来源已屏蔽' : descriptor.verification === 'excluded' ? '来源不能作为独立证据' : null);
		const row = db.prepare('SELECT * FROM sources WHERE identity_key = ? AND fingerprint = ?')
			.get(descriptor.identityKey, descriptor.fingerprint);
		if (!row) throw new MemoryV2Error('invalid', '来源写入后无法读取。');
		if ((rowString(row, 'workspace_key') || null) !== workspaceKey) {
			throw new MemoryV2Error('source-invalid', '来源身份冲突，不能复用其他工作区的来源。', { reason: 'source-identity-mismatch' });
		}
		return mapSource(row);
	});
}

export async function getSource(rt: MemoryV2Internal, target: string | MemoryV2Context | undefined, maybe?: string | MemoryV2Context): Promise<MemoryV2Source | undefined> {
	const id = typeof target === 'string' ? target : typeof maybe === 'string' ? maybe : '';
	const ctx = typeof target === 'string' ? (maybe && typeof maybe === 'object' ? maybe : undefined) : (target && typeof target === 'object' ? target : undefined);
	if (!ctx) return undefined;
	actorOf(rt, ctx);
	const currentWorkspaceKey = await workspaceKeyOf(rt, ctx);
	const db = await rt.db.readDb();
	if (!db) return undefined;
	const row = getSourceRow(db, id);
	if (!row) return undefined;
	if (!sourceAccess(db, ctx, row, currentWorkspaceKey, 'read').allowed) return undefined;
	return mapSource(row);
}

async function reverifySourceById(rt: MemoryV2Internal, sourceId: string): Promise<MemoryV2Source> {
	const db = await rt.db.writeDb();
	const initial = getSourceRow(db, sourceId);
	if (!initial) throw new MemoryV2Error('not-found', '找不到记忆来源。');
	if (rowString(initial, 'status') === 'blocked') return mapSource(initial);
	if (rowString(initial, 'kind') === 'manual') return mapSource(initial);
	if (rowString(initial,'kind')==='document') {
		if(!liveDocument(rt,db,sourceId)) inTransaction(db,()=>invalidateDocument(db,sourceId,rt.now()));
		return mapSource(getSourceRow(db,sourceId)!);
	}
	if (!rt.conversations) throw new MemoryV2Error('unavailable', '没有可读取的已提交会话存储。');
	const rawOutcome = await verifyCommittedSource(rt.conversations, sourceRecordForVerify(initial), rt.authorizeSource);
	const outcome = await finalizeCommittedOutcome(rt, initial, rawOutcome);
	return inTransaction(db, () => {
		actorOf(rt, undefined);
		const row = getSourceRow(db, sourceId);
		if (!row) throw new MemoryV2Error('not-found', '找不到记忆来源。');
		if (rowString(row, 'status') === 'blocked') return mapSource(row);
		const now = rt.now();
		const hardInvalid = outcome.status === 'deleted' || outcome.status === 'excluded';
		const verification = outcome.verification ?? (rowString(row, 'verification') || undefined);
		const nonVerified = verification !== undefined && verification !== 'verified';
		db.prepare('UPDATE sources SET status = ?, verification = ?, verified_at = ?, block_reason = ? WHERE id = ?')
			.run(outcome.status, verification ?? null, now, outcome.reason ?? null, sourceId);
		if (outcome.status !== 'active' || nonVerified) {
			const reason = `source-${outcome.status}${outcome.reason ? ':' + outcome.reason : ''}`;
			const records = affectedRecordIdsBySource(db, sourceId);
			const verificationState = hardInvalid || nonVerified ? 'invalid' : 'pending';
			for (const recordId of records) {
				markRecordVerification(db, recordId, verificationState, reason, now, true);
			}
		}
		return mapSource(getSourceRow(db, sourceId)!);
	});
}

export async function verifySource(rt: MemoryV2Internal, ctx: MemoryV2Context | undefined, sourceId: string): Promise<MemoryV2Source> {
	const currentWorkspaceKey = await assertContextWritable(rt, ctx);
	const db = await rt.db.writeDb();
	const initial = getSourceRow(db, sourceId);
	if (!initial) throw new MemoryV2Error('not-found', '找不到记忆来源。');
	// 任何状态先核对范围权限，已屏蔽来源也不能在跨区调用时提前返回内容。
	assertSourceAccessible(db, ctx, initial, currentWorkspaceKey, 'write');
	return reverifySourceById(rt, sourceId);
}

/** 真实会话编辑、截断、分叉等变更事件：重新核验该会话全部非手工来源并同步传播到依赖。 */
export async function handleConversationChanged(rt: MemoryV2Internal, conversationId: string): Promise<{ checked: number; invalidated: number }> {
	if (!conversationId) return { checked: 0, invalidated: 0 };
	const db = await rt.db.writeDb();
	const rows = db.prepare("SELECT id, status FROM sources WHERE conversation_id = ? AND kind != 'manual' AND status NOT IN ('blocked', 'deleted')")
		.all(conversationId) as Row[];
	let invalidated = 0;
	for (const row of rows) {
		const id = rowString(row, 'id');
		if (!id) continue;
		const result = await reverifySourceById(rt, id);
		if (result.status !== 'active') invalidated += 1;
	}
	return { checked: rows.length, invalidated };
}

/** 原话排除、恢复或删除偏好变化：重新核验全部在途非手工来源并立即传播失效。 */
export async function handleSourcePreferencesChanged(rt: MemoryV2Internal): Promise<{ checked: number; invalidated: number }> {
	const db = await rt.db.writeDb();
	const rows = db.prepare("SELECT id FROM sources WHERE kind != 'manual' AND status IN ('active', 'excluded', 'changed', 'unreadable')").all() as Row[];
	let invalidated = 0;
	for (const row of rows) {
		const id = rowString(row, 'id');
		if (!id) continue;
		const result = await reverifySourceById(rt, id);
		if (result.status !== 'active') invalidated += 1;
	}
	return { checked: rows.length, invalidated };
}

/** 事务内先核验直接来源、再递归核验完整依赖链，分清直接来源失效与上游依赖失效。 */
function evaluateRecordInTransaction(db: SqliteDatabase, recordId: string, version: number, now: number): MemoryV2Record {
	const versionRow = db.prepare('SELECT evidence_kind FROM record_versions WHERE record_id = ? AND version = ?').get(recordId, version);
	if (!versionRow) throw new MemoryV2Error('not-found', '找不到当前记忆版本。');
	const evidenceKind = rowString(versionRow, 'evidence_kind');
	const direct = evaluateDirectSources(db, recordId, version, evidenceKind);
	const dependencyUnready = direct.status === 'ok' ? !dependenciesReady(db, recordId, now) : false;
	let verification: 'ok' | 'pending' | 'invalid';
	let reason: string;
	if (direct.status !== 'ok') {
		verification = direct.status;
		reason = direct.reason;
	} else if (dependencyUnready) {
		verification = 'pending';
		reason = 'dependency-invalidated';
	} else {
		verification = 'ok';
		reason = '';
	}
	markRecordVerification(db, recordId, verification, reason, now, verification !== 'ok');
	const loaded = loadRecord(db, recordId);
	if (!loaded) throw new MemoryV2Error('not-found', '找不到记忆条目。');
	return loaded;
}

/** 预览与常驻提交前的实时来源核验：在进入写事务前识别尚未落库的排除、删除或原话变化。 */
export async function assertLiveSourcesReadyForPin(rt: MemoryV2Internal, ctx: MemoryV2Context | undefined, record: Pick<MemoryV2Record, 'id' | 'version' | 'evidenceKind'>): Promise<void> {
	if (!rt.conversations) return;
	const db = await rt.db.readDb();
	if (!db) return;
	const sourceIds = (db.prepare('SELECT source_id FROM record_sources WHERE record_id = ? AND version = ? ORDER BY position')
		.all(record.id, record.version) as Row[]).map(row => rowString(row, 'source_id'));
	for (const id of sourceIds) {
		const row = getSourceRow(db, id);
		if (!row) continue;
		if (rowString(row, 'kind') === 'manual') continue;
		if (isSourceRowBlocked(db, row) || rowString(row, 'status') !== 'active') continue;
		const raw = await verifyCommittedSource(rt.conversations, sourceRecordForVerify(row), rt.authorizeSource);
		const outcome = await finalizeCommittedOutcome(rt, row, raw);
		const kind = rowString(row, 'kind');
		const verification = outcome.verification ?? (rowString(row, 'verification') || undefined);
		const nonVerified = verification !== undefined && verification !== 'verified';
		const invalidReceipt = kind === 'receipt' && verification !== 'verified';
		if (outcome.status === 'deleted' || outcome.status === 'excluded' || nonVerified || invalidReceipt) {
			throw new MemoryV2Error('invalid', '直接来源已失效、被排除或未通过核验，不能设为常驻。', {
				reason: outcome.reason ?? `source-${outcome.status}`,
			});
		}
		if (outcome.status !== 'active') {
			throw new MemoryV2Error('invalid', '直接来源待核验或已变化，不能设为常驻。', {
				reason: outcome.reason ?? `source-${outcome.status}`,
			});
		}
	}
	void ctx;
}

export async function verifyRecordSources(rt: MemoryV2Internal, ctx: MemoryV2Context | undefined, recordId: string): Promise<MemoryV2Record> {
	const currentWorkspaceKey = await assertContextWritable(rt, ctx);
	const db = await rt.db.writeDb();
	const captured = db.prepare('SELECT current_version, status, scope_type, scope_key FROM records WHERE id = ?').get(recordId);
	if (!captured) throw new MemoryV2Error('not-found', '找不到记忆条目。');
	assertRecordAccess(db, ctx, { scope: { type: rowString(captured, 'scope_type') as never, key: rowString(captured, 'scope_key') } }, currentWorkspaceKey, 'write');
	const version = rowNumber(captured, 'current_version');
	const sourceIds = (db.prepare('SELECT source_id FROM record_sources WHERE record_id = ? AND version = ? ORDER BY position')
		.all(recordId, version) as Row[]).map(row => rowString(row, 'source_id'));
	const outcomes = new Map<string, SourceVerifyOutcome>();
	for (const id of sourceIds) {
		const row = getSourceRow(db, id);
		if (!row) continue;
		assertSourceAccessible(db, ctx, row, currentWorkspaceKey, 'write');
		if (rowString(row, 'kind') === 'manual' || rowString(row, 'status') === 'blocked') continue;
		if (!rt.conversations) throw new MemoryV2Error('unavailable', '没有可读取的已提交会话存储。');
		const raw = await verifyCommittedSource(rt.conversations, sourceRecordForVerify(row), rt.authorizeSource);
		outcomes.set(id, await finalizeCommittedOutcome(rt, row, raw));
	}
	return inTransaction(db, () => {
		actorOf(rt, ctx);
		const now = rt.now();
		const recordRow = db.prepare('SELECT current_version, status, scope_type, scope_key FROM records WHERE id = ?').get(recordId);
		if (!recordRow) throw new MemoryV2Error('not-found', '找不到记忆条目。');
		// 事务提交前重新核对当前版本；异步复核期间发生版本变化时不得把旧结论写回新版本。
		if (rowNumber(recordRow, 'current_version') !== version) {
			throw new MemoryV2Error('conflict', '记忆条目在来源复核期间已变化，请重新核对后再提交。', { recordId, currentVersion: rowNumber(recordRow, 'current_version') });
		}
		const currentSourceIds = (db.prepare('SELECT source_id FROM record_sources WHERE record_id = ? AND version = ? ORDER BY position')
			.all(recordId, version) as Row[]).map(row => rowString(row, 'source_id'));
		const impacted = new Map<string, { hard: boolean; reason: string }>();
		for (const id of currentSourceIds) {
			const outcome = outcomes.get(id);
			if (!outcome) continue;
			const row = getSourceRow(db, id);
			if (!row || rowString(row, 'status') === 'blocked') continue;
			const verification = outcome.verification ?? (rowString(row, 'verification') || null);
			db.prepare('UPDATE sources SET status = ?, verification = ?, verified_at = ?, block_reason = ? WHERE id = ?')
				.run(outcome.status, verification, now, outcome.reason ?? null, id);
			const nonVerified = verification !== null && verification !== 'verified';
			if (outcome.status !== 'active' || nonVerified) {
				const hard = outcome.status === 'deleted' || outcome.status === 'excluded' || nonVerified;
				const reason = `source-${outcome.status}${outcome.reason ? ':' + outcome.reason : ''}`;
				for (const affectedId of affectedRecordIdsBySource(db, id)) {
					if (affectedId === recordId) continue;
					const prior = impacted.get(affectedId);
					if (!prior || (hard && !prior.hard)) impacted.set(affectedId, { hard, reason });
				}
			}
		}
		// 任一来源状态变化必须同时传播到全部当前引用记录、派生内容与下游依赖。
		for (const [affectedId, info] of impacted) {
			markRecordVerification(db, affectedId, info.hard ? 'invalid' : 'pending', info.reason, now, true);
		}
		return evaluateRecordInTransaction(db, recordId, version, now);
	});
}

export async function verifyAllSources(rt: MemoryV2Internal, ctx: MemoryV2Context | undefined): Promise<MemoryV2VerificationSummary> {
	await assertContextWritable(rt, ctx);
	const currentWorkspaceKey = await workspaceKeyOf(rt, ctx);
	const db = await rt.db.writeDb();
	const all = db.prepare("SELECT id, workspace_key FROM sources WHERE kind != 'manual'").all() as Row[];
	const rows = all.filter(row => {
		const workspace = rowString(row, 'workspace_key') || null;
		return workspace !== null && workspace === currentWorkspaceKey;
	});
	let invalidated = 0;
	for (const row of rows) {
		const result = await verifySource(rt, ctx, rowString(row, 'id'));
		if (result.status !== 'active') invalidated += 1;
	}
	return { checked: rows.length, invalidated };
}

export async function blockSource(rt: MemoryV2Internal, ctx: MemoryV2Context | undefined, input: { sourceId?: string; sourceIds?: string[]; reason?: string }): Promise<MemoryV2BlockResult> {
	const currentWorkspaceKey = await assertContextWritable(rt, ctx);
	const ids = [...new Set([...(input.sourceId ? [input.sourceId] : []), ...(input.sourceIds ?? [])])];
	if (!ids.length) throw new MemoryV2Error('invalid', '需要指定要屏蔽的来源。');
	const db = await rt.db.writeDb();
	return inTransaction(db, () => {
		actorOf(rt, ctx);
		const now = rt.now();
		const rows = ids.map(id => getSourceRow(db, id)).filter((row): row is Row => Boolean(row));
		if (!rows.length) throw new MemoryV2Error('not-found', '找不到要屏蔽的来源。');
		for (const row of rows) assertSourceAccessible(db, ctx, row, currentWorkspaceKey, 'write');
		const blockKeys = new Set(rows.map(row => rowString(row, 'block_key')));
		const reason = input.reason?.trim() || '来源已屏蔽';
		for (const key of blockKeys) {
			db.prepare("INSERT INTO source_blocks(key, kind, reason, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET kind='source', reason=excluded.reason, created_at=excluded.created_at")
				.run(key, 'source', reason, now);
			db.prepare("UPDATE sources SET status = 'blocked', block_reason = ?, verified_at = ? WHERE block_key = ?")
				.run(reason, now, key);
		}
		const placeholders = [...blockKeys].map(() => '?').join(',');
		const affectedRows = db.prepare(`SELECT DISTINCT rs.record_id FROM record_sources rs
			JOIN records r ON r.id = rs.record_id AND rs.version = r.current_version
			JOIN sources s ON s.id = rs.source_id WHERE s.block_key IN (${placeholders})`).all(...blockKeys) as Row[];
		const affected = affectedRows.map(row => rowString(row, 'record_id'));
		for (const recordId of affected) {
			markRecordVerification(db, recordId, 'invalid', 'source-blocked', now, true);
			db.prepare('UPDATE invalidations SET reason = ? WHERE target_kind = ? AND target_id = ? AND resolved_at IS NULL')
				.run('source-blocked', 'record', recordId);
		}
		const blocked = rowNumber(db.prepare(`SELECT COUNT(*) AS c FROM sources WHERE block_key IN (${placeholders})`).get(...blockKeys), 'c');
		return { blocked, affectedRecords: affected };
	});
}

export async function listSources(rt: MemoryV2Internal, ctx: MemoryV2Context | undefined, recordId: string): Promise<MemoryV2Source[]> {
	await assertContextWritable(rt, ctx);
	const currentWorkspaceKey = await workspaceKeyOf(rt, ctx);
	const db = await rt.db.readDb();
	if (!db) return [];
	const recordRow = db.prepare('SELECT scope_type, scope_key FROM records WHERE id = ?').get(recordId);
	if (!recordRow) return [];
	if (!recordScopeAccess(db, ctx, { scope: { type: rowString(recordRow, 'scope_type') as never, key: rowString(recordRow, 'scope_key') } }, currentWorkspaceKey, 'read').allowed) return [];
	const rows = db.prepare(`SELECT s.* FROM sources s JOIN record_sources rs ON rs.source_id = s.id
		WHERE rs.record_id = ? ORDER BY rs.version, rs.position`).all(recordId) as Row[];
	const unique = new Map<string, MemoryV2Source>();
	for (const row of rows) {
		if (!sourceAccess(db, ctx, row, currentWorkspaceKey, 'read').allowed) continue;
		unique.set(rowString(row, 'id'), mapSource(row));
	}
	return [...unique.values()];
}

export async function listSourceBlocks(rt: MemoryV2Internal): Promise<MemoryV2SourceBlock[]> {
	const db = await rt.db.readDb();
	if (!db) return [];
	const rows = db.prepare('SELECT key, kind, reason, created_at FROM source_blocks ORDER BY created_at, key').all() as Row[];
	return rows.map(row => ({
		key: rowString(row, 'key'), kind: rowString(row, 'kind'), reason: rowString(row, 'reason'), createdAt: rowNumber(row, 'created_at'),
	}));
}

/** 撤销恢复前重新核实目标版本的真实来源、事件授权、工作区与当前权限；不通过即拒绝撤销。 */
export async function revalidateSourceForRestore(rt: MemoryV2Internal, ctx: MemoryV2Context | undefined, sourceRow: Row, restoreScope: { type: string; key: string }, undoForget = false): Promise<void> {
	const db = await rt.db.readDb();
	if (!db) throw new MemoryV2Error('unavailable', '记忆主存不可用，无法核验撤销来源。');
	const id = rowString(sourceRow, 'id');
	const kind = rowString(sourceRow, 'kind');
	if(kind==='document') {
		if(isSourceRowBlocked(db,sourceRow,undoForget)||rowString(sourceRow,'status')!=='active'||!liveDocument(rt,db,id)||restoreScope.key!==sourceRow.workspace_key)
			throw new MemoryV2Error('source-invalid','文档来源不可恢复。');
		return;
	}
	if (kind === 'manual') {
		if (isSourceRowBlocked(db, sourceRow, undoForget) || rowString(sourceRow, 'status') !== 'active') {
			throw new MemoryV2Error('source-invalid', '手工来源已被屏蔽或失效，不能撤销恢复。');
		}
		const owners = manualSourceOwners(db, id);
		if (!owners.length) throw new MemoryV2Error('source-invalid', '手工来源缺少所属记录，不能随撤销恢复。');
		for (const owner of owners) {
			if (rowString(owner, 'scope_type') !== restoreScope.type || rowString(owner, 'scope_key') !== restoreScope.key) {
				throw new MemoryV2Error('source-invalid', '手工来源与恢复目标的作用范围不一致。');
			}
		}
		return;
	}
	if (isSourceRowBlocked(db, sourceRow, undoForget) || rowString(sourceRow, 'status') !== 'active') throw new MemoryV2Error('source-invalid', '来源已失效或被屏蔽，不能撤销恢复。');
	if (!rt.conversations) throw new MemoryV2Error('unavailable', '没有可读取的已提交会话存储，无法重新核验来源。');
	const raw = await verifyCommittedSource(rt.conversations, sourceRecordForVerify(sourceRow), rt.authorizeSource);
	const outcome = await finalizeCommittedOutcome(rt, sourceRow, raw);
	if (outcome.status !== 'active') {
		throw new MemoryV2Error('source-invalid', '来源当前权限已收窄、被排除或版本已变化，不能撤销恢复。', { reason: outcome.reason ?? outcome.status });
	}
	const verification = outcome.verification ?? (rowString(sourceRow, 'verification') || undefined);
	if (kind === 'receipt' && verification !== 'verified') {
		throw new MemoryV2Error('source-invalid', '工具回执未完整成功，不能随撤销恢复。', { reason: verification ?? 'receipt-missing' });
	}
	if (verification !== undefined && verification !== 'verified') {
		throw new MemoryV2Error('source-invalid', '来源当前核验不完整，不能随撤销恢复。', { reason: verification });
	}
	const sourceWorkspace = rowString(sourceRow, 'workspace_key') || null;
	if (restoreScope.type === 'workspace' && sourceWorkspace !== null && sourceWorkspace !== restoreScope.key) {
		throw new MemoryV2Error('source-invalid', '来源与恢复目标的作用范围不一致。');
	}
	if (restoreScope.type === 'personal' && sourceWorkspace !== null) {
		throw new MemoryV2Error('source-invalid', '个人共享记录不能携带原工作区来源。');
	}
	if (restoreScope.type === 'conversation' || restoreScope.type === 'task') {
		const binding = db.prepare('SELECT workspace_key FROM scope_bindings WHERE scope_type = ? AND scope_key = ?').get(restoreScope.type, restoreScope.key);
		const boundWorkspace = binding ? rowString(binding, 'workspace_key') || null : null;
		if (sourceWorkspace !== null && boundWorkspace !== null && boundWorkspace !== sourceWorkspace) {
			throw new MemoryV2Error('source-invalid', '来源与恢复目标的工作区绑定不一致。');
		}
	}
}

export async function handleConversationDeleted(rt: MemoryV2Internal, conversationId: string): Promise<{ invalidated: number }> {
	const db = await rt.db.writeDb();
	return inTransaction(db, () => {
		actorOf(rt, undefined);
		const now = rt.now();
		const rows = db.prepare("SELECT id FROM sources WHERE conversation_id = ? AND kind != 'manual' AND status = 'active'")
			.all(conversationId) as Row[];
		const ids = rows.map(row => rowString(row, 'id'));
		if (!ids.length) return { invalidated: 0 };
		const placeholders = ids.map(() => '?').join(',');
		db.prepare(`UPDATE sources SET status = 'deleted', block_reason = 'conversation-deleted', verified_at = ? WHERE id IN (${placeholders})`)
			.run(now, ...ids);
		const recordIds = affectedRecordIdsBySources(db, ids);
		for (const recordId of recordIds) markRecordVerification(db, recordId, 'invalid', 'conversation-deleted', now, true);
		return { invalidated: recordIds.length };
	});
}

export { isMissingConversation };

export interface LiveSourceCheckCache {
	snapshots: Map<string, Promise<import('../../types').ConversationSnapshot>>;
	sources: Map<string, Promise<boolean>>;
}

export function createLiveSourceCheckCache(): LiveSourceCheckCache {
	return { snapshots: new Map(), sources: new Map() };
}

async function liveSourceReady(rt: MemoryV2Internal, row: Row, cache: LiveSourceCheckCache): Promise<boolean> {
	const id = rowString(row, 'id');
	if (!id) return false;
	if (rowString(row, 'kind') === 'manual') return false;
	const cached = cache.sources.get(id);
	if (cached) return cached;
	const pending = (async () => {
		// 非手工来源必须同时有已提交会话读取与当前授权回调，缺任一能力都无法核验当前授权。
		if (!rt.conversations || !rt.authorizeSource) return false;
		const store = {
			load: (conversationId: string) => {
				let snapshot = cache.snapshots.get(conversationId);
				if (!snapshot) {
					snapshot = rt.conversations!.load(conversationId);
					cache.snapshots.set(conversationId, snapshot);
				}
				return snapshot;
			},
		};
		const raw = await verifyCommittedSource(store, sourceRecordForVerify(row), rt.authorizeSource);
		const outcome = await finalizeCommittedOutcome(rt, row, raw);
		if (outcome.status !== 'active') return false;
		const verification = outcome.verification ?? (rowString(row, 'verification') || undefined);
		if (verification !== undefined && verification !== 'verified') return false;
		if (rowString(row, 'kind') === 'receipt' && verification !== 'verified') return false;
		return true;
	})().catch(() => false);
	cache.sources.set(id, pending);
	return pending;
}

/** 直接来源实时核验：数据库状态通过后，再对非手工来源核对已提交版本与当前授权回调。 */
export async function directSourcesLiveReady(
	rt: MemoryV2Internal,
	db: SqliteDatabase,
	recordId: string,
	version: number,
	evidenceKind: string,
	cache: LiveSourceCheckCache,
): Promise<boolean> {
	const sources = checkedDirectSources(db, recordId, version, evidenceKind);
	if (!sources) return false;
	let waited = false;
	for (const source of sources) {
		// 一旦等待过会话或授权回调，后续来源必须重新读当前行。
		const row = waited ? getSourceRow(db, rowString(source, 'id')) : source;
		if (!row) return false;
		if (rowString(row, 'kind') === 'manual') continue;
		if(row.kind==='document') {
			if(!liveDocument(rt,db,rowString(row,'id'))) return false;
			continue;
		}
		if (!await liveSourceReady(rt, row, cache)) return false;
		waited = true;
	}
	return true;
}

/** 沿当前版本依赖链逐级复核生命周期、有效期与来源授权，不依赖异步失效通知即时完成。 */
export async function recordAndDependenciesLiveReady(
	rt: MemoryV2Internal,
	db: SqliteDatabase,
	record: MemoryV2Record,
	now: number,
	cache: LiveSourceCheckCache,
	allowRecord?: (record: MemoryV2Record) => boolean,
	path: ReadonlySet<string> = new Set(),
): Promise<boolean> {
	if (path.has(record.id) || !canTransferRecord(record)) return false;
	const next = new Set(path);
	next.add(record.id);
	if (!isEffectiveRecord(record, now)) return false;
	if (allowRecord && !allowRecord(record)) return false;
	if (!await directSourcesLiveReady(rt, db, record.id, record.version, record.evidenceKind, cache)) return false;
	const deps = versionDependencies(db).all(record.id, record.version);
	for (const dep of deps) {
		const toId = rowString(dep, 'to_id');
		const toVersion = rowNumber(dep, 'to_version');
		const dependency = loadRecord(db, toId);
		if (!dependency || dependency.version !== toVersion || !isEffectiveRecord(dependency, now)) return false;
		if (!await recordAndDependenciesLiveReady(rt, db, dependency, now, cache, allowRecord, next)) return false;
	}
	return true;
}

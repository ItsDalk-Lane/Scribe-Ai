import type { SqliteDatabase } from '../knowledge/sqlite';
import { fixedRead, getRecordRow, getVersionRow, loadRecord, rowNumber, rowString, versionDependencies } from './rows';
import { sourceContentHash } from './invalidation';
import { isEffectiveRecord, isWithinValidity } from './rules';
import {
	MemoryV2Error, type MemoryV2EvidenceKind, type MemoryV2Kind, type MemoryV2Scope, type MemoryV2Status,
	type MemoryV2Validity, type MemoryV2Verification,
} from './types';

type Row = Record<string, unknown>;

export interface DirectSourceEvaluation {
	status: 'ok' | 'pending' | 'invalid';
	reason: string;
	usable: number;
	verifiedReceiptUsable: boolean;
	hasBlocked: boolean;
}

/** 判断来源行本身或对应 block_key 是否已被屏蔽。 */
export function isSourceRowBlocked(db: SqliteDatabase, row: Row, undoForget = false): boolean {
	if (rowString(row, 'status') === 'blocked') return true;
	const blockKey = rowString(row, 'block_key');
	if (!blockKey) return false;
	const block = db.prepare('SELECT kind FROM source_blocks WHERE key = ?').get(blockKey);
	return Boolean(block) && !(undoForget && rowString(block, 'kind') === 'forgotten-source');
}

// 左连接保留已经缺失的来源，不能因关联失败让一条损坏的引用从核验中消失。
const versionSources = fixedRead(`SELECT s.*, b.kind AS block_kind FROM record_sources rs
	LEFT JOIN sources s ON s.id = rs.source_id
	LEFT JOIN source_blocks b ON b.key = s.block_key AND s.block_key <> ''
	WHERE rs.record_id = ? AND rs.version = ? ORDER BY rs.position`);

export function evaluateDirectSources(
	db: SqliteDatabase,
	recordId: string,
	version: number,
	evidenceKind: string,
): DirectSourceEvaluation {
	return evaluateSourceRows(db, recordId, version, evidenceKind, versionSources(db).all(recordId, version));
}

/** 单次同步读取内同时核验资格与引用完整性，后续实时核验仍使用原始顺序的全部来源。 */
export function checkedDirectSources(db: SqliteDatabase, recordId: string, version: number, evidenceKind: string): Row[] | undefined {
	const rows = versionSources(db).all(recordId, version);
	if (rows.some(row => !row.id)) return undefined;
	return evaluateSourceRows(db, recordId, version, evidenceKind, rows).status === 'ok' ? rows : undefined;
}

/** 同源/同任务来源已屏蔽、排除或删除时，同一独立键下的其余来源不充当剩余独立依据。 */
function evaluateSourceRows(db: SqliteDatabase, recordId: string, version: number, evidenceKind: string, sourceRows: Row[]): DirectSourceEvaluation {
	// 对原文的整段读取继续受屏蔽。核实一条已存在的独立事实时，用来源身份及该事实的内容指纹区分。
	const blockedForFact = (source: Row): boolean => {
		if (rowString(source, 'status') === 'blocked') return true;
		if (source.block_kind == null) return false;
		if (source.block_kind !== 'forgotten-source') return true;
		const owner = getRecordRow(db,recordId), current = getVersionRow(db, recordId, version);
		if (!owner || !current) return true;
		const hash = sourceContentHash(rowString(source,'identity_key'),rowString(current,'summary'),
			{ type: rowString(owner,'scope_type'), key: rowString(owner,'scope_key') });
		return Boolean(db.prepare("SELECT hash FROM forgotten_fingerprints WHERE kind='source-content' AND hash=?").get(hash));
	};
	const invalidatedIndependence = new Set<string>();
	const eligible: Row[] = [];
	let hasBlocked = false;
	let hard = false;
	let pending = false;
	for (const row of sourceRows) {
		if (!row.id) { hard = true; continue; }
		const blocked = blockedForFact(row);
		const status = rowString(row, 'status');
		const independenceKey = rowString(row, 'independence_key');
		if (blocked) {
			hasBlocked = true;
			hard = true;
			if (independenceKey) invalidatedIndependence.add(independenceKey);
			continue;
		}
		if (status === 'deleted' || status === 'excluded') {
			hard = true;
			if (independenceKey) invalidatedIndependence.add(independenceKey);
			continue;
		}
		if (status !== 'active') {
			pending = true;
			continue;
		}
		const kind = rowString(row, 'kind');
		const verification = rowString(row, 'verification') || undefined;
		if (kind !== 'manual' && verification !== undefined && verification !== 'verified') {
			hard = true;
			continue;
		}
		if (kind === 'receipt' && verification !== 'verified') {
			hard = true;
			continue;
		}
		eligible.push(row);
	}
	let usable = 0;
	let verifiedReceiptUsable = false;
	for (const row of eligible) {
		const independenceKey = rowString(row, 'independence_key');
		if (independenceKey && invalidatedIndependence.has(independenceKey)) continue;
		if (rowString(row, 'kind') === 'receipt') verifiedReceiptUsable = true;
		usable += 1;
	}
	if (evidenceKind === 'verified' && !verifiedReceiptUsable) {
		return { status: 'invalid', reason: 'missing-verified-receipt', usable, verifiedReceiptUsable, hasBlocked };
	}
	if (usable > 0) {
		return { status: 'ok', reason: '', usable, verifiedReceiptUsable, hasBlocked };
	}
	if (hasBlocked) {
		return { status: 'invalid', reason: 'source-blocked', usable, verifiedReceiptUsable, hasBlocked };
	}
	if (hard) {
		return { status: 'invalid', reason: 'source-invalidated', usable, verifiedReceiptUsable, hasBlocked };
	}
	if (pending) {
		return { status: 'pending', reason: 'source-pending', usable, verifiedReceiptUsable, hasBlocked };
	}
	return { status: 'invalid', reason: 'sources-not-verified', usable, verifiedReceiptUsable, hasBlocked };
}

export function directSourcesReady(
	db: SqliteDatabase,
	recordId: string,
	version: number,
	evidenceKind: string,
): boolean {
	return evaluateDirectSources(db, recordId, version, evidenceKind).status === 'ok';
}

/**
 * 统一核验依赖链路：每一级前提都必须存在、处于当前版本、状态与核验有效、直接来源有效且未过期。
 * 只采用绑定在当前版本上的依赖关系，按当前路径检测真实循环；同一条有效前提被多条路径共享不算循环。
 */
export function dependenciesReady(db: SqliteDatabase, recordId: string, now: number, path: ReadonlySet<string> = new Set<string>()): boolean {
	if (path.has(recordId)) return false;
	const nextPath = new Set(path);
	nextPath.add(recordId);
	const recordRow = getRecordRow(db, recordId);
	if (!recordRow) return false;
	const currentVersion = rowNumber(recordRow, 'current_version');
	const deps = versionDependencies(db).all(recordId, currentVersion);
	for (const dep of deps) {
		const toId = rowString(dep, 'to_id');
		const toVersion = rowNumber(dep, 'to_version');
		const row = getRecordRow(db, toId);
		if (!row) return false;
		if (rowString(row, 'status') !== 'active' || (rowString(row, 'verification') || 'ok') !== 'ok') return false;
		if (rowNumber(row, 'current_version') !== toVersion) return false;
		if (!getVersionRow(db, toId, toVersion)) return false;
		const record = loadRecord(db, toId);
		if (!record || !isEffectiveRecord(record, now)) return false;
		if (!directSourcesReady(db, toId, toVersion, record.evidenceKind)) return false;
		if (!dependenciesReady(db, toId, now, nextPath)) return false;
	}
	return true;
}

/** 判断一条记录是否已经沿当前版本的依赖边直接或间接依赖目标记录（用于新增依赖时拒绝真实循环）。 */
export function dependencyReaches(db: SqliteDatabase, startId: string, targetId: string): boolean {
	const stack = [startId];
	const seen = new Set<string>();
	while (stack.length) {
		const current = stack.pop()!;
		if (current === targetId) return true;
		if (seen.has(current)) continue;
		seen.add(current);
		const deps = db.prepare(`SELECT r.to_id FROM relations r JOIN records rec ON rec.id = r.from_id
			WHERE r.kind = 'depends' AND r.from_id = ? AND rec.current_version = r.from_version`).all(current) as Row[];
		for (const dep of deps) stack.push(rowString(dep, 'to_id'));
	}
	return false;
}

/** 记录推进到新版本时，把依赖边一并前移到新版本，保留停用、恢复等生命周期中的必要约束。 */
export function advanceDependencyVersions(db: SqliteDatabase, recordId: string, fromVersion: number, toVersion: number): void {
	db.prepare("UPDATE relations SET from_version = ? WHERE kind = 'depends' AND from_id = ? AND from_version = ?")
		.run(toVersion, recordId, fromVersion);
}

export interface PinEligibilityTarget {
	id?: string;
	kind: MemoryV2Kind;
	evidenceKind: MemoryV2EvidenceKind;
	scope: MemoryV2Scope;
	status: MemoryV2Status;
	verification?: MemoryV2Verification;
	validity?: MemoryV2Validity;
}

/** 设为常驻（预览、直接设置与编辑提交共用）的前提：条目自身有效、直接来源核验通过且完整依赖链路就绪。 */
export function assertPinPrerequisites(
	db: SqliteDatabase,
	target: Pick<PinEligibilityTarget, 'id' | 'status' | 'verification' | 'evidenceKind' | 'validity'>,
	now: number,
	options: { nextValidity?: MemoryV2Validity } = {},
): void {
	const recordRow = target.id ? getRecordRow(db, target.id) : undefined;
	if (target.id && !recordRow) throw new MemoryV2Error('not-found', '找不到该记忆条目。');
	const status = recordRow ? rowString(recordRow, 'status') as MemoryV2Status : target.status;
	if (status !== 'active') throw new MemoryV2Error('invalid', '只有有效条目可以设为常驻。', { reason: 'status-inactive' });
	const verification = recordRow
		? (rowString(recordRow, 'verification') || 'ok') as MemoryV2Verification
		: (target.verification ?? 'ok');
	const invalidationReason = recordRow ? rowString(recordRow, 'invalidation_reason') : '';
	if (target.id && recordRow) {
		const currentVersion = rowNumber(recordRow, 'current_version');
		const versionRow = getVersionRow(db, target.id, currentVersion);
		if (!versionRow) throw new MemoryV2Error('invalid', '找不到当前记忆版本，不能设为常驻。', { reason: 'version-missing' });
		const dbEvidenceKind = rowString(versionRow, 'evidence_kind') as MemoryV2EvidenceKind;
		const direct = evaluateDirectSources(db, target.id, currentVersion, dbEvidenceKind);
		if (direct.status === 'invalid') {
			throw new MemoryV2Error('invalid', '直接来源已失效、被屏蔽或未通过核验，不能设为常驻。', { reason: direct.reason });
		}
		if (direct.status === 'pending') {
			throw new MemoryV2Error('invalid', '直接来源待核验或已变化，不能设为常驻。', { reason: direct.reason });
		}
		if (!dependenciesReady(db, target.id, now)) {
			throw new MemoryV2Error('invalid', '依赖前提当前未生效或已过期，不能设为常驻。', { reason: 'dependency-invalidated' });
		}
		const loaded = loadRecord(db, target.id);
		if (loaded && !isWithinValidity(loaded.validity, now) && !(options.nextValidity && isWithinValidity(options.nextValidity, now))) {
			throw new MemoryV2Error('invalid', '条目当前不在有效期内，不能设为常驻。', { reason: 'record-expired' });
		}
	}
	if (verification !== 'ok') {
		if (invalidationReason === 'dependency-invalidated') {
			throw new MemoryV2Error('invalid', '依赖前提当前未生效或已过期，不能设为常驻。', { reason: 'dependency-invalidated' });
		}
		if (verification === 'invalid') {
			throw new MemoryV2Error('invalid', '当前条目来源核验已失效，不能设为常驻。', { reason: invalidationReason || 'verification-invalid' });
		}
		throw new MemoryV2Error('invalid', '当前条目处于待核验状态，不能设为常驻。', { reason: invalidationReason || 'verification-pending' });
	}
}

/** 设为常驻（直接设置与编辑新增共用）的完整资格判定。 */
export function assertPinEligible(
	db: SqliteDatabase,
	target: PinEligibilityTarget,
	now: number,
	options: { nextValidity?: MemoryV2Validity } = {},
): void {
	if (target.kind === 'task' || target.kind === 'topic' || target.evidenceKind === 'derived') {
		throw new MemoryV2Error('invalid', '任务进度与派生主题不能设为常驻。');
	}
	if (target.kind === 'experience' && target.evidenceKind !== 'verified') {
		throw new MemoryV2Error('invalid', '只有已验证经验可以设为常驻；未经验证的方法请作为认知手工保存。', { reason: 'unverified-experience-pin' });
	}
	if (target.scope.type === 'task') throw new MemoryV2Error('invalid', '本任务范围不能永久常驻。');
	assertPinPrerequisites(db, target, now, options);
}

/** 跨范围扩大共享前核对原条目有效性、直接来源与完整依赖，防止受限内容借扩大范围解除屏蔽。 */
export function assertScopePromotionEligible(
	db: SqliteDatabase,
	target: Pick<PinEligibilityTarget, 'id' | 'status' | 'verification' | 'evidenceKind' | 'validity'>,
	now: number,
): void {
	try {
		assertPinPrerequisites(db, target, now);
	} catch (error) {
		if (error instanceof MemoryV2Error) {
			throw new MemoryV2Error('invalid', '失效、待核验或来源受限的条目不能扩大作用范围。', error.details);
		}
		throw error;
	}
}

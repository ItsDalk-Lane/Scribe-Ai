import { randomUUID } from 'node:crypto';
import {
	jsonStringify,
	mapBuildJob,
	mapFailure,
	mapUsage,
	asNumber,
	asString,
	nonNegativeInteger,
	optionalPositiveInteger,
	requireNonEmptyString,
	BUILD_STATUSES,
} from './records';
import type { SqliteDatabase, SqliteParameter } from './sqlite';
import {
	knowledgeError,
	type BuildJobInput,
	type BuildJobPatch,
	type BuildJobRecord,
	type FailureInput,
	type FailureRecord,
	type UsageInput,
	type UsageRecord,
} from './types';

/** 构建进度、失败记录与用量账本的持久化函数。 */
export function createBuildJob(db: SqliteDatabase, input: BuildJobInput = {}): BuildJobRecord {
	const id = input.id === undefined ? randomUUID() : requireNonEmptyString(input.id, '构建任务编号');
	const status = input.status ?? 'running';
	if (!BUILD_STATUSES.includes(status)) throw knowledgeError('invalid-argument', '构建任务状态无效。');
	const total = input.total === undefined ? 0 : nonNegativeInteger(input.total, '构建任务总数');
	const scope = input.scope === undefined ? { kind: 'vault' } : input.scope;
	const now = Date.now();
	db.prepare(
		`INSERT INTO build_jobs(id, scope, status, total, processed, skipped, failed, error, started_at, updated_at, finished_at)
		VALUES (?, ?, ?, ?, 0, 0, 0, NULL, ?, ?, NULL)`,
	).run(id, jsonStringify(scope, '构建范围'), status, total, now, now);
	return getBuildJob(db, id)!;
}

export function updateBuildJob(db: SqliteDatabase, id: string, patch: BuildJobPatch): BuildJobRecord {
	const jobId = requireNonEmptyString(id, '构建任务编号');
	if (!patch || typeof patch !== 'object') throw knowledgeError('invalid-argument', '构建任务更新内容无效。');
	const assignments: string[] = [];
	const params: SqliteParameter[] = [];
	if (patch.scope !== undefined) { assignments.push('scope = ?'); params.push(jsonStringify(patch.scope, '构建范围')); }
	if (patch.status !== undefined) {
		if (!BUILD_STATUSES.includes(patch.status)) throw knowledgeError('invalid-argument', '构建任务状态无效。');
		assignments.push('status = ?');
		params.push(patch.status);
	}
	if (patch.total !== undefined) { assignments.push('total = ?'); params.push(nonNegativeInteger(patch.total, '构建任务总数')); }
	if (patch.processed !== undefined) { assignments.push('processed = ?'); params.push(nonNegativeInteger(patch.processed, '已处理数')); }
	if (patch.skipped !== undefined) { assignments.push('skipped = ?'); params.push(nonNegativeInteger(patch.skipped, '跳过数')); }
	if (patch.failed !== undefined) { assignments.push('failed = ?'); params.push(nonNegativeInteger(patch.failed, '失败数')); }
	if (patch.error !== undefined) { assignments.push('error = ?'); params.push(patch.error === null ? null : asString(patch.error)); }
	if (patch.finishedAt !== undefined) {
		assignments.push('finished_at = ?');
		params.push(patch.finishedAt === null ? null : nonNegativeInteger(patch.finishedAt, '完成时间'));
	}
	if (!db.prepare('SELECT 1 AS ok FROM build_jobs WHERE id = ?').get(jobId)) {
		throw knowledgeError('invalid-argument', '构建任务不存在：' + jobId);
	}
	assignments.push('updated_at = ?');
	params.push(Date.now());
	db.prepare(`UPDATE build_jobs SET ${assignments.join(', ')} WHERE id = ?`).run(...params, jobId);
	return getBuildJob(db, jobId)!;
}

export function finishBuildJob(db: SqliteDatabase, id: string, patch: Omit<BuildJobPatch, 'finishedAt'> = {}): BuildJobRecord {
	return updateBuildJob(db, id, { ...patch, finishedAt: Date.now() });
}

export function getBuildJob(db: SqliteDatabase, id: string): BuildJobRecord | undefined {
	const jobId = requireNonEmptyString(id, '构建任务编号');
	const row = db.prepare(
		`SELECT b.*, COALESCE(SUM(u.calls), 0) AS usage_calls,
			COALESCE(SUM(u.input_tokens), 0) AS usage_input_tokens,
			COALESCE(SUM(u.output_tokens), 0) AS usage_output_tokens
		FROM build_jobs b LEFT JOIN usage_records u ON u.job_id = b.id
		WHERE b.id = ? GROUP BY b.id`,
	).get(jobId);
	return row ? mapBuildJob(row) : undefined;
}

export function listBuildJobs(db: SqliteDatabase, limit = 20): BuildJobRecord[] {
	const take = optionalPositiveInteger(limit, '构建任务列表数量', 20, 500);
	const rows = db.prepare(
		`SELECT b.*, COALESCE(SUM(u.calls), 0) AS usage_calls,
			COALESCE(SUM(u.input_tokens), 0) AS usage_input_tokens,
			COALESCE(SUM(u.output_tokens), 0) AS usage_output_tokens
		FROM build_jobs b LEFT JOIN usage_records u ON u.job_id = b.id
		GROUP BY b.id ORDER BY b.started_at DESC, b.id DESC LIMIT ?`,
	).all(take);
	return rows.map((row) => mapBuildJob(row));
}

export function recordFailureRecord(db: SqliteDatabase, input: FailureInput): FailureRecord {
	if (!input || typeof input !== 'object' || !input.diagnostic) throw knowledgeError('invalid-argument', '失败记录必须包含结构化诊断。');
	const { diagnostic } = input;
	const code = requireNonEmptyString(diagnostic.code, '诊断原因码');
	const message = requireNonEmptyString(diagnostic.message, '诊断说明');
	const path = input.path ?? diagnostic.path ?? null;
	const stage = input.stage ? requireNonEmptyString(input.stage, '失败阶段') : 'index';
	const now = Date.now();
	const result = db.prepare(
		'INSERT INTO build_failures(job_id, path, stage, code, message, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
	).run(input.jobId ?? null, path, stage, code, message, jsonStringify(diagnostic.details ?? {}, '诊断详情'), now);
	return {
		id: asNumber(result.lastInsertRowid),
		jobId: input.jobId ?? null,
		path,
		stage,
		code: code as FailureRecord['code'],
		message,
		details: diagnostic.details ?? {},
		createdAt: now,
	};
}

export function listFailureRecords(db: SqliteDatabase, filter: { jobId?: string; path?: string; limit?: number } = {}): FailureRecord[] {
	const take = optionalPositiveInteger(filter.limit, '失败记录数量', 100, 1000);
	let sql = 'SELECT * FROM build_failures';
	const where: string[] = [];
	const params: SqliteParameter[] = [];
	if (filter.jobId !== undefined) { where.push('job_id = ?'); params.push(filter.jobId); }
	if (filter.path !== undefined) { where.push('path = ?'); params.push(filter.path); }
	if (where.length) sql += ' WHERE ' + where.join(' AND ');
	sql += ' ORDER BY id ASC LIMIT ?';
	params.push(take);
	return db.prepare(sql).all(...params).map(mapFailure);
}

export function clearFailureRecords(db: SqliteDatabase, jobId?: string): number {
	if (jobId === undefined) return Number(db.prepare('DELETE FROM build_failures').run().changes);
	return Number(db.prepare('DELETE FROM build_failures WHERE job_id = ?').run(jobId).changes);
}

export function recordUsageRecord(db: SqliteDatabase, input: UsageInput, dispatchedId?: number): UsageRecord {
	if (!input || typeof input !== 'object') throw knowledgeError('invalid-argument', '用量记录格式无效。');
	const stage = requireNonEmptyString(input.stage, '用量阶段');
	const calls = input.calls === undefined ? 0 : nonNegativeInteger(input.calls, '调用次数');
	const inputTokens = input.inputTokens === undefined ? 0 : nonNegativeInteger(input.inputTokens, '输入 Token');
	const outputTokens = input.outputTokens === undefined ? 0 : nonNegativeInteger(input.outputTokens, '输出 Token');
	const metadata = input.metadata ?? {};
	if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) throw knowledgeError('invalid-argument', '用量元数据必须是对象。');
	const now = input.createdAt === undefined ? Date.now() : nonNegativeInteger(input.createdAt, '用量时间');
	const result = db.prepare(
		`INSERT INTO usage_records(id, job_id, doc_id, stage, model, calls, input_tokens, output_tokens, metadata, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET calls = excluded.calls, input_tokens = excluded.input_tokens,
			output_tokens = excluded.output_tokens, metadata = excluded.metadata`,
	).run(dispatchedId ?? null, input.jobId ?? null, input.docId ?? null, stage, input.model ?? null, calls,
		inputTokens, outputTokens, jsonStringify(metadata, '用量元数据'), now);
	return {
		id: dispatchedId ?? asNumber(result.lastInsertRowid),
		jobId: input.jobId ?? null,
		docId: input.docId ?? null,
		stage,
		model: input.model ?? null,
		calls,
		inputTokens,
		outputTokens,
		metadata,
		createdAt: now,
	};
}

export function listUsageRecords(db: SqliteDatabase, filter: { jobId?: string; docId?: string; limit?: number } = {}): UsageRecord[] {
	const take = optionalPositiveInteger(filter.limit, '用量记录数量', 100, 1000);
	let sql = 'SELECT * FROM usage_records';
	const where: string[] = [];
	const params: SqliteParameter[] = [];
	if (filter.jobId !== undefined) { where.push('job_id = ?'); params.push(filter.jobId); }
	if (filter.docId !== undefined) { where.push('doc_id = ?'); params.push(filter.docId); }
	if (where.length) sql += ' WHERE ' + where.join(' AND ');
	sql += ' ORDER BY id ASC LIMIT ?';
	params.push(take);
	return db.prepare(sql).all(...params).map(mapUsage);
}

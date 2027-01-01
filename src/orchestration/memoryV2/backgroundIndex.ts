import { documentVectorAllowed } from './wikiDocuments';
import { renameSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { inTransaction } from './db';
import { dependenciesReady, directSourcesReady } from './dependencies';
import { createLiveSourceCheckCache, directSourcesLiveReady } from './sourcesOps';
import { basename, dirname, join } from 'node:path';
import { readFile, readdir, unlink, writeFile } from 'node:fs/promises';
import type { MemoryV2Context, MemoryV2ScopeType } from './types';
import type { MemoryV2Internal } from './internal';
import { libraryIdOf, readLibrarySettings } from './internal';
import { memoryV2VectorCachePath, memoryV2VectorContentHash, memoryV2VectorKey, type MemoryV2VectorFile } from './quickVectors';
import type { MemoryV2QuickEmbedder } from './quickTypes';
import { rowNumber, rowString } from './rows';

/** 第五阶段后台本地索引维护：写入后按内容版本增量补向量，失效与撤回立即撤下，模型或维度变化整体重建。
 *  前台只读已有索引，不在主请求内补向量；嵌入失败只降级，不阻断文本检索与其他后台任务。 */

export interface IndexMaintenanceResult {
	embedded: number;
	removed: number;
	total: number;
	status: 'ok' | 'disabled' | 'no-embedder' | 'degraded';
	coverage?: { eligible: number; indexed: number };
}

interface VectorRow { key: string; vector: number[] }

async function readVectorFile(path: string): Promise<MemoryV2VectorFile | undefined> {
	try {
		const raw = await readFile(path, 'utf8');
		const parsed = JSON.parse(raw) as Partial<MemoryV2VectorFile>;
		if (parsed.version !== 1 || !Array.isArray(parsed.rows)) return undefined;
		if (!parsed.identity || !parsed.dimensions) return undefined;
		return { version: 1, identity: parsed.identity, dimensions: parsed.dimensions, publication:parsed.publication,
			rows: parsed.rows.filter(row => typeof row?.key === 'string' && Array.isArray(row.vector)) };
	} catch {
		return undefined;
	}
}

export async function maintainLocalIndex(
	rt: MemoryV2Internal, ctx: MemoryV2Context,
	options: { publication?:string; computing?:(size:number)=>void; scopeType: MemoryV2ScopeType; scopeKey?: string; rebuild?: boolean; signal: AbortSignal; claimValid: () => boolean; embedder?: MemoryV2QuickEmbedder; vectorCachePath?: string },
): Promise<IndexMaintenanceResult> {
	void ctx;
	const db = await rt.db.readDb();
	if (!db) return { embedded: 0, removed: 0, total: 0, status: 'degraded' };
	const check = () => {
		options.signal.throwIfAborted();
		if (!options.claimValid()) throw new Error('索引领取已失效。');
	};
	check();
	const settings = readLibrarySettings(db);
	const path = options.vectorCachePath ?? memoryV2VectorCachePath(rt.options.vaultRoot);
	// 用户关闭本地语义后不再使用现存向量，允许单独清理。
	if (!settings.localSemantic || !settings.masterEnabled) {
		inTransaction(db, () => {
			check();
			const current = readLibrarySettings(db);
			if (!current.localSemantic || !current.masterEnabled) rmSync(path,{ force:true });
		});
		return { embedded: 0, removed: 0, total: 0, status: 'disabled' };
	}
	// 本机向量计算暂不可用时，仍按原缓存的模型与维度核实已有项并移除失效项。
	const existing = await readVectorFile(path);
	const embedder = options.embedder;
	let canCompute = false;
	try { canCompute = Boolean(embedder && await embedder.available?.() !== false); } catch { /* 仅执行清理 */ }
	const identity = canCompute ? embedder?.identity() : existing?.identity;
	const dimensions = (canCompute ? embedder?.dimensions?.() : existing?.dimensions) ?? 0;
	if (!identity || dimensions <= 0) return { embedded: 0, removed: 0, total: 0, status: 'no-embedder' };
	const libraryId = await libraryIdOf(rt);
	const now = rt.now();
	// 跨范围联合维护：一次计算全部范围的有效向量，按范围独立合并，避免整体覆盖共享文件丢失其他工作区索引。
	const readRows = () => db.prepare(`SELECT r.id, r.current_version, r.scope_type, r.scope_key, r.status, r.verification,
		v.title, v.summary, v.conditions, v.subject, v.topic, v.evidence_kind, v.valid_from, v.valid_until
		FROM records r JOIN record_versions v ON v.record_id = r.id AND v.version = r.current_version ORDER BY r.id`).all();
	const rows = readRows();
	const ready = (row: Record<string,unknown>, at: number) => {
		const id = rowString(row,'id'), version = rowNumber(row,'current_version');
		const until = rowNumber(row,'valid_until');
		return rowString(row,'status') === 'active' && (rowString(row,'verification') || 'ok') === 'ok'
			&& rowNumber(row,'valid_from') <= at && (!until || until > at)
			&& rowString(row,'evidence_kind') !== 'derived'
			&& documentVectorAllowed(db,id,identity,dimensions)
			&& directSourcesReady(db,id,version,rowString(row,'evidence_kind')) && dependenciesReady(db,id,at);
	};
	const snapshot = (data: typeof rows, at: number) => JSON.stringify(data.filter(row => ready(row,at)));
	const expected = snapshot(rows, now);
	const checkVersion = () => {
		check();
		const current = readLibrarySettings(db);
		if (!current.masterEnabled || !current.localSemantic || (canCompute && (embedder?.identity() !== identity || embedder?.dimensions?.() !== dimensions))
			|| snapshot(readRows(),rt.now()) !== expected) throw new Error('索引内容或授权已变化。');
	};
	const cache = createLiveSourceCheckCache();
	const selected = [];
	const inScope = new Set<string>();

	const wanted = new Map<string, { key: string; text: string }>();
	for (const row of rows) {
		if (!ready(row, now)) continue;
		const evidenceKind = rowString(row, 'evidence_kind');
		if (!await directSourcesLiveReady(rt,db,rowString(row,'id'),rowNumber(row,'current_version'),evidenceKind,cache)) continue;
		selected.push(row);
		const rowScopeType = rowString(row, 'scope_type');
		const rowScopeKey = rowString(row, 'scope_key');
		const contentHash = memoryV2VectorContentHash({
			title: rowString(row, 'title'), summary: rowString(row, 'summary'), conditions: rowString(row, 'conditions'),
			subject: rowString(row, 'subject') || undefined, topic: rowString(row, 'topic') || undefined, evidenceKind,
		});
		const key = memoryV2VectorKey({
			libraryId, scopeType: rowScopeType, scopeKey: rowScopeKey, recordId: rowString(row, 'id'),
			version: rowNumber(row, 'current_version'), contentHash, identity, dimensions,
		});
		if (rowScopeType === options.scopeType && rowScopeKey === options.scopeKey) inScope.add(key);
		wanted.set(key, { key, text: [rowString(row, 'title'), rowString(row, 'summary'), rowString(row, 'conditions')].filter(Boolean).join('\n') });
	}
	const previous = existing?.identity === identity && existing.dimensions === dimensions ? existing.rows : [];
	const kept = new Map<string, VectorRow>();
	for (const row of previous) {
		if (wanted.has(row.key) && row.vector.length === dimensions && row.vector.every(Number.isFinite)) kept.set(row.key,row);
	}
	// 显式重建覆盖当前范围内的全部有效条目，其他范围只沿用仍有效的向量。
	const published=!!options.publication&&existing?.publication===options.publication;
	const missing = [...wanted.values()].filter(item => options.rebuild ?
		inScope.has(item.key)&&(!published||!kept.has(item.key)) : !kept.has(item.key));
	let embedded = 0;
	let status: IndexMaintenanceResult['status'] = canCompute ? 'ok' : 'no-embedder';
	if (missing.length && canCompute && embedder) {
		try {
			checkVersion();
			options.computing?.(missing.length);
			const vectors = await embedder.embed(missing.map(item => item.text), false, options.signal);
			checkVersion();
			for (let index = 0; index < missing.length; index++) {
				const vector = vectors[index];
				if (!vector || vector.length !== dimensions || !vector.every(Number.isFinite)) { status = 'degraded'; continue; }
				kept.set(missing[index]!.key, { key: missing[index]!.key, vector: Array.from(vector) });
				embedded++;
			}
		} catch {
			// 嵌入失败只降级：保留已有向量与文本检索，不阻断其他任务。
			status = 'degraded';
		}
	}
	const removed = previous.filter(row => !wanted.has(row.key)).length;
	if (!canCompute && removed === 0) return { embedded, removed, total: kept.size, status };
	const file: MemoryV2VectorFile = { version: 1, identity, dimensions, publication:options.publication, rows: [...kept.values()].sort((a, b) => a.key.localeCompare(b.key)) };
	const temporary = path + '.tmp-' + randomUUID();
	try {
		checkVersion();
		await writeFile(temporary, JSON.stringify(file), { encoding:'utf8', signal:options.signal, flag:'wx' });
		const fresh = createLiveSourceCheckCache();
		for (const row of selected) {
			if (!await directSourcesLiveReady(rt, db,rowString(row,'id'),rowNumber(row,'current_version'),rowString(row,'evidence_kind'),fresh)) {
				throw new Error('来源已变化。');
			}
		}
		// 最后的领取、取消、版本与授权检查和原子替换之间不留下异步等待窗口。
		inTransaction(db, () => { checkVersion(); renameSync(temporary,path); });
	} catch (error) {
		await unlink(temporary).catch(() => undefined);
		checkVersion();
		if (error instanceof Error && error.message === '来源已变化。') throw error;
		status = 'degraded';
	}
	const coverage = status === 'ok' && options.scopeKey
		? { eligible:inScope.size,indexed:[...inScope].filter(key => kept.has(key)).length } : undefined;
	return { embedded, removed, total: file.rows.length, status, ...(coverage ? {coverage} : {}) };
}
// 必须持有同一库对的执行权。清除只筛掉不再允许使用的向量，不生成新向量。
// 文件操作失败或中途退出时保留无正文重试标志，下一次恢复或排空时再处理。
export async function pruneDocumentVectors(rt:MemoryV2Internal,path:string|undefined,valid:()=>boolean) {
	const db=await rt.db.readDb();
	const token=db?.prepare("SELECT value FROM meta WHERE key='prune_document_vectors'").get()?.value;
	if(!db||typeof token!=='string'||!valid())return;
	const cache=path??memoryV2VectorCachePath(rt.options.vaultRoot);
	try {
		for(const name of await readdir(dirname(cache))) {
			const prefix=basename(cache)+'.tmp-';
			if(valid()&&name.startsWith(prefix)&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(name.slice(prefix.length))) {
				await unlink(join(dirname(cache),name));
			}
		}
		let raw:string|undefined;
		try {raw=await readFile(cache,'utf8');}
		catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
		if(raw!==undefined) {
			if(!await readVectorFile(cache)) {
				// 损坏的索引不能证明其中已无旧向量。它可以由原始记录安全重建。
				if(!valid())return;
				await unlink(cache);
			} else {
				const cleaned=await maintainLocalIndex(rt,{actor:rt.ownerContext},{scopeType:'personal',signal:new AbortController().signal,
					claimValid:valid,vectorCachePath:cache});
				if(cleaned.status==='degraded')return;
			}
		}
		if(valid())db.prepare("DELETE FROM meta WHERE key='prune_document_vectors' AND value=?").run(token);
	} catch { /* 保留本次清除的唯一标识。前台已按当前授权拒绝读取旧向量。 */ }
}

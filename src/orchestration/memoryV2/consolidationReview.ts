import type { SqliteDatabase } from '../knowledge/sqlite';
import { actorOf, assertContextWritable, recordScopeAccess, workspaceKeyOf, type MemoryV2Internal } from './internal';
import { inTransaction } from './db';
import { advanceDependencyVersions, dependenciesReady, dependencyReaches, directSourcesReady } from './dependencies';
import { invalidateDependents } from './invalidation';
import { getOperationByDedupe, insertOperation, loadDerived, loadRecord } from './rows';
import { currentVersionFields, insertVersionRow, copyVersionSources, dedupeKeyOf, operationIdFor } from './recordShared';
import { isEffectiveRecord } from './rules';
import { createLiveSourceCheckCache, recordAndDependenciesLiveReady } from './sourcesOps';
import { MemoryV2Error, type MemoryV2Context, type MemoryV2Record, type MemoryV2OperationTarget } from './types';

const kinds = ['merge', 'skill', 'link', 'pattern', 'method', 'pin', 'deprioritize', 'review'] as const;
type Kind = typeof kinds[number];
export interface ConsolidationSuggestion {
	id: string;
	kind: Kind;
	text: string;
	when: string;
	revision: string;
	records: MemoryV2Record[];
	keepers: string[];
}
export interface ConsolidationPage {
	items: ConsolidationSuggestion[];
	next?: string;
}
export type ConsolidationDecision = { id: string; revision: string } & (
	{ action: 'merge'; keepId: string } | { action: 'dismiss' }
);

function sameContent(records: MemoryV2Record[]) {
	return new Set(records.map(r => JSON.stringify([r.scope, r.kind, r.subject, r.topic, r.eventDate,
		r.validity, r.conditions, r.summary, r.body, r.evidenceKind]))).size === 1;
}

// 建议不能当作变更指令。只使用本地已有版本，按与生成建议相同的范围校验输入。
function projection(db: SqliteDatabase, ctx: MemoryV2Context, key: string | null, actor: string,
	id: string, now: number, write = false): ConsolidationSuggestion | undefined {
	const item = loadDerived(db,id);
	if (!item?.content || item.status !== 'valid' || !item.inputs.length || !item.id.startsWith('proposal-')) return;
	const kind = kinds.find(value => item.kind === 'consolidation-' + value);
	if (!kind) return;
	let value: { type?: unknown; ids?: unknown; text?: unknown; when?: unknown };
	try { value = JSON.parse(item.content) as typeof value; } catch { return; }
	if (!value || value.type !== kind || typeof value.text !== 'string' || typeof value.when !== 'string'
		|| !Array.isArray(value.ids) || value.ids.length !== item.inputs.length) return;
	const ids = new Set<unknown>(value.ids);
	if (ids.size !== item.inputs.length || item.inputs.some(input => !ids.has(input.recordId))) return;
	const records: MemoryV2Record[] = [];
	for (const input of item.inputs) {
		const r = loadRecord(db,input.recordId);
		if (!r || r.version !== input.version || r.scope.type !== item.scope.type || r.scope.key !== item.scope.key
			|| !recordScopeAccess(db,ctx,r,key,write ? 'write' : 'read').allowed || r.kind === 'topic' || r.kind === 'task'
			|| r.evidenceKind === 'derived' || !isEffectiveRecord(r,now)
			|| !directSourcesReady(db,r.id,r.version,r.evidenceKind) || !dependenciesReady(db,r.id,now)) return;
		records.push(r);
	}
	const revision = dedupeKeyOf(['suggestion',actor,item.id,item.updatedAt,item.content,item.inputs,item.scope,
		records.map(r => [r.id,r.pinned,r.manualLocked,r.sourceIds])]);
	if (getOperationByDedupe(db,reviewKey(actor,revision))) return;
	const keepers = kind === 'merge' && records.length >= 2 && sameContent(records)
		? records.filter(keeper => records.every(r => r.id === keeper.id
			|| (!r.manualLocked && !r.pinned && !dependencyReaches(db,keeper.id,r.id)))).map(r => r.id)
		: [];
	return { id,kind,text:value.text,when:value.when,revision,records,keepers };
}

function reviewKey(actor: string, revision: string) {
	return dedupeKeyOf(['consolidation-review',actor,revision]);
}

async function sourcesLive(rt: MemoryV2Internal, db: SqliteDatabase, item: ConsolidationSuggestion,
	ctx: MemoryV2Context, key: string | null, cache: ReturnType<typeof createLiveSourceCheckCache>) {
	for (const record of item.records) {
		if (!await recordAndDependenciesLiveReady(rt,db,record,rt.now(),cache,
			r => recordScopeAccess(db,ctx,r,key,'read').allowed)) return false;
	}
	return true;
}

export async function listConsolidationSuggestions(rt: MemoryV2Internal, ctx: MemoryV2Context, after = ''): Promise<ConsolidationPage> {
	const actor = actorOf(rt,ctx);
	const key = await workspaceKeyOf(rt,ctx);
	const db = await rt.db.readDb();
	const items: ConsolidationSuggestion[] = [];
	if (!db) return {items};
	const cache = createLiveSourceCheckCache();
	let cursor = after;
	for (;;) {
		const rows = db.prepare("SELECT id FROM derived_items WHERE status='valid' AND kind LIKE 'consolidation-%' AND id > ? ORDER BY id LIMIT 48")
			.all(cursor) as {id:string}[];
		for (const row of rows) {
			cursor = row.id;
			const item = projection(db,ctx,key,actor,cursor,rt.now());
			if (!item || !await sourcesLive(rt,db,item,ctx,key,cache)) continue;
			if (projection(db,ctx,key,actor,cursor,rt.now())?.revision !== item.revision) continue;
			if (items.length === 12) return {items,next:items[items.length-1]!.id};
			items.push(item);
		}
		if (rows.length < 48) return {items};
	}
}

export async function reviewConsolidation(rt: MemoryV2Internal, ctx: MemoryV2Context, input: ConsolidationDecision) {
	const actor = actorOf(rt,ctx);
	const key = await assertContextWritable(rt,ctx);
	const db = await rt.db.writeDb();
	const changed = () => new MemoryV2Error('conflict','整理依据已变化，请刷新后重新核对。');
	const before = projection(db,ctx,key,actor,input.id,rt.now(),true);
	if (!before || before.revision !== input.revision
		|| !await sourcesLive(rt,db,before,ctx,key,createLiveSourceCheckCache())) throw changed();
	return inTransaction(db,() => {
		const now = rt.now();
		const item = projection(db,ctx,key,actor,input.id,now,true);
		if (!item || item.revision !== input.revision) throw changed();
		if (input.action !== 'merge' && input.action !== 'dismiss') throw changed();
		const dedupeKey = reviewKey(actor,item.revision);
		const operationId = operationIdFor(undefined,dedupeKey);
		const targets: MemoryV2OperationTarget[] = [];
		const states: Record<string,unknown> = {};
		const changedRecords: MemoryV2Record[] = [];
		if (input.action === 'merge') {
			if (item.kind !== 'merge' || !item.keepers.includes(input.keepId)) throw changed();
			for (const record of item.records) {
				if (record.id === input.keepId) continue;
				const { id, version } = record;
				const next = version + 1;
				const fields = currentVersionFields(db,id,version);
				insertVersionRow(db,id,next,{ ...fields,status:'disabled' },now,operationId);
				copyVersionSources(db,id,version,next);
				db.prepare("UPDATE records SET status='disabled', current_version=?, updated_at=? WHERE id=?").run(next,now,id);
				invalidateDependents(db,id,'record-disabled',now);
				advanceDependencyVersions(db,id,version,next);
				targets.push({recordId:id,beforeVersion:version,afterVersion:next});
				states[id] = {verification:record.verification,scopeType:record.scope.type,scopeKey:record.scope.key,status:record.status,kind:record.kind};
				db.prepare('INSERT INTO change_log(at, action, actor, record_id, detail_json) VALUES (?, ?, ?, ?, ?)')
					.run(now,'merge',actor,id,JSON.stringify({version:next,keepId:input.keepId}));
				changedRecords.push(loadRecord(db,id)!);
			}
		}
		insertOperation(db,{ id:operationId,dedupeKey,action:input.action === 'merge' ? 'merge' : 'dismiss-suggestion',
			actor,targets,appliedAt:now,undoable:targets.length > 0,
			result:{proposalId:input.id,states,...(input.action === 'merge' ? {recordId:input.keepId} : {})} });
		return {operationId,changedRecords};
	});
}

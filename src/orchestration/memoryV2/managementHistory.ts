import { actorOf, recordScopeAccess, workspaceKeyOf, type MemoryV2Internal } from './internal';
import { loadRecord, mapRelation, parseOperation, rowNumber } from './rows';
import type { MemoryV2Context, MemoryV2Relation } from './types';

export interface VisibleOperation {
	id: string;
	at: number;
	action: string;
	targets: { id:string; version?:number }[];
	undone: boolean;
}
export interface ManagementPage<T> { rows:T[]; next?:number }

async function viewOf(rt: MemoryV2Internal, ctx: MemoryV2Context) {
	const actor = actorOf(rt,ctx);
	const key = await workspaceKeyOf(rt,ctx);
	const db = await rt.db.readDb();
	if (!db) return;
	const visible = (id:string) => {
		const record = loadRecord(db,id,{includeForgotten:true});
		return record && recordScopeAccess(db,ctx,record,key,'read').allowed ? record : undefined;
	};
	return {db,actor,visible};
}

export async function listRelations(rt: MemoryV2Internal, ctx: MemoryV2Context): Promise<MemoryV2Relation[]> {
	const view = await viewOf(rt,ctx);
	if (!view) return [];
	const {db,visible} = view;
	const rows = db.prepare("SELECT l.* FROM relations l JOIN records a ON l.from_id=a.id AND l.from_version=a.current_version JOIN records b ON l.to_id=b.id AND l.to_version=b.current_version WHERE a.status NOT IN ('forgotten','purged') AND b.status NOT IN ('forgotten','purged') ORDER BY l.created_at DESC,l.id").all();
	const versions = new Map<string,number|undefined>();
	function version(id:string) {
		if (!versions.has(id)) versions.set(id,visible(id)?.version);
		return versions.get(id);
	}
	return rows.map(mapRelation).filter(r => version(r.fromId)===r.fromVersion && version(r.toId)===r.toVersion);
}

function cursor(before?:number) {
	return before && Number.isSafeInteger(before) && before>0 ? before : Number.MAX_SAFE_INTEGER;
}

// 使用单调行号分页。仅返回可见记录的编号、时间和版本，不把操作参数、路径或被清除的内容传给界面。
export async function listChanges(rt: MemoryV2Internal, ctx: MemoryV2Context, before?:number): Promise<ManagementPage<VisibleOperation>> {
	const view = await viewOf(rt,ctx);
	const rows:VisibleOperation[] = [];
	if (!view) return {rows};
	const {db,actor,visible} = view;
	let end = cursor(before);
	for (;;) {
		const page = db.prepare('SELECT rowid AS seq,* FROM operations WHERE actor=? AND rowid<? ORDER BY rowid DESC LIMIT 64').all(actor,end);
		for (const row of page) {
			end = rowNumber(row,'seq');
			const op = parseOperation(row);
			const result = op.result as {recordId?:unknown; order?:unknown} | null;
			const targets = new Map<string,number|undefined>();
			for (const target of op.targets) {
				if (visible(target.recordId)) targets.set(target.recordId,target.afterVersion ?? undefined);
			}
			if (typeof result?.recordId==='string' && !targets.has(result.recordId) && visible(result.recordId)) targets.set(result.recordId,undefined);
			if (op.action==='reorder' && Array.isArray(result?.order)) {
				for (const id of result.order) if (typeof id==='string' && visible(id)) targets.set(id,undefined);
			}
			if (!targets.size) continue;
			rows.push({id:op.id,at:op.appliedAt,action:op.action,undone:Boolean(op.undoneBy),
				targets:Array.from(targets,([id,version])=>({id,version}))});
			if (rows.length===24) return {rows,next:end};
		}
		if (page.length<64) return {rows};
	}
}

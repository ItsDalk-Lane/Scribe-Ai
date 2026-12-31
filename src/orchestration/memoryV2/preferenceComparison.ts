import type { SqliteDatabase as Db } from '../knowledge/sqlite';
import type { MemoryV2Internal } from './internal';
import { livePersonalSources } from './resident';
import { originalQuote, type PreferenceShape, preferenceShapeOf, type PreferenceMatch } from './habits';
import { instructionFingerprintOf } from './sources';
import { sha256 } from './scope';
import { parseBackgroundOutput, type Preference, type PreferenceRelation } from './backgroundContract';
import { orderContradicts } from './backgroundEvidence';
import type { PreferenceVectorAccess, PreferenceVectorIndex } from './preferenceVectors';
import { comparisonPages, selectPreferences, variant, type CheckedSend, type Comparable, type PreferenceSend, type SceneMemory } from './preferenceRouting';

type Prior = Comparable & {version:number;behavior:string;quote:string};

function eligibleSource(db:Db,id:string,quote:string,path?:string) {
	const source=db.prepare(`SELECT w.canonical_path FROM sources s LEFT JOIN workspaces w ON w.key=s.workspace_key
		WHERE s.id=? AND s.kind='message' AND s.status='active' AND s.ordinal=0 AND w.retired_at IS NULL
		AND s.instruction_fingerprint=? AND NOT EXISTS (SELECT 1 FROM source_blocks b WHERE b.key=s.block_key)`)
		.get(id,instructionFingerprintOf(quote));
	if(!source) return false;
	// 任务所在的新目录可能到首条档案写入时才登记，届时使用已复核的任务路径。
	const directory=typeof source.canonical_path==='string'?source.canonical_path:path;
	return outsideProject(quote,directory);
}

function outsideProject(quote:string,directory?:string) {
	if(!directory) return false;
	const folder=directory.split(/[/\\]/u).filter(Boolean).at(-1);
	return !folder || !quote.normalize('NFKC').toLowerCase().includes(folder.normalize('NFKC').toLowerCase());
}

// 从个人候选标记出发，不能枚举其他工作区的任务、对话或档案来寻找相似内容。
function priorPreferences(db:Db,filterBy?:{ids:string[]}|{quote:string}) {
	// 一次联查取齐标记和当前版本的凭据。实际派发只重查本包，提交前再核对完整快照。
	const ids=filterBy && 'ids' in filterBy ? filterBy.ids : undefined;
	const quote=filterBy && 'quote' in filterBy ? filterBy.quote : undefined;
	const filter=ids ? 'AND h.record_id IN (SELECT value FROM json_each(?))'
		: quote ? 'AND h.rule_key IN (SELECT rule_key FROM habits WHERE instr(evidence,?)=1)' : '';
	const rows=db.prepare(`SELECT h.record_id,h.evidence,h.rule_key,r.current_version,m.value,w.canonical_path,
		(h.channel='direct' OR r.manual_locked OR coalesce(l.locked OR l.deleted OR l.channel<>'observed',0)) AS protected,
		p.source_id,s.instruction_fingerprint,
		(s.kind='message' AND s.status='active' AND s.ordinal=0 AND s.workspace_key=r.scope_key
		AND w.retired_at IS NULL AND NOT EXISTS (SELECT 1 FROM source_blocks b WHERE b.key=s.block_key)) AS eligible
		FROM habits h JOIN meta m ON m.key='preference/'||h.record_id
		JOIN records r ON r.id=h.record_id AND r.scope_type='workspace' AND r.status='active' AND r.verification='ok'
		JOIN habit_proofs p ON p.record_id=h.record_id
		JOIN record_sources rs ON rs.record_id=r.id AND rs.source_id=p.source_id AND rs.version=r.current_version
		LEFT JOIN sources s ON s.id=p.source_id LEFT JOIN workspaces w ON w.key=s.workspace_key
		LEFT JOIN resident.rules l ON l.rule_key=h.rule_key
		WHERE h.supports>0 AND h.channel IN ('observed','direct') ${filter} ORDER BY h.record_id,p.source_id`)
		.all(...(ids?[JSON.stringify(ids)]:quote?[quote]:[]));
	const result:Prior[]=[];
	for(let i=0;i<rows.length;) {
		const row=rows[i]!;
		const proofs=[];
		do {proofs.push(rows[i++]!);} while(i<rows.length && rows[i]!.record_id===row.record_id);
		const id=String(row.record_id),quote=originalQuote(String(row.evidence));
		const {start,end,from,to,behavior}=JSON.parse(String(row.value)) as PreferenceShape;
		const value={context:quote.slice(start,end),action:quote.slice(from,to)};
		const fingerprint=instructionFingerprintOf(quote);
		if(!preferenceShapeOf(quote,value) || !proofs.every(p=>p.eligible && p.instruction_fingerprint===fingerprint
			&& typeof p.canonical_path==='string' && outsideProject(quote,p.canonical_path))) continue;
		const version=Number(row.current_version),key=String(row.rule_key);
		const revision=sha256(JSON.stringify([id,version,key,row.value,proofs.map(p=>p.source_id)]));
		result.push({id,quote,value,key,version,behavior,protected:!!row.protected,revision});
	}
	return result;
}

// 只做确定性否决，不用词典或相似度宣布同义。
function inconsistent(a:Preference,b:Preference) {
	const restrictions=(p:Preference)=>{
		const text=(p.context+p.action).normalize('NFKC');
		return JSON.stringify([text.match(/\d+/gu),/不(?!同)|勿|禁止|避免|\b(?:not|without|never)\b/iu.test(p.action),
			/除非|除了|仅|例外|但|只在|\b(?:except|unless|only)\b/iu.test(text)]);
	};
	return restrictions(a)!==restrictions(b) || orderContradicts(a.action,b.action);
}

export interface Comparison {
	match:PreferenceMatch;
	current:(db:Db)=>boolean;
}

export async function comparePreference(rt:MemoryV2Internal,db:Db,quote:string,candidate:Preference,sourceId:string,
	workspacePath:string|undefined,windowSize:number|undefined,memory:SceneMemory,local:PreferenceVectorAccess & {index:PreferenceVectorIndex},send:PreferenceSend):Promise<Comparison|undefined> {
	const offsets=preferenceShapeOf(quote,candidate);
	const eligible=(tx:Db)=>eligibleSource(tx,sourceId,quote,workspacePath);
	if(!offsets || !eligible(db)) return;
	// 完整同文仅查包含该原话的组，避免对无关证据解码和重放来源检查。
	const possible=priorPreferences(db,{quote});
	const exact=possible.filter(p=>p.quote===quote && variant(p.value)===variant(candidate));
	const firstExact=exact[0];
	if(firstExact) {
		// 同一完整反馈只复用唯一已核准的归属，仍复查整组。独立性与锁定状态由写入时再次判定。
		if(exact.some(p=>p.key!==firstExact.key || p.behavior!==firstExact.behavior)) return;
		const group=possible.filter(p=>p.key===firstExact.key);
		const current=(tx:Db)=>eligible(tx) && JSON.stringify(possible)===JSON.stringify(priorPreferences(tx,{quote}));
		const live=await livePersonalSources(rt,db,group.map(p=>p.id));
		if(!group.every(p=>live.get(p.id)?.version===p.version) || !current(db)) return;
		return {match:{key:firstExact.key,shape:{...offsets,behavior:firstExact.behavior}},current};
	}
	const all=priorPreferences(db);
	let vectorActive=false;
	const current=(tx:Db)=>eligible(tx) && (!vectorActive || local.enabled()) && JSON.stringify(all)===JSON.stringify(priorPreferences(tx));
	const readable=await livePersonalSources(rt,db,all.map(p=>p.id));
	const prior=all.filter(p=>readable.get(p.id)?.version===p.version);
	const byId=new Map(prior.map(p=>[p.id,p]));
	const checked:CheckedSend=(stage,packet,sources)=>{
		const ids=sources.map(p=>p.id);
		return send(stage,packet,async()=>{
			const now=await livePersonalSources(rt,db,ids);
			if(((stage==='rephrase' || vectorActive) && !local.enabled()) || !eligible(db) || !ids.every(id=>now.get(id)?.version===byId.get(id)?.version)) return false;
			const latest=priorPreferences(db,{ids});
			return latest.length===ids.length && latest.every(p=>p.revision===byId.get(p.id)?.revision);
		});
	};
	const recalled=await local.index.recall(candidate,prior,local,checked);
	if(recalled===null || local.signal.aborted) return;
	vectorActive=recalled!==undefined;
	const selected=await selectPreferences(candidate,prior,memory,windowSize,checked,recalled);
	if(!selected) return;
	const votes=new Map<string,PreferenceRelation>();
	for(const page of comparisonPages(candidate,selected.items,windowSize)) {
		if(!page) return;
		const raw=await checked('equivalence',page.input,page.batch.flat());
		if(!raw) return;
		const parsed=parseBackgroundOutput('equivalence',raw);
		if(!parsed.ok || !('pairs' in parsed.value)) return;
		const pairs=parsed.value.pairs;
		if(pairs.length!==page.input.options.length) return;
		for(const option of page.input.options) {
			const pair=pairs.find(p=>p.id===option.id);
			if(!pair) return;
			votes.set(variant(option),pair.relation==='same' && inconsistent(candidate,option)?'uncertain':pair.relation);
		}
	}
	const now=await livePersonalSources(rt,db,prior.map(p=>p.id));
	if(!prior.every(p=>now.get(p.id)?.version===p.version) || !current(db)) return;
	selected.remember();
	// 不把 A≈B、B≈C 当作 A≈C。新成员必须与同组每种仍有效的表述都等价。
	const vote=(p:Prior)=>votes.get(variant(p.value));
	const same=prior.filter(p=>vote(p)==='same');
	const related=prior.filter(p=>vote(p)==='same' || vote(p)==='opposite');
	const first=same[0];
	const supporting=new Set(same);
	if(first && (same.some(p=>p.behavior!==first.behavior)
		|| all.some(p=>p.behavior===first.behavior && !supporting.has(p)))) return;
	if(related.some(p=>p.key!==related[0]!.key)) return;
	const digest=sha256('preference/'+sourceId);
	const key=related[0]?.key ?? digest;
	const behavior=first?.behavior ?? digest;
	return {match:{key,shape:{...offsets,behavior}},current};
}

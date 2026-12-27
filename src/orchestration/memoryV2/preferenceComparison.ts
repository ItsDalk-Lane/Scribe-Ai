import type { SqliteDatabase as Db } from '../knowledge/sqlite';
import type { MemoryV2Internal } from './internal';
import { livePersonalSources } from './resident';
import { originalQuote, preferenceShape, preferenceShapeOf, type PreferenceMatch } from './habits';
import { instructionFingerprintOf } from './sources';
import { sha256 } from './scope';
import { backgroundSystemPrompt, parseBackgroundOutput, renderBackgroundUserMessage, type Preference, type PreferenceRelation } from './backgroundContract';
import { orderContradicts } from './backgroundEvidence';

type Prior = {id:string;version:number;key:string;behavior:string;quote:string;value:Preference};
type Packet = {candidate:Preference;options:(Preference & {id:string})[]};
type Send = (packet:Packet, authorized:()=>Promise<boolean>)=>Promise<string|undefined>;

function eligibleSource(db:Db,id:string,quote:string,path?:string) {
	const source=db.prepare(`SELECT w.canonical_path FROM sources s LEFT JOIN workspaces w ON w.key=s.workspace_key
		WHERE s.id=? AND s.kind='message' AND s.status='active' AND s.ordinal=0 AND w.retired_at IS NULL
		AND s.instruction_fingerprint=? AND NOT EXISTS (SELECT 1 FROM source_blocks b WHERE b.key=s.block_key)`)
		.get(id,instructionFingerprintOf(quote));
	if(!source) return false;
	// 任务所在的新目录可能到首条档案写入时才登记，届时使用已复核的任务路径。
	const directory=typeof source.canonical_path==='string'?source.canonical_path:path;
	if(!directory) return false;
	const folder=directory.split(/[/\\]/u).filter(Boolean).at(-1);
	return !folder || !quote.normalize('NFKC').toLowerCase().includes(folder.normalize('NFKC').toLowerCase());
}

// 从个人候选标记出发，不能枚举其他工作区的任务、对话或档案来寻找相似内容。
function priorPreferences(db:Db) {
	const rows=db.prepare(`SELECT h.record_id,h.evidence,h.rule_key,r.current_version FROM habits h
		JOIN meta m ON m.key='preference/'||h.record_id
		JOIN records r ON r.id=h.record_id AND r.scope_type='workspace' AND r.status='active' AND r.verification='ok'
		WHERE h.supports>0 AND h.channel IN ('observed','direct') ORDER BY h.record_id`).all();
	const result:Prior[]=[];
	for(const row of rows) {
		const id=String(row.record_id),quote=originalQuote(String(row.evidence)),shape=preferenceShape(db,id);
		if(!shape) continue;
		const {start,end,from,to,behavior}=shape;
		const value={context:quote.slice(start,end),action:quote.slice(from,to)};
		const proofs=db.prepare(`SELECT p.source_id FROM habit_proofs p JOIN record_sources s
			ON p.record_id=s.record_id AND p.source_id=s.source_id WHERE p.record_id=? AND s.version=?`)
			.all(id,Number(row.current_version));
		if(!preferenceShapeOf(quote,value) || !proofs.length || !proofs.every(p=>eligibleSource(db,String(p.source_id),quote))) continue;
		result.push({id,quote,value,key:String(row.rule_key),version:Number(row.current_version),behavior});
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

// 按上下文分包，给每项留出结构化回答空间。所有可用项都要判，不能只取词面相似项。
function packets(candidate:Preference,values:Preference[],windowSize?:number) {
	const room=windowSize && Number.isFinite(windowSize)
		? windowSize*2-Buffer.byteLength(backgroundSystemPrompt('equivalence'))-64 : Infinity;
	const result:Packet[]=[];
	let page:Packet={candidate,options:[]};
	for(const value of values) {
		const add=()=>page.options.push({id:'P'+(page.options.length+1),context:value.context,action:value.action});
		const fits=()=>Buffer.byteLength(renderBackgroundUserMessage(page))+page.options.length*100<=room;
		add();
		if(fits()) continue;
		page.options.pop();
		if(!page.options.length) return;
		result.push(page);
		page={candidate,options:[]};
		add();
		if(!fits()) return;
	}
	if(page.options.length) result.push(page);
	return result;
}

export interface Comparison {
	match:PreferenceMatch;
	current:(db:Db)=>boolean;
}

export async function comparePreference(rt:MemoryV2Internal,db:Db,quote:string,candidate:Preference,sourceId:string,
	workspacePath:string|undefined,windowSize:number|undefined,send:Send):Promise<Comparison|undefined> {
	const offsets=preferenceShapeOf(quote,candidate);
	if(!offsets || !eligibleSource(db,sourceId,quote,workspacePath)) return;
	const all=priorPreferences(db);
	const readable=await livePersonalSources(rt,db,all.map(p=>p.id));
	const prior=all.filter(p=>readable.get(p.id)?.version===p.version);
	const current=(tx:Db)=>!!eligibleSource(tx,sourceId,quote,workspacePath) && JSON.stringify(all)===JSON.stringify(priorPreferences(tx));
	const authorized=async()=>{
		const now=await livePersonalSources(rt,db,prior.map(p=>p.id));
		return prior.every(p=>now.get(p.id)?.version===p.version) && current(db);
	};
	const votes=new Map<string,PreferenceRelation>();
	const unique=new Map<string,Preference>();
	const token=(p:Preference)=>JSON.stringify([p.context,p.action]);
	for(const p of prior) {
		if(p.quote===quote && token(p.value)===token(candidate)) votes.set(token(p.value),'same');
		else unique.set(token(p.value),p.value);
	}
	const pages=packets(candidate,[...unique.values()],windowSize);
	if(!pages) return;
	for(const page of pages) {
		const raw=await send(page,authorized);
		if(!raw) return;
		const parsed=parseBackgroundOutput('equivalence',raw);
		if(!parsed.ok || !('pairs' in parsed.value)) return;
		const pairs=parsed.value.pairs;
		if(pairs.length!==page.options.length) return;
		for(const option of page.options) {
			const pair=pairs.find(p=>p.id===option.id);
			if(!pair) return;
			votes.set(token(option),pair.relation==='same' && inconsistent(candidate,option)?'uncertain':pair.relation);
		}
	}
	if(!await authorized()) return;
	// 不把 A≈B、B≈C 当作 A≈C。新成员必须与同组每种仍有效的表述都等价。
	const vote=(p:Prior)=>votes.get(token(p.value));
	const same=prior.filter(p=>vote(p)==='same');
	const related=prior.filter(p=>vote(p)==='same' || vote(p)==='opposite');
	const first=same[0];
	if(first && (same.some(p=>p.behavior!==first.behavior)
		|| all.some(p=>p.behavior===first.behavior && !same.includes(p)))) return;
	if(related.some(p=>p.key!==related[0]!.key)) return;
	const digest=sha256('preference/'+sourceId);
	const key=related[0]?.key ?? digest;
	const behavior=first?.behavior ?? digest;
	return {match:{key,shape:{...offsets,behavior}},current};
}

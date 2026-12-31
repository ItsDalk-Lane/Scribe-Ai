import { visibleTopics } from './wikiGraph';
import { membership } from './wikiStore';
import {ruleSupportIds} from './habits';
import {loadRecord,rowString} from './rows';
import { workspaceBindingFor,type MemoryV2Internal } from './internal';
import { createLiveSourceCheckCache,recordAndDependenciesLiveReady } from './sourcesOps';
import { Buffer } from 'node:buffer';
import type { SqliteDatabase as Db } from '../knowledge/sqlite';
import { escapeSerializedJson, residentPayload } from './budget';
import { sha256 } from './scope';
import type { MemoryV2Record, MemoryV2ScopeType } from './types';
import type { MemoryV2QuickCard as Card, MemoryV2SelectionItem as Ref } from './quickTypes';
import { canTransferText } from './materialPolicy';

export const residentPath = '.scribe-ai/memory-v2/resident.sqlite';
type Limits = {residentLines:number; residentBytes:number; readAvailable?:boolean; queryAvailable?:boolean};
export type ResidentSheet = {rules:Card[];topics:Card[]};
const bytes = (text:string)=>Buffer.byteLength(text,'utf8');
const cost = (c:Card)=>bytes(escapeSerializedJson(c.text))+1;
const rule = (c:Card)=>c.recordId.startsWith('view:R');
export const noticeId = 'view:notice';

export function viewCard(id:string,version:number,text:string,scope:MemoryV2ScopeType,refs:string[]=[]):Card {
	return {id,recordId:'view:'+id,version,text,scope,refs,when:'',title:id,at:null,order:0,
		sourceFingerprints:[sha256(JSON.stringify([text,refs]))]};
}

// 跨工作区只投影已经晋升的个人行。证明材料仅供核验，绝不并入可召回或可计数的档案集。
export async function personalProofs(
	rt:MemoryV2Internal,db:Db,scopes:MemoryV2ScopeType[],visible:readonly MemoryV2Record[],selected?:Set<string>,
) {
	const result=new Map<string,MemoryV2Record>();
	if(!scopes.includes('personal')) return result;
	const local=new Set(visible.filter(r=>scopes.includes(r.scope.type)).map(r=>r.id));
	const rows=db.prepare("SELECT * FROM resident.rules WHERE deleted=0 AND channel IN ('identity','direct','observed')").all();
	const ids=new Set<string>();
	for(const row of rows) {
		if(selected && !selected.has(String(row.record_id))) continue;
		for(const id of ruleSupportIds(db,row)??[]) ids.add(id);
	}
	return livePersonalSources(rt,db,[...ids].filter(id=>!local.has(id)));
}

// 身份、工作区和原始会话授权均须有效。只供本地检查，返回的档案不能直接进入跨区请求。
export async function livePersonalSources(rt:MemoryV2Internal,db:Db,ids:readonly string[]) {
	const result=new Map<string,MemoryV2Record>();
	const cache=createLiveSourceCheckCache();
	const checked=new Map<string,boolean>();
	for(const id of ids) {
		try {
			const record=loadRecord(db,id);
			if(!record || record.scope.type!=='workspace') continue;
			const key=record.scope.key;
			if(!checked.has(key)) {
				const ws=db.prepare('SELECT * FROM workspaces WHERE key=? AND retired_at IS NULL AND device_binding=?').get(key,rt.deviceBinding);
				if(!ws) continue;
				const binding=await workspaceBindingFor(rt,{actor:rt.ownerContext,workspace:{
					mode:ws.kind==='vault-root'?'vault':'directory',path:String(ws.canonical_path),
					device:rt.deviceBinding,version:rowString(ws,'directory_version')||undefined,
				}});
				checked.set(key,binding?.key===key);
			}
			if(checked.get(key) && await recordAndDependenciesLiveReady(rt,db,record,rt.now(),cache,r=>r.id===id)) result.set(id,record);
		} catch { /* 来源暂不可读时隐藏该行。 */ }
	}
	return result;
}

// Only material with live, in-scope evidence may affect either the lines or the counts.
export function residentSheet(db:Db,visible:readonly MemoryV2Record[],scopes:MemoryV2ScopeType[],order:string[]=[],proofs:ReadonlyMap<string,MemoryV2Record>=new Map()):ResidentSheet {
	const byId=new Map(visible.filter(r=>scopes.includes(r.scope.type)).map(r=>[r.id,r]));
	const rules:Card[]=[],topics:Card[]=[];
	if(scopes.includes('personal')) for(const row of db.prepare(`SELECT * FROM resident.rules WHERE deleted=0
		ORDER BY locked DESC,CASE channel WHEN 'direct' THEN 0 WHEN 'identity' THEN 1 ELSE 2 END,rank,id`).all()) {
		const automatic=row.channel==='observed'||row.channel==='identity'||row.channel==='direct';
		const find=(id:string)=>byId.get(id)??(automatic?proofs.get(id):undefined);
		const ids=ruleSupportIds(db,row,id=>!!find(id));
		if(!ids || !row.text || !canTransferText(rowString(row,'text'))) continue;
		rules.push(viewCard(String(row.id),Number(row.version),rowString(row,'text'),'personal',
			ids.map(id=>id+'@'+find(id)!.version)));
	}
	const members=new Map<string,string[]>(),invalid=new Set<string>();
	for(const m of db.prepare('SELECT * FROM '+membership(db)+' ORDER BY record_id').all()) {
		const id=String(m.topic_id),r=byId.get(String(m.record_id));
		if(!r || r.version!==m.version) {invalid.add(id);continue;}
		const list=members.get(id)??[];
		list.push(r.id+'@'+r.version);
		members.set(id,list);
	}
	const reachable=visibleTopics(db,[...byId.values()]);
	for(const row of db.prepare(`SELECT d.* FROM resident.directory d JOIN topics t ON t.id=d.id AND t.version=d.version
		WHERE t.cold=0 AND t.merged_into IS NULL ORDER BY d.tier,d.uses DESC,d.last_used DESC,d.updated DESC,d.id`).all()) {
		const id=String(row.id),line=String(row.line);
		if(invalid.has(id)||(!members.has(id)&&!reachable.has(id))||!canTransferText(line)||/[\r\n]/u.test(line)) continue;
		topics.push(viewCard(id,Number(row.version),line,row.scope_type as MemoryV2ScopeType,members.get(id)));
	}
	if(order.length) {
		const ranks=new Map(order.map((id,i)=>[id,i]));
		for(const group of [rules,topics]) group.sort((a,b)=>(ranks.get(a.recordId)??Infinity)-(ranks.get(b.recordId)??Infinity));
	}
	return {rules,topics};
}

function notice(sheet:ResidentSheet,r:number,t:number,reason:string,options:Limits) {
	const how=options.readAvailable ? `不足时先用 Read 读取 ${residentPath}，从第 ${r+t+1} 行继续（offset=${r+t+1}）。`:'本轮无法续读。';
	const query=options.queryAvailable?'按主题编号用 SearchMemory detail 查详情。':'';
	const text=`未读全（${reason}）。已读铁律 ${r} 条、目录 ${t} 条，剩余铁律 ${sheet.rules.length-r} 条、目录 ${sheet.topics.length-t} 条。${how}${query}`;
	const card=viewCard('notice',1,text,(sheet.rules[0]??sheet.topics[0])!.scope);
	card.sourceFingerprints.push(reason,options.readAvailable?'1':'0',options.queryAvailable?'1':'0',
		sha256([...sheet.rules,...sheet.topics].map(c=>c.recordId+c.version+c.sourceFingerprints[0]).sort().join('/')));
	return card;
}

export function fitResident(sheet:ResidentSheet,limits:Limits,contextBytes?:number) {
	const {rules,topics}=sheet;
	const maxBytes=Math.min(limits.residentBytes,contextBytes??Infinity);
	const empty=bytes('<resident_memory>\n个人铁律\n主题目录\n</resident_memory>');
	let reserve=0,reason='';
	for(;;) {
		const lines=limits.residentLines-4-Number(reserve>0),space=maxBytes-empty-reserve;
		if(lines<0||space<0) return [];
		let r=0,t=0,used=0;
		while(r<rules.length && r+1<=lines/3 && used+cost(rules[r]!)<=space/3) used+=cost(rules[r++]!);
		while(t<topics.length && r+t<lines && used+cost(topics[t]!)<=space) used+=cost(topics[t++]!);
		const cards=[...rules.slice(0,r),...topics.slice(0,t)];
		if(r<rules.length||t<topics.length) {
			reason ||= maxBytes<limits.residentBytes?'上下文空间不足':t===topics.length?'铁律份额':r+t>=lines?'行数上限':'字节上限';
			const hint=notice(sheet,r,t,reason,limits);
			if(cost(hint)>reserve) {reserve=cost(hint);continue;}
			cards.push(hint);
		}
		return cards.map((c,order)=>({...c,order}));
	}
}

export function logicalOrder(sheet:ResidentSheet,cards:Card[]) {
	const sent=cards.filter(c=>c.recordId!==noticeId);
	const ids=new Set(sent.map(c=>c.recordId));
	return [...sent,...sheet.rules.filter(c=>!ids.has(c.recordId)),...sheet.topics.filter(c=>!ids.has(c.recordId))];
}

export function rebuildResident(sheet:ResidentSheet,items:readonly Ref[],limits:Limits) {
	if(!items.length) return [];
	const byId=new Map([...sheet.rules,...sheet.topics].map(c=>[c.recordId,c]));
	const cards:Card[]=[];
	for(const item of items) {
		const [,reason,read,query]=item.sourceFingerprints;
		const r=cards.filter(rule).length;
		const card=item.recordId!==noticeId ? byId.get(item.recordId) : (sheet.rules.length||sheet.topics.length) && reason
			? notice(sheet,r,cards.length-r,reason,{...limits,readAvailable:read==='1',queryAvailable:query==='1'}) : undefined;
		if(!card||card.version!==item.version||card.scope!==item.scope||card.id!==item.alias
			|| JSON.stringify(card.sourceFingerprints)!==JSON.stringify(item.sourceFingerprints)) return [];
		cards.push({...card,order:cards.length});
	}
	const text=residentPayload(cards);
	return bytes(text)<=limits.residentBytes && text.split('\n').length<=limits.residentLines ? cards : [];
}

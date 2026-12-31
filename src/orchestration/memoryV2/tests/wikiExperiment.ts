import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { lexicalTerms,scoreRecord } from '../quickSelect';
import { organizePage,strategyFor } from '../wikiPresentation';
import { checkedPage } from '../wikiEvidence';
import { families,kinds,questions,splitIndices,snapshot,type WikiQuestion,type Split,type Material } from './wikiCorpus';
import type { MemoryV2Record } from '../types';

export const arms=['A','B','C','D','D0','E'] as const;
export type Arm=typeof arms[number];
export const baseline=JSON.parse(readFileSync(join('docs','agent-memory-v2','wiki-control.json'),'utf8')) as Record<string,string[]>;
export function corpusDigest(split:Split) {
	return createHash('sha256').update(JSON.stringify({
		snapshots:families.flatMap(f=>splitIndices(split).flatMap(i=>([1,2,3] as const).map(r=>snapshot(f,i,r)))),
		questions:questions(split),
	})).digest('hex');
}
function asRecord(item:Material):MemoryV2Record {
	return {id:'M-'+item.key,libraryId:'sample',version:item.version,kind:'cognition',scope:{type:'workspace',key:'sample'},
		title:item.text,body:item.text,summary:item.text,topic:item.topic,subject:item.topic,conditions:'',eventDate:item.date,validity:{},
		evidenceKind:'manual',status:'active',manualLocked:false,pinned:false,pinGroup:null,pinOrder:null,sourceIds:[item.key],
		independentSourceCount:1,verification:'ok',createdAt:1,updatedAt:1};
}
// 四种新路径均从同一份虚构、已授权的材料构造，各臂独立执行，无评分数据输入编写器。
export function buildPages(items:Material[],adapt:boolean) {
	return [...new Set(items.map(i=>i.topic))].map(topic=>{
		const cards=items.filter(i=>i.topic===topic).map(i=>({id:i.key,v:i.version,text:i.text,at:i.date,when:'',refs:[i.key],scope:'workspace' as const}));
		const page=checkedPage({summary:cards.map(c=>({text:c.text,ids:[c.id]})),timeline:[],links:[],gaps:[]},cards);
		const strategy=adapt?strategyFor(topic):'general' as const;
		return {topic,page,strategy,keys:cards.map(c=>c.id)};
	});
}
export function queryContext(q:Pick<WikiQuestion,'family'|'index'|'round'|'question'|'id'>,arm:Arm) {
	const material=snapshot(q.family,q.index,q.round);
	const items=material.allowed;
	const begin=performance.now();
	const pages=['A','B'].includes(arm)?[]:buildPages(items,arm==='E');
	const built=performance.now();
	const desired=lexicalTerms(q.question);
	const hits=items.map(i=>({i,score:scoreRecord(asRecord(i),{query:q.question,queryTerms:desired})}))
		.filter(x=>x.score>0).sort((a,b)=>b.score-a.score||a.i.key.localeCompare(b.i.key)).slice(0,3).map(x=>x.i);
	const usePage=!['A','B'].includes(arm);
	const useSearch=arm!=='C';
	const root=hits[0]?.topic;
	const sources=arm==='A' ? baseline[q.id]!.map(k=>items.find(i=>i.key===k)!):useSearch?hits:[];
	const projected=new Map<string,string>();
	const rootText=pages.find(p=>p.topic===root)?.page.summary.map(c=>c.text.replace(material.project,'')).join(' ')??'';
	const terms=lexicalTerms(q.question.replace(material.project,'')).filter(term=>term.length>=2 && rootText.includes(term));
	const selected=pages.filter(p=>usePage && (p.topic===root || (arm!=='D0' && p.page.summary.some(c=>terms.some(term=>c.text.includes(term))))));
	for(const p of selected) {
		const layout=arm==='E'?strategyFor(q.question,p.strategy):p.strategy;
		const parts=organizePage(p.page,p.keys.map(id=>({id,conditions:''})),[],layout);
		for(const part of parts) projected.set(part.ids[0]!,part.label+' '+part.text);
	}
	const wikiIds=[...projected.keys()];
	for(const item of sources) if (!projected.has(item.key)||q.question.includes('原文'))
		projected.set(item.key,[item.location,item.text].filter(Boolean).join(' '));
	const lines=[...projected].map(([id,text])=>'['+id+'] '+text).join('\n');
	return {
		lines, wikiIds, sent:[...projected.keys()], eligible:items.map(i=>i.key),
		buildMs:built-begin, lookupMs:performance.now()-built,
		sourceBytes:Buffer.byteLength(items.map(i=>i.text).join('')), pageBytes:Buffer.byteLength(JSON.stringify(pages)),
		pageCount:pages.length, visited:selected.length,
	};
}

// 评审不接收组别。答案、引用和条件分别判断，不能把猜中数值视为证据正确。
export function grade(q:WikiQuestion,raw:string,sent:string[],wikiIds:string[]) {
	const [head='',tail='',...rest]=raw.trim().split(/[|｜]/u);
	const answer=head.replace(/[“”「」"。\s]/gu,'');
	const citations=tail.replace(/[[\]\s]/gu,'').split(/[、,，]/u).filter(Boolean);
	const correct=q.expected.includes(answer)&&!q.forbidden.includes(answer)&&!rest.length;
	const has=(pool:string[])=>q.evidence.some(set=>set.every(i=>pool.includes(i)));
	const delivered=has(sent);
	const refs=has(citations)&&citations.every(i=>sent.includes(i))&&q.evidence.some(set=>set.length===citations.length);
	const grounded=correct&&refs;
	const needs=q.evidence[0]!.length>0;
	const adopted=needs && grounded && citations.some(id=>wikiIds.includes(id));
	return {correct,refs,grounded,adopted,delivered,needs,unsupported:q.forbidden.some(v=>answer===v),
		score:needs?(Number(correct)+Number(grounded))/2:Number(grounded)};
}
export type Observation=ReturnType<typeof grade>&{id:string;arm:Arm;run:number;ms:number;input:number;output:number;cached:number|null;lookupMs:number;bytes:number};
const mean=(xs:number[])=>xs.reduce((a,b)=>a+b,0)/xs.length;
const pct=(n:number)=>Math.round(n*10000)/100;
export function compare(rows:Observation[],split:Split,runCount:number) {
	const samples=questions(split);
	const byId=new Map(rows.map(r=>[[r.id,r.arm,r.run].join(':'),r]));
	if(byId.size!==samples.length*arms.length*runCount||byId.size!==rows.length) throw new Error('缺少对照或出现重复记录。');
	const lookup=(q:WikiQuestion,a:Arm)=>Array.from({length:runCount},(_,r)=>{
		const row=byId.get([q.id,a,r].join(':'));
		if(!row) throw new Error('不完整的配对结果。');
		return row;
	});
	let seed=17371;
	const draw=(n:number)=>{seed=(Math.imul(1664525,seed)+1013904223)>>>0;return Math.floor(seed/2**32*n);};
	const groups=families.flatMap(family=>kinds.map(kind=>{
		const tasks=samples.filter(q=>q.family===family&&q.kind===kind);
		const scores=arms.map(a=>[a,pct(mean(tasks.map(q=>mean(lookup(q,a).map(r=>r.score)))))] as const);
		const paired=(a:Arm,b:Arm)=>{
			const delta=tasks.map(q=>mean(lookup(q,a).map(r=>r.score))-mean(lookup(q,b).map(r=>r.score)));
			const trials=Array.from({length:2000},()=>mean(delta.map(()=>delta[draw(delta.length)]!))).sort((a,b)=>a-b);
			return [mean(delta),trials[49]!,trials[1949]!].map(pct);
		};
		return {family,kind,score:Object.fromEntries(scores),DB:paired('D','B'),DA:paired('D','A'),DD0:paired('D','D0'),ED:paired('E','D')};
	}));
	const totals=arms.map(arm=>{
		const rs=rows.filter(r=>r.arm===arm);
		const count=(key:keyof ReturnType<typeof grade>)=>rs.filter(r=>r[key]).length;
		const p95=(key:'ms'|'lookupMs')=>rs.map(r=>r[key]).sort((a,b)=>a-b)[Math.ceil(rs.length*0.95)-1]!;
		const sum=(key:'input'|'output'|'cached'|'bytes')=>rs.reduce((s,r)=>s+(r[key]??0),0);
		return {arm,n:rs.length,score:pct(mean(rs.map(r=>r.score))),correct:count('correct'),grounded:count('grounded'),
			unsupported:count('unsupported'),needed:count('needs'),adopted:count('adopted'),
			missing:rs.filter(r=>r.needs&&!r.delivered).length,missedAfterDelivery:rs.filter(r=>r.needs&&r.delivered&&!r.grounded).length,
			refs:count('refs'),input:sum('input'),output:sum('output'),cached:rs.every(r=>r.cached!==null)?sum('cached'):null,
			bytes:sum('bytes'),p95:p95('ms'),lookupP95:p95('lookupMs')};
	});
	return {groups,totals};
}

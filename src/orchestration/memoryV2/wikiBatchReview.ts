import { randomUUID } from 'node:crypto';
import { setTimeout, clearTimeout } from 'node:timers';
import type { SqliteDatabase } from '../knowledge/sqlite';
import { WIKI_SYSTEM_PROMPT, parseBackgroundOutput, protocolInputBytes, renderBackgroundUserMessage,
	validateBackgroundInput, wikiOutputSupported, type BackgroundCard, type WikiOutput } from './backgroundContract';
import { estimateTextTokens } from './budget';
import { takeExecutor } from './executor';
import { assertContextWritable, assertMasterEnabled, type MemoryV2Internal } from './internal';
import { currentRoute, routeDigest } from './recipientConsent';
import { sha256 } from './scope';
import { MemoryV2Error, type MemoryV2Context } from './types';
import { writingGuides } from './wikiPresentation';

// 只存短期确认摘要。重启、切换服务、超时和取消均不能恢复本批。
type Permit={digest:string;until:number};
const pending=new WeakMap<MemoryV2Internal,Map<string,Permit>>();
const running=new WeakMap<MemoryV2Internal,AbortController>();
const validity=300_000,output=1024,wireLimit=24576;
function reject():never {
	throw new MemoryV2Error('unavailable','本批核对已失效、被中断或超出可用范围，请重新预览。');
}
export function cancelDocumentChecks(rt:MemoryV2Internal) {
	pending.delete(rt);
	running.get(rt)?.abort();
}
type Selection={text:string;location:string};
export async function reviewDocuments(rt:MemoryV2Internal,db:SqliteDatabase,ctx:MemoryV2Context,key:string,
	entries:Selection[],stamp:string,current:()=>boolean,confirm?:string,signal?:AbortSignal) {
	const options=rt.options.background;
	const receiver=options?.resolveReceiver?.()??reject();
	const route=routeDigest(receiver)??reject();
	const send=options?.send??reject();
	const items:BackgroundCard[]=entries.map((line,i)=>({id:'M'+(i+1),v:1,scope:'workspace',text:line.text,when:'',at:null,refs:['D'+(i+1)]}));
	const documents=entries.map((line,i)=>({id:items[i]!.id,location:line.location}));
	const payload={topic:'本批指定资料',purpose:'document',structure:writingGuides.document,items,documents};
	if(!validateBackgroundInput('wiki',payload).ok||currentRoute(rt,'consolidate')!==route||!current())return reject();
	const system=WIKI_SYSTEM_PROMPT,user=renderBackgroundUserMessage(payload);
	const bytes=protocolInputBytes(system,user,receiver.model,output);
	const input=estimateTextTokens(system)+estimateTextTokens(user)+64;
	const window=options?.contextWindow?.(receiver);
	if(bytes>wireLimit||(window&&input+output>window)||signal?.aborted)return reject();
	const budget={input,output,wireLimit,attempts:1};
	const digest=sha256(JSON.stringify([stamp,route,key,system,user,budget,window]));
	const queue=pending.get(rt)??new Map<string,Permit>();
	for(const [token,p] of queue)if(p.until<=rt.now())queue.delete(token);
	if(confirm===undefined) {
		if(queue.size>=32)queue.delete(queue.keys().next().value!);
		const token=randomUUID(),until=rt.now()+validity;
		queue.set(token,{digest,until});pending.set(rt,queue);
		signal?.addEventListener('abort',()=>queue.delete(token),{once:true});
		return {token,until,budget,selected:undefined as number[]|undefined};
	}
	const permit=queue.get(confirm)??reject();
	queue.delete(confirm);
	if(permit.digest!==digest||permit.until<=rt.now())return reject();
	const controller=new AbortController();
	const abort=()=>controller.abort();
	const lease=takeExecutor(db,'document-check',rt.now,120_000,abort)??reject();
	running.set(rt,controller);
	const timeout=setTimeout(abort,Math.min(90000,permit.until-rt.now()));
	signal?.addEventListener('abort',abort,{once:true});
	let authorized=false,dispatched=false,truncated=false;
	const check=async(address:string)=>{
		const actual=new URL(address),expected=new URL(receiver.baseUrl);
		const base=expected.pathname.replace(/\/+$/u,'');
		if(actual.origin!==expected.origin||actual.username||actual.password||actual.hash||
			(actual.pathname!==base&&!actual.pathname.startsWith(base+'/'))||(expected.search&&actual.search!==expected.search))reject();
		if(await assertContextWritable(rt,ctx)!==key)reject();
		assertMasterEnabled(db);
		if(controller.signal.aborted||signal?.aborted||rt.now()>=permit.until||!lease.valid()||!current()||
			routeDigest(options?.resolveReceiver?.())!==route||currentRoute(rt,'consolidate')!==route)reject();
	};
	try {
		await check(receiver.baseUrl);
		const response=await send({
			providerId:receiver.providerId,model:receiver.model,system,messages:[{role:'user',content:user}],tools:[],
			containsLocalEvidence:true,usageKind:'memory-wiki',temperature:0,maxRetries:0,maxTokens:output,signal:controller.signal,
			requestCapture:{taskId:'document-check',requestId:randomUUID(),attempt:0,containsLocalEvidence:true,record:async()=>{}},
			beforeSend:check,onTransmission:check,
			authorizeWire:async(address,size)=>{
				await check(address);
				if(authorized||dispatched||!Number.isSafeInteger(size)||size<=0||size>wireLimit)reject();
				authorized=true;
			},
			onDispatch:async address=>{
				await check(address);
				if(!authorized||dispatched)reject();
				dispatched=true;
			},
		});
		await check(receiver.baseUrl);
		truncated=dispatched&&response.stopReason==='limit';
		if(!dispatched||response.stopReason!=='end'||response.toolCalls.length) return reject();
		const parsed=parseBackgroundOutput('wiki',response.content);
		if(!parsed.ok)return reject();
		const page=parsed.value as WikiOutput;
		if(!wikiOutputSupported(page,items))return reject();
		// 只返回可逐字从选定行核对的编号，不允许生成文字或链接进入界面、诊断及后续任务。
		const selected=new Set<number>();
		for(const claim of page.summary) {
			const matches=claim.ids.map(id=>items.findIndex(c=>c.id===id&&c.text===claim.text));
			if(matches.every(i=>i>=0))for(const i of matches)selected.add(i+1);
		}
		return {token:'',until:permit.until,budget,selected:[...selected]};
	} catch {
		if(truncated)throw new MemoryV2Error('unavailable','本批核对达到输出上限，未保存结果。',{reason:'document-check-limit'});
		return reject();
	}
	finally {
		signal?.removeEventListener('abort',abort);
		clearTimeout(timeout);running.delete(rt);lease.release();
	}
}

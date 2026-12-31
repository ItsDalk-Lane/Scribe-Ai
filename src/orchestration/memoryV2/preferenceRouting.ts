import { backgroundSystemPrompt, parseBackgroundOutput, renderBackgroundUserMessage, type Preference } from './backgroundContract';
import { sha256 } from './scope';

export interface Comparable {
	id:string;
	key:string;
	behavior?:string;
	value:Preference;
	protected:boolean;
	revision:string;
}
export interface SceneMemory { cache:Map<string,boolean>; organizer:string }
type Stage='rephrase'|'screen'|'equivalence';
type ScreenPacket={context:string; scenes:Record<string,string>};
type ComparePacket={candidate:Preference; options:(Preference & {id:string})[]};
export type PreferenceSend=(stage:Stage,packet:ScreenPacket|ComparePacket|{candidate:Preference},authorized:()=>Promise<boolean>)=>Promise<string|undefined>;
export type CheckedSend=(stage:Stage,packet:ScreenPacket|ComparePacket|{candidate:Preference},sources:Comparable[])=>Promise<string|undefined>;

export const variant=(p:Preference)=>JSON.stringify([p.context,p.action]);

// 仅限制单包，未知窗口也按有限窗口估算。计入完整模板、转义和逐项作答空间。
function* pages<T,P>(stage:Stage,items:T[],packet:(a:T[])=>P,windowSize?:number) {
	const window=windowSize && windowSize>0 && Number.isFinite(windowSize) ? windowSize : 4096;
	const room=window*2-Buffer.byteLength(backgroundSystemPrompt(stage))-128;
	const [limit,reply]=stage==='screen' ? [64,24] as const : [12,100] as const;
	for(let i=0;i<items.length;) {
		let count=Math.min(limit,items.length-i);
		while(count) {
			const batch=items.slice(i,i+count);
			const input=packet(batch);
			if(Buffer.byteLength(renderBackgroundUserMessage(input))+count*reply<=room) {
				yield {batch,input};
				break;
			}
			count=Math.floor(count/2);
		}
		if(!count) {yield undefined; return;}
		i+=count;
	}
}

function groupBy<T>(items:T[],key:(item:T)=>string) {
	const groups=new Map<string,T[]>();
	for(const item of items) {
		const k=key(item);
		if(!groups.has(k)) groups.set(k,[]);
		groups.get(k)!.push(item);
	}
	return groups;
}

// 字面线索只能要求复核。没有共同用词的场景仍可由本机语义或模型找回。
function cues(p:Preference) {
	const result=new Set<string>();
	for(const text of [p.context,p.action]) {
		for(const word of text.normalize('NFKC').toLowerCase().match(/[\p{Script=Han}]+|[\p{L}\p{N}]+/gu)??[]) {
			if(!/\p{Script=Han}/u.test(word)) result.add(word);
			else for(let i=1;i<word.length;i++) result.add(word.slice(i-1,i+1));
		}
	}
	return result;
}

export function comparisonPages(candidate:Preference,items:Comparable[],windowSize?:number) {
	const groups=[...groupBy(items,p=>variant(p.value)).values()];
	return pages('equivalence',groups,batch=>({
		candidate,options:batch.map((group,i)=>({id:'P'+(i+1),...group[0]!.value})),
	}),windowSize);
}

// 每个后台实例只暂存场景对的摘要和筛选结果，不存原话或等价结论。换模型、换来源或版本即失配。
export async function selectPreferences(candidate:Preference,items:Comparable[],memory:SceneMemory,
	windowSize:number|undefined,send:CheckedSend,recalled?:ReadonlySet<string>) {
	const keep=new Set<string>();
	const add=(group:Comparable[])=>group.forEach(p=>keep.add(p.key));
	const pending=new Map<string,boolean>();
	const selected=()=>({items:items.filter(p=>keep.has(p.key)),remember:()=>{
		for(const [key,value] of pending) {
			memory.cache.set(key,value);
			if(memory.cache.size>4096) memory.cache.delete(memory.cache.keys().next().value!);
		}
	}});
	const clues=cues(candidate);
	const shared=new Map<string,Set<string>>();
	for(const p of items) {
		if(p.protected || p.value.context===candidate.context || p.value.action===candidate.action) keep.add(p.key);
		for(const clue of cues(p.value)) {
			if(!clues.has(clue)) continue;
			if(!shared.has(clue)) shared.set(clue,new Set());
			shared.get(clue)!.add(p.key);
		}
	}
	// 有向量时，库里到处出现的单词或双字不独自触发整批发送。按组计数，避免重复证据稀释频率。
	const groups=new Set(items.map(p=>p.key)).size;
	for(const keys of shared.values()) {
		if(recalled && keys.size>Math.max(3,groups/8)) continue;
		for(const key of keys) keep.add(key);
	}
	const unknown=[];
	// 原始线索和人工保护独立保留。本地召回命中的小集合直接评判，不沿用旧的场景排除票。
	const pool=items.filter(p=>!keep.has(p.key) && (!recalled || recalled.has(p.key)));
	if(recalled && new Set(pool.map(p=>variant(p.value))).size<12) {
		add(pool);
		return selected();
	}
	for(const [context,group] of groupBy(pool,p=>p.value.context)) {
		const hash=sha256(JSON.stringify([memory.organizer,candidate.context,context,group.map(p=>p.revision)]));
		const cached=memory.cache.get(hash);
		if(cached===undefined) unknown.push({context,group,hash});
		else if(cached) add(group);
	}
	// 少量新表述直接逐项比较，避免额外往返。
	const count=new Set(unknown.flatMap(s=>s.group.map(p=>variant(p.value)))).size;
	if(count<12) {
		for(const scene of unknown) add(scene.group);
		return selected();
	}
	const batches=pages('screen',unknown,batch=>({
		context:candidate.context,scenes:Object.fromEntries(batch.map((s,i)=>['P'+(i+1),s.context])),
	}),windowSize);
	for(const page of batches) {
		if(!page) return;
		const {input,batch}=page;
		const raw=await send('screen',input,batch.flatMap(s=>s.group));
		if(raw===undefined) return;
		const parsed=parseBackgroundOutput('screen',raw);
		const result=parsed.ok && 'keep' in parsed.value ? parsed.value : undefined;
		const ids=result && new Set([...result.keep,...result.drop]);
		// 漏号、越界、重复、结构损坏或截断，整包退回双向比较，绝不缓存。
		if(!result || ids?.size!==batch.length || !Object.keys(input.scenes).every(id=>ids.has(id))) {
			for(const scene of batch) add(scene.group);
			continue;
		}
		for(const [i,scene] of batch.entries()) {
			const included=result.keep.includes('P'+(i+1));
			if(included) add(scene.group);
			pending.set(scene.hash,included);
		}
	}
	// 只要命中一种说法，同组所有有效表述都要独立复核，包括相反做法。
	return selected();
}

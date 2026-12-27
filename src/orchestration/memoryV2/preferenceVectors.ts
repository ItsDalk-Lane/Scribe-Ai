import { parseBackgroundOutput, type Preference } from './backgroundContract';
import type { CheckedSend, Comparable } from './preferenceRouting';
import type { MemoryV2QuickEmbedder } from './quickTypes';
import { cosineSimilarity } from './quickVectors';
import { sha256 } from './scope';

export interface PreferenceVectorAccess {
	library: string;
	embedder?: MemoryV2QuickEmbedder;
	signal: AbortSignal;
	enabled: () => boolean;
}

type Vectors = { scene:Float32Array; action:Float32Array; full:Float32Array };

function compare(a:Vectors,b:Vectors) {
	const scene=cosineSimilarity(a.scene,b.scene);
	const action=cosineSimilarity(a.action,b.action);
	const full=cosineSimilarity(a.full,b.full);
	return {scene,action,full,combined:0.6*full+0.25*scene+0.15*action};
}

// 三路互补。保留峰值附近所有分组、场景高度相似的相反做法以及相同动作的不同适用范围。
// 分数只决定召回，不生成等价票。不在第 K 项截断同分邻居。
function neighbors(items:Comparable[],vectors:Vectors[],query:Vectors) {
	const scores=vectors.map(v=>compare(query,v));
	const best=scores.reduce((m,s)=>Math.max(m,s.combined),-1);
	const peak=scores.reduce((m,s)=>Math.max(m,s.full),-1);
	// 场景和做法各自最接近的表述单独入选。相似的场景用词可能掩盖另一条更相近的做法。
	const threshold=(field:'scene'|'action',strong:number)=>{
		const top=scores.reduce((m,s)=>Math.max(m,s[field]),-1);
		// 整列都是相同的低分时，这一路无法区分任何候选。
		return top>0 && scores.some(s=>s[field]<top) ? Math.min(top,strong) : strong;
	};
	const sceneThreshold=threshold('scene',0.72);
	const actionThreshold=threshold('action',0.78);
	const keys=new Set<string>();
	for(const [i,s] of scores.entries()) {
		if(s.combined>=best-0.035 || s.full>=peak-0.025 || s.full>=0.68
			|| s.scene>=sceneThreshold || s.action>=actionThreshold)
			keys.add(items[i]!.key);
	}
	return {keys,weak:peak<0.61 && best<0.61};
}

// 只接受本次已获准的个人片段。普通档案索引的标题、摘要、条件和前台范围均不进入这条路径。
// 后台实例仅在内存保留近期向量。每次按有效来源重建可用集合，逐条淘汰不可见版本。
export class PreferenceVectorIndex {
	private rows=new Map<string,Vectors>();
	private generation=0;
	clear() { this.rows.clear(); this.generation++; }

	async recall(candidate:Preference,items:Comparable[],access:PreferenceVectorAccess,send:CheckedSend) {
		const {embedder,signal,enabled,library}=access;
		if(items.length<6 || !embedder?.isolated || !enabled()) { this.clear(); return; }
		const generation=this.generation;
		const active=()=>generation===this.generation && !signal.aborted && enabled();
		const fallback=()=>{
			const permitted=active();
			this.clear();
			return permitted ? undefined : null;
		};
		let identity:string,dimensions:number;
		try {
			if(await embedder.available?.()===false) return fallback();
			identity=embedder.identity();
			dimensions=embedder.dimensions?.()??0;
			if(!identity || !Number.isSafeInteger(dimensions) || dimensions<=0) return fallback();
		} catch { return fallback(); }
		const valid=()=>active() && identity===embedder.identity() && dimensions===embedder.dimensions?.();
		const failed=()=>{
			try { if(valid()) return fallback(); } catch { /* 模型在计算中被替换或卸载。 */ }
			this.clear();
			return null;
		};
		const parts=(p:Preference)=>[p.context,p.action,p.context+' '+p.action];
		// 对称短语使用同一编码模板。冷启动合并重复文本，按本机工作线程的批量逐次让出执行权。
		const encode=async(values:Preference[])=>{
			const texts=[...new Set(values.flatMap(parts))];
			const table=new Map<string,Float32Array>();
			for(let i=0;i<texts.length;i+=8) {
				if(!valid()) throw new Error('本地检索已失效');
				const batch=texts.slice(i,i+8);
				const result=await embedder.embed(batch,false,signal);
				if(!valid() || result.length!==batch.length) throw new Error('本地检索未完成');
				for(const [j,v] of result.entries()) {
					if(v.length!==dimensions || !v.every(Number.isFinite) || !v.some(x=>x!==0))
						throw new Error('无效的偏好向量');
					table.set(batch[j]!,v);
				}
			}
			return values.map(p=>({scene:table.get(p.context)!,action:table.get(p.action)!,full:table.get(p.context+' '+p.action)!}));
		};

		let vectors:Vectors[];
		let result:ReturnType<typeof neighbors>;
		try {
			const keys=items.map(p=>sha256(JSON.stringify([library,identity,dimensions,p.revision,p.value.context,p.value.action])));
			const authorized=new Set(keys);
			for(const key of this.rows.keys()) if(!authorized.has(key)) this.rows.delete(key);
			const missing=items.filter((_,i)=>!this.rows.has(keys[i]!));
			const fresh=await encode([candidate,...missing.map(p=>p.value)]);
			let next=1;
			vectors=keys.map(key=>this.rows.get(key)??fresh[next++]!);
			for(const [i,key] of keys.entries()) {
				this.rows.set(key,vectors[i]!);
				if(this.rows.size>2048) this.rows.delete(this.rows.keys().next().value!);
			}
			result=neighbors(items,vectors,fresh[0]!);
		} catch { return failed(); }

		// 中文编码器对跨语言短语可能排序靠后。只改写当前提案，绝不把旧项交给改写器。
		const chinese=(p:Preference)=>/\p{Script=Han}/u.test(p.context+p.action);
		// 同一做法有两种文字的有效原话时，不必因另一种文字重复请求翻译。反向做法不能代替。
		const behavior=(p:Comparable)=>p.behavior??p.id;
		const covered=new Set(items.filter(p=>chinese(p.value)===chinese(candidate)).map(behavior));
		if(result.weak || items.some(p=>!covered.has(behavior(p)))) {
			const raw=await send('rephrase',{candidate},[]);
			if(raw===undefined) return null;
			try {
				if(!valid()) return null;
				const parsed=parseBackgroundOutput('rephrase',raw);
				if(!parsed.ok || !('zh' in parsed.value) || !parsed.value.zh || !parsed.value.en) return;
				const {zh,en}=parsed.value;
				const queries=new Set(items.map(p=>chinese(p.value)?zh:en));
				for(const query of await encode([...queries])) {
					const more=neighbors(items,vectors,query);
					for(const key of more.keys) result.keys.add(key);
				}
			} catch { return failed(); }
		}
		return result.keys;
	}
}

import assert from 'node:assert/strict';
import {test} from 'node:test';
import {PreferenceVectorIndex, type PreferenceVectorAccess} from '../preferenceVectors';
import {selectPreferences, type Comparable, type CheckedSend} from '../preferenceRouting';
import {parseBackgroundOutput,validateBackgroundInput} from '../backgroundContract';

const input={context:'散步时',action:'避开闹市'};
const different={context:'校对文稿时',action:'检查格式'};
const target={context:'出门遛弯',action:'选择清静的地方'};
const items=(n=16):Comparable[]=>Array.from({length:n},(_,i)=>({
	id:'id'+i,key:'g'+i,revision:'v'+i,protected:false,
	value:i===n-1?target:{context:'整理第'+i+'种谱子时',action:'标注第'+i+'种乐器'},
}));

function fixture() {
	const log:string[]=[];
	const index=new PreferenceVectorIndex();
	const controller=new AbortController();
	let identity='local';
	let enabled=true;
	const access:PreferenceVectorAccess={library:'library',signal:controller.signal,enabled:()=>enabled,
		embedder:{
			isolated:true,available:()=>true,identity:()=>identity,dimensions:()=>2,
			embed:async (batch,query)=>{
				assert.equal(query,false);
				assert.ok(batch.length<=8);
				log.push(...batch);
				return batch.map(s=>new Float32Array(/谱子|乐器|校对|检查/u.test(s)?[0,1]:[1,0]));
			},
		}};
	const run=(source:Comparable[],send:CheckedSend=async()=>assert.fail('不应调用改写器'))=>
		index.recall(input,source,access,send);
	return {index,access,controller,log,run,change:()=>{identity='local-new';},disable:()=>{enabled=false;}};
}

void test('A06 A08 末尾同义项和同分项全部召回，不设全库前几名截断。保护组和组内反向做法一并复核',async()=>{
	const {run}=fixture(),rows=items(400);
	for(const p of rows.slice(-22)) p.value=target;
	rows[1]!.protected=true;
	rows[3]!.key=rows.at(-1)!.key;
	const hits=await run(rows);
	assert.ok(hits);
	assert.equal(hits.size,22);
	const chosen=await selectPreferences(input,rows,{cache:new Map(),organizer:'local'},undefined,async()=>assert.fail(),hits);
	assert.equal(chosen?.items.length,24);
	assert.ok(chosen?.items.includes(rows[1]!)&&chosen.items.includes(rows[3]!));
});

void test('A08 A19 缓存仅命中有效版本。新库、换模型、来源修订、撤权再授权及停用都不复用旧向量',async()=>{
	const {run,log,access,change,index}=fixture();
	const rows=items();
	await run(rows);
	log.length=0;
	await run(rows);
	assert.equal(log.length,3);
	log.length=0;
	rows[0]!.revision='changed';
	await run(rows);
	assert.equal(log.length,6);
	await run(rows.slice(1));
	log.length=0;
	await run(rows);
	assert.equal(log.length,6);
	for(const update of [change,()=>{access.library='another';},()=>index.clear()]) {
		log.length=0;
		update();
		await run(rows);
		assert.equal(log.length,3*(rows.length+1));
	}
});

for(const [name,vector] of [['零向量',[0,0]],['非有限值',[NaN,1]],['维数不符',[1]]] as const)
	void test('A05 A18 不能用损坏的向量删除候选 '+name,async()=>{
		const {access,run}=fixture();
		access.embedder!.embed=async batch=>batch.map(()=>new Float32Array(vector));
		assert.equal(await run(items()),undefined);
	});

void test('A05 A18 向量能力缺失、未隔离、数量错或推理失败可降级，不私自切换接收方',async()=>{
	const {access,log,run}=fixture();
	access.embedder!.isolated=false;
	assert.equal(await run(items()),undefined);
	access.embedder!.isolated=true;
	access.embedder!.available=()=>false;
	assert.equal(await run(items()),undefined);
	assert.equal(log.length,0);
	access.embedder!.available=()=>true;
	access.embedder!.embed=async()=>[];
	assert.equal(await run(items()),undefined);
	access.embedder!.embed=async()=>{throw new Error('offline');};
	assert.equal(await run(items()),undefined);
});

void test('A03 A20 停用或取消进行中的向量计算，不再派发后续请求',async()=>{
	for(const abort of [true,false]) {
		const {access,run,controller,disable}=fixture();
		access.embedder!.embed=async batch=>{
			if(abort) controller.abort();
			else disable();
			return batch.map(()=>new Float32Array([1,0]));
		};
		assert.equal(await run(items()),null);
	}
});

void test('A08 A19 改写包只容许当前片段，回答无法核验时保留旧的语义路径，发送拒绝则终止',async()=>{
	const {run}=fixture();
	const source=items();
	source[0]!.value={context:'recipes',action:'list ingredients'};
	for(const response of ['{}','{"zh":{},"en":{}}',JSON.stringify({zh:input,en:different,same:true})]) {
		assert.equal(await run(source,async(stage,payload,prior)=>{
			assert.equal(stage,'rephrase');
			assert.deepEqual(payload,{candidate:input});
			assert.deepEqual(prior,[]);
			return response;
		}),undefined);
	}
	assert.equal(await run(source,async()=>undefined),null);
	assert.ok(!validateBackgroundInput('rephrase',{candidate:input,options:source}).ok);
	assert.ok(!parseBackgroundOutput('rephrase','{"zh":{},"zh":{}}').ok);
});

void test('A08 A19 双语同义原话已覆盖时免翻译，同场景反向做法与已移除的原话都不能替代',async()=>{
	const {run}=fixture();
	const rows=items();
	const zh=rows.at(-1)!;
	zh.behavior='quiet';
	const en={...zh,id:'en',revision:'english',value:{context:'walking outdoors',action:'choose quiet areas'}};
	const mixed=[...rows,en];
	const result=await run(mixed);
	assert.ok(result?.has(zh.key));
	let count=0;
	const rewrite:CheckedSend=async()=>{
		count++;
		return JSON.stringify({zh:target,en:en.value});
	};
	zh.behavior='busy';
	await run(mixed,rewrite);
	assert.equal(count,1);
	zh.behavior='quiet';
	await run(mixed.filter(p=>p!==zh),rewrite);
	assert.equal(count,2);
});

void test('A08 A20 有旧缓存时在本机计算中清空索引或换模型，停止本轮且不扩大发送',async()=>{
	for(const swap of [true,false]) {
		const {index,run,change,access}=fixture();
		const rows=items();
		await run(rows);
		const encode=access.embedder!.embed.bind(access.embedder);
		access.embedder!.embed=async(...args)=>{
			const values=await encode(...args);
			if(swap) change();
			else index.clear();
			return values;
		};
		assert.equal(await run(rows),null);
	}
});

void test('A03 A08 有向量时共同的高频词不触发全量发送，独有线索、相同动作与受保护组仍强制复核',async()=>{
	const candidate={context:'designing the layout',action:'center the heading'};
	const rows=items(200);
	for(const p of rows) p.value={context:'at the event '+p.id,action:'follow the timetable'};
	rows[0]!.protected=true;
	rows[1]!.value.action='inspect heading';
	rows[2]!.value.action=candidate.action;
	const selected=await selectPreferences(candidate,rows,{cache:new Map(),organizer:'local'},undefined,async()=>assert.fail(),new Set([rows[100]!.key]));
	assert.deepEqual(selected?.items,[rows[0],rows[1],rows[2],rows[100]]);
});

void test('A08 A18 场景用词很像的干扰项排在前面时，独立保留做法最高分和场景最高分，包括并列',async()=>{
	const {access,run}=fixture();
	const source=items(10);
	const scores=[[0.7,0.61,0.7],[0.51,0.66,0.61],[0.35,0.66,0.4],[0.71,0.42,0.45]];
	const table=new Map<string,number>();
	for(const [i,values] of scores.entries()) {
		const {context,action}=source[i]!.value;
		for(const [j,text] of [context,action,context+' '+action].entries()) table.set(text,values[j]!);
	}
	access.embedder!.embed=async texts=>texts.map(text=>{
		const x=table.get(text)??(text.includes(input.action)||text===input.context?1:0);
		return new Float32Array([x,Math.sqrt(1-x*x)]);
	});
	assert.deepEqual(await run(source),new Set(['g0','g1','g2','g3']));
});

void test('A03 A18 单独一路的相同低分无法区分候选，不应导致全量复核',async()=>{
	const {access,run}=fixture();
	access.embedder!.embed=async texts=>texts.map(text=>{
		if(text===target.action || text.includes('乐器') && !text.includes(' ')) return new Float32Array([0.6,0.8]);
		return new Float32Array(text.includes('谱子')?[0,1]:[1,0]);
	});
	assert.deepEqual(await run(items(50)),new Set(['g49']));
});

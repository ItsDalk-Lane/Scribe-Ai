import assert from 'node:assert/strict';
import { test } from 'node:test';
import { backgroundSystemPrompt, parseBackgroundOutput, renderBackgroundUserMessage, validateBackgroundInput } from '../backgroundContract';
import { comparisonPages, selectPreferences, type CheckedSend, type Comparable } from '../preferenceRouting';

const incoming={context:'设计招贴时',action:'把大标题放在正中央'};
const old=(id:string,context:string,action='保持原有顺序'):Comparable=>({
	id,key:id,value:{context,action},revision:id+'-revision',protected:false,
});
const poster=old('origin','posters','center the main heading');
const memory=()=>({organizer:'test',cache:new Map<string,boolean>()});
const unrelated=(count:number)=>Array.from({length:count},(_,i)=>old('id'+i,'整理第'+i+'种曲谱时'));
function screen(log:string[]):CheckedSend {
	return async(stage,input)=>{
		assert.ok(validateBackgroundInput(stage,input).ok);
		assert.ok('scenes' in input);
		assert.equal(stage,'screen');
		const keep:string[]=[],drop:string[]=[];
		for(const [id,context] of Object.entries(input.scenes)) {
			log.push(context);
			(context===poster.value.context?keep:drop).push(id);
		}
		return JSON.stringify({keep,drop});
	};
}

void test('A03 A08 千个不同场景均有机会入选，窗口未知时单包有限，最后一项跨语言仍复核整个组',async()=>{
	const items=[...unrelated(1000),{...old('other','制作海报时','题头居中'),key:poster.key},poster];
	const log:string[]=[];
	const selected=await selectPreferences(incoming,items,memory(),undefined,screen(log));
	assert.deepEqual(log,items.map(p=>p.value.context));
	assert.deepEqual(selected?.items,items.slice(-2));
	let count=0;
	for(const page of comparisonPages(incoming,items,undefined)) {
		assert.ok(page);
		const size=page.input.options.length;
		assert.ok(size<=12);
		assert.ok(validateBackgroundInput('equivalence',page.input).ok);
		assert.ok(Buffer.byteLength(backgroundSystemPrompt('equivalence')+renderBackgroundUserMessage(page.input))+100*size<=8192);
		count+=size;
	}
	assert.equal(count,items.length);
});

void test('A03 同场景合并编号，重复做法只比较一次，锁定、直接约定与相同线索均保留',async()=>{
	const items=[...unrelated(20),poster,{...poster,id:'copy'},{...poster,id:'extra',value:{...poster.value,action:'align left'}}];
	const required=[{...old('protected','印制宣传画时'),protected:true},
		old('related','编校时报时','标题需突出'),old('identical',incoming.context,'题头靠左')];
	const log:string[]=[];
	const result=await selectPreferences(incoming,[...items,...required],memory(),undefined,screen(log));
	assert.equal(log.length,21);
	assert.deepEqual(result?.items,[...items.slice(-3),...required]);
	const [page]=comparisonPages(incoming,result.items);
	assert.equal(page?.input.options.length,5);
});

void test('A03 A19 筛选仅缓存已核验的场景判断，不能把新动作判为等价或把缓存跨通道复用',async()=>{
	const cache=memory();
	const items=[...unrelated(12),poster];
	const log:string[]=[];
	const first=await selectPreferences(incoming,items,cache,undefined,screen(log));
	assert.equal(cache.cache.size,0);
	first!.remember();
	assert.equal(cache.cache.size,items.length);
	assert.ok([...cache.cache.keys()].every(key=>/^[a-f0-9]{64}$/u.test(key)));
	const next=await selectPreferences({...incoming,action:'靠左对齐'},items,cache,undefined,screen(log));
	assert.deepEqual(next?.items,[poster]);
	assert.equal(log.length,items.length);
	const changed=items.map(p=>({...p,revision:p.revision+'-new'}));
	await selectPreferences(incoming,changed,cache,undefined,screen(log));
	await selectPreferences(incoming,items,{...cache,organizer:'new'},undefined,screen(log));
	await selectPreferences({...incoming,context:'编排画报时'},items,cache,undefined,screen(log));
	assert.equal(log.length,items.length*4);
});

void test('A08 A09 非法、截断或遗漏的筛选结果整包复核，发送遭拒则停止且不缓存',async()=>{
	const items=unrelated(12);
	const drop=items.map((_,i)=>'P'+(i+1));
	for(const response of ['', '{"keep":[],"keep":[],"drop":[]}',JSON.stringify({keep:[],drop,extra:true}),
		JSON.stringify({keep:['P1'],drop}),JSON.stringify({keep:[],drop:drop.slice(1)}),
		JSON.stringify({keep:['P99'],drop:drop.slice(1)})]) {
		const cache=memory();
		const selected=await selectPreferences(incoming,items,cache,undefined,async()=>response);
		assert.deepEqual(selected?.items,items);
		selected.remember();
		assert.equal(cache.cache.size,0);
	}
	assert.equal(await selectPreferences(incoming,items,memory(),undefined,async()=>undefined),undefined);
	assert.equal(await selectPreferences(incoming,items,memory(),16,async()=>assert.fail()),undefined);
	assert.ok(!parseBackgroundOutput('screen','{"keep":[],"drop":["P1"],"drop":["P2"]}').ok);
	assert.ok(!validateBackgroundInput('screen',{context:'编曲时',scenes:{P1:'写乐谱时'},path:'私人'}).ok);
	assert.ok(!validateBackgroundInput('screen',{context:'编曲时',scenes:{P2:'写乐谱时'}}).ok);
});

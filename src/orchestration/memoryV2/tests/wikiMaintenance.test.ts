import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { WIKI_SYSTEM_PROMPT, type BackgroundCard, type WikiClaim, type WikiOutput } from '../backgroundContract';
import { checkedPage, neutralGap, support } from '../wikiEvidence';
import { organizePage, strategyFor, wikiStrategies, assignedStrategy } from '../wikiPresentation';
import { ADDRESS, harness, payloadOf } from './s5Fix2Harness';
import { result, json } from './s5Fix3CoreHelpers';
import { corpusDigest, arms, baseline, queryContext } from './wikiExperiment';
import { questions } from './wikiCorpus';

function empty():WikiOutput {return {summary:[],timeline:[],links:[],gaps:[]};}
type Packet={topic:string;items:BackgroundCard[];verify?:WikiClaim;pending?:string[];previous?:string[][]};
async function setup(t:TestContext,generate:(packet:Packet)=>WikiOutput) {
	let now=Date.UTC(2026,5,10);
	const sent:Packet[]=[];
	const h=await harness(t,{consolidate:true,now:()=>now,send:async req=>{
		await req.onDispatch!(ADDRESS,0);
		if(req.system!==WIKI_SYSTEM_PROMPT) return result(req);
		const packet=payloadOf(req) as Packet;
		sent.push(packet);
		return json(generate(packet));
	}});
	const {service,ctx}=h;
	const add=async(text:string,topic='周报')=>(await service.createRecord(ctx,{summary:text,subject:topic,topic,scopeType:'workspace'})).record;
	const read=async()=> (await service.libraryView(ctx)).topics.find(p=>p.title==='周报')!;
	const run=async(ms=600_000)=>{now+=ms;await service.backgroundDrain();};
	return {...h,add,read,run,sent};
}

void test('Wiki W04 限定词、说话人、顺序、日期与数量均不能改变',()=>{
	const card:BackgroundCard={id:'M1',v:1,scope:'workspace',text:'',when:'',refs:[],at:null};
	for(const [source,wrong] of [
		['客户周报先列风险，再列进展','客户周报禁止列出风险'],
		['客户周报先列风险，再列进展','客户周报先列进展，再列风险'],
		['内部周报先列风险，客户周报只列进展','周报一律先列风险'],
		['预计周五送达，尚未验收','周五已验收'],
		['预算至多 10 万元','预算为 10 万元'],
		['用户说明延期，助手推测是天气原因','已确认天气造成延期'],
		['客户不需要汇总','客户需要汇总'],
		['可能是助手提出的建议','用户提出的建议'],
	] as const) {
		const cards=[{...card,text:source}];
		assert.equal(support({text:wrong,ids:['M1']},cards),'reject');
		assert.equal(support({text:source,ids:['M1']},cards),'exact');
	}
	const page={...empty(),summary:[{text:'展示报价',ids:['M1']}]};
	assert.equal(checkedPage(page,[{...card,text:'展示报价',when:'内部核对'}]).summary[0]?.text,'内部核对｜展示报价');
	assert.ok(!neutralGap('供应商违约导致延期，赔偿金额待查')?.includes('违约'));
});

for(const valid of [true,false]) void test('Wiki W12 跨条归纳须另一次真实请求，原句逐一核对 '+valid,async t=>{
	const text='对外版先列风险，内部版不适用这项要求。';
	const h=await setup(t,({items,verify})=>{
		const ids=['对外版先列风险。','内部版没有此规则。'].map(s=>items.find(i=>i.text===s)!.id);
		return {...empty(),summary:verify?items.map(i=>({text:valid?i.text:'无依据的赞同',ids:[i.id]})):[{text,ids}]};
	});
	const first=await h.add('对外版先列风险。');
	await h.add('内部版没有此规则。');
	await h.run();
	assert.equal(h.sent.length,2);
	assert.equal(h.sent[1]!.verify?.text,text);
	assert.deepEqual((await h.read()).summary,valid?[text]:[]);
	if(valid) {
		const db=new DatabaseSync(h.service.dbPath,{readOnly:true});
		try {assert.equal(db.prepare("SELECT count(*) n FROM wiki_proofs WHERE method='review'").get()!.n,2);} finally {db.close();}
		await h.service.forgetRecord(h.ctx,{id:first.id,expectedVersion:1});
		assert.equal((await h.read()).page,null);
	}
});

void test('Wiki W11 41 条分三包，末包例外使没有保留例外的概括失效',async t=>{
	const h=await setup(t,({items})=>({...empty(),summary:items.filter(i=>i.text.includes('一律')).map(i=>({text:i.text,ids:[i.id]}))}));
	const facts=[];
	for(let i=0;i<41;i++) facts.push(await h.add('约定第 '+i+' 项。'));
	facts.sort((a,b)=>a.id.localeCompare(b.id));
	for(const [item,summary] of [[facts[0]!,'周报一律使用中文。'],[facts[40]!,'外发周报例外。']] as const)
		await h.service.correctRecord(h.ctx,{id:item.id,expectedVersion:1,summary});
	await h.run();
	assert.deepEqual(h.sent.map(p=>p.items.length),[20,20,1]);
	assert.equal(h.sent[0]!.items.some(i=>i.text.includes('一律')),true);
	assert.equal(h.sent[2]!.items.some(i=>i.text.includes('例外')),true);
	assert.deepEqual((await h.read()).summary,[]);
	assert.equal((await h.read()).members.length,41);
});

void test('Wiki W22 W23 新材料只唤醒同名对象，缺口有解后不再重发，撤回后重开',async t=>{
	const question='日期是否已经确认？';
	const h=await setup(t,({items})=>({...empty(),summary:items.map(i=>({text:i.text,ids:[i.id]})),gaps:[question]}));
	await h.add('周报使用中文。');await h.add('周报发送给团队。');
	await h.run();
	assert.deepEqual((await h.read()).gaps,[question]);
	await h.run();
	assert.equal(h.sent.length,1);
	const item=await h.add('周报日期定在周五。','交付日历');
	await h.run();
	assert.ok(h.sent[1]?.previous?.length);
	assert.deepEqual(h.sent[1]?.pending,[question]);
	await h.run();
	const page=await h.read();
	assert.equal(page.members.length,3);
	assert.deepEqual(page.gaps,[]);
	await h.run();
	assert.equal(h.sent.length,3);
	await h.service.forgetRecord(h.ctx,{id:item.id,expectedVersion:1});
	assert.deepEqual((await h.read()).gaps,[question]);
});

void test('Wiki W24 唯一别名修复多页入链，未知名称不建页，手工解除后不复活',async t=>{
	const h=await setup(t,({items})=>({...empty(),summary:items.slice(0,1).map(i=>({text:i.text,ids:[i.id]}))}));
	await h.add('参见《船型标准》。');
	await h.add('周报包含进展。');
	await h.add('排查时参见《船型标准》和《无依据的名称》。','手册');
	await h.add('船型标准适用于样船。','船型标准');
	const original=(await h.service.libraryView(h.ctx)).topics.find(p=>p.title==='船型标准')!;
	const edit=async(change:Parameters<typeof h.service.editWiki>[1])=>{
		const {confirm}=await h.service.editWiki(h.ctx,change);
		await h.service.editWiki(h.ctx,{...change,confirm});
	};
	await edit({id:original.id,version:original.version,edit:{kind:'rename',title:'船只分类'}});
	await h.run();
	const pages=(await h.service.libraryView(h.ctx)).topics;
	assert.equal(pages.length,3);
	assert.equal(pages.find(p=>p.id===original.id)?.links.length,2);
	const page=await h.read();
	await edit({id:page.id,version:page.version,edit:{kind:'unlink',target:original.id,relation:'related'}});
	await h.add('周报增加船队数量。');
	await h.run();
	assert.equal((await h.read()).links.length,0);
});

void test('Wiki W29 六种结构按用途排列，不增加断言和证据',()=>{
	const samples=['普通材料','周报规则','系统架构','采购决定','故障排错','交付进展','核对资料原文'];
	for(const [i,strategy] of wikiStrategies.entries()) {
		assert.equal(strategyFor(samples[i]!),strategy);
		assert.equal(assignedStrategy(strategy,'其他任务'),strategy);
		assert.equal(assignedStrategy(null,samples[i]!),'general');
		const page={...empty(),summary:[{text:'拟按计划执行',ids:['M1']}]};
		const rows=organizePage(page,[{id:'M1',conditions:''}],[],strategy,new Map());
		assert.deepEqual(rows.map(r=>[r.text,r.ids]),[['拟按计划执行',['M1']]]);
		assert.notEqual(rows[0]?.label,'决定');
	}
});
void test('Wiki W30 固定题库摘要、独立对照，无接收方调用',()=>{
	assert.equal(corpusDigest('development'),'f00de20eeea66d7094e90689d18e0dc4b0a37fe1e1e2e9b3af71f74d10974f7d');
	assert.equal(corpusDigest('heldout'),'8270785fcd1c9ba6d9f052fd81277bfb64199176f81950c2c09c5788c687b912');
	assert.equal(Object.keys(baseline).length,144);
	for(const q of questions('development')) for(const arm of arms) {
		const ctx=queryContext(q,arm);
		assert.ok(ctx.sent.every(id=>ctx.eligible.includes(id)));
	}
});

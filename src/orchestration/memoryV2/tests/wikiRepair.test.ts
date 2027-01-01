import {test, type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import {createHash} from 'node:crypto';
import { ownerContext,makeService,tempVault } from './fixtures';
import { session } from './s4MemorySession';
import { ADDRESS,R,CHAT,harness,payloadOf } from './s5Fix2Harness';
import { json,result } from './s5Fix3CoreHelpers';
import { WIKI_SYSTEM_PROMPT, type BackgroundCard, type WikiOutput } from '../backgroundContract';
import type { WikiEdit } from '../wikiGraph';
import { repairMentions } from '../wikiMaintenance';
import type { MemoryV2ServiceOptions } from '../internal';
import { questions,snapshot } from './wikiCorpus';
import { queryContext } from './wikiExperiment';

type Packet={topic:string;purpose:string;items:BackgroundCard[];verify?:{ids:string[]}};
const exact=({items}:Packet):WikiOutput=>({summary:items.map(c=>({text:c.text,ids:[c.id]})),timeline:[],links:[],gaps:[]});
const clock=Date.UTC(2026,5,10,8);
async function scenario(t:TestContext,generate=exact,options:Partial<MemoryV2ServiceOptions>={}) {
	let now=clock;
	const packets:Packet[]=[];
	const vault=await tempVault(t);
	const ctx=ownerContext({workspace:{mode:'vault',path:vault}});
	const svc=makeService(t,vault,{documentChat:()=>CHAT,...options,now:()=>now,background:{resolveReceiver:()=>R,send:async req=>{
		await req.onDispatch!(ADDRESS,0);
		if(req.system!==WIKI_SYSTEM_PROMPT) return result(req);
		const p=payloadOf(req) as Packet;packets.push(p);return json(generate(p));
	}}});
	await svc.updateLibrarySettings(ctx,{masterEnabled:true});
	const pages=async()=> (await svc.libraryView(ctx)).topics;
	const find=async(title='周报')=>(await pages()).find(p=>p.title===title)!;
	const add=async(summary:string,topic='周报',subject=topic,extra={})=>(await svc.createRecord(ctx,{scopeType:'workspace',subject,topic,summary,...extra})).record;
	const edit=async(title:string,edit:WikiEdit)=>{
		const {id,version}=await find(title);
		const {confirm}=await svc.editWiki(ctx,{id,version,edit});
		return svc.editWiki(ctx,{id,version,edit,confirm});
	};
	const run=async(ms=600000)=>{now+=ms;return svc.backgroundDrain();};
	const reader=async()=>{
		const actor={...ctx,entry:'agent' as const,taskId:'t',conversationId:'c',targetVersion:'tv',recipient:CHAT};
		const grant=await svc.captureGrant(ownerContext(),{entry:'agent',workspace:ctx.workspace!,recipient:CHAT,
			taskId:'t',targetVersion:'tv',capturedBy:'submit',request:{conversationId:'c',instruction:'查询资料',refs:[]}});
		return (id:string,resultBudgetTokens=8000)=>svc.search(actor,{mode:'detail',id},{grant,resultBudgetTokens});
	};
	const rows=(sql:string)=>{
		const db=new DatabaseSync(svc.dbPath,{readOnly:true});
		try{return db.prepare(sql).all();}finally{db.close();}
	};
	const explicit=async(title='周报')=>{
		await svc.backgroundEnqueueConsolidation(ctx,{scopeType:'workspace',topic:title,topicId:(await find(title)).id});
		await run();
	};
	return {svc,ctx,pages,add,run,rows,packets,explicit,find,edit,reader};
}
// R1
for(const [source,wrong] of [['甲方支付乙方。','乙方支付甲方。'],['甲方向乙方付款。','乙方向甲方付款。'],['客户批准方案。','客户否决方案。'],
	['客户周报先列风险，再列进展。','客户周报禁止列出风险。'],
	['客户周报先列风险，再列进展。','客户周报先列进展，再列风险。'],
	['内部周报先列风险，客户周报只列进展。','周报一律先列风险。'],
	['预计周五送达，尚未验收。','周五已验收。'],
	['预算至多 10 万元。','预算为 10 万元。'],
	['用户说明延期，助手推测是天气原因。','已确认天气造成延期。'],
	['客户不需要汇总。','客户需要汇总。'],
	['验收窗口不超过 3 小时。','验收窗口超过 3 小时。'],
	['交付数量为 12 箱。','交付数量为 12 件。'],
	['登记日为 2026-07-09。','登记日为 2026-07-19。']] as const)
void test('Wiki W04 W12 真实派发拒绝 '+wrong,async t=>{
	let now=clock,calls=0;
	const h=await session(t,{now:()=>now,background:{resolveReceiver:()=>R,send:async req=>{
		await req.onDispatch!(ADDRESS,0);
		if(req.system!==WIKI_SYSTEM_PROMPT) return result(req);
		const p=payloadOf(req) as Packet;
		calls++;
		return json({...exact(p),summary:[{text:p.verify?source:wrong,ids:[p.items.find(i=>i.text===source)!.id]}]});
	}}});
	for(const summary of [source,'合同用中文。']) await h.memory.createRecord(h.admin,{scopeType:'workspace',topic:'合同',subject:'合同',summary});
	now+=600000;await h.memory.backgroundDrain();
	const page=(await h.memory.libraryView(h.admin)).topics[0]!;
	const answer=await h.invoke('查阅合同。',{mode:'detail',id:page.id},'SearchMemory');
	const sent=h.requests.at(-1)!.messages.filter(m=>m.role==='tool').map(m=>m.content).join('');
	t.diagnostic(JSON.stringify({source,wrong,calls,page:page.summary,requests:h.requests.length,wrongSent:sent.includes(wrong)}));
	assert.ok(answer.items.some(i=>i.text===source)&&sent.includes(source));
	assert.ok(!sent.includes(wrong)&&!page.summary.includes(wrong));
	assert.equal(page.page,null);
	assert.equal(calls,1);
});
void test('Wiki W11 例外驳回后通则不可重新发布',async t=>{
	const h=await scenario(t);
	await h.add('周报一律使用中文。');await h.add('外发周报例外。');await h.run();
	const page=await h.find();assert.equal(page.summary.length,2);
	await h.edit('周报',{kind:'reject',position:page.summary.indexOf('外发周报例外。')});
	await h.explicit();
	assert.deepEqual((await h.find()).summary,[]);
});
void test('Wiki W14 同名不同对象按标题不混编',async t=>{
	const h=await scenario(t);
	await h.add('甲城集合。','发布','甲');await h.add('乙城集合。','发布','乙');
	await h.svc.backgroundEnqueueConsolidation(h.ctx,{scopeType:'workspace',topic:'发布'}).catch(()=>0);
	assert.deepEqual((await h.pages()).map(p=>p.members.length),[1,1]);
});
// R2
void test('Wiki W08 已打开和重开均不能接受缺表库',async t=>{
	const h=await scenario(t);await h.add('测试。');
	const db=new DatabaseSync(h.svc.dbPath);db.exec('DROP TABLE wiki_gaps');db.close();
	const before=await h.svc.status();await h.svc.dispose();
	const after=await makeService(t,h.svc.vaultRoot).status();
	assert.deepEqual([before.available,after.available],[false,false]);
});
void test('Wiki W10 到期剔除一条后仍可达三条且可重建',async t=>{
	const h=await scenario(t);
	await h.add('限时。','周报','周报',{validity:{until:clock+700000}});
	await h.add('甲。');await h.add('乙。');await h.run();
	const id=(await h.find()).id;await h.run(100001);
	await h.add('丙。');await h.run();
	const page=await h.find();
	const answer=await (await h.reader())(id);
	t.diagnostic(JSON.stringify({managed:page?.members.length??0,tool:answer.items.length,jobs:h.rows("SELECT status,error FROM background_jobs WHERE kind='wiki'")}));
	assert.equal(page?.members.length,3);assert.equal(answer.items.length,3);assert.equal(page.summary.length,3);
});
// R3
void test('Wiki W04 同条件互斥额度不发布',async t=>{
	const h=await scenario(t);
	await h.add('付款额度为 10 万。');await h.add('付款额度为 20 万。');await h.run();
	const page=await h.find();assert.deepEqual(page.summary,[]);assert.ok(page.gaps.length);
	const withheld=h.rows("SELECT outcome,reason FROM wiki_attempt WHERE packet=-1");
	assert.equal(withheld.length,2);
	assert.ok(withheld.every(m=>m.outcome==='withheld'&&m.reason==='conflict-or-missing-exception'));
});
void test('Wiki W05 全拒收不等于正常空页',async t=>{
	const h=await scenario(t,p=>({...exact(p),summary:[{text:'禁止列风险。',ids:[p.items[0]!.id]}]}));
	await h.add('先列风险。');await h.add('再列进展。');await h.run();
	const rows=h.rows("SELECT status,error FROM background_jobs WHERE kind='wiki'");
	t.diagnostic(JSON.stringify({rows,log:h.rows('SELECT result FROM wiki_log')}));
	assert.equal(rows[0]?.status,'failed');
});
// R4
void test('Wiki W13 合并再遗忘全部成员后以旧名重建',async t=>{
	const h=await scenario(t);
	const a=await h.add('从甲城起飞。','航班'),b=await h.add('去乙城。','登机');
	await h.edit('航班',{kind:'merge',target:(await h.find('登机')).id});
	for(const r of [a,b]) await h.svc.forgetRecord(h.ctx,{id:r.id,expectedVersion:1});
	const fresh=await h.add('丙城出发。','航班');
	assert.deepEqual((await h.pages()).flatMap(p=>p.members.map(m=>m.id)),[fresh.id]);
});
for(const rename of [true,false]) void test('Wiki W14 W15 依赖失去依据 '+(rename?'改名':'拆分'),async t=>{
	const h=await scenario(t);
	const fact=await h.add('建造依赖审批。','建造');await h.add('工程按期完成。','建造');await h.add('核对图纸。','审批');
	await h.edit('建造',{kind:'link',target:(await h.find('审批')).id,relation:'depends',proof:fact.id});
	const read=await h.reader(),id=(await h.find('建造')).id;
	assert.match((await read(id)).detail!,/依赖\n审批/u);
	if(rename) await h.edit('审批',{kind:'rename',title:'发货'});
	else await h.edit('建造',{kind:'split',title:'前提',records:[fact.id]});
	assert.doesNotMatch((await read(id)).detail!,/依赖\n/u);
});
void test('Wiki W15 改名撤销保留无关修订',async t=>{
	const h=await scenario(t);await h.add('周报每周二发布。');await h.add('周报使用中文。');await h.add('甲城出发。','航线');await h.add('定价。','票务');await h.run();
	const before=(await h.find()).summary;assert.equal(before.length,2);
	const edit=await h.edit('航线',{kind:'rename',title:'航班'});
	await h.edit('航班',{kind:'undo',action:edit.action!});
	assert.deepEqual((await h.find()).summary,before);
});
void test('Wiki W14 改名两次再更正保留中间别名',async t=>{
	const h=await scenario(t);const a=await h.add('甲城。','航线');
	await h.edit('航线',{kind:'rename',title:'航行路线'});await h.edit('航行路线',{kind:'rename',title:'运输路线'});
	await h.svc.correctRecord(h.ctx,{id:a.id,expectedVersion:1,summary:'乙城。'});
	assert.match(String(h.rows('SELECT aliases FROM topics')[0]!.aliases),/航行路线/u);
});
void test('Wiki W16 冷子页不支撑索引',async t=>{
	const h=await scenario(t);await h.add('甲城。','航线');await h.add('乙城。','票务');
	const id=(await h.edit('航线',{kind:'index',title:'目录',target:(await h.find('票务')).id})).created!;
	const read=await h.reader();assert.equal((await read(id)).status,'ok');
	for(const title of ['航线','票务']) {
		const p=await h.find(title);await h.svc.archiveTopic(h.ctx,p.id,p.version,true);
	}
	assert.equal((await read(id)).status,'unavailable');
});
// R5
void test('Wiki W18 同号变预算不变段',async t=>{
	const h=await scenario(t);for(let i=0;i<14;i++) await h.add('工序第 '+i+' 项需要复核。');
	const read=await h.reader(),first=await read((await h.find()).id,420);
	const next=first.detail?.match(/W_[a-f0-9]{24}/u)?.[0];assert.ok(next);
	const [a,b,small]=await Promise.all([read(next,420),read(next,8000),read(next,1)]);
	t.diagnostic(JSON.stringify({first:first.items.length,second:a.items.length,larger:b.items.length,tiny:small.status}));
	assert.ok(a.items.length);assert.equal(small.status,'budget');assert.deepEqual(a,b);assert.deepEqual(a,await read(next,420));
});
void test('Wiki W17 长正文另读保留末尾例外',async t=>{
	const h=await scenario(t);const r=await h.add('统一价格。','周报','周报',{body:'统一价格。'+'适用门店。'.repeat(66)+'节假日不适用。'});
	const read=await h.reader();const a=await read((await h.find()).id);
	assert.match((await read(r.id)).detail!,/节假日不适用/u);
	assert.ok(a.truncated);assert.match(a.detail!,/正文/u);assert.doesNotMatch(a.detail!,/W_[0-9a-f]{24}/u);
});
// R6
void test('Wiki W23 日期暂未敲定不销项',async t=>{
	const question='日期是否已经确认？';
	const h=await scenario(t,p=>({...exact(p),gaps:[question]}));
	await h.add('周报发给全组。');await h.add('周报为中文。');await h.run();
	assert.deepEqual((await h.find()).gaps,[question]);
	await h.add('周报日期暂未敲定。');await h.run();await h.run();
	assert.deepEqual((await h.find()).gaps,[question]);
});
// R7
void test('Wiki W28 暂停后重验和再次批准可读',async t=>{
	let paused=false;
	const h=await scenario(t,exact,{wikiDocument:()=>paused?undefined:{identity:'dock',text:'开船时间周三。'}});
	await h.add('确认票面。');
	const id=(await h.find()).id,read=await h.reader();
	const batch={topic:id,retain:true,sources:[{path:'dock.md',chunk:0,line:1}]};
	const save=async()=>h.svc.wikiDocuments(h.ctx,{...batch,confirm:(await h.svc.wikiDocuments(h.ctx,batch)).confirm});
	const saved=await save();assert.equal((await read(id)).items.length,2);
	paused=true;await h.svc.recheckDocuments();assert.equal((await read(id)).items.length,1);
	paused=false;await h.svc.recheckDocuments();const again=await save();
	assert.deepEqual(again.saved,saved.saved);assert.equal((await read(id)).items.length,2);
});
// R8
void test('Wiki W29 重建按新用途发出',async t=>{
	const h=await scenario(t);await h.add('周报用中文。');await h.add('先列进展。');await h.run();
	await h.edit('周报',{kind:'purpose',purpose:'rule'});await h.explicit();
	assert.deepEqual(h.packets.map(p=>p.purpose),['general','rule']);
});
void test('Wiki W29 未决定不标决定',async t=>{
	const h=await scenario(t);await h.add('决定试行计划。');await h.add('未决定执行日期。');await h.edit('周报',{kind:'purpose',purpose:'decision'});await h.run();
	assert.doesNotMatch((await (await h.reader())((await h.find()).id)).detail!,/决定 · 主题概要\n未决定/u);
});
// R9
void test('Wiki W30 旧题仅重算取材',async t=>{
	const counts=[0,0,0,0];const sizes:Record<number,number>={};
	for(const q of questions('heldout').filter(q=>q.kind==='combine')){
		const h=await harness(t,{now:()=>clock});const ids=new Map<string,string>();
		for(const m of snapshot(q.family,q.index,q.round).allowed) {
			const r=await h.service.createRecord(h.ctx,{scopeType:'workspace',subject:m.topic,topic:m.topic,summary:m.text,eventDate:m.date});ids.set(r.record.id,m.key);
		}
		const ctx={...h.ctx,recipient:CHAT,conversationId:q.id,taskId:q.id,targetVersion:'fixture'};
		const grant=await h.service.captureGrant(ownerContext(),{entry:'agent',workspace:ctx.workspace!,recipient:CHAT,
			taskId:q.id,targetVersion:'fixture',capturedBy:'submit',request:{conversationId:q.id,instruction:q.question,refs:[]}});
		for(const [i,limit] of [3,4,5,undefined].entries()){
			const found=await h.service.search(ctx,{mode:'fast',query:q.question,limit},{grant,instruction:q.question});
			const keys=found.items.map(m=>ids.get(m.id));
			if(q.evidence[0]!.every(k=>keys.includes(k)))counts[i]!++;
		}
		const n=queryContext(q,'D').sent.length;sizes[n]=(sizes[n]??0)+1;
		assert.equal(h.calls.length,0);await h.service.dispose();
	}
	t.diagnostic(JSON.stringify({counts,sizes}));
	assert.equal(counts[3],20);
});

// 同一组证据观察编写、管理、会话回执和下轮发送，只替换模型回复。
for(const variant of ['local','review','fabricated','timeout','date'] as const) void test('Wiki W04 W12 原句与跨条核验 '+variant,async t=>{
	let now=clock;
	const primary='对外版先列风险。',exception='内部版没有此规则。';
	const combined='对外版先列风险，内部版不适用这项要求。';
	const scoped='对外版先列风险，内部版不适用这项要求，节假日除外。';
	const packets:Packet[]=[];
	const h=await session(t,{now:()=>now,background:{resolveReceiver:()=>R,send:async req=>{
		await req.onDispatch!(ADDRESS,0);
		if(req.system!==WIKI_SYSTEM_PROMPT) return result(req);
		const p=payloadOf(req) as Packet;
		packets.push(p);
		if(variant==='local')return json(exact(p));
		const ids=[primary,exception].map(s=>p.items.find(i=>i.text===s)!.id);
		if(variant==='date')return json({...exact(p),summary:[],timeline:[{at:'2026-06-11',text:primary,ids:[ids[0]]}]});
		if(!p.verify) return json({...exact(p),summary:[{text:combined,ids}]});
		if(variant==='timeout')throw new Error('timeout');
		return json({verdict:'supported',evidence:ids.map((id,part)=>({id,part,offset:0,when:'',role:part?'exception':'statement',
			text:variant==='fabricated'?'没有这条证据。':p.items.find(i=>i.id===id)!.text}))});
	}}});
	const records=[];
	for(const summary of variant==='local'?[scoped,'每周校对两次。']:[primary,exception])records.push((await h.memory.createRecord(h.admin,
		{summary,subject:'版式',topic:'版式',scopeType:'workspace',eventDate:'2026-06-10'})).record);
	now+=600000;
	await h.memory.backgroundDrain();
	const page=(await h.memory.libraryView(h.admin)).topics[0]!;
	const ok=variant==='local'||variant==='review';
	const answer=await h.invoke('查询版式。',{mode:'detail',id:page.id},'SearchMemory');
	const sent=h.requests.at(-1)!.messages.filter(m=>m.role==='tool').map(m=>m.content).join('');
	const wanted=variant==='local'?scoped:combined;
	const job=(await h.memory.backgroundListJobs(h.admin)).find(j=>j.kind==='wiki')!;
	t.diagnostic(JSON.stringify({variant,writer:packets.length,main:h.requests.length,delivered:sent.includes(wanted),job:job.status}));
	assert.equal(packets.length,['date','local'].includes(variant)?1:2);
	assert.equal(page.summary.includes(wanted),ok);
	assert.equal(sent.includes(wanted),ok);assert.equal(answer.detail!.includes(wanted),ok);
	assert.equal(job.status,ok?'success':'failed');
	assert.doesNotMatch(sent,/2026-06-11/u);
	if(variant==='timeout')assert.equal(await h.memory.backgroundRetry(job.id,h.admin),false);
	if(variant==='review'){
		for(const r of records) assert.ok(sent.includes(r.id));
		const target=records[1]!;
		await h.memory.forgetRecord(h.admin,{id:target.id,expectedVersion:1});
		assert.equal((await h.memory.libraryView(h.admin)).topics[0]?.page,null);
		await h.invoke('重新查询。',{mode:'detail',id:page.id},'SearchMemory');
		assert.ok(!JSON.stringify(h.requests.at(-1)!.messages).includes(wanted));
	}
});

void test('Wiki W04 按实际生效区间选择，明确更正不与旧版本合并',async t=>{
	const h=await scenario(t);
	await h.add('地点由项目组复核。');
	await h.add('付款额度为 10 万。','周报','周报',{validity:{until:clock+700000}});
	const fresh=await h.add('付款额度为 20 万。','周报','周报',{validity:{from:clock+700000}});
	await h.run();
	assert.deepEqual((await h.find()).summary.sort(),['地点由项目组复核。','付款额度为 10 万。'].sort());
	await h.run(100000);
	const current=await (await h.reader())((await h.find()).id);
	assert.ok(current.items.some(c=>c.text.includes('20 万')));
	assert.doesNotMatch(JSON.stringify(current),/10 万/u);
	await h.svc.correctRecord(h.ctx,{id:fresh.id,expectedVersion:1,summary:'付款额度为 30 万。'});
	await h.run();
	assert.deepEqual((await h.find()).summary.sort(),['地点由项目组复核。','付款额度为 30 万。'].sort());
});

for(const mode of ['empty','question','partial','rejected','malformed','timeout','interrupt'] as const)
void test('Wiki W05 已有修订的不同结算和再次空闲 '+mode,async t=>{
	let round=0;
	const h=await scenario(t,p=>{
		if(!round++)return exact(p);
		const blank={...exact(p),summary:[]};
		const bad={text:'运输由乙方全权决定。',ids:[p.items[0]!.id]};
		if(mode==='timeout')throw new Error('timeout');
		if(mode==='interrupt')throw Object.assign(new Error('interrupted'),{name:'AbortError'});
		if(mode==='malformed')return {error:'bad'} as unknown as WikiOutput;
		if(mode==='rejected')return {...blank,summary:[bad]};
		if(mode==='partial')return {...blank,summary:[...exact(p).summary.slice(0,1),bad]};
		return {...blank,gaps:mode==='question'?['日期是否已经确认？']:[]};
	});
	await h.add('运输日期待定。');await h.add('运输优先使用铁路。');await h.run();
	assert.equal((await h.find()).summary.length,2);
	await h.run(7*86400000);
	const row=h.rows("SELECT id,status,error,dispatch_outcome FROM background_jobs WHERE kind='wiki' ORDER BY rowid DESC LIMIT 1")[0]!;
	const view=await h.find(),a=await (await h.reader())(view.id);
	t.diagnostic(JSON.stringify({mode,job:row.status,reason:row.error,outcome:row.dispatch_outcome,claims:view.summary.length,gaps:view.gaps.length}));
	assert.equal(row.status,['question','partial','empty'].includes(mode)?'success':'failed');
	assert.equal(view.summary.length,['timeout','malformed','interrupt'].includes(mode)?2:mode==='partial'?1:0);
	assert.equal(view.members.length,2);assert.equal(a.items.length,2);
	assert.doesNotMatch(JSON.stringify(a),/全权决定/u);
	if(mode==='question')assert.equal(view.gaps.length,1);
	if(mode==='timeout'||mode==='interrupt'){
		assert.equal(row.dispatch_outcome,'unknown');
		assert.equal(await h.svc.backgroundRetry(String(row.id),h.ctx),false);
	}
	await h.run();
	assert.equal(round,2);
});

void test('Wiki W23 无关问题不保留，无效日期和名称前缀相同的另一对象不能销项',async t=>{
	const ask='日期是否已经确认？';
	const h=await scenario(t,p=>({...exact(p),gaps:[ask,'金额是否已经确认？','原因是否已经确认？']}));
	await h.add('周报日期待确认。');await h.add('周报发给全组。');
	await h.run();assert.deepEqual((await h.find()).gaps,[ask]);
	for(const summary of ['周报日期为2025年2月29日。','周报日期为13月3日。','周报日期为25:99。','内刊周报日期为周三。']){
		await h.add(summary,'对照');await h.run();
		assert.deepEqual((await h.find()).gaps,[ask]);
	}
	await h.add('周报日期为2028年2月29日。');
	await h.run();assert.deepEqual((await h.find()).gaps,[]);
});


void test('Wiki W10 W13 W28 三页共用一行，漏掉通知时按当前文档核对，暂停恢复保持附加引用',async t=>{
	let paused=false;
	const h=await scenario(t,exact,{wikiDocument:()=>paused?undefined:{identity:'island',text:'海葵号每周三停靠。'}});
	const titles=['航线','行程','接送'];
	for(const title of titles) for(let i=0;i<3;i++)await h.add(title+'的独立安排 '+i+'。',title);
	const originals=await Promise.all(titles.map(s=>h.find(s)));
	const batch={topic:originals[0]!.id,retain:true,sources:[{path:'island.md',chunk:0,line:1}]};
	const p=await h.svc.wikiDocuments(h.ctx,batch);
	const {saved:[record]}=await h.svc.wikiDocuments(h.ctx,{...batch,confirm:p.confirm});assert.ok(record);
	for(const other of originals.slice(1))await h.edit('航线',{kind:'share',record,target:other.id});
	const read=await h.reader();
	async function measure(label:string,n:number){
		const pages=await h.pages();
		const counts=[];
		for(const original of originals){
			const a=pages.find(r=>r.id===original.id)!;
			assert.equal(a.title,original.title,label);
			const page=await read(original.id);
			counts.push([a.members.length,page.items.length]);
			assert.equal(a.members.length,n,label);
			assert.equal(page.items.length,n,label);
			if(n===3)assert.doesNotMatch(JSON.stringify([page,a]),/海葵号/u);
			else assert.equal(a.members.filter(r=>r.id===record&&r.independentSourceCount===1).length,1,label);
		}
		t.diagnostic(JSON.stringify({label,counts}));
	}
	await h.run();await measure('ready',4);
	paused=true;
	for(const a of originals)assert.doesNotMatch(JSON.stringify(await read(a.id)),/海葵号/u);
	await h.run();await measure('paused',3);
	paused=false;await h.svc.recheckDocuments();
	await h.run();await measure('resumed',4);
	await h.svc.disableRecord(h.ctx,{id:record,expectedVersion:1});
	await h.run();await measure('disabled',3);
});
void test('Wiki W16 只保留附加引用仍能显式重建，恢复子页后索引再次可读',async t=>{
	const h=await scenario(t);
	const r=await h.add('航线从甲城出发。','航线');
	const local=await h.add('指引用于排班。','指引');
	const b=await h.find('指引');
	await h.edit('指引',{kind:'rename',title:'汇总指引'});
	await h.edit('航线',{kind:'share',target:b.id,record:r.id});
	await h.svc.forgetRecord(h.ctx,{id:local.id,expectedVersion:1});
	await h.explicit('汇总指引');
	const shared=await h.find('汇总指引'),read=await h.reader();
	assert.equal(shared.primary.length,0);assert.deepEqual(shared.summary,[r.summary]);
	assert.equal((await read(b.id)).items.length,1);
	const index=(await h.edit('航线',{kind:'index',title:'目录',target:b.id})).created!;
	for(const name of ['航线','汇总指引']){
		const p=await h.find(name);await h.svc.archiveTopic(h.ctx,p.id,p.version,true);
	}
	assert.equal((await read(index)).status,'unavailable');
	const p=await h.find('汇总指引');
	await h.svc.archiveTopic(h.ctx,p.id,p.version,false);
	assert.equal((await read(index)).status,'ok');
	for(let i=0;i<3;i++)await h.run();
	assert.equal(h.rows('SELECT COUNT(*) n FROM topic_usage')[0]!.n,0);
});
void test('Wiki W22 本页最后变更满十分钟，其他页最近变更不推迟此页',async t=>{
	const h=await scenario(t);
	for(let i=0;i<4;i++)await h.add('联络方式第 '+i+' 条。');
	await h.run(599999);assert.equal(h.packets.length,0);
	await h.add('独立新安排。','其他');
	await h.run(1);assert.equal(h.packets.length,1);
	for(let i=0;i<5;i++)await h.add('第五条变化立即整理 '+i+'。','安排');
	await h.run(0);assert.equal(h.packets.length,2);
	await h.run(600000);assert.equal(h.packets.length,2);
	await h.explicit('其他');
	assert.ok(h.packets.some(p=>p.topic==='其他'&&p.items.length===1));
});

void test('Wiki W17 跨轮四问、双语条件与两个事件日，续读和关系段分别计数',async t=>{
	const gaps=['日期','地点','负责人','金额'].map(s=>s+'是否已经确认？');
	let round=0;
	const h=await scenario(t,p=>({...exact(p),gaps:round?gaps.slice(3):gaps.slice(0,3),
		timeline:p.items.filter(m=>m.at).map(m=>({text:m.text,ids:[m.id],at:m.at!})).sort((a,b)=>a.at.localeCompare(b.at))}));
	const a='日期、地点、负责人和金额尚待确认。';
	const b='Customer-facing schedule, '+'for weekday operations only, '.repeat(3)+'节假日不适用。';
	await h.add(a,'周报','周报',{eventDate:'2026-06-07'});
	await h.add(b,'周报','周报',{eventDate:'2026-06-08'});
	await h.run();
	round++;await h.add('已收到更新。');await h.run();
	const topic=await h.find(),read=await h.reader();
	assert.equal(topic.gaps.length,4);
	const first=await read(topic.id);
	assert.equal(first.gaps.length,3);
	assert.match(first.detail!,/2026-06-07.*日期/u);
	assert.match(first.detail!,/2026-06-08.*节假日不适用/u);
	const next=first.detail!.match(/W_[a-f0-9]{24}/u)![0];
	assert.equal((await read(next,1)).status,'budget');
	const end=await read(next);
	assert.equal(end.gaps.length,1);
	assert.deepEqual([...first.gaps,...end.gaps].sort(),gaps.slice().sort());
	assert.deepEqual(await read(next),end);
	assert.equal(end.items.length,0);
	assert.ok(first.items.some(i=>i.text.includes('节假日不适用')));
	const context={...h.ctx,entry:'agent' as const,taskId:'limit',conversationId:'c',targetVersion:'tv',recipient:CHAT};
	const grant=await h.svc.captureGrant(ownerContext(),{entry:'agent',workspace:h.ctx.workspace!,recipient:CHAT,
		taskId:'limit',targetVersion:'tv',capturedBy:'submit',request:{conversationId:'c',instruction:'查询资料',refs:[]}});
	let cursor:string|undefined=topic.id;
	const seen:string[]=[];
	for(let j=0;cursor&&j<10;j++){
		const page=await h.svc.search(context,{mode:'detail',id:cursor,limit:1},{grant,resultBudgetTokens:8000});
		assert.equal(page.status,'ok');assert.ok(page.items.length<=1);
		seen.push(...page.items.map(m=>m.id));
		cursor=page.detail?.match(/W_[a-f0-9]{24}/u)?.[0];
	}
	assert.equal(cursor,undefined);assert.equal(seen.length,3);assert.equal(new Set(seen).size,3);
	t.diagnostic(JSON.stringify({gaps:[first.gaps.length,end.gaps.length],dates:2,limited:seen.length}));
});


void test('Wiki W28 彻底清除实际编写过的文档，重开后检查双库中的文字、关联和撤销',async t=>{
	const text='彩釉渡口的凭票窗口设在向阳楼。';
	const source={path:'notes/wharf.md',chunk:0,line:1};
	const identity=createHash('sha256').update(text).digest('hex');
	const h=await scenario(t,exact,{wikiDocument:()=>({identity,text})});
	const own=await h.add('登船时核对票价。','彩釉渡口');
	await h.add('接送安排独立。','通勤');
	const a=await h.find('彩釉渡口'),b=await h.find('通勤');
	const batch={topic:a.id,retain:true,sources:[source]};
	const {saved}=await h.svc.wikiDocuments(h.ctx,{...batch,confirm:(await h.svc.wikiDocuments(h.ctx,batch)).confirm});
	const id=saved[0]!;
	const change=await h.edit('彩釉渡口',{kind:'share',target:b.id,record:id});
	await h.run();await h.run();
	const read=await h.reader();
	for(const key of [a.id,b.id])assert.ok((await read(key)).detail?.includes(text));
	const {token}=await h.svc.preparePurge(h.ctx,id);
	await h.svc.purgeRecord(h.ctx,{id,token});
	for(const key of [a.id,b.id]){
		const page=await read(key);
		assert.equal(page.items.length,1);
		assert.doesNotMatch(JSON.stringify(page),/向阳楼/u);
	}
	assert.ok(await h.svc.getRecord(h.ctx,own.id));
	await assert.rejects(h.edit('彩釉渡口',{kind:'undo',action:change.action!}));
	const base=h.svc.dbPath;await h.svc.dispose();
	let tables=0;
	for(const file of [base,join(h.ctx.workspace!.path,'.scribe-ai/memory-v2/resident.sqlite')]){
		const db=new DatabaseSync(file,{readOnly:true});
		try{
			for(const row of db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all()){
				const table=String(row.name);assert.match(table,/^[\w_]+$/u);
				const data=db.prepare('SELECT * FROM "'+table+'"').all();
				assert.doesNotMatch(JSON.stringify(data),/向阳楼|notes\/wharf\.md/u,table);
				tables++;
			}
			assert.equal(db.prepare('PRAGMA integrity_check').get()!.integrity_check,'ok');
		}finally{db.close();}
	}
	t.diagnostic(JSON.stringify({tables,related:2,removed:true}));
});


void test('Wiki W22 同页第四次变更未到时不发，第五次触发一次，单卡只在显式请求编写',async t=>{
	const h=await scenario(t,p=>({...exact(p),summary:exact(p).summary.slice(0,4)}));
	for(let i=0;i<4;i++) await h.add('周报栏目 '+i+'。');
	await h.run(0);assert.equal(h.packets.length,0);
	await h.add('第五个栏目。');await h.run(0);
	assert.equal(h.packets.length,1);assert.equal(h.packets[0]!.items.length,5);
	await h.run();assert.equal(h.packets.length,1);
	await h.add('只记录一项。','单独');await h.run();
	assert.equal(h.packets.filter(p=>p.topic==='单独').length,0);
	await h.explicit('单独');
	assert.equal(h.packets.filter(p=>p.topic==='单独').length,1);
	t.diagnostic(JSON.stringify({before:4,threshold:5,automatic:1,manual:1}));
});

void test('Wiki W04 拒收后换措辞重建仍须核验，正确原句可以再次编写',async t=>{
	let step=0;
	const wrong=['乙方向甲方付款。','乙方把款付给甲方。'];
	const h=await scenario(t,p=>{
		const evidence=p.items.find(m=>m.text==='甲方向乙方付款。')!;
		return {...exact(p),summary:[{text:wrong[step]??evidence.text,ids:[evidence.id]}]};
	});
	await h.add('甲方向乙方付款。');await h.add('合同已经生效。');
	for(step=0;step<3;step++){
		if(step) await h.add('独立凭证 '+step+'。');
		await h.run();
		const page=await h.find();
		assert.deepEqual(page.summary,step<2?[]:['甲方向乙方付款。']);
		assert.doesNotMatch(JSON.stringify(await (await h.reader())(page.id)),/乙方向甲方付款|乙方把款付给甲方/u);
	}
	assert.equal(h.packets.length,3);
});

void test('Wiki W13 W24 W31 共享页本地补链不受编写候选限制，保留人工解除及授权交集',async t=>{
	const h=await scenario(t);
	const shared=await h.add('周报列上一次发货时间。');
	const records=[shared];
	const peers:string[]=[];
	for(let i=0;i<18;i++) {
		const title='安排'+i;
		records.push(await h.add(title+'保留独立说明。',title));
		const target=(await h.find(title)).id;
		peers.push(target);
		await h.edit('周报',{kind:'share',target,record:shared.id});
	}
	const reconcile=(list:typeof records)=>{
		const db=new DatabaseSync(h.svc.dbPath);
		try {repairMentions(db,list);} finally {db.close();}
	};
	const check=async(expected:string[])=>{
		const root=(await h.find()).id;
		const pages=await h.pages();
		assert.deepEqual(pages.find(p=>p.id===root)!.links.map(l=>l.id).sort(),[...expected].sort());
		for(const p of pages) if(p.id!==root) assert.deepEqual(p.links.map(l=>l.id),expected.includes(p.id)?[root]:[]);
	};
	reconcile(records.slice(0,-1));
	await check(peers.slice(0,-1));
	reconcile(records);
	await check(peers);
	await h.edit('周报',{kind:'unlink',target:peers[0]!,relation:'related'});
	reconcile(records);
	await check(peers.slice(1));
	await h.run();
	await check(peers.slice(1));
	assert.equal(h.rows('SELECT count(*) n FROM wiki_refs')[0]!.n,18);
	assert.equal(h.rows('SELECT count(*) n FROM wiki_links')[0]!.n,17);
});

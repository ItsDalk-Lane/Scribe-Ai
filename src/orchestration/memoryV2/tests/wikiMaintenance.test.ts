import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { WIKI_SYSTEM_PROMPT, type BackgroundCard, type WikiClaim, type WikiOutput } from '../backgroundContract';
import { checkedPage, neutralGap, support } from '../wikiEvidence';
import { organizePage, strategyFor, wikiStrategies, assignedStrategy, factState, writingGuides } from '../wikiPresentation';
import { ADDRESS, harness, payloadOf, R, seedOldTask } from './s5Fix2Harness';
import { result, json } from './s5Fix3CoreHelpers';
import { corpusDigest, arms, baseline, queryContext } from './wikiExperiment';
import { questions } from './wikiCorpus';

function empty():WikiOutput {return {summary:[],timeline:[],links:[],gaps:[]};}
type Packet={topic:string;items:BackgroundCard[];verify?:WikiClaim;pending?:string[];previous?:string[][]};
async function setup(t:TestContext,generate:(packet:Packet)=>WikiOutput|{verdict:string;evidence:unknown[]}) {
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
		if(!verify) return {...empty(),summary:[{text,ids}]};
		return {verdict:'supported',evidence:ids.map((id,part)=>({id,part,offset:0,when:'',role:part?'exception':'statement',
			text:valid?items.find(i=>i.id===id)!.text:'无依据的赞同'}))};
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

void test('Wiki W04 W12 同字段跨页反证使旧结论即时失效，其他独立条目保留',async t=>{
	const h=await setup(t,({items})=>({...empty(),summary:items.map(i=>({text:i.text,ids:[i.id]}))}));
	await h.add('合同付款额度为10万。');await h.add('发票交给前台。');await h.run();
	assert.equal((await h.read()).summary.length,2);
	await h.add('合同付款额度为20万。','审核');
	assert.equal((await h.read()).page,null);
	await h.run();
	assert.deepEqual((await h.read()).summary,['发票交给前台。']);
	assert.ok((await h.read()).gaps.length);
});

void test('Wiki W04 条件不同的额度可并存，正文末尾另有限制时不发布简写',async t=>{
	const h=await setup(t,({items})=>({...empty(),summary:items.map(i=>({text:i.text,ids:[i.id]}))}));
	for(const [conditions,summary] of [['工作日','付款额度为 10 万。'],['节假日','付款额度为 20 万。']] as const)
		await h.service.createRecord(h.ctx,{scopeType:'workspace',topic:'周报',subject:'周报',conditions,summary});
	await h.service.createRecord(h.ctx,{scopeType:'workspace',topic:'周报',subject:'周报',summary:'统一价格。',body:'统一价格。节假日不适用。'});
	await h.run();
	assert.deepEqual((await h.read()).summary.sort(),['工作日｜付款额度为 10 万。','节假日｜付款额度为 20 万。'].sort());
});

void test('Wiki W23 问题依据和答案独立，更正撤回、冲突与空页均重核',async t=>{
	const q='日期是否已经确认？';
	let blank=false;
	const h=await setup(t,({items})=>blank?empty():({...empty(),summary:items.map(i=>({text:i.text,ids:[i.id]})),gaps:[q,'供应商违约原因是否已经确认？']}));
	const basis=await h.add('周报日期待确定。');
	await h.add('每次附上文档。');
	await h.run();
	assert.deepEqual((await h.read()).gaps,[q]);
	await h.add('周报日期为周一。');
	await h.run();
	assert.deepEqual((await h.read()).gaps,[]);
	const conflict=await h.add('周报日期为周三。');
	await h.run();
	assert.deepEqual((await h.read()).gaps,[q,'条件是否已经确认？']);
	await h.service.forgetRecord(h.ctx,{id:conflict.id,expectedVersion:1});
	await h.run();
	assert.deepEqual((await h.read()).gaps,[]);
	blank=true;
	await h.run(7*86400000);
	assert.deepEqual((await h.read()).gaps,[q]);
	await h.service.forgetRecord(h.ctx,{id:basis.id,expectedVersion:1});
	assert.deepEqual((await h.read()).gaps,[]);
});

void test('Wiki W24 仅明确同分类的两张活页形成索引建议，驳回后不再重复出现',async t=>{
	const h=await setup(t,({items})=>({...empty(),summary:items.map(i=>({text:i.text,ids:[i.id]}))}));
	for(const title of ['出行／火车','出行／轮船']) {
		await h.add('携带证件。',title);await h.add('保留票据。',title);
	}
	await h.run();
	const proposed=async()=> (await h.service.libraryView(h.ctx)).topics.find(p=>p.proposals.length);
	const page=(await proposed())!;
	const {key,edit}=page.proposals[0]!;
	assert.equal(edit.kind,'index');
	const input={id:page.id,version:page.version,edit:{kind:'dismiss' as const,key}};
	const preview=await h.service.editWiki(h.ctx,input);
	await h.service.editWiki(h.ctx,{...input,confirm:preview.confirm});
	await h.run(7*86400000);
	assert.equal(await proposed(),undefined);
});

void test('Wiki W26 问题关联到用户选择的历史任务，不能换主题版本或扩大批次',async t=>{
	const question='日期是否已经确认？';
	const h=await setup(t,({items})=>({...empty(),summary:items.map(i=>({text:i.text,ids:[i.id]})),gaps:[question]}));
	await h.add('周报日期待定。');await h.add('周报发给全组。');await h.run();
	await seedOldTask(h,'fiction','selected','以后周报日期为周五。');
	await seedOldTask(h,'fiction','excluded','以后周报日期为周日。');
	const admin={actor:h.ctx.actor,workspace:h.ctx.workspace};
	const history=async()=>(await h.service.libraryView(admin)).topics.find(t=>t.title==='周报')!.history;
	const {id,version}=await h.read();
	const input={conversationIds:['fiction'],taskIds:['selected'],recipient:R,wiki:{topic:id,version,question}};
	await assert.rejects(h.service.previewHistoryExtraction(admin,{...input,wiki:{...input.wiki,version:version+1}}));
	const p=await h.service.previewHistoryExtraction(admin,input);
	assert.deepEqual(p.available.map(i=>i.taskId),['selected']);
	assert.deepEqual(p.suggestions?.map(i=>i.taskId),['selected']);
	await assert.rejects(h.service.previewHistoryExtraction({...h.ctx,entry:'agent'},input));
	const grant=await h.service.authorizeHistoryExtraction(admin,{token:p.token,confirm:true,recipient:R});
	assert.deepEqual(grant.batch?.wiki,input.wiki);
	assert.equal(await h.service.backgroundEnqueueHistory(admin,grant),1);
	assert.equal((await history())[0]?.batch,grant.id);
	await assert.rejects(h.service.authorizeHistoryExtraction(admin,{token:p.token,confirm:true,recipient:R}));
	await h.service.backgroundDrain();
	assert.ok(!JSON.stringify(h.calls).includes('周日'));
	const links=(await history());
	t.diagnostic(JSON.stringify({history:links.map(j=>[j.status,j.linked.length]),suggested:p.suggestions?.length}));
	assert.equal(links[0]!.linked.length,0);
	assert.equal(links[0]!.solution,undefined);
	assert.equal(links[0]!.conflicts.length,1);
	const pending=await h.service.getRecord(admin,links[0]!.conflicts[0]!);
	assert.equal(pending?.status,'conflict');
	assert.ok(!(await h.read()).members.some(r=>r.id===pending?.id));
	assert.ok((await h.service.libraryView({...admin,entry:'agent'})).topics.every(t=>t.history.length===0));
	const check=new DatabaseSync(h.service.dbPath,{readOnly:true});
	try{assert.equal(check.prepare("SELECT count(*) AS n FROM records WHERE status='conflict'").get()!.n,1);}finally{check.close();}
	assert.equal(p.suggestions?.[0]?.day,'2026-06-03');
	assert.equal(await h.service.backgroundEnqueueHistory(admin,grant),0);
	await h.service.blockSource(admin,{sourceId:pending.sourceIds[0]!});
	assert.equal((await history()).flatMap(v=>v.conflicts).length,0);
});

void test('Wiki W26 仅追溯当前有权读取的历史写入，预览和重放不重复计费',async t=>{
	const question='日期是否已经确认？';
	const h=await setup(t,({items})=>({...empty(),summary:items.map(i=>({text:i.text,ids:[i.id]})),gaps:[question]}));
	await h.add('行程日期待定。','行程');await h.add('行程需要确认。','行程');await h.run();
	await seedOldTask(h,'archive','a1','以后周报列出行程日期。');
	await seedOldTask(h,'archive','a2','以后周报列出行程日期和价格。',{finishedAt:Date.parse('2026-06-05T10:00:00Z')});
	const admin={actor:h.ctx.actor,workspace:h.ctx.workspace};
	const page=async()=>(await h.service.libraryView(admin)).topics.find(p=>p.title==='行程')!;
	const {id,version}=await page();
	const input={conversationIds:['archive'],recipient:R,wiki:{topic:id,version,question}};
	const before=h.calls.length;
	const both=await h.service.previewHistoryExtraction(admin,input);
	assert.deepEqual(both.suggestions?.map(x=>x.day),['2026-06-03','2026-06-05']);
	const first=await h.service.previewHistoryExtraction(admin,{...input,dateStart:'2026-06-03',dateEnd:'2026-06-03'});
	assert.deepEqual(first.available.map(x=>x.taskId),['a1']);assert.equal(h.calls.length,before);
	const grant=await h.service.authorizeHistoryExtraction(admin,{token:first.token,recipient:R,confirm:true});
	assert.equal(await h.service.backgroundEnqueueHistory(admin,grant),1);
	await h.service.backgroundDrain();
	const linked=(await page()).history[0]!;
	t.diagnostic(JSON.stringify({suggested:both.suggestions?.length,approved:first.available.length,status:linked.status,linked:linked.linked.length}));
	assert.equal(linked.linked.length,1);
	const record=await h.service.getRecord(admin,linked.linked[0]!);
	assert.equal(record?.summary,'周报列出行程日期。');
	const cost=h.calls.length;
	const active=await page();
	if(active.version!==version) await assert.rejects(h.service.backgroundEnqueueHistory(admin,grant),/所选问题或依据已经改变/u);
	else assert.equal(await h.service.backgroundEnqueueHistory(admin,grant),0);
	await h.service.backgroundDrain();assert.equal(h.calls.length,cost);
	await h.service.forgetRecord(admin,{id:record.id,expectedVersion:record.version});
	assert.deepEqual((await page()).history[0]?.linked,[]);
	const again=await h.service.previewHistoryExtraction(admin,{...input,wiki:{...input.wiki,version:(await page()).version},taskIds:['a1']});
	assert.equal(again.available.length,0);
});

void test('Wiki W07 W29 七种用途的明示重建与相同请求合并',async t=>{
	const h=await setup(t,({items})=>({...empty(),summary:items.map(i=>({text:i.text,ids:[i.id]}))}));
	await h.add('未决定执行日期。');await h.add('方案试运行后未复验。');
	await h.run();
	const rebuild=async()=>{
		const {id}=await h.read();
		await h.service.backgroundEnqueueConsolidation(h.ctx,{topic:'周报',topicId:id,scopeType:'workspace'});
	};
	for(const purpose of [...wikiStrategies.slice(1),'general' as const]) {
		const page=await h.read(),before=h.sent.length;
		const input={id:page.id,version:page.version,edit:{kind:'purpose' as const,purpose}};
		const preview=await h.service.editWiki(h.ctx,input);
		await h.service.editWiki(h.ctx,{...input,confirm:preview.confirm});
		assert.equal(h.sent.length,before);
		assert.equal((await h.read()).written,page.written);
		await rebuild();await rebuild();await h.run();
		assert.equal(h.sent.length,before+1);
		const packet=h.sent.at(-1) as unknown as {purpose:string;structure:string};
		assert.equal(packet.purpose,purpose);
		assert.equal(packet.structure,writingGuides[purpose]);
		assert.equal((await h.read()).written,purpose);
		assert.deepEqual((await h.read()).states.map(s=>s.kind),['未决','未决']);
	}
	await rebuild();await h.run();
	assert.equal(h.sent.length,8);
});

void test('Wiki W29 未决、提案、预计、复验和条件不混用',()=>{
	for(const [text,kind] of [['未决定执行日期。','未决'],['提案选用白色。','备选方案'],['预计周五交付。','预计'],
		['更换以后尚未复验。','未决'],['新环境复验通过。','复验通过'],['如果已完成则发票。',undefined],
		['已经决定选用白色。','决定'],['曾经决定选用绿色。',undefined]] as const) assert.equal(factState(text),kind);
});

for(const num of [4,5])void test('Wiki W22 共享三页仍只计独立任务 '+num,async t=>{
	const h=await setup(t,({items})=>({...empty(),summary:items.slice(0,2).map(c=>({text:c.text,ids:[c.id]}))}));
	const ids=[];
	for(let i=1;i<=num;i++){
		const text='周报按照条款 '+i+' 复核。';
		await seedOldTask(h,'conv-'+i,'task-'+i,text);
		const src=await h.service.createSource(h.ctx,{kind:'message',conversationId:'conv-'+i,taskId:'task-'+i});
		const {record}=await h.service.createRecord(h.ctx,{scopeType:'workspace',topic:'周报',subject:'周报',summary:text,
			sourceIds:[src.id],evidenceKind:'unverified',confirmations:{scopeExpansion:true}});
		ids.push(record.id);
	}
	for(const topic of ['管理','升级']){
		await h.add(topic+'说明。',topic);
		const target=(await h.service.libraryView(h.ctx)).topics.find(p=>p.title===topic)!;
		const page=await h.read();
		const input={id:page.id,version:page.version,edit:{kind:'share' as const,target:target.id,record:ids[0]!}};
		await h.service.editWiki(h.ctx,{...input,confirm:(await h.service.editWiki(h.ctx,input)).confirm});
	}
	await h.run(600000);
	const db=new DatabaseSync(h.service.dbPath,{readOnly:true});
	try{
		const tasks=db.prepare('SELECT count(distinct task_id) n FROM maintenance_changes').get()!.n;
		assert.equal(tasks,num);
		const start=h.sent.length;
		await h.run(86400000-600001);
		assert.equal(h.sent.length,start);
		await h.run(1);
		const daily=h.sent.length-start;
		if(num===4){
			assert.equal(daily,0);
			await h.run(6*86400000-1);assert.equal(h.sent.length,start);
			await h.run(1);
		}else assert.equal(daily,3);
		assert.equal(h.sent.length,start+3);
		assert.ok(Number(db.prepare("SELECT through_seq FROM checkpoints WHERE scope_type='workspace'").get()!.through_seq)>0);
		await h.run(7*86400000);
		assert.equal(h.sent.length,start+3);
		t.diagnostic(JSON.stringify({tasks,start,daily,periodic:h.sent.length-start}));
	}finally{db.close();}
});

for(const mode of ['success','empty','failure','cancel','revoke'] as const)
void test('Wiki W07 W11 W25 第二包送达后切换用途、取消或撤权，旧结果晚到 '+mode,async t=>{
	let now=Date.UTC(2026,5,10),sends=0;
	let resolve!:()=>void,resume!:()=>void;
	const blocked=new Promise<void>(r=>resolve=r);
	const continuation=new Promise<void>(r=>resume=r);
	const h=await harness(t,{consolidate:true,now:()=>now,send:async req=>{
		await req.onDispatch!(ADDRESS,0);
		if(req.system!==WIKI_SYSTEM_PROMPT)return result(req);
		const {items}=payloadOf(req) as Packet;
		if(++sends===2){
			resolve();await continuation;
			if(mode==='failure')throw new Error('timeout');
			if(mode==='empty')return json(empty());
		}
		return json({...empty(),summary:items.slice(0,1).map(i=>({text:i.text,ids:[i.id]}))});
	}});
	const records=[];
	for(let i=0;i<41;i++)records.push((await h.service.createRecord(h.ctx,
		{summary:'展览安排 '+i+'。',scopeType:'workspace',subject:'展览',topic:'展览'})).record);
	const {makeService}=await import('./fixtures');
	const peer=makeService(t,h.vault,{now:()=>now});
	const db=new DatabaseSync(h.service.dbPath,{readOnly:true});
	try{
		now+=600001;const work=h.service.backgroundDrain();
		await blocked;
		const topic=(await peer.libraryView(h.ctx)).topics[0]!;
		const job=db.prepare("SELECT id FROM background_jobs WHERE kind='wiki' AND status='running'").get()!;
		try{
			if(mode==='revoke')await peer.disableRecord(h.ctx,{id:records[0]!.id,expectedVersion:1});
			else if(mode==='cancel')assert.equal(await peer.backgroundCancel(String(job.id),h.ctx),true);
			else{
				const change={id:topic.id,version:topic.version,edit:{kind:'purpose' as const,purpose:'progress'}};
				await peer.editWiki(h.ctx,{...change,confirm:(await peer.editWiki(h.ctx,change)).confirm});
			}
		}finally{resume();}
		await work;
		const stale=db.prepare('SELECT status,error FROM background_jobs WHERE id=?').get(String(job.id))!;
		t.diagnostic(JSON.stringify({mode,stale,sends,drafts:db.prepare("SELECT status,content IS NOT NULL AS content FROM derived_items WHERE kind='wiki-build'").all()}));
		assert.notEqual(stale.status,'success');
		assert.equal(db.prepare("SELECT count(*) n FROM derived_items WHERE kind='wiki-build' AND content IS NOT NULL").get()!.n,0);
		assert.equal((await peer.libraryView(h.ctx)).topics[0]!.page,null);
		assert.equal(sends,2);
		if(mode!=='cancel'){
			await h.service.backgroundEnqueueConsolidation(h.ctx,{scopeType:'workspace',topicId:topic.id,topic:'展览'});
			now+=600001;await h.service.backgroundDrain();
			const refreshed=(await peer.libraryView(h.ctx)).topics[0]!;
			assert.equal(refreshed.members.length,mode==='revoke'?40:41);
			assert.equal(refreshed.written,mode==='revoke'?'general':'progress');
		}
		t.diagnostic(JSON.stringify({mode,stale,sends}));
	}finally{db.close();resume();}
});

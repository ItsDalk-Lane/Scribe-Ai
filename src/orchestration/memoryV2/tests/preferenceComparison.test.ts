import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { ownerContext, tempDirectory, workspaceObject } from './fixtures';
import { ADDRESS, BELIEF, CHAT, commitTask, harness, payloadOf, R, response } from './s5Fix2Harness';
import type { MemoryV2QuickEmbedder } from '../quickTypes';
import { REPHRASE_SYSTEM_PROMPT, SCREEN_SYSTEM_PROMPT, EQUIVALENCE_SYSTEM_PROMPT, parseBackgroundOutput, validateBackgroundInput, type BackgroundCandidate, type Preference } from '../backgroundContract';
import { cursorFor, resolveCursor } from '../backgroundProgress';
import { preferenceShapeOf } from '../habits';
import { userProof } from '../backgroundGrounding';
import { originalStatement } from '../backgroundEvidence';

const poster={context:'制作海报时',action:'把主标题居中'};
const print={context:'设计招贴时',action:'把大标题放在正中央'};
const layout={context:'排版宣传画时',action:'将题头放在中间'};
const feedback=(p:Preference)=>p.context+p.action+'，我很喜欢。';
const same={relation:'same',forward:true,backward:true};
const different={relation:'different',forward:false,backward:false};
const packet={candidate:print,options:[{id:'P1',...poster}]};

async function fixture(t:TestContext,embedder?:MemoryV2QuickEmbedder) {
	const deny=new Set<string>();
	const device='b'.repeat(64);
	const extracts=new Map<string,Preference|null|undefined>();
	const conditions=new Map<string,string>();
	const subjects=new Map<string,string>();
	const topics=new Map<string,string>();
	const summaries=new Map<string,string>();
	const compare: {answer?:(items:typeof packet.options)=>unknown; waiting?:()=>Promise<void>; before?:()=>void}={};
	const requests:unknown[]=[];
	const rephrases:unknown[]=[];
	const rewrite:{answer?:unknown;waiting?:()=>Promise<void>}={};
	const screen:{before?:()=>void;waiting?:()=>Promise<void>;truncated?:boolean}={};
	const screens:{context:string;scenes:Record<string,string>}[]=[];
	const h=await harness(t,{embedder,now:()=>Date.parse('2026-06-03T10:01:00Z'),deviceBinding:device,verifyWorkspace:()=>true,
		authorizeSource:ref=>({allowed:!deny.has(ref.taskId??'')}),
		send:async req=>{
			const comparison = [REPHRASE_SYSTEM_PROMPT, SCREEN_SYSTEM_PROMPT, EQUIVALENCE_SYSTEM_PROMPT].includes(req.system ?? '');
			if(comparison) assert.equal(req.reasoningPreference,'off');
			const input=payloadOf(req);
			if(req.system===REPHRASE_SYSTEM_PROMPT) {
				await req.onTransmission?.(ADDRESS);
				await req.onDispatch?.(ADDRESS,0);
				assert.equal(req.model,R.model);
				assert.deepEqual(req.tools,[]);
				rephrases.push(input);
				await rewrite.waiting?.();
				return response(JSON.stringify(rewrite.answer??{zh:poster,en:english}));
			}
			if(req.system===SCREEN_SYSTEM_PROMPT) {
				screen.before?.();
				await req.onTransmission?.(ADDRESS);
				await req.onDispatch?.(ADDRESS,0);
				assert.equal(req.model,R.model);
				assert.deepEqual(req.tools,[]);
				const data=input as typeof screens[number];
				screens.push(data);
				await screen.waiting?.();
				const keep:string[]=[],drop:string[]=[];
				for(const [id,context] of Object.entries(data.scenes)) (context===poster.context?keep:drop).push(id);
				return response(JSON.stringify({keep,drop}),screen.truncated?'limit':'end');
			}
			if(req.system===EQUIVALENCE_SYSTEM_PROMPT) {
				compare.before?.();
				await req.onTransmission?.(ADDRESS);
				await req.onDispatch?.(ADDRESS,0);
				assert.equal(req.model,R.model);
				assert.deepEqual(req.tools,[]);
				requests.push(input);
				await compare.waiting?.();
				const options=input.options as typeof packet.options;
				const out=compare.answer?.(options)??{pairs:options.map(({id})=>({id,...same}))};
				return response(JSON.stringify(out));
			}
			await req.onDispatch?.(ADDRESS,0);
			if(input.items) return response(JSON.stringify(input.evidence?{proposals:[]}:{summary:[],timeline:[],links:[],gaps:[]}));
			const text=(input.evidence as {text:string;kind:string}[]).find(e=>e.kind==='user')!.text;
			const preference=extracts.get(text);
			const subject=subjects.get(text) ?? preference?.context ?? text.slice(0,4);
			return response(JSON.stringify({candidates:[{...BELIEF,quote:text,summary:summaries.get(text)??text,subject,topic:topics.get(text)??subject,when:conditions.get(text)??subject,preference}]}));
		}});
	const place=async()=>ownerContext({entry:'agent',workspace:workspaceObject(await tempDirectory(t),device)});
	const [a,b,c,d]=await Promise.all([place(),place(),place(),place()]);
	const give=async(ctx:typeof a,id:string,p:Preference|null|undefined,text=p?feedback(p):'',refs:{path:string}[]=[])=>{
		extracts.set(text,p);
		await commitTask(h,{workspace:ctx.workspace,id,taskId:id,instruction:text,extra:{refs}});
		return h.service.backgroundDrain();
	};
	return {a,b,c,d,give,compare,screen,screens,rephrases,rewrite,s:h.service,h,requests,deny,conditions,subjects,topics,summaries};
}

void test('A08 A09 本人肯定被改述且主题不是原词时，只使用完整引文和核实过的场景',async t=>{
	const {a,b,c,give,s,requests,summaries,subjects,topics,conditions}=await fixture(t);
	const pref={context:'给初学者解释概念时',action:'先举例再给定义'};
	const quote=feedback(pref),summary=quote.replace('我很喜欢','用户很喜欢'),topic='举例与定义的顺序';
	const subject=pref.context.slice(0,-1);
	const candidate:BackgroundCandidate={...BELIEF,kind:'belief',subject,topic,when:pref.context,summary,quote,preference:pref};
	const restore=(change:Partial<BackgroundCandidate>,text=quote)=>originalStatement(
		{...candidate,...change},[{id:'U1',kind:'user',text,at:'2026-06-03'}]);
	assert.equal(restore({}).summary,quote);
	assert.equal(restore({}).topic,pref.context);
	const reported={subject:'用户',topic:subject,summary:'用户喜欢'+pref.action+'的解释方式'};
	assert.equal(restore(reported).summary,quote);
	assert.equal(restore(reported).subject,pref.context);
	for(const change of [{preference:null},{when:'给初学者'},{subject:'同事'},{topic:'技术文档'},
		{summary:'用户喜欢先举例的解释方式'},{summary:'用户喜欢'+pref.action+'的项目方式'},
		{summary:'用户不喜欢'+pref.action+'的解释方式'},{summary:'用户喜欢'+pref.action+'，仅限本次'}]) {
		assert.equal(restore({...reported,...change}).summary,change.summary??reported.summary);
	}
	for(const lead of ['青瓷项目','同事说','请帮我','本次']) {
		assert.equal(restore({...reported,quote:lead+quote},lead+quote).summary,reported.summary);
	}
	for(const change of [{preference:null},{subject:'另一个对象'},{when:'给初学者'},{preference:{...pref,action:'先举例'}},
		{summary:summary.replace('先举例再给定义','先给定义再举例')},{summary:summary.replace('很喜欢','不喜欢')}]) {
		assert.equal(restore(change).summary,change.summary??summary);
	}
	for(const lead of ['青瓷项目','同事说','请帮我','本次']) {
		assert.equal(restore({quote:lead+quote,summary:lead+summary},lead+quote).summary,lead+summary);
	}
	topics.set(quote,topic);summaries.set(quote,summary);subjects.set(quote,subject);conditions.set(quote,pref.context);
	await give(a,'reworded',pref);
	assert.deepEqual((await s.listRecords(a)).map(r=>[r.summary,r.conditions]),[[quote,pref.context]]);
	assert.deepEqual((await s.libraryView(a)).candidates.map(p=>p.supports),[1]);
	assert.deepEqual(await s.listRules(c),[]);
	assert.deepEqual(await s.listRecords(b),[]);
	assert.deepEqual(requests,[]);
});

void test('A08 A09 摘要把本人肯定移到做法前，场景与做法均须逐字相符',async t=>{
	const {a,b,c,give,s,summaries,subjects,topics,conditions}=await fixture(t);
	const pref={context:'面向新手讲解概念时',action:'先展示实例再说明定义'};
	const quote=feedback(pref),summary=pref.context+'，偏好'+pref.action+'。',subject=pref.context.slice(0,-1);
	const candidate:BackgroundCandidate={...BELIEF,kind:'belief',subject,topic:pref.action,when:pref.context,summary,quote,preference:pref};
	const restore=(change:Partial<BackgroundCandidate>,text=quote)=>originalStatement(
		{...candidate,...change},[{id:'U1',kind:'user',text,at:'2026-06-03'}]);
	assert.equal(restore({}).summary,quote);
	const leading='用户偏好'+pref.context+pref.action+'。';
	assert.equal(restore({summary:leading}).summary,quote);
	for(const invalid of [leading.replace('偏好','不偏好'),leading.replace('面向新手','给专家'),leading+'只限项目']) {
		assert.equal(restore({summary:invalid}).summary,invalid);
	}
	for(const change of [{preference:null},{subject:'同事'},{topic:'青瓷项目'},{when:'面向新手'},
		{summary:summary.replace('偏好','不偏好')},{summary:summary.replace('新手','专家')},
		{summary:summary+'只在本次'},{summary:summary.replace(pref.action,'先说明定义再展示实例')}]) {
		assert.equal(restore(change).summary,change.summary??summary);
	}
	for(const lead of ['青瓷项目','同事说','请帮我','仅本次']) {
		assert.equal(restore({quote:lead+quote},lead+quote).summary,summary);
	}
	topics.set(quote,pref.action);summaries.set(quote,summary);subjects.set(quote,subject);conditions.set(quote,pref.context);
	await give(a,'reordered',pref);
	assert.deepEqual((await s.listRecords(a)).map(r=>[r.summary,r.conditions]),[[quote,pref.context]]);
	assert.deepEqual((await s.libraryView(a)).candidates.map(p=>p.supports),[1]);
	assert.deepEqual(await s.listRules(c),[]);
	assert.deepEqual(await s.listRecords(b),[]);
});

void test('A08 A09 摘要只漏掉句末肯定时以完整原话入档，缺少个人标记、场景或例外时不能补推',async t=>{
	const {a,b,c,give,s,requests,summaries}=await fixture(t);
	const pref={context:'整理剪报时',action:'保留各段原有标题'};
	const quote=feedback(pref), summary=pref.context+pref.action;
	const candidate:BackgroundCandidate={...BELIEF,kind:'belief',subject:pref.context,topic:pref.context,when:pref.context,quote,summary,preference:pref};
	const restore=(change:Partial<BackgroundCandidate>,text=quote)=>originalStatement({...candidate,...change},[{id:'U1',kind:'user',text,at:'2026-06-03'}]);
	assert.equal(restore({}).summary,quote);
	assert.equal(restore({summary:summary+'。'}).summary,quote);
	for(const change of [{preference:null},{quote:summary},{preference:{...pref,action:'保留各段'}},{summary:pref.action},
		{summary:pref.context+'删除各段原有标题'}]) assert.equal(restore(change).summary,change.summary??summary);
	for(const text of ['仅限竹简项目'+quote,'同事说：'+quote,quote.replace('我很喜欢','我不喜欢'),quote.replace('，我','，内部版除外，我')]) {
		const short=text.split('，')[0]!;
		assert.equal(restore({quote:text,summary:short},text).summary,short);
	}
	summaries.set(quote,summary);
	await give(a,'clipping',pref);
	assert.deepEqual((await s.listRecords(a)).map(r=>[r.summary,r.status]),[[quote,'active']]);
	assert.deepEqual((await s.libraryView(a)).candidates.map(p=>p.supports),[1]);
	const local='竹简项目'+quote;
	summaries.set(local,'竹简项目'+summary);
	await give(b,'specific',pref,local);
	assert.deepEqual((await s.libraryView(b)).candidates,[]);
	assert.deepEqual(await s.listRules(c),[]);
	assert.deepEqual(await s.listRecords(c),[]);
	assert.deepEqual(requests,[]);
});

void test('A08 A19 未知领域的个人反馈只有短片段参加双向判定，第三处只加载铁律，任意一处撤权立即失效',async t=>{
	const {a,b,c,give,s,requests,deny}=await fixture(t);
	await give(a,'left',poster);
	assert.deepEqual((await s.libraryView(a)).candidates.map(c=>c.supports),[1]);
	assert.deepEqual(requests,[]);
	await give(b,'right',print);
	assert.deepEqual(requests,[packet]);
	const [rule]=await s.listRules(c);
	assert.ok(rule?.text.startsWith(feedback(poster)));
	assert.equal((JSON.parse(rule!.evidence) as string[]).length,2);
	assert.deepEqual(await s.listRecords(c),[]);
	assert.deepEqual((await s.listRecords(a)).map(r=>r.summary),[feedback(poster)]);
	assert.deepEqual((await s.listRecords(b)).map(r=>r.summary),[feedback(print)]);
	const ctx={...c,conversationId:'read',taskId:'third',targetVersion:'v',recipient:CHAT};
	const instruction='制作海报';
	const grant=await s.captureGrant(ctx,{request:{conversationId:'read',instruction,refs:[]},
		entry:'agent',capturedBy:'submit',recipient:CHAT,workspace:c.workspace,taskId:'third',targetVersion:'v'});
	const input={grant,instruction,readAvailable:true,queryAvailable:true};
	const first=await s.quickPrepare(ctx,input);
	assert.deepEqual(first.residentCards.map(c=>c.text),[rule!.text]);
	assert.deepEqual(first.recallCards,[]);
	deny.add('right');
	assert.equal((await s.quickValidate(ctx,{...input,selection:first.selection!})).valid,false);
	assert.equal((await s.quickPrepare(ctx,input)).residentCards.length,0);
});

for(const [label,p] of [
	['项目',{...print,context:'青岚项目设计招贴时'}],
	['团队',{...print,context:'青岚团队设计招贴时'}],
	['英文项目',{...print,context:'For this project'}],
	['带路径',{...print,context:'为Private/Brief.md设计招贴时'}],
	['工作区',{...print,context:'青岚工作区设计招贴时'}],
] as const) void test('A09 模型误标个人也不能外发或晋升 '+label,async t=>{
	const {a,b,c,give,requests,s}=await fixture(t);
	await give(a,'first',poster);
	await give(b,'second',p);
	assert.deepEqual(requests,[]);
	assert.deepEqual(await s.listRules(c),[]);
	assert.deepEqual((await s.libraryView(b)).candidates,[]);
});

for(const [label,answer] of [
	['不同受众',different],['不确定',{...different,relation:'uncertain'}],['仅单向',{...same,backward:false}],
	['伪造编号',{...same,id:'P9'}],['越权增加正文',{...same,text:'替换内容'}],['相反做法',{...different,relation:'opposite'}],
] as const) void test('A09 不能按字面相近或模型越权输出合并 '+label,async t=>{
	const {a,b,c,give,s,compare,requests}=await fixture(t);
	await give(a,'first',poster);
	compare.answer=()=>({pairs:[{id:'P1',...answer}]});
	await give(b,'second',{...poster,context:'制作儿童海报时'});
	assert.equal(requests.length,1);
	assert.deepEqual(await s.listRules(c),[]);
	assert.deepEqual((await s.listRecords(b)).map(r=>r.status),['active']);
});

void test('A08 A09 不通过中间表述传递等价关系，删除后不能换一种说法复活',async t=>{
	const {a,b,c,d,give,s,compare}=await fixture(t);
	await give(a,'one',poster);
	await give(b,'two',print);
	const [rule]=await s.listRules(c);
	assert.ok(rule);
	compare.answer=opts=>({pairs:opts.map(({id,context})=>({id,...(context===print.context?same:different)}))});
	await give(c,'three',layout);
	assert.deepEqual(await s.listRules(c),[rule]);
	await s.changeRule(c,{...rule,deleted:true});
	compare.answer=undefined;
	await give(d,'four',layout);
	await give(d,'five',layout);
	assert.deepEqual((await s.listRules(a)).map(r=>[r.id,r.deleted]),[[rule.id,1]]);
});

void test('A08 同一份稿件的两次同义反馈不晋升',async t=>{
	const {a,b,c,give,s}=await fixture(t);
	const refs=[{path:'虚构同稿.md'}];
	await give(a,'first',poster,feedback(poster),refs);
	await give(b,'second',print,feedback(print),refs);
	assert.deepEqual(await s.listRules(c),[]);
	assert.equal((await s.libraryView(a)).candidates[0]?.supports,1);
});

for(const moment of ['选材','发送前','等待时']) void test('A09 A20 比较'+moment+'撤回旧证据，不能沿用原结果',async t=>{
	const {a,b,c,give,s,compare,deny,requests}=await fixture(t);
	await give(a,'first',poster);
	if(moment==='选材') deny.add('first');
	if(moment==='发送前') compare.before=()=>deny.add('first');
	if(moment==='等待时') compare.waiting=async()=>{deny.add('first');};
	await give(b,'second',print);
	assert.equal(requests.length,moment==='等待时'?1:0);
	assert.deepEqual(await s.listRules(c),[]);
});

void test('A09 A20 提案区间不得吞掉限制、否定或数字，恢复游标无明文，响应拒绝重复键与伪造字段',()=>{
	for(const text of ['仅供本组'+feedback(poster),feedback(poster).replace('把','不要把'),feedback(poster).replace('，','，除非在室内，')])
		assert.equal(preferenceShapeOf(text,poster),undefined);
	const quote=feedback(poster);
	const evidence=[{id:'U1',kind:'user' as const,at:'2026-06-03',text:quote}];
	const c:BackgroundCandidate={...BELIEF,kind:'belief',subject:poster.context,topic:poster.context,when:'',quote,summary:quote,preference:poster};
	const cursor=cursorFor([c],evidence);
	assert.ok(!JSON.stringify(cursor).includes(poster.action));
	assert.deepEqual(resolveCursor(cursor,evidence)?.candidates,[c]);
	assert.ok(!validateBackgroundInput('equivalence',{...packet,workspace:'青岚'}).ok);
	assert.ok(!validateBackgroundInput('equivalence',{...packet,options:[...packet.options,...packet.options]}).ok);
	assert.ok(!parseBackgroundOutput('equivalence','{"pairs":[],"pairs":[]}').ok);
	assert.ok(!parseBackgroundOutput('equivalence',JSON.stringify({pairs:[{id:'P1',...same},{id:'P1',...same}]})).ok);
});

void test('A08 跨语言表达同一菜谱偏好，使用模型判断，不要求动作词命中词表',async t=>{
	const {a,b,c,give,requests,s}=await fixture(t);
	await give(a,'left',{context:'编写菜谱时',action:'按用量从多到少列出食材'});
	await give(b,'right',{context:'recipes',action:'list ingredients in descending order of quantity'},
		'I prefer recipes list ingredients in descending order of quantity.');
	assert.equal(requests.length,1);
	assert.equal((await s.listRules(c)).length,1);
});

void test('A08 A20 五项比较只返回一项时，即使该项双向成立也不能据此晋升或扩大重发范围',async t=>{
	const {a,b,c,give,requests,s,compare}=await fixture(t);
	compare.answer=items=>({pairs:items.map(({id})=>({id,...different}))});
	await give(a,'title',poster);
	for(let i=0;i<4;i++) await give(a,'other'+i,{context:'收录第'+i+'种乐谱时',action:'注明调性'});
	requests.length=0;
	compare.answer=items=>({pairs:[{id:items.find(p=>p.context===poster.context)!.id,...same}]});
	await give(b,'second',print);
	assert.equal(requests.length,1);
	assert.equal((requests[0] as typeof packet).options.length,5);
	assert.deepEqual(await s.listRules(c),[]);
	assert.deepEqual(await s.listRecords(c),[]);
	assert.deepEqual((await s.listRecords(b)).map(r=>r.summary),[feedback(print)]);
});

void test('A09 同义判定不覆盖否定、数量、例外，也不能丢弃受众和末尾限定',async t=>{
	const {a,b,c,d,give,requests,s}=await fixture(t);
	await give(a,'left',poster);
	await give(b,'reverse',{context:poster.context,action:'不要把主标题居中'});
	await give(c,'number',{context:poster.context,action:'把主标题居中并保留2行'});
	await give(d,'exception',{context:poster.context,action:'把主标题居中，除非是内部版'});
	assert.equal(requests.length,3);
	assert.deepEqual(await s.listRules(c),[]);
	assert.equal(preferenceShapeOf('给学生'+feedback(poster),poster),undefined);
	assert.equal(preferenceShapeOf(feedback(poster),{...poster,action:'把主标题居中，我很喜欢'}),undefined);
});

void test('A09 明示的空提案不能绕过双向判断',async t=>{
	const {a,b,c,give,requests,s}=await fixture(t);
	await give(a,'left',null,'写周报时先写结论，再列过程，这样更清楚，我很喜欢。');
	await give(b,'right',null,'每周工作汇报把最终结果放在开头，随后交代经过，读起来很棒。');
	assert.deepEqual(requests,[]);
	assert.deepEqual(await s.listRules(c),[]);
});

void test('A20 等待等价判定时用户更正旧来源，迟到建议不能为旧版本增加证据',async t=>{
	const {a,b,c,give,s,compare,requests}=await fixture(t);
	await give(a,'first',poster);
	const [record]=await s.listRecords(a);
	compare.waiting=async()=>{
		await s.correctRecord(a,{id:record!.id,expectedVersion:record!.version,summary:'旧说法有误，海报根据版面调整。'});
	};
	await give(b,'second',print);
	assert.equal(requests.length,1);
	assert.deepEqual(await s.listRules(c),[]);
	assert.equal((await s.listRecords(a))[0]?.summary,'旧说法有误，海报根据版面调整。');
});

void test('A20 人工删除优先于模型等待中的同义反馈',async t=>{
	const {a,b,c,give,s,compare,requests}=await fixture(t);
	await give(a,'first',poster);
	await give(b,'second',print);
	const [rule]=await s.listRules(c);
	assert.ok(rule);
	compare.waiting=async()=>{await s.changeRule(c,{...rule,deleted:true});};
	await give(c,'third',layout);
	assert.equal(requests.length,2);
	assert.deepEqual((await s.listRules(c)).map(row=>[row.id,row.deleted]),[[rule.id,1]]);
});

void test('A08 A09 即使符合原来的周报词表，模型不确定时也不能靠词表晋升',async t=>{
	const {a,b,c,give,s,compare,requests}=await fixture(t);
	await give(a,'weekly',{context:'写周报时',action:'先写结论，再列过程'});
	compare.answer=()=>({pairs:[{id:'P1',...different,relation:'uncertain'}]});
	await give(b,'recap',{context:'每周工作汇报',action:'把最终结果放在开头，随后交代经过'});
	assert.equal(requests.length,1);
	assert.deepEqual(await s.listRules(c),[]);
	assert.deepEqual((await s.libraryView(a)).candidates.map(x=>x.supports),[1]);
	assert.deepEqual((await s.libraryView(b)).candidates.map(x=>x.supports),[1]);
});

void test('A09 旧格式未标个人片段的反馈不能靠预置场景同义词晋升',async t=>{
	const {a,b,c,give,s,requests}=await fixture(t);
	await give(a,'weekly',undefined,'写周报时先写结论，再列过程，我很喜欢。');
	await give(b,'recap',undefined,'每周工作汇报把最终结果放在开头，随后交代经过，我很喜欢。');
	assert.deepEqual(requests,[]);
	assert.deepEqual(await s.listRules(c),[]);
	assert.equal((await s.libraryView(b)).candidates[0]?.supports,1);
});

const english={context:'When designing posters,',action:'centering the main title'};
const original='When designing posters, I prefer centering the main title.';

async function many(t:TestContext,embedder?:MemoryV2QuickEmbedder) {
	const f=await fixture(t,embedder);
	f.compare.answer=opts=>({pairs:opts.map(({id})=>({id,...different}))});
	await f.give(f.a,'poster',poster);
	for(let i=0;i<12;i++) await f.give(f.a,'seed'+i,{context:'收录第'+i+'种乐谱时',action:'注明调性'});
	f.rephrases.length=0;
	f.requests.length=0;
	f.screens.length=0;
	f.compare.answer=options=>({pairs:options.map(o=>({id:o.id,...(o.context===poster.context?same:different)}))});
	return f;
}

void test('A08 A19 无共同用词的跨语言反馈先筛场景再双向比较，同文重复不再派发，撤权时不复用',async t=>{
	const {a,b,c,d,give,requests,screens,s,deny}=await many(t);
	await give(b,'next',english,original);
	assert.equal(screens.length,1);
	assert.deepEqual(Object.keys(screens[0]!).sort(),['context','scenes']);
	assert.ok(!JSON.stringify(screens).includes(poster.action));
	assert.ok(!JSON.stringify(screens).includes(english.action));
	assert.deepEqual(requests,[{...packet,candidate:english}]);
	const proofCount=async()=> (JSON.parse((await s.listRules(a))[0]!.evidence) as string[]).length;
	assert.equal(await proofCount(),2);
	await give(c,'repeat',english,original);
	assert.equal(await proofCount(),3);
	deny.add('poster');
	await give(d,'blocked',english,original);
	assert.equal(screens.length,1);
	assert.equal(requests.length,1);
	assert.deepEqual((await s.libraryView(d)).candidates,[]);
	assert.equal(await proofCount(),3);
	assert.deepEqual((await s.libraryView(d)).sheet.rules,[]);
});

void test('A09 偏好引导语可在两段之间，不得省略否定、范围或例外',()=>{
	assert.ok(preferenceShapeOf(original,english));
	const phrase={context:'posters',action:'the main title centered'};
	assert.ok(preferenceShapeOf('I prefer posters with the main title centered.',phrase));
	assert.equal(preferenceShapeOf('I prefer posters without the main title centered.',phrase),undefined);
	assert.equal(preferenceShapeOf('I prefer posters without the main title centered.',{...phrase,action:'out the main title centered'}),undefined);
	assert.equal(preferenceShapeOf('I prefer posters for this project with the main title centered.',phrase),undefined);
	for(const gap of ['I prefer not','I prefer only','for this project I prefer','I prefer except when printing'])
		assert.equal(preferenceShapeOf(original.replace('I prefer',gap),english),undefined);
});

for(const when of ['发送前','等待时']) void test('A09 A20 场景筛选'+when+'撤权，不派发受限做法也不晋升',async t=>{
	const {b,c,give,screen,requests,deny,screens,s}=await many(t);
	if(when==='发送前') screen.before=()=>deny.add('poster');
	else screen.waiting=async()=>{deny.add('poster');};
	await give(b,'revoked',english,original);
	assert.equal(screens.length,when==='发送前'?0:1);
	assert.deepEqual(requests,[]);
	assert.deepEqual(await s.listRules(c),[]);
});

void test('A03 A08 筛选回答被截断时即使可解析也整包退回分批比较，保留最后一包',async t=>{
	const {b,c,give,screen,requests,screens,s}=await many(t);
	screen.truncated=true;
	await give(b,'fallback',english,original);
	assert.equal(screens.length,1);
	assert.deepEqual((requests as (typeof packet)[]).map(p=>p.options.length),[12,1]);
	assert.equal((await s.listRules(c)).length,1);
});

// 虚构本地编码器故意让英文原句只接近一组无关项，检索改写才找回海报。
function localVectors() {
	const calls:string[][]=[];
	const controls:{available:boolean;during?:()=>Promise<void>}={available:true};
	const embedder:MemoryV2QuickEmbedder={
		isolated:true,identity:()=>'test-local',dimensions:()=>3,available:()=>controls.available,
		embed:async texts=>{
			calls.push(texts);
			await controls.during?.();
			return texts.map(text=>new Float32Array(
				/海报|主标题|宣传画|题头/u.test(text)?[1,0,0]
					:/posters|main title|第3种/iu.test(text)?[0,1,0]:[0,0,1]));
		},
	};
	return {calls,controls,embedder};
}

void test('A05 A08 A19 仅当前提案参与改写，召回结果要比较原话，不得把模型改写入档或当证据',async t=>{
	const {embedder,calls}=localVectors();
	const {a,b,c,s,give,requests,screens,rephrases}=await many(t,embedder);
	calls.length=0;
	await give(b,'new-language',english,original);
	assert.deepEqual(screens,[]);
	assert.deepEqual(rephrases,[{candidate:english}]);
	assert.equal(requests.length,1);
	const data=requests[0] as typeof packet;
	assert.deepEqual(data.candidate,english);
	assert.deepEqual(data.options.map(o=>o.context).sort(),[poster.context,'收录第3种乐谱时'].sort());
	assert.ok(calls.flat().includes(poster.context+' '+poster.action));
	assert.deepEqual((await s.listRecords(b)).map(r=>r.summary),[original]);
	assert.equal((await s.listRules(c)).length,1);
	assert.deepEqual(await s.listRecords(c),[]);
	assert.equal((await s.listRecords(a)).length,13);
	const count=calls.length;
	await give(c,'repeat-language',english,original);
	assert.equal(requests.length,1);
	assert.equal(rephrases.length,1);
	assert.ok(!calls.slice(count).flat().includes(poster.action));
});

void test('A08 A09 相似度不能直接晋升。项目记录、失权来源和无关档案不能加入偏好索引',async t=>{
	const {embedder,calls}=localVectors();
	const {a,b,c,d,give,deny,requests,s,rephrases,compare}=await many(t,embedder);
	const project={context:'青瓷项目排版宣传画时',action:'将题头放在中间'};
	await give(d,'project',project);
	assert.equal(rephrases.length,0);
	assert.equal(requests.length,0);
	deny.add('seed7');
	calls.length=0;
	compare.answer=options=>({pairs:options.map(o=>({id:o.id,...different}))});
	await give(b,'unrelated',layout);
	assert.deepEqual(rephrases,[]);
	assert.equal(requests.length,1);
	assert.deepEqual((requests[0] as typeof packet).options,[{id:'P1',...poster}]);
	assert.ok(!calls.flat().filter(x=>!x.includes('\n')).some(x=>x.includes('青瓷')||x.includes('第7种')));
	assert.deepEqual(await s.listRules(c),[]);
	assert.equal((await s.libraryView(a)).candidates.some(v=>v.supports>1),false);
});

void test('A09 A20 等待检索改写时撤销旧来源，旧片段不能进入实际比较或晋升',async t=>{
	const {embedder}=localVectors();
	const {b,c,give,requests,deny,rewrite,rephrases,s}=await many(t,embedder);
	rewrite.waiting=async()=>{deny.add('poster');};
	await give(b,'lost',english,original);
	assert.deepEqual(rephrases,[{candidate:english}]);
	assert.deepEqual(requests,[]);
	assert.deepEqual(await s.listRules(c),[]);
});

void test('A05 A08 关闭本地语义检索后不再调用编码器，经原有筛选仍可找回跨语言偏好',async t=>{
	const {embedder,calls}=localVectors();
	const {a,b,c,give,requests,screens,s,rephrases}=await many(t,embedder);
	await s.updateLibrarySettings(a,{localSemantic:false});
	calls.length=0;
	await give(b,'disabled',english,original);
	assert.deepEqual(calls,[]);
	assert.deepEqual(rephrases,[]);
	assert.equal(screens.length,1);
	assert.deepEqual(requests,[{...packet,candidate:english}]);
	assert.equal((await s.listRules(c)).length,1);
});

void test('A08 A09 适用场景里的解释动作不等于请求解释另一段话，整句肯定可以跨区复核',async t=>{
	const {a,b,c,give,s,requests}=await fixture(t);
	const teaching={context:'给初学者解释概念时',action:'先举例再给定义'};
	const other={context:'面向新手讲解概念时',action:'先展示实例再说明定义'};
	await give(a,'example-first',teaching);
	assert.deepEqual((await s.libraryView(a)).candidates.map(v=>v.supports),[1]);
	await give(b,'newcomer',other);
	assert.deepEqual(requests,[{candidate:other,options:[{id:'P1',...teaching}]}]);
	assert.equal((await s.listRules(c)).length,1);
});

void test('A09 不允许模型把命令、引文、项目范围或转述改标成适用场景',()=>{
	const proof=(context:string,action='先举例再给定义',prefix='')=>{
		const preference={context,action};
		const quote=feedback(preference);
		return userProof({...BELIEF,kind:'belief',subject:context,topic:context,when:context,summary:quote,quote,preference},prefix+quote);
	};
	for(const context of ['请解释概念时','解释这句话时','帮我翻译时','同事说解释概念时','解释青瓷项目时','转述别人的解释时','解释下面的例句时','同事写道解释概念时'])
		assert.equal(proof(context),'discard',context);
	assert.equal(proof('解释术语时','先解释这句话'),'discard');
	assert.equal(proof('解释概念时',undefined,'原文：'),'discard');
	assert.equal(proof('润色稿件时','保留原有语气'),'direct');
});

void test('A09 项目中的解释活动可以留档，但不能把材料转述、截句或误标的项目偏好当作个人证据',async t=>{
	const {a,b,c,give,s,requests,conditions}=await fixture(t);
	const when='青瓷项目给初学者解释概念时';
	const statement=when+'先举例再给定义，我很喜欢。';
	conditions.set(statement,when);
	await give(a,'teaching-local',null,statement);
	assert.deepEqual((await s.listRecords(a)).map(r=>r.summary),[statement]);
	assert.deepEqual((await s.libraryView(a)).candidates,[]);
	for(const [id,prefix] of ['请解释这句原文：','同事说','请帮我解释'].entries()) {
		const text=prefix+statement;
		conditions.set(text,prefix+when);
		await give(b,'quotation-'+id,null,text);
	}
	assert.deepEqual(await s.listRecords(b),[]);
	assert.deepEqual(await s.listRules(c),[]);
	assert.deepEqual(requests,[]);
});

void test('A09 条件仅含受众时，项目名与完整活动逐字核对后只在原工作区留档',async t=>{
	const {a,b,give,s,requests,conditions,subjects,topics}=await fixture(t);
	const subject='青瓷项目',when='给初学者',context=when+'解释概念时',action='先举例再给定义';
	const topic=context+action,quote=subject+topic+'，我很喜欢。';
	const proposal:BackgroundCandidate={...BELIEF,kind:'belief',subject,topic,when,quote,summary:quote,preference:null};
	const restore=(change:Partial<BackgroundCandidate>,text=quote)=>originalStatement(
		{...proposal,quote:text,summary:text,...change},[{id:'U1',kind:'user',text,at:'2026-06-03'}]);
	assert.equal(restore({}).when,subject+context);
	for(const change of [{topic:context+'先举例'},{topic:context+'先给定义再举例'},{subject:'另一个项目'},
		{quote:topic+'，我很喜欢。'},{preference:{context,action}},{summary:subject+topic}]) {
		assert.equal(restore(change).when,when);
	}
	for(const prefix of ['同事说','请帮我','转述']) {
		assert.equal(restore({subject:prefix+subject},prefix+quote).when,when);
	}
	const ambiguous=topic.replace('概念','时间概念');
	assert.equal(restore({topic:ambiguous},quote.replace(topic,ambiguous)).when,when);
	conditions.set(quote,when);subjects.set(quote,subject);topics.set(quote,topic);
	await give(a,'scoped-only',null,quote);
	assert.deepEqual((await s.listRecords(a)).map(r=>[r.summary,r.conditions]),[[quote,subject+context]]);
	assert.deepEqual((await s.libraryView(a)).candidates,[]);
	assert.deepEqual(await s.listRules(b),[]);
	assert.deepEqual(await s.listRecords(b),[]);
	assert.deepEqual(requests,[]);
});

void test('A09 仅从完整原句的对象还原同一项目条件，拒绝材料、截句和误标的个人要求',async t=>{
	const {a,b,give,s,requests,conditions,subjects}=await fixture(t);
	const prefix='竹简项目';
	const context='给学员解释术语时';
	const action='先讲例子再给定义';
	const subject=prefix+context.slice(0,-1);
	const quote=feedback({context:prefix+context,action});
	const proposal:BackgroundCandidate={...BELIEF,kind:'belief',subject,topic:subject,quote,summary:quote,when:context,preference:null};
	const restore=(c:BackgroundCandidate,text:string)=>originalStatement(c,[{id:'U1',kind:'user',text,at:'2026-06-03'}]);
	assert.equal(restore(proposal,quote).when,prefix+context);
	const separate={...proposal,subject:prefix,topic:context+action};
	assert.equal(restore(separate,quote).when,prefix+context);
	const reported={...separate,summary:quote.replace('我很喜欢','用户很喜欢这个方式')};
	assert.equal(restore(reported,quote).summary,quote);
	assert.equal(restore({...reported,preference:{context,action}},quote).summary,reported.summary);
	const own=feedback({context,action});
	const personal={...proposal,subject:'学员',topic:'解释术语',quote:own,summary:own.replace('我很喜欢','用户很喜欢'),preference:{context,action}};
	assert.equal(restore(personal,own).summary,own);
	assert.equal(restore({...personal,preference:{context,action:'先讲例子'}},own).summary,personal.summary);
	assert.equal(restore({...reported,summary:reported.summary.replace('先讲例子','先讲公式')},quote).when,context);
	assert.equal(restore({...reported,summary:reported.summary+'今后通用。'},quote).when,context);
	assert.equal(restore({...reported,summary:reported.summary.replace('很喜欢','不喜欢')},quote).when,context);
	const compressed={...proposal,subject:prefix+'解释术语'};
	assert.equal(restore(compressed,quote).subject,subject);
	assert.equal(restore({...proposal,subject:prefix+'安排考试'},quote).when,context);
	const partial={...separate,topic:context.slice(0,-1),when:'给学员'};
	assert.equal(restore(partial,quote).when,prefix+context);
	assert.equal(restore({...partial,topic:'解释术语'},quote).when,partial.when);
	assert.equal(restore({...partial,when:'先讲例子'},quote).when,'先讲例子');
	const interrupted=prefix+'周报中'+context+action+'，我很喜欢。';
	assert.equal(restore({...separate,quote:interrupted,summary:interrupted},interrupted).when,context);
	assert.equal(restore({...separate,preference:{context,action}},quote).when,context);
	assert.equal(restore({...proposal,preference:{context,action}},quote).when,context);
	assert.equal(restore({...proposal,subject:'另一个项目给学员解释术语'},quote).when,context);
	for(const lead of ['同事说','请解释这句原文：','请帮我']) {
		const text=lead+quote;
		assert.equal(restore(proposal,text).when,context);
		assert.equal(restore({...proposal,subject:lead+subject,quote:text,summary:text},text).when,context);
	}
	conditions.set(quote,context);
	subjects.set(quote,compressed.subject);
	// 通过实际提取入口验证条件落盘，不能将该规则用于个人比较。
	await give(a,'local-project',null,quote);
	assert.deepEqual((await s.listRecords(a)).map(r=>r.conditions),[prefix+context]);
	assert.deepEqual((await s.libraryView(a)).candidates,[]);
	assert.deepEqual(await s.listRecords(b),[]);
	assert.deepEqual(await s.listRules(b),[]);
	assert.deepEqual(requests,[]);
});

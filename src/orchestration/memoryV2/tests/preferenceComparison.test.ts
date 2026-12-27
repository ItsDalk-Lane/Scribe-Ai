import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { ownerContext, tempDirectory, workspaceObject } from './fixtures';
import { ADDRESS, BELIEF, CHAT, commitTask, harness, payloadOf, R, response } from './s5Fix2Harness';
import { SCREEN_SYSTEM_PROMPT, EQUIVALENCE_SYSTEM_PROMPT, parseBackgroundOutput, validateBackgroundInput, type BackgroundCandidate, type Preference } from '../backgroundContract';
import { cursorFor, resolveCursor } from '../backgroundProgress';
import { preferenceShapeOf } from '../habits';

const poster={context:'制作海报时',action:'把主标题居中'};
const print={context:'设计招贴时',action:'把大标题放在正中央'};
const layout={context:'排版宣传画时',action:'将题头放在中间'};
const feedback=(p:Preference)=>p.context+p.action+'，我很喜欢。';
const same={relation:'same',forward:true,backward:true};
const different={relation:'different',forward:false,backward:false};
const packet={candidate:print,options:[{id:'P1',...poster}]};

async function fixture(t:TestContext) {
	const deny=new Set<string>();
	const device='b'.repeat(64);
	const extracts=new Map<string,Preference|null|undefined>();
	const compare: {answer?:(items:typeof packet.options)=>unknown; waiting?:()=>Promise<void>; before?:()=>void}={};
	const requests:unknown[]=[];
	const screen:{before?:()=>void;waiting?:()=>Promise<void>;truncated?:boolean}={};
	const screens:{context:string;scenes:Record<string,string>}[]=[];
	const h=await harness(t,{now:()=>Date.parse('2026-06-03T10:01:00Z'),deviceBinding:device,verifyWorkspace:()=>true,
		authorizeSource:ref=>({allowed:!deny.has(ref.taskId??'')}),
		send:async req=>{
			const input=payloadOf(req);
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
			const subject=preference?.context ?? text.slice(0,4);
			return response(JSON.stringify({candidates:[{...BELIEF,quote:text,summary:text,subject,topic:subject,when:subject,preference}]}));
		}});
	const place=async()=>ownerContext({entry:'agent',workspace:workspaceObject(await tempDirectory(t),device)});
	const [a,b,c,d]=await Promise.all([place(),place(),place(),place()]);
	const give=async(ctx:typeof a,id:string,p:Preference|null|undefined,text=p?feedback(p):'',refs:{path:string}[]=[])=>{
		extracts.set(text,p);
		await commitTask(h,{workspace:ctx.workspace,id,taskId:id,instruction:text,extra:{refs}});
		return h.service.backgroundDrain();
	};
	return {a,b,c,d,give,compare,screen,screens,s:h.service,h,requests,deny};
}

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

async function many(t:TestContext) {
	const f=await fixture(t);
	f.compare.answer=opts=>({pairs:opts.map(({id})=>({id,...different}))});
	await f.give(f.a,'poster',poster);
	for(let i=0;i<12;i++) await f.give(f.a,'seed'+i,{context:'收录第'+i+'种乐谱时',action:'注明调性'});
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

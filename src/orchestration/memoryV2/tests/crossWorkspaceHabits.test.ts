import { DatabaseSync } from 'node:sqlite';
import { day } from '../topics';
import { conditionsMatch } from '../quickSelect';
import { attributedQuote } from '../backgroundGrounding';
import assert from 'node:assert/strict';
import {test,type TestContext} from 'node:test';
import {workspaceObject,tempDirectory,ownerContext} from './fixtures';
import {BELIEF,harness,commitTask,response,ADDRESS,CHAT,payloadOf} from './s5Fix2Harness';

const praise='给客户写进展说明时先写结果，这样容易理解，我很喜欢。';
const project='这个项目的手册以后默认用绿色封面。';

function proofCount(evidence:string) {
	const ids:unknown=JSON.parse(evidence);
	assert.ok(Array.isArray(ids) && ids.every(id=>typeof id==='string'));
	assert.equal(new Set(ids).size,ids.length);
	return ids.length;
}

async function sample(t:TestContext,extract?:(text:string)=>Partial<typeof BELIEF>) {
	const denied=new Set<string>();
	let now=Date.parse('2026-06-03T10:01:00Z');
	const device='1'.repeat(64);
	const h=await harness(t,{deviceBinding:device,verifyWorkspace:()=>true,now:()=>now,
		authorizeSource:ref=>({allowed:!denied.has(ref.taskId??'')}),
		send:async req=>{
			await req.onDispatch?.(ADDRESS,0);
			const data=payloadOf(req);
			if(data.options) {
				const next=data.candidate as {action:string};
				const pairs=(data.options as {id:string;action:string}[]).map(({id,action})=>{
					const opposite=/先列经过|先写过程/u.test(next.action)!==/先列经过|先写过程/u.test(action);
					return {id,relation:opposite?'opposite':'same',forward:!opposite,backward:!opposite};
				});
				return response(JSON.stringify({pairs}));
			}
			if(data.items) return response(JSON.stringify(data.evidence?{proposals:[]}:{summary:[],timeline:[],links:[],gaps:[]}));
			const quote=(data.evidence as {kind:string;text:string}[]).find(e=>e.kind==='user')!.text;
			const subject=quote===project?'这个项目的手册':'给客户写进展说明';
			return response(JSON.stringify({candidates:[{...BELIEF,summary:quote,quote,subject,topic:subject,
				when:quote===project?'以后默认':'给客户写进展说明时',...extract?.(quote)}]}));
		}});
	const location=async()=>ownerContext({entry:'agent',workspace:workspaceObject(await tempDirectory(t),device)});
	const a=await location(), b=await location(), c=await location();
	const give=async(ctx:typeof a,id:string,instruction=praise,refs:{path:string}[]=[],taskId=id)=>{
		await commitTask(h,{id,taskId,instruction,workspace:ctx.workspace,extra:{refs}});
		const drained=await h.service.backgroundDrain();
		assert.equal(drained.failed,0);
		assert.ok((await h.service.listRecords(ctx)).length>0,'反馈应已从真实任务落到相应工作区');
	};
	const prepare=async(ctx:typeof a,instruction='给客户写进展说明')=>{
		const req={...ctx,conversationId:'reader',taskId:'read',targetVersion:'target',recipient:CHAT};
		const grant=await h.service.captureGrant(req,{request:{conversationId:'reader',instruction,refs:[]},
			entry:'agent',capturedBy:'submit',recipient:CHAT,workspace:req.workspace,taskId:'read',targetVersion:'target'});
		const input={grant,instruction,readAvailable:true,queryAvailable:true};
		const p=await h.service.quickPrepare(req,input);
		return {...p,find:(query:string)=>h.service.search(req,{query},{grant,instruction}),valid:async()=>(await h.service.quickValidate(req,{...input,selection:p.selection!})).valid};
	};
	return {s:h.service,a,b,c,give,prepare,denied,h,advance:(days:number)=>{now+=days*day;}};
}

const weekly='写周报时先写结论，再列过程，这样更清楚，我很喜欢。';
const recap='每周工作汇报把最终结果放在开头，随后交代经过，读起来很棒。';
const alternate='撰写每周报告时，先给出结论，然后说明经过，我很喜欢。';
const table='比较方案时用表格列出差异，这样更清楚，我很喜欢。';
const tabulate='对比不同选项时，把区别整理成一张表，读起来很棒。';
const definition='讲解技术概念时先给定义，再举例子，这样更清楚。';
const example='我更喜欢介绍技术术语时把概念定义放在首位，随后给出示例。';

// 这里模拟整理模型逐字标出的个人片段。未标注的旧格式不能靠本地同义词归组。
const annotated=new Map([
	[weekly,['写周报时','先写结论，再列过程']],
	[recap,['每周工作汇报','把最终结果放在开头，随后交代经过']],
	[alternate,['撰写每周报告时','先给出结论，然后说明经过']],
	[table,['比较方案时','用表格列出差异']],
	[tabulate,['对比不同选项时','把区别整理成一张表']],
	[definition,['讲解技术概念时','先给定义，再举例子']],
	[example,['介绍技术术语时','把概念定义放在首位，随后给出示例']],
	['撰写每周报告时先列经过，再给出结论，我很喜欢。',['撰写每周报告时','先列经过，再给出结论']],
	['以后写周报时，默认先写过程，再写结论。',['写周报时','先写过程，再写结论']],
]);

function distinctLabels(text:string) {
	const subject=['写周报','每周工作汇报','撰写每周报告','比较方案','对比不同选项','月报','技术概念','技术术语'].find(item=>text.includes(item))!;
	const spans=annotated.get(text);
	return {subject,topic:subject,when:subject,preference:spans?{context:spans[0]!,action:spans[1]!}:null};
}

for(const [label,left,right] of [
	['不同场景措辞和前后顺序句式',weekly,recap],
	['比较方案的展示方式',table,tabulate],
	['定义与示例',definition,example],
] as const) void test('A08 A19 同义反馈跨工作区累计，各自保留原文且比较包不含完整消息 '+label,async t=>{
	const {a,b,c,s,give,h,prepare}=await sample(t,distinctLabels);
	await give(a,'left',left);
	assert.equal((await s.libraryView(a)).candidates[0]?.supports,1);
	await give(b,'right',right);
	assert.equal(h.calls.length,3);
	assert.ok(!JSON.stringify(payloadOf(h.calls[1]!)).includes(left));
	assert.ok(!JSON.stringify(payloadOf(h.calls[2]!)).includes(left));
	assert.ok(!JSON.stringify(payloadOf(h.calls[2]!)).includes(right));
	const rules=await s.listRules(c);
	assert.equal(rules.length,1);
	assert.equal(proofCount(rules[0]!.evidence),2);
	assert.ok(rules[0]!.text.startsWith(left));
	assert.deepEqual((await s.listRecords(b)).map(r=>r.summary),[right]);
	const p=await prepare(c);
	assert.deepEqual(p.residentCards.map(r=>r.text),[rules[0]!.text]);
	assert.equal(p.recallCards.length,0);
	assert.ok(await p.valid());
	await s.blockSource(b,{sourceId:(await s.listRecords(b))[0]!.sourceIds[0]});
	assert.equal(await p.valid(),false);
	assert.equal((await s.listRules(c)).length,0);
	assert.equal((await s.libraryView(a)).candidates[0]?.supports,1);
});

void test('A09 对示例位置的偏好与作为示例引用的话要分开',()=>{
	assert.equal(attributedQuote(example,example),false);
	assert.equal(attributedQuote('下面是示例。'+example,example),true);
	assert.equal(attributedQuote('请解释这句话。'+example,example),true);
	assert.equal(attributedQuote(example+'这只是一个示例。',example),true);
	assert.equal(attributedQuote('原文：'+example,example),true);
});

for(const [label,second] of [
	['仅限项目','这个项目的'+recap],
	['工作组','仅供云帆团队使用的'+recap],
	['专案','青岚专案的'+recap],
	['特定受众','发给客户的'+recap],
	['频率不同',recap.replace('每周工作汇报','月报')],
	['相反顺序','每周工作汇报把经过放在开头，随后交代最终结果，读起来很棒。'],
	['缺少第二个动作','每周工作汇报把最终结果放在开头，读起来很棒。'],
	['否定','每周工作汇报不要把最终结果放在开头，随后交代经过，读起来很棒。'],
	['另有例外','每周工作汇报把最终结果放在开头，随后交代经过，除非是内部版，这样更清楚。'],
] as const) void test('A09 同义归组不得丢弃边界 '+label,async t=>{
	const {a,b,c,s,give}=await sample(t,distinctLabels);
	await give(a,'left',weekly);
	await give(b,'right',second);
	assert.equal((await s.listRules(c)).length,0);
	assert.equal((await s.libraryView(a)).candidates[0]?.supports,1);
	if(['仅限项目','工作组','专案'].includes(label)) assert.equal((await s.libraryView(b)).candidates.length,0);
});

void test('A08 同一交付物的同义重写不增加独立性，人工删除后第三种表述也不能复活',async t=>{
	const {a,b,c,s,give}=await sample(t,distinctLabels);
	const refs=[{path:'同稿.md'}];
	await give(a,'first',weekly,refs);
	await give(b,'again',recap,refs);
	assert.equal((await s.listRules(c)).length,0);
	await give(b,'separate',recap);
	const [rule]=await s.listRules(c);
	assert.ok(rule);
	await s.changeRule(c,{...rule,deleted:true});
	await give(c,'reworded',alternate);
	await give(c,'repeated',alternate);
	assert.deepEqual((await s.listRules(c)).map(r=>[r.id,r.deleted]),[[rule.id,1]]);
});

void test('A08 同场景的相反反馈仍留在原工作区的观察列表，两个方向都达到门槛时不自动选边',async t=>{
	const {a,b,c,s,give}=await sample(t,distinctLabels);
	await give(a,'first',weekly);
	await give(b,'second',recap);
	const opposite='撰写每周报告时先列经过，再给出结论，我很喜欢。';
	await give(c,'opposite',opposite);
	const v=await s.libraryView(c);
	assert.deepEqual(v.candidates.map(r=>[r.summary,r.supports]),[[opposite,1]]);
	assert.equal(v.sheet.rules.length,1);
	assert.equal((await s.libraryView(a)).candidates.length,0);
	await give(c,'repeat-opposite',opposite);
	assert.equal((await s.listRules(a)).length,0);
});

void test('A08 同义改写不得另起一条观察铁律，与用户直接指定的默认顺序竞争',async t=>{
	const {a,b,c,s,give}=await sample(t,distinctLabels);
	const direct='以后写周报时，默认先写过程，再写结论。';
	await give(c,'specified',direct);
	await give(a,'first',weekly);
	await give(b,'second',recap);
	const rules=await s.listRules(c);
	assert.deepEqual(rules.map(r=>r.channel),['direct']);
	assert.ok(rules[0]!.text.startsWith(direct));
});

void test('A08 既有手改或删除行保留原键，升级后换说法也不能绕过用户保护',async t=>{
	const {a,b,c,s,give}=await sample(t,distinctLabels);
	await give(a,'first',weekly);
	await give(b,'second',weekly);
	const [rule]=await s.listRules(c);
	assert.ok(rule);
	await s.changeRule(c,{...rule,deleted:true});
	const db=new DatabaseSync(s.dbPath);
	t.after(()=>db.close());
	db.prepare('ATTACH DATABASE ? AS resident').run(s.dbPath.replace(/archive[.]sqlite$/u,'resident.sqlite'));
	db.exec("UPDATE resident.rules SET rule_key='old'; UPDATE habits SET rule_key='old'; DELETE FROM meta WHERE key='feedback_scenes' OR key GLOB 'preference/*'");
	await s.backgroundDrain();
	await give(c,'paraphrase',recap);
	await give(c,'repeat',recap);
	assert.deepEqual((await s.listRules(c)).map(r=>[r.id,r.deleted]),[[rule.id,1]]);
});

void test('A08 一次性重算只合并可核实完整任务原话的候选，重算与再次启动都不发送材料',async t=>{
	const {a,b,c,s,give,h}=await sample(t,distinctLabels);
	await give(a,'first',weekly);
	await give(b,'second',recap);
	const db=new DatabaseSync(s.dbPath);
	t.after(()=>db.close());
	db.prepare('ATTACH DATABASE ? AS resident').run(s.dbPath.replace(/archive[.]sqlite$/u,'resident.sqlite'));
	const calls=h.calls.length;
	db.exec("DELETE FROM resident.rules; UPDATE habits SET rule_key=record_id,supports=1; DELETE FROM meta WHERE key='feedback_scenes' OR key GLOB 'preference/*'");
	const fingerprint=String(db.prepare("SELECT instruction_fingerprint FROM sources WHERE task_id='first'").get()!.instruction_fingerprint);
	db.exec("UPDATE sources SET instruction_fingerprint='incomplete' WHERE task_id='first'");
	await s.backgroundDrain();
	assert.equal((await s.listRules(c)).length,0);
	db.prepare("UPDATE sources SET instruction_fingerprint=? WHERE task_id='first'").run(fingerprint);
	db.exec("DELETE FROM meta WHERE key='feedback_scenes' OR key GLOB 'preference/*'");
	await s.backgroundDrain();
	const [rule]=await s.listRules(c);
	assert.ok(rule);
	assert.equal(proofCount(rule.evidence),2);
	await s.backgroundDrain();
	assert.deepEqual(await s.listRules(c),[rule]);
	assert.equal(h.calls.length,calls);
});

void test('A09 仅供团队使用的习惯保留在工作区，模型改写的标题不改变归属',async t=>{
	const text='仅供云帆团队使用的'+recap;
	const {s,a,b,c,give}=await sample(t,()=>({subject:'云帆团队每周汇报',topic:'书写习惯',when:'仅供云帆团队使用的每周工作汇报'}));
	await give(a,'first',text);
	await give(b,'second',text);
	for(const ctx of [a,b]) {
		const view=await s.libraryView(ctx);
		assert.equal(view.candidates.length,0);
		assert.deepEqual(view.topics.map(t=>t.members[0]!.summary),[text]);
	}
	assert.deepEqual((await s.libraryView(c)).sheet,{rules:[],topics:[]});
});

for(const quoted of [recap,'以后写周报时默认先写结论，再列过程。']) void test('A09 另条消息已限制为项目使用，不能只引 '+quoted,async t=>{
	const intro='下面的规则只对青岚项目有效。';
	const {s,a,b,c,give,h}=await sample(t,text=>text===intro ?
		{...distinctLabels(quoted),quote:quoted,summary:quoted,refs:['U2']} : distinctLabels(text));
	await give(a,'first',weekly);
	await commitTask(h,{id:'restricted',taskId:'restricted',workspace:b.workspace,instruction:intro,messages:[
		{role:'user',content:intro},{role:'assistant',content:'收到。'},{role:'user',content:quoted},{role:'assistant',content:'了解。'},
	]});
	assert.equal((await s.backgroundDrain()).failed,0);
	assert.equal((await s.listRecords(b)).length,1);
	assert.equal((await s.libraryView(b)).candidates.length,0);
	assert.equal((await s.listRules(c)).length,0);
});

void test('A09 两份不同措辞的专案月报都保留在工作区，不能晋升通用月报偏好',async t=>{
	const first='这个项目的月报先列风险，再列进展，这样更清楚。';
	const second='青岚专案的每月工作汇报把风险点放在首位，随后说明工作进度，我很喜欢。';
	const {s,a,b,c,give}=await sample(t,text=>text===first?{subject:'月报',topic:'风险',when:'这个项目'}:
		{subject:'青岚专案每月工作汇报',topic:'汇报顺序',when:'青岚专案的每月工作汇报'});
	await give(a,'first',first);
	await give(b,'second',second);
	for(const ctx of [a,b]){
		const v=await s.libraryView(ctx);
		assert.equal(v.topics.length,1);
		assert.equal(v.candidates.length,0);
	}
	assert.deepEqual((await s.libraryView(c)).sheet,{rules:[],topics:[]});
});

void test('A08 A19 两个工作区独立肯定后，第三个工作区仅得到个人铁律，任一来源撤权都使旧选择失效',async t=>{
	const {s,a,b,c,give,prepare,denied,h}=await sample(t);
	await give(a,'first');
	assert.deepEqual((await s.libraryView(a)).candidates.map(r=>r.supports),[1]);
	assert.equal((await s.libraryView(b)).candidates.length,0);
	await give(b,'second');
	assert.equal(h.calls.length,2);
	const rules=await s.listRules(c);
	assert.equal(rules.length,1);
	assert.equal(proofCount(rules[0]!.evidence),2);
	for(const ctx of [a,b,c]){
		const view=await s.libraryView(ctx);
		assert.deepEqual(view.sheet.rules.map(r=>r.text),[praise]);
		assert.equal(view.candidates.length,0);
		assert.equal(view.topics.length,ctx===c?0:1);
		const records=await s.listRecords(ctx);
		assert.deepEqual(records.map(r=>r.sourceIds.length),ctx===c?[]:[1]);
		const p=await prepare(ctx);
		assert.equal(await p.valid(),true);
		if(ctx===c){
			assert.deepEqual(p.residentCards.map(r=>r.text),[praise]);
			assert.equal(p.recallCards.length,0);
		}
		for(const id of ['first','second']){
			denied.add(id);
			assert.equal(await p.valid(),false);
			assert.equal((await s.libraryView(ctx)).sheet.rules.length,0);
			denied.clear();
		}
	}
	const before=await prepare(c);
	const old=(await s.listRecords(b))[0]!;
	await s.blockSource(b,{sourceId:old.sourceIds[0]});
	assert.equal(await before.valid(),false);
	assert.equal((await s.listRules(c)).length,0);
	assert.deepEqual((await s.libraryView(a)).candidates.map(r=>r.supports),[1]);
	assert.equal((await s.libraryView(c)).candidates.length,0);
});

void test('A08 三份支持中更正一份仍生效，第二份撤回后降级，已删铁律不会因补充反馈复活',async t=>{
	const {s,a,b,c,give,denied,prepare}=await sample(t);
	for(const [ctx,id] of [[a,'a'],[b,'b'],[c,'c']] as const) await give(ctx,id);
	const original=(await s.listRules(c))[0]!;
	assert.equal(proofCount(original.evidence),3);
	denied.add('a');
	const fresh=await prepare(c);
	assert.equal(fresh.residentCards.filter(r=>r.scope==='personal').length,1);
	assert.equal(await fresh.valid(),true);
	denied.add('b');
	assert.equal(await fresh.valid(),false);
	denied.clear();
	const first=(await s.listRecords(a))[0]!;
	await s.correctRecord(a,{id:first.id,expectedVersion:first.version,summary:'原先的反馈有误。'});
	const updated=(await s.listRules(c))[0]!;
	assert.equal(updated.id,original.id);
	assert.equal(proofCount(updated.evidence),2);
	assert.equal((await s.libraryView(a)).sheet.rules.length,1);
	await s.blockSource(b,{sourceId:(await s.listRecords(b))[0]!.sourceIds[0]});
	assert.equal((await s.libraryView(c)).sheet.rules.length,0);
	assert.deepEqual((await s.libraryView(c)).candidates.map(x=>x.supports),[1]);
	await give(c,'again');
	const rule=(await s.listRules(c))[0]!;
	await s.changeRule(c,{...rule,deleted:true});
	await give(c,'replay');
	assert.equal((await s.libraryView(a)).sheet.rules.length,0);
});

for(const [label,second] of [
	['行为相反','给客户写进展说明时先写过程，这样容易理解，我很喜欢。'],
	['例外不同','给客户写进展说明时先写结果，除非客户要求保密，这样更清楚。'],
	['范围受限','这个项目里给客户写进展说明时先写结果，这样容易理解，我很喜欢。'],
	['同一交付物',praise],['同一任务',praise],
] as const) void test('A08 A09 两个工作区不能累计 '+label,async t=>{
	const {a,b,c,give,s}=await sample(t);
	const refs=label==='同一交付物'?[{path:'同一份交付稿.md'}]:[];
	await give(a,'first',praise,refs);
	await give(b,'second',second,refs,label==='同一任务'?'first':'second');
	assert.equal((await s.listRules(c)).length,0);
	assert.equal((await s.libraryView(c)).sheet.rules.length,0);
});

void test('A09 两个工作区重复项目规范，档案仍各在原处，第三处不出现规则、候选、目录或正文',async t=>{
	const {a,b,c,give,s,prepare}=await sample(t);
	await give(a,'a',project);
	await give(b,'b',project);
	for(const ctx of [a,b]){
		assert.deepEqual((await s.listRecords(ctx)).map(r=>r.summary),[project]);
		assert.equal((await s.libraryView(ctx)).candidates.length,0);
		const local=await prepare(ctx,'这个项目的手册用什么颜色的封面？');
		assert.equal((await local.find('绿色封面')).items.length,1);
		assert.ok(local.recallCards.some(card=>card.text.includes('绿色封面')));
	}
	assert.equal((await s.listRules(c)).length,0);
	const p=await prepare(c,'这个项目的手册用什么颜色的封面？');
	assert.equal((await p.find('绿色封面')).status,'empty');
	assert.equal(p.residentCards.length+p.recallCards.length,0);
});

void test('A08 同一偏好只改变肯定措辞仍可累计，分支续写不能独立贡献',async t=>{
	const {a,b,c,give,s,h}=await sample(t);
	await give(a,'original');
	const fork=await h.raw.fork('original','original');
	await give(b,fork.id,praise,[],'follow-up');
	assert.equal((await s.listRules(c)).length,0);
	await give(c,'independent','给客户写进展说明时先写结果，这样更清楚。');
	assert.equal((await s.listRules(c)).length,1);
	assert.equal((await s.libraryView(c)).sheet.rules.length,1);
});

void test('A08 已有两份分开的候选仅用已核验证据重算，不重发、不改主题、不重复晋升',async t=>{
	const {a,b,c,give,s,h}=await sample(t);
	await give(a,'a');
	await give(b,'b');
	const db=new DatabaseSync(s.dbPath);
	t.after(()=>db.close());
	db.prepare('ATTACH DATABASE ? AS resident').run(s.dbPath.replace(/archive[.]sqlite$/u,'resident.sqlite'));
	db.exec("DELETE FROM resident.rules; UPDATE habits SET supports=1; DELETE FROM meta WHERE key='observations_joined'");
	const topics=()=>db.prepare('SELECT id,version FROM topics ORDER BY id').all();
	const before=topics();
	const calls=h.calls.length;
	await s.backgroundDrain();
	const rule=(await s.listRules(c))[0]!;
	assert.equal(proofCount(rule.evidence),2);
	await s.backgroundDrain();
	assert.deepEqual(await s.listRules(c),[rule]);
	assert.deepEqual(topics(),before);
	assert.equal(h.calls.length,calls);
});

void test('A14 跨工作区观察项降级后，不会因原档案改标题再次晋升，独立新反馈才可晋升',async t=>{
	const {a,b,c,give,s,advance}=await sample(t);
	await s.updateLibrarySettings(a,{residentLines:5});
	await s.changeRule(a,{text:'说明机制时先解释原因。'});
	await give(a,'left');
	await give(b,'right');
	const db=new DatabaseSync(s.dbPath.replace(/archive[.]sqlite$/u,'resident.sqlite'));
	t.after(()=>db.close());
	db.exec('UPDATE rules SET displayed=promoted');
	const observed=async()=> (await s.listRules(c)).filter(rule=>rule.channel==='observed');
	advance(61);
	await s.backgroundDrain();
	assert.equal((await observed()).length,0,'闲置逾期后');
	const record=(await s.listRecords(a))[0]!;
	await s.correctRecord(a,{id:record.id,expectedVersion:record.version,title:'措辞习惯'});
	assert.equal((await observed()).length,0,'改标题后');
	assert.equal((await s.libraryView(b)).candidates[0]?.demoted,true);
	await give(c,'third');
	assert.equal((await observed()).length,1);
});

void test('A09 A18 单独的持续约定不要求查询重复时间措辞，事件、受众与例外限定仍保留',()=>{
	for(const term of ['以后','以后默认','今后默认','从现在起']) assert.ok(conditionsMatch(term,'手册封面'));
	for(const term of ['发布以后','对外发送','以后仅限内部','除非有客户书面批准']) {
		assert.equal(conditionsMatch(term,'手册封面'),false);
	}
});

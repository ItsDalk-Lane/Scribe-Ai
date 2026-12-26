import { DatabaseSync } from 'node:sqlite';
import { day } from '../topics';
import { conditionsMatch } from '../quickSelect';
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

async function sample(t:TestContext) {
	const denied=new Set<string>();
	let now=Date.parse('2026-06-03T10:01:00Z');
	const device='1'.repeat(64);
	const h=await harness(t,{deviceBinding:device,verifyWorkspace:()=>true,now:()=>now,
		authorizeSource:ref=>({allowed:!denied.has(ref.taskId??'')}),
		send:async req=>{
			await req.onDispatch?.(ADDRESS,0);
			const data=payloadOf(req);
			if(data.items) return response(JSON.stringify(data.evidence?{proposals:[]}:{summary:[],timeline:[],links:[],gaps:[]}));
			const quote=(data.evidence as {kind:string;text:string}[]).find(e=>e.kind==='user')!.text;
			const subject=quote===project?'这个项目的手册':'给客户写进展说明';
			return response(JSON.stringify({candidates:[{...BELIEF,summary:quote,quote,subject,topic:subject,
				when:quote===project?'以后默认':'给客户写进展说明时'}]}));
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

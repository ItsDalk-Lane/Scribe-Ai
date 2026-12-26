import assert from 'node:assert/strict';
import {workspaceObject,tempDirectory,ownerContext} from './fixtures';
import { test } from 'node:test';
import { BELIEF,harness,commitTask,response,ADDRESS,CHAT,payloadOf } from './s5Fix2Harness';
import { DatabaseSync } from 'node:sqlite';
import {join,dirname} from 'node:path';
import {day} from '../topics';
import { validRule } from '../habits';

for(const [quote,required] of [['给客户写周报先列风险，这样更清楚。',2],['以后周报先列风险，再列进展。',1],['我是教师，周报使用中文。',1],['以后项目周报先列风险。',0]] as const) {
	void test('A08 三次独立支持及人工锁定 '+quote, async t=>{
		const h=await harness(t,{send:async req=>{
			await req.onDispatch?.(ADDRESS,0);
			return response(JSON.stringify({candidates:[{...BELIEF,quote,summary:quote}]}));
		}});
		for(let i=1;i<=3;i++) {
			await commitTask(h,{id:'conv-'+i,taskId:'task-'+i,instruction:quote});
			await h.service.backgroundDrain();
			const all=await h.service.listRecords(h.ctx);
			assert.equal(all.length,1);
			assert.equal(all[0]?.sourceIds.length,i);
			assert.equal(all[0]?.independentSourceCount,i);
			const rules=await h.service.listRules(h.ctx);
			assert.equal(rules.length,required && i>=required?1:0);
			if(i===2 && required) await h.service.changeRule(h.ctx,{...rules[0]!,text:'给客户汇报时先说明延期风险，方便评估。',deleted:false});
			if(i===3 && required) assert.equal(rules[0]?.text,'给客户汇报时先说明延期风险，方便评估。');
		}
	});
}
void test('A09 单行、限定、空泛要求和超长例外',()=>{
	for(const text of ['回答要准确','仅限这次用表格','甲\n乙','先列风险'.repeat(20)+'除非不适用','本项目使用中文']) assert.equal(validRule(text),false);
});

void test('A14 80% 压力下保留人工、近期触发和未观察项，第 60 天仅降级闲置候选',async t=>{
	let now=1000;
	const h=await harness(t,{now:()=>now});
	await h.service.updateLibrarySettings(h.ctx,{residentLines:15});
	const db=new DatabaseSync(join(dirname(h.service.dbPath),'resident.sqlite'));
	t.after(()=>db.close());
	for(const [index,channel] of ['observed','observed','observed','direct','manual'].entries()) {
		db.prepare(`INSERT INTO rules(id,rule_key,text,channel,rank,version,locked,deleted,evidence,promoted,confirmed,triggered,displayed)
			VALUES(?,?,?,?,?,1,?,0,'[]',?,?,?,?)`).run('R'+index,'sample'+index,'虚构偏好 '+index,channel,index,Number(channel==='manual'),now,now,index===1?now+day:null,index===2?null:now);
	}
	now+=59*day;
	await h.service.backgroundDrain();
	assert.equal((await h.service.listRules(h.ctx)).length,5);
	now+=day;
	await h.service.backgroundDrain();
	assert.deepEqual((await h.service.listRules(h.ctx)).map(r=>r.id),['R1','R2','R3','R4']);
});

void test('A07 同一任务中已显式写入的结论去重，其他用户事实仍可学习',async t=>{
	const other='以后检查清单时优先核对日期。';
	const h=await harness(t,{send:async request=>{
		await request.onDispatch?.(ADDRESS,0);
		return response(JSON.stringify({candidates:[
			{...BELIEF,quote:BELIEF.summary},
			{...BELIEF,cid:'C2',subject:'清单',topic:'清单',when:'检查清单',quote:other,summary:other},
		]}));
	}});
	const instruction='记住：'+BELIEF.summary+other;
	const {id,taskId,grant}=await commitTask(h,{instruction});
	assert.ok(grant);
	const ctx={...h.ctx,conversationId:id,taskId,targetVersion:grant.targetVersion,recipient:CHAT};
	const explicit=await h.service.write(ctx,{action:'remember',quote:'记住：'+BELIEF.summary,text:BELIEF.summary,scope:'workspace'},
		{grant,instruction,userTexts:[instruction]});
	assert.equal(explicit.status,'applied');
	await h.service.backgroundDrain();
	h.service.backgroundNotifyCommitted(id,[{type:'finish',taskId,status:'done',turn:1,finishedAt:Date.parse('2026-06-03T10:00:00Z')}]);
	await h.service.backgroundDrain();
	const records=await h.service.listRecords(h.ctx);
	assert.equal(records.length,2,JSON.stringify(records.map(r=>[r.summary,r.scope.type,r.status,r.conditions])));
	assert.equal(records.filter(r=>r.summary===BELIEF.summary && r.id===explicit.id).length,1);
	assert.equal(records.filter(r=>r.summary===other).length,1);
	assert.equal(h.calls.length,1);
});

void test('A08 A19 已晋升的个人约定可跨工作区发送，原档案、主题和失权来源不可见',async t=>{
	const h=await harness(t,{verifyWorkspace:()=>true,send:async req=>{
		await req.onDispatch?.(ADDRESS,0);
		return response(JSON.stringify({candidates:[BELIEF]}));
	}});
	await commitTask(h);
	await h.service.backgroundDrain();
	assert.equal((await h.service.listRules(h.ctx)).length,1);
	const workspace=workspaceObject(await tempDirectory(t));
	const ctx=ownerContext({entry:'agent',workspace,conversationId:'another',taskId:'new-task',targetVersion:'target',recipient:CHAT});
	const instruction='写周报';
	const grant=await h.service.captureGrant(ctx,{request:{conversationId:'another',instruction,refs:[]},
		entry:'agent',capturedBy:'submit',recipient:CHAT,workspace,taskId:ctx.taskId,targetVersion:ctx.targetVersion});
	const input={grant,instruction,readAvailable:true};
	const p=await h.service.quickPrepare(ctx,input);
	assert.deepEqual(p.residentCards.map(c=>c.scope),['personal']);
	assert.ok(p.residentCards[0]?.text.includes(BELIEF.quote));
	assert.equal(p.recallCards.length,0);
	const validate=()=>h.service.quickValidate(ctx,{...input,selection:p.selection!});
	assert.equal((await validate()).valid,true);
	h.authorize.allowed=false;
	assert.equal((await validate()).valid,false);
	assert.equal((await h.service.quickPrepare(ctx,input)).residentCards.length,0);
});

for (const [quote,summary,expected] of [
	['我是教师，平时用中文讲课。','用户是教师，准备课堂资料时建议使用中文。',1],
	['给客户写进展说明时先写结果，这样容易理解，我很喜欢。','用户偏好为客户撰写进展说明时先写结果。',2],
	['以后给客户写周报时，默认先列风险，再列进展。','用户要求给客户写周报时先列风险，再列进展。',1],
	['以后给客户写周报时先列风险。','每周五向市场部发布周报。',0],
	['以后给客户写周报时先列风险。','给客户写周报时只列进展。',0],
	['以后给甲方客户写周报时先列风险。','用户要求写周报时先列风险。',0],
	['以后给客户写周报时先列风险，再列进展。','以后给客户写周报时先列进展，再列风险。',0],
	['文档说以后给客户写周报时先列风险。','用户要求写周报时先列风险。',0],
	['这次给客户写进展说明时先写结果，我很喜欢。','用户偏好先写结果。',0],
] as const) void test('A08 A09 只按完整原话核实短句 '+quote,async t=>{
	const h=await harness(t,{send:async req=>{
		await req.onDispatch?.(ADDRESS,0);
		return response(JSON.stringify({candidates:[{...BELIEF,quote,summary,subject:'用户习惯',topic:'表达习惯',
			when:'2026-06-03',limit:'用于未来教学或沟通'}]}));
	}});
	for(let i=1;i<=2;i++){
		await commitTask(h,{instruction:quote,id:'sample-'+i,taskId:'run-'+i});
		await h.service.backgroundDrain();
		const rules=await h.service.listRules(h.ctx);
		assert.equal(rules.length,expected && i>=expected?1:0);
		if(rules.length) assert.ok(rules[0]!.text.startsWith(quote));
	}
});

void test('A07 提取保留记住前缀时仍与同一任务的显式档案去重，第二条规则按原话归档',async t=>{
	const first='请记住：码头巡检要登记巡查日期。',second='救援规则是先检查背心，再检查信号灯。';
	const h=await harness(t,{send:async req=>{
		await req.onDispatch?.(ADDRESS,0);
		return response(JSON.stringify({candidates:[
			{...BELIEF,subject:'码头巡检',topic:'巡查日期',summary:first.slice(1),quote:first.slice(1),when:''},
			{...BELIEF,cid:'C2',subject:'救援规则',topic:'检查顺序',quote:second,summary:second,when:'',refs:['U2']},
		]}));
	}});
	const {id,taskId,grant}=await commitTask(h,{instruction:first,messages:[
		{role:'user',content:first},{role:'assistant',content:'了解。'},{role:'user',content:second},{role:'assistant',content:'收到。'},
	]});
	assert.ok(grant);
	const ctx={...h.ctx,conversationId:id,taskId,targetVersion:grant.targetVersion,recipient:CHAT};
	const explicit=await h.service.write(ctx,{action:'remember',quote:first,text:first.slice(4),scope:'workspace'},
		{grant,instruction:first,userTexts:[first]});
	assert.equal(explicit.status,'applied');
	await h.service.backgroundDrain();
	const records=await h.service.listRecords(h.ctx);
	assert.deepEqual(records.map(r=>r.summary).sort(),[first.slice(4),second].sort());
	assert.ok(records.every(r=>r.status==='active'));
	assert.equal(records.find(r=>r.summary===second)?.topic,'救援规则');
});

void test('A08 支持从两次减到一次后原铁律失效，重放不能重新晋升',async t=>{
	const quote='给客户写季度说明时先写结论，这样更清楚。';
	let calls=0;
	const h=await harness(t,{verifyWorkspace:()=>true,send:async req=>{
		await req.onDispatch?.(ADDRESS,0);
		const subject=++calls===1?'季度说明':'写季度说明';
		return response(JSON.stringify({candidates:[{...BELIEF,summary:quote,quote,subject,topic:subject,when:'给客户写季度说明时'}]}));
	}});
	for(const tag of ['one','two']){
		await commitTask(h,{instruction:quote,id:tag,taskId:tag});
		await h.service.backgroundDrain();
	}
	const records=await h.service.listRecords(h.ctx);
	assert.equal(records.length,1);
	assert.equal(records[0]?.sourceIds.length,2);
	assert.equal((await h.service.listRules(h.ctx)).length,1);
	await h.service.blockSource(h.ctx,{sourceId:records[0]?.sourceIds[0]});
	h.service.backgroundNotifyCommitted('one',[{type:'finish',taskId:'one',status:'done',turn:1,finishedAt:Date.now()}]);
	await h.service.backgroundDrain();
	assert.equal((await h.service.listRules(h.ctx)).length,0);
	assert.equal(calls,2);
});

void test('A09 有持续性的项目专用规则可留本工作区，多次出现也不晋升',async t=>{
	const quote='这个项目的手册以后默认用绿色封面。';
	const h=await harness(t,{send:async req=>{
		await req.onDispatch?.(ADDRESS,0);
		return response(JSON.stringify({candidates:[{...BELIEF,summary:quote,quote,subject:'这个项目的手册',topic:'封面色彩',when:'以后默认'}]}));
	}});
	for(const id of ['one','two']) {
		await commitTask(h,{instruction:quote,id,taskId:id});
		await h.service.backgroundDrain();
	}
	const records=await h.service.listRecords(h.ctx);
	assert.equal(records.length,1);
	assert.equal(records[0]?.scope.type,'workspace');
	assert.equal(records[0]?.status,'active');
	assert.equal(records[0]?.sourceIds.length,2);
	assert.equal((await h.service.listRules(h.ctx)).length,0);
});

void test('A08 A20 更正自动档案时旧铁律随证据撤下，重放不能恢复先前的文字',async t=>{
	const h=await harness(t,{send:async request=>{
		await request.onDispatch?.(ADDRESS,0);
		return response(JSON.stringify({candidates:[BELIEF]}));
	}});
	const {id,taskId}=await commitTask(h);
	await h.service.backgroundDrain();
	const old=(await h.service.listRecords(h.ctx))[0]!;
	assert.equal((await h.service.libraryView(h.ctx)).sheet.rules.length,1);
	const renamed=await h.service.correctRecord(h.ctx,{id:old.id,expectedVersion:old.version,title:'周报写法'});
	assert.equal((await h.service.libraryView(h.ctx)).sheet.rules.length,1);
	const changed=await h.service.correctRecord(h.ctx,{id:old.id,expectedVersion:renamed.record.version,summary:'周报改为先写完成情况。'});
	assert.ok(changed.record.manualLocked);
	assert.equal((await h.service.libraryView(h.ctx)).sheet.rules.length,0);
	h.service.backgroundNotifyCommitted(id,[{type:'finish',taskId,status:'done',turn:1,finishedAt:Date.now()}]);
	await h.service.backgroundDrain();
	assert.equal((await h.service.libraryView(h.ctx)).sheet.rules.length,0);
	assert.equal((await h.service.listRecords(h.ctx))[0]?.summary,changed.record.summary);
});

for(const [variant,expected] of [['conflict','new'],['supersede','new'],['older','old'],['locked','locked'],['malformed','old']] as const) {
	void test('A08 A09 同场景新默认顺序需有效目标、较新证据并尊重手改 '+variant,async t=>{
		const original='以后给客户写周报时，默认先列风险，再列进展。';
		const replacement='以后给客户写周报时，默认先列进展，再列风险。';
		const edited='给客户写周报时先核对负责人。';
		const h=await harness(t,{send:async request=>{
			await request.onDispatch?.(ADDRESS,0);
			const input=payloadOf(request);
			if(input.current) {
				const {id,v}=(input.current as {id:string;v:number}[])[0]!;
				return response(JSON.stringify({action:variant==='supersede'?'supersede':'conflict',
					target:variant==='malformed'?id:{id,v},refs:['U1'],reason:'同一场景的两条默认要求顺序相反。'}));
			}
			const quote=(input.evidence as {kind:string;text:string}[]).find(e=>e.kind==='user')!.text;
			return response(JSON.stringify({candidates:[{...BELIEF,quote,summary:quote,subject:'客户周报写作',topic:'周报内容默认顺序',when:'给客户写周报时'}]}));
		}});
		const now=Date.parse('2026-06-03T10:00:00Z');
		await commitTask(h,{id:'one',taskId:'one',instruction:original,finishedAt:now});
		await h.service.backgroundDrain();
		const first=(await h.service.listRules(h.ctx))[0]!;
		assert.ok(first?.text.includes(original));
		if(variant==='locked') await h.service.changeRule(h.ctx,{...first,text:edited,deleted:false});
		await commitTask(h,{id:'two',taskId:'two',instruction:replacement,finishedAt:now+(variant==='older'?-1:1)});
		const drained=await h.service.backgroundDrain();
		assert.equal(drained.failed,variant==='malformed'?1:0);
		const visible=(await h.service.libraryView(h.ctx)).sheet.rules;
		assert.equal(visible.length,1);
		assert.ok(visible[0]!.text.startsWith(expected==='new'?replacement:expected==='locked'?edited:original));
		const active=(await h.service.listRecords(h.ctx)).filter(r=>r.status==='active');
		assert.deepEqual(active.map(r=>r.summary),[expected==='new'?replacement:original]);
	});
}

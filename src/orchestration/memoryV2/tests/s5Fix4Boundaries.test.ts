import assert from 'node:assert/strict';
import test from 'node:test';
import { harness3, ADDRESS, BELIEF, ordinaryMessages, payloadOf, type Fix3Harness } from './s5Fix3Harness';
import { task, result, json, rows } from './s5Fix3CoreHelpers';
import { seedOldTask } from './s5Fix2Harness';
import { DREAM_SYSTEM_PROMPT, type BackgroundCard, type BackgroundEvidence } from '../backgroundContract';

void test('S5-FIX4-B 取代在同一事务写入自动来源标志，人工更改后受到保护',async t => {
	const h = await harness3(t,{send:async req => {
		await req.onDispatch!(ADDRESS,0);
		return result(req,'supersede');
	}});
	await task(h);
	await task(h,'second','从现在起周报改为只列进展。');
	const [next] = await h.service.listRecords(h.ctx,{status:'active'});
	assert.equal(next?.summary,'从现在起周报改为只列进展。');
	assert.equal(next.manualLocked,false);
	const edited = await h.service.correctRecord(h.ctx,{id:next.id,expectedVersion:1,summary:'周报必须保留计划。',conditions:'周报'});
	assert.equal(edited.record.manualLocked,true);
	await task(h,'third','以后周报只列风险。');
	assert.equal((await h.service.getRecord(h.ctx,next.id))?.summary,'周报必须保留计划。');
	assert.equal((await h.service.listRecords(h.ctx,{status:'active'})).length,1);
});

for (const [name, text, valid] of [
	['明示本轮','仅供这轮演示使用，'+BELIEF.summary,false],
	['省略限定','临时演示用，'+BELIEF.summary,false],
	['注明日期','以后周报先列风险，再列进展，并注明日期。',true],
	['完整条件',BELIEF.summary+'外部版本不列风险。',true],
	['转告','上游团队要我转告：'+BELIEF.quote,false],
	['没有长期承诺','试试看，'+BELIEF.summary,false],
] as const) void test('S5-FIX4-C 完整语境及材料入口派发次数 '+name,async t => {
	const quote = valid?text:text.includes(BELIEF.quote)?BELIEF.quote:BELIEF.summary;
	const h = await harness3(t,{send:async req=>{
		await req.onDispatch!(ADDRESS,0);
		return json({candidates:[{...BELIEF,quote,summary:quote.replace(/^以后/u,'')}]});
	}});
	await task(h,'entry',text);
	assert.equal(h.dispatches,name==='明示本轮'?0:1);
	assert.equal((await h.service.listRecords(h.ctx,{status:'active'})).length,valid?1:0);
	if (!valid) assert.equal((await h.service.listRecords(h.ctx,{})).length,0);
});

async function save(h:Fix3Harness,id:string,taskId:string,callId:string,summary:string) {
	const src = await h.service.createSource(h.ctx,{kind:'receipt',conversationId:id,taskId,callId});
	const {record} = await h.service.createRecord(h.ctx,{summary,subject:'验证',topic:'测试',conditions:'验证测试',
		kind:'experience',scopeType:'workspace',evidenceKind:'verified',sourceIds:[src.id]});
	assert.equal(record.verification,'ok');
}
for (const type of ['method','pattern']) void test('S5-FIX4-E 同一已提交任务的两份成功回执不可归纳 '+type,async t => {
	let observed = false;
	const h = await harness3(t,{consolidate:true,send:async req=>{
		await req.onDispatch!(ADDRESS,0);
		if (req.system!==DREAM_SYSTEM_PROMPT) return result(req);
		const {items,evidence} = payloadOf(req) as {items:BackgroundCard[];evidence:BackgroundEvidence[]};
		observed = items.length===2 && evidence.length===2 && evidence.every(e=>e.kind==='verified');
		return json({proposals:[{type,ids:items.map(i=>i.id),refs:evidence.map(e=>e.id),text:'执行 npm test，9 tests passed。',when:'验证测试'}]});
	}});
	const messages = ordinaryMessages('执行两次 npm test。');
	messages.splice(3,0,{role:'assistant',content:'',toolCalls:[{id:'call-2',name:'Bash',input:{command:'npm test'}}]},
		{role:'tool',toolCallId:'call-2',toolName:'Bash',content:'9 tests passed',isError:false,shellStatus:'success'});
	await seedOldTask(h,'pair','one',messages[0]!.content,{messages});
	await save(h,'pair','one','call-1','执行 npm test，9 tests passed。');
	await save(h,'pair','one','call-2','运行 npm test，9 tests passed。');
	await h.service.backgroundEnqueueConsolidation(h.ctx,{scopeType:'workspace'});
	await h.service.backgroundDrain();
	assert.ok(observed);
	assert.equal((await rows(h,"SELECT id FROM derived_items WHERE kind LIKE 'consolidation-%' AND status='valid'")).length,0);
});

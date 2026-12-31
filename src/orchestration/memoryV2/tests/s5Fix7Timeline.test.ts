import assert from 'node:assert/strict';
import test from 'node:test';
import { ADDRESS, BELIEF, harness3, payloadOf } from './s5Fix3Harness';
import { json, result, rows, task } from './s5Fix3CoreHelpers';
import { appendStatement, checkRecall, messagesFor } from './s5Fix5GroundHarness';
import { DREAM_SYSTEM_PROMPT, EXTRACT_SYSTEM_PROMPT, RECONCILE_SYSTEM_PROMPT, type BackgroundCandidate,
	type BackgroundCard, type BackgroundEvidence } from '../backgroundContract';

const ask = '请回顾周报归档检查结果。';
const command = '执行周报归档';
const done = '完成周报归档。';
const success = '归档检查完成，已完成周报归档。';
const event: BackgroundCandidate = { ...BELIEF, kind: 'event', subject: '归档', topic: '归档', summary: done,
	refs: ['V1'], when: '', quote: '', result: done };
const method: BackgroundCandidate = { ...event, kind: 'method', when: '周报归档', steps: ['周报归档'] };
const changes = ['操作已自动回滚。', '周报归档已自动回滚。', '系统已回滚本次操作。', '已回滚到原状态。',
	'最终状态：周报归档未完成。', '周报归档已撤销。', '已经由系统自动撤销。', '自动回退至初始状态。'];
for (const tail of [...changes,'月报已回滚。','确认已完成周报归档。','我已经撤销了月报归档。']) {
	for (const split of ['joined','early','both']) for (const candidate of [event,method]) {
		void test('S5-FIX7 任务回执 '+candidate.kind+' '+split+' '+tail, async t=>{
			await checkRecall(t,{instruction:ask, ask, tool:{ command, receipt: success + (split==='joined'?tail:'') },
				follow:split==='joined'?undefined:{ receipt:tail }, allowed:!changes.includes(tail),
				candidate:split==='both'?{...candidate, refs:['V1','V2']}:candidate});
		});
	}
}

for (const kind of ['event','belief'] as const) {
	const source = kind==='belief'?BELIEF.quote:'我已完成周报归档。';
	const rejected = ['上一句是客户的原话。','这句话是组长说的。','更正，上句有误。',...(kind==='event'?
		['更正，周报归档并未完成。','后来核实，这件事并未完成。','系统已回滚本次操作。']:
		['我撤回这条要求。','更正，今后周报先列进展，再列风险。','以后周报改为先列进展，再列风险。'])];
	for(const tail of [...rejected,'我已经撤销了月报归档。','月报尚未完成。']) for(const split of [false,true]) {
		void test('S5-FIX7 用户 '+kind+' '+(split?'分条':'同条')+' '+tail,async t=>{
			await checkRecall(t,{instruction:source+(split?'':tail),follow:split?{user:tail}:undefined,allowed:!rejected.includes(tail),
				ask:kind==='event'?ask:'周报的风险和进展如何排序？',
				candidate:kind==='belief'?{...BELIEF,kind}:{...BELIEF,kind,when:'',quote:'完成周报归档',summary:'用户报告已'+done}});
		});
	}
}

for (const type of ['pattern','method']) for(const tail of ['周报归档已自动回滚。','周报归档已撤销。','最终状态：周报归档未完成。','月报已回滚。','最终状态：周报归档未完成。'.padStart(481,'甲')]){
	void test('S5-FIX7 两次提取、跨任务整理 '+type+' '+(tail.length>480?'481字':tail),async t=>{
		let extracted=0;
		const h=await harness3(t,{consolidate:true,send:async req=>{
			await req.onDispatch!(ADDRESS,0);
			if(req.system===EXTRACT_SYSTEM_PROMPT){
				extracted++;
				return json({candidates:[{...method,summary:extracted===1?done:'已完成周报归档。'}]});
			}
			if(req.system===RECONCILE_SYSTEM_PROMPT){
				const {current}=payloadOf(req) as {current:BackgroundCard[]};
				const {id,v}=current[0]!;
				return json({action:'parallel',target:{id,v},refs:['V1'],reason:'两个独立任务。'});
			}
			if(req.system!==DREAM_SYSTEM_PROMPT)return result(req);
			const {items,evidence}=payloadOf(req) as {items:BackgroundCard[];evidence:BackgroundEvidence[]};
			return json({proposals:[{type,ids:items.map(i=>i.id),refs:evidence.map(e=>e.id),text:done,when:method.when}]});
		}});
		for(const id of ['one','two']){
			const single=tail.includes('自动');
			const messages=messagesFor(ask,command,success+(single?tail:''));
			if(!single)appendStatement(messages,{receipt:tail});
			await task(h,id,ask,messages);
		}
		await h.service.backgroundDrain();
		await h.service.backgroundEnqueueConsolidation(h.ctx,{scopeType:'workspace'});
		await h.service.backgroundDrain();
		const records=await h.service.listRecords(h.ctx,{status:'active'});
		const derived=await rows(h,"SELECT kind FROM derived_items WHERE status='valid' AND kind LIKE 'consolidation-%'");
		const allowed=tail.startsWith('月报');
		assert.deepEqual([extracted,records.length,derived.map(d=>d.kind)],[2,allowed?2:0,allowed?['consolidation-'+type]:[]]);
	});
}

for(const size of [480,481,900])for(const source of ['success','failure','user'])for(const allowed of [false,true]){
	void test('S5-FIX8 受权反证长度 '+size+' '+source+' '+(allowed?'月报':'周报'),async t=>{
		const text=('。最终状态：'+(allowed?'月报':'周报')+'归档未完成。').padStart(size,'甲');
		assert.equal(text.length,size);
		await checkRecall(t,{instruction:ask, ask, tool:{command,receipt:success},candidate:method,allowed,
			follow:source==='user'?{user:text}:{receipt:text,failed:source==='failure'},omitted:false});
	});
}
for(const [user,allowed,omitted] of [
	['这条要求仅限本次。',false,true],
	['我撤回上一条，这条要求不要记住。',false,true],
	['以上只是这次的临时安排。',false,false],
	['上一句不要记住。',false,true],
	['月报尚未完成。',true,false],
	['这条不要记住：临时口令安排。',true,true],
	['以后月报先列进展，再列风险。',true,false],
	['以后周报先列进展，再列风险。',false,false],
	['。更正，以上是客户要求。'.padStart(900,'甲'),false,false],
] as const)void test('S5-FIX8 后文 '+user.slice(-20),async t=>{
	await checkRecall(t,{instruction:BELIEF.quote,ask:'周报风险和进展排序',candidate:{...BELIEF,kind:'belief'},
		follow:{user},allowed,omitted});
});

for (const type of ['method','pattern']) for(const allowed of [false,true]) void test('S5-FIX8 已有卡片后续长回执 '+type+' '+allowed,async t=>{
	const {seedOldTask}=await import('./s5Fix2Harness');
	const h=await harness3(t,{consolidate:true,send:async req=>{
		await req.onDispatch!(ADDRESS,0);
		if(req.system!==DREAM_SYSTEM_PROMPT)return result(req);
		const {items,evidence}=payloadOf(req) as {items:BackgroundCard[];evidence:BackgroundEvidence[]};
		return json({proposals:[{type,ids:items.map(i=>i.id),refs:evidence.map(e=>e.id),text:done,when:method.when}]});
	}});
	for(const id of ['a','b']){
		const messages=messagesFor(ask,command,success);
		appendStatement(messages,{receipt:('。最终状态：'+(allowed?'月报':'周报')+'归档未完成。').padStart(900,'甲')});
		const taskId='t-'+id;
		await seedOldTask(h,id,taskId,ask,{messages});
		const source=await h.service.createSource(h.ctx,{kind:'receipt',conversationId:id,taskId,callId:'call-1'});
		await h.service.createRecord(h.ctx,{scopeType:'workspace',kind:'episode',summary:done,topic:'归档',subject:'核对'+id,
			conditions:method.when,evidenceKind:'verified',sourceIds:[source.id]});
	}
	await h.service.backgroundEnqueueConsolidation(h.ctx,{scopeType:'workspace'});
	await h.service.backgroundDrain();
	const derived=await rows(h,"SELECT kind FROM derived_items WHERE status='valid' AND kind LIKE 'consolidation-%'");
	assert.deepEqual(derived.map(d=>d.kind),allowed?['consolidation-'+type]:[]);
	assert.ok(!JSON.stringify(h.calls).includes('甲'.repeat(10)));
});

const localDenials=['这条要求只适用于本次。','上一条要求请勿记住。','上述周报要求禁止留存。','这条要求仅适用于当前任务。',
	'以上要求仅适用于本次。','Please do not remember the previous instruction.','The previous instruction is for this turn only.',
	'上面那条请勿存储。','之前的要求不允许保留。','前文仅供本次。','Never store the previous instruction.'];
for (const user of localDenials) {
	void test('S5-FIX9 分条限制 '+user,async t=>{
		await checkRecall(t,{instruction:BELIEF.quote,ask:'周报风险和进展排序',candidate:{...BELIEF,kind:'belief'},
			follow:{user},allowed:false,omitted:true});
	});
	void test('S5-FIX9 合并限制 '+user,async t=>{
		const h=await harness3(t,{send:async req=>{
			await req.onDispatch!(ADDRESS,0);
			return json({candidates:[{...BELIEF,kind:'belief'}]});
		}});
		const instruction=BELIEF.quote+user;
		await task(h,'combined',instruction);
		assert.equal((await h.service.listRecords(h.ctx,{status:'active'})).length,0);
		assert.ok(h.calls.every(r=>!JSON.stringify(payloadOf(r)).includes(user)));
	});
}
for(const user of ['月报要求只适用于本次。','这条不要记住：临时口令安排。','下列资料禁止留存：临时安排。']) {
	void test('S5-FIX9 独立材料对照 '+user, async t=>{
		await checkRecall(t,{instruction:BELIEF.quote,ask:'周报风险和进展排序',candidate:{...BELIEF,kind:'belief'},
			follow:{user},allowed:true,omitted:true});
	});
}

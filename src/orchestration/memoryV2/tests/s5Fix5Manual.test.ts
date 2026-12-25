import assert from 'node:assert/strict';
import test from 'node:test';
import { ADDRESS, BELIEF, CHAT, harness3 } from './s5Fix3Harness';
import { task, json, rows } from './s5Fix3CoreHelpers';

const cases: [string,string,string,'conflict'|'same'|'separate',string?,string?,string?,string?][] = [
	['全部','所有周报先列风险，再列进展。','周报只列进展。','conflict'],
	['团队','团队周报先列风险，再列进展。','团队周报只列进展。','conflict'],
	['时间','每周的周报要先列风险，再列进展。','周报只列进展。','conflict'],
	['收件人','发给团队的周报必须先列风险，再列进展。','发给团队的周报只列进展。','conflict'],
	['句中','风险必须放在周报首位。','周报只列进展。','conflict'],
	['其他对象','异常必须放在巡检报告的第一行。','巡检报告只列正常情况。','conflict','','','巡检报告','巡检报告'],
	['明示对象','所有周报先列风险，再列进展。','周报只列进展。','conflict','周报'],
	['明示条件','所有周报先列风险，再列进展。','周报只列进展。','conflict','','周报'],
	['同文','团队周报先列风险，再列进展。','团队周报先列风险，再列进展。','same'],
	['同文条件嵌入','发给团队的周报先列风险，再列进展。','发给团队的周报先列风险，再列进展。','same','','','周报','发给团队的周报'],
	['同文明示对象',BELIEF.summary,BELIEF.summary,'same','周报','周报'],
	['无关','每周的项目会议必须先讲进展。','周报只列进展。','separate'],
	['对象只在条件','风险必须列首位。','团队周报只列进展。','conflict','','发给团队的周报'],
	['不同条件','内部周报风险必须列首位。','外发周报只列进展。','separate','周报','内部周报','周报','外发周报'],
	['不同条件省略对象','内部周报风险必须列首位。','外发周报只列进展。','separate','','内部周报','周报','外发周报'],
	['正文条件不同','内部周报风险必须列首位。','外发周报只列进展。','separate','','','周报','外发周报'],
	['内容限定不是受众','每份周报必须先列内部进度。','周报只列外部进度。','conflict'],
	['正文后置限定','周报针对内部使用时先列风险。','外发周报只列进展。','separate','','','周报','外发周报'],
	['不同范围重叠字词','团队月报先列风险，再列进展。','团队周报只列进展。','separate'],
];
for (const [name,summary,update,expected,manualSubject,conditions,subject='周报',when=subject] of cases) {
	void test('S5-FIX5-B 手工正文、范围与跨会话召回 '+name,async t=>{
		const quote='以后'+update;
		const h=await harness3(t,{send:async req=>{
			await req.onDispatch!(ADDRESS,0);
			return json({candidates:[{...BELIEF,subject,topic:subject,summary:update,when,quote}]});
		}});
		const {record}=await h.service.createRecord({...h.ctx,conversationId:'first'},{summary,scopeType:'workspace',
			...(manualSubject?{subject:manualSubject}:{}),...(conditions?{conditions}:{})});
		await task(h,'second',quote);
		const instruction='帮我起草发给团队的'+subject+'。';
		const ctx={...h.ctx,conversationId:'third',taskId:'third-query',targetVersion:'later-version',recipient:CHAT};
		const grant=await h.service.captureGrant(ctx,{request:{conversationId:'third',instruction,refs:[]},entry:'agent',capturedBy:'submit',
			recipient:CHAT,workspace:h.ctx.workspace,taskId:'third-query',targetVersion:'later-version'});
		const cards=(await h.service.quickPrepare(ctx,{instruction,grant})).recallCards;
		const manual=await h.service.getRecord(h.ctx,record.id);
		const statuses=(await rows(h,'SELECT status FROM records')).map(r=>r.status).sort();
		t.diagnostic(JSON.stringify({statuses,recalled:cards.map(c=>c.recordId===record.id?'manual':'other')}));
		assert.deepEqual([h.dispatches,manual?.summary,manual?.status,manual?.version,manual?.manualLocked],[1,summary,'active',1,true]);
		assert.deepEqual(statuses,expected==='conflict'?['active','conflict']:expected==='same'?['active']:['active','active']);
		if (expected!=='separate') assert.deepEqual(cards.map(c=>[c.recordId===record.id,c.version]),[[true,1]]);
	});
}

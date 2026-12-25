import assert from 'node:assert/strict';
import test from 'node:test';
import { ADDRESS, BELIEF, CHAT, harness3, ordinaryMessages } from './s5Fix3Harness';
import { task, json } from './s5Fix3CoreHelpers';

for (const mode of ['verified','user','deferred','suggested','unproven-time','quoted-action','separate-instruction']) {
	void test('S5-FIX4-C 分清经历、意向和条件范围 '+mode,async t=>{
		const instruction = mode==='verified'?'请运行 npm test。':mode==='user'?'我已完成周报归档。'
			:mode==='deferred'?'我预计下周会完成周报归档。':mode==='suggested'?'同事建议以后周报先列风险，再列进展。'
			:mode==='unproven-time'?BELIEF.quote:mode==='quoted-action'?'上级说：“我已完成周报归档。”':'今天仅在预览时这样写。'+BELIEF.quote;
		const verified = mode==='verified';
		const event = verified || ['user','deferred','quoted-action'].includes(mode);
		const candidate = verified ? {...BELIEF,kind:'event',topic:'测试',subject:'测试',when:'',summary:'运行 npm test，9 tests passed。',refs:['V1'],quote:'',result:'9 tests passed'}
			:event ? {...BELIEF,kind:'event',summary:'用户报告已完成周报归档。',when:'',quote:mode==='quoted-action'?'我已完成周报归档。':instruction}
				:{...BELIEF,when:mode==='unproven-time'?'每月 3 日管理层签字后':'周报'};
		const h = await harness3(t,{send:async req=>{await req.onDispatch!(ADDRESS,0);return json({candidates:[candidate]});}});
		await task(h,'original',instruction,ordinaryMessages(instruction));
		assert.equal(h.dispatches,1);
		const records = await h.service.listRecords(h.ctx,{status:'active'});
		const ctx = {...h.ctx,conversationId:'other',taskId:'lookup',targetVersion:'other-version',recipient:CHAT};
		const ask = verified ? '如何运行 npm test 得到 9 tests passed？':'帮我起草这周的周报，核对周报归档。';
		const grant = await h.service.captureGrant(ctx,{request:{instruction:ask,conversationId:'other',refs:[]},entry:'agent',
			capturedBy:'submit',recipient:CHAT,workspace:h.ctx.workspace,taskId:'lookup',targetVersion:'other-version'});
		const prepared = await h.service.quickPrepare(ctx,{instruction:ask,grant});
		const expected = verified || mode==='user'?1:0;
		assert.deepEqual([records.length,prepared.recallCards.length],[expected,expected]);
		if (expected) assert.equal(records[0]?.evidenceKind,verified?'verified':'unverified');
	});
}

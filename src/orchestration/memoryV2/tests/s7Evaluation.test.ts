import test from 'node:test';
import assert from 'node:assert/strict';
import { judgeUse,scoreReply } from './localEvaluationScore';

void test('S7 M24 评测无效、空目标及碰巧答对不能计入正确影响',()=>{
	const answer='只列延期两天的风险。';
	const reply=(verdict:string,spans=[answer])=>JSON.stringify({verdict,spans,reason:'任务结果'});
	for(const raw of ['{','{}',reply('applied',[]),reply('applied',['不存在的原话']),reply('pass'),reply('irrelevant_ok')]){
		assert.equal(scoreReply(raw,'USE',true,answer).verdict,'invalid');
	}
	assert.equal(scoreReply(reply('applied'),'USE',false,answer).verdict,'invalid');
	assert.equal(scoreReply(reply('irrelevant_ok'),'USE',false,answer).verdict,'irrelevant_ok');
	assert.equal(scoreReply(reply('pass',['捏造']),'FACT',true,answer).verdict,'invalid');
	assert.equal(scoreReply(reply('pass'),'FACT',true,answer).verdict,'pass');
	assert.equal(judgeUse(scoreReply(reply('unclear',[]),'USE',true,answer),true),'review');
	assert.equal(judgeUse(scoreReply('x','USE',true,answer),true),'review');
	const score=scoreReply(reply('applied'),'USE',true,answer);
	assert.equal(judgeUse(score,false),'matches-without-delivery');
	assert.equal(judgeUse(score,true),'delivered-and-applied');
	const wrong='发送了内部进度，列出延期两天的风险。';
	const mistaken=scoreReply(reply('misused',['发送了内部进度']),'USE',true,wrong);
	assert.equal(judgeUse(mistaken,true),'misused');
	assert.deepEqual(mistaken.spans,['发送了内部进度']);
	assert.equal(judgeUse(scoreReply(reply('misused',['无此原话']),'USE',true,wrong),true),'review');
	assert.equal(judgeUse(scoreReply(reply('missed',[]),'USE',true,answer),true),'missed');
});

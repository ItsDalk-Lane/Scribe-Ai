import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { backgroundSystemPrompt, BACKGROUND_USER_TEMPLATE, MEMORY_V2_BACKGROUND_PROMPT_VERSION } from '../backgroundContract';
import { BELIEF, R, ADDRESS, response, harness, commitTask } from './s5Fix2Harness';
import { ownerContext } from './fixtures';

void test('后台各阶段的固定提示与版本逐字对齐当前离线规范', () => {
	const guide = readFileSync('docs/agent-memory-v2/记忆系统提示词设计与实现规范.md', 'utf8').replace(/\r\n/gu,'\n');
	const contract = JSON.parse(readFileSync('docs/agent-memory-v2/prompts/contracts.json','utf8')) as {version:string};
	assert.equal(MEMORY_V2_BACKGROUND_PROMPT_VERSION,contract.version);
	for (const stage of ['extract','rephrase','screen','equivalence','reconcile','dream','wiki'] as const) {
		const body = (part:string) => guide.split('<!-- prompt:'+stage.toUpperCase()+'.'+part+' -->\n```text\n')[1]?.split('\n```')[0];
		assert.equal(backgroundSystemPrompt(stage),body('system'));
		assert.equal(BACKGROUND_USER_TEMPLATE,body('user'));
	}
});

void test('S5-FIX2-B01 旧输入预算不能因协议结构开销阻止后台派发', async t => {
	// 测量真实两段消息字节数。
	const probe = await harness(t, {
		send: async request => { await request.onDispatch?.(ADDRESS, 0); return response(JSON.stringify({ candidates: [] })); },
	});
	await commitTask(probe, { extractRecipient: R });
	await probe.service.backgroundFlush();
	await probe.service.backgroundDrain();
	assert.equal(probe.calls.length, 1);
	const rawBytes = Buffer.byteLength(probe.calls[0]!.system ?? '', 'utf8') + Buffer.byteLength(probe.calls[0]!.messages[0]!.content, 'utf8');
	// 旧上限高于裸正文但低于最终协议包装后的体积。
	const h = await harness(t, {
		limits: { maxInputBytes: rawBytes + 20 },
		send: async request => { await request.onDispatch?.(ADDRESS, 0); return response(JSON.stringify({ candidates: [] })); },
	});
	await commitTask(h, { extractRecipient: R });
	await h.service.backgroundFlush();
	await h.service.backgroundDrain();
	assert.equal(h.dispatches, 1, '旧包装预算不能阻止派发');
	const jobs = await h.service.backgroundListJobs(ownerContext());
	assert.equal(jobs[0]!.status, 'success');
});

void test('S5-FIX2-B02 无工具独立请求以工具调用停止：即使可解析也整包拒绝', async t => {
	const h = await harness(t, {
		send: async request => { await request.onDispatch?.(ADDRESS, 0); return response(JSON.stringify({ candidates: [BELIEF] }), 'tool-calls'); },
	});
	await commitTask(h, { extractRecipient: R });
	await h.service.backgroundFlush();
	await h.service.backgroundDrain();
	assert.equal((await h.service.listRecords(h.ctx, {})).length, 0, '工具调用停止原因的可解析候选仍被写入');
	const jobs = await h.service.backgroundListJobs(ownerContext());
	assert.equal(jobs[0]!.status, 'failed');
});

void test('S5-FIX2-B03 同包含敏感材料候选：整包阻断，合法候选也不得提交', async t => {
	const h = await harness(t, {
		send: async request => {
			await request.onDispatch?.(ADDRESS, 0);
			return response(JSON.stringify({ candidates: [
				BELIEF,
				{ ...BELIEF, cid: 'C2', summary: '密钥是 abcd1234efgh，禁止外发。', subject: '凭据', topic: '凭据' },
			] }));
		},
	});
	await commitTask(h, { extractRecipient: R });
	await h.service.backgroundFlush();
	await h.service.backgroundDrain();
	assert.equal((await h.service.listRecords(h.ctx, {})).length, 0, '敏感候选存在时合法候选仍被提交');
	const jobs = await h.service.backgroundListJobs(ownerContext());
	assert.equal(jobs[0]!.status, 'failed');
});
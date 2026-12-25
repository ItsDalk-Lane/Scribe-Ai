import assert from 'node:assert/strict';
import test from 'node:test';
import { BELIEF, R, ADDRESS, response, harness, commitTask } from './s5Fix2Harness';
import { ownerContext } from './fixtures';

/** S5-FIX2 组 7：最终协议结构开销预算、非正常结束拒绝、敏感内容整包阻断。 */

void test('S5-FIX2-B01 输入预算计入最终协议消息与结构开销', async t => {
	// 先用大预算测量真实两段消息字节数。
	const probe = await harness(t, {
		send: async request => { await request.onDispatch?.(ADDRESS, 0); return response(JSON.stringify({ candidates: [] })); },
	});
	await commitTask(probe, { extractRecipient: R });
	await probe.service.backgroundFlush();
	await probe.service.backgroundDrain();
	assert.equal(probe.calls.length, 1);
	const rawBytes = Buffer.byteLength(probe.calls[0]!.system ?? '', 'utf8') + Buffer.byteLength(probe.calls[0]!.messages[0]!.content, 'utf8');
	// 上限高于裸正文但低于最终协议包装后的体积：必须拒绝。
	const h = await harness(t, {
		limits: { maxInputBytes: rawBytes + 20 },
		send: async request => { await request.onDispatch?.(ADDRESS, 0); return response(JSON.stringify({ candidates: [] })); },
	});
	await commitTask(h, { extractRecipient: R });
	await h.service.backgroundFlush();
	await h.service.backgroundDrain();
	assert.equal(h.dispatches, 0, '实际包装开销没有进入预算，超限请求仍被派发');
	const jobs = await h.service.backgroundListJobs(ownerContext());
	assert.equal(jobs[0]!.error, 'input-budget');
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
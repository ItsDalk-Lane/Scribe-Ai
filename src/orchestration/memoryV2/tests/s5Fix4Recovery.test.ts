import assert from 'node:assert/strict';
import test from 'node:test';
import { ADDRESS, BELIEF, R, harness3, makeService, commitTask3, quotaCounts, startEntry, messagesEntry, ordinaryMessages, type Fix3Harness } from './s5Fix3Harness';
import { seedOldTask } from './s5Fix2Harness';
import { finishEntry } from './fixtures';
import { result, rows, task } from './s5Fix3CoreHelpers';
import { RECONCILE_SYSTEM_PROMPT } from '../backgroundContract';

async function confirm(h: Fix3Harness) {
	const preview = await h.service.previewHistoryExtraction(h.ctx, { conversationIds:['origin'], recipient:R });
	assert.equal(preview.available.length, 1);
	const grant = await h.service.authorizeHistoryExtraction(h.ctx, { token:preview.token, confirm:true });
	return h.service.backgroundEnqueueHistory(h.ctx, grant);
}
function interrupt(h:Fix3Harness) {
	const load = h.raw.load.bind(h.raw);
	h.raw.load = async (...args) => {
		h.raw.load = load;
		assert.equal(args[0],'origin');
		throw new Error('虚构存储暂时不可用');
	};
}

for (const mode of ['auto','history','confirm-again','pre-dispatch','received','restart','replaced','denied','deleted','normal']) {
	void test('S5-FIX4-A 正式提取、短暂不可读与恢复 ' + mode, async t => {
		let sent = 0;
		const after = ['received','restart','replaced','denied'].includes(mode);
		const h = await harness3(t,{ send:async (req,self) => {
			await req.onDispatch!(ADDRESS,0);
			if (++sent === 1 && after) interrupt(self);
			return result(req);
		} });
		if (mode === 'auto') {
			await commitTask3(h,{ id:'origin', taskId:'old', extractRecipient:R });
			await h.service.backgroundFlush();
		} else {
			await seedOldTask(h,'origin','old',BELIEF.quote);
			assert.equal(await confirm(h),1);
		}
		const job = (await h.service.backgroundListJobs(h.ctx)).find(j => j.kind === 'extract')!;
		assert.equal(job.status,'queued');
		if (mode === 'pre-dispatch') h.gate = () => { h.gate = undefined; interrupt(h); };
		else if (mode === 'deleted') await h.raw.delete('origin');
		else if (!after && mode !== 'normal') interrupt(h);
		await h.service.backgroundDrain();
		const readJob = async () => (await h.service.backgroundListJobs(h.ctx)).find(j => j.id === job.id)!;
		const first = await readJob();
		t.diagnostic(JSON.stringify({first:first.status,error:first.error,sent}));
		if (mode === 'deleted') {
			assert.equal(await h.service.backgroundRetry(job.id, h.ctx),false);
			assert.equal(sent,0);
			return;
		}
		if (mode !== 'normal') {
			assert.equal(sent,after ? 1 : 0);
			assert.equal((await h.service.listRecords(h.ctx,{})).length,0);
			const progress = (await rows(h,'SELECT progress_json FROM background_jobs WHERE id=?',job.id))[0]?.progress_json ?? '';
			assert.ok(typeof progress === 'string');
			assert.ok(!progress.includes('风险'));
			if (mode === 'restart') {
				await h.service.dispose();
				h.service = makeService(t,h.vault,{conversations:h.raw,background:{resolveExtractReceiver:()=>R,idleDelayMs:60000,
					send:async req => { await req.onDispatch!(ADDRESS,0); sent++; return result(req); }}});
				await h.service.backgroundRecover();
			}
			if (mode === 'replaced') {
				const instruction = '以后周报只列进展。';
				await h.raw.replaceFrom('origin','old',[startEntry('origin','old',instruction,{workspace:h.ctx.workspace}),messagesEntry('old',ordinaryMessages(instruction)),finishEntry('old','done')]);
			}
			if (mode === 'denied') h.authorize.allowed = false;
			if (mode === 'confirm-again') assert.equal(await confirm(h),1);
			else assert.ok(await h.service.backgroundRetry(job.id, h.ctx),'应保留重新核验机会');
			assert.equal(first.error,'source-unreadable');
			if (after) assert.ok(progress.includes('locators'));
			await h.service.backgroundDrain();
			await h.service.backgroundDrain();
		}
		const ended = await readJob();
		const records = await h.service.listRecords(h.ctx,{status:'active'});
		const stale = ['denied','replaced'].includes(mode);
		assert.deepEqual([sent,records.length,await quotaCounts(h.service.dbPath)], [1,stale?0:1,{day:1,month:1}]);
		if (stale) assert.ok(['stale','cancelled'].includes(ended.status));
		else {
			assert.equal(ended.status,'success');
			assert.equal(records[0]?.summary,BELIEF.summary);
			assert.equal(await confirm(h),0);
		}
		assert.equal(await h.service.backgroundRetry(job.id, h.ctx),false);
	});
}

void test('S5-FIX4-A 裁决已返回后读失败，重核相同版本不重发裁决',async t => {
	let reconciles = 0;
	const h = await harness3(t,{send:async (req,self) => {
		await req.onDispatch!(ADDRESS,0);
		if (req.system === RECONCILE_SYSTEM_PROMPT && ++reconciles === 1) interrupt(self);
		return result(req);
	}});
	await task(h,'first');
	await task(h,'origin','以后外发周报只列风险。');
	const job = (await h.service.backgroundListJobs(h.ctx)).find(j => j.conversationId === 'origin')!;
	assert.equal(reconciles,1);
	assert.equal((await h.service.listRecords(h.ctx,{})).length,1);
	assert.ok(await h.service.backgroundRetry(job.id, h.ctx));
	await h.service.backgroundDrain();
	assert.deepEqual([reconciles,h.dispatches,(await h.service.listRecords(h.ctx,{status:'active'})).length],[1,3,2]);
});

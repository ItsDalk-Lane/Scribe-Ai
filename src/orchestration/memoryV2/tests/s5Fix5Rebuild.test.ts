import assert from 'node:assert/strict';
import test from 'node:test';
import { ADDRESS, harness3, payloadOf, waitFor, quotaCounts } from './s5Fix3Harness';
import { json, result, rows } from './s5Fix3CoreHelpers';
import { DREAM_SYSTEM_PROMPT, WIKI_SYSTEM_PROMPT, type BackgroundCard } from '../backgroundContract';

for (const mode of ['disable','forget','stale-disable','stale-forget','unchanged','unchanged-queued','return-twice','revoked']) {
	void test('S5-FIX5-D 同一基础集合再次出现 '+mode,async t=>{
		let now=100000;
		const calls:string[]=[];
		const h=await harness3(t,{now:()=>now,consolidate:true,idleDelayMs:mode.startsWith('stale')||mode==='unchanged-queued'?60000:80,send:async req=>{
			await req.onDispatch!(ADDRESS,0);
			const {items}=payloadOf(req) as {items:BackgroundCard[]};
			calls.push((req.system===DREAM_SYSTEM_PROMPT?'dream':'wiki')+items.length);
			if (req.system!==WIKI_SYSTEM_PROMPT) return result(req);
			return json({summary:items.map(i=>({text:i.text,ids:[i.id]})),timeline:[],links:items.map(i=>i.id),gaps:[]});
		}});
		const ctx=h.ctx;
		const add=async (what:string)=>(await h.service.createRecord(ctx,{scopeType:'workspace',subject:'周报',topic:'周报',summary:'周报须注明'+what+'。'})).record;
		const queue=()=>h.service.backgroundEnqueueConsolidation(ctx,{scopeType:'workspace',topic:'周报'});
		const valid=()=>rows(h,"SELECT id, content FROM derived_items WHERE kind='wiki' AND status='valid'");
		async function settled(size:number) {
			now+=600000;await h.service.backgroundDrain();
			const ready=await waitFor(async()=>{
				const jobs=await h.service.backgroundListJobs(ctx);
				return calls.length>=size && !jobs.some(j=>j.status==='running'||j.status==='queued');
			},1500);
			const jobs = await h.service.backgroundListJobs(ctx);
			assert.ok(ready, JSON.stringify({calls,size,jobs:jobs.map(j=>[j.kind,j.status,j.error])}));
			assert.equal(calls.length,size);
			assert.equal((await valid()).length,1);
			assert.deepEqual(await quotaCounts(h.service.dbPath),{day:size,month:size});
		}
		const progress=await add('进度');
		const risk=await add('风险');
		const stale=mode.startsWith('stale');
		if (stale || mode==='unchanged-queued') await queue();
		else {
			await settled(1);
			assert.equal((await valid()).length,1);
		}
		const rounds=mode.startsWith('unchanged')?0:mode==='return-twice'?2:1;
		for (let step=0;step<rounds;step++) {
			const extra=await add('计划'+step);
			if (stale) await queue();
			else {
				await settled(2+step*2);
				assert.match(String((await valid())[0]?.content),/计划/u);
			}
			if (mode==='revoked') await h.service.updateLibrarySettings(ctx,{masterEnabled:false});
			const input={id:extra.id,expectedVersion:extra.version};
			if (mode.endsWith('forget')) await h.service.forgetRecord(ctx,input);
			else await h.service.disableRecord(ctx,input);
			if (stale) await queue();
			else if (mode!=='revoked') await settled(3+step*2);
		}
		if (mode==='revoked') {
			await h.service.backgroundDrain();
			assert.deepEqual([calls.length,(await valid()).length],[2,0]);
			return;
		}
		if (stale || mode==='unchanged-queued') {
			await queue();
			await h.service.backgroundDrain();
		}
		const auto=(await valid()).length;
		const beforeExplicit=calls.length;
		// 显式请求应能看到自动维护生成的结果，不应再发相同请求。
		await queue();
		await h.service.backgroundDrain();
		await h.service.backgroundDrain();
		const pages=await valid();
		const history=await h.service.backgroundListJobs(ctx);
		t.diagnostic(JSON.stringify({calls,beforeExplicit,auto,valid:pages.length,jobs:history.filter(j=>j.kind!=='index').map(j=>[j.kind,j.status])}));
		const count=stale?1:1+rounds*2;
		assert.deepEqual([auto,pages.length,beforeExplicit,calls.length,await quotaCounts(h.service.dbPath)],[1,1,count,count,{day:count,month:count}]);
		const expected=['wiki2'];
		if (!stale) for (let n=0;n<rounds;n++) expected.push('wiki3','wiki2');
		assert.deepEqual(calls.sort(),expected.sort());
		assert.doesNotMatch(String(pages[0]?.content),/计划/u);
		assert.match(String(pages[0]?.content),/进度/u);
		assert.match(String(pages[0]?.content),/风险/u);
		const inputs=await rows(h,'SELECT record_id, version FROM derived_inputs WHERE derived_id=?',String(pages[0]!.id));
		assert.deepEqual(inputs.map(r=>[r.record_id,r.version]).sort(),[[progress.id,1],[risk.id,1]].sort());
	});
}

void test('S5-FIX5-D 单卡自动空操作不能挡住明确要求的主题维护',async t=>{
	const h=await harness3(t,{consolidate:true,send:async req=>{
		await req.onDispatch!(ADDRESS,0);
		return result(req);
	}});
	await h.service.createRecord(h.ctx,{scopeType:'workspace',subject:'周报',topic:'周报',summary:'周报先列风险。'});
	await h.service.backgroundDrain();
	assert.equal(h.dispatches,0);
	for (let repeat=0; repeat<2;repeat++) {
		await h.service.backgroundEnqueueConsolidation(h.ctx,{scopeType:'workspace',topic:'周报'});
		await h.service.backgroundDrain();
	}
	const pages=await rows(h,"SELECT content FROM derived_items WHERE kind='wiki' AND status='valid'");
	assert.deepEqual([h.dispatches,pages.length],[1,1]);
	assert.match(String(pages[0]?.content),/风险/u);
});

for (const setup of ['empty','was-visible']) void test('S5-FIX5-D 有效空响应不重复计费或沿用旧主题 '+setup,async t=>{
	let wiki=0;
	const h=await harness3(t,{consolidate:true,send:async req=>{
		await req.onDispatch!(ADDRESS,0);
		if (req.system!==WIKI_SYSTEM_PROMPT) return result(req);
		wiki++;
		if (setup==='was-visible' && wiki===1) return result(req);
		return json({summary:[],timeline:[],links:[],gaps:[]});
	}});
	const add=async (summary:string)=>h.service.createRecord(h.ctx,{scopeType:'workspace',summary,subject:'周报',topic:'周报'});
	const sync=async()=>{
		await h.service.backgroundEnqueueConsolidation(h.ctx,{scopeType:'workspace',topic:'周报'});
		await h.service.backgroundDrain();
	};
	await add('周报先列风险。');
	await add('周报再列进展。');
	await sync();
	if (setup==='was-visible') {
		assert.equal((await rows(h,"SELECT id FROM derived_items WHERE kind='wiki' AND status='valid'")).length,1);
		await add('周报注明计划。');
		await sync();
	}
	const before=h.dispatches;
	await sync();
	await sync();
	const pages=await rows(h,"SELECT id FROM derived_items WHERE kind='wiki' AND status='valid'");
	assert.deepEqual([wiki,h.dispatches,pages.length],[setup==='empty'?1:2,before,0]);
});

void test('S5-FIX5-D 暂停期间的单卡自动待办不会吞掉显式主题请求',async t=>{
	const h=await harness3(t,{consolidate:true,send:async req=>{
		await req.onDispatch!(ADDRESS,0);
		return result(req);
	}});
	h.service.backgroundPause();
	await h.service.createRecord(h.ctx,{scopeType:'workspace',subject:'周报',topic:'周报',summary:'周报注明进度。'});
	await h.service.backgroundDrain();
	const first=(await h.service.backgroundListJobs(h.ctx)).filter(j=>j.kind==='wiki'&&j.status==='queued');
	assert.equal(first.length,0);
	await h.service.backgroundEnqueueConsolidation(h.ctx,{scopeType:'workspace',topic:'周报'});
	assert.equal(h.dispatches,0);
	h.service.backgroundResume();
	await h.service.backgroundDrain();
	await h.service.backgroundDrain();
	const pages=await rows(h,"SELECT content FROM derived_items WHERE kind='wiki' AND status='valid'");
	assert.deepEqual([h.dispatches,pages.length],[1,1]);
});

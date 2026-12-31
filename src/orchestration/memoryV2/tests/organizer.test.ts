import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeService } from './fixtures';
import { organizerKey } from '../recipientConsent';
import { normalizeBackgroundSettings } from '../settings';
import { harness, commitTask, R, ADDRESS, response, openDb, payloadOf, BELIEF } from './s5Fix2Harness';

void test('A05/A06 单一模型，无旧授权、次数和固定收发预算，未配置时不回退',async t=>{
	const legacy={extractAuthorized:false,consolidateAuthorized:false,dailyLimit:0,monthlyLimit:0,maxOutputTokens:1,maxInputBytes:1};
	assert.deepEqual(normalizeBackgroundSettings({...legacy,model:R}),{model:{providerId:R.providerId,model:R.model},paused:false,skillsEnabled:false});
	const h=await harness(t,{limits:legacy,send:async request=>{
		assert.equal(request.maxTokens,undefined);
		assert.equal(request.model,R.model);
		assert.ok(Buffer.byteLength(request.messages[0]!.content)>25000);
		for(let i=0;i<121;i++) await request.onDispatch?.(ADDRESS,i);
		return response('{"candidates":[]}');
	}});
	h.state.extract=undefined;
	await commitTask(h,{instruction:'以后给客户撰写周报时请按以下要求逐项审核。'+'风险与进展。'.repeat(1600)});
	await h.service.backgroundDrain();
	assert.equal(h.calls.length,0);
	h.state.extract=R;
	await h.service.backgroundDrain();
	assert.equal(h.calls.length,1);
	const db=await openDb(h.service.dbPath);
	try { assert.equal(db.prepare('SELECT COUNT(*) AS n FROM background_requests WHERE dispatched=1').get()?.n,121); }
	finally { db.close(); }
});

void test('A06 连续 128 个独立任务不受旧次数上限影响',async t=>{
	const h=await harness(t,{limits:{dailyLimit:0,monthlyLimit:0}});
	for(let i=1;i<=128;i++) {
		await commitTask(h,{id:'conversation-'+i,taskId:'completed-'+i,instruction:'请核对虚构清单第 '+i+' 项。'});
		if(i===13 || i===121 || i===128) {
			await h.service.backgroundDrain();
			assert.equal(h.calls.length,i);
			assert.equal(h.dispatches,i);
		}
	}
});

void test('A06 小窗口按原始证据分批，逐包校验引文，保留最后一条独立事实',async t=>{
	const pieces:string[]=[];
	const instruction='松林项目记录纸张颜色，今天复核。'.repeat(610);
	const h=await harness(t,{contextWindow:4096,send:async request=>{
		await request.onDispatch?.(ADDRESS,0);
		const {evidence}=payloadOf(request) as {evidence:{text:string;id:string}[]};
		pieces.push(...evidence.map(item=>item.text));
		assert.equal(request.reasoningPreference, undefined, '长任务分包后不能仅因末包很短而降档');
		assert.ok(Buffer.byteLength(request.system!)+Buffer.byteLength(request.messages[0]!.content)<=8192);
		// 第一包不能借用未发送的下一包的编号。
		return response(JSON.stringify({candidates:[{...BELIEF,refs:['U2']}]}));
	}});
	await commitTask(h,{instruction,messages:[{role:'user',content:instruction},{role:'user',content:BELIEF.quote}]});
	await h.service.backgroundDrain();
	assert.ok(h.dispatches>2);
	assert.equal(pieces.join(''),instruction+BELIEF.quote);
	const records=await h.service.listRecords(h.ctx);
	assert.equal(records.length,1);
	assert.equal(records[0]!.summary,BELIEF.summary);
});

void test('A04 A06 提取中断后只重试失败包，完成进度不保存原话',async t=>{
	const pages:string[]=[];
	const h=await harness(t,{contextWindow:4096,send:async request=>{
		await request.onDispatch?.(ADDRESS,0);
		const {evidence}=payloadOf(request) as {evidence:{text:string}[]};
		pages.push(evidence.map(item=>item.text).join(''));
		return response(pages.length===2?'{}':'{"candidates":[]}');
	}});
	const instruction=Array.from({length:600},(_,i)=>'松林记录第'+i+'号纸张，今天复核。').join('');
	await commitTask(h,{instruction});
	await h.service.backgroundDrain();
	const [job]=await h.service.backgroundListJobs(h.ctx);
	assert.equal(job?.status,'failed');
	const db=await openDb(h.service.dbPath);
	try {
		const progress=String(db.prepare('SELECT progress_json FROM background_jobs WHERE id=?').get(job.id)?.progress_json);
		assert.match(progress,/remaining/u);
		assert.doesNotMatch(progress,/松林/u);
	} finally { db.close(); }
	assert.equal(await h.service.backgroundRetry(job.id,h.ctx),true);
	await h.service.backgroundDrain();
	assert.equal(pages[1],pages[2]);
	assert.equal(pages[0],'9 tests passed');
	assert.equal(pages.slice(2).join(''),instruction);
	assert.equal((await h.service.backgroundListJobs(h.ctx))[0]?.status,'success');
});

void test('A07 仅寒暄不派发，带有新事实的问候仍然核对',async t=>{
	const h=await harness(t);
	await commitTask(h,{instruction:'你好！'});
	await h.service.backgroundDrain();
	assert.equal(h.calls.length,0);
	await commitTask(h,{id:'new-fact',taskId:'new-fact',instruction:'你好！以后周报先列风险。'});
	await h.service.backgroundDrain();
	assert.equal(h.calls.length,1);
});

void test('A05 另一个窗口移除模型、暂停或更换接收地址后，旧进程不能取材或继续发送',async t=>{
	const h=await harness(t);
	const other=makeService(t,h.vault);
	const off=await other.backgroundReconfigure(organizerKey());
	await commitTask(h,{id:'before',taskId:'before'});
	await h.service.backgroundDrain();
	assert.equal(h.calls.length,0);
	const moved=await other.backgroundReconfigure(organizerKey({...R,baseUrl:'https://moved.example/v1'}));
	assert.equal(await h.service.backgroundReconfigure(organizerKey(R),off),undefined);
	assert.notEqual(off,moved);
	await commitTask(h,{id:'after',taskId:'after'});
	await h.service.backgroundDrain();
	assert.equal(h.calls.length,0);
	await other.backgroundReconfigure(organizerKey(R,true));
	await h.service.backgroundDrain();
	assert.equal(h.calls.length,0);
	await other.backgroundReconfigure(organizerKey(R));
	await h.service.backgroundDrain();
	assert.equal(h.calls.length,2);
});

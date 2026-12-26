import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dueAt } from '../maintenance';
import { day } from '../topics';
import {makeService,ownerContext,tempDirectory,tempVault,workspaceObject} from './fixtures';
import { ADDRESS,harness,payloadOf,response,R } from './s5Fix2Harness';

void test('A10 10 分钟、5 次、24 小时和 7 天边界',()=>{
	assert.equal(dueAt(0,10,4,4).incremental,600010);
	assert.equal(dueAt(0,10,5,4).incremental,10);
	assert.equal(dueAt(0,10,0,4).periodic,7*day);
	assert.equal(dueAt(0,10,0,5).periodic,day);
});
void test('A11 手工资料按主题增量，不把旅行发进周报',async t=>{
	let now=1000;
	const h=await harness(t,{now:()=>now,send:async request=>{
		await request.onDispatch?.(ADDRESS,0);
		const items=payloadOf(request).items as {id:string;text:string}[];
		return response(JSON.stringify({summary:[{text:items[0]!.text,ids:[items[0]!.id]}],timeline:[],links:[],gaps:[]}));
	}});
	for(const topic of ['旅行','周报']) for(const text of ['先列预算','再列进展']) await h.service.createRecord(h.ctx,{topic,summary:topic+text});
	now+=599999;
	await h.service.backgroundDrain();
	assert.equal(h.calls.length,0);
	now++;
	await h.service.backgroundDrain();
	assert.equal(h.calls.length,2);
	await h.service.createRecord(h.ctx,{topic:'周报',summary:'周报补充风险'});
	now+=600000;
	await h.service.backgroundDrain();
	assert.equal(h.calls.length,3);
	assert.doesNotMatch(h.calls[2]!.messages[0]!.content,/旅行/u);
	await h.service.backgroundDrain();
	assert.equal(h.calls.length,3);
});

void test('A10 重开后到期任务保留目录工作区版本并重新验证',async t=>{
	let now=1000;
	const root=await tempVault(t);
	const directory=workspaceObject(await tempDirectory(t));
	const ctx=ownerContext({workspace:directory});
	const calls:string[]=[];
	const make=()=>makeService(t,root,{
		now:()=>now,
		verifyWorkspace:async ws=>ws.path===directory.path && ws.version===directory.version,
		background:{idleDelayMs:60000,resolveReceiver:()=>R,send:async request=>{
			await request.onDispatch?.(ADDRESS,0);
			calls.push(request.messages[0]!.content);
			return response(JSON.stringify({summary:[],timeline:[],links:[],gaps:[]}));
		}},
	});
	const initial=make();
	await initial.updateLibrarySettings(ctx,{masterEnabled:true});
	for(const summary of ['项目验收先核对版本','项目验收完成后记录时间']) await initial.createRecord(ctx,{scopeType:'workspace',topic:'项目验收',summary});
	await initial.dispose();
	now+=600000;
	const reopened=make();
	await reopened.backgroundDrain();
	assert.equal(calls.length,1);
	assert.match(calls[0]!,/核对版本/u);
	assert.ok(!calls[0]!.includes(directory.version!));
});

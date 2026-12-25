import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { makeService, ownerContext, tempVault, tempDirectory, workspaceObject } from './fixtures';
import type { MemoryV2PinInput, MemoryV2FormDraft } from '../types';

async function setup(t: TestContext) {
	const vault = await tempVault(t);
	const service = makeService(t, vault, { background: { idleDelayMs: 60000 } });
	const recipient = { providerId:'test', model:'model', protocol:'openai-completions', baseUrl:'https://model.example/v1', fingerprint:'fixture' };
	const ctx = ownerContext({ workspace:workspaceObject(vault), conversationId:'c', taskId:'t', targetVersion:'v', entry:'agent', recipient });
	await service.updateLibrarySettings(ctx,{ masterEnabled:true, residentBudgetTokens:200 });
	const grant = await service.captureGrant(ctx,{request:{conversationId:'c',instruction:'写周报',refs:[]},entry:'agent',capturedBy:'submit',recipient,taskId:'t',targetVersion:'v'});
	return { service, ctx, actual: () => service.quickPrepare(ctx, {instruction:'写周报', grant}) };
}
void test('S6 M01 个人对话与只读管理视图均不能控制其他工作区的任务',async t=>{
	const {service,ctx}=await setup(t);
	const other = ownerContext({ workspace:workspaceObject(await tempDirectory(t)) });
	await service.backgroundRebuildIndex(other);
	const job=(await service.backgroundListJobs(other)).find(item=>item.kind==='index')!;
	assert.ok(job);
	const dialog=ownerContext({conversationKind:'dialog', entry:'dialog', conversationId:'plain'});
	assert.deepEqual(await service.backgroundListJobs(dialog),[]);
	assert.deepEqual(await service.backgroundListJobs(ctx),[]);
	const key=(await service.management(other)).workspaceKey!;
	const browse={...ctx,managementViewWorkspaceKey:key};
	await assert.rejects(service.backgroundEnqueueConsolidation(browse,{scopeType:'workspace'}),/只读/u);
	for (const denied of [dialog, ctx, browse]) {
		await assert.rejects(service.backgroundCancel(job.id,denied));
		await assert.rejects(service.backgroundRetry(job.id,denied));
	}
	assert.equal((await service.backgroundListJobs(other)).find(x=>x.id===job.id)?.status,'queued');
	assert.equal(await service.backgroundCancel(job.id,other),true);
});
for (const change of ['body','order','settings']) void test('S6 M06 常驻预览确认之后并发变更 '+change, async t=>{
	const {service,ctx}=await setup(t);
	const {record:r}=await service.createRecord(ctx,{scopeType:'workspace',summary:'确认前的规则'});
	const pin:MemoryV2PinInput={id:r.id,pinned:true,confirmations:{pin:true}, expectedVersion:r.version, expectedPinned:r.pinned,
		expectedConfigVersion:(await service.getPinOrder(ctx)).configVersion,expectedSettingsVersion:(await service.getSettings(ctx)).configVersion};
	if (change==='body') await service.correctRecord(ctx,{id:r.id,expectedVersion:r.version,summary:'尚未确认的规则'});
	if (change==='order') await service.createRecord(ctx,{scopeType:'workspace',summary:'插入新常驻',pinned:true,confirmations:{pin:true}});
	if (change==='settings') await service.updateLibrarySettings(ctx,{residentBudgetTokens:400});
	await assert.rejects(service.setPin(ctx,pin),{code:'conflict'});
	assert.equal((await service.getRecord(ctx,r.id))?.pinned,false);
});
void test('S6 M07 事件日期参与预算并且不会用有效期冒充日期',async t=>{
	const {service,ctx,actual}=await setup(t);
	const draft:MemoryV2FormDraft={kind:'episode',summary:'x'.repeat(196),scopeType:'workspace',pinned:true,eventDate:'2021-04-06'};
	const planned=await service.previewForm(ctx,draft);
	await service.createRecord(ctx,{...draft,confirmations:{pin:true}});
	const actualBudget=(await actual()).selection!.resident;
	assert.equal(actualBudget.tokens,0);
	assert.equal(planned.budget.resident.usedTokens,actualBudget.tokens);
	assert.equal(planned.budget.resident.overflow.length,1);
});
void test('S6 M07 正文编辑后沿用原来的常驻顺序，预览和实发编号及占用相同',async t=>{
	const {service,ctx,actual}=await setup(t);
	const create=(summary:string)=>service.createRecord(ctx,{scopeType:'workspace',summary,pinned:true,confirmations:{pin:true}});
	const {record:a}=await create('A'.repeat(121));
	const {record:b}=await create('B'.repeat(91));
	const draft={scopeType:'workspace' as const,summary:'C'.repeat(121),pinned:true};
	const {resident}= (await service.previewForm(ctx,{...draft,recordId:a.id})).budget;
	await service.correctRecord(ctx,{...draft,id:a.id,expectedVersion:a.version,confirmations:{pin:true}});
	const prepared=await actual();
	assert.deepEqual(prepared.residentCards.map(c=>c.recordId),[a.id]);
	assert.deepEqual(resident.items.map(c=>c.id),[a.id]);
	assert.deepEqual(resident.overflow.map(c=>c.id),[b.id]);
	assert.equal(resident.usedTokens,prepared.selection?.resident.tokens);
});
void test('S6 M07 一次失败后重发成功与取消、未确认严格分开，重开后无错误原文',async t=>{
	const {conversationStore,startEntry,finishEntry}=await import('./fixtures');
	const {dispatches}=await import('../../../interaction/memoryV2/dispatchView');
	const store=conversationStore(await tempVault(t));
	const id='demo',taskId='demo-task';
	const attempts=[0,1,2,3,4].map(send=>({kind:'memory-v2-attempt' as const,after:0,group:'a'.repeat(64),requestId:'wire',attempt:0,send}));
	await store.append(id,[startEntry(id,taskId,'虚构验证'),
		...attempts.map(delivery=>({type:'context-delivery' as const,taskId,delivery})),
		...(['error','ended','cancelled','response','ended'] as const).map((phase,send)=>({type:'audit' as const,taskId,
			audit:{kind:'transmission' as const,at:Date.now(),phase,send,requestId:'wire',attempt:0,status:send===4?503:200,message:'不可输出的网络诊断'}})),
		{type:'audit',taskId,audit:{kind:'transmission',at:Date.now(),phase:'ended',send:0,requestId:'wire',attempt:1,status:200}},
		finishEntry(taskId,'done')]);
	const [run]=(await store.load(id)).runs;
	const sends=dispatches(run!,id,'demo-actor');
	assert.deepEqual(sends.map(s=>s.outcome),['failed','success','cancelled','unknown','failed']);
	assert.doesNotMatch(JSON.stringify(sends),/不可输出/u);
});

void test('保存重开保留旧版导入目录，丢弃过期的设置预览，不改变 V2 配置', async () => {
	const { normalizeSettings } = await import('../../settings/defaults');
	const { memoryRoots } = await import('../../memory/settings');
	const previous = {
		memory: { enabled: true, root: '旧版资料', historicalRoots: ['更早的资料'] },
		legacyMemoryPreview: { enabled: true, recall: { budgetTokens: 500, experienceBudgetTokens: 2400, limit: 7 } },
		memoryV2: { runtime: 'v2' as const, consentVersion: 3 },
	};
	const settings = normalizeSettings(previous);
	const stored = normalizeSettings(JSON.parse(JSON.stringify(settings)) as typeof settings);
	assert.equal('legacyMemoryPreview' in stored, false);
	assert.deepEqual(stored.memoryV2, previous.memoryV2);
	assert.deepEqual(memoryRoots(stored.memory), memoryRoots(previous.memory));
});

void test('S6 M06 仅带条目版本的常驻确认也不能覆盖后续编辑',async t=>{
	const {service,ctx}=await setup(t);
	const {record}=await service.createRecord(ctx,{summary:'演示草案',scopeType:'workspace'});
	await service.correctRecord(ctx,{id:record.id,summary:'已改稿',expectedVersion:record.version});
	await assert.rejects(service.setPin(ctx,{id:record.id,pinned:true,expectedVersion:record.version,confirmations:{pin:true}}),{code:'conflict'});
	assert.equal((await service.getRecord(ctx,record.id))?.pinned,false);
});

for(const edit of [false,true])for(const offset of [-1,0,1,2]){
	void test('S6-FIX2 常驻有效期两侧及端点 '+(edit?'编辑':'新建')+' '+offset,async t=>{
		const now=10000+offset;
		const root=await tempVault(t);
		const service=makeService(t,root,{now:()=>now,background:{idleDelayMs:60000}});
		const ctx=ownerContext({workspace:workspaceObject(root)});
		await service.updateLibrarySettings(ctx,{masterEnabled:true,residentBudgetTokens:200});
		const seed={scopeType:'workspace' as const,summary:'限定期常驻',pinned:true,confirmations:{pin:true}};
		const r=edit?(await service.createRecord(ctx,seed)).record:undefined;
		const validity={from:10000,until:10002};
		const draft={...seed,validity,recordId:r?.id};
		const preview=await service.previewForm(ctx,draft);
		const allowed=offset===0||offset===1;
		assert.equal(preview.budget.resident.usedTokens>0,allowed);
		assert.equal(preview.validityNotice,allowed?undefined:offset<0?'future':'expired');
		if(r)await service.correctRecord(ctx,{...preview.guard,id:r.id,expectedVersion:r.version,validity,summary:seed.summary});
		else await service.createRecord(ctx,{...seed,validity,...preview.guard});
		const recipient={providerId:'fixture',model:'demo',protocol:'openai-completions',baseUrl:'https://example.invalid',fingerprint:'fixture'};
		const run={...ctx,conversationId:'c',taskId:'t',targetVersion:'v',entry:'agent' as const,recipient};
		const grant=await service.captureGrant(run,{entry:'agent',capturedBy:'submit',recipient,taskId:'t',targetVersion:'v',
			request:{conversationId:'c',instruction:'限定期常驻',refs:[]}});
		const sent=await service.quickPrepare(run,{grant,instruction:'限定期常驻'});
		assert.equal(sent.residentCards.length,allowed?1:0);
		assert.equal(sent.selection!.resident.tokens,preview.budget.resident.usedTokens);
	});
}
for(const change of ['text','source','expiry'])void test('S6-FIX2 已确认后另一个常驻改变 '+change,async t=>{
	let now=10000;
	const root=await tempVault(t);
	const service=makeService(t,root,{now:()=>now,background:{idleDelayMs:60000}});
	const ctx=ownerContext({workspace:workspaceObject(root)});
	await service.updateLibrarySettings(ctx,{masterEnabled:true,residentBudgetTokens:200});
	const {record:a}=await service.createRecord(ctx,{scopeType:'workspace',summary:'短文一',pinned:true,confirmations:{pin:true},validity:{until:20000}});
	const {record:b}=await service.createRecord(ctx,{scopeType:'workspace',summary:'B'.repeat(12)});
	const draft={scopeType:'workspace' as const,summary:b.summary,pinned:true,pinOnly:true,recordId:b.id};
	const preview=await service.previewForm(ctx,draft);
	assert.deepEqual(await service.previewForm(ctx,draft),preview);
	if(change==='text')await service.correctRecord(ctx,{id:a.id,expectedVersion:a.version,summary:'A'.repeat(175)});
	if(change==='source')await service.blockSource(ctx,{sourceIds:a.sourceIds,reason:'withdrawn'});
	if(change==='expiry')now=20000;
	await assert.rejects(service.setPin(ctx,{id:b.id,pinned:true,confirmations:{pin:true},expectedVersion:b.version,...preview.guard}),{code:'conflict'});
	assert.equal((await service.getRecord(ctx,b.id))!.pinned,false);
});

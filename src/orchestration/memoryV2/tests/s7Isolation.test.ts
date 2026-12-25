import assert from 'node:assert/strict';
import test from 'node:test';
import { makeService, tempVault, TEST_OWNER, ownerContext, conversationStore, startEntry, messagesEntry, finishEntry } from './fixtures';
import { createMemoryLifetime } from '../runtime';
import { memoryLifecycle } from '../lifecycle';
import { searchResult } from '../searchOps';
import { conversationHistory } from '../../context/conversationHistory';
import { normalizeSettings } from '../../settings/defaults';
import { historyRunEligibility } from '../grants';
import type { Message, ConversationSnapshot } from '../../../types';

const routeA={providerId:'fictional',model:'local',baseUrl:'https://a.example/v1',protocol:'openai-completions',fingerprint:'route-a'};
const routeB={...routeA,baseUrl:'https://b.example/v1',fingerprint:'route-b'};
const control=ownerContext();
const legacy={allowed:false,recipient:'TEST-PARENT-RECIPIENT'};
const policy={masterEnabled:true,extractEnabled:true,extractAuthorized:true,deepEnabled:true,deepAuthorized:true,consolidateEnabled:true,consolidateAuthorized:true};
for (const change of ['unchanged','online','restart']) void test('S7 M05 接收方、原文和技能分别绑定 '+change,async t=>{
	const vault=await tempVault(t);
	const settings=normalizeSettings({memoryV2:{runtime:'v2',deep:{model:routeA},background:{extractModel:routeA,consolidateModel:routeA}}});
	let route=routeA;
	const receiver=()=>route;
	function mount(){
		const lifetime=createMemoryLifetime(settings,TEST_OWNER);
		const v=makeService(t,vault,{lifetime:lifetime.scope, deep:{resolveReceiver:receiver},background:{idleDelayMs:60000,resolveExtractReceiver:receiver,resolveConsolidateReceiver:receiver}});
		const lifecycle=memoryLifecycle({settings,lifetime,memoryV2:v,vaultRoot:vault,ownerContext:TEST_OWNER,
			destinations:()=>({deep:route,extract:route,consolidate:route}),cancelWarming:()=>{},detach:()=>{}});
		return {v,lifecycle};
	}
	let {v,lifecycle}=mount();
	await v.updateLibrarySettings(control,policy);
	await lifecycle.saveOptions({...settings.memoryV2!,deep:{...settings.memoryV2!.deep!,originalTextAuthorized:true},
		background:{...settings.memoryV2!.background!,skillsEnabled:true}},async next=>{settings.memoryV2=next;});
	assert.ok(settings.memoryV2?.deep?.originalTextAuthorized && settings.memoryV2.background?.skillsEnabled);
	if (change!=='online') await lifecycle.stop('unload');
	if (change!=='unchanged') route=routeB;
	if (change!=='online') ({v,lifecycle}=mount());
	await lifecycle.connectionsChanged();
	const ctx=ownerContext({entry:'agent', taskId:'t', conversationId:'c', targetVersion:'v', recipient:route});
	const capture=()=>v.captureGrant(ctx,{entry:'agent',capturedBy:'submit',request:{conversationId:'c',instruction:'整理周报',refs:[]},recipient:route,deepRecipient:route,
		extractRecipient:route,consolidateRecipient:route,deepOriginalAuthorized:settings.memoryV2?.deep?.originalTextAuthorized});
	const grant=await capture();
	for(const p of ['auto-extract','consolidate','deep'] as const) assert.equal(grant.purposes[p].decision,change==='unchanged'?'allowed':'denied');
	assert.equal(settings.memoryV2?.deep?.originalTextAuthorized,change==='unchanged');
	assert.equal(settings.memoryV2?.background?.skillsEnabled,change==='unchanged');
	if (change!=='unchanged'){
		route=routeA;
		await lifecycle.connectionsChanged();
		assert.equal((await capture()).purposes.deep.decision,'denied');
		await v.updateLibrarySettings(control,policy);
		assert.equal((await capture()).deepOriginal===true,false);
	}
	await lifecycle.stop('unload');
});

for (const name of ['forgetRecord','disableRecord'] as const) void test('S7 A4 退出阻止迟到变更和回执 '+name,async t=>{
	const vault=await tempVault(t);
	const settings=normalizeSettings({memoryV2:{runtime:'v2'}});
	const lifetime=createMemoryLifetime(settings,TEST_OWNER);
	const service=makeService(t,vault,{lifetime:lifetime.scope});
	await service.updateLibrarySettings(control,{masterEnabled:true});
	const {record}=await service.createRecord(control,{scopeType:'personal',summary:'个人示例',confirmations:{scopeExpansion:true}});
	const token=service.allocateReceiptToken('SearchMemory');
	await service.issueSearchReceipt(control,token,searchResult('empty'),{mode:'fast'});
	assert.ok(service.peekReceipt(token));
	const operation = service[name](control,{id:record.id,expectedVersion:record.version});
	lifetime.retire();
	await assert.rejects(operation);
	assert.equal(service.peekReceipt(token),undefined);
	await assert.rejects(service.issueSearchReceipt(control,token,searchResult('empty'),{mode:'fast'}));
	assert.equal((await service.getRecord(lifetime.controlContext,record.id,{includeForgotten:true}))?.status,'active');
	await service.dispose();
	assert.equal(service.peekReceipt(token),undefined);
});

void test('S7 M04/17 侧聊和分叉不复制记忆权限、隐藏调用和回执，其他结果保留',async t=>{
	const vault=await tempVault(t);
	const store=conversationStore(vault);
	const msgs:Message[]=[
		{role:'user',content:'普通指示'},
		{role:'user',content:'TEST-RESIDENT-ONLY',residentMemory:true},
		{role:'user',content:'正常插话',memoryGrant:legacy},
		{role:'assistant',content:'',toolCalls:[{id:'memory',name:'SearchMemory',input:{query:'TEST-SECRET-QUERY'}},{id:'normal',name:'Read',input:{path:'demo.md'}}]},
		{role:'tool',toolCallId:'memory',toolName:'SearchMemory',content:'TEST-RECEIPT-ONLY',memoryV2Receipt:{tool:'SearchMemory',token:'TEST-TOKEN'}},
		{role:'tool',toolCallId:'normal',toolName:'Read',content:'普通文件内容'},
		{role:'assistant',content:'正常对话结束'},
	];
	await store.append('parent',[startEntry('parent','t','普通指示',{memoryGrant:legacy}),messagesEntry('t',msgs),finishEntry('t')]);
	const parent=await store.load('parent');
	const verify=(messages:Message[])=>{
		const log=JSON.stringify(messages);
		assert.doesNotMatch(log,/TEST-|SearchMemory|memoryV2Receipt|memoryGrant/u);
		for (const value of ['普通指示','正常插话','普通文件内容','正常对话结束']) assert.ok(log.includes(value));
	};
	verify(conversationHistory(parent,true).history??[]);
	const branch:ConversationSnapshot=await store.fork('parent','t');
	const copy=(await store.load(branch.id)).runs[0]!;
	verify(copy.state.messages);
	assert.equal(copy.request.memoryGrant,undefined);
	assert.equal(copy.request.memoryV2Disabled,true);
	assert.equal(historyRunEligibility(copy).eligible,false);
	assert.equal((await store.load('parent')).runs[0]!.request.memoryGrant?.allowed,false);
});

void test('S7 A4 三种状态动态枚举，无重复注册，只保留当前会话查询和 V2 入口', async()=>{
	const {createMemoryTools}=await import('../../../tools/memoryTools');
	const {createToolRegistry}=await import('../../../tools/toolRegistry');
	let mode:'legacy'|'v2'|'disabled'='legacy';
	const registry=createToolRegistry([createMemoryTools(()=>mode)]);
	const history=['SearchChatHistory'];
	assert.equal(registry.lookup!('SearchLocal'),undefined);
	assert.equal(registry.lookup!('SearchMemory'), undefined);
	for(mode of ['legacy','v2','disabled','v2'] as const){
		assert.deepEqual(registry.all().map(t=>t.name),mode==='v2'?[...history,'SearchMemory','WriteMemory']:history);
		if(mode==='v2')assert.ok(registry.lookup!('SearchMemory')!.version);
		if(mode!=='v2')assert.equal(registry.lookup!('WriteMemory'),undefined);
	}
});

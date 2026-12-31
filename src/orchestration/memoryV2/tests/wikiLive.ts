import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createNodeFetch } from '../../../communication/nodeFetch';
import { configureService,enableAndFlush,setupTestService,writeVaultFile } from '../../knowledge/tests/serviceHelpers';
import { knowledgeReader } from '../wikiDocuments';
import { makeService, ownerContext } from './fixtures';
import { response } from './s5Fix2Harness';
import { WIKI_SYSTEM_PROMPT } from '../backgroundContract';
import type { ModelRequest } from '../../../types';

const model='scribe-wiki-eval',baseUrl='http://127.0.0.1:1234/v1';
const target=baseUrl+'/chat/completions';
const recipient={model,baseUrl,protocol:'openai-completions',providerId:'local-wiki',fingerprint:'local-wiki'};
const timeout=90000;
const local=createNodeFetch(()=>undefined,{timeouts:{connectMs:timeout,firstByteMs:timeout,streamIdleMs:timeout}});

// 此入口只使用新建的虚构资料。真实模型编写与真实模型回答独立记账，不接触插件设置。
void test('Wiki W32 实际索引、确认保留、真实编写、主动查询、模型作答和撤权',async t=>{
	const {service:knowledge,root}=await setupTestService(t);
	const path='notes/fictional.md';
	await writeVaultFile(root,path,'海鸥号在青松岛停靠。');
	await configureService(knowledge);await enableAndFlush(knowledge);
	const metrics:{stage:string;input:number;output:number;ms:number}[]=[];
	async function call(stage:string,system:string,question:string,request?:ModelRequest) {
		const start=performance.now();
		const body=JSON.stringify({model,temperature:0,max_tokens:stage==='answer'?40:1200,stream:false,reasoning_effort:'none',
			messages:[{role:'system',content:system},{role:'user',content:question}]});
		await request?.beforeSend?.(target);
		await request?.onTransmission?.(target);
		await request?.onDispatch?.(target,Buffer.byteLength(body));
		const res=await local(target,{method:'POST',headers:{'Content-Type':'application/json'},body,redirect:'error',
			signal:request?.signal??AbortSignal.timeout(timeout)});
		assert.ok(res.ok);
		const value=await res.json() as {model:string;choices:{message:{content:string};finish_reason:string}[];
			usage:{prompt_tokens:number;completion_tokens:number}};
		assert.equal(value.model,model);
		assert.equal(value.choices[0]!.finish_reason,'stop');
		metrics.push({stage,input:value.usage.prompt_tokens,output:value.usage.completion_tokens,ms:Math.round(performance.now()-start)});
		return value.choices[0]!.message.content;
	}
	let clock=Date.UTC(2026,5,10);
	const svc=makeService(t,root,{now:()=>clock,wikiDocument:knowledgeReader(()=>({
		config:()=>knowledge.getConfig(),getStatus:()=>knowledge.getStatus(),memoryRoots:()=>[],
		getFileDetail:p=>knowledge.getFileDetail(p),readReceipt:(item,opts)=>knowledge.readReceipt(item,opts),
	}),root,'.test-config'),background:{
		resolveReceiver:()=>recipient,idleDelayMs:60_000,send:async request=>{
			const stage=request.system===WIKI_SYSTEM_PROMPT?'wiki':'organize';
			return response(await call(stage,request.system??'',request.messages[0]!.content,request));
		},
	}});
	const workspace={mode:'vault' as const,path:root},ctx=ownerContext({workspace});
	await svc.updateLibrarySettings(ctx,{masterEnabled:true});
	const original=await svc.createRecord(ctx,{subject:'海鸥号',topic:'海鸥号',summary:'海鸥号从白鹭码头出发。',scopeType:'workspace'});
	const id=(await svc.libraryView(ctx)).topics[0]!.id;
	const batch={topic:id,sources:[{path,chunk:0,line:1}],retain:true};
	const {confirm}=await svc.wikiDocuments(ctx,batch);
	assert.equal(metrics.length,0);
	await svc.wikiDocuments(ctx,{...batch,confirm});
	const results=[];
	for(const [i,expected] of ['白鹭码头','彩虹码头'].entries()) {
		if(i) await svc.correctRecord(ctx,{id:original.record.id,expectedVersion:1,summary:'海鸥号从彩虹码头出发。'});
		clock+=600000;
		await svc.backgroundDrain();
		const page=(await svc.libraryView(ctx)).topics[0]!;
		const taskId='trial-'+i,conversationId='example';
		const grant=await svc.captureGrant(ctx,{entry:'agent',capturedBy:'submit',request:{conversationId,instruction:'查询海鸥号',refs:[]},
			taskId,workspace,targetVersion:'version',recipient});
		const read=()=>svc.search({...ctx,taskId,conversationId,targetVersion:'version',recipient,entry:'agent'},{mode:'detail',id},{grant});
		const packet=await read();
		assert.equal(packet.status,'ok');
		const content=JSON.stringify(packet);
		assert.ok(!i||!content.includes('白鹭码头'));
		const answer=await call('answer','根据给定虚构资料回答，只写两个地名。',content+'\n海鸥号从哪里出发，在哪里停靠？');
		results.push({revision:page.serial??null,verifiedClaims:page.summary.length,members:packet.items.length,
			answerSupported:answer.includes(expected)&&answer.includes('青松岛')});
		if(i) {
			await writeVaultFile(root,path,'航程已经取消。');
			const updated=await read();
			assert.ok(!JSON.stringify(updated).includes('青松岛'));
			assert.equal(updated.items.length,1);
		}
	}
	process.stdout.write('wiki-live '+JSON.stringify({metrics,results,revocation:true})+'\n');
	assert.ok(results.every(r=>r.answerSupported));
});

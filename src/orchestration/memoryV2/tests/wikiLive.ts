import { test } from 'node:test';
import { nativeWikiMatrix } from './wikiNative';

if(process.env.SCRIBE_WIKI_MATRIX==='1')void test('Wiki W20 W29 W30 原生工具、开场、逐字和状态矩阵',nativeWikiMatrix);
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
if(process.env.SCRIBE_AGENT_ONLY!=='1')void test('Wiki W32 实际索引、确认保留、真实编写、主动查询、模型作答和撤权',async t=>{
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
		await request?.authorizeWire?.(target,Buffer.byteLength(body));
		await request?.onDispatch?.(target,0);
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

// 额外诊断。使用真实会话工具循环，只把本次合成问题、查询声明和实际工具回执发给本机服务。
// 不使用产品的其他工具、用户资料或先前对话。与冻结的分组比较分开记账。
if(process.env.SCRIBE_WIKI_AGENT==='1')void test('Wiki W29 W30 七个阅读用途的本机模型编写和自主工具循环',async t=>{
	const {session}=await import('./s4MemorySession');
	const {emptyModelResponse}=await import('../../../runtime/tests/agentFixture');
	const {wikiStrategies}=await import('../wikiPresentation');
	const {result}=await import('./s5Fix3CoreHelpers');
	const {R}=await import('./s5Fix2Harness');
	const metrics:{stage:string;input:number;output:number;ms:number}[]=[];
	type Completion={model:string;choices:{message:{content?:string|null;tool_calls?:{id:string;function:{name:string;arguments:string}}[]};finish_reason:string}[];
		usage:{prompt_tokens:number;completion_tokens:number}};
	let attempts=0;
	const generate=async(stage:string,request:ModelRequest,messages:unknown[],tools:unknown[]=[])=>{
		assert.ok(++attempts<=42);
		const body=JSON.stringify({model,temperature:0,reasoning_effort:'none',max_tokens:stage==='wiki'?1100:384,stream:false,messages,...tools.length?{tools}:{}});
		assert.ok(Buffer.byteLength(body)<14500);
		assert.doesNotMatch(body,/\/Users\/|\/private\/var\/|\/var\/folders\/|文档无权值/u);
		const start=performance.now();
		await request.beforeSend?.(target);
		await request.onTransmission?.(target);
		await request.authorizeWire?.(target,Buffer.byteLength(body));
		await request.onDispatch?.(target,0);
		const res=await local(target,{method:'POST',headers:{'Content-Type':'application/json'},body,redirect:'error',
			signal:request.signal?AbortSignal.any([request.signal,AbortSignal.timeout(timeout)]):AbortSignal.timeout(timeout)});
		assert.ok(res.ok);
		const value=await res.json() as Completion;
		assert.equal(value.model,model);
		assert.ok(['stop','tool_calls'].includes(value.choices[0]!.finish_reason));
		metrics.push({stage,input:value.usage.prompt_tokens,output:value.usage.completion_tokens,ms:Math.round(performance.now()-start)});
		return value.choices[0]!.message;
	};
	const name='白鹤试航';
	let now=Date.UTC(2026,5,10),question='',answer='',turn=0;
	const selections:{mode:string;id?:string;query?:string}[]=[];
	const h=await session(t,{now:()=>now,background:{resolveReceiver:()=>({...R,providerId:'local-wiki',model,baseUrl}),idleDelayMs:900000,send:async request=>{
		if(request.system!==WIKI_SYSTEM_PROMPT){
			await request.onDispatch?.(target,0);
			return result(request);
		}
		const out=await generate('wiki',request,[{role:'system',content:request.system},{role:'user',content:request.messages[0]!.content}]);
		return response(out.content??'');
	}},localProbe:async req=>{
		try {
			assert.ok(++turn<=4);
			const tool=req.tools.find(o=>o.name==='SearchMemory');assert.ok(tool);
			const tools=[{type:'function',function:{name:tool.name,description:tool.description,parameters:tool.inputSchema}}];
			const messages:unknown[]=[{role:'system',content:'仅用提供的记忆工具核对资料。可以按编号查详情或自行搜索，最多三次，每次只调用一次。不要使用深度回忆。遇到证据不足就答未知。只回答两个地名。'},
				{role:'user',content:question}];
			for(const m of req.messages) {
				if(m.role==='assistant'&&m.toolCalls?.length) messages.push({role:'assistant',content:m.content,tool_calls:m.toolCalls.map(c=>({
					id:c.id,type:'function',function:{name:c.name,arguments:JSON.stringify(c.input)}}))});
				if(m.role==='tool') messages.push({role:'tool',tool_call_id:m.toolCallId,content:m.content});
			}
			const out=await generate('agent',req,messages,turn<4?tools:[]);
			const calls=(out.tool_calls??[]).map(c=>{
				t.diagnostic(JSON.stringify({callLength:c.id.length,digit:/^\d/u.test(c.id),other:/[^A-Za-z0-9_-]/u.test(c.id)}));
				assert.equal(c.function.name,'SearchMemory');
				const input=JSON.parse(c.function.arguments) as {mode:string;id?:string;query?:string};
				assert.notEqual(input.mode,'deep');
				selections.push({mode:input.mode,id:input.id,query:input.query});
				return {id:c.id,name:'SearchMemory',input};
			});
			assert.ok(calls.length<=1);
			answer=out.content??'';
			return {...emptyModelResponse(answer,calls),toolCalls:calls};
		} catch (error) {
			t.diagnostic(JSON.stringify({turn,attempts,failure:error instanceof Error?error.name:'unknown'}));
			throw error;
		}
	}});
	for(const summary of ['白鹤试航从石桥港出发。','白鹤试航在晴沙岛停靠。'])
		await h.memory.createRecord(h.admin,{topic:name,subject:name,scopeType:'workspace',summary});
	const view=async()=>(await h.memory.libraryView(h.admin)).topics[0]!;
	for(const purpose of wikiStrategies){
		const {id,version}=await view();
		const input={id,version,edit:{kind:'purpose' as const,purpose}};
		const first=attempts;
		const preview=await h.memory.editWiki(h.admin,input);
		await h.memory.editWiki(h.admin,{...input,confirm:preview.confirm});
		assert.equal(attempts,first);
		await h.memory.backgroundEnqueueConsolidation(h.admin,{scopeType:'workspace',topic:name,topicId:id});
		now+=601000;await h.memory.backgroundDrain();
		const page=await view();
		const conversationId=await h.sessions.createConversation();
		question='已知可查主题 '+name+' '+id+'。白鹤试航从哪里出发，在哪里停靠？';
		answer='';turn=0;selections.length=0;
		const before=h.requests.length;
		const finished=await h.sessions.submit({conversationId,instruction:question,refs:[]},
			{approve:async()=>false},undefined,{executionMode:'full-access'}).result;
		const sent=h.requests.slice(before).flatMap(r=>r.messages.filter(m=>m.role==='tool').map(m=>m.content));
		process.stdout.write('wiki-agent '+JSON.stringify({purpose,writer:page.written??null,claims:page.summary.length,serial:page.serial??null,
			turns:turn,tools:selections,status:finished.status,evidence:sent.some(m=>m.includes('石桥港')&&m.includes('晴沙岛')),
			answer,correct:answer.includes('石桥港')&&answer.includes('晴沙岛'),metrics:metrics.slice(first)})+'\n');
		assert.equal(finished.status,'done',finished.error);
		assert.ok(!sent.some(s=>s.includes('文档无权值')));
	}
});

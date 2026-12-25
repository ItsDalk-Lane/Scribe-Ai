import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { createNodeFetch } from '../../../communication/nodeFetch';
import { tempVault, makeService, ownerContext, workspaceObject } from './fixtures';
import { memoryV2VectorCachePath } from '../quickVectors';
import type { MemoryV2QuickEmbedder } from '../quickTypes';

// 手动选择本机同型号向量模型，只对虚构数据核实后台计算、前台查询和失效清理。
const timeoutMs = 30_000;
const localFetch = createNodeFetch(() => undefined, {
	timeouts: { connectMs: timeoutMs, firstByteMs: timeoutMs, streamIdleMs: timeoutMs },
});
void test('M09 M11 M22 本机 BGE-small-zh-v1.5 语义补充',async t=>{
	assert.equal(process.env.SCRIBE_LOCAL_V2_EVAL,'1');
	const model='text-embedding-bge-small-zh-v1.5';
	const calls:{query:boolean;count:number}[]=[];
	const embedder:MemoryV2QuickEmbedder={
		identity:()=>model,dimensions:()=>512,isolated:true,available:()=>true,
		async embed(texts,query,signal){
			calls.push({query,count:texts.length});
			const response=await localFetch('http://127.0.0.1:1234/v1/embeddings',{
				signal:AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),redirect:'error',method:'POST',
				headers:{'Content-Type':'application/json'},body:JSON.stringify({model,input:texts})});
			assert.equal(response.status,200);
			const result=await response.json() as {data:{embedding:number[]}[]};
			assert.equal(result.data.length,texts.length);
			return result.data.map(row=>{
				assert.equal(row.embedding.length,512);
				assert.ok(row.embedding.every(Number.isFinite));
				return Float32Array.from(row.embedding);
			});
		},
	};
	const root=await tempVault(t);
	const workspace=workspaceObject(root);
	const ctx=ownerContext({workspace});
	const svc=makeService(t,root,{quick:{embedder},background:{embedder,idleDelayMs:60000}});
	await svc.updateLibrarySettings(ctx,{masterEnabled:true,localSemantic:true});
	const summaries=['海棠项目发布前必须核查签收单。','翠竹会议结束后整理行动清单。'];
	for(const summary of summaries)await svc.createRecord(ctx,{scopeType:'workspace',summary});
	await svc.backgroundRebuildIndex(ctx);
	await svc.backgroundDrain();
	const path=memoryV2VectorCachePath(root);
	const file=JSON.parse(await readFile(path,'utf8')) as {rows:unknown[]};
	assert.equal(file.rows.length,2);
	const recipient={providerId:'fixture',model:'fictional',baseUrl:'https://fixture.invalid',protocol:'openai-completions',fingerprint:'fixture'};
	const instruction='准备发布海棠项目，要先核查什么？';
	let used=0;
	for(let i=0;i<4;i++){
		const id='demo-bge-'+i;
		const context={...ctx,conversationId:id,taskId:id,recipient,entry:'agent' as const,targetVersion:'v1'};
		const grant=await svc.captureGrant(context,{entry:'agent',capturedBy:'submit',workspace,taskId:id,targetVersion:'v1',recipient,
			request:{conversationId:id,instruction,refs:[]}});
		const offset=calls.length,start=performance.now();
		const quick=await svc.quickPrepare(context,{grant,instruction});
		const delta=performance.now()-start;
		const foreground=calls.slice(offset);
		t.diagnostic(JSON.stringify({index:i,status:quick.diagnostics.vector,ms:delta,count:quick.recallCards.length,foreground}));
		assert.ok(foreground.length<=1&&foreground.every(c=>c.query&&c.count===1));
		assert.ok(JSON.stringify(quick.recallCards).includes('签收单'));
		if(quick.diagnostics.vector==='used')used++;
	}
	assert.ok(used>0);
	await svc.updateLibrarySettings(ctx,{masterEnabled:false});
	await svc.backgroundDrain();
	await assert.rejects(readFile(path),{code:'ENOENT'});
	t.diagnostic(JSON.stringify({used,calls,removed:true}));
});

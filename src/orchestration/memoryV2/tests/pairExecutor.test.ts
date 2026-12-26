import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { spawnSync } from 'node:child_process';
import { takeExecutor } from '../executor';
import { MemoryV2Database } from '../db';
import { tempVault, TEST_DEVICE, TEST_OWNER } from './fixtures';
import { harness, commitTask, R, ADDRESS, response, waitFor } from './s5Fix2Harness';

const open = (vaultRoot:string) => new MemoryV2Database({vaultRoot,ownerContext:TEST_OWNER,deviceBinding:TEST_DEVICE});
const child = process.env.SCRIBE_PAIR_PROBE;
if (child) {
	const store=open(child);
	void store.writeDb().then(db=>{
		const lease=takeExecutor(db,'index',Date.now,5000,()=>{});
		lease?.release();
		store.close();
		process.exit(lease?0:10);
	});
} else void test('A03 取材和等待期间，另一进程不能开始重建，另一库可以并行',async t=>{
	let release!:()=>void;
	const gate=new Promise<void>(resolve=>{release=resolve;});
	const h=await harness(t,{send:async request=>{
		await request.onDispatch?.(ADDRESS,0);
		await gate;
		return response('{"candidates":[]}');
	}});
	await commitTask(h,{extractRecipient:R});
	const drain=h.service.backgroundDrain();
	const probe=(root:string)=>spawnSync(process.execPath,[__filename],{env:{...process.env,NODE_TEST_CONTEXT:undefined,SCRIBE_PAIR_PROBE:root}}).status;
	try {
		assert.ok(await waitFor(()=>h.calls.length===1));
		assert.equal(probe(h.vault),10);
		// 模拟同一进程内独立加载插件的窗口。彼此没有共享模块级变量。
		const otherWindow=new Worker(__filename,{env:{...process.env,SCRIBE_PAIR_PROBE:h.vault},execArgv:[]});
		const result=await new Promise<number>((resolve,reject)=>{
			otherWindow.once('error',reject);
			otherWindow.once('exit',resolve);
		});
		assert.equal(result,10);
		assert.equal(probe(await tempVault(t)),0);
		assert.equal((await h.service.listRecords(h.ctx)).length,0);
	} finally { release(); await drain; }
	assert.equal(probe(h.vault),0);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { createMemoryV2Service } from '../service';
import { TEST_DEVICE } from './fixtures';
import { ADDRESS, BELIEF, R, harness3, ordinaryMessages, runChildProcess, childPayload, TEST_OWNER, quotaCounts, conversationStore, makeService } from './s5Fix3Harness';
import { json, rows, task } from './s5Fix3CoreHelpers';

const archive = {cid:'C3',kind:'method',subject:'归档流程',topic:'清单核验',summary:'归档前先校验清单。',when:'批量归档',refs:['V1'],quote:'',
	steps:['校验清单','补齐缺页','复验'],result:'复验通过。',limit:'仅验证了缺页情形。'};
const tested = {...archive,subject:'测试',topic:'测试',summary:'npm test 验证 9 tests passed。',when:'验证测试',steps:['npm test'],result:'9 tests passed',limit:''};

async function restart() {
	const { vault, job } = childPayload() as { vault:string; job:string };
	let sends = 0;
	const service = createMemoryV2Service({vaultRoot:vault,ownerContext:TEST_OWNER,deviceBinding:TEST_DEVICE,
		conversations:conversationStore(vault),background:{idleDelayMs:60000,resolveExtractReceiver:()=>R,
			send:async req=>{await req.onDispatch!(ADDRESS,0); sends++;return json({candidates:[]});}}});
	try {
		await service.backgroundRecover();
		assert.equal(await service.backgroundRetry(job, { actor: TEST_OWNER }),true);
		await service.backgroundDrain();
		assert.equal(sends,0);
	} finally { await service.dispose(); }
}

if (process.env.SCRIBE_FIX3_CHILD === 'mixed-restart') {
	void restart().then(()=>process.exit(0),e=>{console.error(String(e));process.exit(1);});
} else for (const [name,method] of [['归档',archive],['测试',tested]] as const) {
	for (const mode of ['alone','first','last','normal-first','normal-last','restart','revoked','deleted']) {
		void test('S5-FIX5-A 混合包逐项恢复 ' + name + ' ' + mode,async t=>{
			const messages=ordinaryMessages(BELIEF.quote);
			if (method===archive) {
				messages[1]!.toolCalls![0]!.input={command:'批量归档'};
				messages[2]!.content='批量归档前校验清单，发现缺页，补齐后复验通过。';
			}
			let sent=0;
			const normal=mode.startsWith('normal');
			const candidates=mode==='alone'?[method]:mode.endsWith('first')?[method,BELIEF]:[BELIEF,method];
			const h=await harness3(t,{send:async(req,self)=>{
				await req.onDispatch!(ADDRESS,0);
				sent++;
				if (!normal && sent===1) {
					const load=self.raw.load.bind(self.raw);
					self.raw.load=async()=>{self.raw.load=load;throw new Error('虚构的暂时不可读');};
				}
				return json({candidates});
			}});
			await task(h,'mixed',BELIEF.quote,messages);
			const first=(await h.service.backgroundListJobs(h.ctx)).find(j=>j.kind==='extract')!;
			if (!normal) {
				assert.deepEqual([first.status,first.error,sent],['failed','source-unreadable',1]);
				const pending=String((await rows(h,'SELECT progress_json FROM background_jobs WHERE id=?',first.id))[0]?.progress_json);
				assert.match(pending,/locators/u);
				assert.doesNotMatch(pending,/周报|风险|归档|校验|复验|缺页|npm|passed|测试/u);
				assert.equal((await h.service.listRecords(h.ctx,{})).length,0);
				if (mode==='restart') {
					await h.service.dispose();
					const child=runChildProcess(__filename,'mixed-restart',{vault:h.vault,job:first.id});
					assert.equal(child.code,0,child.stderr);
					h.service=makeService(t,h.vault,{conversations:h.raw,background:{idleDelayMs:60000,resolveExtractReceiver:()=>R,
						send:async req=>{await req.onDispatch!(ADDRESS,0);sent++;return json({candidates});}}});
				} else {
					if (mode==='revoked') h.authorize.allowed=false;
					if (mode==='deleted') await h.raw.delete('mixed');
					assert.ok(await h.service.backgroundRetry(first.id, h.ctx));
					await h.service.backgroundDrain();
				}
			}
			await h.service.backgroundDrain();
			const final=(await h.service.backgroundListJobs(h.ctx)).find(j=>j.id===first.id)!;
			const records=await h.service.listRecords(h.ctx,{status:'active'});
			const saved=(await rows(h,'SELECT result_json, progress_json FROM background_jobs WHERE id=?',first.id))[0]!;
			t.diagnostic(JSON.stringify({status:final.status,error:final.error,sent,active:records.length,result:saved.result_json}));
			assert.deepEqual([sent,await quotaCounts(h.service.dbPath),await h.service.backgroundRetry(first.id, h.ctx)],[1,{day:1,month:1},false]);
			assert.equal(saved.progress_json,null);
			if (mode==='revoked'||mode==='deleted') {
				assert.ok(['stale','cancelled'].includes(final.status));
				assert.equal(records.length,0);
			} else if (normal) {
				assert.equal(final.status,'success');
				assert.deepEqual(records.map(r=>r.summary).sort(),[BELIEF.summary,method.summary].sort());
			} else {
				assert.deepEqual(records.map(r=>r.summary),mode==='alone'?[]:[BELIEF.summary]);
				assert.equal(final.error,'candidate-unrecoverable');
				const meta=JSON.parse(String(saved.result_json)) as {unrecoverable:number;applied:number};
				assert.deepEqual([meta.unrecoverable,meta.applied],[1,records.length]);
				assert.doesNotMatch(String(saved.result_json),/周报|风险|归档|校验|复验|缺页|npm|passed|测试/u);
			}
		});
	}
}

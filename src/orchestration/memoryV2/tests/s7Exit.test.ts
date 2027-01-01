import '../../../ui/tests/domWindow';
import test from 'node:test';
import assert from 'node:assert/strict';
import { realpath, readdir, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { mockModalHost } from '../../../interaction/tests/modalHost';
import { fixture } from '../../../runtime/tests/agentFixture';
import { normalizeMemorySettings } from '../../settings/legacyMemory';
import { normalizeSettings } from '../../settings/defaults';
import { createConversationStore } from '../../storage/conversationStore';
import { selectedMemoryPipeline, createMemoryLifetime } from '../runtime';
import { TEST_DEVICE } from './fixtures';

for(const mode of ['fresh','upgraded','legacy','rollback'] as const){
	void test('S7 A4 只读保留旧资料，旧开关不触发旧写入或新授权 '+mode,async t=>{
		mockModalHost(t);
		const {createServices}=await import('../../../services');
		const f=await fixture(t);
		f.cwd=await realpath(f.cwd);
		// 与插件装配顺序一致，库级存储先初始化私有根目录，账本在该目录下按需创建。
		await mkdir(join(f.cwd,'.scribe-ai'),{recursive:true});
		Object.assign(f.app.vault.adapter,{getBasePath:()=>f.cwd});
		const old={enabled:true,recall:{budgetTokens:1100,experienceBudgetTokens:2400,limit:7},retrospective:{enabled:true,authorized:true},consolidation:{enabled:true,skillsEnabled:true}};
		const settings=normalizeSettings(mode==='fresh'?null:{memory:normalizeMemorySettings(old),...(mode!=='upgraded'?{memoryV2:{runtime:'legacy',rolledBackFromV2:mode==='rollback'}}:{})});
		const expected=mode==='legacy'||mode==='rollback'?'disabled':'v2';
		assert.equal(selectedMemoryPipeline(settings),expected);
		const lifetime = createMemoryLifetime(settings);
		assert.equal(lifetime.active('legacy'), false);
		assert.equal(lifetime.available('extract'), expected === 'v2');
		// @ts-expect-error 旧用途不能再注册，旧调用方在运行时也不能通过。
		assert.equal(lifetime.available('legacy'), false);
		const store=createConversationStore(join(f.cwd,'test-run'));
		const s=createServices(f.app,settings,{id:'scribe-ai',name:'Scribe',version:'1.2.5',minAppVersion:'1.0.0'} as never,store,{
			memoryScope:TEST_DEVICE,signWorkspace:()=>'',workspaceReceipt:()=>undefined,workspaceRecord:undefined,
			retrievalPreferences:()=>undefined,signAutomation:()=>'',isCommandApproved:()=>false,directoryRulesTrusted:()=>false,workspaceGroups:()=>[],
		} as never,join(f.cwd,'cache'),async()=>{},{} as never,async()=>{},async()=>{});
		t.after(async()=>{await s.memoryRuntime?.stop('unload');s.orchestration.sessions.dispose();s.retrieval.dispose();s.knowledge.dispose();});
		assert.equal(!!s.memoryV2,expected==='v2');
		for (const key of ['longTermMemory', 'memoryRetrospective', 'memoryConsolidation', 'memoryConsolidationTrigger']) {
			assert.equal(key in s, false);
		}
		if(s.memoryV2){
			const lib=(await s.memoryV2.getSettings({actor:TEST_DEVICE})).library;
			assert.equal(lib.masterEnabled,false);
			assert.deepEqual([lib.residentLines,lib.residentBytes,lib.recallBudgetTokens,lib.recallLimit],[200,25000,800,3]);
			assert.ok(!lib.deepAuthorized);
		}
		await s.orchestration.conversations.enqueue('test',{id:'q',request:{conversationId:'test',instruction:'请保留本条虚构指示',refs:[]}});
		const q=(await store.getQueued('test'))[0]!;
		assert.equal(q.request.memoryGrant,undefined);
		assert.ok(q.request.memoryV2Disabled||q.request.memoryV2Grant?.purposes.read.decision==='denied');
		assert.equal((await s.usageLedger.load()).length,0);
		const privateFiles: string[] =await readdir(join(f.cwd,'.scribe-ai')).catch(()=>[]);
		assert.ok(!privateFiles.includes('long-term-memory'));
		assert.ok(!(await readdir(f.cwd)).includes('Scribe 记忆'));
	});
}

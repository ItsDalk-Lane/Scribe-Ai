import '../../../ui/tests/domWindow';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { join } from 'node:path';
import { fixture } from '../../../runtime/tests/agentFixture';
import { mockModalHost } from '../../../interaction/tests/modalHost';
import { normalizeSettings } from '../../settings/defaults';
import { createConversationStore } from '../../storage/conversationStore';
import { TEST_DEVICE } from './fixtures';
import { BELIEF, quotaCounts, waitFor, openDb, type ModelRequest } from './s5Fix3Harness';
import { result } from './s5Fix3CoreHelpers';
import { restorePreferences, type Preferences } from '../../semantic/preferences';
const primary = { providerId: 'custom-fix', model: 'main-model' };
const background = { ...primary, model: 'bg-model-x' };
const baseUrl = 'https://fixture.invalid/v1';
const ctx = { actor: TEST_DEVICE };
type Wire = { bytes: number; model: string; messages: { role: string; content: string }[]; temperature?: number; tools?: unknown[]; max_tokens?: number; max_completion_tokens?: number };
async function host(t: TestContext, cap = 12000) {
	mockModalHost(t);
	const { createServices } = await import('../../../services');
	const f = await fixture(t);
	const settings = normalizeSettings(null);
	const id = primary.providerId;
	Object.assign(settings, primary);
	settings.providerModels = { [id]: [primary.model, background.model,'embed-a'] };
	settings.modelOverrides[id] = { 'embed-a': { type: 'embedding' } };
	settings.customProviders[id] = { label: 'Fixture', baseUrl, protocol: 'openai-completions' };
	settings.communication.credentialIds[id] = 'fixture-auth';
	f.app.secretStorage.setSecret('fixture-auth','fictional');
	settings.memoryV2 = { runtime: 'v2', background: { model: background } };
	settings.memory = { enabled: true };
	const store = createConversationStore(join(f.cwd,'conversations'));
	let preferences = restorePreferences(undefined);
	const local = { memoryScope: TEST_DEVICE, signWorkspace: () => 'fixture-sign', workspaceReceipt: () => undefined, workspaceRecord: undefined,
		retrievalPreferences: () => preferences, saveRetrievalPreferences: async (p: Preferences) => { preferences = structuredClone(p); },
		signAutomation: () => '', isCommandApproved: () => false, directoryRulesTrusted: () => false, workspaceGroups: () => [] } as never;
	const s = createServices(f.app, settings, { id: 'scribe-ai', name: 'Scribe', version: '1.2.5', minAppVersion: '1.0.0' } as never,
		store,local,join(f.cwd,'cache'),async () => {},{} as never,async () => {},async () => {});
	t.after(async () => { s.orchestration.sessions.dispose(); s.knowledge.dispose(); s.retrieval.dispose(); await s.memoryV2?.dispose(); });
	const wire: Wire[] = [];
	const bodies: string[] = [];
	// 生产服务、会话控制器、协议序列化和用量结算保持原样，仅在传输出口由内存接收器接收。
	s.communication.transport.fetch = async (input,init) => {
		const req = new Request(input,init);
		assert.equal(req.url,baseUrl + '/chat/completions');
		const raw = await req.text();
		const body = JSON.parse(raw) as Wire;
		if (body.model === background.model) bodies.push(raw);
		wire.push({ ...body,bytes: Buffer.byteLength(raw) });
		const content = body.model === primary.model ? '已收到青柠项目的需求。' : result({
			system: body.messages[0]!.content, messages: [body.messages[1]!],
		} as ModelRequest).content;
		const chunk = { id: 'cmpl-fixture', object: 'chat.completion.chunk', created: 1, model: body.model };
		return new Response('data: ' + JSON.stringify({ ...chunk,choices: [{ index: 0, delta: { role: 'assistant',content }, finish_reason: 'stop' }] })
			+ '\n\ndata: ' + JSON.stringify({ ...chunk, choices: [], usage: { prompt_tokens: 120, completion_tokens: 5, total_tokens: 125 } }) + '\n\ndata: [DONE]\n\n',
			{ status: 200, headers: { 'content-type':'text/event-stream' } });
	};
	const v = s.memoryV2!;
	await v.updateLibrarySettings(ctx, { masterEnabled: true,     });
	const workspace = { mode: 'vault' as const, path: f.cwd };
	async function submit(conversationId: string,instruction: string,dialog = false) {
		const run = await s.orchestration.sessions.submit({ conversationId,instruction,refs: [],workspace,...(dialog ? { conversationKind: 'dialog' as const } : {}) },{},undefined,{ executionMode: 'full-access' }).result;
		assert.equal(run.status,'done',run.error);
		const saved = (await store.load(conversationId)).runs;
		assert.equal(saved.length,1);
		assert.ok(saved[0]!.state.messages.some(m => m.role === 'assistant' && m.content.includes('青柠项目')));
		return saved[0]!;
	}
	return { s,v,f,local,settings,store,wire,bodies,workspace,submit };
}

for (const mode of ['continuous','staggered','default-staggered']) void test('S5-FIX4-D 真实协议、自动调度和生产计量 ' + mode,async t => {
	const idle = mode === 'default-staggered'?2000:300;
	let idleTimers = 0;
	if (idle !== 2000) {
		// 生产装配未公开空闲间隔，测试只替换自动排空的 2 秒延时，保留请求超时及真实时钟。
		const timers = process.getBuiltinModule('node:timers');
		const original = timers.setTimeout;
		t.mock.method(timers,'setTimeout',(...args:unknown[]) => {
			if (args[1] === 2000 && String(args[0]).includes('runDrain')) {
				idleTimers++;
				args[1] = idle;
			}
			return Reflect.apply(original,timers,args) as unknown;
		});
	}
	const {s,v,wire,bodies,workspace,submit} = await host(t);
	await submit('wire-one',BELIEF.quote);
	if (mode !== 'continuous') {
		assert.ok(await waitFor(()=>bodies.length>0,15000));
		await sleep(70);
		assert.equal(bodies.length,1);
	}
	await submit('wire-two','以后外发周报只列风险。');
	// 单卡整理和自动主题都可无请求成功。记录这个信号，但要等第二次提取及实际整理也完成。
	{
		assert.ok(await waitFor(async()=>(await v.backgroundListJobs(ctx)).filter(j=>j.kind==='extract'&&j.status==='success').length===2,15000));
		await v.backgroundEnqueueConsolidation({...ctx,workspace},{scopeType:'workspace'});
		await v.backgroundDrain();
	}
	const started = Date.now();
	let firstSignal = false;
	let lastState = '';
	const settled = await waitFor(async () => {
		const jobs = await v.backgroundListJobs(ctx);
		const maintained = jobs.some(j=>j.kind==='wiki' && j.status==='success') && jobs.some(j=>j.kind==='dream' && j.status==='success');
		const extracted = jobs.filter(j=>j.kind==='extract' && j.status==='success').length;
		const pending = jobs.some(j=>j.status==='running' || j.status==='queued');
		lastState = JSON.stringify({mode,elapsed:Date.now()-started,sends:bodies.length,jobs:jobs.map(j=>[j.kind,j.status])});
		if (maintained && !firstSignal) {
			t.diagnostic('首次整理及主题成功 ' + lastState);
			firstSignal = true;
		}
		return maintained && extracted===2 && bodies.length>=5 && !pending;
	},15000);
	t.diagnostic('整批结算检查 ' + lastState);
	assert.ok(settled,lastState);
	// 整批成功后再等两次空闲周期，覆盖稍后生成的待办。
	await sleep(2*idle+100);
	const jobs = await v.backgroundListJobs(ctx);
	assert.ok(!jobs.some(j=>j.status==='running'||j.status==='queued'));
	const ledger = await s.usageLedger.load();
	const billed = ledger.filter(item=>item.kind.startsWith('memory-'));
	const counts = await quotaCounts(v.dbPath);
	const actual = wire.filter(w=>w.model===background.model);
	const active = await v.listRecords({...ctx,workspace},{status:'active'});
	const db = await openDb(v.dbPath);
	try {
		const requests = db.prepare('SELECT stage,request_id,outcome FROM background_requests WHERE dispatched=1').all();
		const stages = requests.map(r=>r.stage).sort();
		t.diagnostic(JSON.stringify({mode,idle,idleTimers,stages,bytes:actual.map(w=>w.bytes),uniqueBodies:new Set(bodies).size,ledger:ledger.map(l=>[l.kind,l.prompt,l.output]),counts,records:active.length}));
		if (idle===300) assert.ok(idleTimers>=2);
		assert.equal(db.prepare('SELECT count(*) AS n FROM background_events WHERE consumed_at IS NOT NULL').get()?.n,2);
		assert.equal(new Set(requests.map(r=>r.request_id)).size,actual.length);
		assert.ok(requests.every(r=>r.outcome==='committed'));
		assert.equal(active.length,2);
		assert.ok(billed.every(l=>l.prompt===120 && l.output===5));
		for (const w of actual) {
			assert.equal(w.model,background.model);
			assert.deepEqual([w.messages.map(m=>m.role),w.tools?.length??0],[['system','user'],0]);
		}
		assert.deepEqual([actual.length,new Set(bodies).size,billed.length,counts.day,counts.month,ledger.filter(l=>l.kind==='main').length],[5,5,5,5,5,2]);
		assert.deepEqual(stages,['dream','extract','extract','reconcile','wiki']);
		assert.deepEqual(billed.map(l=>l.kind).sort(),['memory-consolidate','memory-extract','memory-extract','memory-reconcile','memory-wiki']);
	} finally { db.close(); }
});

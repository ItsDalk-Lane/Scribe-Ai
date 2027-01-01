import '../../../ui/tests/domWindow';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { mkdir, readdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { fixture } from '../../../runtime/tests/agentFixture';
import { mockModalHost } from '../../../interaction/tests/modalHost';
import { normalizeSettings } from '../../settings/defaults';
import { queuedModelDestination } from '../../settings/modelConnection';
import { createConversationStore } from '../../storage/conversationStore';
import { TEST_DEVICE } from './fixtures';
import { BELIEF, quotaCounts, waitFor, openDb, type ModelRequest } from './s5Fix3Harness';
import { result } from './s5Fix3CoreHelpers';
import { EMBED_MODEL, EXTRACT_MODEL, FakeKnowledgeGateway, FakeVault, writeVaultFile } from '../../knowledge/tests/serviceHelpers';
import { NovelJournal } from '../../novel/journal';
import { BookEdit } from '../../novel/edit';
import { notesOf } from '../../novel/model';
import { readBook } from '../../novel/library';
import { memoryDrive, testBook } from '../../novel/tests/memoryDrive';
import { restorePreferences, sourceConsent, type Preferences } from '../../semantic/preferences';
import { createIndex } from '../../semantic/engine';
import { Retrieval } from '../../semantic/service';
import { EmbeddingService } from '../../semantic/backend';

const primary = { providerId: 'custom-fix', model: 'main-model' };
const background = { ...primary, model: 'bg-model-x' };
const baseUrl = 'https://fixture.invalid/v1';
const ctx = { actor: TEST_DEVICE };
type Wire = { bytes: number; model: string; messages: { role: string; content: string }[]; temperature?: number; tools?: unknown[]; max_tokens?: number; max_completion_tokens?: number };
async function host(t: TestContext, mode: 'off'|'unavailable'|'active', cap = 12000) {
	mockModalHost(t);
	const { createServices } = await import('../../../services');
	const f = await fixture(t);
	// macOS 的临时目录可能通过 /var 别名提供。知识库要求完整的真实工作区路径。
	f.cwd = await realpath(f.cwd);
	Object.assign(f.app.vault.adapter, { getBasePath: () => f.cwd });
	if (mode === 'unavailable') {
		const dir = join(f.cwd, '.scribe-ai', 'memory-v2');
		await mkdir(dir, { recursive: true });
		const db = await openDb(join(dir,'archive.sqlite'), false);
		db.exec("CREATE TABLE meta(key TEXT PRIMARY KEY,value TEXT NOT NULL); INSERT INTO meta VALUES('owner_context','device-fixture'); PRAGMA user_version=999");
		db.close();
	}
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
	// 生产服务、会话控制器、协议序列化和用量结算保持原样，仅在传输出口由内存接收器接收。
	s.communication.transport.fetch = async (input,init) => {
		const req = new Request(input,init);
		assert.equal(req.url,baseUrl + '/chat/completions');
		const raw = await req.text();
		const body = JSON.parse(raw) as Wire;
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
	if (mode !== 'unavailable') await v.updateLibrarySettings(ctx, { masterEnabled: mode === 'active',     });
	const workspace = { mode: 'vault' as const, path: f.cwd };
	async function submit(conversationId: string,instruction: string,dialog = false) {
		const run = await s.orchestration.sessions.submit({ conversationId,instruction,refs: [],workspace,...(dialog ? { conversationKind: 'dialog' as const } : {}) },{},undefined,{ executionMode: 'full-access' }).result;
		assert.equal(run.status,'done',run.error);
		const saved = (await store.load(conversationId)).runs;
		assert.equal(saved.length,1);
		assert.ok(saved[0]!.state.messages.some(m => m.role === 'assistant' && m.content.includes('青柠项目')));
		return saved[0]!;
	}
	return { s,v,f,local,settings,store,wire,workspace,submit };
}
for (const cap of [2200,12000]) void test('S5-FIX3-X 真会话、自动调度、最终协议和生产账本 ' + cap, async t => {
	const { s,v,wire,workspace,submit } = await host(t,'active',cap);
	await submit('wire-one',BELIEF.quote);
	if (cap > 2200) await submit('wire-two','以后外发周报只列风险。');
	if(cap>2200) {
		assert.ok(await waitFor(async()=>(await v.backgroundListJobs(ctx)).filter(j=>j.kind==='extract'&&j.status==='success').length===2,15000));
		await v.backgroundEnqueueConsolidation({...ctx,workspace},{scopeType:'workspace'});
		await v.backgroundDrain();
	}
	const done = await waitFor(async () => {
		const jobs = await v.backgroundListJobs(ctx);
		return cap === 2200 ? jobs.some(j => j.kind === 'extract' && ['success','failed'].includes(j.status))
			: jobs.some(j => j.kind === 'wiki' && j.status === 'success') && jobs.some(j => j.kind === 'dream' && j.status === 'success');
	},15000);
	const jobs = await v.backgroundListJobs(ctx);
	assert.ok(done,JSON.stringify(jobs.map(j => [j.kind,j.status,j.error])));
	const actual = wire.filter(w => w.model === background.model);
	const ledger = await s.usageLedger.load();
	const billed = ledger.filter(item => item.kind.startsWith('memory-'));
	const counts = await quotaCounts(v.dbPath);
	const active = await v.listRecords({ ...ctx,workspace }, { status:'active' });
	const db = await openDb(v.dbPath);
	try {
		const events = db.prepare('SELECT consumed_at FROM background_events').all();
		assert.equal(events.length, cap > 2200 ? 2 : 1);
		assert.ok(events.every(event => event.consumed_at != null));
		const requests = db.prepare('SELECT stage, request_id, outcome FROM background_requests WHERE dispatched=1').all();
		assert.equal(new Set(requests.map(r => r.request_id)).size, actual.length);
		assert.ok(requests.every(r => r.outcome === 'committed'));
		if (cap > 2200) assert.deepEqual(requests.map(r => r.stage).sort(), ['dream','extract','extract','reconcile','wiki']);
		else assert.equal(db.prepare("SELECT 1 FROM background_requests WHERE outcome='reserved'").get(), undefined);
	} finally { db.close(); }
	t.diagnostic(JSON.stringify({ cap, bytes: actual.map(w => w.bytes), ledger: ledger.map(item => [item.kind,item.prompt,item.output]), counts, records: active.length }));
	assert.ok(actual.every(r => r.model===background.model));
	assert.deepEqual(counts,{ day: actual.length, month: actual.length });
	assert.equal(billed.length, actual.length);
	assert.equal(ledger.filter(r => r.kind === 'main').length,cap > 2200 ? 2 : 1);
	if (cap === 2200) {
		assert.equal(actual.length,1); assert.equal(active.length,1);
		assert.ok(!jobs.some(j => j.error === 'input-budget'));
		return;
	}
	assert.deepEqual(billed.map(r => r.kind).sort(),['memory-consolidate','memory-extract','memory-extract','memory-reconcile','memory-wiki']);
	assert.ok(billed.every(r => r.prompt === 120 && r.output === 5));
	for (const r of actual) assert.deepEqual([r.messages.map(m=>m.role),r.tools?.length??0],[['system','user'],0]);
	assert.equal(active.length,2);
});

for (const mode of ['off','unavailable'] as const) void test('S5-FIX3-B M23 同一隔离工作区四项独立业务操作 ' + mode, async t => {
	const { f,s,v,store,wire,workspace,settings,local,submit } = await host(t,mode);
	if (mode === 'off') assert.equal((await v.getSettings(ctx)).library.masterEnabled,false);
	else assert.equal((await v.status()).reason,'corrupt');
	const { createElement } = await import('react');
	const { MemoryV2Content } = await import('../../../interaction/memoryV2/MemoryV2Center');
	const { PortalProvider } = await import('../../../ui/host/PortalProvider');
	const { renderInDom } = await import('../../../ui/tests/renderInDom');
	const { tr } = await import('../../../interaction/locales/translate');
	const portal = document.body.createDiv();
	t.after(() => portal.remove());
	const panel = createElement(MemoryV2Content, { service: v, context: { ...ctx, workspace } });
	const { container } = renderInDom(t, createElement(PortalProvider, { root: portal, children: panel }));
	const dbWarning = 'The database cannot be opened safely. The original is preserved.';
	const hint = mode === 'off' ? tr('memory-v2-master-off-hint') : tr('memory-v2-unavailable', { reason: dbWarning });
	assert.ok(await waitFor(() => Boolean(container.textContent?.includes(hint) && !container.textContent?.includes(tr('memory-v2-loading')))));
	if (mode === 'unavailable') assert.ok(container.querySelector('[role="alert"]')?.textContent?.includes(dbWarning));
	const create = Array.from(container.querySelectorAll('button')).find(button => button.textContent === tr('memory-v2-new'));
	if (mode === 'off') {
		assert.ok(create?.disabled);
		create.click();
		assert.equal(container.querySelector('.mvc-editor'), null);
	} else assert.equal(create, undefined);
	assert.equal('longTermMemory' in s, false);
	assert.equal('memoryRetrospective' in s, false);
	await assert.rejects(v.createRecord({ ...ctx,workspace },{ summary:'不应写入的规则。',scopeType:'workspace' }),
		mode === 'off' ? /总开关未开启/u : /缺少配对/u);
	const saved = await submit('history-one','青柠项目下周验收。',true);
	assert.notEqual(saved.request.memoryGrant?.allowed,true);
	assert.notEqual(saved.request.memoryV2Grant?.purposes['auto-extract'].decision,'allowed');
	const gateway = new FakeKnowledgeGateway();
	Object.assign(s.knowledge,{ gateway });
	Object.assign(f.app.vault,new FakeVault());
	await writeVaultFile(f.cwd,'docs/fixture.md','# 星河\n\n星河项目使用 SQLite 知识库。');
	await s.knowledge.start();
	const review = await s.knowledge.prepareReview({ extractionModel: EXTRACT_MODEL, embeddingModel: EMBED_MODEL, deepModel:null,
		limits:{ concurrency:1,requestsPerMinute:600,monthlyTokens:5000000 } },{ enable:true });
	await s.knowledge.confirmReview(review.token);
	await s.knowledge.requireService().flush();
	const searched = await s.knowledge.search({ query:'SQLite 知识库', mode:'fast',limit:5 });
	assert.equal(searched.status,'ok');
	assert.ok(searched.hits.some(i => i.documentPath === 'docs/fixture.md'));
	// 同一个实际聊天存储，检索引擎进程用本机同一实现，嵌入输出用虚构向量。
	const embeddings = new EmbeddingService(f.cwd,() => ({ settings, models: { ...s.communication.models,embed: async request => request.input.map(() => new Float32Array([1,0])) } }),TEST_DEVICE);
	const retrieval = new Retrieval(f.app,store,f.cwd,local,embeddings,settings,async () => {},() => {
		const run = createIndex(); return { run: async op => run(op), close() {} };
	});
	t.after(() => retrieval.dispose());
	await retrieval.initialize();
	const prefs = { ...retrieval.chats.config, enabled:true,model:{ providerId: primary.providerId, model:'embed-a' },exclude:[] };
	await retrieval.configure('chats',{ ...prefs,consent:sourceConsent('chats',prefs,embeddings) });
	assert.ok(await waitFor(() => !retrieval.chats.status.busy));
	const found = await retrieval.searchChatHistoryExplicit({ workspacePaths:[f.cwd],query:'青柠项目',authorize:p => p === f.cwd });
	assert.ok(JSON.stringify(found).includes('history-one'));
	const initial = testBook();
	const { root, id } = initial.book;
	const novel = memoryDrive(initial.files);
	const journal = new NovelJournal(root, novel.drive, novel.store(root, id, 'journal'));
	const edit = new BookEdit(initial);
	const chapter = notesOf(edit.book,'chapter')[0]!;
	edit.field(chapter.id,'body','林舟收到了怀表。');
	await journal.commit(edit.plan('建立章节').batch);
	const base = await readBook(novel.drive, root);
	const writes = new BookEdit(base);
	writes.add('memory',{ summary:'怀表归林舟',knownBy:'林舟',evidence:'林舟收到了怀表',sourceVersion:notesOf(base.book,'chapter')[0]!.version,confirmed:'true' },'watch',chapter.id);
	const plan = writes.plan('确认记忆');
	await journal.commit(plan.batch);
	const reopened = new NovelJournal(root, novel.drive, novel.store(root, id, 'journal'));
	await reopened.load();
	assert.equal(reopened.data.pending, undefined);
	assert.ok(reopened.data.recent.some(batch => batch.id === plan.batch.id));
	const book = (await readBook(novel.drive, root)).book;
	// 书稿快照只包括受管理的章节和记录，外层模板及视图文件也必须原样保留。
	const expectedFiles = new Map([...initial.files, ...plan.final.files]);
	assert.equal(novel.files.size, expectedFiles.size);
	for (const [path, text] of expectedFiles) assert.equal(novel.files.get(path) === text, true);
	assert.equal(notesOf(book,'memory')[0]!.fields.summary,'怀表归林舟');
	assert.equal(wire.length,1);
	assert.equal((await s.usageLedger.load()).length,1);
	// 等待已登记的维护通知全部消费，不能依赖用例在空闲调度前结束。
	if (mode === 'off') await v.backgroundDrain();
	assert.equal((await v.backgroundListJobs(ctx)).length,0);
	assert.equal((await readdir(join(f.cwd,'.scribe-ai'))).includes('long-term-memory'),false);
});

for (const entry of ['agent','dialog','plan'] as const) void test('S7 M07 实发和保存逐次匹配 '+entry,async t=>{
	const {s,v,store,wire,workspace}=await host(t,'active');
	const text='演示偏好青柠仙人掌，仅使用十一号字。';
	await v.createRecord(ctx,{scopeType:'personal',summary:text,pinned:true,confirmations:{scopeExpansion:true,pin:true}});
	const conversationId='delivery-'+entry;
	const result=await s.orchestration.sessions.submit({conversationId,instruction:'请问候读者。',refs:[],workspace,
		...(entry==='dialog'?{conversationKind:'dialog' as const}:entry==='plan'?{intent:'plan' as const}:{})},{},undefined,{executionMode:'full-access'}).result;
	assert.equal(result.status,'done',result.error);
	const sent=wire.filter(r=>r.model===primary.model&&JSON.stringify(r).includes('青柠仙人掌'));
	assert.ok(sent.length>0);
	const [run]=(await store.load(conversationId)).runs;
	const deliveries=run?.deliveries??[];
	assert.ok(deliveries.some(d=>d.kind==='memory-v2'));
	assert.equal(deliveries.filter(d=>d.kind==='memory-v2-attempt').length,sent.length);
	if(entry!=='agent')assert.ok(deliveries.every(d=>d.kind.startsWith('memory-v2')));
});

for(const via of ['submit','queue'] as const) for(const type of ['legacy','missing'] as const) void test('S7 M04 拒绝持久化 '+via+' '+type,async t=>{
	const {s,v,store,workspace}=await host(t,'active');
	const conversationId='denied-'+via+'-'+type;
	const instruction='请保留普通应答。';
	const grant=await v.captureGrant(ctx,{entry:'agent',capturedBy:'submit',request:{conversationId,instruction,refs:[]},workspace});
	const request={conversationId,instruction,refs:[],workspace,...(type==='legacy'?
		{memoryGrant:{allowed:false,recipient:'fixture'}}:{memoryV2Grant:{...grant,id:'missing-snapshot'}})};
	if(via==='queue') {
		const destination=queuedModelDestination(primary,s.communication.models.modelConnection);
		assert.ok(destination);
		await s.orchestration.conversations.enqueue(conversationId,{id:'q-denial',request,destination});
		const [first]=(await store.load(conversationId)).queue??[];
		assert.equal(first?.request.memoryV2Disabled,true);
		const result=await s.orchestration.sessions.submitQueued(first,{},()=>{}, {executionMode:'full-access'}).result;
		assert.equal(result.status,'done',result.error);
		const saved=(await store.load(conversationId)).runs[0]!;
		assert.equal(saved.request.memoryV2Disabled,true);
		assert.equal((await import('../grants')).historyRunEligibility(saved).eligible,false);
	} else {
		const result=await s.orchestration.sessions.submit(request,{},undefined,{executionMode:'full-access'}).result;
		assert.equal(result.status,'done',result.error);
		const [saved]=(await store.load(conversationId)).runs;
		assert.equal(saved?.request.memoryV2Disabled,true);
		assert.equal((await import('../grants')).historyRunEligibility(saved).eligible,false);
	}
});

void test('V2 真实服务沿用原话账本的消息身份，排除与恢复均收紧已排队任务的授权', async t => {
	const { s, v, f, settings, workspace, submit, wire } = await host(t, 'active');
	await s.retrieval.initialize();
	settings.memoryV2!.originalTextAuthorized = true;
	await v.updateLibrarySettings(ctx, { historyEnabled: true,   });
	const original = '海棠发布日定为周一。';
	const first = await submit('ledger-old', original);
	const recipient = first.request.memoryV2Grant?.recipient;
	assert.ok(recipient);
	const live = { ...ctx, entry: 'agent' as const, workspace, conversationId: 'ledger-query', taskId: 'ledger-current', targetVersion: 'v1', recipient };
	const capture = () => v.captureGrant(ctx, { ...live, request: { conversationId: live.conversationId,
		instruction: '查询海棠的发布日。', refs: [] }, capturedBy: 'submit', originalTextAuthorized: true });
	const search = (grant: Awaited<ReturnType<typeof capture>>) => v.search(live, { query: '海棠', mode: 'history' }, { grant });
	const old = await capture();
	assert.deepEqual((await search(old)).items.map(item => item.text), [original]);
	const group = await s.memory.memories({ query: '海棠', workspacePaths: [workspace.path] }, new AbortController().signal).next();
	assert.ok(!group.done);
	const row = group.value.rows[0]!;
	assert.equal(row.text, original);
	const { createElement } = await import('react');
	const { MemoryV2Content } = await import('../../../interaction/memoryV2/MemoryV2Center');
	const { PortalProvider } = await import('../../../ui/host/PortalProvider');
	const { renderInDom, dispatchInDom, fireEvent } = await import('../../../ui/tests/renderInDom');
	const portal = document.body.createDiv();
	t.after(() => portal.remove());
	const panel = createElement(MemoryV2Content, {
		service: v, context: { ...ctx, workspace }, host: { app: f.app, services: s }, options: { tab: 'history' },
	});
	const { container } = renderInDom(t, createElement(PortalProvider, { root: portal, children: panel }));
	const button = (name: string) => Array.from(container.querySelectorAll('button')).find(b => b.textContent === name);
	assert.ok(await waitFor(() => Boolean(button('Chat originals'))));
	dispatchInDom(() => fireEvent.click(button('Chat originals')!));
	assert.ok(await waitFor(() => Boolean(container.textContent?.includes(original))));
	assert.doesNotMatch(container.textContent ?? '', /Embedded|Indexing/u);
	await s.retrieval.manage(row, 'exclude');
	assert.equal((await search(old)).status, 'denied');
	const excluded = await capture();
	assert.equal((await search(excluded)).status, 'empty');
	await s.retrieval.manage(row, 'restore');
	assert.equal((await search(excluded)).status, 'denied');
	assert.equal((await search(await capture())).status, 'ok');
	await s.retrieval.manage(row, 'delete');
	assert.equal((await search(await capture())).status, 'empty');
	assert.equal(s.memory.status.vectors, 0);
	assert.equal(wire.length, 1, '除了保存原会话的主聊天请求，原话检索与管理不发送网络请求');
});

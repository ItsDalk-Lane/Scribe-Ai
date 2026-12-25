import '../../../ui/tests/domWindow';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { mockModalHost } from '../../../interaction/tests/modalHost';
import { fixture } from '../../../runtime/tests/agentFixture';
import { normalizeSettings } from '../../settings/defaults';
import { createConversationStore } from '../../storage/conversationStore';
import { makeService, ownerContext, tempVault, conversationStore, startEntry, messagesEntry, finishEntry, ordinaryMessages, TEST_OWNER, TEST_DEVICE } from './fixtures';
import { normalizeMemoryV2Settings } from '../settings';
import type { MemoryV2Context, MemoryV2RecipientBinding } from '../types';
import type { ScribeSettings, TaskRequest } from '../../../types';

/** S5-FIX1 产品接线与回退红绿回归：真实提交入口接收方绑定、真实服务装配调度、回退不恢复旧写入与旧授权。 */

const BG: MemoryV2RecipientBinding = { providerId: 'bg-provider', model: 'bg-model', protocol: 'openai-completions', baseUrl: 'https://bg.example/v1', fingerprint: 'fp-bg' };
const CHAT: MemoryV2RecipientBinding = { providerId: 'chat-provider', model: 'chat-model', protocol: 'openai-completions', baseUrl: 'https://chat.example/v1', fingerprint: 'fp-chat' };

function localStateFixture() {
	return {
		memoryScope: TEST_DEVICE,
		signWorkspace: (payload: string) => createHash('sha256').update('fixture-sign:' + payload).digest('hex'),
		workspaceReceipt: () => undefined, workspaceRecord: undefined,
		retrievalPreferences: () => undefined, signAutomation: () => '', isCommandApproved: () => false,
		directoryRulesTrusted: () => false, workspaceGroups: () => [],
	} as never;
}

const manifest = { id: 'scribe-ai', name: 'Scribe', version: '1.2.5', minAppVersion: '1.0.0' } as never;

/** 用真实插件方法构造回退宿主：设置写入队列与监听沿用生产实现，只替换持久化出口。 */
function rollbackHost(pluginPrototype: unknown, services: unknown, settings: ScribeSettings) {
	const prototype = pluginPrototype as { enqueueSettingsSave(this: unknown, write: () => Promise<void>): Promise<void> };
	const written: { value?: ScribeSettings } = {};
	const host = {
		services, settings,
		settingsSave: Promise.resolve(), settingsListeners: [] as (() => void)[],
		writeSettings: async (next: ScribeSettings) => { written.value = next; },
		enqueueSettingsSave(this: unknown, write: () => Promise<void>) { return prototype.enqueueSettingsSave.call(this, write); },
	};
	return { host, written };
}

void test('S5-FIX1-W01 真实提交入口必须绑定后台提取与整理接收方，而不是主聊天接收方', async t => {
	mockModalHost(t);
	const { captureMemoryGrant } = await import('../../../interaction/retrievalUi');
	const vault = await tempVault(t);
	const service = makeService(t, vault, {
		conversations: conversationStore(vault), authorizeSource: () => ({ allowed: true }),
		background: { resolveExtractReceiver: () => BG, resolveConsolidateReceiver: () => BG },
	});
	await service.updateLibrarySettings(ownerContext(), { masterEnabled: true, extractEnabled: true, extractAuthorized: true, consolidateEnabled: true, consolidateAuthorized: true });
	const settings = normalizeSettings(null);
	settings.memoryV2 = { runtime: 'v2', background: { extractModel: { providerId: BG.providerId, model: BG.model }, consolidateModel: { providerId: BG.providerId, model: BG.model } } };
	const plugin = { services: { settings, memoryV2: service, localState: { memoryScope: TEST_OWNER }, retrieval: undefined } } as never;
	const request: TaskRequest = { conversationId: 'conv-w01', instruction: '以后周报先列风险，再列进展。', refs: [], workspace: { mode: 'vault', path: vault } };
	await captureMemoryGrant(plugin, request, { providerId: CHAT.providerId, model: CHAT.model, baseUrl: CHAT.baseUrl, api: 'openai-completions', fingerprint: CHAT.fingerprint });
	const grant = request.memoryV2Grant;
	assert.ok(grant, '提交入口未捕获授权');
	assert.equal(grant.purposes['auto-extract'].decision, 'allowed');
	assert.deepEqual(grant.purposes['auto-extract'].recipient, BG, '提交保存的是主聊天接收方，后台实际发往另一个提取模型');
	assert.deepEqual(grant.purposes.consolidate.recipient, BG, '整理用途缺少对应接收方绑定');
	assert.deepEqual(grant.recipient, CHAT);
});

void test('S5-FIX1-W02 真实服务装配：落盘事件自动驱动后台，启动不扫描旧会话', async t => {
	mockModalHost(t);
	const { createServices } = await import('../../../services');
	const f = await fixture(t);
	const settings = normalizeSettings(null);
	const providerId='custom-fix',model='bg-test-model';
	settings.providerModels[providerId]=[model];
	settings.customProviders[providerId]={label:'Fixture',baseUrl:'https://fixture.invalid/v1',protocol:'openai-completions'};
	settings.memoryV2 = { runtime:'v2',background:{extractModel:{providerId,model},consolidateModel:null} };
	settings.memory = { enabled: false };
	const store = createConversationStore(join(f.cwd, 'conversations-w02'));
	// 启动前已存在的旧会话不得被自动扫描入队。
	await store.append('conv-old', [
		startEntry('conv-old', 'task-old', '旧会话任务', { workspace: { mode: 'vault', path: f.cwd } }),
		messagesEntry('task-old', ordinaryMessages('旧会话任务')),
		finishEntry('task-old', 'done'),
	]);
	const services = createServices(f.app, settings, manifest, store, localStateFixture(), join(f.cwd, 'cache-w02'),
		async () => {}, {} as never, async () => {}, async () => {});
	t.after(() => { void services.memoryV2?.dispose(); });
	assert.ok(services.memoryV2);
	assert.equal(services.longTermMemory, undefined);
	await services.memoryV2.updateLibrarySettings({ actor: TEST_DEVICE }, { masterEnabled: true, extractEnabled: true, extractAuthorized: true });
	const jobsBefore = await services.memoryV2.backgroundListJobs({ actor: TEST_DEVICE });
	assert.equal(jobsBefore.length, 0, '启动扫描了旧会话');
	// 真实产品落盘观察器：新任务完成后必须自动入队，无需手动调用处理方法。
	const grant = await services.memoryV2.captureGrant({ actor: TEST_DEVICE }, {
		request: { conversationId: 'conv-new', instruction: '以后周报先列风险，再列进展。', refs: [] },
		entry: 'agent', capturedBy: 'submit', recipient: CHAT, extractRecipient:services.memoryV2.backgroundReceivers().extract, workspace: { mode: 'vault', path: f.cwd }, taskId: 'task-new',
	});
	assert.equal(grant.purposes['auto-extract'].decision,'allowed');
	const productStore = services.orchestration.conversations;
	await productStore.append('conv-new', [
		startEntry('conv-new', 'task-new', '以后周报先列风险，再列进展。', { workspace: { mode: 'vault', path: f.cwd }, memoryV2Grant: grant } as never),
		messagesEntry('task-new', ordinaryMessages('以后周报先列风险，再列进展。')),
		finishEntry('task-new', 'done'),
	]);
	await services.memoryV2.backgroundFlush();
	const jobs = await services.memoryV2.backgroundListJobs({ actor: TEST_DEVICE });
	assert.equal(jobs.length, 1, '真实落盘事件没有自动登记待办');
	assert.equal(jobs[0]!.conversationId, 'conv-new');
});

void test('S5-FIX1-W03 从 V2 回退：不得隐式恢复旧写入与旧模型授权，双侧数据与配置保留', async t => {
	mockModalHost(t);
	const { default: ScribeAiPlugin } = await import('../../../main');
	const { createServices } = await import('../../../services');
	const f = await fixture(t);
	const settings = normalizeSettings(null);
	// 旧开关与旧复盘授权原本开启。
	settings.memory = { enabled: true, retrospective: { enabled: true, authorized: true, model: { providerId: 'old-provider', model: 'old-model' } } } as never;
	settings.memoryV2 = { runtime: 'v2', originalTextAuthorized: true, deep: { model: null }, background: { extractModel: { providerId: 'bg-provider', model: 'bg-model' }, consolidateModel: null } };
	const store = createConversationStore(join(f.cwd, 'conversations-w03'));
	const services = createServices(f.app, settings, manifest, store, localStateFixture(), join(f.cwd, 'cache-w03'),
		async () => {}, {} as never, async () => {}, async () => {});
	t.after(() => { void services.memoryV2?.dispose(); });
	// 先产生 V2 数据。
	const ctx: MemoryV2Context = { actor: TEST_DEVICE, workspace: { mode: 'vault', path: f.cwd } };
	await services.memoryV2!.updateLibrarySettings(ctx, { masterEnabled: true });
	await services.memoryV2!.createRecord(ctx, { summary: 'V2 侧数据。', scopeType: 'workspace', kind: 'cognition' });
	const { host, written } = rollbackHost(ScribeAiPlugin.prototype, services, settings);
	await (ScribeAiPlugin.prototype as unknown as { saveMemoryV2Runtime(this: unknown, runtime: 'legacy' | 'v2'): Promise<void> })
		.saveMemoryV2Runtime.call(host, 'legacy');
	assert.ok(written.value, '回退未保存设置');
	const saved = written.value;
	assert.equal(saved.memoryV2?.runtime, 'legacy');
	// V2 配置不得只剩运行时选择。
	assert.equal(saved.memoryV2?.originalTextAuthorized, true, 'V2 设置只剩运行时选择');
	assert.deepEqual(saved.memoryV2?.background?.extractModel, { providerId: 'bg-provider', model: 'bg-model' });
	// 回退后旧管线不得恢复写入与旧模型授权。
	const normalized = normalizeMemoryV2Settings(saved.memoryV2);
	assert.equal((normalized as unknown as { rolledBackFromV2?: boolean }).rolledBackFromV2, true, '未区分原本使用旧管线与从 V2 回退');
	const reloaded = createServices(f.app, saved, manifest, createConversationStore(join(f.cwd, 'conversations-w03-reload')), localStateFixture(), join(f.cwd, 'cache-w03-reload'),
		async () => {}, {} as never, async () => {}, async () => {});
	t.after(() => { reloaded.longTermMemory?.clearTemporary(); void reloaded.memoryV2?.dispose(); });
	assert.equal(reloaded.memoryRetrospective, undefined, '回退后重新构造了旧复盘模型授权');
	assert.equal(reloaded.memoryConsolidation, undefined, '回退后重新构造了旧整理写入');
	assert.equal(reloaded.memoryConsolidationTrigger, undefined, '回退后重新构造了旧调度器');
	// V2 数据仍在。
	const reopened = makeService(t, f.cwd, { conversations: undefined, ownerContext: TEST_DEVICE, deviceBinding: TEST_DEVICE });
	const records = await reopened.listRecords(ctx, {});
	assert.equal(records.some(record => record.summary === 'V2 侧数据。'), true, '回退后 V2 数据丢失');
});

void test('S5-FIX1-W04 只有旧版偏好时不再装配旧管线，V2 默认不开启', async t => {
	mockModalHost(t);
	const { createServices } = await import('../../../services');
	const f = await fixture(t);
	const settings = normalizeSettings(null);
	settings.memory = { enabled: true };
	const services = createServices(f.app, settings, manifest, createConversationStore(join(f.cwd, 'conversations-w04')), localStateFixture(), join(f.cwd, 'cache-w04'),
		async () => {}, {} as never, async () => {}, async () => {});
	t.after(() => services.memoryRuntime?.stop('unload'));
	assert.equal(services.longTermMemory, undefined);
	assert.equal(services.memoryRetrospective, undefined);
	assert.ok(services.memoryV2);
	assert.equal((await services.memoryV2.getSettings({ actor: TEST_DEVICE })).library.masterEnabled, false);
});

void test('S5-FIX1-W05 M23 数据库不可用时其他产品功能仍正常：知识库、历史检索与普通聊天', async t => {
	mockModalHost(t);
	const { createServices } = await import('../../../services');
	const f = await fixture(t);
	// 预先建立版本过新的记忆主库，使记忆服务不可用。
	const dbDir = join(f.cwd, '.scribe-ai', 'memory-v2');
	await mkdir(dbDir, { recursive: true });
	const sqlite = await import('../../knowledge/sqlite');
	const Sqlite = await sqlite.loadNodeSqlite();
	const raw = new Sqlite!.DatabaseSync(join(dbDir, 'memory.sqlite'));
	raw.exec('CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);');
	raw.exec("INSERT INTO meta(key, value) VALUES ('owner_context', 'device-fixture');");
	raw.exec('PRAGMA user_version = 999');
	raw.close();
	const settings = normalizeSettings(null);
	settings.memoryV2 = { runtime: 'v2' };
	settings.memory = { enabled: false };
	const services = createServices(f.app, settings, manifest, createConversationStore(join(f.cwd, 'conversations-w05')), localStateFixture(), join(f.cwd, 'cache-w05'),
		async () => {}, {} as never, async () => {}, async () => {});
	t.after(() => { void services.memoryV2?.dispose(); services.knowledge.dispose(); });
	const status = await services.memoryV2!.status();
	assert.equal(status.available, false);
	assert.equal(status.reason, 'too-new');
	const ctx: MemoryV2Context = { actor: TEST_DEVICE, workspace: { mode: 'vault', path: f.cwd } };
	await assert.rejects(() => services.memoryV2!.createRecord(ctx, { summary: '不能假保存', scopeType: 'workspace' }), '数据库不可用时假保存');
	// 知识库独立可用。
	await services.knowledge.start();
	const snapshot = services.knowledge.snapshot();
	assert.notEqual(snapshot.availability, undefined);
	assert.equal(services.knowledge.vaultRoot, f.cwd);
	// 历史检索与普通聊天服务独立存在。
	assert.ok(services.memory, '历史检索服务缺失');
	assert.ok(services.localSearch, '本地资料检索服务缺失');
	assert.ok(services.orchestration.sessions, '普通聊天会话控制器缺失');
	// 记忆不可用不得让其他功能抛错。
	const summaries = await services.orchestration.conversations.list();
	assert.ok(Array.isArray(summaries));
});

void test('S5-FIX1-W06 会话控制器备用构造入口：V2 选择下不得回退旧可写服务与旧授权', async t => {
	mockModalHost(t);
	const { createSessionController } = await import('../../sessionController');
	const f = await fixture(t);
	const settings = normalizeSettings(null);
	settings.memoryV2 = { runtime: 'v2' };
	settings.memory = { enabled: true };
	const store = createConversationStore(join(f.cwd, 'conversations-w06'));
	const sessions = createSessionController(f.app, settings, undefined as never, store, undefined, undefined,
		undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined);
	t.after(() => sessions.dispose());
	// 备用构造入口在 V2 选择下不得冻结旧记忆授权，也不得创建旧可写服务。
	await store.enqueue('conv-w06', { id: 'q1', request: { conversationId: 'conv-w06', instruction: '排队消息', refs: [] } });
	const queued = (await store.getQueued('conv-w06'))[0];
	assert.equal(queued?.request.memoryGrant, undefined, 'V2 选择下备用入口仍冻结旧记忆授权');
	// 旧版偏好不能在缺少新服务时触发备用写入。
	const legacySettings = normalizeSettings(null);
	legacySettings.memory = { enabled: true };
	const legacyStore = createConversationStore(join(f.cwd, 'conversations-w06-legacy'));
	const legacySessions = createSessionController(f.app, legacySettings, undefined as never, legacyStore, undefined, undefined,
		undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined);
	t.after(() => legacySessions.dispose());
	await legacyStore.enqueue('conv-legacy', { id: 'q1', request: { conversationId: 'conv-legacy', instruction: '排队消息', refs: [] } });
	const legacyQueued = (await legacyStore.getQueued('conv-legacy'))[0];
	assert.equal(legacyQueued?.request.memoryGrant, undefined);
	assert.equal(legacyQueued?.request.memoryV2Disabled, true);
});

void test('S5-FIX1-W07 回退覆盖在途取消与迟到回调：旧观察器与调度器不得继续写入', async t => {
	mockModalHost(t);
	const { default: ScribeAiPlugin } = await import('../../../main');
	const { createServices } = await import('../../../services');
	const f = await fixture(t);
	const settings = normalizeSettings(null);
	settings.memory = { enabled: true };
	settings.memoryV2 = { runtime: 'v2' };
	const store = createConversationStore(join(f.cwd, 'conversations-w07'));
	const services = createServices(f.app, settings, manifest, store, localStateFixture(), join(f.cwd, 'cache-w07'),
		async () => {}, {} as never, async () => {}, async () => {});
	const { host, written } = rollbackHost(ScribeAiPlugin.prototype, services, settings);
	const ctx: MemoryV2Context = { actor: TEST_DEVICE, workspace: { mode: 'vault', path: f.cwd } };
	await services.memoryV2!.updateLibrarySettings(ctx, { masterEnabled: true });
	await services.memoryV2!.createRecord(ctx, { summary: '回退前 V2 数据。', scopeType: 'workspace', kind: 'cognition' });
	await (ScribeAiPlugin.prototype as unknown as { saveMemoryV2Runtime(this: unknown, runtime: 'legacy' | 'v2'): Promise<void> })
		.saveMemoryV2Runtime.call(host, 'legacy');
	assert.ok(written.value);
	// 回退后 V2 服务已释放，迟到回调不得再写入。
	await services.memoryV2!.dispose();
	await assert.rejects(() => services.memoryV2!.createRecord(ctx, { summary: '迟到写入', scopeType: 'workspace' }));
	// 重新打开 V2：原有数据与配置仍在，且回退标记被清除。
	const back = normalizeMemoryV2Settings({ ...written.value.memoryV2, runtime: 'v2' });
	assert.equal(back.runtime, 'v2');
	assert.equal((back as unknown as { rolledBackFromV2?: boolean }).rolledBackFromV2, undefined, '重新启用 V2 后仍保留回退停用标记');
	const reopened = makeService(t, f.cwd, { conversations: undefined, ownerContext: TEST_DEVICE, deviceBinding: TEST_DEVICE });
	const records = await reopened.listRecords(ctx, {});
	assert.equal(records.some(record => record.summary === '回退前 V2 数据。'), true, '重新打开 V2 后原有数据丢失');
	assert.equal(records.some(record => record.summary === '迟到写入'), false);
	await writeFile(join(f.cwd, 'rollback-marker.txt'), 'fixture', 'utf8');
});
void test('S7 A4 两轮回退与重新启用只收窄授权，旧文件和新增条目均保留',async t=>{
	mockModalHost(t);
	const {default:Plugin}=await import('../../../main');
	const {createServices}=await import('../../../services');
	const f=await fixture(t);
	f.cwd=await realpath(f.cwd);
	Object.assign(f.app.vault.adapter,{getBasePath:()=>f.cwd});
	const files=['Scribe 记忆/旧例.md','.scribe-ai/memory/主题.md','.scribe-ai/long-term-memory/vectors.json',
		'.scribe-ai/long-term-memory/journal.json','普通笔记.md','.scribe-ai/conversations/原始历史.jsonl'];
	for(const [i,path] of files.entries()){
		await mkdir(join(f.cwd,path,'..'),{recursive:true});
		await writeFile(join(f.cwd,path),JSON.stringify({id:i,text:'示例保留内容'+i})+'\n');
	}
	const hashes=async()=>Promise.all(files.map(async path=>createHash('sha256').update(await readFile(join(f.cwd,path))).digest('hex')));
	const before=await hashes();
	let settings=normalizeSettings({memoryV2:{runtime:'v2'},memory:{enabled:true}});
	const ctx:MemoryV2Context={actor:TEST_DEVICE,workspace:{mode:'vault',path:f.cwd}};
	for(let n=0;n<5;n++){
		const services=createServices(f.app,settings,manifest,createConversationStore(join(f.cwd,'cycle')),localStateFixture(),join(f.cwd,'cache-cycle'),
			async()=>{},{} as never,async()=>{},async()=>{});
		try{
			const active=n%2===0;
			assert.equal(!!services.memoryV2,active);
			assert.ok(!services.longTermMemory && !services.memoryRetrospective && !services.memoryConsolidation && !services.memoryConsolidationTrigger);
			if(services.memoryV2){
				const v=services.memoryV2;
				assert.equal((await v.getSettings(ctx)).library.masterEnabled,false);
				await v.updateLibrarySettings(ctx,{masterEnabled:true});
				const records=await v.listRecords(ctx,{});
				assert.deepEqual(records.map(r=>r.summary).sort(),Array.from({length:n/2},(_,i)=>'新增条目'+i));
				await v.createRecord(ctx,{scopeType:'workspace',summary:'新增条目'+n/2});
			}
			if(n<4){
				const {host,written}=rollbackHost(Plugin.prototype,services,settings);
				await Plugin.prototype.saveMemoryV2Runtime.call(host as never,active?'legacy':'v2');
				assert.ok(written.value);
				settings=normalizeSettings(written.value);
				assert.equal(settings.memoryV2?.runtime,active?'legacy':'v2');
				if(active)await assert.rejects(services.memoryV2!.createRecord(ctx,{scopeType:'workspace',summary:'禁止迟到'}));
			}
			assert.equal((await services.usageLedger.load()).length,0);
		}finally{
			await services.memoryRuntime?.stop('unload');
			services.orchestration.sessions.dispose();services.knowledge.dispose();services.retrieval.dispose();
		}
		assert.deepEqual(await hashes(),before);
	}
	t.diagnostic(JSON.stringify({files,before,after:await hashes(),switches:4}));
});

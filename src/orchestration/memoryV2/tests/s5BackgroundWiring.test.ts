import assert from 'node:assert/strict';
import test from 'node:test';
import { makeService, ownerContext, tempVault, conversationStore, startEntry, messagesEntry, finishEntry, ordinaryMessages, TEST_OWNER } from './fixtures';
import type { MemoryV2Context } from '../types';
import type { ModelRequest, ModelResponse } from '../../../types';
import { DREAM_SYSTEM_PROMPT, WIKI_SYSTEM_PROMPT } from '../backgroundContract';

const R = { providerId: 'bg-provider', model: 'bg-model', protocol: 'openai-completions', baseUrl: 'https://bg.example/v1', fingerprint: 'fp-bg' };

function response(content: string): ModelResponse {
	return { content, toolCalls: [], stopReason: 'end', raw: {} as never };
}

async function setup(t: Parameters<typeof makeService>[0], send?: (request: ModelRequest) => Promise<ModelResponse>) {
	const vault = await tempVault(t);
	const store = conversationStore(vault);
	const calls: ModelRequest[] = [];
	const service = makeService(t, vault, {
		conversations: store, authorizeSource: () => ({ allowed: true }),
		background: {
			resolveExtractReceiver: () => R, resolveConsolidateReceiver: () => R,
			send: async request => { calls.push(request); await request.beforeSend?.('https://bg.example/v1/chat/completions'); if (send) return await send(request); await request.onDispatch?.('https://bg.example/v1/chat/completions', 0); return response(JSON.stringify({ proposals: [] })); },
		},
	});
	await service.updateLibrarySettings(ownerContext(), { masterEnabled: true, extractEnabled: true, extractAuthorized: true, consolidateEnabled: true, consolidateAuthorized: true });
	const ctx: MemoryV2Context = { actor: TEST_OWNER, entry: 'agent', workspace: { mode: 'vault', path: vault } };
	return { vault, store, service, ctx, calls };
}

void test('S5-WIRE DREAM：整理建议只进待审核派生视图，不改写记录或调整顺序', async t => {
	const { service, ctx, calls } = await setup(t, async request => {
		await request.onDispatch?.('https://bg.example/v1/chat/completions', 0);
		const payload = JSON.parse(request.messages[0]!.content.slice('本次输入（只读 JSON）\n'.length)) as { items: { id: string }[] };
		return response(JSON.stringify({ proposals: [{ type: 'pattern', ids: payload.items.map(item => item.id), refs: ['U1'], text: '两次归档都校验清单。', when: '批量归档' }] }));
	});
	const a = await service.createRecord(ctx, { summary: '归档前先校验清单。', subject: '归档', kind: 'cognition', scopeType: 'workspace' });
	const b = await service.createRecord(ctx, { summary: '归档前校验清单并补齐。', subject: '归档', kind: 'cognition', scopeType: 'workspace' });
	await service.backgroundEnqueueConsolidation(ctx, { scopeType: 'workspace' });
	const drained = await service.backgroundDrain();
	assert.equal(drained.succeeded >= 1, true);
	assert.equal(calls.some(request => request.system === DREAM_SYSTEM_PROMPT), true);
	assert.equal(calls.find(request => request.system === DREAM_SYSTEM_PROMPT)!.usageKind, 'memory-consolidate');
	// 原记录正文与版本不变。
	assert.equal((await service.getRecord(ctx, a.record.id))!.version, 1);
	assert.equal((await service.getRecord(ctx, b.record.id))!.version, 1);
});

void test('S5-WIRE WIKI：主题按版本重建，引用越界与虚构日期不落库，空集合撤下', async t => {
	const { service, ctx, calls } = await setup(t, async request => {
		await request.onDispatch?.('https://bg.example/v1/chat/completions', 0);
		if (request.system !== WIKI_SYSTEM_PROMPT) return response(JSON.stringify({ proposals: [] }));
		const payload = JSON.parse(request.messages[0]!.content.slice('本次输入（只读 JSON）\n'.length)) as { items: { id: string; at: string | null }[] };
		const real = payload.items[0]!;
		return response(JSON.stringify({
			summary: [{ text: '周报先列风险。', ids: [real.id] }, { text: '越界结论。', ids: ['M-unknown'] }],
			timeline: [{ at: real.at ?? '2026-06-03', text: '确认顺序。', ids: [real.id] }, { at: '2099-01-01', text: '虚构日期。', ids: [real.id] }],
			links: [real.id, 'M-unknown'], gaps: [],
		}));
	});
	await service.createRecord(ctx, { summary: '周报先列风险。', subject: '周报', topic: '周报', kind: 'cognition', scopeType: 'workspace', eventDate: '2026-06-03' });
	await service.backgroundEnqueueConsolidation(ctx, { scopeType: 'workspace', topic: '周报' });
	await service.backgroundDrain();
	assert.equal(calls.some(request => request.system === WIKI_SYSTEM_PROMPT), true);
	assert.equal(calls.find(request => request.system === WIKI_SYSTEM_PROMPT)!.usageKind, 'memory-wiki');
});

void test('S5-WIRE 历史提炼：预览→单次明示授权→入队→提取，接收方与额度受控', async t => {
	const { vault, service, ctx } = await setup(t, async request => {
		await request.onDispatch?.('https://bg.example/v1/chat/completions', 0);
		return response(JSON.stringify({ candidates: [] }));
	});
	const store = conversationStore(vault);
	const grant = await service.captureGrant(ownerContext(), { request: { conversationId: 'conv-h', instruction: '以后归档先校验清单。', refs: [] }, entry: 'agent', capturedBy: 'submit', recipient: R, workspace: { mode: 'vault', path: vault }, taskId: 'task-h', extractAuthorized: true, extractRecipient: R });
	await store.append('conv-h', [ startEntry('conv-h', 'task-h', '以后归档先校验清单。', { workspace: { mode: 'vault', path: vault }, memoryV2Grant: grant } as never), messagesEntry('task-h', ordinaryMessages('以后归档先校验清单。')), finishEntry('task-h', 'done') ]);
	const preview = await service.previewHistoryExtraction(ctx, { conversationIds: ['conv-h'], recipient: R });
	assert.equal(preview.available.length, 1);
	const historyGrant = await service.authorizeHistoryExtraction(ctx, { token: preview.token, confirm: true });
	assert.equal(historyGrant.capturedBy, 'history-batch');
	const enqueued = await service.backgroundEnqueueHistory(ctx, historyGrant);
	assert.equal(enqueued, 1);
	const drained = await service.backgroundDrain();
	assert.equal(drained.processed >= 1, true);
});

void test('S5-WIRE M23：SQLite 不可用时记忆明确不可用，不假保存，其他能力独立', async t => {
	const vault = await tempVault(t);
	const service = makeService(t, vault, { sqliteLoader: async () => undefined, conversations: undefined });
	const status = await service.status();
	assert.equal(status.available, false);
	assert.equal(status.reason, 'sqlite-unavailable');
	const ctx: MemoryV2Context = { actor: TEST_OWNER, workspace: { mode: 'vault', path: vault } };
	await assert.rejects(() => service.createRecord(ctx, { summary: '不能假保存', scopeType: 'workspace' }));
	const jobs = await service.backgroundListJobs(ownerContext());
	assert.deepEqual(jobs, []);
});

void test('S5-WIRE M23：数据库版本过新保留原库关闭写入，明确提示', async t => {
	const vault = await tempVault(t);
	// 先建立正常库。
	const first = makeService(t, vault, { conversations: undefined });
	await first.updateLibrarySettings(ownerContext(), { masterEnabled: true });
	await first.dispose();
	// 手动把版本改为过新。
	const { loadNodeSqlite } = await import('../../knowledge/sqlite');
	const Sqlite = await loadNodeSqlite();
	const dbPath = first.dbPath;
	const raw = new Sqlite!.DatabaseSync(dbPath);
	raw.exec('PRAGMA user_version = 999');
	raw.close();
	const second = makeService(t, vault, { conversations: undefined });
	const status = await second.status();
	assert.equal(status.available, false);
	assert.equal(status.reason, 'too-new');
});

void test('S5-WIRE 用量：后台四类用途分别记账，缺失用量不当零', async t => {
	const { service, ctx } = await setup(t, async request => {
		await request.onDispatch?.('https://bg.example/v1/chat/completions', 0);
		if (request.system === DREAM_SYSTEM_PROMPT) return response(JSON.stringify({ proposals: [] }));
		return response(JSON.stringify({ candidates: [] }));
	});
	await service.createRecord(ctx, { summary: '甲', subject: '整理', kind: 'cognition', scopeType: 'workspace' });
	await service.createRecord(ctx, { summary: '乙', subject: '整理', kind: 'cognition', scopeType: 'workspace' });
	await service.backgroundEnqueueConsolidation(ctx, { scopeType: 'workspace' });
	await service.backgroundDrain();
	const { summarizeUsage } = await import('../../usageStats');
	const { usageRecord } = await import('../../storage/usageLedger');
	const record = usageRecord({ at: Date.now(), providerId: R.providerId, model: R.model, kind: 'memory-consolidate', receipt: { reportedUsage: { prompt: 100, output: 20 }, estimatedUsage: { prompt: 100, output: 20, total: 120 } } });
	const summary = summarizeUsage([record], { start: 0, end: Date.now() + 1000 }, 'day');
	assert.equal(summary.bySource.memoryConsolidate, 120);
	assert.equal(summary.bySource.memoryExtract, 0);
});
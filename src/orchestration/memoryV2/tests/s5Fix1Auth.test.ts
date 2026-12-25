import assert from 'node:assert/strict';
import { setTimeout } from 'node:timers';
import test from 'node:test';
import {
	makeService, ownerContext, tempVault, conversationStore, startEntry, messagesEntry, finishEntry, ordinaryMessages, TEST_OWNER,
} from './fixtures';
import type { MemoryV2Context, MemoryV2RecipientBinding } from '../types';
import type { Message, ModelRequest, ModelResponse } from '../../../types';
import { withBackgroundCommitObserver } from '../backgroundOps';
import { captureTaskGrant } from '../capture';

/** S5-FIX1 授权绑定与历史提炼红绿回归：接收方一致、完整事件绑定、精确选择、单次授权与三次变更。 */

const BG_A: MemoryV2RecipientBinding = { providerId: 'bg-a', model: 'model-a', protocol: 'openai-completions', baseUrl: 'https://a.example/v1', fingerprint: 'fp-a' };
const BG_B: MemoryV2RecipientBinding = { providerId: 'bg-b', model: 'model-b', protocol: 'openai-completions', baseUrl: 'https://b.example/v1', fingerprint: 'fp-b' };
const CHAT: MemoryV2RecipientBinding = { providerId: 'chat', model: 'chat-model', protocol: 'openai-completions', baseUrl: 'https://chat.example/v1', fingerprint: 'fp-chat' };
const SAME_SITE_OTHER_PATH: MemoryV2RecipientBinding = { ...BG_A, baseUrl: 'https://a.example/other' };

function response(content: string): ModelResponse {
	return { content, toolCalls: [], stopReason: 'end', raw: {} as never };
}

async function waitFor(check: () => boolean, timeoutMs = 4000): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (check()) return true;
		await new Promise(resolve => setTimeout(resolve, 10));
	}
	return check();
}

async function harness(t: Parameters<typeof makeService>[0], send?: (request: ModelRequest) => Promise<ModelResponse>) {
	const vault = await tempVault(t);
	const raw = conversationStore(vault);
	const calls: ModelRequest[] = [];
	const state = { extract: BG_A as MemoryV2RecipientBinding | undefined, consolidate: BG_A as MemoryV2RecipientBinding | undefined };
	const service = makeService(t, vault, {
		conversations: raw, authorizeSource: () => ({ allowed: true }),
		background: {
			resolveExtractReceiver: () => state.extract,
			resolveConsolidateReceiver: () => state.consolidate,
			idleDelayMs: 60_000,
			send: async request => {
				calls.push(request);
				await request.beforeSend?.(state.extract!.baseUrl + '/chat/completions');
				if (send) return await send(request);
				await request.onDispatch?.(state.extract!.baseUrl + '/chat/completions', 0);
				return response(JSON.stringify({ candidates: [] }));
			},
		},
	});
	await service.updateLibrarySettings(ownerContext(), { masterEnabled: true, extractEnabled: true, extractAuthorized: true });
	const ctx: MemoryV2Context = { actor: TEST_OWNER, entry: 'agent', workspace: { mode: 'vault', path: vault } };
	const store = withBackgroundCommitObserver(raw, {
		notifyCommitted: (id, entries) => service.backgroundNotifyCommitted(id, entries),
		notifyConversationDeleted: id => service.backgroundNotifyConversationDeleted(id),
	});
	return { vault, service, ctx, calls, raw, store, state };
}

type H = Awaited<ReturnType<typeof harness>>;

async function submit(h: H, options: {
	id?: string; taskId?: string; instruction?: string; extractRecipient?: MemoryV2RecipientBinding;
	status?: 'done' | 'file-changes-done'; messages?: Message[]; extra?: Record<string, unknown>;
} = {}) {
	const id = options.id ?? 'conv-auth';
	const taskId = options.taskId ?? 'task-auth';
	const instruction = options.instruction ?? '以后周报先列风险，再列进展。';
	const request = { conversationId: id, instruction, refs: [], workspace: { mode: 'vault' as const, path: h.vault }, ...(options.extra ?? {}) };
	const grant = await captureTaskGrant(h.service, {
		ownerContext: TEST_OWNER, request: request, capturedBy: 'submit', recipient: CHAT,
		workspace: { mode: 'vault', path: h.vault }, taskId,
		...(options.extractRecipient ? { extractRecipient: options.extractRecipient } : {}),
	});
	await h.store.append(id, [
		startEntry(id, taskId, instruction, { ...request, memoryV2Grant: grant }),
		messagesEntry(taskId, options.messages ?? ordinaryMessages(instruction)),
		finishEntry(taskId, options.status ?? 'done'),
	]);
	return { id, taskId, instruction, grant };
}

const BELIEF = {
	cid: 'C1', kind: 'belief', subject: '周报', topic: '周报', summary: '周报先列风险，再列进展。',
	when: '周报', refs: ['U1'], quote: '以后周报先列风险，再列进展。', steps: [], result: '', limit: '',
};

void test('S5-FIX1-A01 提交只保存主聊天接收方时，后台不得发往另一个提取模型', async t => {
	const h = await harness(t, async request => {
		await request.onDispatch?.(BG_A.baseUrl + '/chat/completions', 0);
		return response(JSON.stringify({ candidates: [BELIEF] }));
	});
	// 真实产品提交路径当前只传主聊天接收方；后台提取模型是另一个接收方。
	await submit(h, {});
	await h.service.backgroundFlush();
	await h.service.backgroundDrain();
	assert.equal(h.calls.length, 0, '提交授权与实际后台接收方脱节仍外发');
	assert.equal((await h.service.listRecords(h.ctx, {})).length, 0);
});

void test('S5-FIX1-A02 提交绑定正确提取接收方后正常学习；入队后切换接收方旧任务不得发给新接收方', async t => {
	const h = await harness(t, async request => {
		await request.onDispatch?.(request.providerId === 'bg-a' ? BG_A.baseUrl + '/chat/completions' : BG_B.baseUrl + '/chat/completions', 0);
		return response(JSON.stringify({ candidates: [BELIEF] }));
	});
	await submit(h, { id: 'c1', taskId: 't1', extractRecipient: BG_A });
	await h.service.backgroundFlush();
	// 入队后把提取接收方改成 B：两项待办都不得发给 B。
	await submit(h, { id: 'c2', taskId: 't2', instruction: '以后归档前先校验清单。', extractRecipient: BG_A });
	await h.service.backgroundFlush();
	h.state.extract = BG_B;
	await h.service.backgroundDrain();
	assert.equal(h.calls.length, 0, '接收方切换后旧任务被发给新接收方');
	const jobs = await h.service.backgroundListJobs(ownerContext());
	assert.equal(jobs.every(job => job.status !== 'success'), true);
	// 切回 A 后新提交的任务按新授权正常学习；旧任务不得追授给 B。
	h.state.extract = BG_A;
	await submit(h, { id: 'c3', taskId: 't3', instruction: '以后发布前先跑测试。', extractRecipient: BG_A });
	await h.service.backgroundFlush();
	await h.service.backgroundDrain();
	assert.equal(h.calls.every(request => request.providerId === 'bg-a'), true);
	assert.equal(h.calls.length, 1);
});

void test('S5-FIX1-A03 同站点不同服务路径与身份变化都视为接收方变化', async t => {
	const h = await harness(t, async request => {
		await request.onDispatch?.(BG_A.baseUrl + '/chat/completions', 0);
		return response(JSON.stringify({ candidates: [BELIEF] }));
	});
	await submit(h, { extractRecipient: BG_A });
	await h.service.backgroundFlush();
	h.state.extract = SAME_SITE_OTHER_PATH;
	await h.service.backgroundDrain();
	assert.equal(h.calls.length, 0, '同站点不同服务路径未被识别为接收方变化');
});

void test('S5-FIX1-A04 待办完整绑定库身份、工作区与目标版本；缺授权或身份变化不得获得新权限', async t => {
	const h = await harness(t, async request => {
		await request.onDispatch?.(BG_A.baseUrl + '/chat/completions', 0);
		return response(JSON.stringify({ candidates: [BELIEF] }));
	});
	const { grant } = await submit(h, { extractRecipient: BG_A });
	await h.service.backgroundFlush();
	const jobs = await h.service.backgroundListJobs(ownerContext());
	assert.equal(jobs.length, 1);
	const sqlite = await import('../../knowledge/sqlite');
	const Sqlite = await sqlite.loadNodeSqlite();
	const handle = new Sqlite!.DatabaseSync(h.service.dbPath, { readOnly: true });
	const row = handle.prepare('SELECT library_id, workspace_key, target_version, grant_id, receiver_json FROM background_jobs WHERE id = ?').get(jobs[0]!.id) as Record<string, unknown>;
	handle.close();
	assert.equal(typeof row.library_id === 'string' && row.library_id.length > 0, true, '待办未绑定库身份');
	assert.equal(typeof row.workspace_key === 'string' && row.workspace_key.length > 0, true, '待办未绑定真实工作区键');
	assert.equal(typeof row.target_version === 'string' && row.target_version.length > 0, true, '待办未绑定目标版本');
	assert.equal(row.grant_id, grant!.id);
	assert.ok(row.receiver_json);
	// 撤回授权后旧任务不得外发或写入。
	await h.service.revokeGrant(ownerContext(), { grantId: grant!.id, purposes: ['auto-extract'], reason: 'revoked' });
	await h.service.backgroundDrain();
	assert.equal(h.calls.length, 0);
	assert.equal((await h.service.listRecords(h.ctx, {})).length, 0);
});

void test('S5-FIX1-A05 历史提炼按任务精确选择：同一会话两个任务只选其一时只授权一项', async t => {
	const h = await harness(t, async request => {
		await request.onDispatch?.(BG_A.baseUrl + '/chat/completions', 0);
		return response(JSON.stringify({ candidates: [] }));
	});
	// 旧记录缺授权：只走历史提炼路径，按任务精确选择。
	for (const [taskId, instruction] of [['task-1', '以后周报先列风险，再列进展。'], ['task-2', '以后归档前先校验清单。']] as const) {
		await h.raw.append('conv-h', [
			startEntry('conv-h', taskId, instruction, { workspace: { mode: 'vault', path: h.vault } }),
			messagesEntry(taskId, ordinaryMessages(instruction)),
			finishEntry(taskId, 'done'),
		]);
	}
	const preview = await h.service.previewHistoryExtraction(h.ctx, { conversationIds: ['conv-h'], taskIds: ['task-2'], recipient: BG_A });
	assert.equal(preview.available.length, 1, '选择一个任务却授权覆盖两条任务');
	assert.equal(preview.available[0]!.taskId, 'task-2');
	const grant = await h.service.authorizeHistoryExtraction(h.ctx, { token: preview.token, confirm: true });
	const enqueued = await h.service.backgroundEnqueueHistory(h.ctx, grant);
	assert.equal(enqueued, 1);
	await h.service.backgroundDrain();
	assert.equal(h.calls.length, 1);
});

void test('S5-FIX1-A06 历史预览必须给出日期、工作区、真实可用数、排除原因与费用估算', async t => {
	const h = await harness(t);
	await submit(h, { id: 'conv-p', taskId: 'task-p', extractRecipient: BG_A });
	await h.service.backgroundFlush();
	await h.service.backgroundDrain();
	const preview = await h.service.previewHistoryExtraction(h.ctx, { conversationIds: ['conv-p'], recipient: BG_A }) as unknown as Record<string, unknown>;
	assert.equal(typeof preview.workspaceKey === 'string' && (preview.workspaceKey).length > 0, true, '预览缺少工作区选择');
	assert.ok(preview.dateRange ?? preview.dates, '预览缺少完整日期');
	assert.ok(preview.costEstimate ?? preview.estimatedCost, '预览缺少费用估算');
	assert.ok(preview.outputBudgetTokens ?? preview.maxOutputTokens, '预览缺少输出预算');
	assert.equal(Array.isArray(preview.skipped), true);
	assert.equal(typeof preview.estimatedInputBytes === 'number', true);
});

void test('S5-FIX1-A07 预览授权后修改原文：新内容不得被发送（派发前变更）', async t => {
	const h = await harness(t, async request => {
		await request.onDispatch?.(BG_A.baseUrl + '/chat/completions', 0);
		return response(JSON.stringify({ candidates: [BELIEF] }));
	});
	const id = 'conv-a07'; const taskId = 'task-a07';
	await h.raw.append(id, [
		startEntry(id, taskId, '以后周报先列风险，再列进展。', { workspace: { mode: 'vault', path: h.vault } }),
		messagesEntry(taskId, ordinaryMessages('以后周报先列风险，再列进展。')),
		finishEntry(taskId, 'done'),
	]);
	const preview = await h.service.previewHistoryExtraction(h.ctx, { conversationIds: [id], recipient: BG_A });
	const grant = await h.service.authorizeHistoryExtraction(h.ctx, { token: preview.token, confirm: true });
	// 授权后修改原文。
	await h.raw.append(id, [messagesEntry(taskId, ordinaryMessages('以后周报只列进展。'))]);
	const enqueued = await h.service.backgroundEnqueueHistory(h.ctx, grant);
	void enqueued;
	await h.service.backgroundDrain();
	assert.equal(h.calls.length, 0, '预览后修改原文仍把新内容发送');
	assert.equal((await h.service.listRecords(h.ctx, {})).length, 0);
});

void test('S5-FIX1-A08 派发中修改原文：旧判断不得落为有效记录并关联到新版来源', async t => {
	let release: (() => void) | undefined;
	const gate = new Promise<void>(resolve => { release = resolve; });
	const h = await harness(t, async request => {
		await request.onDispatch?.(BG_A.baseUrl + '/chat/completions', 0);
		await gate;
		return response(JSON.stringify({ candidates: [BELIEF] }));
	});
	const { id, taskId } = await submit(h, { extractRecipient: BG_A });
	await h.service.backgroundFlush();
	const draining = h.service.backgroundDrain();
	await waitFor(() => h.calls.length === 1);
	await h.raw.append(id, [messagesEntry(taskId, ordinaryMessages('以后周报只列进展。'))]);
	release!();
	await draining;
	assert.equal((await h.service.listRecords(h.ctx, {})).length, 0, '在途修改原文后旧判断落为有效记录');
});

void test('S5-FIX1-A09 单次授权只覆盖确认时的集合：不得组合扩大、版本替换或重复消费', async t => {
	const h = await harness(t, async request => {
		await request.onDispatch?.(BG_A.baseUrl + '/chat/completions', 0);
		return response(JSON.stringify({ candidates: [] }));
	});
	for (const [taskId, instruction] of [['task-s1', '以后周报先列风险，再列进展。'], ['task-s2', '以后归档前先校验清单。']] as const) {
		await h.raw.append('conv-s', [
			startEntry('conv-s', taskId, instruction, { workspace: { mode: 'vault', path: h.vault } }),
			messagesEntry(taskId, ordinaryMessages(instruction)),
			finishEntry(taskId, 'done'),
		]);
	}
	const preview = await h.service.previewHistoryExtraction(h.ctx, { conversationIds: ['conv-s'], taskIds: ['task-s1'], recipient: BG_A });
	const grant = await h.service.authorizeHistoryExtraction(h.ctx, { token: preview.token, confirm: true });
	assert.deepEqual(grant.batch!.taskIds, ['task-s1']);
	// 同一预览令牌不得二次消费。
	await assert.rejects(() => h.service.authorizeHistoryExtraction(h.ctx, { token: preview.token, confirm: true }));
	// 把另一任务塞进入队请求不得扩大授权。
	const widened = { ...grant, batch: { ...grant.batch!, taskIds: ['task-s1', 'task-s2'] } };
	await assert.rejects(() => h.service.backgroundEnqueueHistory(h.ctx, widened));
	const enqueued = await h.service.backgroundEnqueueHistory(h.ctx, grant);
	assert.equal(enqueued, 1);
	await h.service.backgroundDrain();
	assert.equal(h.calls.length, 1);
	// 同一授权再次入队不得重复消费。
	const again = await h.service.backgroundEnqueueHistory(h.ctx, grant);
	assert.equal(again, 0);
	await h.service.backgroundDrain();
	assert.equal(h.calls.length, 1);
});

void test('S5-FIX1-A10 关闭自动提取时：单独确认的缺授权旧记录可处理，明确拒绝的旧记录仍拒绝', async t => {
	const h = await harness(t, async request => {
		await request.onDispatch?.(BG_A.baseUrl + '/chat/completions', 0);
		return response(JSON.stringify({ candidates: [] }));
	});
	// 缺授权旧记录（无 V2 授权快照）。
	await h.raw.append('conv-old', [
		startEntry('conv-old', 'task-old', '以后归档前先校验清单。', { workspace: { mode: 'vault', path: h.vault } }),
		messagesEntry('task-old', ordinaryMessages('以后归档前先校验清单。')),
		finishEntry('task-old', 'done'),
	]);
	// 明确拒绝的旧记录。
	await h.raw.append('conv-denied', [
		startEntry('conv-denied', 'task-denied', '明确拒绝记忆的旧任务', { workspace: { mode: 'vault', path: h.vault }, memoryGrant: { allowed: false } } as never),
		messagesEntry('task-denied', ordinaryMessages('明确拒绝记忆的旧任务')),
		finishEntry('task-denied', 'done'),
	]);
	await h.service.updateLibrarySettings(ownerContext(), { extractEnabled: false, extractAuthorized: false });
	const preview = await h.service.previewHistoryExtraction(h.ctx, { conversationIds: ['conv-old', 'conv-denied'], recipient: BG_A });
	assert.equal(preview.available.length, 1, '明确拒绝的旧记录仍进入可用集合');
	assert.equal(preview.available[0]!.conversationId, 'conv-old');
	assert.equal(preview.skipped.some(item => item.conversationId === 'conv-denied' && item.reason === 'explicitly-denied'), true);
	const grant = await h.service.authorizeHistoryExtraction(h.ctx, { token: preview.token, confirm: true });
	const enqueued = await h.service.backgroundEnqueueHistory(h.ctx, grant);
	assert.equal(enqueued, 1);
	await h.service.backgroundDrain();
	assert.equal(h.calls.length, 1, '关闭自动提取时经过单独确认的缺授权旧记录仍停在等待授权');
	const jobs = await h.service.backgroundListJobs(ownerContext());
	assert.equal(jobs.some(job => job.status === 'success'), true);
});

void test('S5-FIX1-A11 整理任务必须绑定完整授权与接收方；撤权后不得外发', async t => {
	const h = await harness(t, async request => {
		await request.onDispatch?.(BG_A.baseUrl + '/chat/completions', 0);
		return response(JSON.stringify({ proposals: [] }));
	});
	await h.service.updateLibrarySettings(ownerContext(), { consolidateEnabled: true, consolidateAuthorized: true });
	await h.service.createRecord(h.ctx, { summary: '甲', subject: '整理', kind: 'cognition', scopeType: 'workspace' });
	await h.service.createRecord(h.ctx, { summary: '乙', subject: '整理', kind: 'cognition', scopeType: 'workspace' });
	await h.service.backgroundEnqueueConsolidation(h.ctx, { scopeType: 'workspace' });
	const jobs = await h.service.backgroundListJobs(ownerContext());
	const dream = jobs.find(job => job.kind === 'dream');
	assert.ok(dream);
	const sqlite = await import('../../knowledge/sqlite');
	const Sqlite = await sqlite.loadNodeSqlite();
	const handle = new Sqlite!.DatabaseSync(h.service.dbPath, { readOnly: true });
	const row = handle.prepare('SELECT grant_id, receiver_json, library_id, workspace_key FROM background_jobs WHERE id = ?').get(dream.id) as Record<string, unknown>;
	handle.close();
	assert.equal(typeof row.grant_id === 'string' && (row.grant_id).length > 0, true, '整理任务缺少完整授权绑定');
	assert.ok(row.receiver_json);
	assert.equal(typeof row.library_id === 'string' && (row.library_id).length > 0, true);
	// 撤回整理授权并关闭整理开关后不得外发。
	await h.service.revokeAll(ownerContext(), 'revoked');
	await h.service.updateLibrarySettings(ownerContext(), { consolidateEnabled: false, consolidateAuthorized: false });
	await h.service.backgroundDrain();
	assert.equal(h.calls.filter(request => request.usageKind === 'memory-consolidate').length, 0);
});

void test('S5-FIX1-A12 关闭总开关后主题与整理结果不得写成有效', async t => {
	let release: (() => void) | undefined;
	const gate = new Promise<void>(resolve => { release = resolve; });
	const h = await harness(t, async request => {
		await request.onDispatch?.(BG_A.baseUrl + '/chat/completions', 0);
		await gate;
		return response(JSON.stringify({
			summary: [{ text: '周报先列风险。', ids: ['M1'] }], timeline: [], links: [], gaps: [],
		}));
	});
	await h.service.updateLibrarySettings(ownerContext(), { consolidateEnabled: true, consolidateAuthorized: true });
	await h.service.createRecord(h.ctx, { summary: '周报先列风险。', subject: '周报', topic: '周报', kind: 'cognition', scopeType: 'workspace', eventDate: '2026-06-03' });
	await h.service.backgroundEnqueueConsolidation(h.ctx, { scopeType: 'workspace', topic: '周报' });
	const draining = h.service.backgroundDrain();
	await waitFor(() => h.calls.some(request => request.usageKind === 'memory-wiki'));
	await h.service.updateLibrarySettings(ownerContext(), { masterEnabled: false });
	release!();
	await draining;
	const sqlite = await import('../../knowledge/sqlite');
	const Sqlite = await sqlite.loadNodeSqlite();
	const handle = new Sqlite!.DatabaseSync(h.service.dbPath, { readOnly: true });
	const valid = handle.prepare("SELECT COUNT(*) AS c FROM derived_items WHERE kind = 'wiki' AND status = 'valid'").get() as { c: number };
	handle.close();
	assert.equal(Number(valid.c), 0, '关闭总开关后主题结果仍写成有效');
});
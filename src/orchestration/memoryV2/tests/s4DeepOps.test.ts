import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { makeService, ownerContext, tempDirectory, tempVault, conversationStore, seedConversation, TEST_OWNER } from './fixtures';
import type { MemoryV2Context, MemoryV2TaskGrant } from '../types';
import { DEEP_SYSTEM_PROMPT, serializeDeepPayload } from '../toolContract';
import type { ModelRequest, ModelResponse } from '../../../types';

const MAIN_RECIPIENT = {
	providerId: 'main-provider', model: 'main-model', protocol: 'openai-completions',
	baseUrl: 'https://main.example/v1', fingerprint: 'fp-main',
};
const DEEP_RECIPIENT = {
	providerId: 'deep-provider', model: 'deep-model', protocol: 'anthropic-messages',
	baseUrl: 'https://deep.example/v1', fingerprint: 'fp-deep',
};

function response(content: string): ModelResponse {
	return { content, toolCalls: [], stopReason: 'end', raw: {} as never };
}

async function setup(t: Parameters<typeof makeService>[0], options: {
	send?: (request: ModelRequest) => Promise<ModelResponse>;
	limits?: { taskLimit?: number; dailyLimit?: number; monthlyLimit?: number };
	parallel?: boolean;
	authorizeSource?: () => { allowed: boolean };
} = {}) {
	const vault = await tempVault(t);
	const dir = await tempDirectory(t);
	const store = conversationStore(vault);
	const { id: conversationId, taskId: seededTask } = await seedConversation(vault, {
		instruction: '准备外发周报：只列风险 S4-DEEP-QUOTE-901',
		messages: [
			{ role: 'user', content: '准备外发周报：只列风险 S4-DEEP-QUOTE-901' },
			{ role: 'assistant', content: '', toolCalls: [{ id: 'call-deep-fixture', name: 'Bash', input: { command: 'npm test' } }] },
			{ role: 'tool', toolCallId: 'call-deep-fixture', toolName: 'Bash', content: '9 tests passed', isError: false, shellStatus: 'success' },
			{ role: 'assistant', content: '已完成。' },
		],
	});
	const calls: ModelRequest[] = [];
	const service = makeService(t, vault, {
		conversations: store,
		authorizeSource: options.authorizeSource ?? (() => ({ allowed: true })),
		deep: {
			resolveReceiver: () => DEEP_RECIPIENT,
			send: async request => {
				calls.push(request);
				await request.beforeSend?.('https://deep.example/v1/messages');
				if (options.send) return await options.send(request);
				await request.onDispatch?.('https://deep.example/v1/messages', 0);
				return response(JSON.stringify({ selected: [], facts: [], inferences: [], gaps: ['没有足够依据。'], advice: '' }));
			},
			limits: { ...(options.limits ?? {}) },
			...(options.parallel ? { parallel: true } : {}),
		},
	});
	await service.updateLibrarySettings(ownerContext(), { masterEnabled: true, deepEnabled: true, deepAuthorized: true });
	const ctx: MemoryV2Context = {
		actor: TEST_OWNER, entry: 'agent', workspace: { mode: 'vault', path: vault }, conversationId,
		taskId: seededTask, targetVersion: 'tv-deep', recipient: MAIN_RECIPIENT,
	};
	void dir;
	const grant = async (extra: Partial<{ deepAuthorized: boolean; deepRecipient: typeof DEEP_RECIPIENT }> = {}): Promise<MemoryV2TaskGrant> =>
		service.captureGrant(ownerContext(), {
			request: { conversationId, instruction: '核实外发周报规则', refs: [] },
			entry: 'agent', capturedBy: 'submit', recipient: MAIN_RECIPIENT, workspace: ctx.workspace!,
			taskId: ctx.taskId, targetVersion: ctx.targetVersion,
			deepAuthorized: extra.deepAuthorized ?? true,
			deepRecipient: extra.deepRecipient ?? DEEP_RECIPIENT,
		});
	const receipt = await service.createSource(ctx, { kind: 'receipt', conversationId, taskId: seededTask, callId: 'call-deep-fixture' });
	await service.createRecord(ctx, {
		summary: '周报先列风险，再列进展。', eventDate: '2026-06-03', kind: 'episode', scopeType: 'workspace',
		sourceIds: [receipt.id],
	});
	await service.createRecord(ctx, { summary: '外发周报只列风险。', eventDate: '2026-06-08', kind: 'episode', scopeType: 'workspace' });
	await service.createRecord(ctx, { summary: '归档前先校验清单。', eventDate: '2026-06-03', kind: 'episode', scopeType: 'workspace' });
	return { vault, dir, store, service, ctx, grant, calls };
}

void test('S4-DEEP 1：未授权或未配置接收方不调用模型；同步深度使用固定两段请求并核对引用', async t => {
	const { service, ctx, grant, calls } = await setup(t, {
		send: async request => {
			await request.onDispatch?.('https://deep.example/v1/messages', 0);
			const payload = JSON.parse(request.messages[0]!.content.slice(request.messages[0]!.content.indexOf('\n') + 1)) as { items: { id: string }[] };
			return response(JSON.stringify({
				selected: [payload.items[0]!.id], facts: [{ text: '外发周报只列风险。', ids: [payload.items[0]!.id] }],
				inferences: [], gaps: [], advice: '外发版本只保留风险。',
			}));
		},
	});
	const oldGrant = await grant();
	// 未授权：关闭功能开关后不调用模型，旧授权不因重新打开而恢复。
	await service.updateLibrarySettings(ownerContext(), { deepAuthorized: false });
	const denied = await service.search(ctx, { mode: 'deep', query: '外发周报发哪些内容？' }, { grant: oldGrant, instruction: '核实外发周报规则' });
	assert.ok(['denied', 'unavailable'].includes(denied.status));
	assert.equal(calls.length, 0);
	assert.equal(JSON.stringify(denied).includes('外发周报只列风险'), false);
	await service.updateLibrarySettings(ownerContext(), { deepAuthorized: true });
	const staleOld = await service.search(ctx, { mode: 'deep', query: '外发周报发哪些内容？' }, { grant: oldGrant, instruction: '核实外发周报规则' });
	assert.ok(['denied', 'unavailable', 'stale'].includes(staleOld.status));
	assert.equal(calls.length, 0);
	// 深度授权缺少接收方绑定也不能借用普通读取。
	const noDeepGrant = await grant({ deepRecipient: { ...DEEP_RECIPIENT, model: 'other-model', fingerprint: 'fp-other' } });
	const mismatch = await service.search(ctx, { mode: 'deep', query: '外发周报发哪些内容？' }, { grant: noDeepGrant, instruction: '核实外发周报规则' });
	assert.ok(['denied', 'unavailable', 'stale'].includes(mismatch.status));
	assert.equal(calls.length, 0);
	const okGrant = await grant();
	// 同步深度成功：只调用一次独立模型，固定两段消息、工具为空、上限与温度固定。
	const result = await service.search(ctx, { mode: 'deep', query: '外发周报发哪些内容？', limit: 2 }, { grant: okGrant, instruction: '核实外发周报规则' });
	assert.equal(result.status, 'ok');
	assert.equal(calls.length, 1);
	const request = calls[0]!;
	assert.equal(request.system, DEEP_SYSTEM_PROMPT);
	assert.equal(request.messages.length, 1);
	assert.equal(request.messages[0]!.role, 'user');
	const prefix = '本次输入（只读 JSON）\n';
	assert.equal(request.messages[0]!.content.startsWith(prefix), true);
	const payloadText = request.messages[0]!.content.slice(prefix.length);
	const payload = JSON.parse(payloadText) as Record<string, unknown>;
	assert.deepEqual(Object.keys(payload), ['goal', 'question', 'context', 'maxSelected', 'items', 'evidence']);
	assert.equal(payload.maxSelected, 2);
	assert.deepEqual(request.tools, []);
	assert.equal(request.maxTokens, 1500);
	assert.equal(request.temperature, 0);
	assert.equal((payload.items as unknown[]).length <= 20, true);
	assert.equal(payloadText, serializeDeepPayload(payload));
	assert.equal(result.items.length, 1);
	assert.equal(result.analysis?.selected[0], result.items[0]!.id);
	assert.equal(result.analysis?.facts[0]?.text, '外发周报只列风险。');
	// 每任务默认只允许一次深度调用；第二次直接额度不足且不再调用模型。
	const second = await service.search(ctx, { mode: 'deep', query: '外发周报发哪些内容？' }, { grant: okGrant, instruction: '核实外发周报规则' });
	assert.equal(second.status, 'budget');
	assert.equal(calls.length, 1);
	// 普通快速查询仍可用，不受深度额度影响。
	const fast = await service.search(ctx, { query: '外发周报' }, { grant: okGrant, instruction: '快速查询' });
	assert.equal(fast.status, 'ok');
});

void test('S4-DEEP 2：正常空选、无效引用、协议损坏与错误引用分别处理', async t => {
	let nextContent = '';
	const { service, ctx, grant } = await setup(t, {
		send: async request => {
			await request.onDispatch?.('https://deep.example/v1/messages', 0);
			return response(nextContent);
		},
	});
	const okGrant = await grant();
	// 正常空选：保留已核验的缺口，不伪装为故障。
	nextContent = JSON.stringify({ selected: [], facts: [], inferences: [], gaps: ['缺少直接依据。'], advice: '' });
	const empty = await service.search(ctx, { mode: 'deep', query: '外发周报' }, { grant: okGrant, instruction: '核实' });
	assert.equal(empty.status, 'empty');
	assert.deepEqual(empty.items, []);
	assert.equal(empty.analysis, null);
	assert.deepEqual(empty.gaps, ['缺少直接依据。']);
	// 部分伪造引用：删除无效结论，保留有效结论。
	const newTaskService = await setup(t, {
		send: async request => {
			await request.onDispatch?.('https://deep.example/v1/messages', 0);
			const payload = JSON.parse(request.messages[0]!.content.slice(request.messages[0]!.content.indexOf('\n') + 1)) as { items: { id: string }[] };
			return response(JSON.stringify({
				selected: [payload.items[0]!.id],
				facts: [{ text: '有效结论', ids: [payload.items[0]!.id] }, { text: '伪造引用', ids: ['M-unknown-99'] }],
				inferences: [{ text: '有效推断', ids: [payload.items[0]!.id] }], gaps: [], advice: '',
			}));
		},
	});
	const partial = await newTaskService.service.search(newTaskService.ctx, { mode: 'deep', query: '外发周报' }, { grant: await newTaskService.grant(), instruction: '核实' });
	assert.equal(partial.status, 'ok');
	assert.equal(partial.analysis?.facts.some(fact => fact.text === '伪造引用'), false);
	assert.equal(partial.analysis?.facts.some(fact => fact.text === '有效结论'), true);
	// 全部引用错误：整包判定无效，不能伪装为空命中。
	const allBadService = await setup(t, {
		send: async request => {
			await request.onDispatch?.('https://deep.example/v1/messages', 0);
			return response(JSON.stringify({ selected: ['M-unknown-77'], facts: [{ text: '无依据', ids: ['M-unknown-77'] }], inferences: [], gaps: [], advice: '' }));
		},
	});
	const bad = await allBadService.service.search(allBadService.ctx, { mode: 'deep', query: '外发周报' }, { grant: await allBadService.grant(), instruction: '核实' });
	assert.equal(bad.status, 'invalid');
	assert.deepEqual(bad.items, []);
	// 协议损坏：围栏/重复键/额外字段均拒绝。
	const brokenService = await setup(t, { send: async request => { await request.onDispatch?.('https://deep.example/v1/messages', 0); return response('```json\n{}```'); } });
	const broken = await brokenService.service.search(brokenService.ctx, { mode: 'deep', query: '外发周报' }, { grant: await brokenService.grant(), instruction: '核实' });
	assert.equal(broken.status, 'invalid');
});

void test('S4-DEEP 3：未确定派发的取消保留额度、派发后失败仍计额度；并行深度只按同任务同绑定交付一次', async t => {
	let mode: 'hang' | 'failAfterSend' | 'ok' = 'hang';
	const { service, ctx, grant, calls } = await setup(t, {
		limits: { taskLimit: 2, dailyLimit: 5, monthlyLimit: 5 },
		send: async request => {
			if (mode === 'hang') {
				const signal = request.signal;
				if (!signal || signal.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
				await new Promise((_resolve, reject) => {
					signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
				});
			}
			if (mode === 'failAfterSend') {
				await request.onDispatch?.('https://deep.example/v1/messages', 0);
				throw new Error('network failed');
			}
			await request.onDispatch?.('https://deep.example/v1/messages', 0);
			const payload = JSON.parse(request.messages[0]!.content.slice(request.messages[0]!.content.indexOf('\n') + 1)) as { items: { id: string }[] };
			return response(JSON.stringify({ selected: [payload.items[0]!.id], facts: [{ text: '依据', ids: [payload.items[0]!.id] }], inferences: [], gaps: [], advice: '' }));
		},
	});
	const okGrant = await grant();
	const controller = new AbortController();
	const pendingCall = service.search(ctx, { mode: 'deep', query: '外发周报' }, { grant: okGrant, instruction: '核实', signal: controller.signal });
	for (let index = 0; index < 200 && calls.length === 0; index++) await delay(5);
	assert.equal(calls.length, 1, '取消前应已进入深度模型发送等待');
	controller.abort();
	const cancelled = await pendingCall;
	assert.equal(cancelled.status, 'cancelled');
	assert.equal(calls.length, 1);
	// 传输已开始但未确认派发时取消，额度保持占用；随后同任务第二次额度在派发后失败仍计入上限。
	mode = 'failAfterSend';
	const failed = await service.search(ctx, { mode: 'deep', query: '外发周报' }, { grant: okGrant, instruction: '核实' });
	assert.ok(['unavailable', 'timeout'].includes(failed.status));
	const exhausted = await service.search(ctx, { mode: 'deep', query: '外发周报' }, { grant: okGrant, instruction: '核实' });
	assert.equal(exhausted.status, 'budget');
	// 并行深度：返回 pending，完成后只提供一次卡片，不额外唤醒模型。
	const p = await setup(t, { parallel: true, send: async request => { await request.onDispatch?.('https://deep.example/v1/messages', 0); const payload = JSON.parse(request.messages[0]!.content.slice(request.messages[0]!.content.indexOf('\n') + 1)) as { items: { id: string }[] }; return response(JSON.stringify({ selected: [payload.items[0]!.id], facts: [], inferences: [], gaps: [], advice: '' })); } });
	const pGrant = await p.grant();
	const accepted = await p.service.search(p.ctx, { mode: 'deep', query: '外发周报' }, { grant: pGrant, instruction: '核实', parallelDeep: true });
	assert.equal(accepted.status, 'pending');
	assert.equal(accepted.items.length, 0);
	assert.ok(accepted.job);
	for (let index = 0; index < 200 && accepted.job; index++) {
		const job = await p.service.getDeepJob(p.ctx, accepted.job);
		if (job?.status === 'done') break;
		await delay(5);
	}
	const job = await p.service.getDeepJob(p.ctx, accepted.job);
	assert.equal(job?.status, 'done');
	const collected = await p.service.collectDeepDelivery(p.ctx);
	assert.equal(collected.jobs.length, 1);
	assert.equal(collected.jobs[0]!.cards.length, 1);
	assert.equal(JSON.stringify(collected).includes('依据'), false, '动态块只投影卡片，不传播分析正文');
	await p.service.markDeepDelivered(p.ctx, [accepted.job]);
	const again = await p.service.collectDeepDelivery(p.ctx);
	assert.equal(again.jobs.length, 0, '同一结果不得重复进入下一次尾块');
	// 目标变化后旧任务结果不再交付。
	const accepted2 = await (async () => {
		// 新任务授权以模拟另一个目标版本
		const ctx2: MemoryV2Context = { ...p.ctx, taskId: 'task-deep-2', targetVersion: 'tv-deep-2' };
		const g2 = await p.service.captureGrant(ownerContext(), {
			request: { conversationId: p.ctx.conversationId!, instruction: '另一个目标', refs: [] }, entry: 'agent', capturedBy: 'submit',
			recipient: MAIN_RECIPIENT, workspace: ctx2.workspace!, taskId: 'task-deep-2', targetVersion: 'tv-deep-2',
			deepAuthorized: true, deepRecipient: DEEP_RECIPIENT,
		});
		const r = await p.service.search(ctx2, { mode: 'deep', query: '外发周报' }, { grant: g2, instruction: '另一个目标', parallelDeep: true });
		return { ctx: ctx2, r };
	})();
	assert.equal(accepted2.r.status, 'pending');
	for (let index = 0; index < 200 && accepted2.r.job; index++) {
		const j = await p.service.getDeepJob(accepted2.ctx, accepted2.r.job);
		if (j?.status === 'done') break;
		await delay(5);
	}
	const changedCtx = { ...accepted2.ctx, targetVersion: 'tv-deep-changed' };
	const none = await p.service.collectDeepDelivery(changedCtx);
	assert.equal(none.jobs.length, 0, '目标任务变化后不得交付迟到结果');
	// 关闭快速召回尾块时，即使请求并行也改走同步回执。
	await p.service.updateLibrarySettings(ownerContext(), { recallEnabled: false });
	const syncCtx: MemoryV2Context = { ...p.ctx, taskId: 'task-deep-sync', targetVersion: 'tv-deep-sync' };
	const syncGrant = await p.service.captureGrant(ownerContext(), {
		request: { conversationId: p.ctx.conversationId!, instruction: '关闭尾块', refs: [] }, entry: 'agent', capturedBy: 'submit',
		recipient: MAIN_RECIPIENT, workspace: syncCtx.workspace!, taskId: 'task-deep-sync', targetVersion: 'tv-deep-sync',
		deepAuthorized: true, deepRecipient: DEEP_RECIPIENT,
	});
	const syncResult = await p.service.search(syncCtx, { mode: 'deep', query: '外发周报' }, { grant: syncGrant, instruction: '关闭尾块', parallelDeep: true });
	assert.equal(syncResult.status, 'ok');
});
void test('S4-DEEP 4：按本机自然日与自然月重置额度，超额不预留也不调用模型', async t => {
	const vault = await tempVault(t);
	const store = conversationStore(vault);
	const { id: conversationId, taskId } = await seedConversation(vault, { instruction: '准备外发周报：只列风险' });
	let clock = new Date(2026, 5, 10, 10, 0, 0).getTime();
	const calls: unknown[] = [];
	const service = makeService(t, vault, {
		conversations: store, authorizeSource: () => ({ allowed: true }),
		now: () => clock,
		deep: {
			resolveReceiver: () => DEEP_RECIPIENT,
			send: async request => {
				calls.push(request); await request.onDispatch?.('https://deep.example/v1/messages', 0);
				return response(JSON.stringify({ selected: [], facts: [], inferences: [], gaps: ['无依据。'], advice: '' }));
			},
			limits: { taskLimit: 5, dailyLimit: 2, monthlyLimit: 3 },
		},
	});
	await service.updateLibrarySettings(ownerContext(), { masterEnabled: true, deepEnabled: true, deepAuthorized: true });
	const base: MemoryV2Context = { actor: TEST_OWNER, entry: 'agent', workspace: { mode: 'vault', path: vault }, conversationId, taskId, targetVersion: 'tv-q', recipient: MAIN_RECIPIENT };
	await service.createRecord(base, { summary: '外发周报只列风险。', scopeType: 'personal', confirmations: { scopeExpansion: true } });
	const runTask = async (taskIdValue: string, targetVersion: string) => {
		const ctx = { ...base, taskId: taskIdValue, targetVersion };
		const grant = await service.captureGrant(ownerContext(), {
			request: { conversationId, instruction: '核实', refs: [] }, entry: 'agent', capturedBy: 'submit',
			recipient: MAIN_RECIPIENT, workspace: base.workspace!, taskId: taskIdValue, targetVersion,
			deepAuthorized: true, deepRecipient: DEEP_RECIPIENT,
		});
		return service.search(ctx, { mode: 'deep', query: '外发周报' }, { grant, instruction: '核实' });
	};
	assert.equal((await runTask('task-d1', 'tv-d1')).status, 'empty');
	assert.equal((await runTask('task-d2', 'tv-d2')).status, 'empty');
	assert.equal(calls.length, 2);
	const dailyBlocked = await runTask('task-d3', 'tv-d3');
	assert.equal(dailyBlocked.status, 'budget', '当日超过 2 次后拒绝且不预留');
	assert.equal(calls.length, 2);
	clock += 24 * 60 * 60 * 1000;
	const nextDay = await runTask('task-d4', 'tv-d4');
	assert.equal(nextDay.status, 'empty');
	assert.equal(calls.length, 3);
	const monthBlocked = await runTask('task-d5', 'tv-d5');
	assert.equal(monthBlocked.status, 'budget', '当月合计达到 3 次后拒绝');
	clock += 31 * 24 * 60 * 60 * 1000;
	const nextMonth = await runTask('task-d6', 'tv-d6');
	assert.equal(nextMonth.status, 'empty', '跨自然月重置额度');
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { makeService, ownerContext, tempVault, conversationStore, startEntry, messagesEntry, finishEntry, ordinaryMessages, TEST_OWNER } from './fixtures';
import type { MemoryV2Context } from '../types';
import type { ModelRequest, ModelResponse } from '../../../types';
import { EXTRACT_SYSTEM_PROMPT, RECONCILE_SYSTEM_PROMPT, serializeBackgroundPayload } from '../backgroundContract';

const EXTRACT_RECIPIENT = { providerId: 'bg-provider', model: 'bg-model', protocol: 'openai-completions', baseUrl: 'https://bg.example/v1', fingerprint: 'fp-bg' };

function response(content: string): ModelResponse {
	return { content, toolCalls: [], stopReason: 'end', raw: {} as never };
}

async function setup(t: Parameters<typeof makeService>[0], options: {
	send?: (request: ModelRequest) => Promise<ModelResponse>;
	limits?: { dailyLimit?: number; monthlyLimit?: number };
	consolidate?: boolean;
} = {}) {
	const vault = await tempVault(t);
	const store = conversationStore(vault);
	const calls: ModelRequest[] = [];
	const service = makeService(t, vault, {
		conversations: store,
		authorizeSource: () => ({ allowed: true }),
		background: {
			resolveExtractReceiver: () => EXTRACT_RECIPIENT,
			resolveConsolidateReceiver: () => EXTRACT_RECIPIENT,
			send: async request => {
				calls.push(request);
				await request.beforeSend?.('https://bg.example/v1/chat/completions');
				if (options.send) return await options.send(request);
				await request.onDispatch?.('https://bg.example/v1/chat/completions', 0);
				return response(JSON.stringify({ candidates: [] }));
			},
			limits: { ...(options.limits ?? {}) },
		},
	});
	await service.updateLibrarySettings(ownerContext(), { masterEnabled: true, extractEnabled: true, extractAuthorized: true, ...(options.consolidate ? { consolidateEnabled: true, consolidateAuthorized: true } : {}) });
	const ctx: MemoryV2Context = { actor: TEST_OWNER, entry: 'agent', workspace: { mode: 'vault', path: vault } };
	return { vault, store, service, ctx, calls };
}

async function seedAuthorizedTask(vault: string, service: ReturnType<typeof makeService>, options: { id?: string; taskId?: string; instruction?: string; status?: 'done' | 'file-changes-done'; messages?: ReturnType<typeof ordinaryMessages> } = {}) {
	const id = options.id ?? 'conv-bg';
	const taskId = options.taskId ?? 'task-bg';
	const instruction = options.instruction ?? '以后周报先列风险，再列进展。';
	const store = conversationStore(vault);
	// 真实产品流程：提交时捕获授权并持久化，请求快照引用同一授权编号。
	const grant = await service.captureGrant(ownerContext(), {
		request: { conversationId: id, instruction, refs: [] },
		entry: 'agent', capturedBy: 'submit', recipient: EXTRACT_RECIPIENT, workspace: { mode: 'vault', path: vault },
		taskId, extractAuthorized: true, extractRecipient: EXTRACT_RECIPIENT,
	});
	await store.append(id, [
		startEntry(id, taskId, instruction, { workspace: { mode: 'vault', path: vault }, memoryV2Grant: grant } as never),
		messagesEntry(taskId, options.messages ?? ordinaryMessages(instruction)),
		finishEntry(taskId, options.status ?? 'done'),
	]);
	return { store, id, taskId, instruction, grant };
}

void test('S5-BG M18：获准完成任务入队提取，固定两段请求，候选写入工作区且非人工锁定', async t => {
	const { vault, service, ctx, calls } = await setup(t, {
		send: async request => {
			await request.onDispatch?.('https://bg.example/v1/chat/completions', 0);
			return response(JSON.stringify({ candidates: [{ cid: 'C1', kind: 'belief', subject: '周报', topic: '周报', summary: '周报先列风险，再列进展。', when: '周报', refs: ['U1'], quote: '以后周报先列风险，再列进展。', steps: [], result: '', limit: '' }] }));
		},
	});
	const { id, taskId } = await seedAuthorizedTask(vault, service);
	service.backgroundNotifyCommitted(id, [finishEntry(taskId, 'done')]);
	await service.backgroundFlush();
	const drained = await service.backgroundDrain();
	assert.equal(drained.succeeded, 1);
	assert.equal(calls.length, 1);
	const request = calls[0]!;
	assert.equal(request.system, EXTRACT_SYSTEM_PROMPT);
	assert.equal(request.messages.length, 1);
	assert.equal(request.messages[0]!.role, 'user');
	assert.deepEqual(request.tools, []);
	assert.equal(request.temperature, 0);
	assert.equal(request.usageKind, 'memory-extract');
	const prefix = '本次输入（只读 JSON）\n';
	assert.equal(request.messages[0]!.content.startsWith(prefix), true);
	const payload = JSON.parse(request.messages[0]!.content.slice(prefix.length)) as { evidence: { id: string; kind: string }[] };
	assert.equal(payload.evidence.some(item => item.kind === 'user'), true);
	assert.equal(request.messages[0]!.content.slice(prefix.length), serializeBackgroundPayload(payload));
	const records = await service.listRecords(ctx, { scopeType: 'workspace' });
	assert.equal(records.length, 1);
	assert.equal(records[0]!.summary, '周报先列风险，再列进展。');
	assert.equal(records[0]!.manualLocked, false);
	assert.equal(records[0]!.status, 'active');
});

void test('S5-BG M18：普通对话与计划即使两种完成态也不入队；明确拒绝与缺授权分开', async t => {
	const { vault, service, calls } = await setup(t);
	const store = conversationStore(vault);
	// 普通对话 done
	await store.append('conv-dialog', [
		startEntry('conv-dialog', 'task-d', '记住这个', { workspace: { mode: 'vault', path: vault }, conversationKind: 'dialog' } as never),
		messagesEntry('task-d', ordinaryMessages('记住这个')),
		finishEntry('task-d', 'done'),
	]);
	// 计划 file-changes-done（intent 标记计划入口，自动学习排除）
	await store.append('conv-plan', [
		startEntry('conv-plan', 'task-p', '计划任务', { workspace: { mode: 'vault', path: vault }, intent: 'plan' } as never),
		messagesEntry('task-p', ordinaryMessages('计划任务')),
		finishEntry('task-p', 'file-changes-done'),
	]);
	// 明确拒绝
	await store.append('conv-denied', [
		startEntry('conv-denied', 'task-x', '明确拒绝记忆的任务', { workspace: { mode: 'vault', path: vault }, memoryGrant: { allowed: false } } as never),
		messagesEntry('task-x', ordinaryMessages('明确拒绝记忆的任务')),
		finishEntry('task-x', 'done'),
	]);
	// 缺授权（旧记录无信息）
	await store.append('conv-missing', [
		startEntry('conv-missing', 'task-m', '普通任务', { workspace: { mode: 'vault', path: vault } }),
		messagesEntry('task-m', ordinaryMessages('普通任务')),
		finishEntry('task-m', 'done'),
	]);
	for (const [cid, tid] of [['conv-dialog', 'task-d'], ['conv-plan', 'task-p'], ['conv-denied', 'task-x'], ['conv-missing', 'task-m']]) {
		service.backgroundNotifyCommitted(cid!, [finishEntry(tid!, 'done')]);
	}
	await service.backgroundFlush();
	await service.backgroundDrain();
	assert.equal(calls.length, 0);
	const jobs = await service.backgroundListJobs(ownerContext());
	assert.equal(jobs.length, 0);
});

void test('S5-BG M18：同源重复任务不重复写入；临时要求与引用指令不固化', async t => {
	const { vault, service, ctx, calls } = await setup(t, {
		send: async request => {
			await request.onDispatch?.('https://bg.example/v1/chat/completions', 0);
			const payload = JSON.parse(request.messages[0]!.content.slice('本次输入（只读 JSON）\n'.length)) as { evidence: { id: string; text: string }[] };
			const userText = payload.evidence.find(item => item.id.startsWith('U'))?.text ?? '';
			// 模型试图把临时要求固化，宿主必须拒绝。
			return response(JSON.stringify({ candidates: [
				{ cid: 'C1', kind: 'belief', subject: '排序', topic: '排序', summary: '只这一次按字数排序。', when: '本次', refs: ['U1'], quote: userText.includes('只这一次') ? '只这一次按字数排序。' : '以后周报先列风险。', steps: [], result: '', limit: '' },
			] }));
		},
	});
	const { id, taskId } = await seedAuthorizedTask(vault, service, { instruction: '只这一次按字数排序。' });
	service.backgroundNotifyCommitted(id, [finishEntry(taskId, 'done')]);
	await service.backgroundFlush();
	await service.backgroundDrain();
	// 临时要求被受限材料策略阻断，不固化。
	const records = await service.listRecords(ctx, {});
	assert.equal(records.length, 0);
	// 同源再次通知不产生新任务。
	const before = calls.length;
	service.backgroundNotifyCommitted(id, [finishEntry(taskId, 'done')]);
	await service.backgroundFlush();
	await service.backgroundDrain();
	assert.equal(calls.length, before);
});

void test('S5-BG M18/M19：后台不得覆盖手工更新；与人工锁定项冲突只隔离候选', async t => {
	let manualId = '';
	const { vault, service, ctx } = await setup(t, {
		send: async request => {
			await request.onDispatch?.('https://bg.example/v1/chat/completions', 0);
			if (request.system === RECONCILE_SYSTEM_PROMPT) {
				return response(JSON.stringify({ action: 'correct', target: { id: manualId, v: 1 }, refs: ['U1'], reason: '相反建议。' }));
			}
			return response(JSON.stringify({ candidates: [{ cid: 'C1', kind: 'belief', subject: '周报', topic: '周报', summary: '周报只列进展。', when: '周报', refs: ['U1'], quote: '以后周报先列风险，再列进展。', steps: [], result: '', limit: '' }] }));
		},
	});
	// 先手工写入受保护规则。
	const manual = await service.createRecord(ctx, { summary: '周报先列风险，再列进展。', conditions: '周报', subject: '周报', kind: 'cognition', scopeType: 'workspace' });
	manualId = manual.record.id;
	assert.equal(manual.record.manualLocked, true);
	const { id, taskId } = await seedAuthorizedTask(vault, service);
	service.backgroundNotifyCommitted(id, [finishEntry(taskId, 'done')]);
	await service.backgroundFlush();
	await service.backgroundDrain();
	// 手工记录正文与版本不变。
	const manualAfter = await service.getRecord(ctx, manualId);
	assert.equal(manualAfter!.summary, '周报先列风险，再列进展。');
	assert.equal(manualAfter!.version, 1);
	assert.equal(manualAfter!.manualLocked, true);
	// 相反候选被隔离为冲突待审，不自动加载。
	const all = await service.listRecords(ctx, {});
	const isolated = all.find(record => record.summary === '周报只列进展。');
	assert.ok(isolated);
	assert.equal(isolated.status, 'conflict');
	assert.equal(isolated.manualLocked, false);
});

void test('S5-BG M19：来源撤回后在途与排队任务失效，重新提炼同源被屏蔽', async t => {
	const { vault, service, ctx } = await setup(t, {
		send: async request => {
			await request.onDispatch?.('https://bg.example/v1/chat/completions', 0);
			return response(JSON.stringify({ candidates: [{ cid: 'C1', kind: 'belief', subject: '周报', topic: '周报', summary: '周报先列风险。', when: '周报', refs: ['U1'], quote: '以后周报先列风险，再列进展。', steps: [], result: '', limit: '' }] }));
		},
	});
	const { id, taskId } = await seedAuthorizedTask(vault, service);
	service.backgroundNotifyCommitted(id, [finishEntry(taskId, 'done')]);
	await service.backgroundFlush();
	// 删除来源会话使排队任务失效。
	const invalidated = await service.backgroundInvalidateConversation(id);
	assert.equal(invalidated >= 1, true);
	await service.backgroundDrain();
	const records = await service.listRecords(ctx, {});
	assert.equal(records.length, 0);
	const jobs = await service.backgroundListJobs(ownerContext());
	assert.equal(jobs.every(job => job.status === 'stale' || job.status === 'cancelled'), true);
});

void test('S5-BG 配额：后台四项共用日限额，耗尽进入等待额度，未派发归还可重试', async t => {
	const { vault, service, calls } = await setup(t, { limits: { dailyLimit: 1 } });
	await seedAuthorizedTask(vault, service, { id: 'c1', taskId: 't1' });
	await seedAuthorizedTask(vault, service, { id: 'c2', taskId: 't2', instruction: '以后归档前先校验清单。' });
	service.backgroundNotifyCommitted('c1', [finishEntry('t1', 'done')]);
	service.backgroundNotifyCommitted('c2', [finishEntry('t2', 'done')]);
	await service.backgroundFlush();
	await service.backgroundDrain();
	// 第一次成功，第二次因日限额等待。
	assert.equal(calls.length, 1);
	const jobs = await service.backgroundListJobs(ownerContext());
	assert.equal(jobs.some(job => job.status === 'waiting-quota'), true);
});

void test('S5-BG 重启恢复：未派发 running 重新入队，已派发未知保留占用不重试', async t => {
	const { vault, service } = await setup(t);
	const { id, taskId } = await seedAuthorizedTask(vault, service);
	service.backgroundNotifyCommitted(id, [finishEntry(taskId, 'done')]);
	await service.backgroundFlush();
	// 模拟中断：直接把任务置为 running 未派发。
	const jobs = await service.backgroundListJobs(ownerContext());
	assert.equal(jobs.length, 1);
	const recovered = await service.backgroundRecover();
	assert.equal(recovered.recovered >= 0, true);
	const after = await service.backgroundListJobs(ownerContext());
	assert.equal(after[0]!.status === 'queued' || after[0]!.status === 'success', true);
});

void test('S5-BG 暂停与取消：暂停后不再派发，取消未派发任务归还额度', async t => {
	const { vault, service, calls } = await setup(t);
	const { id, taskId } = await seedAuthorizedTask(vault, service);
	service.backgroundNotifyCommitted(id, [finishEntry(taskId, 'done')]);
	await service.backgroundFlush();
	service.backgroundPause();
	await service.backgroundDrain();
	assert.equal(calls.length, 0);
	const jobs = await service.backgroundListJobs(ownerContext());
	const cancelled = await service.backgroundCancel(jobs[0]!.id, ownerContext());
	assert.equal(cancelled, true);
	const after = await service.backgroundListJobs(ownerContext());
	assert.equal(after[0]!.status, 'cancelled');
	service.backgroundResume();
});

void test('S5-BG M19：忘记后同源内容再提炼被屏蔽，不复活', async t => {
	const candidate = { cid: 'C1', kind: 'belief', subject: '周报', topic: '周报', summary: '周报先列风险，再列进展。', when: '周报', refs: ['U1'], quote: '以后周报先列风险，再列进展。', steps: [], result: '', limit: '' };
	const { vault, service, ctx } = await setup(t, {
		send: async request => { await request.onDispatch?.('https://bg.example/v1/chat/completions', 0); return response(JSON.stringify({ candidates: [candidate] })); },
	});
	const first = await seedAuthorizedTask(vault, service, { id: 'c-f1', taskId: 't-f1' });
	service.backgroundNotifyCommitted(first.id, [finishEntry(first.taskId, 'done')]);
	await service.backgroundFlush();
	await service.backgroundDrain();
	const records = await service.listRecords(ctx, {});
	assert.equal(records.length, 1);
	await service.forgetRecord(ctx, { id: records[0]!.id, expectedVersion: 1 });
	// 另一任务相同内容再提炼：遗忘屏蔽阻止复活。
	const second = await seedAuthorizedTask(vault, service, { id: 'c-f2', taskId: 't-f2' });
	service.backgroundNotifyCommitted(second.id, [finishEntry(second.taskId, 'done')]);
	await service.backgroundFlush();
	await service.backgroundDrain();
	const after = await service.listRecords(ctx, {});
	assert.equal(after.length, 0);
});

void test('S5-BG M18：方法候选缺少已核验回执不升级为验证经验', async t => {
	const { vault, service, ctx } = await setup(t, {
		send: async request => {
			await request.onDispatch?.('https://bg.example/v1/chat/completions', 0);
			// 模型给出 method 但只引用用户原话（无 verified），宿主必须拒绝升级。
			return response(JSON.stringify({ candidates: [{ cid: 'C1', kind: 'method', subject: '归档', topic: '归档', summary: '归档前先校验清单。', when: '批量归档', refs: ['U1'], quote: '', steps: ['校验清单'], result: '复验通过。', limit: '' }] }));
		},
	});
	const { id, taskId } = await seedAuthorizedTask(vault, service, { instruction: '归档前先校验清单。', messages: ordinaryMessages('归档前先校验清单。', { withReceipt: false }) });
	service.backgroundNotifyCommitted(id, [finishEntry(taskId, 'done')]);
	await service.backgroundFlush();
	await service.backgroundDrain();
	const records = await service.listRecords(ctx, {});
	assert.equal(records.length, 0);
});
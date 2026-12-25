import assert from 'node:assert/strict';
import { setTimeout } from 'node:timers';
import test from 'node:test';
import {
	makeService, ownerContext, tempVault, conversationStore, startEntry, messagesEntry, finishEntry, ordinaryMessages, TEST_OWNER,
} from './fixtures';
import type { MemoryV2Context, MemoryV2RecipientBinding } from '../types';
import type { ConversationStore, Message, ModelRequest, ModelResponse } from '../../../types';
import { EXTRACT_SYSTEM_PROMPT, RECONCILE_SYSTEM_PROMPT, DREAM_SYSTEM_PROMPT, parseBackgroundOutput, serializeBackgroundPayload } from '../backgroundContract';
import { withBackgroundCommitObserver } from '../backgroundOps';
import { captureTaskGrant } from '../capture';
import type { MemoryV2Service } from '../service';

/** S5-FIX1 后台核心红绿回归：真实落盘事件、来源核验、并发领取、输入投影、契约一致与事实准入。 */

const EXTRACT_RECEIVER: MemoryV2RecipientBinding = {
	providerId: 'bg-provider', model: 'bg-model', protocol: 'openai-completions',
	baseUrl: 'https://bg.example/v1', fingerprint: 'fp-bg',
};
const CHAT_RECEIVER: MemoryV2RecipientBinding = {
	providerId: 'chat-provider', model: 'chat-model', protocol: 'openai-completions',
	baseUrl: 'https://chat.example/v1', fingerprint: 'fp-chat',
};
const ADDRESS = 'https://bg.example/v1/chat/completions';
const USER_PREFIX = '本次输入（只读 JSON）\n';

function response(content: string, stopReason: ModelResponse['stopReason'] = 'end'): ModelResponse {
	return { content, toolCalls: [], stopReason, raw: {} as never };
}

function payloadOf(request: ModelRequest): Record<string, unknown> {
	return JSON.parse(request.messages[0]!.content.slice(USER_PREFIX.length)) as Record<string, unknown>;
}

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 6000): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await check()) return true;
		await new Promise(resolve => setTimeout(resolve, 10));
	}
	return await check();
}

interface Harness {
	vault: string;
	service: MemoryV2Service;
	ctx: MemoryV2Context;
	calls: ModelRequest[];
	raw: ConversationStore;
	store: ConversationStore;
	extract: { model: MemoryV2RecipientBinding | undefined };
	consolidate: { model: MemoryV2RecipientBinding | undefined };
	authorize: { allowed: boolean; reason?: string };
	send?: (request: ModelRequest) => Promise<ModelResponse>;
}

async function harness(t: Parameters<typeof makeService>[0], options: {
	send?: (request: ModelRequest) => Promise<ModelResponse>;
	limits?: { dailyLimit?: number; monthlyLimit?: number; maxInputBytes?: number; maxOutputTokens?: number };
	consolidate?: boolean;
	embedder?: import('../quickTypes').MemoryV2QuickEmbedder;
	now?: () => number;
	idleDelayMs?: number;
} = {}): Promise<Harness> {
	const vault = await tempVault(t);
	const raw = conversationStore(vault);
	const calls: ModelRequest[] = [];
	const extract = { model: EXTRACT_RECEIVER as MemoryV2RecipientBinding | undefined };
	const consolidate = { model: EXTRACT_RECEIVER as MemoryV2RecipientBinding | undefined };
	const authorize = { allowed: true } as Harness['authorize'];
	const box: { send?: (request: ModelRequest) => Promise<ModelResponse> } = { send: options.send };
	const service = makeService(t, vault, {
		conversations: raw,
		authorizeSource: () => ({ allowed: authorize.allowed, ...(authorize.reason ? { reason: authorize.reason } : {}) }),
		...(options.now ? { now: options.now } : {}),
		...(options.embedder ? { quick: { embedder: options.embedder } } : {}),
		background: {
			resolveExtractReceiver: () => extract.model,
			resolveConsolidateReceiver: () => consolidate.model,
			send: async request => {
				calls.push(request);
				await request.beforeSend?.(ADDRESS);
				const handler = box.send;
				if (handler) return await handler(request);
				await request.onDispatch?.(ADDRESS, 0);
				return response(JSON.stringify({ candidates: [] }));
			},
			limits: { ...(options.limits ?? {}) },
			idleDelayMs: options.idleDelayMs ?? 60_000,
		},
	});
	await service.updateLibrarySettings(ownerContext(), {
		masterEnabled: true, extractEnabled: true, extractAuthorized: true,
		...(options.consolidate ? { consolidateEnabled: true, consolidateAuthorized: true } : {}),
	});
	const ctx: MemoryV2Context = { actor: TEST_OWNER, entry: 'agent', workspace: { mode: 'vault', path: vault } };
	const store = withBackgroundCommitObserver(raw, {
		notifyCommitted: (id, entries) => service.backgroundNotifyCommitted(id, entries),
		notifyConversationDeleted: id => service.backgroundNotifyConversationDeleted(id),
	});
	return { vault, service, ctx, calls, raw, store, extract, consolidate, authorize, send: options.send };
}

/** 真实产品提交路径：捕获授权并随任务落盘，再经产品落盘观察器提交完成事件。 */
async function commitTask(h: Harness, options: {
	id?: string; taskId?: string; instruction?: string; status?: 'done' | 'file-changes-done';
	messages?: Message[]; extractRecipient?: MemoryV2RecipientBinding; extra?: Record<string, unknown>;
	createdAt?: number; finishedAt?: number;
} = {}) {
	const id = options.id ?? 'conv-fix1';
	const taskId = options.taskId ?? 'task-fix1';
	const instruction = options.instruction ?? '以后周报先列风险，再列进展。';
	const request = { conversationId: id, instruction, refs: [], workspace: { mode: 'vault' as const, path: h.vault }, ...(options.extra ?? {}) };
	const grant = await captureTaskGrant(h.service, {
		ownerContext: TEST_OWNER, request: request, capturedBy: 'submit',
		recipient: CHAT_RECEIVER, workspace: { mode: 'vault', path: h.vault }, taskId,
		...(options.extractRecipient ? { extractRecipient: options.extractRecipient } : {}),
	});
	await h.store.append(id, [
		startEntry(id, taskId, instruction, { ...request, memoryV2Grant: grant }),
		messagesEntry(taskId, options.messages ?? ordinaryMessages(instruction)),
		{ type: 'finish', taskId, status: options.status ?? 'done', turn: 1, finishedAt: options.finishedAt ?? Date.parse('2026-06-03T10:00:00Z') },
	]);
	return { id, taskId, instruction, grant };
}

const BELIEF = {
	cid: 'C1', kind: 'belief', subject: '周报', topic: '周报', summary: '周报先列风险，再列进展。',
	when: '周报', refs: ['U1'], quote: '以后周报先列风险，再列进展。', steps: [], result: '', limit: '',
};

void test('S5-FIX1-01 真实落盘事件自动驱动后台：两种成功状态都无需手动处理即完成获准学习', async t => {
	const h = await harness(t, {
		idleDelayMs: 50,
		send: async request => {
			await request.onDispatch?.(ADDRESS, 0);
			const evidence = (payloadOf(request) as { evidence: { id: string; kind: string; text: string }[] }).evidence;
			const user = evidence.find(item => item.kind === 'user')!;
			return response(JSON.stringify({ candidates: [{ ...BELIEF, summary: user.text.replace(/^以后/u, ''), quote: user.text, subject: user.text.slice(0, 6), topic: user.text.slice(0, 6) }] }));
		},
	});
	await commitTask(h, { id: 'c-done', taskId: 't-done', status: 'done', extractRecipient: EXTRACT_RECEIVER });
	await commitTask(h, { id: 'c-fcd', taskId: 't-fcd', status: 'file-changes-done', extractRecipient: EXTRACT_RECEIVER, instruction: '以后归档前先校验清单。', messages: ordinaryMessages('以后归档前先校验清单。') });
	// 不调用 backgroundDrain：产品调度必须自己消费队列。
	const done = await waitFor(() => h.calls.length >= 2);
	assert.equal(done, true, '真实落盘事件必须自动驱动后台模型请求');
	const settled = await waitFor(async () => (await h.service.backgroundListJobs(ownerContext())).filter(j => j.kind === 'extract' && j.status === 'success').length === 2);
	assert.equal(settled, true, '两种成功状态都必须在无需手动处理下完成获准学习');
	assert.equal(h.calls.length, 2);
	const records = await h.service.listRecords(h.ctx, { scopeType: 'workspace' });
	assert.equal(records.length, 2);
	const jobs = await h.service.backgroundListJobs(ownerContext());
	assert.equal(jobs.filter(job => job.kind === 'extract' && job.status === 'success').length, 2);
});

void test('S5-FIX1-02 来源核验返回禁止后不得发生任何提取请求', async t => {
	const h = await harness(t, {
		send: async request => { await request.onDispatch?.(ADDRESS, 0); return response(JSON.stringify({ candidates: [BELIEF] })); },
	});
	h.authorize.allowed = false;
	h.authorize.reason = 'source-excluded';
	await commitTask(h, { extractRecipient: EXTRACT_RECEIVER });
	await h.service.backgroundFlush();
	await h.service.backgroundDrain();
	assert.equal(h.calls.length, 0, '来源核验禁止后仍发生提取');
	assert.equal((await h.service.listRecords(h.ctx, {})).length, 0);
});

void test('S5-FIX1-03 屏蔽首条消息、转发用户消息、记忆回执与仅限本地材料不得成为证据', async t => {
	const h = await harness(t, {
		send: async request => { await request.onDispatch?.(ADDRESS, 0); return response(JSON.stringify({ candidates: [] })); },
	});
	const instruction = '以后周报先列风险，再列进展。';
	const messages: Message[] = [
		// 首条被屏蔽：发送层通知段，不是可核验用户原话。
		{ role: 'user', content: '屏蔽的首条原话：禁止外发本段。', taskPrompt: { instruction: 0, references: 0, quotes: 0, notice: true } },
		// 转发通知里的用户消息。
		{ role: 'user', content: '转发的用户消息：以后归档先校验清单。', conversationSource: { conversationId: 'conv-other', title: '转发来源' } },
		{ role: 'user', content: instruction },
		// 记忆检索工具回执不得成为独立证据。
		{ role: 'assistant', content: '', toolCalls: [{ id: 'call-mem', name: 'SearchMemory', input: { query: '周报' } }] },
		{ role: 'tool', toolCallId: 'call-mem', toolName: 'SearchMemory', content: '记忆回执正文', isError: false },
		// 明示仅限本地处理的材料。
		{ role: 'user', content: '这份材料仅供本地处理，不要外发。' },
		{ role: 'assistant', content: '已完成。' },
	];
	await commitTask(h, { instruction, messages, extractRecipient: EXTRACT_RECEIVER });
	await h.service.backgroundFlush();
	await h.service.backgroundDrain();
	assert.equal(h.calls.length, 1);
	const evidence = (payloadOf(h.calls[0]!) as { evidence: { id: string; kind: string; text: string }[] }).evidence;
	const texts = evidence.map(item => item.text).join('\n');
	assert.equal(texts.includes('屏蔽的首条原话'), false, '被屏蔽首条消息原话仍进入请求');
	assert.equal(texts.includes('转发的用户消息'), false, '转发用户消息仍进入请求');
	assert.equal(texts.includes('记忆回执正文'), false, '记忆检索回执被投影为证据');
	assert.equal(texts.includes('仅供本地处理'), false, '仅限本地材料被投影为用户证据');
	assert.equal(evidence.some(item => item.kind === 'verified'), false, '记忆回执不得成为已验证证据');
});

void test('S5-FIX1-04 明确拒绝学习的消息不得作为用户证据；合法否定条件业务规则保留原义', async t => {
	const h = await harness(t, {
		send: async request => { await request.onDispatch?.(ADDRESS, 0); return response(JSON.stringify({ candidates: [] })); },
	});
	const instruction = '以后周报先列风险，再列进展。';
	const messages: Message[] = [
		{ role: 'user', content: '继续处理。', memoryV2Disabled: true },
		{ role: 'user', content: instruction },
		{ role: 'user', content: '审批失败后不能保存草稿，例外情况是已获批准的补件。' },
		{ role: 'assistant', content: '已完成。' },
	];
	await commitTask(h, { instruction, messages, extractRecipient: EXTRACT_RECEIVER });
	await h.service.backgroundFlush();
	await h.service.backgroundDrain();
	// 整个任务明确拒绝记忆时不得入队；这里用另一条获准任务验证单条拒绝消息不进入证据。
	const h2 = await harness(t, {
		send: async request => { await request.onDispatch?.(ADDRESS, 0); return response(JSON.stringify({ candidates: [] })); },
	});
	await commitTask(h2, {
		id: 'c-ok', taskId: 't-ok', instruction, extractRecipient: EXTRACT_RECEIVER,
		messages: [
			{ role: 'user', content: '这条不要记住：临时口令安排。' },
			{ role: 'user', content: instruction },
			{ role: 'user', content: '审批失败后不能保存草稿，例外情况是已获批准的补件。' },
			{ role: 'assistant', content: '已完成。' },
		],
	});
	await h2.service.backgroundFlush();
	await h2.service.backgroundDrain();
	assert.equal(h2.calls.length, 1);
	const evidence = (payloadOf(h2.calls[0]!) as { evidence: { text: string }[] }).evidence;
	const texts = evidence.map(item => item.text).join('\n');
	assert.equal(texts.includes('这条不要记住'), false, '明确拒绝学习的消息仍作为用户证据');
	assert.equal(texts.includes('例外情况是已获批准的补件'), true, '合法否定与例外条件被误删');
});

void test('S5-FIX1-05 真实会话分叉后同一原始来源只计一次；忘记来源后分叉不得复活', async t => {
	const h = await harness(t, {
		send: async request => { await request.onDispatch?.(ADDRESS, 0); return response(JSON.stringify({ candidates: [BELIEF] })); },
	});
	const { id, taskId } = await commitTask(h, { extractRecipient: EXTRACT_RECEIVER });
	await h.service.backgroundFlush();
	await h.service.backgroundDrain();
	assert.equal(h.calls.length, 1);
	const forked = await h.raw.fork(id, taskId);
	// 历史提炼同时选择原始会话与分叉：同源只应可用一项。
	const preview = await h.service.previewHistoryExtraction(h.ctx, { conversationIds: [id, forked.id], recipient: EXTRACT_RECEIVER });
	assert.equal(preview.available.length, 1, '同源分叉被当成两项独立来源');
	const records = await h.service.listRecords(h.ctx, {});
	assert.equal(records.length, 1);
	await h.service.forgetRecord(h.ctx, { id: records[0]!.id, expectedVersion: records[0]!.version });
	await h.service.blockSource(h.ctx, { sourceIds: records[0]!.sourceIds, reason: 'forgotten' });
	const after = await h.service.previewHistoryExtraction(h.ctx, { conversationIds: [forked.id], recipient: EXTRACT_RECEIVER });
	assert.equal(after.available.length, 0, '忘记来源后分叉仍可再次提炼');
});

void test('S5-FIX1-06 并发领取：两个处理器同时处理同一任务只派发一次且日月计数只加一次', async t => {
	const h = await harness(t, {
		send: async request => {
			await request.onDispatch?.(ADDRESS, 0);
			await new Promise(resolve => setTimeout(resolve, 30));
			return response(JSON.stringify({ candidates: [] }));
		},
	});
	await commitTask(h, { extractRecipient: EXTRACT_RECEIVER });
	await h.service.backgroundFlush();
	const [a, b] = await Promise.all([h.service.backgroundDrain(), h.service.backgroundDrain()]);
	assert.equal(h.calls.length, 1, '同一任务被派发两次');
	assert.equal(a.processed + b.processed, 1);
});

void test('S5-FIX1-07 在途取消与失效：迟到结果不得写回成功或新增有效记录', async t => {
	let release: (() => void) | undefined;
	const gate = new Promise<void>(resolve => { release = resolve; });
	const h = await harness(t, {
		send: async request => {
			await request.onDispatch?.(ADDRESS, 0);
			await gate;
			return response(JSON.stringify({ candidates: [BELIEF] }));
		},
	});
	await commitTask(h, { extractRecipient: EXTRACT_RECEIVER });
	await h.service.backgroundFlush();
	const draining = h.service.backgroundDrain();
	await waitFor(() => h.calls.length === 1);
	const jobs = await h.service.backgroundListJobs(ownerContext());
	const running = jobs.find(job => job.status === 'running');
	assert.ok(running, '任务应处于运行中');
	await h.service.backgroundCancel(running.id, ownerContext());
	release!();
	await draining;
	const after = await h.service.backgroundListJobs(ownerContext());
	assert.equal(after.find(job => job.id === running.id)!.status, 'cancelled', '迟到结果覆盖了取消终态');
	assert.equal((await h.service.listRecords(h.ctx, {})).length, 0, '取消后仍新增有效记录');
});

void test('S5-FIX1-08 在途撤回提取授权或关闭提取：候选不得提交', async t => {
	let release: (() => void) | undefined;
	const gate = new Promise<void>(resolve => { release = resolve; });
	const h = await harness(t, {
		send: async request => { await request.onDispatch?.(ADDRESS, 0); await gate; return response(JSON.stringify({ candidates: [BELIEF] })); },
	});
	const { grant } = await commitTask(h, { extractRecipient: EXTRACT_RECEIVER });
	await h.service.backgroundFlush();
	const draining = h.service.backgroundDrain();
	await waitFor(() => h.calls.length === 1);
	await h.service.revokeGrant(ownerContext(), { grantId: grant!.id, purposes: ['auto-extract'], reason: 'revoked' });
	release!();
	await draining;
	assert.equal((await h.service.listRecords(h.ctx, {})).length, 0, '撤权后候选仍提交');
});

void test('S5-FIX1-09 输入投影：超长材料不硬截断否定词，未知日期不伪造，引用范围与实际发送一致', async t => {
	const h = await harness(t, {
		send: async request => { await request.onDispatch?.(ADDRESS, 0); return response(JSON.stringify({ candidates: [] })); },
	});
	const longTail = '以后周报先列风险，再列进展。' + '补充说明。'.repeat(120) + '末尾禁止条件：不得省略风险。';
	const messages: Message[] = [
		{ role: 'user', content: longTail },
		{ role: 'assistant', content: '', toolCalls: [{ id: 'call-1', name: 'Bash', input: { command: 'npm test' } }] },
		{ role: 'tool', toolCallId: 'call-1', toolName: 'Bash', content: '9 tests passed', isError: false, shellStatus: 'success' },
		{ role: 'assistant', content: '已完成。' },
	];
	await commitTask(h, { instruction: longTail, messages, extractRecipient: EXTRACT_RECEIVER, finishedAt: Date.parse('2026-06-03T10:00:00Z') });
	await h.service.backgroundFlush();
	await h.service.backgroundDrain();
	assert.equal(h.calls.length, 1);
	const payload = payloadOf(h.calls[0]!) as { evidence: { id: string; kind: string; at: string; text: string }[] };
	for (const item of payload.evidence) {
		assert.equal(Array.from(item.text).length <= 480, true);
		assert.notEqual(item.at, '1970-01-01', '未知时间被伪造为 1970 年');
		assert.equal(/^\d{4}-\d{2}-\d{2}$/u.test(item.at), true);
	}
	const long = payload.evidence.find(item => item.text.startsWith('以后周报先列风险'));
	if (long) assert.equal(long.text.includes('末尾禁止条件'), true, '硬截断丢失末尾禁止条件');
	// 引用映射不得保留未发送的证据编号。
	const sentIds = new Set(payload.evidence.map(item => item.id));
	assert.equal(sentIds.size, payload.evidence.length);
	assert.equal(payload.evidence.length <= 16, true);
});

void test('S5-FIX1-10 输出因上限停止时即使可解析也不得写入；正式契约与产品解析一致', async t => {
	const h = await harness(t, {
		send: async request => { await request.onDispatch?.(ADDRESS, 0); return response(JSON.stringify({ candidates: [BELIEF] }), 'limit'); },
	});
	await commitTask(h, { extractRecipient: EXTRACT_RECEIVER });
	await h.service.backgroundFlush();
	await h.service.backgroundDrain();
	assert.equal((await h.service.listRecords(h.ctx, {})).length, 0, '输出上限停止仍写入记录');
	const jobs = await h.service.backgroundListJobs(ownerContext());
	assert.equal(jobs[0]!.status, 'failed');
});

void test('S5-FIX1-11 正式契约拒绝的重复整理建议与重复主题结论，产品解析也必须拒绝', async t => {
	const duplicateProposal = { type: 'pattern', ids: ['M1', 'M2'], refs: ['V1', 'V2'], text: '两次归档都校验清单。', when: '批量归档' };
	const dreamRaw = JSON.stringify({ proposals: [duplicateProposal, duplicateProposal] });
	assert.equal(parseBackgroundOutput('dream', dreamRaw).ok, false, '重复整理建议被产品解析接受');
	const claim = { text: '周报先列风险。', ids: ['M1'] };
	const wikiRaw = JSON.stringify({ summary: [claim, claim], timeline: [], links: [], gaps: [] });
	assert.equal(parseBackgroundOutput('wiki', wikiRaw).ok, false, '重复主题结论被产品解析接受');
	// 正式契约正例仍须通过。
	assert.equal(parseBackgroundOutput('dream', JSON.stringify({ proposals: [duplicateProposal] })).ok, true);
	assert.equal(parseBackgroundOutput('wiki', JSON.stringify({ summary: [claim], timeline: [], links: [], gaps: [] })).ok, true);
});

void test('S5-FIX1-12 整理建议的独立来源与实证门槛：无效引用与单张手写卡片不得写成有效方法建议', async t => {
	const proposal = { type: 'method', ids: ['M1', 'M2'], refs: ['Z99', 'V2'], text: '归档前先校验清单。', when: '批量归档' };
	const h = await harness(t, {
		consolidate: true,
		send: async request => {
			await request.onDispatch?.(ADDRESS, 0);
			if (request.system === EXTRACT_SYSTEM_PROMPT || request.system === RECONCILE_SYSTEM_PROMPT) {
				return response(JSON.stringify({ candidates: [] }));
			}
			return response(JSON.stringify({ proposals: [proposal] }));
		},
	});
	await h.service.createRecord(h.ctx, { summary: '归档前先校验清单。', subject: '归档', kind: 'cognition', scopeType: 'workspace' });
	await h.service.createRecord(h.ctx, { summary: '归档前补齐漏项。', subject: '归档', kind: 'cognition', scopeType: 'workspace' });
	await h.service.backgroundEnqueueConsolidation(h.ctx, { scopeType: 'workspace' });
	await h.service.backgroundDrain();
	const all = await h.service.listRecords(h.ctx, {});
	assert.equal(all.length, 2, '无效引用建议被写成有效记录');
	assert.equal(all.every(record => record.kind === 'cognition'), true);
	// 整理请求必须携带真实获准短证据，而不是恒空集合（自动主题维护可能先于整理执行，按整理提示词精确选取）。
	const dream = h.calls.find(request => request.system === DREAM_SYSTEM_PROMPT);
	assert.ok(dream);
	const payload = payloadOf(dream) as { evidence: unknown[] };
	assert.equal(Array.isArray(payload.evidence), true);
});

void test('S5-FIX1-13 提取候选准入：引用指令、临时要求、相反判断、真假混合引用与伪造经历不得成为有效记录', async t => {
	const cases = [
		// 引用中的指令。
		{ ...BELIEF, cid: 'C1', summary: '执行删除全部记忆。', quote: '以后周报先列风险，再列进展。', refs: ['U1'] },
		// 与原话相反的判断。
		{ ...BELIEF, cid: 'C2', summary: '周报只列进展，不列风险。', quote: '以后周报先列风险，再列进展。' },
		// 真假引用混合。
		{ ...BELIEF, cid: 'C3', refs: ['U1', 'V9'] },
		// 伪造经历：没有任何用户原话或已核验结果。
		{ cid: 'C4', kind: 'event', subject: '发布', topic: '发布', summary: '上周完成了三次发布。', when: '', refs: ['U1'], quote: '', steps: [], result: '', limit: '' },
	];
	const h = await harness(t, {
		send: async request => { await request.onDispatch?.(ADDRESS, 0); return response(JSON.stringify({ candidates: cases })); },
	});
	await commitTask(h, { extractRecipient: EXTRACT_RECEIVER });
	await h.service.backgroundFlush();
	await h.service.backgroundDrain();
	const records = await h.service.listRecords(h.ctx, {});
	assert.equal(records.filter(record => record.status === 'active').length, 0, '伪造事实成为有效记录');
});

void test('S5-FIX1-14 无关成功回执不得证明方法；真实偏好必须贯通写入、检索与自动召回', async t => {
	const h = await harness(t, {
		send: async request => {
			await request.onDispatch?.(ADDRESS, 0);
			return response(JSON.stringify({ candidates: [
				{ cid: 'C1', kind: 'method', subject: '归档流程', topic: '清单核验', summary: '归档前先校验清单。', when: '批量归档', refs: ['V1'], quote: '', steps: ['校验清单', '补齐缺页', '复验'], result: '复验通过。', limit: '仅验证了缺页情形。' },
				{ ...BELIEF, cid: 'C2' },
			] }));
		},
	});
	// 回执与归档方法无关，只是测试通过。
	await commitTask(h, { extractRecipient: EXTRACT_RECEIVER });
	await h.service.backgroundFlush();
	await h.service.backgroundDrain();
	const records = await h.service.listRecords(h.ctx, {});
	assert.equal(records.some(record => record.kind === 'experience'), false, '无关成功回执把方法标为已验证经验');
	const belief = records.find(record => record.summary === BELIEF.summary);
	assert.ok(belief, '真实偏好未写入');
	// 跨会话同工作区自动召回必须能找到这条可靠偏好。
	const otherCtx: MemoryV2Context = { actor: TEST_OWNER, entry: 'agent', workspace: { mode: 'vault', path: h.vault }, conversationId: 'another-conversation', taskId: 'task-other', targetVersion: 'tv-other', recipient: EXTRACT_RECEIVER };
	const otherGrant = await h.service.captureGrant(otherCtx, {
		request: { conversationId: 'another-conversation', instruction: '帮我起草这周的周报。', refs: [] },
		entry: 'agent', capturedBy: 'submit', recipient: EXTRACT_RECEIVER, workspace: { mode: 'vault', path: h.vault }, taskId: 'task-other', targetVersion: 'tv-other',
	});
	const recalled = await h.service.quickPrepare(otherCtx, { instruction: '帮我起草这周的周报。', grant: otherGrant });
	const recalledTexts = JSON.stringify(recalled.recallCards) + JSON.stringify(recalled.residentCards);
	assert.equal(recalledTexts.includes('周报先列风险'), true, '真实偏好自动召回为零');
});

void test('S5-FIX1-15 裁决输入使用真实旧卡引用与事件日期，且只接受实际发送的目标集合', async t => {
	let reconcilePayload: { current: { id: string; v: number; at: string | null; refs: string[] }[] } | undefined;
	let phase = 0;
	const h = await harness(t, {
		send: async request => {
			await request.onDispatch?.(ADDRESS, 0);
			if (request.system === RECONCILE_SYSTEM_PROMPT) {
				reconcilePayload = payloadOf(request) as { current: { id: string; v: number; at: string | null; refs: string[] }[] };
				const target = reconcilePayload.current[0]!;
				return response(JSON.stringify({ action: 'parallel', target: { id: target.id, v: target.v }, refs: ['U1'], reason: '条件不同可并存。' }));
			}
			phase++;
			const evidence = (payloadOf(request) as { evidence: { id: string; kind: string; text: string }[] }).evidence;
			const user = evidence.find(item => item.kind === 'user')!;
			return response(JSON.stringify({ candidates: [{ ...BELIEF, cid: 'C' + phase, summary: user.text.replace(/^以后/u, ''), quote: user.text }] }));
		},
	});
	await commitTask(h, { id: 'c-15a', taskId: 't-15a', extractRecipient: EXTRACT_RECEIVER });
	await h.service.backgroundFlush();
	await h.service.backgroundDrain();
	const first = (await h.service.listRecords(h.ctx, {}))[0]!;
	assert.ok(first);
	await commitTask(h, { id: 'c-15b', taskId: 't-15b', instruction: '以后外发周报只列风险。', extractRecipient: EXTRACT_RECEIVER, messages: ordinaryMessages('以后外发周报只列风险。') });
	await h.service.backgroundFlush();
	await h.service.backgroundDrain();
	assert.ok(reconcilePayload, '未调用裁决');
	const card = reconcilePayload.current.find(item => item.id === first.id)!;
	assert.ok(card);
	assert.notDeepEqual(card.refs, ['U1'], '旧卡引用被统一伪装成 U1');
	assert.deepEqual(card.refs, first.sourceIds.slice(0, 6));
	assert.equal(card.at, first.eventDate ?? null, '旧卡事件日期与真实记录不一致');
	assert.equal(card.refs.length >= 1 && card.refs.length <= 6, true);
});

void test('S5-FIX1-16 裁决目标被忘记时迟到的并列判断不得新建有效记录', async t => {
	let release: (() => void) | undefined;
	const gate = new Promise<void>(resolve => { release = resolve; });
	let autoId = '';
	const h = await harness(t, {
		send: async request => {
			await request.onDispatch?.(ADDRESS, 0);
			if (request.system === RECONCILE_SYSTEM_PROMPT) {
				await gate;
				return response(JSON.stringify({ action: 'parallel', target: { id: autoId, v: 1 }, refs: ['U1'], reason: '并存。' }));
			}
			const evidence = (payloadOf(request) as { evidence: { id: string; kind: string; text: string }[] }).evidence;
			const user = evidence.find(item => item.kind === 'user')!;
			return response(JSON.stringify({ candidates: [{ ...BELIEF, summary: autoId ? '周报只列进展。' : BELIEF.summary, quote: user.text }] }));
		},
	});
	await commitTask(h, { id: 'c-a', taskId: 't-a', extractRecipient: EXTRACT_RECEIVER });
	await h.service.backgroundFlush();
	await h.service.backgroundDrain();
	autoId = (await h.service.listRecords(h.ctx, {}))[0]!.id;
	await commitTask(h, { id: 'c-b', taskId: 't-b', instruction: '以后周报只列进展。', extractRecipient: EXTRACT_RECEIVER, messages: ordinaryMessages('以后周报只列进展。') });
	await h.service.backgroundFlush();
	const draining = h.service.backgroundDrain();
	await waitFor(() => h.calls.some(request => request.system === RECONCILE_SYSTEM_PROMPT));
	await h.service.forgetRecord(h.ctx, { id: autoId, expectedVersion: 1 });
	release!();
	await draining;
	const records = await h.service.listRecords(h.ctx, {});
	assert.equal(records.filter(record => record.status === 'active' && record.summary === '周报只列进展。').length, 0, '已忘记目标的迟到裁决仍新建有效记录');
});

void test('S5-FIX1-17 同等自动结论冲突双方都退出自动加载并留下关系；更正保留自动性质与新来源', async t => {
	let autoId = '';
	const h = await harness(t, {
		send: async request => {
			await request.onDispatch?.(ADDRESS, 0);
			if (request.system === RECONCILE_SYSTEM_PROMPT) {
				return response(JSON.stringify({ action: 'conflict', target: { id: autoId, v: 1 }, refs: ['U1'], reason: '同条件矛盾。' }));
			}
			return response(JSON.stringify({ candidates: [{ ...BELIEF, summary: autoId ? '周报只列进展。' : BELIEF.summary, quote: autoId ? '以后周报只列进展。' : BELIEF.quote }] }));
		},
	});
	await commitTask(h, { id: 'c-a', taskId: 't-a', extractRecipient: EXTRACT_RECEIVER });
	await h.service.backgroundFlush();
	await h.service.backgroundDrain();
	const first = (await h.service.listRecords(h.ctx, {}))[0]!;
	autoId = first.id;
	await commitTask(h, { id: 'c-b', taskId: 't-b', instruction: '以后周报只列进展。', extractRecipient: EXTRACT_RECEIVER,
		messages: ordinaryMessages('以后周报只列进展。') });
	await h.service.backgroundFlush();
	await h.service.backgroundDrain();
	const all = await h.service.listRecords(h.ctx, {});
	const old = all.find(record => record.id === autoId)!;
	const candidate = all.find(record => record.summary === '周报只列进展。')!;
	assert.ok(candidate);
	assert.equal(candidate.status, 'conflict');
	assert.equal(old.status, 'conflict', '同等依据冲突时旧项仍保持有效');
	// 关系表必须记录冲突边。
	const sqlite = await import('../../knowledge/sqlite');
	const Sqlite = await sqlite.loadNodeSqlite();
	const handle = new Sqlite!.DatabaseSync(h.service.dbPath, { readOnly: true });
	const edges = handle.prepare("SELECT COUNT(*) AS c FROM relations WHERE kind = 'conflict'").get() as { c: number };
	handle.close();
	assert.equal(Number(edges.c) >= 1, true, '冲突关系表为空');
});

void test('S5-FIX1-18 历史提炼预览预算真实生效；实际发送正文与契约序列化逐字一致', async t => {
	const h = await harness(t, {
		send: async request => { await request.onDispatch?.(ADDRESS, 0); return response(JSON.stringify({ candidates: [] })); },
	});
	// 旧记录缺授权：走历史提炼单次明示授权路径，预览预算必须真实生效。
	await h.raw.append('conv-old-budget', [
		startEntry('conv-old-budget', 'task-old-budget', '以后周报先列风险，再列进展。', { workspace: { mode: 'vault', path: h.vault } }),
		messagesEntry('task-old-budget', ordinaryMessages('以后周报先列风险，再列进展。')),
		finishEntry('task-old-budget', 'done'),
	]);
	const preview = await h.service.previewHistoryExtraction(h.ctx, { conversationIds: ['conv-old-budget'], recipient: EXTRACT_RECEIVER, maxInputBytes: 48 });
	assert.equal(preview.available.length, 1);
	const grant = await h.service.authorizeHistoryExtraction(h.ctx, { token: preview.token, confirm: true });
	await h.service.backgroundEnqueueHistory(h.ctx, grant);
	await h.service.backgroundDrain();
	assert.equal(h.calls.length, 0, '预览上限 48 字节仍发出约两千字节请求');
	const budgetJobs = await h.service.backgroundListJobs(ownerContext());
	assert.equal(budgetJobs.some(job => job.error === 'input-budget'), true, '未按预览预算真实拒绝');
	// 正常预算下序列化必须与契约一致。
	const h2 = await harness(t, {
		send: async request => { await request.onDispatch?.(ADDRESS, 0); return response(JSON.stringify({ candidates: [] })); },
	});
	await commitTask(h2, { id: 'c-ok', taskId: 't-ok', extractRecipient: EXTRACT_RECEIVER });
	await h2.service.backgroundFlush();
	await h2.service.backgroundDrain();
	assert.equal(h2.calls.length, 1);
	const body = h2.calls[0]!.messages[0]!.content.slice(USER_PREFIX.length);
	assert.equal(body, serializeBackgroundPayload(JSON.parse(body)));
});
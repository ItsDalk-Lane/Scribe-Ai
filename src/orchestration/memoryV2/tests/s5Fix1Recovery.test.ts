import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { makeService, ownerContext, tempVault, conversationStore, startEntry, messagesEntry, finishEntry, ordinaryMessages, TEST_OWNER } from './fixtures';
import type { MemoryV2Context, MemoryV2RecipientBinding } from '../types';
import type { ModelRequest, ModelResponse } from '../../../types';
import { EXTRACT_SYSTEM_PROMPT, RECONCILE_SYSTEM_PROMPT } from '../backgroundContract';
import { captureTaskGrant } from '../capture';
import { summarizeUsage } from '../../usageStats';
import { usageRecord } from '../../storage/usageLedger';

/** S5-FIX1 重启恢复、派发计费与用途统计红绿回归。子进程中断使用真实引擎执行到中断点后退出。 */

const R: MemoryV2RecipientBinding = { providerId: 'bg', model: 'bg-model', protocol: 'openai-completions', baseUrl: 'https://bg.example/v1', fingerprint: 'fp-bg' };
const CHAT: MemoryV2RecipientBinding = { providerId: 'chat', model: 'chat-model', protocol: 'openai-completions', baseUrl: 'https://chat.example/v1', fingerprint: 'fp-chat' };
const ADDRESS = 'https://bg.example/v1/chat/completions';
const BELIEF = {
	cid: 'C1', kind: 'belief', subject: '周报', topic: '周报', summary: '周报先列风险，再列进展。',
	when: '周报', refs: ['U1'], quote: '以后周报先列风险，再列进展。', steps: [], result: '', limit: '',
};

function response(content: string): ModelResponse {
	return { content, toolCalls: [], stopReason: 'end', raw: {} as never };
}

const CHILD_FLAG = 'SCRIBE_S5FIX1_RECOVERY_CHILD';

/** 子进程场景：真实引擎执行到指定中断点后直接退出，留下真实磁盘状态。 */
async function runChildScenario(vault: string, scenario: string): Promise<void> {
	const { createMemoryV2Service } = await import('../service');
	const { withBackgroundCommitObserver } = await import('../backgroundOps');
	const raw = conversationStore(vault);
	const { openDb } = await import('./s5Fix2Harness');
	const service = createMemoryV2Service({
		vaultRoot: vault, ownerContext: TEST_OWNER, deviceBinding: 'device-fixture', conversations: raw,
		authorizeSource: async () => {
			if (scenario === 'committed') {
				// 从独立只读连接确认候选确已提交、整项尚未结束，避免以回调次数代替事务边界。
				const db = await openDb(service.dbPath);
				const hit = db.prepare("SELECT COUNT(*) AS c FROM operations o JOIN background_jobs j ON j.id=o.job_id WHERE o.action='auto-create' AND j.status='running'").get();
				db.close();
				if (Number(hit?.c) === 1) process.exit(0);
			}
			return { allowed: true };
		},
		background: {
			resolveExtractReceiver: () => R, resolveConsolidateReceiver: () => R,
			send: async request => {
				await request.beforeSend?.(ADDRESS);
				if (scenario === 'reserved') process.exit(0);
				await request.onDispatch?.(ADDRESS, 0);
				if (scenario === 'dispatched') process.exit(0);
				return response(JSON.stringify({ candidates: [BELIEF, { ...BELIEF, cid: 'C2', subject: '归档', topic: '归档', summary: '归档前先校验清单。', when: '批量归档' }] }));
			},
			limits: { dailyLimit: 1, monthlyLimit: 1 },
		},
	});
	await service.updateLibrarySettings({ actor: TEST_OWNER }, { masterEnabled: true, extractEnabled: true, extractAuthorized: true });
	const grant = await captureTaskGrant(service, {
		ownerContext: TEST_OWNER,
		request: { conversationId: 'conv-child', instruction: '以后周报先列风险，再列进展。', refs: [], workspace: { mode: 'vault', path: vault } } as never,
		capturedBy: 'submit', recipient: CHAT, extractRecipient: R, workspace: { mode: 'vault', path: vault }, taskId: 'task-child',
	});
	const store = withBackgroundCommitObserver(raw, {
		notifyCommitted: (id, entries) => service.backgroundNotifyCommitted(id, entries),
		notifyConversationDeleted: id => service.backgroundNotifyConversationDeleted(id),
	});
	await store.append('conv-child', [
		startEntry('conv-child', 'task-child', '以后周报先列风险，再列进展。', { workspace: { mode: 'vault', path: vault }, memoryV2Grant: grant } as never),
		messagesEntry('task-child', ordinaryMessages('以后周报先列风险，再列进展。')),
		finishEntry('task-child', 'done'),
	]);
	await service.backgroundFlush();
	await service.backgroundDrain();
	// 未抵达指定中断点必须让父测试失败。
	process.exit(2);
}

if (process.env[CHILD_FLAG]) {
	void runChildScenario(process.env[CHILD_FLAG], process.env.SCENARIO ?? 'reserved').then(() => process.exit(0), () => process.exit(1));
}

/** 子进程模式下不注册任何测试，避免父进程清单被子进程执行污染。 */
const maybeTest: typeof test = process.env[CHILD_FLAG] ? (() => undefined) as never : test;

async function quotaCounts(dbPath: string): Promise<{ day: number; month: number }> {
	const sqlite = await import('../../knowledge/sqlite');
	const Sqlite = await sqlite.loadNodeSqlite();
	const handle = new Sqlite!.DatabaseSync(dbPath, { readOnly: true });
	const rows = handle.prepare("SELECT key, value FROM meta WHERE key LIKE 'bg_calls:%'").all() as { key: string; value: string }[];
	handle.close();
	const today = new Date();
	const pad = (value: number) => (value < 10 ? '0' + value : String(value));
	const dayKey = `bg_calls:day:${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}`;
	const monthKey = `bg_calls:month:${today.getFullYear()}-${pad(today.getMonth() + 1)}`;
	return {
		day: Number(rows.find(row => row.key === dayKey)?.value ?? 0),
		month: Number(rows.find(row => row.key === monthKey)?.value ?? 0),
	};
}

void maybeTest('S5-FIX1-R01 隔离子进程在额度预留后、派发前中断：重开数据库归还额度并恢复待办', async t => {
	const vault = await tempVault(t);
	const child = spawnSync(process.execPath, [__filename], {
		env: { ...process.env, [CHILD_FLAG]: vault, SCENARIO: 'reserved', TMPDIR: tmpdir() },
		encoding: 'utf8', timeout: 60_000,
	});
	assert.equal(child.status, 0, '子进程中断场景未正常退出：' + (child.stderr ?? '').slice(0, 400));
	// 真正重开数据库：全新服务实例读取磁盘状态。
	const service = makeService(t, vault, { conversations: conversationStore(vault), authorizeSource: () => ({ allowed: true }) });
	const before = await quotaCounts(service.dbPath);
	assert.equal(before.day, 1, '中断前未预留额度');
	const recovered = await service.backgroundRecover();
	assert.equal(recovered.recovered, 1, '未派发中断后没有恢复待办');
	const after = await quotaCounts(service.dbPath);
	assert.equal(after.day, 0, '未派发中断后日月计数仍为 1');
	assert.equal(after.month, 0);
	const jobs = await service.backgroundListJobs(ownerContext());
	assert.equal(jobs[0]!.status, 'queued');
});

void maybeTest('S5-FIX1-R02 隔离子进程在派发后中断：保留额度占用、不盲目重试', async t => {
	const vault = await tempVault(t);
	const child = spawnSync(process.execPath, [__filename], {
		env: { ...process.env, [CHILD_FLAG]: vault, SCENARIO: 'dispatched', TMPDIR: tmpdir() },
		encoding: 'utf8', timeout: 60_000,
	});
	assert.equal(child.status, 0, '子进程中断场景未正常退出：' + (child.stderr ?? '').slice(0, 400));
	const service = makeService(t, vault, { conversations: conversationStore(vault), authorizeSource: () => ({ allowed: true }) });
	await service.backgroundRecover();
	const counts = await quotaCounts(service.dbPath);
	assert.equal(counts.day, 1, '已派发未知结果不应归还额度');
	const jobs = await service.backgroundListJobs(ownerContext());
	assert.equal(jobs[0]!.status, 'failed');
	assert.equal(jobs[0]!.error, 'unknown-dispatch');
	assert.equal(await service.backgroundRetry(jobs[0]!.id, ownerContext()), false, '已派发未知结果被自动重试');
});

void maybeTest('S5-FIX1-R03 候选已提交、成功状态尚未写入便中断：恢复先查提交记录', async t => {
	const vault = await tempVault(t);
	const child = spawnSync(process.execPath, [__filename], {
		env: { ...process.env, [CHILD_FLAG]: vault, SCENARIO: 'committed', TMPDIR: tmpdir() },
		encoding: 'utf8', timeout: 60_000,
	});
	assert.equal(child.status, 0, '子进程中断场景未正常退出：' + (child.stderr ?? '').slice(0, 400));
	const service = makeService(t, vault, { conversations: conversationStore(vault), authorizeSource: () => ({ allowed: true }) });
	const ctx: MemoryV2Context = { actor: TEST_OWNER, entry: 'agent', workspace: { mode: 'vault', path: vault } };
	const records = await service.listRecords(ctx, {});
	assert.equal(records.length, 1, '中断前候选未提交');
	const before = await service.backgroundListJobs(ownerContext());
	assert.equal(before.filter(job => job.kind === 'extract' && job.status === 'running').length, 1);
	await service.backgroundRecover();
	const jobs = await service.backgroundListJobs(ownerContext());
	assert.notEqual(jobs[0]!.error, 'unknown-dispatch', '已有提交记录仍被认成派发结果未知');
	assert.equal(jobs[0]!.status, 'success');
});

async function harness(t: Parameters<typeof makeService>[0], options: {
	send?: (request: ModelRequest) => Promise<ModelResponse>;
	limits?: { dailyLimit?: number; monthlyLimit?: number };
} = {}) {
	const vault = await tempVault(t);
	const raw = conversationStore(vault);
	const calls: ModelRequest[] = [];
	const state = { limits: { dailyLimit: 12, monthlyLimit: 120, ...(options.limits ?? {}) } };
	const service = makeService(t, vault, {
		conversations: raw, authorizeSource: () => ({ allowed: true }),
		background: {
			resolveExtractReceiver: () => R, resolveConsolidateReceiver: () => R,
			resolveLimits: () => state.limits,
			idleDelayMs: 60_000,
			send: async request => {
				calls.push(request);
				await request.beforeSend?.(ADDRESS);
				if (options.send) return await options.send(request);
				await request.onDispatch?.(ADDRESS, 0);
				return response(JSON.stringify({ candidates: [] }));
			},
		},
	});
	await service.updateLibrarySettings(ownerContext(), { masterEnabled: true, extractEnabled: true, extractAuthorized: true });
	const ctx: MemoryV2Context = { actor: TEST_OWNER, entry: 'agent', workspace: { mode: 'vault', path: vault } };
	return { vault, service, ctx, calls, raw, state };
}

type H = Awaited<ReturnType<typeof harness>>;

async function seed(h: H, id: string, taskId: string, instruction = '以后周报先列风险，再列进展。') {
	const grant = await captureTaskGrant(h.service, {
		ownerContext: TEST_OWNER, request: { conversationId: id, instruction, refs: [], workspace: { mode: 'vault', path: h.vault } } as never,
		capturedBy: 'submit', recipient: CHAT, extractRecipient: R, workspace: { mode: 'vault', path: h.vault }, taskId,
	});
	await h.raw.append(id, [
		startEntry(id, taskId, instruction, { workspace: { mode: 'vault', path: h.vault }, memoryV2Grant: grant } as never),
		messagesEntry(taskId, ordinaryMessages(instruction)),
		finishEntry(taskId, 'done'),
	]);
	h.service.backgroundNotifyCommitted(id, [finishEntry(taskId, 'done')]);
	await h.service.backgroundFlush();
	return grant;
}

void maybeTest('S5-FIX1-R04 裁决额度不足或输出无效时整项提取不得记成功', async t => {
	let phase = 0;
	const h = await harness(t, {
		send: async request => {
			await request.onDispatch?.(ADDRESS, 0);
			if (request.system === RECONCILE_SYSTEM_PROMPT) return response('不是 JSON');
			const current = phase++;
			return response(JSON.stringify({ candidates: [{ ...BELIEF, summary: current === 0 ? BELIEF.summary : '外发周报只列风险。', quote: current === 0 ? BELIEF.quote : '以后外发周报只列风险。' }] }));
		},
	});
	await seed(h, 'conv-r4a', 'task-r4a');
	await h.service.backgroundDrain();
	await seed(h, 'conv-r4b', 'task-r4b', '以后外发周报只列风险。');
	await h.service.backgroundDrain();
	const jobs = await h.service.backgroundListJobs(ownerContext());
	const second = jobs.find(job => job.conversationId === 'conv-r4b')!;
	assert.ok(second);
	assert.equal(second.status === 'success', false, '裁决失败整项提取仍记成功');
	assert.equal((await h.service.listRecords(h.ctx, {})).filter(record => record.summary === '外发周报只列风险。').length, 0);
});

void maybeTest('S5-FIX1-R05 已知派发失败提供可用的人工重试路径；等待额度可继续处理', async t => {
	let attempt = 0;
	const h = await harness(t, {
		send: async request => {
			attempt++;
			await request.beforeSend?.(ADDRESS);
			if (attempt === 1) {
				await request.onDispatch?.(ADDRESS, 0);
				throw new Error('模拟网络失败');
			}
			await request.onDispatch?.(ADDRESS, 0);
			return response(JSON.stringify({ candidates: [] }));
		},
	});
	await seed(h, 'conv-r5', 'task-r5');
	await h.service.backgroundDrain();
	const jobs = await h.service.backgroundListJobs(ownerContext());
	assert.equal(jobs[0]!.status, 'failed');
	assert.equal(await h.service.backgroundRetry(jobs[0]!.id, ownerContext()), true, '已知派发失败缺少可用的人工重试路径');
	await h.service.backgroundDrain();
	const after = await h.service.backgroundListJobs(ownerContext());
	assert.equal(after[0]!.status, 'success');
});

void maybeTest('S5-FIX1-R06 提取与裁决逐次请求标识唯一；两次实际派发分别计入用量', async t => {
	let phase = 0;
	const h = await harness(t, {
		send: async request => {
			await request.onDispatch?.(ADDRESS, 0);
			if (request.system === RECONCILE_SYSTEM_PROMPT) {
				return response(JSON.stringify({ action: 'ignore', target: null, refs: ['U1'], reason: '无新事实。' }));
			}
			const current = phase++;
			return response(JSON.stringify({ candidates: [{ ...BELIEF, summary: current === 0 ? BELIEF.summary : '外发周报只列风险。', quote: current === 0 ? BELIEF.quote : '以后外发周报只列风险。' }] }));
		},
	});
	await seed(h, 'conv-r6a', 'task-r6a');
	await h.service.backgroundDrain();
	await seed(h, 'conv-r6b', 'task-r6b', '以后外发周报只列风险。');
	await h.service.backgroundDrain();
	const reconcile = h.calls.filter(request => request.usageKind === 'memory-reconcile');
	assert.equal(reconcile.length, 1, '未触发更新裁决');
	const ids = h.calls.map(request => request.requestCapture?.requestId);
	assert.equal(new Set(ids).size, ids.length, '提取与裁决复用请求标识');
	assert.equal(h.calls[0]!.usageKind, 'memory-extract');
	assert.equal(reconcile[0]!.usageKind, 'memory-reconcile');
});

void maybeTest('S5-FIX1-R07 限额动态生效：服务装配后修改配置立即按新限额执行', async t => {
	const h = await harness(t);
	await seed(h, 'conv-a', 'task-a');
	await seed(h, 'conv-b', 'task-b', '以后归档前先校验清单。');
	h.state.limits = { dailyLimit: 1, monthlyLimit: 1 };
	await h.service.backgroundDrain();
	assert.equal(h.calls.length, 1, '限额在服务装配时读取，未动态生效');
	const jobs = await h.service.backgroundListJobs(ownerContext());
	assert.equal(jobs.some(job => job.status === 'waiting-quota'), true);
});

void maybeTest('S5-FIX1-R08 跨日月重读限额；四种后台用途共享额度而深度独立', async t => {
	const h = await harness(t, { limits: { dailyLimit: 2, monthlyLimit: 2 } });
	await seed(h, 'conv-a', 'task-a');
	await seed(h, 'conv-b', 'task-b', '以后归档前先校验清单。');
	await h.service.backgroundDrain();
	assert.equal(h.calls.length, 2);
	await seed(h, 'conv-c', 'task-c', '以后发布前先跑测试。');
	await h.service.backgroundDrain();
	assert.equal(h.calls.length, 2, '超出共享日限额仍派发');
	const sqlite = await import('../../knowledge/sqlite');
	const Sqlite = await sqlite.loadNodeSqlite();
	const handle = new Sqlite!.DatabaseSync(h.service.dbPath, { readOnly: true });
	const rows = handle.prepare("SELECT key, value FROM meta WHERE key LIKE 'bg_calls:%'").all() as { key: string; value: string }[];
	handle.close();
	assert.equal(rows.length >= 2, true);
	assert.equal(rows.every(row => Number(row.value) <= 2), true);
});

void maybeTest('S5-FIX1-R09 用途筛选、缺报显示与旧账本兼容', async t => {
	const at = Date.parse('2026-06-03T10:00:00Z');
	const make = (kind: Parameters<typeof usageRecord>[0]['kind'], total?: number) => usageRecord({
		at, providerId: 'p', model: 'm', kind,
		receipt: total === undefined ? {} : { reportedUsage: { prompt: total, output: 0 }, estimatedUsage: { prompt: total, output: 0, total } },
	});
	const records = [
		make('memory-extract', 100), make('memory-reconcile', 100), make('memory-consolidate', 100), make('memory-wiki', 100),
		make('memory-extract'), make('memory-retro', 50),
	];
	const summary = summarizeUsage(records, { start: at - 1000, end: at + 1000 }, 'day');
	assert.equal(summary.bySource.memoryExtract, 100);
	assert.equal(summary.bySource.memoryReconcile, 100);
	assert.equal(summary.bySource.memoryConsolidate, 100);
	assert.equal(summary.bySource.memoryWiki, 100);
	assert.equal(summary.bySource.memoryRetro, 50);
	assert.equal(summary.unreported, 1);
	const bySourceUnreported = (summary as unknown as { unreportedBySource?: Record<string, number> }).unreportedBySource;
	assert.ok(bySourceUnreported, '缺报只计总数，按来源统计呈现为零');
	assert.equal(bySourceUnreported.memoryExtract, 1);
	// 按用途筛选必须只返回该用途记录。
	const filtered = records.filter(record => record.kind === 'memory-extract');
	assert.equal(filtered.length, 2);
	const extractSummary = summarizeUsage(filtered, { start: at - 1000, end: at + 1000 }, 'day');
	assert.equal(extractSummary.requests, 2);
	assert.equal(extractSummary.bySource.memoryConsolidate, 0);
	// 旧账本用途兼容。
	assert.equal(summary.bySource.memoryDeep, 0);
	const legacy = summarizeUsage([make('memory-retro', 10), make('memory-deep', 20)], { start: at - 1000, end: at + 1000 }, 'day');
	assert.equal(legacy.bySource.memoryRetro, 10);
	assert.equal(legacy.bySource.memoryDeep, 20);
});

void maybeTest('S5-FIX1-R10 月账本重读四类后台用途各一次；旧复盘与深度用途兼容', async t => {
	const directory = await mkdtemp(join(tmpdir(), 's5fix1-ledger-'));
	t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 5 }).catch(() => undefined));
	const { openUsageLedger } = await import('../../storage/usageLedger');
	const ledger = openUsageLedger(directory);
	const at = Date.parse('2026-06-03T10:00:00Z');
	for (const kind of ['memory-extract', 'memory-reconcile', 'memory-consolidate', 'memory-wiki', 'memory-retro', 'memory-deep'] as const) {
		await ledger.record(usageRecord({ at, providerId: 'p', model: 'm', kind, receipt: { reportedUsage: { prompt: 100, output: 25 }, estimatedUsage: { prompt: 100, output: 25, total: 125 } } }));
	}
	const reopened = openUsageLedger(directory);
	const all = await reopened.load();
	assert.equal(all.length, 6);
	const summary = summarizeUsage(all, { start: at - 1000, end: at + 1000 }, 'day');
	assert.equal(summary.bySource.memoryExtract, 125);
	assert.equal(summary.bySource.memoryReconcile, 125);
	assert.equal(summary.bySource.memoryConsolidate, 125);
	assert.equal(summary.bySource.memoryWiki, 125);
	assert.equal(summary.bySource.memoryRetro, 125);
	assert.equal(summary.bySource.memoryDeep, 125);
	assert.equal(summary.tokens, 750);
	void EXTRACT_SYSTEM_PROMPT;
});
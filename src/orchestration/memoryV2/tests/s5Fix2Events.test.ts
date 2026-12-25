import '../../../ui/tests/domWindow';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { setTimeout } from 'node:timers';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { makeService, ownerContext, tempVault, conversationStore, startEntry, messagesEntry, finishEntry, ordinaryMessages, TEST_OWNER, TEST_DEVICE } from './fixtures';
import { BELIEF, R, CHAT, ADDRESS, response, harness, commitTask, waitFor, openDb } from './s5Fix2Harness';
import { withBackgroundCommitObserver } from '../backgroundOps';
import { captureTaskGrant } from '../capture';
import type { MemoryV2Context } from '../types';
import { mockModalHost } from '../../../interaction/tests/modalHost';
import { fixture } from '../../../runtime/tests/agentFixture';
import { normalizeSettings } from '../../settings/defaults';
import { createConversationStore } from '../../storage/conversationStore';

/** S5-FIX2 组 1：可恢复事件交接、临时读取失败保留、长请求期间重复提交调度、真实装配落盘内登记。 */

const CHILD_FLAG = 'SCRIBE_S5FIX2_EVENTS_CHILD';

/** 子进程场景：真实存储与真实落盘观察器执行到指定边界后直接退出，留下真实磁盘状态。 */
async function runChildScenario(vault: string, scenario: string): Promise<void> {
	const { createMemoryV2Service } = await import('../service');
	const raw = conversationStore(vault);
	const service = createMemoryV2Service({
		vaultRoot: vault, ownerContext: TEST_OWNER, deviceBinding: TEST_DEVICE, conversations: raw,
		authorizeSource: () => ({ allowed: true }),
		background: {
			resolveExtractReceiver: () => R, resolveConsolidateReceiver: () => R,
			send: async request => {
				await request.beforeSend?.(ADDRESS);
				await request.onDispatch?.(ADDRESS, 0);
				return response(JSON.stringify({ candidates: [BELIEF] }));
			},
		},
	});
	await service.updateLibrarySettings({ actor: TEST_OWNER }, { masterEnabled: true, extractEnabled: true, extractAuthorized: true });
	const grant = await captureTaskGrant(service, {
		ownerContext: TEST_OWNER,
		request: { conversationId: 'conv-child', instruction: '以后周报先列风险，再列进展。', refs: [], workspace: { mode: 'vault', path: vault } } as never,
		capturedBy: 'submit', recipient: CHAT, extractRecipient: R, workspace: { mode: 'vault', path: vault }, taskId: 'task-child',
	});
	const persistIntent = (service as unknown as { backgroundPersistIntent?: (id: string, entries: readonly unknown[]) => (() => void) | undefined }).backgroundPersistIntent;
	const store = scenario === 'pre-observer'
		// 模拟“会话存储完成写入、后台观察器尚未接到通知”：通知边界到达即退出，登记尚未发生。
		? withBackgroundCommitObserver(raw, {
			notifyCommitted: () => process.exit(0),
			notifyConversationDeleted: () => {},
			flush: async () => {},
			...(persistIntent ? { persistIntent } : {}),
		} as never)
		: withBackgroundCommitObserver(raw, {
			notifyCommitted: (id: string, entries: readonly unknown[]) => service.backgroundNotifyCommitted(id, entries),
			notifyConversationDeleted: (id: string) => service.backgroundNotifyConversationDeleted(id),
			flush: () => service.backgroundFlush(),
			...(persistIntent ? { persistIntent } : {}),
		} as never);
	await store.append('conv-child', [
		startEntry('conv-child', 'task-child', '以后周报先列风险，再列进展。', { workspace: { mode: 'vault', path: vault }, memoryV2Grant: grant } as never),
		messagesEntry('task-child', ordinaryMessages('以后周报先列风险，再列进展。')),
		finishEntry('task-child', 'done'),
	]);
	await service.backgroundFlush();
	process.exit(0);
}

if (process.env[CHILD_FLAG]) {
	void runChildScenario(process.env[CHILD_FLAG], process.env.SCENARIO ?? 'pre-observer').then(() => process.exit(0), () => process.exit(1));
}

const maybeTest: typeof test = process.env[CHILD_FLAG] ? (() => undefined) as never : test;

function spawnChild(vault: string, scenario: string) {
	return spawnSync(process.execPath, [__filename], {
		env: { ...process.env, [CHILD_FLAG]: vault, SCENARIO: scenario, TMPDIR: tmpdir() },
		encoding: 'utf8', timeout: 60_000,
	});
}

void maybeTest('S5-FIX2-E01 会话落盘完成、观察器登记前进程退出：重开后事件可恢复且不丢任务', async t => {
	const vault = await tempVault(t);
	const child = spawnChild(vault, 'pre-observer');
	assert.equal(child.status, 0, '子进程未正常退出：' + (child.stderr ?? '').slice(0, 400));
	const service = makeService(t, vault, {
		conversations: conversationStore(vault), authorizeSource: () => ({ allowed: true }),
		background: {
			resolveExtractReceiver: () => R, resolveConsolidateReceiver: () => R,
			send: async request => { await request.beforeSend?.(ADDRESS); await request.onDispatch?.(ADDRESS, 0); return response(JSON.stringify({ candidates: [BELIEF] })); },
		},
	});
	await service.backgroundRecover();
	const handle = await openDb(service.dbPath);
	const events = handle.prepare('SELECT COUNT(*) AS c FROM background_events').get() as { c: number };
	handle.close();
	assert.equal(Number(events.c) >= 1, true, '落盘完成但登记前退出：事件永久丢失');
	await service.backgroundDrain();
	const ctx: MemoryV2Context = { actor: TEST_OWNER, entry: 'agent', workspace: { mode: 'vault', path: vault } };
	const records = await service.listRecords(ctx, {});
	assert.equal(records.some(record => record.summary === BELIEF.summary), true, '恢复后任务未被处理');
});

void maybeTest('S5-FIX2-E02 对照：收件箱登记后退出，重开恢复一次并生成一条记录', async t => {
	const vault = await tempVault(t);
	const child = spawnChild(vault, 'registered');
	assert.equal(child.status, 0, '子进程未正常退出：' + (child.stderr ?? '').slice(0, 400));
	const service = makeService(t, vault, {
		conversations: conversationStore(vault), authorizeSource: () => ({ allowed: true }),
		background: {
			resolveExtractReceiver: () => R, resolveConsolidateReceiver: () => R,
			send: async request => { await request.beforeSend?.(ADDRESS); await request.onDispatch?.(ADDRESS, 0); return response(JSON.stringify({ candidates: [BELIEF] })); },
		},
	});
	await service.backgroundRecover();
	await service.backgroundDrain();
	const ctx: MemoryV2Context = { actor: TEST_OWNER, entry: 'agent', workspace: { mode: 'vault', path: vault } };
	const records = await service.listRecords(ctx, {});
	assert.equal(records.filter(record => record.summary === BELIEF.summary).length, 1);
	const jobs = await service.backgroundListJobs(ownerContext());
	assert.equal(jobs.filter(job => job.kind === 'extract' && job.status === 'success').length, 1);
});

void maybeTest('S5-FIX2-E03 会话读取临时失败：事件保留可恢复状态，重试后正常处理', async t => {
	const vault = await tempVault(t);
	const raw = conversationStore(vault);
	let failOnce = true;
	const flaky = { load: async (id: string) => { if (failOnce) { failOnce = false; throw new Error('模拟临时读取失败'); } return raw.load(id); } };
	const service = makeService(t, vault, {
		conversations: flaky, authorizeSource: () => ({ allowed: true }),
		background: {
			resolveExtractReceiver: () => R, resolveConsolidateReceiver: () => R, idleDelayMs: 60_000,
			send: async request => { await request.beforeSend?.(ADDRESS); await request.onDispatch?.(ADDRESS, 0); return response(JSON.stringify({ candidates: [BELIEF] })); },
		},
	});
	await service.updateLibrarySettings(ownerContext(), { masterEnabled: true, extractEnabled: true, extractAuthorized: true });
	const grant = await captureTaskGrant(service, {
		ownerContext: TEST_OWNER,
		request: { conversationId: 'conv-flaky', instruction: '以后周报先列风险，再列进展。', refs: [], workspace: { mode: 'vault', path: vault } } as never,
		capturedBy: 'submit', recipient: CHAT, extractRecipient: R, workspace: { mode: 'vault', path: vault }, taskId: 'task-flaky',
	});
	const store = withBackgroundCommitObserver(raw, {
		notifyCommitted: (id, entries) => service.backgroundNotifyCommitted(id, entries),
		notifyConversationDeleted: id => service.backgroundNotifyConversationDeleted(id),
		flush: () => service.backgroundFlush(),
	});
	await store.append('conv-flaky', [
		startEntry('conv-flaky', 'task-flaky', '以后周报先列风险，再列进展。', { workspace: { mode: 'vault', path: vault }, memoryV2Grant: grant } as never),
		messagesEntry('task-flaky', ordinaryMessages('以后周报先列风险，再列进展。')),
		finishEntry('task-flaky', 'done'),
	]);
	await service.backgroundFlush();
	const handle = await openDb(service.dbPath);
	const pending = handle.prepare('SELECT COUNT(*) AS c FROM background_events WHERE consumed_at IS NULL').get() as { c: number };
	handle.close();
	assert.equal(Number(pending.c), 1, '临时读取失败后事件被标为已消费，重启无法恢复');
	await service.backgroundDrain();
	const ctx: MemoryV2Context = { actor: TEST_OWNER, entry: 'agent', workspace: { mode: 'vault', path: vault } };
	const records = await service.listRecords(ctx, {});
	assert.equal(records.some(record => record.summary === BELIEF.summary), true, '临时失败恢复后任务未处理');
});

void maybeTest('S5-FIX2-E04 第一项模型请求等待期间提交第二项：重叠调度后第二项仍获得处理', async t => {
	let release: (() => void) | undefined;
	const gate = new Promise<void>(resolve => { release = resolve; });
	let first = true;
	const h = await harness(t, {
		idleDelayMs: 30,
		send: async request => {
			await request.onDispatch?.(ADDRESS, 0);
			if (first) { first = false; await gate; }
			return response(JSON.stringify({ candidates: [] }));
		},
	});
	await commitTask(h, { id: 'conv-a', taskId: 'task-a', extractRecipient: R });
	await h.service.backgroundFlush();
	const draining = h.service.backgroundDrain();
	await waitFor(() => h.calls.length === 1);
	// 长请求等待期间提交第二项：定时处理与运行中的处理器重叠。
	await commitTask(h, { id: 'conv-b', taskId: 'task-b', instruction: '以后归档前先校验清单。', extractRecipient: R });
	await h.service.backgroundFlush();
	// 确保重叠调度在处理器仍在运行期间已经触发。
	await new Promise(resolve => setTimeout(resolve, 80));
	release!();
	await draining;
	const settled = await waitFor(async () => {
		const jobs = await h.service.backgroundListJobs(ownerContext());
		const b = jobs.find(job => job.conversationId === 'conv-b');
		return b?.status === 'success';
	}, 4000);
	assert.equal(settled, true, '重叠调度后第二项任务一直停留在排队状态');
});

void maybeTest('S5-FIX2-E05 真实服务装配：落盘内等待登记完成，无需手动 flush 即有持久事件', async t => {
	mockModalHost(t);
	const { createServices } = await import('../../../services');
	const f = await fixture(t);
	const settings = normalizeSettings(null);
	settings.memoryV2 = { runtime: 'v2' };
	settings.memory = { enabled: false };
	const store = createConversationStore(join(f.cwd, 'conversations-e05'));
	const manifest = { id: 'scribe-ai', name: 'Scribe', version: '1.2.5', minAppVersion: '1.0.0' } as never;
	const localState = {
		memoryScope: TEST_DEVICE,
		signWorkspace: (payload: string) => createHash('sha256').update('fixture-sign:' + payload).digest('hex'),
		workspaceReceipt: () => undefined, workspaceRecord: undefined,
		retrievalPreferences: () => undefined, signAutomation: () => '', isCommandApproved: () => false,
		directoryRulesTrusted: () => false, workspaceGroups: () => [],
	} as never;
	const services = createServices(f.app, settings, manifest, store, localState, join(f.cwd, 'cache-e05'),
		async () => {}, {} as never, async () => {}, async () => {});
	t.after(() => { void services.memoryV2?.dispose(); });
	assert.ok(services.memoryV2);
	// 不预先打开记忆库、不手动 flush：落盘观察器必须在本轮落盘内完成持久登记。
	const productStore = services.orchestration.conversations;
	await productStore.append('conv-e05', [
		startEntry('conv-e05', 'task-e05', '以后周报先列风险，再列进展。', { workspace: { mode: 'vault', path: f.cwd } }),
		messagesEntry('task-e05', ordinaryMessages('以后周报先列风险，再列进展。')),
		finishEntry('task-e05', 'done'),
	]);
	const handle = await openDb(services.memoryV2.dbPath);
	const events = handle.prepare('SELECT COUNT(*) AS c FROM background_events').get() as { c: number };
	handle.close();
	assert.equal(Number(events.c) >= 1, true, '真实装配未传入落盘内等待登记，事件登记落在本轮落盘之外');
});
import assert from 'node:assert/strict';
import test from 'node:test';
import { tempVault, TEST_DEVICE } from './fixtures';
import type { ConversationStore } from '../../../types';
import { createMemoryV2Service } from '../service';
import { withBackgroundCommitObserver } from '../backgroundOps';
import { captureTaskGrant } from '../capture';
import {
	harness3, commitTask3, makeService, ownerContext, conversationStore, startEntry, messagesEntry, ordinaryMessages,
	TEST_OWNER, R, CHAT, ADDRESS, BELIEF, response, waitFor, openDb, runChildProcess, childPayload,
} from './s5Fix3Harness';

/** S5-FIX3 组 1：完成事件登记的可恢复会话提交交接。
 *  覆盖冷库（数据库尚未打开）、热库、进程中断与提前消费四种情况；成功任务最终只处理一次，不遍历旧会话补救。 */

const CHILD = process.env.SCRIBE_FIX3_CHILD;

interface ChildOptions { vault: string; mode: string }

/** 子进程分支：按真实产品接线落盘，并在指定时刻结束进程，模拟真实中断。 */
async function childMain(options: ChildOptions): Promise<void> {
	const { vault, mode } = options;
	const raw = conversationStore(vault);
	const first = createMemoryV2Service({ vaultRoot: vault, ownerContext: TEST_OWNER, deviceBinding: TEST_DEVICE, conversations: raw, authorizeSource: () => ({ allowed: true }),
		background: { resolveExtractReceiver: () => R, resolveConsolidateReceiver: () => R, idleDelayMs: 60_000 },
	});
	const instruction = '以后周报先列风险，再列进展。';
	const request = { conversationId: 'conv-child', instruction, refs: [], workspace: { mode: 'vault' as const, path: vault } };
	await first.updateLibrarySettings(ownerContext(), { masterEnabled: true, extractEnabled: true, extractAuthorized: true });
	const grant = await captureTaskGrant(first, {
		ownerContext: TEST_OWNER, request, capturedBy: 'submit', recipient: CHAT,
		workspace: { mode: 'vault', path: vault }, taskId: 'task-child', extractRecipient: R,
	});
	assert.equal(grant?.purposes['auto-extract']?.decision, 'allowed');
	const entries = [
		startEntry('conv-child', 'task-child', instruction, { ...request, memoryV2Grant: grant }),
		messagesEntry('task-child', ordinaryMessages(instruction)),
		{ type: 'finish' as const, taskId: 'task-child', status: 'done' as const, turn: 1, finishedAt: Date.parse('2026-06-03T10:00:00Z') },
	];
	if (mode === 'normal-exit') {
		const store = withBackgroundCommitObserver(raw, {
			notifyCommitted: (id, e) => first.backgroundNotifyCommitted(id, e),
			notifyConversationDeleted: id => first.backgroundNotifyConversationDeleted(id),
			flush: () => first.backgroundFlush(),
			persistIntent: (id, e) => first.backgroundPersistIntent(id, e),
		});
		await store.append('conv-child', entries);
		await first.dispose();
		return;
	}
	// 重新构造服务：数据库尚未打开（冷库）或已打开（热库），落盘完成后立即结束进程。
	await first.dispose();
	const second = createMemoryV2Service({ vaultRoot: vault, ownerContext: TEST_OWNER, deviceBinding: TEST_DEVICE, conversations: raw, authorizeSource: () => ({ allowed: true }),
		background: { resolveExtractReceiver: () => R, resolveConsolidateReceiver: () => R, idleDelayMs: 60_000 },
	});
	if (mode === 'warm-exit') await second.status();
	const dying: ConversationStore = {
		...raw,
		async append(id, e, consumption) {
			await raw.append(id, e, consumption);
			// 会话已真实落盘，通知尚未发出：进程在此结束。
			process.exit(0);
		},
	};
	const store = withBackgroundCommitObserver(dying, {
		notifyCommitted: (id, e) => second.backgroundNotifyCommitted(id, e),
		notifyConversationDeleted: id => second.backgroundNotifyConversationDeleted(id),
		flush: () => second.backgroundFlush(),
		persistIntent: (id, e) => second.backgroundPersistIntent(id, e),
	});
	await store.append('conv-child', entries);
}

async function registerTests(): Promise<void> {
	void test('S5-FIX3-E01 冷库：授权后重新构造服务、数据库尚未打开，会话写完通知前进程结束，重启仍须处理一次', async t => {
		const vault = await tempVault(t);
		const child = runChildProcess(__filename, 'cold-exit', { vault });
		assert.equal(child.code, 0, '子进程未按预期结束：' + child.stderr.slice(0, 400));
		let calls = 0;
		const service = makeService(t, vault, {
			conversations: conversationStore(vault), authorizeSource: () => ({ allowed: true }),
			background: {
				resolveExtractReceiver: () => R, resolveConsolidateReceiver: () => R, idleDelayMs: 60_000,
				send: async request => { calls++; await request.beforeSend?.(ADDRESS); await request.onDispatch?.(ADDRESS, 0); return response(JSON.stringify({ candidates: [BELIEF] })); },
			},
		});
		const recovered = await service.backgroundRecover();
		await service.backgroundDrain();
		const handle = await openDb(service.dbPath);
		const events = Number((handle.prepare('SELECT COUNT(*) AS c FROM background_events').get() as { c: number }).c);
		const consumed = Number((handle.prepare('SELECT COUNT(*) AS c FROM background_events WHERE consumed_at IS NOT NULL').get() as { c: number }).c);
		handle.close();
		const ctx = { actor: TEST_OWNER, entry: 'agent' as const, workspace: { mode: 'vault' as const, path: vault } };
		const records = await service.listRecords(ctx, {});
		t.diagnostic(JSON.stringify((await service.backgroundListJobs(ctx)).map(j => [j.kind, j.status, j.error])));
		t.diagnostic('S5-FIX3-E01 冷库中断: ' + JSON.stringify({ recovered: recovered.recovered, events, consumed, calls, records: records.length }));
		assert.equal(events >= 1, true, '冷库中断后完成事件零条，任务永久丢失');
		assert.equal(calls, 1, '冷库中断后模型调用次数不为一次');
		assert.equal(records.filter(record => record.summary === BELIEF.summary).length, 1, '成功任务未被处理一次');
	});

	void test('S5-FIX3-E02 热库：数据库已打开，会话写完通知前进程结束，重启恢复一次通过', async t => {
		const vault = await tempVault(t);
		const child = runChildProcess(__filename, 'warm-exit', { vault });
		assert.equal(child.code, 0, '子进程未按预期结束：' + child.stderr.slice(0, 400));
		let calls = 0;
		const service = makeService(t, vault, {
			conversations: conversationStore(vault), authorizeSource: () => ({ allowed: true }),
			background: {
				resolveExtractReceiver: () => R, resolveConsolidateReceiver: () => R, idleDelayMs: 60_000,
				send: async request => { calls++; await request.beforeSend?.(ADDRESS); await request.onDispatch?.(ADDRESS, 0); return response(JSON.stringify({ candidates: [BELIEF] })); },
			},
		});
		await service.backgroundRecover();
		await service.backgroundDrain();
		const ctx = { actor: TEST_OWNER, entry: 'agent' as const, workspace: { mode: 'vault' as const, path: vault } };
		const records = await service.listRecords(ctx, {});
		t.diagnostic(JSON.stringify((await service.backgroundListJobs(ctx)).map(j => [j.kind, j.status, j.error])));
		t.diagnostic('S5-FIX3-E02 热库中断: ' + JSON.stringify({ calls, records: records.length }));
		assert.equal(calls, 1);
		assert.equal(records.filter(record => record.summary === BELIEF.summary).length, 1);
	});

	void test('S5-FIX3-E03 正常登记后进程结束：重启恢复只处理一次，不重复提取', async t => {
		const vault = await tempVault(t);
		const child = runChildProcess(__filename, 'normal-exit', { vault });
		assert.equal(child.code, 0, '子进程未按预期结束：' + child.stderr.slice(0, 400));
		let calls = 0;
		const service = makeService(t, vault, {
			conversations: conversationStore(vault), authorizeSource: () => ({ allowed: true }),
			background: {
				resolveExtractReceiver: () => R, resolveConsolidateReceiver: () => R, idleDelayMs: 60_000,
				send: async request => { calls++; await request.beforeSend?.(ADDRESS); await request.onDispatch?.(ADDRESS, 0); return response(JSON.stringify({ candidates: [BELIEF] })); },
			},
		});
		await service.backgroundRecover();
		await service.backgroundDrain();
		await service.backgroundRecover();
		await service.backgroundDrain();
		const ctx = { actor: TEST_OWNER, entry: 'agent' as const, workspace: { mode: 'vault' as const, path: vault } };
		const records = await service.listRecords(ctx, {});
		t.diagnostic(JSON.stringify((await service.backgroundListJobs(ctx)).map(j => [j.kind, j.status, j.error])));
		t.diagnostic('S5-FIX3-E03 正常登记中断: ' + JSON.stringify({ calls, records: records.length }));
		assert.equal(calls, 1, '重启后重复提取');
		assert.equal(records.filter(record => record.summary === BELIEF.summary).length, 1);
	});

	void test('S5-FIX3-E04 已登记完成意图、会话尚未写完时另一轮恢复先读取：不得提前消费，真正完成后仍须处理', async t => {
		const h = await harness3(t, {
			send: async request => { await request.onDispatch?.(ADDRESS, 0); return response(JSON.stringify({ candidates: [BELIEF] })); },
		});
		const id = 'conv-intent';
		const taskId = 'task-intent';
		const instruction = '以后周报先列风险，再列进展。';
		const request = { conversationId: id, instruction, refs: [], workspace: { mode: 'vault' as const, path: h.vault } };
		const grant = await captureTaskGrant(h.service, {
			ownerContext: TEST_OWNER, request, capturedBy: 'submit', recipient: CHAT,
			workspace: { mode: 'vault', path: h.vault }, taskId, extractRecipient: R,
		});
		let release: (() => void) | undefined;
		const gate = new Promise<void>(resolve => { release = resolve; });
		// 真实产品落盘路径：落盘前登记意图，落盘期间另一进程/实例先执行恢复。
		const slow: ConversationStore = { ...h.raw, async append(cid, entries, consumption) { await gate; return h.raw.append(cid, entries, consumption); } };
		const store = withBackgroundCommitObserver(slow, {
			notifyCommitted: (cid, entries) => h.service.backgroundNotifyCommitted(cid, entries),
			notifyConversationDeleted: cid => h.service.backgroundNotifyConversationDeleted(cid),
			flush: () => h.service.backgroundFlush(),
			persistIntent: (cid, entries) => h.service.backgroundPersistIntent(cid, entries),
		});
		const appending = store.append(id, [
			startEntry(id, taskId, instruction, { ...request, memoryV2Grant: grant }),
			messagesEntry(taskId, ordinaryMessages(instruction)),
			{ type: 'finish', taskId, status: 'done', turn: 1, finishedAt: Date.parse('2026-06-03T10:00:00Z') },
		]);
		const handle = await openDb(h.service.dbPath);
		handle.close();
		const registered = await waitFor(async () => {
			const probe = await openDb(h.service.dbPath);
			const row = probe.prepare('SELECT COUNT(*) AS c FROM background_events').get() as { c: number };
			probe.close();
			return Number(row.c) >= 1;
		});
		const other = makeService(t, h.vault, {
			conversations: conversationStore(h.vault), authorizeSource: () => ({ allowed: true }),
			background: { resolveExtractReceiver: () => R, resolveConsolidateReceiver: () => R, idleDelayMs: 60_000 },
		});
		try {
			assert.equal(registered, true);
			await other.backgroundRecover();
			await other.backgroundDrain();
			assert.equal(h.dispatches, 0);
		} finally {
			release!();
		}
		await appending;
		await h.service.backgroundFlush();
		await h.service.backgroundDrain();
		await other.backgroundDrain();
		const records = await h.service.listRecords(h.ctx, {});
		const probe = await openDb(h.service.dbPath);
		const pending = Number((probe.prepare('SELECT COUNT(*) AS c FROM background_events WHERE consumed_at IS NULL').get() as { c: number }).c);
		probe.close();
		t.diagnostic('S5-FIX3-E04 提前消费: ' + JSON.stringify({ records: records.length, pendingEvents: pending, dispatches: h.dispatches }));
		assert.equal(records.filter(record => record.summary === BELIEF.summary).length, 1, '未完成任务被提前消费后真正完成仍无待办');
		assert.equal(h.dispatches, 1, '成功任务被处理多次或零次');
	});

	void test('S5-FIX3-E05 长请求期间追加任务与临时读取故障：恢复后仍只处理一次', async t => {
		let release!: () => void;
		const gate = new Promise<void>(resolve => { release = resolve; });
		const archiveRule = { ...BELIEF, subject: '归档', topic: '归档', when: '归档',
			quote: '以后归档前先校验清单。', summary: '归档前先校验清单。' };
		const h = await harness3(t, {
			idleDelayMs: 30,
			send: async (request, ctx) => {
				await request.onDispatch?.(ADDRESS, 0);
				const first = ctx.dispatches === 1;
				if (first) await gate;
				return response(JSON.stringify({ candidates: [first ? BELIEF : archiveRule] }));
			},
		});
		const load = h.raw.load.bind(h.raw);
		let failures = 0;
		h.raw.load = async (id, ...args) => {
			if (id === 'conv-e5b' && failures === 0) {
				failures++;
				throw new Error('虚构的临时会话读取失败');
			}
			return load(id, ...args);
		};
		await commitTask3(h, { id: 'conv-e5a', taskId: 'task-e5a', extractRecipient: R });
		const draining = h.service.backgroundDrain();
		try {
			assert.equal(await waitFor(() => h.dispatches === 1), true);
			await commitTask3(h, { id: 'conv-e5b', taskId: 'task-e5b', instruction: archiveRule.quote, extractRecipient: R });
			await h.service.backgroundFlush();
			assert.equal(failures, 1);
		} finally {
			release();
			await draining;
		}
		assert.equal(await waitFor(async () => (await h.service.backgroundListJobs(ownerContext()))
			.some(j => j.conversationId === 'conv-e5b' && j.status === 'success')), true);
		await h.service.backgroundRecover();
		await h.service.backgroundDrain();
		const records = await h.service.listRecords(h.ctx, {});
		t.diagnostic('S5-FIX3-E05 追加任务 ' + JSON.stringify({ records: records.length, dispatches: h.dispatches, failures }));
		assert.equal(h.dispatches, 2);
		assert.deepEqual(records.map(r => r.summary).sort(), [BELIEF.summary, archiveRule.summary].sort());
	});
}

if (CHILD) {
	void childMain({ vault: String(childPayload().vault), mode: CHILD }).then(() => process.exit(0), error => { console.error(String(error)); process.exit(1); });
} else {
	void registerTests();
}

import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { createProvider } from '@earendil-works/pi-ai';
import * as openAI from '@earendil-works/pi-ai/api/openai-completions';
import { createModelService } from '../../../communication/providers';
import { nodeFetch } from '../../../communication/nodeFetch';
import type { CredentialStore, Transport, ModelRequest } from '../../../types';
import { openUsageLedger, usageRecord } from '../../storage/usageLedger';
import { ownerContext, TEST_OWNER, tempVault, conversationStore, makeService } from './fixtures';
import { CHAT, BELIEF, quotaCounts, openDb } from './s5Fix2Harness';
import { EXTRACT_SYSTEM_PROMPT, RECONCILE_SYSTEM_PROMPT, DREAM_SYSTEM_PROMPT } from '../backgroundContract';
import type { MemoryV2RecipientBinding } from '../types';

/** S5-FIX2 组 2/6/16 真实通信联调：真实会话任务 + 真实模型协议适配器 + 虚构本机模拟接收方。
 *  四类后台请求实际自动发出；实际通信次数、月账本与日月额度三方核对；记录最终序列化体积与数据库前后变化。 */

interface WireRecord { url: string; bytes: number; body: Record<string, unknown> }

void test('S5-FIX2-X01 四类后台请求经真实适配器实际收发：账本、日额度、月额度与实际通信次数一致', async t => {
	const wire: WireRecord[] = [];
	const server = http.createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on('data', chunk => chunks.push(chunk as Buffer));
		req.on('end', () => {
			const raw = Buffer.concat(chunks);
			const body = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
			wire.push({ url: req.url ?? '', bytes: raw.length, body });
			const messages = body.messages as { role: string; content: string }[];
			const system = messages.find(message => message.role === 'system')?.content ?? '';
			const user = messages.find(message => message.role === 'user')?.content ?? '';
			const payload = JSON.parse(user.slice('本次输入（只读 JSON）\n'.length)) as Record<string, unknown>;
			let content: string;
			if (system === EXTRACT_SYSTEM_PROMPT) {
				const evidence = (payload as { evidence: { kind: string; text: string }[] }).evidence;
				const first = evidence.find(item => item.kind === 'user')!;
				content = JSON.stringify({ candidates: [{ ...BELIEF, summary: first.text.replace(/^以后/u, ''), quote: first.text }] });
			} else if (system === RECONCILE_SYSTEM_PROMPT) {
				const current = (payload as { current: { id: string; v: number }[] }).current;
				content = JSON.stringify({ action: 'parallel', target: { id: current[0]!.id, v: current[0]!.v }, refs: ['U1'], reason: '条件不同可并存。' });
			} else if (system === DREAM_SYSTEM_PROMPT) {
				content = JSON.stringify({ proposals: [] });
			} else {
				const items = (payload as { items: { id: string; text: string }[] }).items;
				content = JSON.stringify({ summary: [{ text: items[0]!.text, ids: [items[0]!.id] }], timeline: [], links: [items[0]!.id], gaps: [] });
			}
			res.writeHead(200, { 'content-type': 'text/event-stream' });
			const chunk = { id: 'cmpl-fixture', object: 'chat.completion.chunk', created: 1, model: 'bg-model' };
			res.write(`data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: 'stop' }] })}\n\n`);
			res.end(`data: ${JSON.stringify({ ...chunk, choices: [], usage: { prompt_tokens: 120, completion_tokens: 5, total_tokens: 125 } })}\n\ndata: [DONE]\n\n`);
		});
	});
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
	const port = (server.address() as AddressInfo).port;
	const baseUrl = `http://127.0.0.1:${port}/v1`;
	const receiver: MemoryV2RecipientBinding = { providerId: 'test-bg', model: 'bg-model', protocol: 'openai-completions', baseUrl, fingerprint: 'fp-fixture' };
	const provider = createProvider({
		id: 'test-bg', name: 'test-bg', baseUrl,
		auth: { apiKey: { name: 'Fixture key', resolve: async ({ credential }) => ({ auth: { apiKey: credential?.key } }) } },
		models: [{ id: 'bg-model', name: 'BG model', provider: 'test-bg', baseUrl, api: 'openai-completions', reasoning: false, input: ['text'], cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 4096, compat: { maxTokensField: 'max_tokens' } }],
		api: openAI,
	});
	const credentials: CredentialStore = {
		read: async () => ({ type: 'api_key', key: 'fixture-key' }),
		readSecret: async () => ({ type: 'api_key', key: 'fixture-key' }),
		list: async () => [],
		modify: async (_provider, fn) => fn({ type: 'api_key', key: 'fixture-key' }),
		delete: async () => {},
	};
	const transport: Transport = { fetch: nodeFetch, configure: () => {}, logs: () => [] };
	const models = createModelService(credentials, transport, { additionalProviders: [provider] });
	const ledgerDir = await mkdtemp(join(tmpdir(), 's5fix2-ledger-'));
	t.after(() => rm(ledgerDir, { recursive: true, force: true, maxRetries: 5 }).catch(() => undefined));
	const ledger = openUsageLedger(ledgerDir);
	const vault = await tempVault(t);
	const raw = conversationStore(vault);
	// 真实模型协议适配器作为后台发送通道；接收方为本机虚构 HTTP 服务器。
	// 用量回调随流式进度多次触发；月账本按每次实际通信记一条，按请求标识去重。
	const ledgerRecorded = new Set<string>();
	const ledgerWrites: Promise<unknown>[] = [];
	const real = makeService(t, vault, {
		conversations: raw, authorizeSource: () => ({ allowed: true }),
		background: {
			resolveExtractReceiver: () => receiver, resolveConsolidateReceiver: () => receiver,
			idleDelayMs: 60_000,
			send: (request: ModelRequest, onUsage) => models.send(request, receipt => {
				const requestId = request.requestCapture?.requestId ?? '';
				if (requestId && !ledgerRecorded.has(requestId)) {
					ledgerRecorded.add(requestId);
					ledgerWrites.push(ledger.record(usageRecord({ at: Date.now(), providerId: request.providerId, model: request.model, kind: request.usageKind ?? 'memory-extract', receipt })));
				}
				onUsage?.(receipt);
			}),
		},
	});
	await real.updateLibrarySettings(ownerContext(), { masterEnabled: true, extractEnabled: true, extractAuthorized: true, consolidateEnabled: true, consolidateAuthorized: true });
	const ctx = { actor: TEST_OWNER, entry: 'agent' as const, workspace: { mode: 'vault' as const, path: vault } };
	const handleBefore = await openDb(real.dbPath);
	const recordsBefore = Number((handleBefore.prepare('SELECT COUNT(*) AS c FROM records').get() as { c: number }).c);
	handleBefore.close();
	// 两个真实会话任务：提取两次，第二次触发裁决一次。
	const grantA = await real.captureGrant(ctx, {
		request: { conversationId: 'conv-xa', instruction: '以后周报先列风险，再列进展。', refs: [] },
		entry: 'agent', capturedBy: 'submit', recipient: CHAT, extractRecipient: receiver, consolidateRecipient: receiver,
		workspace: { mode: 'vault', path: vault }, taskId: 'task-xa',
	});
	await raw.append('conv-xa', [
		{ type: 'start', task: { id: 'task-xa', status: 'pending', createdAt: 1, updatedAt: 1, request: { conversationId: 'conv-xa', instruction: '以后周报先列风险，再列进展。', refs: [], workspace: { mode: 'vault', path: vault }, memoryV2Grant: grantA } }, model: { providerId: 'chat', model: 'chat-model' } } as never,
		{ type: 'messages', taskId: 'task-xa', messages: [
			{ role: 'user', content: '以后周报先列风险，再列进展。' },
			{ role: 'assistant', content: '', toolCalls: [{ id: 'call-1', name: 'Bash', input: { command: 'npm test' } }] },
			{ role: 'tool', toolCallId: 'call-1', toolName: 'Bash', content: '9 tests passed', isError: false, shellStatus: 'success' },
			{ role: 'assistant', content: '已完成。' },
		] },
		{ type: 'finish', taskId: 'task-xa', status: 'done', turn: 1, finishedAt: Date.parse('2026-06-03T10:00:00Z') },
	]);
	real.backgroundNotifyCommitted('conv-xa', [{ type: 'finish', taskId: 'task-xa', status: 'done', finishedAt: Date.parse('2026-06-03T10:00:00Z') }]);
	await real.backgroundFlush();
	await real.backgroundDrain();
	const grantB = await real.captureGrant(ctx, {
		request: { conversationId: 'conv-xb', instruction: '以后外发周报只列风险。', refs: [] },
		entry: 'agent', capturedBy: 'submit', recipient: CHAT, extractRecipient: receiver, consolidateRecipient: receiver,
		workspace: { mode: 'vault', path: vault }, taskId: 'task-xb',
	});
	await raw.append('conv-xb', [
		{ type: 'start', task: { id: 'task-xb', status: 'pending', createdAt: 1, updatedAt: 1, request: { conversationId: 'conv-xb', instruction: '以后外发周报只列风险。', refs: [], workspace: { mode: 'vault', path: vault }, memoryV2Grant: grantB } }, model: { providerId: 'chat', model: 'chat-model' } } as never,
		{ type: 'messages', taskId: 'task-xb', messages: [
			{ role: 'user', content: '以后外发周报只列风险。' },
			{ role: 'assistant', content: '已完成。' },
		] },
		{ type: 'finish', taskId: 'task-xb', status: 'done', turn: 1, finishedAt: Date.parse('2026-06-08T10:00:00Z') },
	]);
	real.backgroundNotifyCommitted('conv-xb', [{ type: 'finish', taskId: 'task-xb', status: 'done', finishedAt: Date.parse('2026-06-08T10:00:00Z') }]);
	await real.backgroundFlush();
	await real.backgroundDrain();
	// 整理与主题各一次。
	await real.backgroundEnqueueConsolidation(ctx, { scopeType: 'workspace', topic: '周报' });
	await real.backgroundDrain();
	// 实际通信次数：四类后台请求都必须真实发出；增量维护可能产生额外轮次，按实际通信核对。
	assert.equal(wire.length >= 4, true, `四类后台请求应实际发出，实际 ${wire.length} 次`);
	for (const record of wire) {
		const messages = record.body.messages as { role: string }[];
		assert.equal(messages.length, 2, '独立请求必须恰为两段消息');
		assert.equal(messages[0]!.role, 'system');
		assert.equal(messages[1]!.role, 'user');
		assert.equal(record.body.temperature, 0);
		assert.equal(record.body.max_tokens, 1500);
		assert.equal(record.body.tools === undefined || (Array.isArray(record.body.tools) && (record.body.tools as unknown[]).length === 0), true, '独立请求不得携带工具');
	}
	// 月账本重读：每条实际通信各记一次（先等待异步账本写入落盘，避免高负载下读取早于写入）。
	await Promise.all(ledgerWrites);
	const ledgerRecords = await ledger.load();
	assert.equal(ledgerRecords.length, wire.length, `月账本 ${ledgerRecords.length} 条与实际通信 ${wire.length} 次不一致`);
	const kinds = new Set(ledgerRecords.map(record => record.kind));
	assert.deepEqual([...kinds].sort(), ['memory-consolidate', 'memory-extract', 'memory-reconcile', 'memory-wiki']);
	// 日月额度三方核对：额度计数必须等于实际通信次数与账本条数。
	const counts = await quotaCounts(real.dbPath);
	assert.equal(counts.day, wire.length, `日额度 ${counts.day} 与实际通信 ${wire.length} 不一致`);
	assert.equal(counts.month, wire.length, `月额度 ${counts.month} 与实际通信 ${wire.length} 不一致`);
	// 数据库前后变化。
	const handleAfter = await openDb(real.dbPath);
	const recordsAfter = Number((handleAfter.prepare('SELECT COUNT(*) AS c FROM records').get() as { c: number }).c);
	const jobs = handleAfter.prepare("SELECT kind, status FROM background_jobs WHERE status = 'success'").all() as { kind: string; status: string }[];
	handleAfter.close();
	assert.equal(recordsAfter - recordsBefore, 2, '两次提取应写入两条有效记录');
	assert.equal(jobs.some(job => job.kind === 'extract'), true);
	assert.equal(jobs.some(job => job.kind === 'dream'), true);
	assert.equal(jobs.some(job => job.kind === 'wiki'), true);
	const records = await real.listRecords(ctx, {});
	assert.equal(records.some(record => record.summary === '周报先列风险，再列进展。'), true);
	assert.equal(records.some(record => record.summary === '外发周报只列风险。'), true);
	// 脱敏证据：最终序列化体积、账本与额度三方数值。
	t.diagnostic('S5-FIX2-X01 三方核对: ' + JSON.stringify({
		wireBytes: wire.map(record => record.bytes),
		ledgerCount: ledgerRecords.length,
		quotaDay: counts.day, quotaMonth: counts.month,
		recordsBefore, recordsAfter,
		jobs: jobs.map(job => job.kind + ':' + job.status),
	}));
});
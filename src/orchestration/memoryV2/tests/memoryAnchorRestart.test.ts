import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import type { Message, ModelRequest, RunContext, SavedRun } from '../../../types';
import { createContextBuilder, inputBytes, taskMessage } from '../../context/contextBuilder';
import { conversationHistory } from '../../context/conversationHistory';
import { createRunPromptContext, type PromptCheckpoint } from '../../context/promptContext';
import { isSavedContextDelivery, type SavedContextDelivery } from '../../context/contextDelivery';
import { promptText } from '../../context/promptXml';
import { createReadDelivery } from '../../../runtime/readDelivery';
import { ask, fixture, restart, scripted } from '../../../runtime/tests/deliveryFixture';
import { createConversationStore } from '../../storage/conversationStore';
import { finishEntry, messagesEntry, startEntry, tempVault } from './fixtures';

const instruction = '继续处理迁移问题';
const recipient = 'old-recipient';
const binding = 'a'.repeat(64);
const token = '<!--scribe-memory-recall:00000000-0000-4000-8000-000000000000-->';
const refs = [{
	id: 'legacy-entry-private', version: 1, fileHash: 'b'.repeat(64),
	category: 'experience' as const, scope: { kind: 'workspace' as const, workspaceId: 'ws-' + 'c'.repeat(32) },
}];

function harness(memoryRecords: readonly SavedContextDelivery[], history: Message[],
	writes: SavedContextDelivery[], taskId: string) {
	const workspace = '/vault';
	const task = { id: taskId, status: 'running' as const, createdAt: 0, updatedAt: 0,
		request: { conversationId: 'conv-anchor', instruction, refs: [], workspace: { mode: 'vault' as const, path: workspace } } };
	const ctx = {
		cwd: workspace, vaultRoot: workspace, model: { providerId: 'test', model: 'model-a' },
		task, observer: {},
		permissions: { canRead: () => false, canWrite: () => false, canCallTool: () => false, canSendOutbound: () => true },
		signal: new AbortController().signal, readFiles: new Map(), readDelivery: createReadDelivery(),
		history, historySources: new Map(history.map((message, messageIndex) =>
			[message, { source: { taskId: 'task-a1', messageIndex }, original: message }])),
		delivered: { saved: new Map(memoryRecords.length ? [['task-a1', memoryRecords] as const] : []),
			record: async (pending: SavedContextDelivery[]) => { writes.push(...pending); } },
	} as unknown as RunContext;
	return { ctx, builder: createContextBuilder({ all: () => [], find: () => undefined }) };
}

function assertIsolated(request: ModelRequest) {
	assert.doesNotMatch(JSON.stringify(request.messages), /legacy-entry-private|scribe-memory-recall:|memory-index|先备份再回滚/u);
	assert.equal(request.messages.some(m => m.promptSections?.some(s => s.nested?.some(child => child.tag === 'memories'))), false);
}

void test('旧会话连续追问、重启、换模型和恢复旧设置都不回放提醒，损坏缓存不截断对话', async t => {
	const { app, cwd } = await fixture(t);
	const store = createConversationStore(join(cwd, 'transcripts'));
	const conversationId = 'legacy-dialog';
	const taskId = 'legacy-task';
	const anchor = { anchorKey: 'task:legacy-task:initial', refs, scores: [0.9], distilled: false };
	const legacy = { kind: 'memory' as const, after: 1, binding, anchors: [anchor] };
	await store.append(conversationId, [
		startEntry(conversationId, taskId, '旧问题', { memoryGrant: { allowed: true, recipient } }),
		messagesEntry(taskId, [{ role: 'user', content: '旧问题' }]),
		{ type: 'context-delivery', taskId, delivery: legacy },
		{ type: 'context-delivery', taskId, delivery: { ...legacy, anchors: [{ ...anchor, scores: [] }] } },
		{ type: 'context-delivery', taskId, delivery: { ...legacy, after: 50 } },
		messagesEntry(taskId, [{ role: 'assistant', content: '损坏缓存之后的旧回复' }]),
		finishEntry(taskId),
	]);

	let prefix: Message[] = [];
	for (const [model, enabled] of [['test-model', true], ['other-model', false], ['test-model', true]] as const) {
		const live = scripted(['收到。', '继续。']);
		const reopened = restart(app, {
			service: live.service,
			settings: settings => { settings.memory = { enabled }; settings.model = model; },
		});
		try {
			for (const question of [instruction, '再核对一次。']) {
				await ask(reopened.sessions, conversationId, question);
				const request = live.requests.at(-1)!;
				assertIsolated(request);
				assert.equal(request.memoryTrace, undefined);
				const stable = request.messages.filter(message => !message.transient);
				assert.ok(stable.some(message => message.content.includes('损坏缓存之后的旧回复')));
				assert.deepEqual(stable.slice(0, prefix.length), prefix);
				prefix = stable;
			}
			const { runs } = await reopened.store.load(conversationId);
			assert.deepEqual(runs[0]?.deliveries, [legacy]);
			const added = runs.slice(1).flatMap(run => run.deliveries ?? []);
			assert.equal(added.some(record => record.kind === 'memory' || record.kind === 'memory-receipts'), false);
		} finally {
			reopened.sessions.dispose();
		}
	}
});

void test('完整和精简旧引用在会话重启、紧张预算试组装和再次发送时均不回放，旧工具回执保留配对', async t => {
	const directory = join(await tempVault(t), 'transcripts');
	const conversationId = 'conv-anchor';
	const taskId = 'task-a1';
	const store = createConversationStore(directory);
	const records: SavedContextDelivery[] = [
		{ kind: 'memory', after: 1, binding, anchors: [{ anchorKey: 'task:task-a1:initial', refs, scores: [0.9], distilled: false }] },
		{ kind: 'memory', after: 3, binding, anchors: [{ anchorKey: 'task:task-a1:initial', refs, scores: [0.8], distilled: true }] },
		{ kind: 'memory-receipts', after: 3, binding, receipts: [{ token, refs, brief: true }] },
	];
	for (const record of records) assert.ok(isSavedContextDelivery(record));
	assert.equal(isSavedContextDelivery({ ...records[0], binding: 'bad' }), false);
	await store.append(conversationId, [
		startEntry(conversationId, taskId, '核对迁移经验', { memoryGrant: { allowed: true, recipient } }),
		messagesEntry(taskId, [{ role: 'user', content: '核对迁移经验' }]),
		{ type: 'context-delivery', taskId, delivery: records[0]! },
		messagesEntry(taskId, [
			{ role: 'assistant', content: '', toolCalls: [{ id: 'mem-1', name: 'SearchMemory', input: { query: '迁移' } }] },
			{ role: 'tool', toolCallId: 'mem-1', toolName: 'SearchMemory', content: token },
		]),
		{ type: 'context-delivery', taskId, delivery: records[1]! },
		{ type: 'context-delivery', taskId, delivery: records[2]! },
		messagesEntry(taskId, [{ role: 'assistant', content: '已处理。' }]),
		finishEntry(taskId),
	]);
	const restored = (await createConversationStore(directory).load(conversationId)).runs[0]!;
	assert.deepEqual(restored.deliveries, records);
	const writes: SavedContextDelivery[] = [];
	const { ctx, builder } = harness(restored.deliveries, restored.state.messages, writes, 'task-a2');
	const build = (budget: number) => builder.build(ctx, [taskMessage(ctx.task.request)], budget);
	const baseline = await build(200_000);
	assertIsolated(await build(inputBytes(baseline) + 40));
	assert.equal(writes.length, 0);
	for (const path of ['/vault', '/other']) {
		ctx.cwd = path;
		ctx.task.request.workspace = { mode: 'vault', path };
		const request = await build(200_000);
		await request.commitTools?.();
		assertIsolated(request);
		const position = request.messages.findIndex(m => m.toolCallId === 'mem-1');
		assert.ok(position > 0);
		assert.equal(request.messages[position - 1]?.toolCalls?.[0]?.id, 'mem-1');
		assert.match(request.messages[position]!.content, /stale/u);
		assert.ok(request.messages.some(m => m.content.includes('已处理。')));
		assert.ok(request.containsLocalEvidence);
	}
	assert.equal(writes.some(item => item.kind === 'memory' || item.kind === 'memory-receipts'), false);
	assert.deepEqual(restored.deliveries, records);
});

void test('旧提问与插话保留配对，旧授权或接收方变化均不恢复旧引用', async () => {
	const records: SavedContextDelivery[] = [{ kind: 'memory', after: 5, binding, anchors: [
		{ anchorKey: 'task:task-a1:initial', refs, scores: [0.9], distilled: false },
		{ anchorKey: 'steer:insert-1', refs, scores: [0.8], distilled: true },
	] }];
	const history: Message[] = [taskMessage({ conversationId: 'conv-anchor', instruction, refs: [], memoryGrant: { allowed: true, recipient } }),
		{ role: 'assistant', id: 'assistant:task-a1:1', content: '', toolCalls: [{ id: 'call-1', name: 'Read', input: {} }] },
		{ role: 'tool', toolCallId: 'call-1', toolName: 'Read', content: 'ok' },
		{ role: 'user', id: 'steer:insert-1', content: '顺便说说索引重建', memoryGrant: { allowed: true, recipient } },
		{ role: 'assistant', id: 'assistant:task-a1:2', content: '已处理。' }];
	const writes: SavedContextDelivery[] = [];
	const third = harness(records, history, writes, 'task-a2');
	third.ctx.task.request.memoryGrant = { allowed: true, recipient };
	const request = await third.builder.build(third.ctx, [taskMessage(third.ctx.task.request)], 400_000);
	assertIsolated(request);
	assert.equal(request.messages.find(m => m.toolCallId === 'call-1')?.content, 'ok');
	assert.ok(request.messages.some(m => m.content.includes('顺便说说索引重建')));
	assert.doesNotMatch(JSON.stringify(request.messages), /先备份再回滚甲|先重建索引乙/u);
	assert.deepEqual(writes, [], '形式没有变化，不重复写');

	// 插话的接收方已变化，提问和插话仍然只能回放对话本身。
	const historyNow = third.ctx.history!;
	historyNow[3] = { ...historyNow[3]!, memoryGrant: { allowed: true, recipient: 'another-recipient' } };
	third.ctx.historySources = new Map(historyNow.map((message, messageIndex) => [message, { source: { taskId: 'task-a1', messageIndex }, original: message }]));
	const denied = await third.builder.build(third.ctx, [taskMessage(third.ctx.task.request)], 400_000);
	assertIsolated(denied);
});

void test('跳过旧记忆索引与增量检查点，保留摘要和工具顺序', async t => {
	const cwd = await tempVault(t);
	const workspace = { mode: 'vault' as const, path: cwd };
	const oldRequest = { conversationId: 'conv-legacy-mem', instruction: '旧问题', refs: [], workspace };
	const oldUser = taskMessage(oldRequest);
	const legacyCheckpoints: PromptCheckpoint[] = [
		{ after: 0, key: 'memory-index', section: { tag: 'memory-index', text: 'OLD INDEX SENTINEL 旧开场索引', source: {
			kind: 'memory', path: '.scribe-ai/long-term-memory', fingerprint: 'a'.repeat(64),
		} } },
		{ after: 1, key: 'memory-index', section: { tag: 'memory-index', text: 'OLD INCREMENT SENTINEL 旧增量索引', source: {
			kind: 'memory', path: '.scribe-ai/long-term-memory', fingerprint: 'b'.repeat(64),
		} } },
		{ after: 2, key: 'memory-index', section: { tag: 'system-reminder', text: 'Previously delivered memory index is no longer available.' } },
	];
	const run: SavedRun = { request: oldRequest, model: { providerId: 'test', model: 'model-a' }, promptCheckpoints: legacyCheckpoints,
		state: { taskId: 'task-old', turn: 1, status: 'done', pendingCalls: [], messages: [oldUser, { role: 'assistant', content: '旧回复' }] } };
	const buildWith = async (instruction: string) => {
		const request = { conversationId: 'conv-legacy-mem', instruction, refs: [], workspace };
		const ctx = {
			cwd, vaultRoot: cwd, model: { providerId: 'test', model: 'model-a' }, task: { id: 'task-new', status: 'running' as const,
				createdAt: 0, updatedAt: 0, request }, observer: {},
			permissions: { canRead: () => false, canWrite: () => false, canCallTool: () => false, canSendOutbound: () => true },
			signal: new AbortController().signal, readFiles: new Map(), readDelivery: createReadDelivery(),
			...conversationHistory({ id: 'conv-legacy-mem', runs: [run] }, false, undefined, cwd),
			manualSummary: '前情摘要标记',
			promptContext: createRunPromptContext([run], undefined, () => Promise.resolve()),
		} as unknown as RunContext;
		return createContextBuilder({ all: () => [], find: () => undefined }).build(ctx, [taskMessage(request)], 200_000);
	};
	const current = await buildWith('启用后新问题');
	const currentText = current.messages.map(promptText).join('\n');
	assert.doesNotMatch(currentText, /OLD INDEX SENTINEL|OLD INCREMENT SENTINEL|Previously delivered memory index/u);
	const residentIndexes = current.messages.flatMap((message, index) => message.promptSections?.some((section) => section.tag === 'memory-index') ? [index] : []);
	assert.deepEqual(residentIndexes, []);
	assert.doesNotMatch(currentText, /当前常驻索引标记/u);
	const summaryIndex = current.messages.findIndex((message) => promptText(message).includes('前情摘要标记'));
	const oldQuestion = current.messages.findIndex((message) => promptText(message).includes('旧问题'));
	const newQuestion = current.messages.findIndex((message) => promptText(message).includes('启用后新问题'));
	assert.ok(summaryIndex >= 0 && oldQuestion > summaryIndex && newQuestion > oldQuestion);
	const call: Message = { role: 'assistant', content: '', toolCalls: [{ id: 'call-read', name: 'Read', input: { file_path: 'a.md' } }] };
	const result: Message = { role: 'tool', toolCallId: 'call-read', toolName: 'Read', content: '工具回执' };
	const request = { conversationId: 'conv-legacy-mem', instruction: '数据库迁移失败怎么办', refs: [], workspace };
	const ctx = {
		cwd, vaultRoot: cwd, model: { providerId: 'test', model: 'model-a' }, task: { id: 'task-tail', status: 'running' as const,
			createdAt: 0, updatedAt: 0, request }, observer: {},
		permissions: { canRead: () => false, canWrite: () => false, canCallTool: () => false, canSendOutbound: () => true },
		signal: new AbortController().signal, readFiles: new Map(), readDelivery: createReadDelivery(),
		promptContext: createRunPromptContext([], undefined, () => Promise.resolve()),
	} as unknown as RunContext;
	const tailRequest = await createContextBuilder({ all: () => [], find: () => undefined })
		.build(ctx, [taskMessage(request), call, result], 200_000);
	const tailSynthetic = tailRequest.messages.filter((message) => message.promptSections?.some((section) => section.nested?.some((child) => child.tag === 'memories')));
	assert.equal(tailSynthetic.length, 0);
	assert.equal(tailRequest.messages.find(m => m.toolCallId === 'call-read')?.content, '工具回执');
});

void test('重试和插话不重新展示旧检索回执，不改动原始消息与工具编号', async () => {
	const writes: SavedContextDelivery[] = [];
	const { ctx, builder } = harness([], [], writes, 'task-tool');
	const call: Message = { role: 'assistant', content: '', toolCalls: [{ id: 'mem-1', name: 'SearchMemory', input: { query: '数据库迁移失败' } }] };
	const toolMessage: Message = { role: 'tool', toolName: 'SearchMemory', toolCallId: 'mem-1', content: token };
	const current = [taskMessage(ctx.task.request), call, toolMessage];
	const steer: Message = { role: 'user', id: 'steer:1', content: '核对结果' };
	for (const messages of [current, [...current], [...current, steer]]) {
		const request = await builder.build(ctx, messages, 100_000);
		await request.beforeSend?.('https://example.org/v1');
		await request.commitTools?.();
		assertIsolated(request);
		const reply = request.messages.find(message => message.toolCallId === 'mem-1');
		assert.match(reply!.content, /stale/u);
		assert.equal(request.containsLocalEvidence, true);
		assert.equal(request.memoryTrace, undefined);
		assert.equal(toolMessage.content, token);
		if (messages.includes(steer)) assert.equal(request.messages.at(-1)?.content, steer.content);
	}
	assert.equal(writes.some(item => item.kind === 'memory-receipts'), false);
});

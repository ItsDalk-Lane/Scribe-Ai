import assert from 'node:assert/strict';
import { appendFile, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { brotliDecompressSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { ConversationEntry, Message } from '../../types';
import { createConversationStore } from '../storage/conversationStore';
import { trackRun } from '../storage/runTranscript';
import type { SavedRun, Task } from '../../types';

async function fixture(context: TestContext) {
	const directory = await mkdtemp(join(tmpdir(), 'scribe-record-'));
	context.after(() => rm(directory, { recursive: true, force: true }));
	return { directory, store: createConversationStore(directory) };
}

function start(conversationId: string, id: string, instruction: string): Extract<ConversationEntry, { type: 'start' }> {
	return {
		type: 'start',
		task: {
			id, request: { conversationId, instruction, refs: [] },
			status: 'pending', createdAt: 1, updatedAt: 1,
		},
		model: { providerId: 'test-provider', model: 'test-model' },
	};
}

function finish(taskId: string): Extract<ConversationEntry, { type: 'finish' }> {
	return { type: 'finish', taskId, status: 'done', turn: 0 };
}

async function lines(path: string): Promise<Record<string, unknown>[]> {
	return (await readFile(path, 'utf8')).trimEnd().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
}

void test('未知记录类型带可跳过标记时仍能恢复，其余记录不丢', async (t) => {
	const { directory, store } = await fixture(t);
	const id = 'skip-chat';
	await store.append(id, [start(id, 'task', '你好')]);
	await appendFile(join(directory, `${id}.jsonl`), JSON.stringify({ type: 'future-audit', sk: true, payload: { detail: 1 } }) + '\n');
	await store.append(id, [finish('task')]);
	const snapshot = await store.load(id);
	assert.equal(snapshot.runs.length, 1);
	assert.equal(snapshot.runs[0]!.state.status, 'done');
});

void test('未知类型未标可跳过、以及已知类型结构损坏时仍然报错', async (t) => {
	const { directory, store } = await fixture(t);
	const id = 'strict-chat';
	const path = join(directory, `${id}.jsonl`);
	await store.append(id, [start(id, 'task', '你好')]);
	const body = await readFile(path, 'utf8');

	// 未知类型且没有跳过标记：必须拒绝，不能静默丢弃。
	await writeFile(path, body + JSON.stringify({ type: 'future-audit', payload: {} }) + '\n');
	await assert.rejects(store.load(id), /无法读取对话记录/u);

	// 已知类型但载荷损坏：即使标了可跳过也必须报错，数据损坏不能被跳过掩盖。
	await writeFile(path, body + JSON.stringify({ type: 'messages', taskId: 'task', messages: 'bad', sk: true }) + '\n');
	await assert.rejects(store.load(id), /无法读取对话记录/u);
});

void test('每条记录带自描述信封，序号跨追加与重开单调递增', async (t) => {
	const { directory, store } = await fixture(t);
	const id = 'envelope-chat';
	const path = join(directory, `${id}.jsonl`);
	await store.append(id, [start(id, 'task', '你好')]);
	await store.append(id, [finish('task')]);
	const first = await lines(path);
	for (const record of first) {
		assert.equal(typeof record.seq, 'number');
		assert.equal(typeof record.at, 'number');
		assert.equal(typeof record.rv, 'number');
		assert.ok(record.vis === 'model' || record.vis === 'ui' || record.vis === 'audit');
	}
	assert.deepEqual(first.map((record) => record.seq), first.map((_, index) => index + 1));

	// 同目录第二个实例 = 重开进程序列，序号必须接着往下走。
	const reopened = createConversationStore(directory);
	await reopened.append(id, [start(id, 'next', '继续')]);
	const after = await lines(path);
	assert.deepEqual(after.map((record) => record.seq), after.map((_, index) => index + 1));
});

void test('新建对话首行是会话头，且只有会话头时仍按空对话处理', async (t) => {
	const { directory, store } = await fixture(t);
	const id = 'header-chat';
	await store.createEmpty(id, '新对话');
	const path = join(directory, `${id}.jsonl`);
	const records = await lines(path);
	assert.equal(records[0]!.type, 'session');
	assert.equal(records[0]!.conversationId, id);
	assert.equal(records.filter((record) => record.type === 'session').length, 1);

	const snapshot = await store.load(id);
	assert.equal(snapshot.runs.length, 0);
	assert.equal(snapshot.emptySaved, true);
	assert.ok((await store.list()).some((chat) => chat.id === id));

	// 追加时不再重复写头。
	await store.append(id, [start(id, 'task', '你好')]);
	const after = await lines(path);
	assert.equal(after.filter((record) => record.type === 'session').length, 1);
});

void test('编辑历史消息改为追加截断：旧字节保留，逻辑上只剩新任务', async (t) => {
	const { directory, store } = await fixture(t);
	const id = 'edit-append';
	const path = join(directory, `${id}.jsonl`);
	await store.append(id, [
		start(id, 'keep', '保留的问题'), finish('keep'),
		start(id, 'drop', '周五发布'), finish('drop'),
	]);
	const before = await readFile(path, 'utf8');
	await store.replaceFrom(id, 'drop', [start(id, 'revised', '改为周一发布')]);
	const after = await readFile(path, 'utf8');

	// 只追加：已有字节一个都不许变，被丢弃的正文仍留在文件里。
	assert.equal(after.slice(0, before.length), before);
	assert.match(after, /周五发布/u);
	assert.ok(after.length > before.length);

	const snapshot = await store.load(id);
	assert.deepEqual(snapshot.runs.map(({ state }) => state.taskId), ['keep', 'revised']);
	// 重开后结论一致。
	assert.deepEqual((await createConversationStore(directory).load(id)).runs.map(({ state }) => state.taskId), ['keep', 'revised']);
});

void test('编辑不改变排队消息的消费语义', async (t) => {
	const { directory, store } = await fixture(t);
	const id = 'edit-queue';
	await store.append(id, [start(id, 'keep', '保留')]);
	await store.enqueue(id, { id: 'q1', request: { conversationId: id, instruction: '待办一', refs: [] } });
	await store.enqueue(id, { id: 'q2', request: { conversationId: id, instruction: '待办二', refs: [] } });
	// q1 被一个随后会被编辑丢弃的任务消费。改写前它就已不在队列里。
	await store.append(id, [{ ...start(id, 'drop', '消耗待办一'), consumedQueueIds: ['q1'] }]);
	assert.deepEqual((await store.getQueued(id)).map(({ id: messageId }) => messageId), ['q2']);

	await store.replaceFrom(id, 'drop', [start(id, 'revised', '改写')]);
	assert.deepEqual((await store.load(id)).runs.map(({ state }) => state.taskId), ['keep', 'revised']);
	// 与改写前一致：已消费的保持已消费，未消费的仍在队列。
	assert.deepEqual((await store.getQueued(id)).map(({ id: messageId }) => messageId), ['q2']);
	assert.deepEqual((await createConversationStore(directory).getQueued(id)).map(({ id: messageId }) => messageId), ['q2']);
});

void test('连续两次编辑与分叉都按截断后的逻辑状态重建', async (t) => {
	const { store } = await fixture(t);
	const id = 'edit-twice';
	await store.append(id, [start(id, 'a', '第一'), finish('a'), start(id, 'b', '第二'), finish('b')]);
	await store.replaceFrom(id, 'b', [start(id, 'b2', '第二改'), finish('b2')]);
	await store.replaceFrom(id, 'b2', [start(id, 'b3', '第二再改'), finish('b3')]);
	assert.deepEqual((await store.load(id)).runs.map(({ state }) => state.taskId), ['a', 'b3']);

		const branch = await store.fork(id, 'b3');
	assert.deepEqual(branch.runs.map(({ state }) => state.taskId), ['a', 'b3']);
	assert.deepEqual((await store.load(branch.id)).runs.map(({ state }) => state.taskId), ['a', 'b3']);
});

void test('读取旧版一轮中间改写记录：这一轮保留到插话之前并按中断收尾，之后的轮次移除', async (t) => {
	const { directory, store } = await fixture(t);
	const id = 'edit-steer';
	const reply = (messageId: string, content: string): Message => ({ role: 'assistant', id: messageId, content });
	const steer: Message = { role: 'user', id: 'steer:q1', content: '改用表格', taskPrompt: { instruction: 4, references: 0, quotes: 0 } };
	await store.append(id, [
		start(id, 'first', '原始问题'),
		{ type: 'messages', taskId: 'first', messages: [{ role: 'user', content: '原始问题' }, reply('assistant:first:1', '第一段'), steer, reply('assistant:first:2', '第二段')] },
		finish('first'),
		start(id, 'later', '之后的问题'), finish('later'),
	]);
	// 旧版记录把截断点写在轮次中间，重开后仍按同一规则恢复。
	await store.replaceFrom(id, 'first', [start(id, 'revised', '改用列表')], 'steer:q1');
	const snapshot = await store.load(id);
	assert.deepEqual(snapshot.runs.map(({ state }) => state.taskId), ['first', 'revised']);
	assert.deepEqual(snapshot.runs[0]?.state.messages.map(({ content }) => content), ['原始问题', '第一段']);
	assert.equal(snapshot.runs[0]?.state.status, 'interrupted');
	assert.equal(snapshot.runs[0]?.finalized, true);
	assert.deepEqual((await createConversationStore(directory).load(id)).runs.map(({ state }) => state.taskId), ['first', 'revised']);

	// 找不到这条消息时整次改写拒绝，不追加任何记录。
	await assert.rejects(store.replaceFrom(id, 'first', [start(id, 'x', 'x')], 'steer:missing'), /找不到要改写的消息/u);
	assert.deepEqual((await store.load(id)).runs.map(({ state }) => state.taskId), ['first', 'revised']);
});

void test('超过单段上限就切分，跨段恢复一致且段文件不被当成独立会话', async (t) => {
	const { directory, store } = await fixture(t);
	const id = 'segmented';
	// 真实阈值 32 MiB：先写一条超大正文占满第一段，再追加就会滚到第二段。
	const huge = 'x'.repeat(33 * 1024 * 1024);
	await store.append(id, [start(id, 'first', '第一段'), { type: 'messages', taskId: 'first', messages: [{ role: 'user', content: huge }] }]);
	await store.append(id, [finish('first'), start(id, 'second', '第二段'), finish('second')]);

	const names = (await readdir(directory)).sort();
	assert.deepEqual(names, [`${id}.jsonl`, `${id}.seg2.jsonl`]);
	const snapshot = await store.load(id);
	assert.deepEqual(snapshot.runs.map(({ state }) => state.taskId), ['first', 'second']);
	assert.equal(snapshot.runs[0]!.state.messages[0]!.content.length, huge.length);
	assert.deepEqual(snapshot.runs.map(({ state }) => state.status), ['done', 'done']);
	// 重开、列表与分叉都跨段一致。
	assert.deepEqual((await createConversationStore(directory).load(id)).runs.map(({ state }) => state.taskId), ['first', 'second']);
	assert.deepEqual((await store.list()).map(({ id: chatId }) => chatId), [id]);
	assert.deepEqual((await store.fork(id, 'second')).runs.map(({ state }) => state.taskId), ['first', 'second']);
});

void test('不活跃满保留期后归档，归档后仍可读，再追加开新明文段', async (t) => {
	const { directory, store } = await fixture(t);
	const id = 'archived-segments';
	await store.append(id, [start(id, 'first', '旧对话'), finish('first')]);
	const path = join(directory, `${id}.jsonl`);
	const plain = await readFile(path, 'utf8');

	// 保留期 0 表示永久保留明文，不归档。
	await store.archiveInactive(0, Date.now() + 400 * 86_400_000);
	assert.ok((await readdir(directory)).includes(`${id}.jsonl`));

	await store.archiveInactive(30, Date.now() + 400 * 86_400_000);
	assert.deepEqual((await readdir(directory)).sort(), [`${id}.jsonl.br`]);
	assert.deepEqual((await store.load(id)).runs.map(({ state }) => state.taskId), ['first']);
	assert.deepEqual((await store.list()).map(({ id: chatId }) => chatId), [id]);

	// 归档后再追加：开新的明文段，不去解压重写旧段。
	await store.append(id, [start(id, 'second', '继续')]);
	assert.deepEqual((await readdir(directory)).sort(), [`${id}.jsonl.br`, `${id}.seg2.jsonl`]);
	// 归档段原样保留，内容解压后与归档前逐字节相同。
	assert.equal(brotliDecompressSync(await readFile(join(directory, `${id}.jsonl.br`))).toString('utf8'), plain);
	assert.deepEqual((await store.load(id)).runs.map(({ state }) => state.taskId), ['first', 'second']);
});

void test('升级前的旧会话没有会话头也能打开并继续', async (t) => {
	const { directory, store } = await fixture(t);
	const id = 'legacy-chat';
	const path = join(directory, `${id}.jsonl`);
	await writeFile(path, JSON.stringify(start(id, 'task', '旧对话')) + '\n');
	const snapshot = await store.load(id);
	assert.equal(snapshot.runs.length, 1);
	assert.equal(snapshot.runs[0]!.state.status, 'interrupted');
	await store.append(id, [finish('task')]);
	assert.equal((await store.load(id)).runs[0]!.state.status, 'done');
	// 旧文件不回头补头，保持已有字节不变。
	const records = await lines(path);
	assert.equal(records[0]!.type, 'start');
});
void test('续做的运行开始记录是否恢复与恢复点', async () => {
	const appended: ConversationEntry[] = [];
	const store = { append: (_id: string, entries: ConversationEntry[]) => { appended.push(...entries); return Promise.resolve(); } };
	const task: Task = { id: 'task', request: { conversationId: 'resume', instruction: '继续', refs: [] }, status: 'pending', createdAt: 1, updatedAt: 1 };
	const model = { providerId: 'p', model: 'm' };
	const restored = { request: task.request, model, state: {
		taskId: 'task', turn: 1, messages: [{ role: 'user' as const, content: '旧正文' }], pendingCalls: [], status: 'interrupted' as const,
	} } satisfies SavedRun;

	await trackRun(store, task, {}, restored).start(model);
	const resumed = appended.find((entry) => entry.type === 'audit' && entry.audit.kind === 'run');
	assert.ok(resumed?.type === 'audit' && resumed.audit.kind === 'run');
	assert.equal(resumed.audit.resumed, true);
	assert.equal(resumed.audit.resumeFrom, 1);
	assert.equal(appended.some((entry) => entry.type === 'start' || entry.type === 'messages'), false);

	appended.length = 0;
	await trackRun(store, task, {}).start(model);
	const fresh = appended.find((entry) => entry.type === 'audit' && entry.audit.kind === 'run');
	assert.ok(fresh?.type === 'audit' && fresh.audit.kind === 'run');
	assert.equal(fresh.audit.resumed, false);
});

void test('从改写过的早期轮次分叉时，已撤回的插话和回复不会复活', async (t) => {
	const { store } = await fixture(t);
	const id = 'edit-and-fork';
	const first = 'first';
	const steer: Message = { role: 'user', id: 'steer:q', content: '已撤回的插话' };
	await store.append(id, [
		start(id, first, '原始问题'),
		{ type: 'messages', taskId: first, messages: [{ role: 'user', content: '原始问题' }, steer, { role: 'assistant', content: '已撤回的回复' }] },
		finish(first), start(id, 'next', '后续问题'), finish('next'),
	]);
	await store.replaceFrom(id, first, [start(id, 'replacement', '新插话')], steer.id);
	const branch = await store.fork(id, first);
	const saved = (await store.load(branch.id)).runs[0]!;
	assert.equal(saved.state.status, 'interrupted');
	assert.deepEqual(saved.state.messages.map(({ content }) => content), ['原始问题']);
});

void test('会话头是残缺的唯一一行时，首次追加补写会话头', async (t) => {
	const { directory, store } = await fixture(t);
	const id = 'torn-header';
	await store.createEmpty(id);
	const file = join(directory, id + '.jsonl');
	await writeFile(file, '{"seq":1,"ty');
	await store.append(id, [start(id, 'task', '继续')]);
	assert.deepEqual((await lines(file)).map(({ type, seq }) => [type, seq]), [['session', 1], ['start', 2]]);
});

void test('侧聊消费凭据是队列移除的同一条记录，重开后不会再发送', async (t) => {
	const { directory, store } = await fixture(t);
	const id = 'side-queue';
	await store.enqueue(id, { id: 'side-message', request: { conversationId: id, instruction: '问一下', refs: [] } });
	await store.append(id, [{ type: 'audit', taskId: 'side-task',
		audit: { kind: 'side-queue', phase: 'accepted', at: 1, messageId: 'side-message', sideId: 'side-one' } }]);
	assert.equal((await store.getQueued(id)).length, 1);
	await store.consumeSideQueue!(id, 'side-message', 'side-task', 'side-one');
	const reopened = createConversationStore(directory);
	assert.deepEqual(await reopened.getQueued(id), []);
	assert.equal((await reopened.load(id)).queue, undefined);
	assert.match(await readFile(join(directory, id + '.jsonl'), 'utf8'), /"phase":"consumed"/u);
});

void test('崩溃重开恢复已写下的助手草稿，续做关闭两类流且再次重开不会重复', async (t) => {
	const { directory, store } = await fixture(t);
	const id = 'crashed-stream';
	const initial = start(id, 'task', '写两段');
	const taskId = initial.task.id;
	const fragments = [{ kind: 'text' as const, contentIndex: 0, text: '第一段', dt: 2 }];
	await store.append(id, [
		initial,
		{ type: 'messages', taskId, messages: [{ role: 'user', content: '写两段' }] },
		{ type: 'audit', taskId, audit: { kind: 'run', phase: 'start', id: 'before-crash', at: 100 } },
		{ type: 'audit', taskId, audit: { kind: 'auxiliary-stream', at: 105, batch: {
			requestId: 'aux-summary', attempt: 0, channel: 'auxiliary', at: 105, deltas: fragments,
		} } },
		{ type: 'audit', taskId, audit: { kind: 'tool', phase: 'start', at: 110, callId: 'interrupted-call',
			tool: 'Read', readOnly: true, destructive: false } },
		{ type: 'stream', taskId, batch: { requestId: 'assistant:task:2', attempt: 0, send: 0, at: 113, deltas: fragments } },
		{ type: 'stream', taskId, batch: { requestId: 'assistant:task:2', attempt: 0, send: 0, at: 125, deltas: [
			{ kind: 'thinking', contentIndex: 1, text: '尚待第二段', dt: 0 },
			{ kind: 'text', contentIndex: 0, text: '已到达', dt: 2 },
		] } },
	]);
	const reopened = createConversationStore(directory);
	const restored = (await reopened.load(id)).runs[0]!;
	assert.equal(restored.state.status, 'interrupted');
	assert.equal(restored.state.messages.at(-1)?.content, '第一段已到达');
	assert.equal(restored.state.messages.at(-1)?.thinkingBlocks?.[0]?.thinking, '尚待第二段');
	assert.equal(restored.state.messages.at(-1)?.incomplete, true);
	await trackRun(reopened, initial.task, {}, restored).start(initial.model);
	const log = await lines(join(directory, id + '.jsonl'));
	assert.ok(log.some((entry) => entry.type === 'stream' && (entry.batch as { end?: { outcome?: string } }).end?.outcome === 'aborted'));
	assert.ok(log.some((entry) => entry.type === 'audit' && (entry.audit as { kind: string; batch?: { end?: { outcome?: string } } }).batch?.end?.outcome === 'aborted'));
	assert.ok(log.some((entry) => entry.type === 'audit'
		&& (entry.audit as { phase?: string; outcome?: string; callId?: string }).callId === 'interrupted-call'
		&& (entry.audit as { outcome?: string }).outcome === 'interrupted'));
	const once = (await createConversationStore(directory).load(id)).runs[0]!;
	assert.deepEqual(once.state.messages.map(({ content }) => content), ['写两段', '第一段已到达']);
	assert.equal(once.recoveredReply, undefined);
});

void test('换段后段头尚未写完就退出，续写接上前一段最后一个序号，归档和明文一致', async (t) => {
	const { directory, store } = await fixture(t);
	for (const archived of [true, false]) {
		for (const [index, tail] of ['', '{"seq":3,"ty'].entries()) {
			const id = 'rotate-' + Number(archived) + '-' + index;
			await store.append(id, [start(id, 'first', '开始'), finish('first')]);
			if (archived) await store.archiveInactive(30, Date.now() + 400 * 86_400_000);
			const next = join(directory, id + '.seg2.jsonl');
			await writeFile(next, tail);
			const reopened = createConversationStore(directory);
			await reopened.append(id, [start(id, 'second', '继续'), finish('second')]);
			const saved = (await readFile(next, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as { seq: number; firstSeq?: number });
			assert.deepEqual(saved.map(item => item.seq), [4, 5, 6]);
			assert.equal(saved[0]?.firstSeq, 4);
			assert.deepEqual((await reopened.load(id)).runs.map(run => run.state.taskId), ['first', 'second']);
		}
	}
});

void test('结束审计缺失时只从匹配的已存结果补齐，审批号不同或已结束的调用不能误判或重复闭合', async t => {
	const { directory, store } = await fixture(t);
	const id = 'missing-end';
	const initial = start(id, 'task', '核对写入结果');
	const taskId = initial.task.id;
	const externalRequest = { kind: 'media', state: 'responded', saved: { kind: 'image', path: 'done.png' }, deliveryFailed: true } as const;
	const startTool = (callId: string) => ({ type: 'audit' as const, taskId, audit: {
		kind: 'tool' as const, phase: 'start' as const, at: 110, callId, approvalId: 'approved',
		tool: callId === 'failure' ? 'GenerateImage' : 'Write', input: { content: 'PRIVATE_INPUT' }, readOnly: false, destructive: true,
	} });
	await store.append(id, [
		initial, { type: 'audit', taskId, audit: { kind: 'run', phase: 'start', id: 'running', at: 100 } },
		startTool('success'), startTool('failure'), startTool('different'), startTool('closed'),
		{ type: 'audit', taskId, audit: { kind: 'tool', phase: 'end', at: 120, callId: 'closed', approvalId: 'approved',
			tool: 'Write', readOnly: false, destructive: true, ok: true } },
		startTool('no-result'),
		{ type: 'messages', taskId, messages: ['success', 'failure', 'different', 'closed', 'unmatched'].map(toolCallId => ({
			role: 'tool', toolName: toolCallId === 'failure' ? 'GenerateImage' : 'Write', toolCallId, approvalId: toolCallId === 'different' ? 'other' : 'approved',
			isError: toolCallId === 'failure', content: 'done', execution: { completionIssues: ['tool-audit-end'], fileCommitted: true,
				...(toolCallId === 'failure' && { externalRequest }) },
		})) },
	]);
	const reopened = createConversationStore(directory);
	const restored = (await reopened.load(id)).runs[0]!;
	await trackRun(reopened, initial.task, {}, restored).start(initial.model);
	const log = await lines(join(directory, id + '.jsonl'));
	const ends = log.flatMap(entry => {
		const audit = entry.audit as { kind: string; phase: string; callId: string; ok?: boolean; outcome?: string; fileCommitted?: true; externalRequest?: unknown };
		return entry.type === 'audit' && audit.kind === 'tool' && audit.phase === 'end' ? [audit] : [];
	});
	assert.deepEqual(ends.map(row => [row.callId, row.ok ?? row.outcome, row.fileCommitted]),
		[['closed', true, undefined], ['success', true, true], ['failure', false, true], ['different', 'interrupted', undefined],
			['no-result', 'interrupted', undefined]]);
	assert.deepEqual(ends.find(row => row.callId === 'failure')?.externalRequest, externalRequest);
	assert.doesNotMatch(JSON.stringify(ends), /PRIVATE_INPUT/u);
});

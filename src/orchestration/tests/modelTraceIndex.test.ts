import assert from 'node:assert/strict';
import test from 'node:test';
import fs, { mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { createConversationStore } from '../storage/conversationStore';
import type { ConversationEntry } from '../../types';

const signal = new AbortController().signal;
function call(id: string, content: string): ConversationEntry[] {
	const taskId = 'task', at = 123, body = { messages: [{ role: 'user', content }] };
	return [
		{ type: 'request', taskId, snapshot: { taskId, requestId: id, send: 0, attempt: 0, at, providerId: 'p', model: 'm',
			api: 'openai-completions', baseUrl: 'https://example.invalid', address: 'https://example.invalid/v1',
			source: 'wire', method: 'POST', headers: {}, bodyBytes: Buffer.byteLength(JSON.stringify(body)), body } },
		{ type: 'stream', taskId, batch: { requestId: id, send: 0, attempt: 0, at, deltas: [{ kind: 'thinking', contentIndex: 0, dt: 0, text: 'private thought' }] } },
		{ type: 'stream', taskId, batch: { requestId: id, send: 0, attempt: 0, at, deltas: [{ kind: 'text', contentIndex: 0, dt: 0, text: 'private reply ' + id }],
			end: { at: 124, outcome: 'ok', stopReason: 'end' } } },
	];
}

void test('trace summaries survive reload, refresh changed sessions and resolve live and compressed byte ranges', async t => {
	const sandbox = await mkdtemp(join(await realpath(tmpdir()), 'scribe-trace-index-'));
	t.after(() => rm(sandbox, { recursive: true, force: true }));
	const root = join(sandbox, 'sessions');
	const open = () => createConversationStore(root, undefined, undefined, undefined, true);
	const store = open();
	const large = '多字节原始输入🪶'.repeat(6000);
	await store.append('first', call('a', large));
	await store.append('second', call('b', 'private input b'));
	const index = join(root, '.model-trace-index.json');
	const first = await store.modelTraces!.list(signal);
	assert.equal(first.sessions.length, 2);
	const saved = await readFile(index, 'utf8');
	assert.doesNotMatch(saved, /private input|private thought|private reply|多字节原始输入|messages|example\.invalid/u);

	const reloaded = open().modelTraces!;
	const inode = (await stat(index)).ino;
	const opened = t.mock.method(fs, 'open');
	const openedLogs = () => opened.mock.calls.map(call => String(call.arguments[0])).filter(path => path.endsWith('.jsonl'));
	const cached: number[] = [];
	await reloaded.list(signal, result => cached.push(result.sessions.length));
	assert.deepEqual(cached, [2]);
	assert.deepEqual(openedLogs(), []);
	assert.equal((await stat(index)).ino, inode);

	const log = join(root, 'first', 'first.jsonl');
	await store.append('first', call('c', 'new input c'));
	const key = first.sessions.find(s => s.id === 'first')!.requests[0]!.key;
	const beforeRefresh = await reloaded.read('first', key, signal);
	assert.deepEqual(beforeRefresh[0]?.snapshot.body, { messages: [{ role: 'user', content: large }] });
	opened.mock.resetCalls();
	const staleCounts: number[] = [];
	const updated = await reloaded.list(signal, rows => staleCounts.push(rows.sessions.find(s => s.id === 'first')!.requests.length));
	assert.deepEqual(staleCounts, [1]);
	assert.deepEqual([...new Set(openedLogs())], [log]);
	assert.equal(updated.sessions.find(s => s.id === 'first')?.requests.length, 2);

	await writeFile(log + '.gz', gzipSync(await readFile(log)));
	await rm(log);
	const restored = await open().modelTraces!.read('first', undefined, signal);
	assert.deepEqual(restored.map(r => r.snapshot.body), [large, 'new input c'].map(content => ({ messages: [{ role: 'user', content }] })));
	assert.deepEqual(restored.map(r => r.batches.map(b => b.deltas[0]?.text)), [['private thought', 'private reply a'], ['private thought', 'private reply c']]);
	const specific = await reloaded.read('first', restored[1]!.key, signal);
	assert.deepEqual(specific.map(r => r.key), [restored[1]!.key]);

	await writeFile(index, JSON.stringify({ version: (JSON.parse(saved) as { version: number }).version, sessions: [{}] }));
	const recovered = open();
	assert.equal((await recovered.modelTraces!.list(signal)).sessions.length, 2);
	await recovered.delete('first');
	assert.deepEqual((await open().modelTraces!.list(signal, rows => {
		assert.deepEqual(rows.sessions.map(s => s.id), ['second']);
	})).sessions.map(s => s.id), ['second']);
});

void test('索引按真实发送和字节范围还原跨段流，旧记录缺发送编号时只沿用同次尝试', async t => {
	const sandbox = await mkdtemp(join(await realpath(tmpdir()), 'scribe-trace-span-'));
	t.after(() => rm(sandbox, { recursive: true, force: true }));
	const root = join(sandbox, 'sessions');
	const open = () => createConversationStore(root, undefined, undefined, undefined, true);
	const [request, part, last] = call('same', '初次');
	const [retry] = call('same', '重试');
	assert.ok(request?.type === 'request' && retry?.type === 'request' && part?.type === 'stream' && last?.type === 'stream');
	retry.snapshot.attempt = 1;
	retry.snapshot.send = 2;
	retry.snapshot.at++;
	const saved = (batch: typeof part.batch, attempt: number): ConversationEntry =>
		({ type: 'stream', taskId: 'task', batch: { ...batch, attempt, send: undefined } });
	const first = [request, part, retry, saved(part.batch, 1)];
	const store = open();
	await store.append('chat', first);
	const dir = join(root, 'chat');
	const plain = join(dir, 'chat.jsonl');
	await writeFile(plain + '.gz', gzipSync(await readFile(plain)));
	await rm(plain);
	const future = JSON.stringify({ type: 'future', sk: true, text: '不参与回放𠮷'.repeat(6000) });
	const second = [future, JSON.stringify(saved(last.batch, 0)), future, JSON.stringify(saved(last.batch, 1))];
	await writeFile(join(dir, 'chat.seg2.jsonl'), second.join('\r\n') + '\r\n{"partial":');
	const list = await store.modelTraces!.list(signal);
	assert.equal(list.unreadable, 0);
	const items = await open().modelTraces!.read('chat', undefined, signal);
	assert.deepEqual(items.map(row => [row.attempt, row.send]), [[0, 0], [1, 2]]);
	assert.deepEqual(items.map(row => row.snapshot.body), [request.snapshot.body, retry.snapshot.body]);
	assert.deepEqual(items.map(row => row.batches.map(batch => [batch.attempt, batch.deltas[0]?.text])), [
		[[0, 'private thought'], [0, 'private reply same']], [[1, 'private thought'], [1, 'private reply same']],
	]);
});

void test('索引扫描中途取消不覆盖原索引，重新打开仍能补齐余下记录', async t => {
	const sandbox = await mkdtemp(join(await realpath(tmpdir()), 'scribe-trace-cancel-'));
	t.after(() => rm(sandbox, { recursive: true, force: true }));
	const root = join(sandbox, 'sessions');
	const open = () => createConversationStore(root, undefined, undefined, undefined, true);
	const store = open();
	await store.append('chat', call('first', '原请求'));
	await store.modelTraces!.list(signal);
	const file = join(root, '.model-trace-index.json');
	const before = await readFile(file);
	await store.append('chat', Array.from({ length: 120 }, (_, i) => call('r-' + i, '原文🦊'.repeat(150))).flat());
	const controller = new AbortController();
	const check = controller.signal.throwIfAborted.bind(controller.signal);
	const stopped = new Error('取消当前读取');
	let checks = 0;
	t.mock.method(controller.signal, 'throwIfAborted', () => {
		if (++checks === 50) controller.abort(stopped);
		check();
	});
	await assert.rejects(store.modelTraces!.list(controller.signal), error => error === stopped);
	assert.deepEqual(await readFile(file), before);
	assert.equal((await open().modelTraces!.list(signal)).sessions[0]?.requests.length, 121);
});

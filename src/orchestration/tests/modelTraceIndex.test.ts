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

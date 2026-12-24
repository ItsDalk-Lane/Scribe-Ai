import assert from 'node:assert/strict';
import fs, { appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { brotliDecompressSync, gzipSync } from 'node:zlib';
import { createConversationStore, verifyConversationBody } from '../storage/conversationStore';
import { ContentWriter, contentReader, decodedLines, isDeltaLine, isSharedLine } from '../storage/sharedContent';
import { trackRun } from '../storage/runTranscript';
import { captureRequest } from '../../communication/requestSnapshot';
import { addedInput, requestInput, requestOutput } from '../../interaction/usage/traceContent';
import { emptyModelResponse } from '../../runtime/tests/agentFixture';
import type { ConversationEntry, MainConversationEntry, Message, StreamBatch } from '../../types';

const signal = new AbortController().signal;
const model = { providerId: 'test', model: 'local' };
const system = '系统指令🧩\n保留 "引号" 与路径\\、所有空格。'.repeat(120);
const question = '这是最早的提问🌱。'.repeat(12);
const answer = '前半段🌱\n后半段包含 "双引号" 和 \\ 转义。';
const tools = [{ name: 'test', description: '工具说明与参数'.repeat(90), input_schema: { type: 'object' } }];
const content = '<user-request>\n' + question + '\n</user-request>';
const body = { system, tools, messages: [{ role: 'user', content }] };

async function fixture(t: TestContext) {
	const base = await mkdtemp(join(await realpath(tmpdir()), 'scribe-shared-'));
	t.after(() => rm(base, { recursive: true, force: true }));
	const root = join(base, '.scribe-ai', 'conversations');
	const open = () => createConversationStore(root, undefined, undefined, undefined, true);
	const path = (id: string) => join(root, id, id + '.jsonl');
	return { root, open, path, store: open() };
}

function start(id: string, taskId: string, instruction = question): MainConversationEntry {
	return { type: 'start', task: { id: taskId, status: 'pending', createdAt: 1, updatedAt: 1,
		request: { conversationId: id, instruction, refs: [] } }, model };
}
function messages(taskId: string, ...items: Message[]): Extract<MainConversationEntry, { type: 'messages' }> {
	return { type: 'messages', taskId, messages: items };
}
function request(taskId: string, requestId: string, payload: unknown = body, send = 0): Extract<MainConversationEntry, { type: 'request' }> {
	return { type: 'request', taskId, snapshot: { taskId, requestId, attempt: 0, send, ...model, at: 2 + send,
		api: 'test', baseUrl: 'https://example.invalid', address: 'https://example.invalid/api', method: 'POST',
		headers: {}, source: 'wire', body: payload, bodyBytes: Buffer.byteLength(JSON.stringify(payload)) } };
}
function stream(taskId: string, requestId: string, text: string, outcome?: 'ok' | 'error' | 'aborted', send = 0): Extract<MainConversationEntry, { type: 'stream' }> {
	return { type: 'stream', taskId, batch: { requestId, attempt: 0, send, at: 10,
		deltas: text ? [{ kind: 'text', contentIndex: 0, dt: 1, text }] : [],
		...(outcome && { end: { at: 12, outcome } }) } };
}
const finish = (taskId: string): MainConversationEntry => ({ type: 'finish', taskId, turn: 1, status: 'done' });
const occurrences = (s: string, text: string) => s.split(JSON.stringify(text).slice(1, -1)).length - 1;

void test('完整提问、提示来源、工具和流式回复共用已提交的原文，重建索引仍能分别取回每次发送', async t => {
	const { store, open, path, root } = await fixture(t);
	const id = 'dialog', first = 'assistant:a:1';
	const reply: Message = { role: 'assistant', id: first, content: answer, requestAttempt: 0, requestSend: 0, rawAssistant: emptyModelResponse(answer).raw };
	const parts = [stream('a', first, answer.slice(0, 6)), stream('a', first, answer.slice(6)), stream('a', first, '', 'ok')];
	await store.append(id, [start(id, 'a'), messages('a', { role: 'user', content: question })]);
	await store.append(id, [request('a', first), { type: 'audit', taskId: 'a', audit: { kind: 'prompt-sources',
		requestId: first, at: 2, sections: [{ tag: 'system-reminder', text: system }] } }]);
	for (const part of parts) await store.append(id, [part]);
	await store.append(id, [messages('a', reply), finish('a')]);
	const before = await readFile(path(id), 'utf8');
	// 非正常退出留下半行，再开时要从有效前缀重建写入字典。
	await appendFile(path(id), '{"seq":999,"rv":2,"type":"shared","refs":[');
	const next = { ...body, messages: [...body.messages, { role: 'assistant', content: answer }, { role: 'user', content: '继续' }] };
	await open().append(id, [start(id, 'b', '继续'), request('b', 'assistant:b:1', next), finish('b')]);
	const log = await readFile(path(id), 'utf8');
	assert.ok(log.startsWith(before));
	assert.ok(log.split('\n').some(isSharedLine));
	for (const value of [question, system, tools[0]!.description, answer.slice(0, 6), answer.slice(6)]) assert.equal(occurrences(log, value), 1);
	assert.equal(occurrences(log, answer), 0);
	const chat = await open().load(id);
	assert.deepEqual(chat.runs[0]!.state.messages, [{ role: 'user', content: question }, reply]);
	assert.equal((await open().getSummary?.(id))?.title, question.slice(0, 80));
	const listing = await store.modelTraces!.list(signal);
	const last = listing.sessions[0]!.requests[1]!;
	const [one] = await open().modelTraces!.read(id, last.key, signal);
	assert.deepEqual(one!.snapshot.body, next);
	assert.deepEqual(addedInput(requestInput(one!.snapshot), requestInput(request('a', first).snapshot)).messages.map(p => p.value), [answer, '继续']);
	await rm(join(root, '.model-trace-index.json'));
	const all = await open().modelTraces!.read(id, undefined, signal);
	assert.deepEqual(all.map(d => d.snapshot.body), [body, next]);
	assert.deepEqual(all[0]!.batches, parts.map(p => p.batch));
	assert.deepEqual(requestOutput(all[0]!).map(p => p.value), [answer]);
	assert.equal(await readFile(path(id), 'utf8'), log);
	await verifyConversationBody(path(id), id);
});

void test('混合无版本旧记录、新记录和压缩段，改写与分叉后原请求仍独立可读', async t => {
	const { root, path, open, store } = await fixture(t);
	const id = 'old';
	await mkdir(join(root, id), { recursive: true, mode: 0o700 });
	const old = [start(id, 'old'), messages('old', { role: 'user', content: question }),
		request('old', 'first'), messages('old', { role: 'assistant', id: 'first', content: answer }), finish('old')];
	const original = old.map(row => JSON.stringify(row)).join('\n') + '\n';
	await writeFile(path(id), original);
	assert.deepEqual((await store.modelTraces!.read(id, 'missing', signal)), []);
	await store.modelTraces!.list(signal);
	await store.append(id, [start(id, 'second', '第二次'), request('second', 'two'), request('second', 'again'), finish('second')]);
	assert.ok((await readFile(path(id), 'utf8')).startsWith(original));
	await store.archiveInactive(1, Date.now() + 2 * 86_400_000);
	await verifyConversationBody(path(id) + '.br', id);
	await open().append(id, [start(id, 'third', '第三次'), request('third', 'three'), request('third', 'four'), finish('third')]);
	await open().replaceFrom(id, 'third', [start(id, 'edited', '修订内容'), finish('edited')]);
	const current = await open().load(id);
	assert.deepEqual(current.runs.map(r => r.state.taskId), ['old', 'second', 'edited']);
	assert.deepEqual((await open().modelTraces!.read(id, undefined, signal)).map(d => d.snapshot.body), [body, body, body, body, body]);
	const branch = await open().fork(id, 'second');
	await open().delete(id);
	assert.deepEqual((await open().load(branch.id)).runs.map(r => r.state.taskId), ['old', 'second']);
	assert.deepEqual((await open().modelTraces!.read(branch.id, undefined, signal)).map(d => d.snapshot.body), [body, body, body]);
});

void test('流式回复中途越过 32 MiB 时新段可单独展开，跨段轨迹仍按时间合并', async t => {
	const { store, open, path, root } = await fixture(t);
	const id = 'split';
	const first = stream('a', 'one', answer.slice(0, 6));
	const last = stream('a', 'one', answer.slice(6), 'ok');
	await store.append(id, [start(id, 'a'), request('a', 'one'), first]);
	// 用可跳过的旧记录填满第一段，避免在内存中构造一个巨大的请求。
	const padding = 'x'.repeat(1024 * 1024);
	for (let n = 0; n < 32; n++) await appendFile(path(id), JSON.stringify({ seq: 5 + n, type: 'padding', sk: true, padding }) + '\n');
	await open().append(id, [last, messages('a', { role: 'assistant', id: 'one', content: answer,
		requestAttempt: 0, requestSend: 0, rawAssistant: emptyModelResponse(answer).raw }), finish('a'),
		start(id, 'b'), request('b', 'two'), request('b', 'three'), finish('b')]);
	const segment = join(root, id, id + '.seg2.jsonl');
	const raw = await readFile(segment, 'utf8');
	assert.equal(occurrences(raw, answer), 1);
	assert.equal(occurrences(raw, system), 1);
	assert.equal((await open().load(id)).runs[0]!.state.messages[0]!.content, answer);
	const details = await open().modelTraces!.read(id, undefined, signal);
	assert.deepEqual(details.map(row => row.snapshot.body), [body, body, body]);
	assert.deepEqual(details[0]!.batches, [first.batch, last.batch]);
	assert.equal(details[0]!.message?.content, answer);
});

void test('不同接口的实际消息和附件完整保留，带本地检索材料的请求只保存省略说明', async t => {
	const { store, open, path } = await fixture(t);
	const id = 'adapters', taskId = 'test';
	const attachment = { kind: 'image' as const, path: '照片.png', fingerprint: 'a'.repeat(64) };
	const payloads = [
		{ api: 'anthropic-messages', payload: { system: [{ text: system }], messages: [{ role: 'user', content: [{ type: 'text', text: content }] }], tools } },
		{ api: 'openai-responses', payload: { instructions: system, input: [{ role: 'user', content: [{ type: 'input_text', text: content }] }], tools } },
		{ api: 'google-generative-ai', payload: { systemInstruction: { parts: [{ text: system }] }, contents: [{ parts: [{ text: content }] }], tools } },
	];
	await store.append(id, [start(id, taskId), messages(taskId, { role: 'user', content: question })]);
	const secret = '检索时读到的私密原文';
	for (const [n, { api, payload }] of [...payloads, ...payloads.slice(0, 2)].entries()) {
		const omitted = n >= payloads.length;
		const observe = await captureRequest({
			taskId, requestId: 'api-' + n, attempt: 0, inputs: [attachment], containsLocalEvidence: omitted ? true : undefined,
			sources: [{ tag: 'system-reminder', text: omitted ? secret : system }],
			record: snapshot => store.append(id, [{ type: 'request', taskId, snapshot }]),
			audit: audit => store.append(id, [{ type: 'audit', taskId, audit }]),
		}, {
			...model, api, address: 'https://example.invalid?token=excluded-key', baseUrl: 'https://example.invalid',
			method: 'POST', headers: { authorization: 'excluded-key' }, source: 'wire',
			body: JSON.stringify(omitted ? { messages: [{ content: secret }] } : payload),
		});
		await observe?.({ phase: 'dispatched' });
	}
	await store.append(id, [finish(taskId)]);
	const log = await readFile(path(id), 'utf8');
	assert.equal(occurrences(log, system), 1);
	assert.equal(occurrences(log, question), 1);
	assert.equal(occurrences(log, tools[0]!.description), 1);
	assert.ok(!log.includes(secret) && !log.includes('excluded-key'));
	const details = await open().modelTraces!.read(id, undefined, signal);
	assert.equal(details.length, 5);
	for (const [i, row] of details.entries()) {
		assert.deepEqual(row.snapshot.inputs, [attachment]);
		assert.deepEqual(row.snapshot.body, payloads[i]?.payload);
		if (i >= payloads.length) assert.match(row.snapshot.bodyText!, /omitted/u);
	}
});

void test('同一请求的失败、重试、工具输入和最终消息保持独立，子线程的同名请求互不串用', async t => {
	const { store, open, path, root } = await fixture(t);
	const id = 'threads', task = 'task', key = 'reused';
	const initial = stream(task, key, '第一次的部分输出', 'error');
	const retry = stream(task, key, '第二次实际输出', 'ok', 1);
	const tool: StreamBatch = { ...retry.batch, deltas: [{ kind: 'tool-input', contentIndex: 1, dt: 2, text: '{"a":3}' }] };
	const changed = '界面整理过的回答';
	await store.append(id, [start(id, task), request(task, key), initial, request(task, key, body, 1),
		{ type: 'stream', taskId: task, batch: { ...tool, end: undefined } }, retry,
		messages(task, { role: 'assistant', id: key, content: changed, requestAttempt: 0, requestSend: 1 }), finish(task)]);
	await Promise.all(['worker', 'helper'].map(async thread => {
		const child = thread + ' 的独立输出';
		const rows = [request(task, key), request(task, key, body, 1), stream(task, key, child, 'ok', 1),
			messages(task, { role: 'assistant', id: key, content: child, requestAttempt: 0, requestSend: 1 })];
		await store.subagentThreads.append(id, thread, rows.map(entry => ({ agentId: thread, record: { kind: 'run', entry } })));
		const file = join(root, id, 'subagents', thread + '.jsonl');
		const raw = await readFile(file);
		await writeFile(file + '.gz', gzipSync(raw));
		await rm(file);
		assert.equal((await open().subagentThreads.read(id, thread)).length, 4);
	}));
	const details = await open().modelTraces!.read(id, undefined, signal);
	assert.equal(details.length, 6);
	for (const row of details) {
		assert.deepEqual(row.snapshot.body, body);
		if (row.thread && row.send === 1) assert.equal(row.message?.content, row.thread + ' 的独立输出');
	}
	const [failed, success] = details.filter(r => !r.thread);
	assert.equal(failed!.status, 'failed');
	assert.deepEqual(failed!.batches, [initial.batch]);
	assert.equal(success!.message!.content, changed);
	assert.deepEqual(success!.batches.map(b => b.deltas[0]!.text), ['{"a":3}', '第二次实际输出']);
	assert.ok((await readFile(path(id), 'utf8')).includes(changed));
});

void test('损坏诊断引用会明确拒绝详情和分叉，聊天及其他请求仍可打开。损坏正文不能默默当成空消息', async t => {
	const { path, store, open } = await fixture(t);
	const id = 'damaged';
	await store.append(id, [start(id, 'a'), messages('a', { role: 'user', content: question }),
		request('a', 'one', { system }), request('a', 'two', { system }), finish('a')]);
	const file = path(id);
	const before = (await readFile(file, 'utf8')).trimEnd().split('\n');
	const corrupt = (type: string) => before.map(line => {
		if (!isSharedLine(line)) return line;
		const frame = JSON.parse(line) as { data: { type: string }; refs: number[][] };
		if (frame.data.type !== type) return line;
		frame.refs[0]![1] = 999_999_999;
		return JSON.stringify(frame);
	}).join('\n') + '\n';
	await writeFile(file, corrupt('request'));
	const damaged = open();
	assert.equal((await damaged.load(id)).runs[0]!.state.messages[0]!.content, question);
	const requests = (await damaged.modelTraces!.list(signal)).sessions[0]!.requests;
	assert.deepEqual((await damaged.modelTraces!.read(id, requests[0]!.key, signal))[0]!.snapshot.body, { system });
	await assert.rejects(damaged.modelTraces!.read(id, requests[1]!.key, signal), /共享内容/u);
	await assert.rejects(damaged.fork(id, 'a'), /校验失败/u);
	await assert.rejects(verifyConversationBody(file, id), /校验失败/u);
	assert.equal(await readFile(file, 'utf8'), corrupt('request'));
	await writeFile(file, corrupt('messages'));
	await assert.rejects(open().load(id), /校验失败/u);
});

void test('磁盘写到半行报错后，重试只引用有效前缀，不会依赖未落盘的内容', async t => {
	const { store, open, path } = await fixture(t);
	const id = 'disk', file = path(id);
	await store.append(id, [start(id, 'a'), messages('a', { role: 'user', content: question }), request('a', 'first')]);
	const before = await readFile(file);
	const fresh = { ...body, messages: [...body.messages, { role: 'assistant', content: answer }] };
	const batch = [request('a', 'second', fresh), request('a', 'last', fresh), finish('a')];
	const original = fs.open;
	const failure = new Error('写入中断');
	const hook = t.mock.method(fs, 'open', async (...args: Parameters<typeof fs.open>) => {
		const handle = await original(...args);
		if (args[0] === file) {
			const append = handle.appendFile.bind(handle);
			handle.appendFile = async data => {
				assert.ok(typeof data === 'string');
				await append(Buffer.from(data).subarray(0, 101));
				throw failure;
			};
		}
		return handle;
	});
	await assert.rejects(store.append(id, batch), error => error === failure);
	hook.mock.restore();
	assert.equal((await readFile(file)).length, before.length + 101);
	assert.equal((await open().modelTraces!.read(id, undefined, signal)).length, 1);
	await store.append(id, batch);
	assert.deepEqual((await readFile(file)).subarray(0, before.length), before);
	assert.deepEqual((await open().modelTraces!.read(id, undefined, signal)).map(row => row.snapshot.body), [body, fresh, fresh]);
	assert.equal((await open().load(id)).runs[0]!.state.messages[0]!.content, question);
	await verifyConversationBody(file, id);
});

void test('大块跨行、转义、非标准请求文本、二进制和看似内部字段的用户内容可逐字还原，篡改字节会被发现', async () => {
	const payload = { contents: [{ parts: [{ text: '长正文🪶'.repeat(12_000) }, { text: '\u0000\t"\\\r\n\ud800' }] }],
		tools: [{ name: 'tool', args: { text: question, data: ['}', '"', '[', '\\', 1] } }],
		custom: { type: 'shared', rv: 2, data: { text: '正文' }, refs: [[1, 0, 3]] }, nested: { arguments: { input: { text: question } } } };
	const a = request('t', 'one', payload), b = request('t', 'two', payload);
	a.snapshot.bodyText = b.snapshot.bodyText = JSON.stringify(payload, null, 2);
	const binary = request('t', 'binary', null), second = request('t', 'binary2', null);
	delete binary.snapshot.body;
	delete second.snapshot.body;
	binary.snapshot.bodyBase64 = second.snapshot.bodyBase64 = Buffer.from([0, 255, 0, 100, 249]).toString('base64');
	const input: ConversationEntry[] = [a, b, binary, second, messages('t', { role: 'assistant', content: answer, rawAssistant: emptyModelResponse(answer).raw })];
	const writer = new ContentWriter();
	let packed = '';
	const lines = input.map((entry, i) => {
		const row = { seq: i + 1, ...entry };
		const line = JSON.stringify(row);
		const offset = Buffer.byteLength(packed);
		const saved = writer.encode(row, line, offset);
		packed += saved + '\n';
		return { line, saved, offset };
	});
	const bytes = Buffer.from(packed);
	const reader = contentReader((offset, length) => Promise.resolve(bytes.subarray(offset, offset + length)));
	for (const { line, saved, offset } of lines) assert.equal(isSharedLine(saved) ? await reader(saved, offset) : saved, line);
	assert.ok(isSharedLine(lines[1]!.saved));
	assert.ok(isSharedLine(lines[3]!.saved));
	assert.ok(isSharedLine(lines[4]!.saved));
	const modified = Buffer.from(bytes);
	modified[modified.indexOf('长正文')] = 65;
	const read = contentReader((offset, length) => Promise.resolve(modified.subarray(offset, offset + length)));
	await assert.rejects(read(lines[1]!.saved, lines[1]!.offset), /校验失败/u);
});


function usage(taskId: string, requestId: string, output: number, send = 0): Extract<MainConversationEntry, { type: 'audit' }> {
	return { type: 'audit', taskId, audit: { kind: 'model-usage-checkpoint', requestId, send, attempt: 0, at: 100 + output,
		receipt: { usageStatus: 'provisional', reportStatus: 'reported', reportedUsage: { prompt: 15, cacheRead: 3, output: 1 },
			estimatedUsage: { output, total: output + 15 } } } };
}

void test('紧凑记录逐字还原交错的增量和累计用量，独立读取不需要以前的增量，损坏时拒绝猜测', async () => {
	const writer = new ContentWriter();
	const encoded: string[] = [], original: string[] = [], offsets: number[] = [];
	let position = 0;
	function add(entry: ConversationEntry) {
		const row = { seq: original.length + 1, at: 200 + original.length, rv: 1, sk: true, ...entry };
		const line = JSON.stringify(row);
		const saved = writer.encode(row, line, position);
		offsets.push(position);
		original.push(line);
		encoded.push(saved);
		position += Buffer.byteLength(saved) + 1;
	}
	for (let n = 0; n < 40; n++) {
		const send = n % 2;
		const part = stream('任务', '请求', '𠮷🌱"\\\n' + n, undefined, send);
		part.batch.at = 120 + n;
		part.batch.deltas[0]!.dt = n;
		part.batch.deltas[0]!.kind = send ? 'tool-input' : 'text';
		add(part);
		add(usage('任务', '请求', n, send));
		add({ type: 'audit', taskId: '任务', audit: { kind: 'auxiliary-stream', at: 130 + n, batch: part.batch } });
	}
	add({ type: 'audit', taskId: '任务', audit: { kind: 'model-usage-checkpoint', requestId: '请求', attempt: 0,
		at: 160, send: 0, receipt: { reportStatus: 'reported', usageStatus: 'final', reportedUsage: { output: 0, cacheWrite: 2 } } } });
	add(stream('任务', '请求', '', 'error'));
	assert.equal(encoded.filter(isDeltaLine).length, 114);
	assert.deepEqual(encoded.slice(-2), original.slice(-2));
	const data = Buffer.from(encoded.join('\n') + '\n');
	assert.ok(data.length < Buffer.byteLength(original.join('\n')) * 0.65);
	const restored: string[] = [];
	for await (const line of decodedLines(data, true)) restored.push(line);
	assert.deepEqual(restored, original);
	const read = contentReader((start, size) => Promise.resolve(data.subarray(start, start + size)));
	const at = 117;
	assert.equal(await read(encoded[at]!, offsets[at]!), original[at]);
	const frame = JSON.parse(encoded[at]!) as { ref: number[]; v: unknown[] };
	await assert.rejects(read(JSON.stringify({ ...frame, v: [...frame.v.slice(0, -1), '损坏'] }), offsets[at]!), /校验失败/u);
	await assert.rejects(read(JSON.stringify({ ...frame, ref: [offsets[at], 1_000] }), offsets[at]!), /校验失败/u);
	const damaged = Buffer.from(data);
	damaged[damaged.indexOf('请求')] = 65;
	const broken = contentReader((start, size) => Promise.resolve(damaged.subarray(start, start + size)));
	await assert.rejects(broken(encoded[114]!, offsets[114]!), /校验失败/u);
});

void test('思考检查点晚于正文写入时，强退仍恢复完整草稿和用量，归档后续做只补记一次', async t => {
	const { store, open, path } = await fixture(t);
	const id = 'late-thinking', task = 'a', key = 'assistant:a:1';
	const initial = start(id, task);
	assert.ok(initial.type === 'start');
	const thinking = [{ type: 'thinking' as const, thinking: '思考完毕', contentIndex: 0, durationMs: 50 }];
	const parts = ['思考', '完毕', '回答的前半段', '和后半段🌱'].map((text, i) => {
		const part = stream(task, key, text);
		part.batch.at += i;
		part.batch.deltas[0]!.kind = i < 2 ? 'thinking' : 'text';
		part.batch.deltas[0]!.contentIndex = i < 2 ? 0 : 1;
		return part;
	});
	const end = stream(task, key, '', 'ok');
	await store.append(id, [initial, { type: 'audit', taskId: task, audit: { kind: 'run', phase: 'start', id: 'run', at: 1 } },
		request(task, key), parts[0]!, parts[1]!, usage(task, key, 1), parts[2]!, usage(task, key, 20), parts[3]!]);
	const expected = '回答的前半段和后半段🌱';
	const check = async () => {
		const run = (await open().load(id)).runs[0]!;
		assert.equal(run.state.status, 'interrupted');
		assert.equal(run.recoveredReply?.content, expected);
		assert.equal(run.recoveredReply?.textIndex, 1);
		const trace = (await open().modelTraces!.read(id, undefined, signal))[0]!;
		assert.equal(trace.output, 20);
		assert.equal(trace.cacheRead, 3);
		assert.equal(trace.total, 35);
		return run;
	};
	await check();
	await store.append(id, [messages(task, { role: 'assistant', id: key, incomplete: true, content: '', thinkingBlocks: thinking })]);
	assert.deepEqual((await check()).recoveredReply?.thinkingBlocks, thinking);
	await store.append(id, [end]);
	const plain = await readFile(path(id));
	assert.equal(plain.toString().split('\n').filter(isDeltaLine).length, 3);
	const before = await check();
	await store.archiveInactive(1, Date.now() + 2 * 86_400_000);
	assert.deepEqual(brotliDecompressSync(await readFile(path(id) + '.br')), plain);
	const restored = await check();
	assert.deepEqual(restored, before);
	const reopened = open();
	await trackRun(reopened, initial.task, {}, restored).start(initial.model);
	const resumed = (await open().load(id)).runs[0]!;
	assert.equal(resumed.recoveredReply, undefined);
	assert.deepEqual(resumed.state.messages, before.state.messages);
	assert.deepEqual((await open().modelTraces!.read(id, undefined, signal))[0]!.batches, [...parts, end].map(e => e.batch));
});

void test('半条增量不归档，重启续写先修复尾部，流引用与轨迹在压缩后仍可独立解码', async t => {
	const { store, open, path } = await fixture(t);
	const id = 'torn-delta', task = 'a', key = 'request';
	const parts = [stream(task, key, answer.slice(0, 6)), stream(task, key, answer.slice(6)), stream(task, key, '', 'ok')];
	await store.append(id, [start(id, task), request(task, key), ...parts.slice(0, 2)]);
	const prefix = await readFile(path(id), 'utf8');
	const compact = prefix.trimEnd().split('\n').at(-1)!;
	assert.ok(isDeltaLine(compact));
	const damaged = prefix + compact.slice(0, Math.floor(compact.length / 2));
	await writeFile(path(id), damaged);
	const later = Date.now() + 2 * 86_400_000;
	await store.archiveInactive(1, later);
	assert.equal(await readFile(path(id), 'utf8'), damaged);
	const requestKey = (await open().modelTraces!.list(signal)).sessions[0]!.requests[0]!.key;
	await open().append(id, [parts[2]!, messages(task, { role: 'assistant', id: key, content: answer }), finish(task)]);
	const fixed = await readFile(path(id), 'utf8');
	assert.ok(fixed.startsWith(prefix));
	assert.equal(occurrences(fixed, answer), 0);
	await open().archiveInactive(1, later);
	const archived = path(id) + '.br';
	assert.equal(brotliDecompressSync(await readFile(archived)).toString(), fixed);
	await verifyConversationBody(archived, id);
	const [trace] = await open().modelTraces!.read(id, requestKey, signal);
	assert.deepEqual(trace?.batches, parts.map(p => p.batch));
	assert.equal(trace?.message?.content, answer);
	const fork = await open().fork(id, task);
	await store.delete(id);
	assert.equal((await open().load(fork.id)).runs[0]?.state.messages[0]?.content, answer);
});

void test('关闭压缩仍按设置清理诊断，闲置的主记录和仍活跃的子线程独立归档', async t => {
	const { store, open, path, root } = await fixture(t);
	const id = 'thread-archive', task = 'a', agentId = 'worker', key = 'req';
	const now = Date.now(), day = 86_400_000;
	await store.append(id, [start(id, task), finish(task)]);
	const directory = join(root, id);
	await writeFile(join(directory, 'diagnostics.jsonl'), '');
	const child = join(directory, 'subagents', agentId + '.jsonl');
	const rows = [request(task, key), stream(task, key, '第一段'), usage(task, key, 2),
		stream(task, key, '第二段'), usage(task, key, 8), stream(task, key, '', 'ok')];
	await store.subagentThreads.append(id, agentId, rows.map(entry => ({ agentId, record: { kind: 'run', entry } })));
	const original = await readFile(child);
	assert.equal(original.toString().split('\n').filter(isDeltaLine).length, 2);
	const traces = await store.modelTraces!.read(id, undefined, signal);
	assert.equal(traces[0]?.output, 8);
	assert.equal(traces[0]?.thread, agentId);
	const cleaned: string[] = [];
	await store.archiveInactive(0, now + 3 * day, item => { cleaned.push(item); return true; });
	assert.deepEqual(cleaned, [id]);
	await fs.utimes(path(id), new Date(now - 2 * day), new Date(now - 2 * day));
	await store.archiveInactive(1, now);
	await fs.access(path(id) + '.br');
	assert.deepEqual(await readFile(child), original);
	await store.archiveInactive(1, now + 2 * day);
	assert.deepEqual(brotliDecompressSync(await readFile(child + '.br')), original);
	assert.deepEqual(await open().modelTraces!.read(id, traces[0].key, signal), traces);
	const follow = request(task, 'second');
	await open().subagentThreads.append(id, agentId, [{ agentId, record: { kind: 'run', entry: follow } }]);
	assert.equal((await open().subagentThreads.read(id, agentId)).length, rows.length + 1);
	assert.deepEqual((await open().modelTraces!.read(id, undefined, signal)).map(t => t.snapshot.requestId), [key, 'second']);
});

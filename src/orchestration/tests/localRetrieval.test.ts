import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { nodeFetch } from '../../communication/nodeFetch';
import { captureRequest } from '../../communication/requestSnapshot';
import type { ConversationSnapshot, ConversationStore, Message, ModelRequestSnapshot, QueuedModelDestination, RunContext } from '../../types';
import { createIndex, type Candidate, type VectorRow } from '../semantic/engine';
import { embeddingTemplate, providerEmbeddings, normalizeResponse } from '../../communication/embeddings';
import { createRecall, retrievalQuery } from '../semantic/recall';
import { recipientKey, type Retrieval, trackConversationChanges } from '../semantic/service';
import { chatParts, digest, noteParts, redact, selectEvidence, type Evidence } from '../semantic/sources';
import { openCache, table } from '../semantic/storage';

function history(messages: Message[], instruction = '第二个') {
	return { runs: [{ request: { instruction }, state: { messages, taskId: 'one', createdAt: 123 } }] } as ConversationSnapshot;
}

void test('源分段保留用户短句、可见答复与中途补充，不复制工具、附加引文和推理', () => {
	const snapshot = history([
		{ role: 'user', content: '第二个（附加材料）' },
		{ role: 'assistant', content: '已确认', toolCalls: [{ name: 'Read', id: 'read', input: { text: '内部参数' } }] },
		{ role: 'tool', content: '返回记录', toolName: 'Read' },
		{ role: 'assistant', content: '建议改蓝色' },
		{ role: 'assistant', progressUpdate: true, content: '还在执行' },
		{ role: 'user', content: '等等附加', steerAt: 127, taskPrompt: { instruction: 2, references: 2, quotes: 0 } },
		{ role: 'assistant', incomplete: true, content: '流式残片' },
		{ role: 'assistant', local: true, content: '本地系统提示' },
	]);
	const parts = chatParts(snapshot, 'device');
	assert.deepEqual(parts.map(p => p.text), ['第二个', '已确认', '建议改蓝色', '等等']);
	assert.equal(parts[3]!.time, 127);
	assert.equal(parts[3]!.message, 5);
	assert.equal(chatParts(history([]), 'device')[0]!.text, '第二个');
	const changed = chatParts(history([], '不选了'), 'device')[0]!;
	assert.notEqual(changed.hash, parts[0]!.hash);
	const hit = { doc: 'c:1', key: parts[0]!.key, hash: parts[0]!.hash, score: 1 };
	assert.equal(selectEvidence([hit], new Map([['c:1', { title: '', parts: [changed] }]]), '第二个', 5).length, 0);
});

void test('笔记按标题路径、围栏和行号分段，窗口有重叠且不拆开代理对', () => {
	const text = '# 一\n\n## 二\n正文\n\n~~~js\n# 伪标题\n~~~\n\n' + '🍀'.repeat(400);
	const parts = noteParts('文件夹/示例.md', text, ['代称']);
	assert.equal(parts[1]!.heading, '示例 › 代称 › 一 › 二');
	assert.equal(parts[1]!.line, 3);
	assert.equal(parts[1]!.endLine, 4);
	assert.equal(parts[2]!.line, 6);
	assert.equal(parts.at(-1)!.line, 10);
	assert.equal(parts.at(-1)!.heading, parts[1]!.heading);
	assert.ok(parts.every(p => p.text.length <= 320 && !/[\uD800-\uDFFF]/u.test(p.text)));
	assert.ok(parts.slice(3).reduce((n, p) => n + p.text.length, 0) > 800);
	assert.doesNotMatch(redact('密码=hidden\napi_key: hidden\n-----BEGIN PRIVATE KEY-----\nhidden'), /hidden/u);
});

void test('同一引擎联合语义、关键词、编号和时间过滤，替换时撤掉旧倒排项且复用未变向量', () => {
	const apply = createIndex();
	const [first, second] = chatParts(history([{ role: 'user', content: '草案' }, { role: 'assistant', content: '飞往北方' }], '项目 AX-948 每周简报'), 'device');
	const vector = new Float32Array([1, 0]);
	const other = new Float32Array([0, 1]);
	const doc = 'c:one';
	const parts = [first!, second!];
	apply({ type: 'put', doc, parts, cached: [] });
	const cached = apply({ type: 'vectors', doc, vectors: [[first!.hash, other], [second!.hash, vector]] }) as VectorRow[];
	apply({ type: 'put', doc: 'c:two', parts: [{ ...first!, workspace: 'elsewhere' }], cached });
	const query = { type: 'search' as const, query: '简报', docs: [doc, 'c:two'], vector, workspace: '' };
	const both = apply(query) as Candidate[];
	assert.equal(both.length, 2);
	assert.equal(both.find(h => h.cosine)?.key, second!.key);
	assert.equal(both.find(h => h.lexical)?.key, first!.key);
	assert.equal((apply({ ...query, query: 'ax-948' }) as Candidate[]).length, 1);
	assert.deepEqual(apply({ ...query, query: 'ax-949' }), []);
	assert.deepEqual(apply({ ...query, after: 124 }), []);
	assert.deepEqual(apply({ ...query, role: 'assistant', vector: undefined }), []);
	const reused = apply({ type: 'put', doc, parts: [second!], cached }) as VectorRow[];
	assert.deepEqual(reused[0]!.vector, vector);
	assert.deepEqual(apply({ ...query, vector: undefined }), []);
	apply({ type: 'remove', doc });
	assert.deepEqual(apply(query), []);
});

void test('同一轮提案与选择按角色区分，修订优先且可取回邻接句', () => {
	const parts = chatParts(history([{ role: 'user', content: '' }, { role: 'assistant', content: '建议保留蓝色' },
		{ role: 'user', content: '最终改为绿色', steerAt: 125 }], '原来用蓝色'), 'device');
	const hits = parts.map(p => ({ doc: 'c:1', key: p.key, hash: p.hash, score: 1 }));
	const selected = selectEvidence(hits, new Map([['c:1', { title: '', parts }]]), '我最后决定用什么颜色', 4);
	assert.equal(selected[0]!.text, '最终改为绿色');
	assert.equal(selected[0]!.related?.[0]?.role, 'assistant');
	assert.equal(selected.length, 2);
});

void test('缓存只保存可重建的向量，分区、模型、尺寸、破损数据、过时提交和删除互不干扰', async t => {
	const root = await realpath(await mkdtemp(join(tmpdir(), 'scribe-index-')));
	t.after(() => rm(root, { recursive: true, force: true }));
	await mkdir(join(root, '.scribe-ai'));
	const db = await openCache(root, 'test');
	const chats = table(db, 'chats');
	const notes = table(db, 'notes');
	const key = '机密记录';
	const model = 'm-v1';
	const rows = [{ hash: digest('机密内容'), vector: new Float32Array([0.6, 0.8]) }];
	await chats.write(key, model, rows, () => true);
	const path = join(db, 'chats', digest(key) + '.json');
	assert.doesNotMatch(await readFile(path, 'utf8'), /机密/u);
	assert.deepEqual(await chats.read(key, model), rows);
	assert.deepEqual(await notes.read(key, model), []);
	assert.deepEqual(await chats.read(key, 'm-v2'), []);
	assert.deepEqual(await chats.read(key, model, 512), []);
	await chats.write(key, model, [], () => false);
	assert.deepEqual(await chats.read(key, model), rows);
	await writeFile(path, '{');
	assert.deepEqual(await chats.read(key, model), []);
	await chats.prune(new Set());
	assert.deepEqual(await readdir(join(db, 'chats')), []);
});

void test('本机批量向量按编号排序、单位化，拒绝维度漂移、异常数值和重定向', async t => {
	const vectors = normalizeResponse({ data: [{ index: 1, embedding: [3, 4] }, { index: 0, embedding: [0, 1] }] }, 2);
	assert.ok(Math.abs(vectors[1]![0]! - 0.6) < 1e-6);
	assert.deepEqual([...vectors[0]!], [0, 1]);
	for (const embedding of [[0, 0], [2, NaN], [0, 1, 2]]) {
		assert.throws(() => normalizeResponse({ data: [{ index: 0, embedding }] }, 1, 2));
	}
	assert.match(embeddingTemplate('bge-small-zh', true, '预算'), /^为这个句子/u);
	let calls = 0;
	const server = createServer((req, res) => {
		assert.equal(req.url, '/v1/embeddings');
		assert.equal(req.headers.authorization, undefined);
		calls++;
		if (calls === 1) res.end(JSON.stringify({ data: [{ index: 0, embedding: [1, 0] }] }));
		else { res.writeHead(302, { Location: '/elsewhere' }); res.end(); }
	});
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	t.after(() => { server.close(); });
	const address = server.address();
	assert.ok(address && typeof address !== 'string');
	const send = () => providerEmbeddings({ providerId: 'local', model: 'm', input: ['问题'], query: true, signal: new AbortController().signal },
		{ api: 'openai-completions', baseUrl: 'http://127.0.0.1:' + address.port + '/v1', source: 'configured' }, { read: async () => undefined }, nodeFetch);
	assert.equal((await send())[0]?.[0], 1);
	await assert.rejects(send());
	assert.equal(calls, 2);
});

void test('只消费已提交变更，写入失败不触发索引刷新', async () => {
	const seen: string[] = [];
	const store = trackConversationChanges({
		append: (id: string) => id === 'bad' ? Promise.reject(new Error('failure')) : Promise.resolve(),
		delete: () => Promise.resolve(),
		fork: () => Promise.resolve({ id: 'copy' }),
	} as unknown as ConversationStore, { changed: (id: string) => seen.push(id) } as unknown as Retrieval);
	const entry = { type: 'messages' as const, taskId: 'test', messages: [] };
	await assert.rejects(store.append('bad', [entry]));
	await store.append('one', [entry]);
	await store.delete('two');
	await store.fork('one');
	assert.deepEqual(seen, ['one', 'two', 'copy']);
});

void test('历史原话只在主动查询时展开，存储、过期引用和非授权地址不携带原文，也不自动注入', async () => {
	const route = { providerId: 'test', model: 'local', baseUrl: 'https://example.org/v1', fingerprint: 'x' } as QueuedModelDestination;
	const ctx = { signal: new AbortController().signal, task: { request: { instruction: '我上次决定什么', conversationId: 'here' } },
		permissions: { canSendOutbound: () => true } } as RunContext;
	const item: Evidence = { source: 'chats', id: 'other', title: '样本', key: '1', hash: 'h', role: 'user', score: 1, cosine: 0.8, text: '我选了岛屿' };
	let present = true;
	ctx.task.request.reading = { at: Date.now(), recipient: recipientKey(route), chats: 'authorized' };
	const stub = { version: 2, stamp: () => 2, recipient: recipientKey, canRead: () => stub.version === 2,
		chats: { search: () => Promise.resolve({ items: [item] }), verify: () => Promise.resolve(present) } };
	const index = stub as unknown as Retrieval;
	const recall = createRecall(index, ctx, route);
	assert.equal(createRecall(index, ctx, { ...route, fingerprint: 'new' }).enabled(), false);
	const token = await recall.lookup('选择', 'chats');
	assert.doesNotMatch(token, /岛屿/u);
	const m: Message = { role: 'tool', content: token, toolName: 'SearchLocal' };
	const expanded = await recall.project([m], 50000, false);
	assert.match(expanded.messages[0]!.content, /岛屿/u);
	assert.equal(await expanded.valid('https://example.org/v1/responses'), true);
	assert.equal(await expanded.valid('https://other.example.org/v1/responses'), false);
	// 聊天原话启用后也不会在每轮自动注入，只有主动调用 SearchLocal 才展开。
	const automatic = await recall.project([], 50000, true);
	assert.equal(automatic.context, undefined);
	assert.equal((await recall.project([], 500, true)).context, undefined);
	present = false;
	assert.equal(await expanded.valid(), false);
	stub.version++;
	assert.equal(recall.enabled(), false);
	assert.doesNotMatch((await recall.project([m], 50000, false)).messages[0]!.content, /岛屿/u);
});

void test('已授权片段不会在请求正文、二进制副本和提示来源审计中再次持久化', async () => {
	const saved: ModelRequestSnapshot[] = [];
	await captureRequest({
		containsLocalEvidence: true, taskId: 'run', requestId: 'm', attempt: 0,
		record: async row => { saved.push(row); },
		audit: () => assert.fail('不要另存历史原文'),
		sources: [{ tag: 'reference-material', text: '仅本轮可见' }],
	}, {
		method: 'POST', address: 'https://example.org/chat', baseUrl: 'https://example.org', api: 'test',
		providerId: 'test', model: 'local', headers: {}, body: JSON.stringify({ value: '仅本轮可见' }), source: 'wire',
	});
	assert.equal(saved.length, 1);
	assert.ok(saved[0]!.bodyBytes > 0);
	assert.equal(saved[0]!.bodyBase64, undefined);
	assert.doesNotMatch(JSON.stringify(saved), /仅本轮可见/u);
});

void test('标题和纯收件回复完整进入索引，查询结果优先展示原文，明确查找收件回复时仍可命中', () => {
	const messages = chatParts(history([{ role: 'user', content: '选湖蓝色' }, { role: 'assistant', content: '记下了。' }], '选湖蓝色'), 'device');
	const notes = noteParts('选择.md', '# 决策\n\n最后确定湖蓝色。');
	const data = new Map([['n:n', { title: 'note', parts: notes }], ['c:c', { title: 'chat', parts: messages }]]);
	const hits = [...data].flatMap(([doc, { parts }]) => parts.map(p => ({ doc, hash: p.hash, key: p.key, score: 1 })));
	assert.equal(hits.length, 4);
	const results = selectEvidence(hits, data, '湖蓝色', 8);
	assert.deepEqual(results.map(r => r.text).sort(), ['最后确定湖蓝色。', '选湖蓝色'].sort());
	assert.equal(results.find(r => r.role)?.related?.length, 0);
	assert.ok(selectEvidence(hits, data, '记下了', 8).some(r => r.text === '记下了。'));
});

void test('只查编号保持精确，复合问题能同时取回同篇笔记正文和没有编号的聊天偏好', () => {
	const index = createIndex();
	const notes = noteParts('活动.md', '# 春日读书会\n\n周六下午三点在图书馆举行春日读书会。\n\n项目代号 QZ-712。');
	const chats = chatParts(history([], '请记住我对读书会的偏好，签到桌要放淡紫色雨伞。'), 'device');
	for (const [doc, parts] of [['n:note', notes], ['c:chat', chats]] as const) index({ type: 'put', doc, parts, cached: [] });
	const hits = (query: string) => index({ type: 'search', docs: ['n:note', 'c:chat'], query }) as Candidate[];
	assert.deepEqual(hits('QZ-713'), []);
	assert.equal(hits('QZ-712').length, 1);
	const mixed = hits('QZ-712 的读书会在哪里、什么时候？我的签到桌偏好是什么？');
	assert.equal(mixed[0]?.hash, notes.at(-1)?.hash);
	assert.ok(mixed.some(h => h.hash === notes[1]?.hash));
	assert.ok(mixed.some(h => h.hash === chats[0]?.hash));
	assert.ok(hits('QZ-712 签到桌偏好').some(h => h.hash === chats[0]?.hash));
	assert.equal(hits('QZ-719 的项目代号').some(h => h.hash === notes.at(-1)?.hash), false);
	assert.equal(hits('我的在哪里是什么').length, 0);
	const unrelated = chatParts(history([], '处理错误时需要检索验证编号，检查项目资料和记录。'), 'device');
	index({ type: 'put', doc: 'c:chat', parts: [...chats, ...unrelated], cached: [] });
	for (const question of ['检索验证编号 ZXVV-95738609911', '项目 ZXVV-95738609911 是什么', '处理错误 E_ACK_409', '请查代码 ZXVV-123，是什么问题']) {
		assert.deepEqual(hits(question), [], question);
	}
});

void test('自动检索只剔除明确的回复格式限制，保留多个问题和真实否定内容', () => {
	assert.equal(retrievalQuery('请主动调用一次本地检索工具，在笔记范围补查“海水稻直播示范田播种”，然后仅回答最适合的月份。不要修改任何文件。'), '海水稻直播示范田播种');
	assert.equal(retrievalQuery('查找“QZ-712”，再查找“签到桌”。'), '查找“QZ-712”，再查找“签到桌”。');
	assert.equal(retrievalQuery('如何设置不要修改文件的权限？'), '如何设置不要修改文件的权限？');
	assert.equal(retrievalQuery('为什么不要上传云端？请用一句话回答。'), '为什么不要上传云端');
	assert.equal(retrievalQuery('Search for "project launch". Answer only with the date.'), 'project launch');
});

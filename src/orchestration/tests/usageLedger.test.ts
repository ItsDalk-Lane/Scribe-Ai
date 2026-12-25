import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { isUsageRecord, openUsageLedger, usageMonthFile, usageRecord, type UsageRecord } from '../storage/usageLedger';
import type { ModelUsageEvent } from '../../types';

const entry = (at: number, extra: Partial<UsageRecord> = {}): UsageRecord =>
	({ at, providerId: 'p', model: 'm', kind: 'main', total: 100, ...extra });

void test('a usage record keeps reported totals, adds cache use to a bare input count and falls back to estimates', () => {
	const base: ModelUsageEvent = { at: 1, providerId: 'p', model: 'm', kind: 'main', receipt: {} };
	assert.deepEqual(usageRecord({ ...base, receipt: { reportedUsage: { prompt: 12, cacheRead: 8, cacheWrite: 2, output: 3, total: 15 }, cost: 0.5 } }),
		{ at: 1, providerId: 'p', model: 'm', kind: 'main', prompt: 12, cacheRead: 8, cacheWrite: 2, output: 3, total: 15, cost: 0.5 });
	// Anthropic 等协议报告的输入数不含缓存读写部分，也没有合计。
	assert.deepEqual(usageRecord({ ...base, receipt: { reportedUsage: { input: 2, cacheRead: 8, cacheWrite: 2, output: 3 } } }),
		{ at: 1, providerId: 'p', model: 'm', kind: 'main', prompt: 12, cacheRead: 8, cacheWrite: 2, output: 3, total: 15 });
	// 服务商没有回执时，通信层给出提示词估算，并以它作为合计。
	assert.deepEqual(usageRecord({ ...base, receipt: { estimatedUsage: { prompt: 40, total: 40 } } }), { at: 1, providerId: 'p', model: 'm', kind: 'main', total: 40 });
	assert.deepEqual(usageRecord({ ...base, kind: 'summary', receipt: { reportedUsage: { output: 3 }, estimatedUsage: { prompt: 10, output: 4 } } }),
		{ at: 1, providerId: 'p', model: 'm', kind: 'summary', output: 4, total: 14 });
	assert.deepEqual(usageRecord({ ...base, receipt: {} }), { at: 1, providerId: 'p', model: 'm', kind: 'main', total: undefined });
});

async function temporary(t: { after: (run: () => unknown) => unknown }) {
	const root = await realpath(await mkdtemp(join(tmpdir(), 'scribe-usage-ledger-')));
	t.after(() => rm(root, { recursive: true, force: true }));
	return root;
}

void test('knowledge usage records stay compatible and standalone traces keep metadata only', async (t) => {
	assert.equal(isUsageRecord(entry(1, { kind: 'knowledge' })), true);
	assert.equal(isUsageRecord(entry(1, { kind: 'quick-action' })), true);
	const root = await temporary(t);
	const { openStandaloneTraces } = await import('../storage/standaloneTraces');
	const standalone = openStandaloneTraces(join(root, 'traces'));
	const at = new Date(2026, 11, 3, 9).getTime();
	await standalone.record({
		at, endedAt: at + 100, providerId: 'p', model: 'm', api: 'openai-completions',
		baseUrl: 'https://example.invalid', address: 'https://example.invalid/v1/chat/completions',
		kind: 'knowledge', status: 'ended', httpStatus: 200,
		receipt: { reportedUsage: { prompt: 10, output: 5, total: 15 } },
		system: '机密原文-系统提示', messages: [{ role: 'user', content: '机密原文-片段' }],
		output: '机密提炼摘要', error: '错误含机密原文',
	});
	const raw = await readFile(join(root, 'traces', usageMonthFile(at)), 'utf8');
	assert.doesNotMatch(raw, /机密原文|机密提炼摘要/u);
	assert.match(raw, /"source":"knowledge"/u);
	assert.match(raw, /"total":15/u);
	const signal = new AbortController().signal;
	const list = await standalone.traces.list(signal);
	const session = list.sessions.find((item) => item.id === '__standalone__:knowledge');
	assert.ok(session);
	const details = await standalone.traces.read(session.id, session.requests[0]!.key, signal);
	assert.equal(details.length, 1);
	assert.deepEqual(details[0]!.snapshot.body, { messages: [] });
	assert.equal(details[0]!.message, undefined);
	assert.equal(details[0]!.error, undefined);
});

void test('standalone traces redact knowledge and local-evidence addresses without changing ordinary requests', async (t) => {
	const root = await temporary(t);
	const { openStandaloneTraces } = await import('../storage/standaloneTraces');
	const standalone = openStandaloneTraces(join(root, 'traces'));
	const at = new Date(2026, 11, 3, 9).getTime();
	const receipt = { reportedUsage: { prompt: 4, output: 2, total: 6 } };
	await standalone.record({
		at, endedAt: at + 1, providerId: 'p', model: 'm', api: 'openai-completions',
		baseUrl: 'https://user:pass@example.invalid/v1?fixture=URL_METADATA#frag',
		address: 'not a url URL_METADATA',
		kind: 'knowledge', status: 'ended', receipt,
		system: '机密原文', messages: [{ role: 'user', content: '机密原文' }], output: '机密摘要', error: '机密错误',
	});
	await standalone.record({
		at: at + 10, endedAt: at + 11, providerId: 'p', model: 'm', api: 'openai-completions',
		baseUrl: 'https://example.invalid/v1?fixture=URL_METADATA',
		address: 'https://example.invalid/v1/chat?fixture=URL_METADATA#frag',
		kind: 'main', status: 'ended', receipt, redactContent: true,
		messages: [{ role: 'user', content: '机密原文' }],
	});
	const raw = await readFile(join(root, 'traces', usageMonthFile(at)), 'utf8');
	assert.doesNotMatch(raw, /URL_METADATA|user:pass|frag|机密/u);
	const [knowledge, localEvidence] = raw.trim().split('\n').map((line) => JSON.parse(line) as { baseUrl: string; address: string });
	assert.equal(knowledge?.baseUrl, 'https://example.invalid/v1');
	assert.equal(knowledge?.address, 'redacted');
	assert.equal(localEvidence?.baseUrl, 'https://example.invalid/v1');
	assert.equal(localEvidence?.address, 'https://example.invalid/v1/chat');

	const normal = openStandaloneTraces(join(root, 'normal'), () => -1);
	const normalAt = at + 20;
	await normal.record({
		at: normalAt, endedAt: normalAt + 1, providerId: 'p', model: 'm', api: 'openai-completions',
		baseUrl: 'https://example.invalid/v1?route=keep', address: 'https://example.invalid/v1/chat?route=keep',
		kind: 'quick-action', status: 'ended', receipt, messages: [],
	});
	const kept = JSON.parse((await readFile(join(root, 'normal', usageMonthFile(normalAt)), 'utf8')).trim()) as { baseUrl: string; address: string };
	assert.equal(kept.baseUrl, 'https://example.invalid/v1?route=keep');
	assert.equal(kept.address, 'https://example.invalid/v1/chat?route=keep');
});

void test('usage ledger appends one line per request into monthly files and restores them in time order', async (t) => {
	const root = await temporary(t);
	const ledger = openUsageLedger(join(root, 'usage'));
	assert.equal(ledger.firstAt(), undefined);
	// 创建时不访问磁盘，首次写入才建立目录。
	assert.deepEqual(await readdir(root), []);
	const early = new Date(2026, 0, 2, 0, 5).getTime();
	const late = new Date(2026, 11, 31, 23, 59).getTime();
	const summary = entry(early, { kind: 'summary', prompt: 50, output: 50, cacheRead: 40 });
	await Promise.all([ledger.record(entry(late)), ledger.record(summary)]);
	assert.deepEqual((await readdir(join(root, 'usage'))).sort(), ['2026-01.jsonl', '2026-12.jsonl']);
	assert.equal(await readFile(join(root, 'usage', usageMonthFile(early)), 'utf8'), JSON.stringify(summary) + '\n');

	let notified = 0;
	const unsubscribe = ledger.subscribe(() => { notified++; });
	const latest = entry(late + 60_000);
	await ledger.record(latest);
	await ledger.record(entry(late + 120_000));
	unsubscribe();
	assert.equal(notified, 2);

	const restored = openUsageLedger(join(root, 'usage'));
	assert.deepEqual(await restored.load(), [summary, entry(late), latest, entry(late + 120_000)]);
	assert.equal(restored.firstAt(), early);
});

void test('usage ledger skips blank, unparsable and malformed lines instead of failing the whole ledger', async (t) => {
	const root = await temporary(t);
	await mkdir(join(root, 'usage'));
	const at = new Date(2026, 11, 3, 8, 30).getTime();
	const valid = entry(at);
	const malformed = [
		JSON.stringify({ ...valid, kind: 'unknown' }),
		JSON.stringify({ ...valid, total: -1 }),
		JSON.stringify({ ...valid, output: 'many' }),
		JSON.stringify({ ...valid, at: 0 }),
		JSON.stringify({ ...valid, model: '' }),
	];
	await writeFile(join(root, 'usage', '2026-12.jsonl'), [
		JSON.stringify(valid), '', '{broken', ...malformed,
	].join('\n') + '\n{"at":1,"providerId":"p","model":"m","kind":"main","tot');
	await writeFile(join(root, 'usage', 'notes.txt'), 'not a ledger month');
	const ledger = openUsageLedger(join(root, 'usage'));
	assert.deepEqual(await ledger.load(), [valid]);
	assert.equal(ledger.firstAt(), at);
	assert.equal(isUsageRecord(valid), true);
	assert.equal(isUsageRecord(malformed.map((line) => JSON.parse(line) as unknown).at(0)), false);

	// 强制退出留下的半行在下次追加前被截掉，新记录不会接在半行后面；文件其余内容保持不变。
	const next = entry(at + 60_000, { kind: 'review' });
	const before = await readFile(join(root, 'usage', '2026-12.jsonl'), 'utf8');
	await ledger.record(next);
	const after = await readFile(join(root, 'usage', '2026-12.jsonl'), 'utf8');
	assert.equal(after, before.slice(0, before.lastIndexOf('\n') + 1) + JSON.stringify(next) + '\n');
	assert.equal(after.includes('{"at":1,"providerId":"p","model":"m","kind":"main","tot'), false);
	assert.deepEqual(await openUsageLedger(join(root, 'usage')).load(), [valid, next]);
});

void test('usage ledger truncates an unterminated tail even when no complete line precedes it', async (t) => {
	const root = await temporary(t);
	await mkdir(join(root, 'usage'));
	await writeFile(join(root, 'usage', '2026-12.jsonl'), '{"at":1,"providerId":"p","model":"m","kind":"mai');
	const ledger = openUsageLedger(join(root, 'usage'));
	const only = entry(new Date(2026, 11, 5).getTime());
	await ledger.record(only);
	assert.equal(await readFile(join(root, 'usage', '2026-12.jsonl'), 'utf8'), JSON.stringify(only) + '\n');
	assert.deepEqual(await ledger.load(), [only]);
});

void test('独立正文到期立即从详情隐藏，清理保留累计用量和月文件中的其他条目', async t => {
	const { openStandaloneTraces } = await import('../storage/standaloneTraces');
	const root = await temporary(t);
	const directory = join(root, 'traces');
	const day = 86_400_000;
	let now = new Date(2026, 10, 30, 9).getTime(), days = -1;
	const traces = openStandaloneTraces(directory, () => days, () => now);
	const ledger = openUsageLedger(root);
	const record = async (text: string) => {
		const event = { at: now, kind: 'completion' as const, providerId: 'p', model: 'm',
			receipt: { reportedUsage: { prompt: 5, output: 2, total: 7 } } };
		await ledger.record(usageRecord(event));
		await traces.record({ ...event, endedAt: now, status: 'ended', api: 'test', baseUrl: 'https://example.invalid?body=' + text,
			address: 'https://example.invalid/call?body=' + text, system: text, messages: [{ role: 'user', content: text }], output: text, error: text });
	};
	const firstMonth = usageMonthFile(now);
	await record('old-note');
	now += 2 * day;
	const secondMonth = usageMonthFile(now);
	await record('current-note');
	assert.notEqual(firstMonth, secondMonth);
	const signal = new AbortController().signal;
	const session = (await traces.traces.list(signal)).sessions[0]!;
	const [first, second] = session.requests;
	assert.match(first!.key, /^2026-11:/u);
	const detail = (key: string) => traces.traces.read(session.id, key, signal);
	assert.match(JSON.stringify(await detail(first!.key)), /old-note/u);
	days = 1;
	assert.doesNotMatch(JSON.stringify(await detail(first!.key)), /old-note/u);
	assert.match(JSON.stringify(await detail(second!.key)), /current-note/u);
	let invalidated = 0;
	traces.traces.onContentChange!(() => { invalidated++; });
	const ledgerBefore = await readFile(join(root, firstMonth), 'utf8');
	assert.equal(await traces.sweep(), 1);
	assert.equal(await traces.sweep(), 0);
	assert.equal(invalidated, 1);
	assert.doesNotMatch(await readFile(join(directory, firstMonth), 'utf8'), /old-note/u);
	assert.equal(await readFile(join(root, firstMonth), 'utf8'), ledgerBefore);
	days = 0;
	await Promise.all([traces.clearContent(), record('no-new-body')]);
	assert.equal(invalidated, 2);
	assert.doesNotMatch(await readFile(join(directory, secondMonth), 'utf8'), /current-note|no-new-body/u);
	assert.doesNotMatch(JSON.stringify(await detail(second!.key)), /current-note/u);
	const requests = (await traces.traces.list(signal)).sessions[0]!.requests;
	assert.equal(requests.length, 3);
	assert.equal(requests.reduce((sum, item) => sum + item.total!, 0), 21);
	assert.equal((await ledger.load()).reduce((sum, item) => sum + item.total!, 0), 21);
});

void test('独立请求默认不保存新正文，旧月文件按真实文件名定位，大文件清理保留未识别行并报告', async t => {
	const { openStandaloneTraces } = await import('../storage/standaloneTraces');
	const root = await temporary(t);
	const directory = join(root, 'traces');
	const at = new Date(2026, 3, 1, 0, 1).getTime();
	const store = openStandaloneTraces(directory);
	await store.record({
		at, endedAt: at, providerId: 'p', model: 'm', api: 'test', kind: 'completion', status: 'ended',
		baseUrl: 'https://models.test/?q=unwanted', address: 'https://models.test/v1?q=unwanted',
		messages: [{ role: 'user', content: 'unwanted' }], output: 'unwanted', system: 'unwanted', error: 'unwanted',
		receipt: { reportedUsage: { total: 10 } },
	});
	const current = await readFile(join(directory, usageMonthFile(at)), 'utf8');
	assert.doesNotMatch(current, /unwanted/u);
	// 模拟原设备在另一个时区，存到前一月，旧记录正文超过一次读取缓冲区。
	const previous = join(directory, '2026-03.jsonl');
	const base = JSON.parse(current) as Record<string, unknown>;
	const prior = JSON.stringify({ ...base, id: 'old', messages: [{ role: 'user', content: '旧'.repeat(32_000) }] });
	const malformed = '{"incomplete":';
	await writeFile(previous, prior + '\n' + malformed + '\n' + JSON.stringify({ ...base, id: 'last' }) + '\n');
	const signal = new AbortController().signal;
	const list = await store.traces.list(signal);
	assert.equal(list.unreadable, 1);
	const session = list.sessions[0]!;
	assert.equal(session.requests.length, 3);
	const first = session.requests.find(row => row.key.endsWith(':old'))!;
	assert.equal(first.key, '2026-03:old');
	const read = () => store.traces.read(session.id, first.key, signal);
	assert.match(JSON.stringify(await read()), /旧旧/u);
	await assert.rejects(store.clearContent(), /无法识别/u);
	const cleaned = await readFile(previous, 'utf8');
	assert.ok(cleaned.includes(malformed));
	assert.doesNotMatch(cleaned, /旧旧/u);
	assert.doesNotMatch(JSON.stringify(await read()), /旧旧/u);
	assert.equal((await store.traces.list(signal)).sessions[0]?.requests.length, 3);
});

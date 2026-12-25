import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { textFormat } from '../../textFormat';
import { sendFim } from '../../communication/fim';
import { normalizeSettings } from '../settings/defaults';
import { createCompletionService } from '../completion/pipeline';
import { normalizeCompletionSettings, type CompletionSettings } from '../completion/settings';
import type { ScribeSettings } from '../../types';

const KEY = 'sk-fixture-completion-key';
const NOTE_TEXT = '这是笔记里的私密正文';

function fixture(overrides: Partial<CompletionSettings> = {}, credentialIds: Record<string, string> = { deepseek: 'scribe-ai-deepseek' }) {
	const settings: ScribeSettings = normalizeSettings({
		completion: normalizeCompletionSettings({ enabled: true, ...overrides }),
		communication: { credentialIds, proxyUrl: '', providerNames: {}, baseUrls: {}, protocols: {} },
	});
	const storage = { getSecret: (id: string) => id === 'scribe-ai-deepseek' || id === 'scribe-ai-other' ? KEY : null };
	return { settings, storage };
}

interface Call { url: string; body: Record<string, unknown>; authorization: string }

function responder(reply: () => { status?: number; payload?: unknown } = () => ({})) {
	const calls: Call[] = [];
	const fetcher = async (input: RequestInfo | URL, init?: RequestInit) => {
		init?.signal?.throwIfAborted();
		const headers = new Headers(init?.headers);
		calls.push({ url: typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, body: JSON.parse(String(init?.body as string)) as Record<string, unknown>, authorization: headers.get('authorization') ?? '' });
		const { status = 200, payload } = reply();
		return new Response(JSON.stringify(payload ?? { choices: [{ text: '补全内容', finish_reason: 'stop' }] }), { status });
	};
	return { calls, fetcher };
}

const input = (doc: string, cursor = doc.length, docVersion = 1) => ({ doc, cursor, docVersion });
const live = (doc: string, cursor = doc.length, docVersion = 1) => () => ({ doc, cursor, docVersion });
const reason = (result: { ok: boolean; reason?: string }) => result.ok ? 'ok' : result.reason;

void test('请求体只带 FIM 字段，发往 baseUrl 下的 /completions', async () => {
	const { settings, storage } = fixture();
	const { calls, fetcher } = responder();
	const service = createCompletionService(settings, storage, fetcher);
	const doc = NOTE_TEXT + '光标处';
	const result = await service.request(input(doc), undefined, live(doc));
	assert.equal(result.ok, true);
	assert.equal(result.ok && result.text, '补全内容');
	assert.equal(result.ok && result.meta.mode, 'prose');
	assert.equal(calls.length, 1);
	assert.equal(calls[0]?.url, 'https://api.deepseek.com/beta/completions');
	assert.equal(calls[0]?.authorization, `Bearer ${KEY}`);
	const body = calls[0]?.body ?? {};
	assert.equal(body.model, 'deepseek-flash');
	assert.equal(body.prompt, doc);
	assert.equal(body.stream, false);
	assert.equal(body.temperature, 0.4);
	assert.deepEqual(body.stop, ['\n']);
	assert.equal(body.max_tokens, 56);
	for (const forbidden of ['thinking', 'tools', 'messages', 'top_p', 'frequency_penalty', 'presence_penalty', 'echo', 'logprobs', 'suffix']) {
		assert.ok(!Object.prototype.hasOwnProperty.call(body, forbidden), `不应发送 ${forbidden}`);
	}
});

void test('后文非空时发送，空或仅空白时省略字段', async () => {
	const { settings, storage } = fixture();
	const { calls, fetcher } = responder();
	const service = createCompletionService(settings, storage, fetcher);
	await service.request(input('前文@@后文'.replace('@@', ''), 2), undefined, live('前文后文', 2));
	assert.equal(calls[0]?.body.suffix, '后文');
	await service.request(input('段落结尾'), undefined, live('段落结尾'));
	assert.equal(calls.length, 2);
	assert.ok(!Object.prototype.hasOwnProperty.call(calls[1]?.body ?? {}, 'suffix'));
});

void test('事实字段只采用当前笔记里相同事项的唯一值，缺证据和有冲突都不发请求', async () => {
	const { settings, storage } = fixture({ includeHeadingContext: true });
	const { fetcher, calls } = responder();
	const service = createCompletionService(settings, storage, fetcher);
	const complete = async (marked: string) => {
		const cursor = marked.indexOf('@@');
		const doc = marked.replace('@@', '');
		return service.request({ ...input(doc, cursor), title: '发布笔记' }, undefined, live(doc, cursor));
	};
	const known = [
		['# 发布\n\n发布日期：2026-12-08\n\n发布日期：@@', '2026-12-08'],
		['# 计划\n桌面版发布日期：12月8日\n移动版发布日期：12月17日\n桌面版发布日期是 12 月 @@ 日，随后验收。', '8'],
		['# 计划\n桌面版版本号：v2.3.4\n桌面版版本号：v2.@@.4', '3'],
		['# 计划\n迁移工单号：OPS-43\n迁移工单号：@@', 'OPS-43'],
		['# 移动版\n发布日期：2026-12-17\n# 桌面版\n发布日期：2026-12-08\n发布日期：@@', '2026-12-08'],
	] as const;
	for (const [doc, expected] of known) {
		const result = await complete(doc);
		assert.equal(result.ok && result.text, expected, doc);
	}
	for (const doc of [
		'# 发布\n发布日期是 12 月 @@ 日。',
		'# 发布\n发布日期：2026-12-08\n发布日期：2026-12-09\n发布日期：@@',
		'# 移动版\n发布日期：2026-12-17\n# 桌面版\n发布日期：@@',
		'# 发布\n```text\n发布日期：2026-12-08\n```\n<!--\n发布日期：2026-12-07\n-->\n发布日期：@@',
		'# 计划\n移动版版本号：v3.1.1\n桌面版版本号：@@',
	]) {
		assert.equal(reason(await complete(doc)), 'unverified_fact', doc);
	}
	assert.equal(calls.length, 0);
	const result = await complete('这次发布先验证签名@@，再上传产物。');
	assert.equal(result.ok, true);
	assert.equal(calls.length, 1);
});

void test('经授权的相关原文在同一次 FIM 请求里发送，光标两侧原样保留', async () => {
	const { settings, storage } = fixture({ includeHeadingContext: true });
	const { fetcher, calls } = responder();
	const service = createCompletionService(settings, storage, fetcher);
	const cue = '缓存失效后首先';
	const doc = '## 缓存恢复\n\n' + cue + '清除索引再重建。下一段聊发布记录。\n\n' + '旧记录已归档。'.repeat(400) + '\n\n' + cue + '，随后检查结果。';
	const cursor = doc.indexOf('，');
	const actualInput = { ...input(doc, cursor), title: '运行手册' };
	await service.request(actualInput, undefined, live(doc, cursor));
	const sent = calls[0]?.body;
	assert.match(String(sent?.prompt), /^# 运行手册\n## 缓存恢复\n\n缓存失效后首先清除索引再重建。\n\n/u);
	assert.ok(String(sent?.prompt).endsWith(cue));
	assert.ok(!String(sent?.prompt).includes('下一段聊发布记录'));
	assert.equal(sent?.suffix, '，随后检查结果。');
	assert.ok([...String(sent?.prompt)].length <= 2000);
	const exact = doc.slice(0, cursor) + '。';
	const local = await service.request({ ...actualInput, doc: exact }, undefined, live(exact, cursor));
	assert.equal(local.ok && local.text, '清除索引再重建');
	assert.equal(calls.length, 1);
	settings.completion = normalizeCompletionSettings({ enabled: true, includeHeadingContext: false });
	await service.request(actualInput, undefined, live(doc, cursor));
	assert.ok(!String(calls[1]?.body.prompt).includes('清除索引再重建'));
	assert.ok(!String(calls[1]?.body.prompt).includes('运行手册'));
});

void test('行中按原样发送和插入接缝，去掉原文已有的短后缀', async () => {
	const { settings, storage } = fixture();
	let reply = 'keys are isolated when ';
	const { calls, fetcher } = responder(() => ({ payload: { choices: [{ text: reply, finish_reason: 'stop' }] } }));
	const service = createCompletionService(settings, storage, fetcher);
	const complete = async (before: string, after: string) =>
		service.request(input(before + after, before.length), undefined, live(before + after, before.length));
	const english = await complete('A cache key includes the version so that ', 'different versions never share an entry.');
	assert.equal(calls[0]?.body.prompt, 'A cache key includes the version so that ');
	assert.equal(english.ok && english.text, 'keys are isolated when ');

	reply = '会议';
	assert.equal(reason(await complete('下一步是安排', '会议，并通知各组负责人。')), 'duplicate_suffix');
	reply = '执。';
	const chinese = await complete('付款后须保留电子回', '，以备报销。');
	assert.equal(chinese.ok && chinese.text, '执');
	reply = 'trying to run the tests.';
	assert.equal(reason(await complete('The build failed when ', 'the cache could not be read.')), 'block_conflict');
	reply = 'a';
	const word = await complete('A deterministic result remains predict', 'ble after a restart.');
	assert.equal(word.ok && word.text, 'a');
	reply = 'able and';
	assert.equal(reason(await complete('A deterministic result remains predict', 'able after a restart.')), 'block_conflict');
	reply = '安排';
	assert.equal(reason(await complete('下一步是安排', '会议，并通知各组负责人。')), 'empty');
});

void test('只在有内容依据时续写正文，每次只补一个写作单元', async () => {
	const { settings, storage } = fixture();
	let reply = '先暂停写入。然后核对备份。\n- 通知相关人员';
	const { calls, fetcher } = responder(() => ({ payload: { choices: [{ text: reply, finish_reason: 'stop' }] } }));
	const service = createCompletionService(settings, storage, fetcher);
	const complete = (doc: string) => service.request(input(doc), undefined, live(doc));
	for (const doc of ['', '  ', '所以', '## 概述\n\n', '# 发布周会纪要\n\n## 下一步\n\n', '测试已完成。']) {
		assert.equal(reason(await complete(doc)), 'unsupported', JSON.stringify(doc));
	}
	assert.equal(calls.length, 0);
	const prose = await complete('迁移失败后，');
	assert.equal(prose.ok && prose.text, '先暂停写入。');
	assert.deepEqual(calls[0]?.body.stop, ['\n']);
	assert.equal(calls[0]?.body.max_tokens, 56);

	reply = '  检查构建产物是否完整\n- [ ] 更新说明';
	assert.equal((await complete('## 发布检查\n\n- [x] 检查构建产物是否完整\n- [ ] ')).ok, false);
	reply = ' 核对版本号\n- [ ] 更新说明';
	const item = await complete('## 发布检查\n\n- [x] 检查构建产物是否完整\n- [ ] ');
	assert.equal(item.ok && item.text, '核对版本号');
});

void test('密钥按引用读取，解除链接或未启用时不发请求', async () => {
	const { settings, storage } = fixture({ credentialId: null });
	const { calls, fetcher } = responder();
	const service = createCompletionService(settings, storage, fetcher);
	assert.equal(service.available(), false);
	assert.deepEqual(await service.request(input('笔记正文'), undefined, live('笔记正文')), { ok: false, reason: 'unsupported' });
	assert.equal(calls.length, 0);

	const disabled = fixture({ enabled: false });
	const quiet = responder();
	const off = createCompletionService(disabled.settings, disabled.storage, quiet.fetcher);
	assert.deepEqual(await off.request(input('笔记正文'), undefined, live('笔记正文')), { ok: false, reason: 'unsupported' });
	assert.equal(quiet.calls.length, 0);

	const linked = fixture({ credentialId: 'scribe-ai-other' });
	const ok = responder();
	assert.equal((await createCompletionService(linked.settings, linked.storage, ok.fetcher).request(input('笔记正文'), undefined, live('笔记正文'))).ok, true);
	assert.equal(ok.calls[0]?.authorization, `Bearer ${KEY}`);
});

void test('frontmatter 与数学块不发请求', async () => {
	const { settings, storage } = fixture();
	const { calls, fetcher } = responder();
	const service = createCompletionService(settings, storage, fetcher);
	const doc = '---\ntitle: x\n私密\n---\n正文';
	assert.deepEqual(await service.request(input(doc, 16), undefined, live(doc, 16)), { ok: false, reason: 'unsupported' });
	assert.equal(calls.length, 0);
});

void test('终止原因不可信时丢弃，length 走回退', async () => {
	const { settings, storage } = fixture();
	for (const finishReason of ['content_filter', 'insufficient_system_resource', 'aborted', null]) {
		const { calls, fetcher } = responder(() => ({ payload: { choices: [{ text: '内容', finish_reason: finishReason }] } }));
		const service = createCompletionService(settings, storage, fetcher);
		assert.equal(reason(await service.request(input('笔记正文'), undefined, live('笔记正文'))), 'finish_reason');
		assert.equal(calls.length, 1);
	}
	const capped = responder(() => ({ payload: { choices: [{ text: '第一句。第二句', finish_reason: 'length' }] } }));
	const service = createCompletionService(settings, storage, capped.fetcher);
	const result = await service.request(input('笔记正文'), undefined, live('笔记正文'));
	assert.equal(result.ok && result.text, '第一句。');
});

void test('连续三次限速后熔断，期间不再发请求', async () => {
	const { settings, storage } = fixture();
	const { calls, fetcher } = responder(() => ({ status: 429, payload: { error: { message: 'rate limited' } } }));
	const service = createCompletionService(settings, storage, fetcher);
	for (let i = 0; i < 3; i++) {
		assert.equal((await service.request(input('笔记正文'), undefined, live('笔记正文'))).ok, false);
	}
	assert.equal(calls.length, 3);
	const blocked = await service.request(input('笔记正文'), undefined, live('笔记正文'));
	assert.deepEqual(blocked, { ok: false, reason: 'circuit_open' });
	assert.equal(calls.length, 3);
});

void test('其他失败打断连续计数，不提前熔断', async () => {
	const { settings, storage } = fixture();
	let status = 429;
	const { calls, fetcher } = responder(() => ({ status, payload: {} }));
	const service = createCompletionService(settings, storage, fetcher);
	const once = () => service.request(input('笔记正文'), undefined, live('笔记正文'));
	await once(); await once();
	status = 401;
	await once();
	status = 429;
	await once(); await once();
	assert.equal(reason(await once()), 'http_error');
	assert.equal(calls.length, 6);
});

void test('取消不算失败，也不触发熔断', async () => {
	const { settings, storage } = fixture();
	const { calls, fetcher } = responder(() => ({ status: 500 }));
	const service = createCompletionService(settings, storage, fetcher);
	const controller = new AbortController();
	controller.abort();
	assert.deepEqual(await service.request(input('笔记正文'), controller.signal, live('笔记正文')), { ok: false, reason: 'aborted' });
	assert.equal(calls.length, 0);
	for (let i = 0; i < 3; i++) await service.request(input('笔记正文'), controller.signal, live('笔记正文'));
	const fresh = await service.request(input('笔记正文'), undefined, live('笔记正文'));
	assert.equal(fresh.ok, false);
	assert.equal(calls.length, 1);
});

void test('总超时后静默丢弃并计入熔断', async () => {
	const { settings, storage } = fixture({ timeoutMs: 1000 });
	let calls = 0;
	const fetcher: typeof fetch = async (_input, init) => {
		calls++;
		// 像真实请求的套接字一样保持进程存活，直到超时信号中断等待。
		await delay(5000, undefined, { signal: init?.signal ?? undefined });
		throw new Error('模拟请求未收到超时信号');
	};
	const service = createCompletionService(settings, storage, fetcher);
	const request = () => service.request(input('笔记正文'), undefined, live('笔记正文'));
	for (let attempt = 0; attempt < 3; attempt++) {
		assert.deepEqual(await request(), { ok: false, reason: 'timeout' });
	}
	assert.deepEqual(await request(), { ok: false, reason: 'circuit_open' });
	assert.equal(calls, 3);
});

void test('落地校验：文档、版本或光标变化后丢弃建议，即使新输入恰好匹配建议', async () => {
	const { settings, storage } = fixture();
	const { fetcher } = responder(() => ({ payload: { choices: [{ text: '继续往下写', finish_reason: 'stop' }] } }));
	const service = createCompletionService(settings, storage, fetcher);
	const doc = '笔记正文';
	const same = await service.request(input(doc, doc.length, 3), undefined, live(doc, doc.length, 3));
	assert.equal(same.ok && same.text, '继续往下写');

	const typed = await service.request(input(doc, doc.length, 3), undefined, live(doc + '继续', doc.length + 2, 4));
	assert.equal(reason(typed), 'stale');
	assert.equal(reason(await service.request(input(doc), undefined, live('当前正文'))), 'stale');
	assert.equal(reason(await service.request(input(doc), undefined, live(doc, doc.length, 2))), 'stale');
	assert.equal(reason(await service.request(input(doc), undefined, live(doc, 1))), 'stale');

	const elsewhere = await service.request(input(doc, doc.length, 3), undefined, live('改了别处' + doc, doc.length + 4, 4));
	assert.equal(reason(elsewhere), 'stale');

	const mismatch = await service.request(input(doc, doc.length, 3), undefined, live(doc + '别的', doc.length + 2, 4));
	assert.equal(reason(mismatch), 'stale');
});

void test('自动触发可以续写一条已接受且以句号结尾的建议', async () => {
	const { settings, storage } = fixture({ autoTrigger: true });
	const { calls, fetcher } = responder();
	const service = createCompletionService(settings, storage, fetcher);
	const doc = '已经接受了完整的一句话。';
	assert.equal(reason(await service.request(input(doc), undefined, live(doc))), 'unsupported');
	assert.equal((await service.request({ ...input(doc), automatic: true }, undefined, live(doc))).ok, true);
	assert.equal(calls.length, 1);
});

void test('度量记录终止原因、丢弃原因、缓存命中与耗时', async () => {
	const { settings, storage } = fixture();
	let long = false;
	const { fetcher } = responder(() => ({
		payload: {
			choices: [{ text: long ? '没有句末边界' : '内容', finish_reason: long ? 'length' : 'stop' }],
			usage: { prompt_tokens: 100, completion_tokens: 5, prompt_cache_hit_tokens: 60 },
		},
	}));
	const service = createCompletionService(settings, storage, fetcher);
	await service.request(input('笔记正文'), undefined, live('笔记正文'));
	long = true;
	await service.request(input('笔记正文'), undefined, live('笔记正文'));
	const metrics = service.metrics();
	assert.equal(metrics.total, 2);
	assert.equal(metrics.lengthShare, 0.5);
	assert.equal(metrics.cacheHitRate, 0.6);
	assert.deepEqual(metrics.discards, [['no_boundary', 1]]);
	assert.ok(metrics.medianMs >= 0 && metrics.p95Ms >= metrics.medianMs);
});

void test('服务方说明带出密钥时抹掉，结果与度量不含笔记原文', async () => {
	const { settings, storage } = fixture();
	const { fetcher } = responder(() => ({ status: 401, payload: { error: { message: `bad key ${KEY}` } } }));
	const service = createCompletionService(settings, storage, fetcher);
	const result = await service.request(input(NOTE_TEXT), undefined, live(NOTE_TEXT));
	assert.equal(reason(result), 'http_error');
	assert.ok(!JSON.stringify(result).includes(NOTE_TEXT));
	assert.ok(!JSON.stringify(service.metrics()).includes(NOTE_TEXT));
	await assert.rejects(sendFim({
		baseUrl: 'https://api.deepseek.com/beta', model: 'deepseek-flash', temperature: 0.4,
		prefix: NOTE_TEXT, suffix: '', stop: ['\n\n'], maxTokens: 160,
	}, KEY, new AbortController().signal, fetcher), (error: Error) => !error.message.includes(KEY) && error.message.includes('[已隐藏]'));
});

void test('整份代码和配置沿用缩进与标点，未知文本后缀保留字面符号，Markdown 的排除规则只作用于笔记', async () => {
	const { settings, storage } = fixture({ includeHeadingContext: true });
	const cases = [
		['script.py', 'def total(a, b):\n    ', '    return a * b', 'return a * b'],
		['app.yml', '---\nname: ', 'demo', 'demo'],
		['app.json', '{\n  "port": ', '8080,', '8080,'],
		['noext', '$$ literal ', '*x', '*x'],
		['plain.txt', '# plain text ', '[draft', '[draft'],
	] as const;
	for (const [name, doc, text, expected] of cases) {
		const { calls, fetcher } = responder(() => ({ payload: { choices: [{ text, finish_reason: 'stop' }] } }));
		const result = await createCompletionService(settings, storage, fetcher).request({
			...input(doc), title: 'not-for-plaintext', format: textFormat(name),
		}, undefined, live(doc));
		assert.equal(result.ok && result.text, expected, name);
		assert.equal(calls[0]?.body.prompt, doc);
	}
	assert.deepEqual(textFormat('unknown.extension', 'python'), { kind: 'code', syntax: 'python' });
	assert.deepEqual(textFormat('unknown.extension', 'markdown'), { kind: 'text' });
	assert.deepEqual(textFormat('a.MD'), { kind: 'markdown' });
});

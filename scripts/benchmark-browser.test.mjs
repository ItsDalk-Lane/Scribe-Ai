import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { benchmarkServer, measureRequestChanges, measureRun, pages, verifyArticleText } from './benchmark-browser.mjs';

void test('请求差异只统计计数，区分尾部提醒、历史变化、工具与系统切换', () => {
	const msg = (role, content) => ({ role, content });
	const body = (first, result, tail, tools) => ({ tools, messages: [msg('system', first), msg('user', 'secret'),
		msg('assistant', ''), msg('tool', result), msg('user', tail)] });
	const calls = [body('a', '甲', '1', ['read']), body('a', '甲', '2', ['read']), body('b', '乙', '3', ['read', 'write'])];
	const totals = measureRequestChanges(calls);
	assert.deepEqual(totals, { peakTools: 2, toolChanges: 1, systemChanges: 1, historyRewrites: 1,
		toolResultBytes: 3 * Buffer.byteLength(JSON.stringify(msg('tool', '甲'))) });
	assert.equal(measureRequestChanges([{}]), null);
});

void test('本机目录和样页只提供固定测试文章及相邻数字', async t => {
	const server = benchmarkServer();
	server.listen(0, '127.0.0.1');
	t.after(() => server.close());
	await once(server, 'listening');
	const base = 'http://127.0.0.1:' + server.address().port;
	const catalog = await (await fetch(base + '/catalog/')).text();
	assert.ok(pages.every(page => catalog.includes(page.href)));
	const article = await (await fetch(base + pages[5].href)).text();
	assert.ok(article.includes('<main id="view"></main><script>'));
	assert.equal(article.match(/votes\\"/gu)?.length, 12);
	assert.ok(article.includes(pages[5].rows[11]));
	assert.equal((await fetch(base + '/other')).status, 404);
});

void test('逐行比对拒绝错序、夹带数字、截断和重复', () => {
	const lines = pages.flatMap(page => [page.title, ...page.rows]);
	const good = verifyArticleText('标题\n' + lines.map(line => '　　' + line).join('\r\n'));
	assert.equal(good.ok, true);
	assert.equal(good.sha256, 'fc8e1b1b91bf307ff40328c17ffa43831165481a30820b953e88008c780612b4');
	for (const changed of [
		[lines[0], lines[2], lines[1], ...lines.slice(3)], [lines[0], '9811', ...lines.slice(1)],
		lines.slice(0, -1), [lines[0], ...lines], [...lines, lines[1]], [],
	]) assert.equal(verifyArticleText(changed.join('\n')).ok, false);
});

void test('用量只统计已持久化消息，缺失回执、损坏记录或多轮任务不可作为完整样本', () => {
	const log = (...events) => events.map(event => JSON.stringify(event)).join('\n');
	const start = { type: 'start' };
	const request = { type: 'request', snapshot: { body: { tools: [{}] } } };
	const receipt = { type: 'messages', messages: [{ toolCalls: [{}], reportedUsage: { prompt: 8, cacheRead: 3, output: 2, total: 10 } }] };
	const finish = { type: 'finish' };
	const result = measureRun(log(start, request, receipt, { ...receipt, type: 'stream' }, finish));
	assert.equal(result.completeUsage, true);
	assert.equal(result.calls, 1);
	assert.equal(result.total, 10);
	assert.equal(result.cacheRead, 3);
	assert.equal(measureRun(log(start, request, request, receipt, finish)).completeUsage, false);
	assert.equal(measureRun(log(start, request, finish)).total, null);
	assert.throws(() => measureRun(log(start, start, finish)));
	assert.throws(() => measureRun(log(start, request) + '\n{'));
});

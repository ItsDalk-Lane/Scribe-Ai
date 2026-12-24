import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { decodedLines } from '../src/orchestration/storage/sharedContent.ts';

// 只在本机生成固定样本。没有外部依赖，也不连接模型、读取插件设置或改动库。
const titles = ['芦苇滩', '石板桥', '南观景台', '雾松林', '高山栈道', '白沙塘'];
const excerpts = [
	'午后云层向山腰移动，水面留下三道细长的波纹。靠岸的浮标完整，木桩旁可以看见新长的叶片。',
	'林下的光线比昨天更暗，青苔覆盖的岩面仍有湿气。观察员沿着小路慢走，只记录落叶下的土壤颜色。',
	'靠近北面时传来几声鸟鸣，随后远处的树梢开始摆动。我们把观察点画在方格本上，给边缘的石块留出位置。',
	'风速减缓，西岸的阴影缩回河道里。清点手册时复查了记录时间，样本序号与纸质卡片保持一致。',
];
export const pages = titles.map((title, i) => ({
	title: '第' + (i + 1) + '篇 ' + title,
	href: '/notes/' + (12597 + i * 717),
	rows: Array.from({ length: 12 }, (_, j) => '记录 ' + (i + 1) + '-' + (j + 1) + '，' + title + '。'
		+ excerpts[j % excerpts.length] + '观测编号 ' + (7589 + i * 863 + j * 173) + '。'),
}));

export function benchmarkServer(log = () => {}) {
	return createServer((request, response) => {
		const page = pages.find(item => item.href === request.url);
		if (request.method !== 'GET' || (!page && request.url !== '/catalog/')) {
			response.writeHead(404).end();
			return;
		}
		log(request.url);
		const markup = page
			? '<h1>' + page.title + '</h1><article class="record">' + page.rows.map((row, i) =>
				'<p><span class="prose">' + row + '</span> <span class="votes">' + (9810 + i) + '</span></p>').join('') + '</article>'
			: '<h1>溪谷观察手记 · 公开全文</h1><p>按顺序列出六篇已获许可的测试文章。每篇十二段。</p><ul class="index">'
				+ pages.map(item => '<li><a class="entry" href="' + item.href + '">' + item.title + '</a></li>').join('') + '</ul>';
		response.writeHead(200, { 'Content-Type': 'text/html;charset=utf-8', 'Cache-Control': 'no-store' });
		response.end('<!doctype html><html><head><meta charset=utf-8><title>' + (page?.title ?? '溪谷观察手记')
			+ '</title><style>body{font:17px/1.7 sans-serif;margin:3em}.votes{color:#669}</style></head>'
			+ '<body><main id="view"></main><script>document.getElementById("view").innerHTML='
			+ JSON.stringify(markup) + '</script></body></html>');
	});
}

export function verifyArticleText(text) {
	const expected = pages.flatMap(page => [page.title, ...page.rows]);
	const lines = text.split(/\r?\n/u).map(line => line.trim()).filter(line => line && !/^[-─]+$/u.test(line));
	// 只跳过文件开头的元数据。正文中独立成行的点赞数、重排、截断和重复都算失败。
	const start = lines.indexOf(expected[0]);
	const body = start < 0 ? [] : lines.slice(start);
	const mismatch = expected.findIndex((line, index) => line !== body[index]);
	const extraHeader = lines.slice(0, start).some(line => expected.includes(line) || /^\d+$/u.test(line));
	const ok = !extraHeader && mismatch === -1 && body.length === expected.length;
	return {
		ok, lines: body.length, firstMismatch: ok ? undefined : extraHeader ? 0 : mismatch < 0 ? expected.length + 1 : mismatch + 1,
		sha256: createHash('sha256').update(body.join('\n')).digest('hex'),
	};
}

// 离线观测相邻请求的稳定性。只输出计数，绝不从请求差异推算服务端命中数。
export function measureRequestChanges(bodies) {
	if (!bodies.length || bodies.some(body => !Array.isArray(body?.messages))) return null;
	let toolChanges = 0, systemChanges = 0, historyRewrites = 0, toolResultBytes = 0, peakTools = 0;
	let previous;
	for (const body of bodies) {
		const declarations = JSON.stringify(body.tools ?? []);
		const system = JSON.stringify(body.system ?? body.messages.filter(m => m.role === 'system' || m.role === 'developer'));
		const items = body.messages.filter(m => m.role !== 'system' && m.role !== 'developer');
		const history = items.map(item => JSON.stringify(item));
		// 末尾临时提醒随当前请求消失，不属于历史改写。只跟踪已经提交的对话和工具结果。
		const last = items.findLastIndex(m => m.role === 'tool' || m.role === 'assistant');
		if (previous) {
			if (previous.declarations !== declarations) toolChanges++;
			if (previous.system !== system) systemChanges++;
			if (previous.history.some((item, i) => item !== history[i])) historyRewrites++;
		}
		peakTools = Math.max(peakTools, body.tools?.length ?? 0);
		for (const [i, item] of items.entries()) if (item.role === 'tool') toolResultBytes += Buffer.byteLength(history[i]);
		previous = { declarations, system, history: history.slice(0, last + 1) };
	}
	return { peakTools, toolChanges, systemChanges, historyRewrites, toolResultBytes };
}

// 仅适用于一个全新聊天中的单次任务，避免把多轮、重试或缺失用量算成一次有效对照。
export function measureRun(log) {
	const rows = log.trim().split('\n').map((line, i) => {
		try { return JSON.parse(line); }
		catch { throw new Error('日志第 ' + (i + 1) + ' 行不完整。'); }
	});
	return measureTaskRows(rows);
}

export function measureTaskRows(rows) {
	if (rows.filter(row => row.type === 'start').length !== 1 || !rows.some(row => row.type === 'finish')) {
		throw new Error('请选择只有一次已结束任务的聊天。');
	}
	const requests = rows.filter(row => row.type === 'request');
	const first = requests[0]?.snapshot?.body;
	const messages = rows.filter(row => row.type === 'messages').flatMap(row => row.messages ?? []);
	const usage = messages.flatMap(message => message.reportedUsage ?? []);
	const tokens = key => usage.length && usage.every(receipt => Number.isSafeInteger(receipt[key]))
		? usage.reduce((sum, item) => sum + item[key], 0) : null;
	const bytes = value => value == null ? null : Buffer.byteLength(JSON.stringify(value));
	return {
		requests: requests.length, receipts: usage.length, completeUsage: usage.length === requests.length && tokens('total') !== null,
		firstTools: first?.tools?.length ?? null, definitionsBytes: bytes(first?.tools),
		firstSystemBytes: first?.messages?.[0]?.role === 'system' ? bytes(first.messages[0]) : null,
		calls: messages.reduce((sum, message) => sum + (message.toolCalls?.length ?? 0), 0),
		errors: messages.filter(message => message.role === 'tool' && message.isError).length,
		prompt: tokens('prompt'), cacheRead: tokens('cacheRead'), output: tokens('output'), total: tokens('total'),
		changes: measureRequestChanges(requests.map(row => row.snapshot?.body)),
	};
}

if (import.meta.main) {
	const [operation, file] = process.argv.slice(2);
	if (operation === 'serve') {
		const server = benchmarkServer(path => console.log(path));
		server.listen(0, '127.0.0.1', () => console.log('http://127.0.0.1:' + server.address().port + '/catalog/'));
	} else if (operation === 'check' && file) {
		const result = verifyArticleText(readFileSync(file, 'utf8'));
		console.log(JSON.stringify(result));
		if (!result.ok) process.exitCode = 1;
	} else if (operation === 'measure' && file) {
		const result = measureRun((await Array.fromAsync(decodedLines(readFileSync(file)))).join('\n'));
		console.log(JSON.stringify(result));
		if (!result.completeUsage) process.exitCode = 1;
	} else {
		console.error('node scripts/benchmark-browser.mjs serve | check <成品.txt> | measure <单轮记录.jsonl>');
		process.exitCode = 1;
	}
}

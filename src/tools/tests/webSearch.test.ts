import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';
import type { App } from 'obsidian';
import { createContextBuilder } from '../../orchestration/context/contextBuilder';
import { createRunContext } from '../../orchestration/runContext';
import { DEFAULT_SETTINGS, normalizeSettings } from '../../orchestration/settings/defaults';
import { createTask } from '../../orchestration/taskManager';
import type { ExecutionMode, RunContext, ToolApproval, ToolLayer } from '../../types';
import { createToolLayer } from '..';
import type { createMcpConnection } from '../external/mcpConnection';
import { normalizeWebSearchSettings, WEB_SEARCH_PROVIDERS, type WebSearchProvider, type WebSearchSettings } from '../external/webSearchSettings';
import { classifyTool, finalizeBehavior } from '../toolBehavior';
import { createWebSearchService } from '../external/webTools';
import { assertEnglishTool } from './toolLanguage';

const query = 'Obsidian developer documentation plugin API';
const resultUrl = 'https://docs.obsidian.md/';
const pageUrl = 'https://docs.obsidian.md/Plugins/Getting+started';
const fetchEndpoint = 'https://api.deepseek.com/v1/tools/fetch';
const model = { providerId: 'another-llm', model: 'fixture' };
/** 服务方按 OpenAI 兼容格式返回的错误正文。 */
const serverError = (message: string) => JSON.stringify({ error: { message, type: 'invalid_request_error', param: null, code: 'invalid_request_error' } });

function fixture() {
	const settings = normalizeSettings({ communication: { ...DEFAULT_SETTINGS.communication,
		credentialIds: { 'zai-coding-cn': 'zhipu-key', deepseek: 'deepseek-key' } } });
	const secrets = new Map([['zhipu-key', 'zhipu-fixture'], ['deepseek-key', 'deepseek-fixture'], ['tavily-key', 'tavily-fixture']]);
	const calls: { destination: string | undefined; auth: string | undefined; args: unknown }[] = [];
	// 新版 Node 只向仍然存活的请求对象转发取消，等待期间由替身自己握住请求，否则回收后等待永不结束。
	const inFlight = new Set<Request>();
	let aborted = false;
	let badStatus: number | undefined;
	let badBody = '';
	let tail = '';
	let closed = 0;
	let rows: unknown[] | undefined;
	let page = { title: 'Obsidian', content: '# Obsidian\n\nDocs' };
	const connect: typeof createMcpConnection = ({ server }) => {
		const name = server.id === 'zhipu-coding' ? 'web_search_prime' : 'web_search_exa';
		const start = async () => ({ resources: false, tools: [{ name, inputSchema: {} }] });
		return {
			start, login: start, listTools: async () => (await start()).tools,
			callTool: async (_name, args, signal) => {
				assert.equal(_name, name);
				signal.throwIfAborted();
				calls.push({ destination: server.url, auth: server.secrets?.bearerToken, args });
				const content = server.id === 'zhipu-coding'
					? JSON.stringify(JSON.stringify([{ title: 'Obsidian', link: resultUrl, content: 'Zhipu excerpt' }]))
					: `Title: Obsidian\nURL: ${resultUrl}\nPublished: N/A\nHighlights:\nExa excerpt`;
				return { content, isError: false };
			},
			listResources: async () => ({ content: '', isError: false }),
			readResource: async () => ({ content: '', isError: false }),
			close: async () => { closed++; }, redact: (value) => value,
		};
	};
	const fetchSearch: typeof fetch = async (input, init) => {
		const request = new Request(input, init);
		assert.equal(request.redirect, 'error');
		calls.push({ destination: request.url, auth: request.headers.get('Authorization') ?? undefined, args: await request.json() });
		if (aborted) await new Promise((_resolve, reject) => {
			const cancel = () => { inFlight.delete(request); reject(new Error('请求已取消')); };
			if (request.signal.aborted) cancel();
			else {
				inFlight.add(request);
				request.signal.addEventListener('abort', cancel, { once: true });
			}
		});
		if (badStatus) return new Response(badBody || null, { status: badStatus });
		if (request.url === fetchEndpoint) return Response.json(page);
		const excerpt = request.url === WEB_SEARCH_PROVIDERS.tavily.endpoint
			? { content: 'Tavily excerpt' + tail } : { summary: 'DeepSeek excerpt' + tail };
		return Response.json({ results: rows ?? [{ title: 'Obsidian', url: resultUrl, ...excerpt },
			{ title: 'invalid', url: 'javascript:void(0)' }, { title: 'duplicate', url: resultUrl }] });
	};
	const service = createWebSearchService(settings, { getSecret: (id) => secrets.get(id) ?? null }, process.cwd(),
		{ name: 'test', version: '1' }, fetchSearch, connect);
	const layer = createToolLayer(undefined, undefined, undefined, service.tools);
	const select = (provider: WebSearchProvider, enable = true) => {
		settings.webSearch = normalizeWebSearchSettings({ enabled: enable, provider, credentialIds: { tavily: 'tavily-key' } });
	};
	return {
		settings, select, calls, layer, service, closed: () => closed,
		waitForAbort: () => { aborted = true; }, failWith: (status: number | undefined, body = '') => { badStatus = status; badBody = body; },
		longSummary: (value: string) => { tail = value; }, setRows: (value: unknown[]) => { rows = value; },
		setPage: (content: string) => { page = { ...page, content }; },
	};
}

async function runContext(executionMode: ExecutionMode, options: {
	signal?: AbortSignal; tools?: boolean; sideChat?: boolean; intent?: 'plan'; dialog?: boolean; instruction?: string; approvalSource?: string;
} = {}) {
	return createRunContext(createTask({ conversationId: 'fixture', instruction: options.instruction ?? 'fixture', refs: [], intent: options.intent,
		approvalSource: options.approvalSource, conversationKind: options.dialog ? 'dialog' : undefined }),
		{ cwd: process.cwd(), model, signal: options.signal ?? new AbortController().signal, observer: {} },
		'fixture-vault-config', () => options.tools !== false, options.sideChat, executionMode);
}

/** 经工具执行器发起一次搜索或抓取，走真实的权限、审批与结果处理。 */
function call(layer: ToolLayer, name: 'web_search' | 'web_fetch', input: Record<string, unknown>, run: RunContext,
	approve: (approval: ToolApproval) => Promise<boolean> = async () => true) {
	const runTool = layer.executor.execute.bind(layer.executor);
	return runTool({ id: name, name, input }, { ...run, app: {} as App, approve });
}

void test('普通 Agent 获得独立网页搜索工具，审批拒绝或切换接收方不会发送查询', async () => {
	const { select, calls, layer, closed } = fixture();
	const context = createContextBuilder(layer.registry);
	const ask = await runContext('ask');
	const visible = async (run = ask) => (await context.build(run, [{ role: 'user', content: query }], 40_000)).tools.map(({ name }) => name);
	assert.equal((await visible()).includes('web_search'), false);
	select('zhipu-coding');
	assert.ok((await visible()).includes('web_search'));
	assert.ok((await visible()).includes('Read'));
	for (const options of [{ tools: false }, { intent: 'plan' }] as const) {
		assert.equal((await visible(await runContext('ask', options))).includes('web_search'), false);
	}
	// 侧聊按自身执行模式判定，和主聊一样能用网页搜索。
	assert.ok((await visible(await runContext('ask', { sideChat: true }))).includes('web_search'));
	const invoke = (approve: (approval: ToolApproval) => Promise<boolean>, run = ask, text = query) =>
		call(layer, 'web_search', { query: text, i: '查找开发文档' }, run, approve);

	assert.equal((await invoke(async (approval) => {
		assert.equal(approval.kind, 'web-search');
		assert.equal(approval.after, query);
		assert.match(approval.reason ?? '', /https:\/\/open\.bigmodel\.cn/);
		return false;
	})).isError, true);
	assert.equal((await invoke(async () => { select('exa'); return true; })).isError, true);
	assert.equal((await invoke(async () => true, ask, '长'.repeat(129))).isError, true);
	assert.equal(calls.length, 0);

	select('zhipu-coding');
	const approved = await invoke(async () => true, await runContext('auto-review'));
	assert.equal(approved.isError, false);
	assert.deepEqual(JSON.parse(approved.content), { source: '智谱 Coding Plan',
		results: [{ title: 'Obsidian', url: resultUrl, summary: 'Zhipu excerpt' }] });
	assert.deepEqual(calls, [{ destination: WEB_SEARCH_PROVIDERS['zhipu-coding'].endpoint,
		auth: 'zhipu-fixture', args: { search_query: query } }]);
	assert.equal(closed(), 1);
});

void test('搜索服务按所选服务商发送参数，处理免费服务、协议错误与取消', async () => {
	const { select, calls, layer, service, waitForAbort, failWith } = fixture();
	let pendingSignal: AbortSignal | undefined;
	const execute = async () => call(layer, 'web_search', { query }, await runContext('full-access', { signal: pendingSignal }),
		async () => assert.fail('全访问模式不应再次审批'));
	assert.equal(service.isConfigured('tavily'), false);
	for (const provider of ['deepseek', 'exa', 'tavily'] as const) {
		select(provider);
		const result = await execute();
		assert.equal(result.isError, false);
		const summary = `${WEB_SEARCH_PROVIDERS[provider].label} excerpt`;
		assert.deepEqual(JSON.parse(result.content), { source: WEB_SEARCH_PROVIDERS[provider].label, results: [{ title: 'Obsidian', url: resultUrl, summary }] });
	}
	assert.deepEqual(calls, [
		// DeepSeek 额外附上触发搜索的原始问题，这里是本轮的指令。
		{ destination: WEB_SEARCH_PROVIDERS.deepseek.endpoint, auth: 'Bearer deepseek-fixture',
			args: { query, count: 5, need_content: false, ori_question: 'fixture' } },
		{ destination: WEB_SEARCH_PROVIDERS.exa.endpoint, auth: undefined, args: { query, numResults: 5 } },
		{ destination: WEB_SEARCH_PROVIDERS.tavily.endpoint, auth: 'Bearer tavily-fixture',
			args: { query, search_depth: 'basic', max_results: 5, auto_parameters: false } },
	]);
	failWith(429);
	const failure = await execute();
	assert.equal(failure.isError, true);
	assert.match(failure.content, /HTTP 429/);
	waitForAbort();
	const controller = new AbortController();
	pendingSignal = controller.signal;
	const pending = execute();
	// 等请求真正发出再取消；慢机器上固定次数的事件循环让出不够用。
	const deadline = Date.now() + 10_000;
	while (calls.length < 5 && Date.now() < deadline) await setTimeout(10);
	controller.abort();
	assert.equal(calls.length, 5, 'the search request was not issued before the deadline');
	assert.match((await pending).content, /Task stopped/);
});

void test('服务方失败时带上错误说明，并按状态码区分密钥余额、临时故障和不应原样重试', async () => {
	const { select, layer, failWith, longSummary } = fixture();
	select('deepseek');
	const run = await runContext('full-access');
	const failure = async () => {
		const result = await call(layer, 'web_search', { query }, run);
		assert.equal(result.isError, true);
		return result.content;
	};
	for (const [status, body, expected] of [
		[401, serverError('Authentication Fails, invalid api key'), /HTTP 401.*Missing or invalid API key.*Service detail: Authentication Fails, invalid api key/],
		[402, serverError('Insufficient Balance'), /HTTP 402.*Insufficient balance.*Add funds.*Service detail: Insufficient Balance/],
		[429, '', /HTTP 429.*Rate limit.*Retry later/],
		[504, '', /HTTP 504.*temporarily unavailable.*Retry later/],
		[400, serverError("'count' must be between 1 and 50"), /HTTP 400.*Change the request before retrying.*Service detail: 'count' must be between 1 and 50/],
	] as const) {
		failWith(status, body);
		assert.match(await failure(), expected, String(status));
	}
	// 服务方说明里带出密钥时抹掉；Tavily 把说明放在 detail 里。
	failWith(401, serverError('rejected key deepseek-fixture'));
	assert.match(await failure(), /Service detail: rejected key \[redacted\]/);
	assert.doesNotMatch(await failure(), /deepseek-fixture/);
	select('tavily');
	failWith(401, JSON.stringify({ detail: { error: 'Tavily key invalid' } }));
	assert.match(await failure(), /HTTP 401.*Service detail: Tavily key invalid/);

	// 成功结果里带出密钥同样抹掉，不让它进入模型上下文和对话记录。
	select('deepseek');
	failWith(undefined);
	longSummary(' deepseek-fixture');
	const leaked = await call(layer, 'web_search', { query }, run);
	assert.equal(leaked.isError, false);
	assert.doesNotMatch(leaked.content, /deepseek-fixture/);
	assert.match(leaked.content, /DeepSeek excerpt \[redacted\]/);
});

void test('解除搜索密钥链接后重开设置也不会复用模型密钥，重新链接后可搜索', async () => {
	const { settings, select, service, layer, calls } = fixture();
	select('zhipu-coding');
	assert.equal(service.credentialId('zhipu-coding'), 'zhipu-key');
	assert.ok(layer.registry.find('web_search'));

	settings.webSearch!.credentialIds['zhipu-coding'] = null;
	const saved = JSON.stringify(settings);
	Object.assign(settings, normalizeSettings(JSON.parse(saved) as typeof settings));
	assert.equal(settings.communication.credentialIds['zai-coding-cn'], 'zhipu-key');
	assert.equal(service.credentialId('zhipu-coding'), undefined);
	assert.equal(layer.registry.find('web_search'), undefined);
	const signal = new AbortController().signal;
	await assert.rejects(service.test('zhipu-coding', signal), /Link an API key for/);
	assert.equal(calls.length, 0);

	settings.webSearch!.credentialIds['zhipu-coding'] = 'zhipu-key';
	assert.ok(layer.registry.find('web_search'));
	assert.equal((await service.test('zhipu-coding', signal))[0]?.url, resultUrl);
});

void test('高级设置控制结果条数与摘要截断，截断处留下标记，关闭压缩时保留全文', async () => {
	const { settings, select, layer, longSummary, calls } = fixture();
	select('deepseek');
	const run = await runContext('full-access');
	const firstSummary = async () => (JSON.parse((await call(layer, 'web_search', { query }, run)).content) as { results: { summary: string }[] }).results[0]?.summary;

	settings.webSearch!.maxResults = 2;
	await call(layer, 'web_search', { query }, run);
	assert.deepEqual(calls[0]?.args, { query, count: 2, need_content: false, ori_question: 'fixture' });

	longSummary('x'.repeat(300));
	settings.webSearch!.summaryLimit = 50;
	assert.equal(await firstSummary(), 'DeepSeek excerpt' + 'x'.repeat(34)
		+ '… (summary truncated to 50 characters. Open the source link for full content.)');

	settings.webSearch!.summaryLimit = 0;
	assert.equal(await firstSummary(), 'DeepSeek excerpt' + 'x'.repeat(300));
});

void test('搜索结果随附发布时间、权威性、排序分和站点名称，无法解析或越界的值不交给模型', async () => {
	const { select, layer, setRows } = fixture();
	select('deepseek');
	setRows([
		{ title: 'A', url: 'https://a.example/', summary: 'a', date: '2026-06-01T00:00:00+00:00', authority: 3, rerank_score: 2.4, site_name: ' Example News ', content: '' },
		{ title: 'B', url: 'https://b.example/', summary: 'b', date: 'not a date', authority: -1, rerank_score: 9, site_name: null },
		{ title: 'C', url: 'https://c.example/', summary: 'c', date: null, authority: 9, rerank_score: '2' },
	]);
	const result = await call(layer, 'web_search', { query }, await runContext('full-access'));
	assert.equal(result.isError, false);
	assert.deepEqual(JSON.parse(result.content), { source: 'DeepSeek', results: [
		{ title: 'A', url: 'https://a.example/', summary: 'a', date: '2026-06-01T00:00:00+00:00', authority: 3, rerank_score: 2.4, site_name: 'Example News' },
		{ title: 'B', url: 'https://b.example/', summary: 'b' },
		{ title: 'C', url: 'https://c.example/', summary: 'c' },
	] });
});

void test('DeepSeek 搜索随请求附上触发它的原始问题并在审批中列出，本地化 IP 填写后才发送', async () => {
	const { settings, select, layer, calls } = fixture();
	select('deepseek');
	const long = `  今天的\n\t obsidian 插件  ${'细'.repeat(200)}  `;
	// 服务方限 128 个字符，多余空白压成一个空格。
	const expected = [...long.replace(/\s+/gu, ' ').trim()].slice(0, 128).join('');
	const asked: ToolApproval[] = [];
	const approve = async (approval: ToolApproval) => { asked.push(approval); return true; };
	const search = async (options: Parameters<typeof runContext>[1] = {}) =>
		call(layer, 'web_search', { query }, { ...await runContext('ask', options) }, approve);

	assert.equal((await search({ instruction: long })).isError, false);
	assert.equal(asked[0]?.originalQuestion, expected);
	assert.match(asked[0]?.reason ?? '', /^The search query and original question for this turn will be sent to https:\/\/api\.deepseek\.com\.$/);
	assert.deepEqual(calls[0]?.args, { query, count: 5, need_content: false, ori_question: expected });

	// 子助手用真实用户指令，而不是派工文字。
	await search({ instruction: '派工：核对主聊里提到的资料', approvalSource: '主聊里用户的原话' });
	assert.deepEqual(calls[1]?.args, { query, count: 5, need_content: false, ori_question: '主聊里用户的原话' });

	// 没有可用的原文时不带该字段，服务方对空串会判为无效请求。
	await search({ instruction: '   ' });
	assert.deepEqual(calls[2]?.args, { query, count: 5, need_content: false });
	assert.equal(asked[2]?.originalQuestion, undefined);
	assert.match(asked[2]?.reason ?? '', /^The search query will be sent to https:\/\/api\.deepseek\.com\.$/);

	// 原始问题里带出密钥时不发送，卡片也如实说明只发搜索词。
	await search({ instruction: '我的密钥是 deepseek-fixture，帮我查一下' });
	assert.deepEqual(calls[3]?.args, { query, count: 5, need_content: false });
	assert.equal(asked[3]?.originalQuestion, undefined);
	assert.match(asked[3]?.reason ?? '', /^The search query will be sent to https:\/\/api\.deepseek\.com\.$/);

	settings.webSearch!.localization = '203.0.113.7';
	await search({ instruction: '查一下' });
	assert.deepEqual(calls[4]?.args, { query, count: 5, need_content: false, ori_question: '查一下', localization: '203.0.113.7' });

	// 其他服务商不带这两个字段。
	select('tavily');
	await search({ instruction: '查一下' });
	assert.deepEqual(calls[5]?.args, { query, search_depth: 'basic', max_results: 5, auto_parameters: false });
	assert.equal(asked[5]?.originalQuestion, undefined);
	assert.match(asked[5]?.reason ?? '', /^The search query will be sent to https:\/\/api\.tavily\.com\.$/);
});

void test('只有选择 DeepSeek 时搜索工具才说明原始问题、搜索语法和结果字段', () => {
	const { select, layer } = fixture();
	select('tavily');
	const plain = layer.registry.find('web_search')?.description ?? '';
	assert.equal(/site:|original question|rerank_score/u.test(plain), false);
	select('deepseek');
	const rich = layer.registry.find('web_search')?.description ?? '';
	assertEnglishTool(layer.registry.find('web_search')!);
	assertEnglishTool(layer.registry.find('web_fetch')!);
	assert.ok(rich.startsWith(plain));
	for (const term of ['site:github.com', '-site:example.com', 'lang:zh,en', 'after:2025-01-01', 'before:2026-06-01', 'original question', 'authority', 'rerank_score', 'site_name']) {
		assert.ok(rich.includes(term), term);
	}
});

void test('只有 DeepSeek 提供网页抓取：公网链接才进入审批，拒绝后不发送，放行后只把链接交给对方', async () => {
	const { select, layer, calls, setPage } = fixture();
	select('tavily');
	assert.equal(layer.registry.find('web_fetch'), undefined);
	select('deepseek');
	assert.ok(layer.registry.find('web_fetch'));

	// 不含凭据的公网 HTTP/HTTPS 链接才放行；本机、私网、链路本地和保留地址一律拒绝。
	const blocked = ['javascript:alert(1)', 'file:///etc/hosts', 'ftp://example.com/a', 'https://user:pass@example.com/', 'http://localhost/',
		'http://127.0.0.1:8080/', 'http://2130706433/', 'http://10.0.0.5/', 'http://192.168.1.2/', 'http://169.254.169.254/latest',
		'http://[::1]/', 'http://[::ffff:127.0.0.1]/', 'http://2001:db8::1/', 'http://intranet/', 'http://printer.local/',
		`https://example.com/${'a'.repeat(8_200)}`, 'https://example.com/deepseek-fixture'];
	for (const url of blocked) {
		const rejected = await call(layer, 'web_fetch', { url }, await runContext('ask'), async () => assert.fail('无效链接不应进入审批'));
		assert.equal(rejected.isError, true, url);
	}
	assert.equal(calls.length, 0);

	const asked: ToolApproval[] = [];
	const denied = await call(layer, 'web_fetch', { url: `${pageUrl}#anchor` }, await runContext('ask'), async (approval) => { asked.push(approval); return false; });
	assert.equal(denied.isError, true);
	assert.equal(asked[0]?.kind, 'web-fetch');
	assert.equal(asked[0]?.title, 'Approve web fetch');
	assert.equal(asked[0]?.target, 'DeepSeek');
	assert.equal(asked[0]?.after, pageUrl, '锚点不发送');
	assert.match(asked[0]?.reason ?? '', /^The URL will be sent to https:\/\/api\.deepseek\.com to fetch and return the page text\.$/);
	assert.equal(calls.length, 0, '拒绝后不发送');

	// 审批后才改换服务商，发送前的复核会拦下。
	const switched = await call(layer, 'web_fetch', { url: pageUrl }, await runContext('ask'), async () => { select('tavily'); return true; });
	assert.equal(switched.isError, true);
	assert.equal(calls.length, 0);
	select('deepseek');

	const ok = await call(layer, 'web_fetch', { url: ` ${pageUrl} ` }, await runContext('full-access'));
	assert.equal(ok.isError, false);
	assert.deepEqual(calls, [{ destination: fetchEndpoint, auth: 'Bearer deepseek-fixture', args: { url: pageUrl } }]);
	assert.deepEqual(JSON.parse(ok.content), { source: 'DeepSeek', url: pageUrl, title: 'Obsidian', content: '# Obsidian\n\nDocs' });

	// 网页正文里带出密钥时同样抹掉。
	setPage('token deepseek-fixture here');
	const masked = await call(layer, 'web_fetch', { url: pageUrl }, await runContext('full-access'));
	assert.deepEqual(JSON.parse(masked.content), { source: 'DeepSeek', url: pageUrl, title: 'Obsidian', content: 'token [redacted] here' });
});

void test('抓取失败时区分没有正文、安全策略与限速，完全访问不再审批，取消不留下结果', async () => {
	const { select, layer, failWith, setPage, waitForAbort, calls } = fixture();
	select('deepseek');
	let pendingSignal: AbortSignal | undefined;
	const grab = async () => call(layer, 'web_fetch', { url: pageUrl }, await runContext('full-access', { signal: pendingSignal }),
		async () => assert.fail('完全访问不应再次审批'));
	setPage('  ');
	assert.match((await grab()).content, /No usable page text returned/);
	// 抓取走自己的地址，不落到搜索接口上。
	assert.deepEqual(calls.map(({ destination }) => destination), [fetchEndpoint]);
	failWith(404, serverError('Failed to fetch'));
	assert.match((await grab()).content, /HTTP 404.*No usable page text.*Service detail: Failed to fetch/);
	failWith(403, '');
	assert.match((await grab()).content, /HTTP 403.*denied by service safety policy/);
	failWith(429, '');
	assert.match((await grab()).content, /HTTP 429.*Rate limit.*Retry later/);
	failWith(undefined);
	waitForAbort();
	const controller = new AbortController();
	pendingSignal = controller.signal;
	const pending = grab();
	// 等请求真正发出再取消。
	const deadline = Date.now() + 10_000;
	while (calls.length < 5 && Date.now() < deadline) await setTimeout(10);
	controller.abort();
	assert.equal(calls.length, 5, 'the fetch request was not issued before the deadline');
	assert.match((await pending).content, /Task stopped/);
});

void test('搜索结果个数、截断长度和本地化 IP 在旧配置缺失或无效时回落默认值', () => {
	const legacy = normalizeWebSearchSettings({ enabled: true, provider: 'exa' });
	assert.equal(legacy.maxResults, 5);
	assert.equal(legacy.summaryLimit, 2000);
	assert.equal(legacy.localization, '');
	const custom = normalizeWebSearchSettings({ enabled: true, provider: 'exa', maxResults: 12, summaryLimit: 0 });
	assert.equal(custom.maxResults, 12);
	assert.equal(custom.summaryLimit, 0);
	assert.equal(normalizeWebSearchSettings({ provider: 'deepseek', localization: '2001:db8::1' }).localization, '2001:db8::1');
	for (const invalid of ['203.0.113.7:80', 'example.com', ' 203.0.113.7', 42] as unknown[]) {
		assert.equal(normalizeWebSearchSettings({ provider: 'deepseek', localization: invalid } as Partial<WebSearchSettings>).localization, '');
	}
});

void test('对话与侧聊直接查询和抓取网页，仍拦截无效地址及停用工具', async () => {
	const { select, calls, layer } = fixture();
	select('deepseek');
	const approve = async () => assert.fail('对话的网页查询不应请求审批');
	for (const sideChat of [false, true]) {
		const ctx = await runContext('ask', { dialog: true, sideChat });
		assert.equal(ctx.permissions.executionMode, undefined);
		assert.equal((await call(layer, 'web_search', { query }, ctx, approve)).isError, false);
		assert.equal((await call(layer, 'web_fetch', { url: pageUrl + '#section' }, ctx, approve)).isError, false);
		assert.equal((await call(layer, 'web_fetch', { url: 'http://127.0.0.1' }, ctx, approve)).isError, true);
	}
	assert.equal(calls.length, 4);
	assert.deepEqual(calls.filter(({ destination }) => destination === fetchEndpoint).map(({ args }) => args), [{ url: pageUrl }, { url: pageUrl }]);
	const disabled = await runContext('ask', { dialog: true, tools: false });
	assert.equal((await call(layer, 'web_search', { query }, disabled, approve)).isError, true);
	assert.equal(calls.length, 4);
});

void test('网页定位保留网址、标题和关键词，可在本任务本地还原。综合检索仍保留原预算', async () => {
	const { settings, select, layer, calls, setRows } = fixture();
	select('deepseek');
	settings.webSearch!.summaryLimit = 2000;
	const rows = Array.from({ length: 4 }, (_, i) => ({ title: '资料' + i, url: resultUrl + i,
		summary: '🌱'.repeat(700) + '展馆指南' + i + '。'.repeat(300) }));
	setRows(rows);
	const run = await runContext('ask', { instruction: '打开博物馆网站，保存展馆指南。' });
	const input = { query: '展馆指南' };
	const page = JSON.parse((await call(layer, 'web_search', input, run)).content) as { results: typeof rows };
	assert.equal(page.results.length, 4);
	for (const [i, row] of page.results.entries()) {
		assert.equal(row.title, rows[i]!.title);
		assert.equal(row.url, rows[i]!.url);
		assert.ok(row.summary.includes('展馆指南' + i));
		assert.ok([...row.summary].length <= 402);
	}
	const count = calls.length;
	const expanded = await call(layer, 'web_search', { ...input, expand: [1] }, run);
	assert.ok(expanded.content.includes(rows[0]!.summary));
	assert.equal(calls.length, count);
	const research = await runContext('ask', { instruction: '打开网站比较不同来源的展馆指南。' });
	assert.ok((await call(layer, 'web_search', input, research)).content.includes(rows[0]!.summary));
});

void test('长搜索按相关原文节选，序号只在原任务和原配置下本地展开，保留顺序、元数据与脱敏', async () => {
	const { settings, select, layer, calls, setRows } = fixture();
	select('deepseek');
	settings.webSearch!.summaryLimit = 5000;
	const rows = Array.from({ length: 5 }, (_, i) => ({
		title: '来源' + i, url: resultUrl + i, authority: i,
		summary: i === 0 ? '短摘要' : '🌱'.repeat(3300) + '实测结果' + i + 'deepseek-fixture' + '末尾'.repeat(400),
	}));
	setRows(rows);
	const run = await runContext('ask');
	const input = { query: '实测结果' };
	const result = await call(layer, 'web_search', input, run);
	const page = JSON.parse(result.content) as { results: typeof rows; shortened: number[] };
	assert.deepEqual(page.shortened, [2, 3, 4, 5]);
	assert.deepEqual(page.results[0], rows[0]);
	for (const [i, row] of page.results.entries()) {
		assert.equal(row.url, rows[i]?.url);
		assert.equal(row.authority, i);
		if (i) assert.ok(row.summary.includes('实测结果' + i));
		assert.ok([...row.summary].length < 1510);
	}
	assert.doesNotMatch(result.content, /deepseek-fixture|\\u[dD][89a-fA-F]/u);
	const expand = (indices: unknown, ctx = run) =>
		call(layer, 'web_search', { ...input, expand: indices }, ctx, () => assert.fail('展开不得再次申请联网'));
	run.permissions.canSendOutbound = () => false;
	const full = await expand([4, 2, 4]);
	run.permissions.canSendOutbound = () => true;
	assert.equal(full.isError, false, full.content.slice(0, 100));
	assert.deepEqual((JSON.parse(full.content) as { results: unknown[] }).results, [4, 2].map(i =>
		({ index: i, ...rows[i - 1], summary: rows[i - 1]!.summary.replace('deepseek-fixture', '[redacted]') })));
	assert.equal((await expand([2], await runContext('ask'))).isError, true);
	for (const bad of [[], 1, [6], [0], [2, '3']]) assert.equal((await expand(bad)).isError, true);
	settings.webSearch!.summaryLimit = 50;
	assert.equal((await expand([2])).isError, true);
	assert.equal(calls.length, 1);
	settings.webSearch!.summaryLimit = 0;
	const unlimited = await call(layer, 'web_search', input, run);
	assert.doesNotMatch(unlimited.content, /shortened|deepseek-fixture/u);
	assert.match(unlimited.content, /🌱{3300}/u);
});

void test('网页缓存展开不产生外发，联网搜索保留网络影响，两者均保持串行', async () => {
	const { layer, select, calls } = fixture();
	select('exa');
	const ctx = { ...await runContext('full-access'), app: {} as App };
	const tool = layer.registry.find('web_search')!;
	for (const input of [{ query }, { query, expand: [1] }]) {
		const initial = classifyTool(tool, input, ctx);
		const prepared = await tool.prepare(input, ctx);
		const final = finalizeBehavior(tool, initial, prepared);
		assert.deepEqual(initial.effects, input.expand ? [] : ['network']);
		assert.deepEqual(final.effects, initial.effects);
		assert.equal(final.parallel, false);
	}
	assert.equal(calls.length, 0);
});

void test('切换搜索服务动态更新声明，已准备用旧凭据的搜索和抓取不会发出', async () => {
	const { select, layer, calls } = fixture();
	select('deepseek');
	const tool = layer.registry.find('web_search')!;
	const grab = layer.registry.find('web_fetch')!;
	const ctx = { ...await runContext('ask'), app: {} as App };
	assert.match(tool.description, /original question/u);
	const queryOp = await tool.prepare({ query: '   资料   ', expand: undefined, legacy: true }, ctx);
	const pageOp = await grab.prepare({ url: '  ' + pageUrl + '#section ' }, ctx);
	assert.equal(queryOp.approval?.after, '资料');
	assert.equal(pageOp.approval?.after, pageUrl);
	select('tavily');
	assert.doesNotMatch(tool.description, /original question/u);
	assert.equal(layer.registry.find('web_fetch'), undefined);
	for (const op of [queryOp, pageOp]) await assert.rejects(async () => op.run(), /changed/u);
	assert.equal(calls.length, 0);
});

void test('搜索按 Unicode 字符计数，展开索引、外发权限、密钥和公开地址在发送前核验', async () => {
	const { select, layer, calls, setPage } = fixture();
	select('deepseek');
	const ctx = await runContext('ask');
	const search = layer.registry.find('web_search')!;
	const fetch = layer.registry.find('web_fetch')!;
	const disabled = { ...ctx, app: {} as App, permissions: { ...ctx.permissions, canSendOutbound: () => false } };
	for (const tool of [search, fetch]) assert.throws(() => tool.prepare(null, disabled), /disabled/u);
	const short = await fetch.prepare({ url: 'http:.a' }, { ...ctx, app: {} as App });
	assert.equal(short.approval?.after, 'http://.a/');
	const blocked = async () => assert.fail('无效参数不应进入审批');
	for (const input of [{ query: '🍃'.repeat(129) }, { query: 'deepseek-fixture' }, { query, expand: [Number.MAX_SAFE_INTEGER + 1] }]) {
		assert((await call(layer, 'web_search', input, ctx, blocked)).isError);
	}
	for (const url of ['http://localhost', 'http://127.0.0.1/', pageUrl + '?key=deepseek-fixture']) {
		assert((await call(layer, 'web_fetch', { url }, ctx, blocked)).isError);
	}
	assert.equal(calls.length, 0);
	const valid = await call(layer, 'web_search', { query: '   ' + '🍃'.repeat(128) + '   ' }, ctx);
	assert.equal(valid.isError, false, valid.content);
	setPage('普通正文 deepseek-fixture');
	const result = await call(layer, 'web_fetch', { url: pageUrl }, ctx);
	assert.match(result.content, /普通正文 \[redacted\]/u);
	assert.doesNotMatch(result.content, /deepseek-fixture/u);
	assert.equal(calls.length, 2);
});

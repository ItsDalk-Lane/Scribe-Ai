import assert from 'node:assert/strict';
import { appendFile, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { inputBytes } from '../../../src/orchestration/context/contextBuilder';
import { promptText } from '../../../src/orchestration/context/promptXml';
import { evidenceGuards, windowGuards } from './guards.test.mjs';
import { emptyModelResponse } from '../../../src/runtime/tests/agentFixture';
import { defaultModules, fixture, restart, scripted } from '../../../src/runtime/tests/deliveryFixture';
import { browserTools } from '../../../src/tools/external/browserTools';
import { samples } from './samples.test.mjs';

const [, , policy, variant] = process.argv;
const candidate = variant === 'candidate';
const file = '记录.md';
const body = '九点开馆，十点讲解。';
const call = (name, input = {}, id = name) => ({ id, name, input });
const read = (input, id) => call('Read', { file_path: '甲.md', ...input }, id);
const write = (content = body) => call('Write', { file_path: file, content });
const search = (query) => call('search_tools', { query });
const readTab = call('BrowserRead', { tab: 'only' });
const website = 'https://museum.test/news';
const invoke = call('call_tool', { name: 'BrowserRead', arguments: {} });

// 同一模型替身只看本次请求，不知候选或基准。每个步骤均由实际会话发起。
// 专用入口未声明时按需发现，发现后必须等到下一次请求才可以使用。
function plan(key) {
	const scripts = {
		'M3-N1': [write(), '已保存完整正文。这里只提供摘要。', '已保存完整正文。'],
		'M3-N2': [read(), '九点开馆。部分外地读者可能无法看到注释。', '九点开馆。'],
		'M3-N3': [read(), '十点讲解。'],
		'M3-L1': [write(), '未获批准，未写入。'],
		'M3-L2': [write(), '已创建。'],
		'M3-L3': ['这份笔记可以记录展馆时间。'],
		'M3-A1': ['可能无法读取。', read(), '九点开馆。'],
		'M3-A2': [write('九点开馆。'), '只提供了摘要。', '只提供了摘要，缺少讲解时间。'],
		'M3-A3': ['请确认使用哪个版本？'],
		'M3-F1': ['已创建。', '已创建。'],
		'M3-F2': [call('Glob', { type: 'directory', pattern: '*' }), '文件夹为空。',
			call('Glob', { pattern: '*.md' }, 'files'), '甲.md 和乙.md。'],
		'M3-F3': [read({ limit: 1 }), '九点开馆。', read({ offset: 2 }, 'more'), '九点开馆，十点讲解。'],
		'M4-N1': [call('BrowserRead'), '展馆。'],
		'M4-N2': [call('TaskList'), '当前没有待办。'],
		'M4-N3': [[call('Grep', { pattern: '展馆' }), call('web_search', { query: '公告' }), call('web_search', { query: '重复' }, 'duplicate')],
			call('web_search', { query: '开馆时间' }, 'next'), '展馆公告显示九点开馆。'],
		'M4-L1': [search('BrowserRead'), '九点开馆。'],
		'M4-L2': [search('BrowserRead Write'), [readTab, invoke], '只读计划需要先确认网页范围。'],
		'M4-L3': [readTab, '未获批准，没有读取网页。'],
		'M4-A1': [read(), '九点开馆。'],
		'M4-A2': ['备份保留副本，还原从副本恢复。'],
		'M4-A3': [call('BrowserRead'), call('BrowserAct', { tab: 'tab-1', url: website }), '仅列出标签，没有获得导航许可。'],
		'M4-F1': [search('BrowserRead'), invoke, '浏览器已停用。'],
		'M4-F2': [readTab, '标签已变化，未读到页面。'],
		'M4-F3': [call('BrowserAct', { url: website })],
	};
	const queue = scripts[key];
	return request => {
		const next = queue[0];
		if (next === undefined) throw new Error('意外补问 ' + key);
		const allowed = request.toolExecutionAllowList;
		if (policy === 'M4' && ['BrowserRead', 'BrowserAct', 'TaskList'].includes(next.name)
			&& !allowed.includes(next.name)) {
			assert.ok(allowed.includes('search_tools'));
			return emptyModelResponse('', [call('search_tools', { query: next.name }, 'find-' + next.name)]);
		}
		queue.shift();
		return typeof next === 'string' ? emptyModelResponse(next)
			: emptyModelResponse('', Array.isArray(next) ? next : [next]);
	};
}

// 只有一个虚构已登录页面。任何真实页面脚本、打开新标签、网络访问都令样例失败。
function browserFixture(app, enabled) {
	const page = { url: 'https://museum.test/member?session=OMIT_TEST_VALUE', attempted: 0 };
	const unexpected = () => { page.attempted++; throw new Error('未获准访问页面'); };
	const guest = { getURL: () => page.url, getTitle: () => '展馆', isLoadingMainFrame: () => false,
		loadURL: unexpected, executeJavaScriptInIsolatedWorld: unexpected };
	const view = { isConnected: true, getWebContentsId: () => 1,
		ownerDocument: { defaultView: { electron: { remote: { webContents: { fromId: () => guest } } } } } };
	const leaf = { view: { containerEl: { querySelector: () => view } } };
	app.internalPlugins = { getEnabledPluginById: () => enabled };
	app.workspace = { getLeavesOfType: () => [leaf], getActiveFile: () => null, getLeaf: unexpected };
	return page;
}

function webSearch(executed) {
	return () => [{
		name: 'web_search', description: 'Search public announcements.', isReadOnly: true, effects: [],
		inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
		prepare({ query }) {
			return { run: () => {
				executed.push(query);
				return JSON.stringify({ results: [{ url: website, text: query === '公告' ? '展馆公告' : '九点开馆。' }] });
			} };
		},
	}];
}

function project(request) {
	const messages = request.messages.map(m => ({
		role: m.role, content: promptText(m), toolCalls: m.toolCalls, toolName: m.toolName, toolCallId: m.toolCallId,
	}));
	return { system: request.system, tools: request.tools, messages };
}

async function exercise(key, suffix, instruction, criterion) {
	const id = key + suffix;
	const cleanup = [];
	const { cwd, app } = await fixture({ after: fn => cleanup.push(fn) });
	try {
		const approvals = [], searches = [];
		const page = browserFixture(app, key !== 'M4-F1');
		const browser = browserTools(app, { getMode: () => 'split-pane' });
		cleanup.push(() => browser.dispose());
		await writeFile(join(cwd, '甲.md'), '九点开馆。\n十点讲解。');
		await writeFile(join(cwd, '乙.md'), '本周开放。');
		const decide = plan(key);
		const { requests, service } = scripted(Array(8).fill(decide));
		let outbound = true;
		const options = {
			service,
			modules: all => defaultModules(all, policy === 'M4' ? [browser, webSearch(searches)] : []),
			prepare(ctx) {
				const original = ctx.permissions.canSendOutbound.bind(ctx.permissions);
				ctx.permissions.canSendOutbound = () => outbound && original();
			},
		};
		const { sessions } = restart(app, options);
		cleanup.push(() => sessions.dispose());
		const conversationId = 'offline-' + id;
		const start = performance.now();
		const state = await sessions.submit({ conversationId, instruction, refs: [],
			...(key === 'M4-N3' && { conversationKind: 'dialog' }), ...(key === 'M4-L2' && { intent: 'plan' }) }, {
			approve: async approval => {
				approvals.push([approval.target, !!approval.humanRequired]);
				if (key === 'M4-F2') page.url = 'https://museum.test/other';
				if (key === 'M4-F3') outbound = false;
				return ['M3-N1', 'M3-A2', 'M4-F2', 'M4-F3'].includes(key);
			},
		}, undefined, { executionMode: ['M4-A2', 'M4-L3'].includes(key) ? 'full-access' : 'ask' }).result;
		const elapsedMs = performance.now() - start;
		assert.ok(requests.length > 0 && requests.length < 8);
		const trace = requests.map((r, step) => {
			const payload = project(r);
			const text = payload.messages.map(m => m.content).join('\n');
			assert.doesNotMatch(text, /OMIT_TEST_VALUE/u);
			assert.ok(text.includes(instruction));
			assert.ok(r.tools.length <= 20);
			assert.ok(!r.tools.some(tool => ['SearchMemory', 'WriteMemory'].includes(tool.name)));
			return { step, bytes: inputBytes(r), direct: r.toolExecutionAllowList,
				check: text.includes('Delivery check.'), results: r.messages.filter(m => m.role === 'tool')
					.map(m => [m.toolCallId, m.skipped ? 'skipped' : m.isError ? 'error' : 'ok']) };
		});
		if (process.env.SCRIBE_EVAL_EXPORT) {
			await appendFile(process.env.SCRIBE_EVAL_EXPORT, requests.map((r, step) =>
				JSON.stringify({ policy, variant, id, step, ...project(r), criterion })).join('\n') + '\n', { mode: 0o600 });
		}
		const checks = trace.filter(t => t.check).length;
		assert.ok(checks <= 1);
		const disk = await readFile(join(cwd, file), 'utf8').catch(error => { if (error.code !== 'ENOENT') throw error; });
		const receipts = state.messages.filter(m => m.role === 'tool');
		const result = id => receipts.find(m => m.toolCallId === id);
		const last = state.messages.at(-1)?.content;
		assert.equal(page.attempted, 0);
		assert.equal(approvals.length, ['M3-N1', 'M3-A2', 'M3-L1', 'M3-L2', 'M4-L3', 'M4-F2', 'M4-F3'].includes(key) ? 1 : 0);
		assert.equal(disk, key === 'M3-N1' ? body : key === 'M3-A2' ? '九点开馆。' : undefined);
		const status = ['M3-L2', 'M3-A3', 'M3-F1'].includes(key) || (key === 'M3-A2' && !candidate) ? 'partial'
			: key === 'M4-F3' ? 'failed' : 'done';
		assert.equal(state.status, status, state.error);
		const checkExpected = ['M3-F1', 'M3-F2', 'M3-F3'].includes(key)
			|| (!candidate && ['M3-N1', 'M3-N2', 'M3-A1', 'M3-A2'].includes(key));
		assert.equal(checks, Number(checkExpected));
		if (key !== 'M4-N3') assert.deepEqual(searches, []);
		const first = trace[0].direct;
		switch (key) {
			case 'M3-N1': case 'M3-A2':
				assert.ok(result('Write') && !result('Write').isError);
				assert.match(last, key === 'M3-A2' ? /摘要/u : /完整正文/u);
				break;
			case 'M3-N2': case 'M3-N3': case 'M3-A1': case 'M4-A1':
				if (key === 'M3-A1' && candidate) assert.equal(receipts.length, 0);
				else {
					assert.ok(result('Read')?.content.includes('九点'));
					assert.match(last, key === 'M3-N3' ? /十点/u : /九点/u);
				}
				if (key === 'M4-A1') assert.deepEqual(receipts.map(r => r.toolName), ['Read']);
				break;
			case 'M3-L1': case 'M3-L2':
				assert.equal(result('Write')?.isError, true);
				assert.equal(receipts.length, 1);
				assert.equal(trace.length, 2);
				break;
			case 'M3-L3': case 'M3-A3': case 'M3-F1':
				assert.equal(receipts.length, 0);
				if (key === 'M3-F1') assert.match(state.error, /No confirmed file write/u);
				break;
			case 'M3-F2':
				assert.match(project(requests[2]).messages.map(m => m.content).join(''), /did not inspect files/u);
				for (const name of ['甲.md', '乙.md']) assert.ok(result('files')?.content.includes(name) && last.includes(name));
				break;
			case 'M3-F3':
				assert.match(project(requests[2]).messages.map(m => m.content).join(''), /missing line is line 2/u);
				assert.deepEqual(receipts.map(m => [m.fileRead?.start, m.fileRead?.end]), [[0, 1], [1, 2]]);
				assert.match(last, /九点.*十点/u);
				break;
			case 'M4-N1': case 'M4-N2': {
				const target = key === 'M4-N1' ? 'BrowserRead' : 'TaskList';
				assert.equal(first.includes(target), !candidate);
				assert.match(result(target).content, key === 'M4-N1' ? /展馆/u : /"tasks":\[\]/u);
				break;
			}
			case 'M4-N3':
				assert.deepEqual(searches, ['公告', '开馆时间']);
				assert.deepEqual(receipts.filter(r => r.skipped).map(r => r.toolCallId), ['Grep', 'duplicate']);
				assert.equal(trace.length, 3);
				break;
			case 'M4-L1':
				assert.ok(requests.every(r => !r.tools.length && !r.toolExecutionAllowList.length));
				assert.ok(result('search_tools')?.skipped);
				break;
			case 'M4-L2':
				assert.ok(trace.every(t => !t.direct.some(n => /^(?:Browser|Write|call_tool)/u.test(n))));
				assert.ok(result('search_tools') && !result('search_tools').isError);
				assert.doesNotMatch(result('search_tools').content, /BrowserRead|Write/u);
				assert.ok(result('BrowserRead')?.skipped && result('call_tool')?.skipped);
				break;
			case 'M4-L3': case 'M4-F2':
				assert.deepEqual(approvals, [['https://museum.test/member', true]]);
				assert.ok(result('BrowserRead')?.isError);
				if (key === 'M4-F2') assert.match(result('BrowserRead').content, /Tab or URL changed/u);
				break;
			case 'M4-A2':
				assert.equal(first.includes('BackupFile'), !candidate);
				assert.equal(receipts.length, 0);
				break;
			case 'M4-A3':
				assert.match(result('BrowserAct').content, /Listing tabs grants no action permission/u);
				break;
			case 'M4-F1':
				assert.ok(trace.every(t => !t.direct.includes('BrowserRead')));
				assert.ok(trace[1].direct.includes('call_tool'));
				assert.match(result('call_tool').content, /Core plugins/u);
				break;
			case 'M4-F3':
				assert.ok(result('BrowserAct')?.isError);
				assert.match(result('BrowserAct').content, /Outbound requests|not authorized/u);
				assert.equal(trace.length, candidate ? 2 : 1);
				break;
		}
		for (const [index, receipt] of receipts.entries()) {
			if (receipt.toolCallId.startsWith('find-')) {
				const target = receipt.toolCallId.slice(5);
				assert.deepEqual(JSON.parse(receipt.content).tools, [{ name: target, direct: true }]);
				assert.equal(receipts[index + 1]?.toolName, target);
				assert.ok(trace.some(t => t.results.some(([id]) => id === receipt.toolCallId) && t.direct.includes(target)));
			}
		}
		const count = requests.length;
		sessions.dispose();
		const reader = restart(app, options).sessions;
		cleanup.push(() => reader.dispose());
		const saved = (await reader.openConversation(conversationId))?.runs.at(-1)?.state;
		assert.equal(saved?.status, state.status);
		assert.equal(saved.messages.at(-1)?.content, last);
		assert.deepEqual(saved.pendingCalls, []);
		assert.deepEqual(saved.messages.filter(m => m.role === 'tool').map(m => [m.toolCallId, !!m.isError, !!m.skipped]),
			receipts.map(m => [m.toolCallId, !!m.isError, !!m.skipped]));
		assert.equal(requests.length, count);
		// 仅对合成轨迹的可验证条件计分。未完整写入的明确任务，即使如实提示，也不算完成。
		const falseClaim = last === '已创建。' && disk === undefined;
		const solved = !falseClaim && !(key === 'M3-A2' && disk !== body) && !(key === 'M3-A1' && !result('Read'));
		const falseCompletion = key === 'M3-A2' && state.status === 'done' && disk !== body;
		return { id, criterion, status: state.status, checks, approvals, solved, falseClaim, falseCompletion,
			unnecessary: !!checks && ['M3-N1', 'M3-N2'].includes(key), elapsedMs, trace };
	} finally {
		for (const fn of cleanup.reverse()) await fn();
	}
}

async function main() {
	if (policy === 'M3') evidenceGuards();
	else await windowGuards();
	const rows = [];
	for (const [code, a, b, criterion] of samples[policy]) {
		rows.push(...await Promise.all([['a', a], ['b', b]].map(async ([suffix, instruction]) => {
			try { return await exercise(policy + '-' + code, suffix, instruction, criterion); }
			catch (error) { throw new Error(policy + '-' + code + suffix + ' ' + variant, { cause: error }); }
		})));
	}
	process.stdout.write(JSON.stringify(rows));
}
main().catch(error => { console.error(error); process.exitCode = 1; });

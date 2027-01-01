import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test, { type TestContext } from 'node:test';
import { runInNewContext } from 'node:vm';
import { Window } from 'happy-dom';
import type { App, WorkspaceLeaf } from 'obsidian';
import { createToolRegistry } from '..';
import { createNodeFetch } from '../../communication/nodeFetch';
import { createToolCoordinator } from '../../runtime/toolCoordinator';
import { createRunState } from '../../runtime/runState';
import { createReadDelivery } from '../../runtime/readDelivery';
import { createTask } from '../../orchestration/taskManager';
import type { ConversationAudit, RunContext, ToolApproval, ToolCall, ToolContext } from '../../types';
import { createToolExecutor } from '../executor';
import { readyHandle, timedViewerRequest, type Guest } from '../external/browserHost';
import { inBrowserPane, openViewer, showViewer } from '../external/browserPane';
import { browserTools } from '../external/browserTools';

import { browserPageScript, type PageRequest, type BrowserSnapshot, type ExtractResult } from '../external/browserPage';
import { prepareLocalHtml } from '../external/browserLocalFile';

const origin = 'https://catalog.example';

function fixture(t: TestContext, enabled = true) {
	const page = new Window({ url: origin + '/items?session=HIDDEN_TOKEN' });
	t.after(() => page.happyDOM.close());
	page.document.body.append(page.document.createRange().createContextualFragment(`<main>
		<h1>Catalog</h1><label>Category<select><option value="All" label="All">All</option><option value="Books" label="Books">Books</option></select></label>
		<button>Apply filters</button><p>All items</p><input type="password" aria-label="Private password" value="HIDDEN_PASSWORD">
		<p hidden>HIDDEN_TEXT</p><a href="/next?code=HIDDEN_LINK_TOKEN">Next</a>
	</main>`));
	const loads: string[] = [];
	let closed = false;
	const guest = {
		loadURL: async (address: string) => {
			loads.push(address);
			page.happyDOM.setURL(address);
			Reflect.deleteProperty(page, 'scribeBrowserPage');
			const id = new URL(address).pathname.split('/').pop();
			page.document.title = '标题 ' + id;
			page.document.body.replaceChildren(page.document.createRange().createContextualFragment(
				'<main class="content"><p><span class="content-text"></span><span>999</span></p><p><span class="content-text"></span></p></main>'));
			const spans = page.document.querySelectorAll('.content-text');
			spans[0]!.textContent = '　　段落 ' + id;
			spans[1]!.textContent = '文'.repeat(2100) + '末尾';
		},
		getURL: () => page.location.href,
		isLoadingMainFrame: () => false,
		focus() {},
		sendInputEvent() {},
		executeJavaScriptInIsolatedWorld: (world: number, [script]: { code: string }[]) => {
			assert.notEqual(world, 0);
			return Promise.resolve(script && structuredClone(runInNewContext(script.code, {
				URL: page.URL, window: page, document: page.document, location: page.location, crypto: page.crypto, NodeFilter: page.NodeFilter,
				Event: page.Event, HTMLInputElement: page.HTMLInputElement, getComputedStyle: page.getComputedStyle.bind(page),
			}) as unknown));
		},
	};
	const webview = { focus() {}, isConnected: true, getWebContentsId: () => 1, ownerDocument: {
		defaultView: { electron: { remote: { webContents: { fromId: () => guest } } } },
	} };
	const leaf = { detach: () => { closed = true; }, view: { containerEl: { querySelector: () => webview } } };
	const app = { vault: { configDir: 'test-config' }, internalPlugins: { getEnabledPluginById: () => enabled },
		workspace: { getLeavesOfType: () => closed ? [] : [leaf], revealLeaf: async () => {} },
	} as unknown as App;
	const executor = createToolExecutor(createToolRegistry([browserTools(app)]));
	const approvals: ToolApproval[] = [];
	const ctx: ToolContext = { app, cwd: process.cwd(), readDelivery: createReadDelivery(), readFiles: new Map(),
		signal: new AbortController().signal, task: createTask({ conversationId: 'fixture', instruction: 'Filter the catalog', refs: [] }),
		permissions: { executionMode: 'full-access', canCallTool: () => true, canRead: () => true, canWrite: () => true, canSendOutbound: () => true },
		approve: async approval => { approvals.push(approval); return true; },
	};
	let calls = 0;
	const execute = (name: string, input: object, context = ctx) => executor.execute({ id: String(++calls), name, input }, context);
	return { page, guest, loads, approvals, execute, ctx, executor, enable: () => { enabled = true; } };
}

type ToolPayload = {
	tabs?: { tab: string; origin: string }[];
	snapshot?: { source: string; text: string[]; controls: { ref: string; label?: string }[] };
	completed?: number;
	addedText?: string[];
	removedText?: string[];
	stopped?: string;
};

void test('网页命令分别传输时仍须先检查来源、期限和文档身份，过期动作不能触发控件', async t => {
	const { page, guest } = fixture(t);
	const invoke = async (request: PageRequest) => await guest.executeJavaScriptInIsolatedWorld(1297, [
		{ code: browserPageScript(request) },
	]) as { value?: BrowserSnapshot | ExtractResult | boolean; error?: string };
	const valid = { origin, expires: Date.now() + 60_000 };
	const snapshot = (await invoke({ ...valid, kind: 'snapshot' })).value as BrowserSnapshot;
	const identity = { ...valid, page: snapshot.page, location: snapshot.location };
	const control = snapshot.controls.find(c => c.label.includes('Apply filters'))!;
	assert.ok(control);
	let clicks = 0;
	page.document.querySelector('button')!.addEventListener('click', () => { clicks++; });
	const query = { ...identity, kind: 'extract', selector: 'p', fields: { line: 'textContent' }, trim: true, countOnly: false } as const;
	const act = { ...identity, kind: 'act', control, step: { ref: control.ref, action: 'click' } } as const;
	const check = { ...identity, kind: 'verify' } as const;
	for (const command of [query, act, check]) {
		assert.match((await invoke({ ...command, expires: 0 })).error ?? '', /timed out/iu);
		assert.match((await invoke({ ...command, origin: 'https://other.example' })).error ?? '', /Address changed/u);
		assert.match((await invoke({ ...command, page: 'different' })).error ?? '', /Page navigated/u);
	}
	assert.equal(clicks, 0);
	assert.equal((await invoke(check)).value, true);
	assert.deepEqual(((await invoke(query)).value as ExtractResult).rows, [{ line: 'All items' }]);
	assert.equal((await invoke(act)).value, true);
	assert.equal(clicks, 1);
});

void test('框架加载与视口相交分开报告，不从框架名称猜测页面受阻', async t => {
	const { page, guest, execute } = fixture(t);
	const tab = 'tab-1';
	page.document.body.append(page.document.createRange().createContextualFragment('<iframe hidden></iframe>'));
	const frame = page.document.querySelector('iframe')!;
	const embedded = { origin: 'https://other.example', frameTreeNodeId: 2, name: 'verification', url: 'https://other.example/widget' };
	Object.assign(guest, { mainFrame: { frameTreeNodeId: 1, framesInSubtree: [embedded] } });
	await execute('BrowserRead', {});
	const first = await execute('BrowserRead', { tab });
	assert.match(first.content, /"name":"verification"/u);
	assert.match(first.content, /"frameLayout":\{"direct":1,"measured":1,"intersectingViewport":0\}/u);
	frame.hidden = false;
	Object.assign(frame, { getBoundingClientRect: () => new page.DOMRect(10, 20, 180, 80) });
	const second = await execute('BrowserRead', { tab, summaryOnly: true });
	assert.match(second.content, /"intersectingViewport":1/u);
	Object.assign(frame, { getBoundingClientRect: () => new page.DOMRect(0, page.innerHeight + 1, 180, 80) });
	assert.match((await execute('BrowserRead', { tab })).content, /"intersectingViewport":0/u);
});

void test('目录只附有明确位置关系的可见组标题，范围相对本次选取，不混入记录或私密字段', async t => {
	const { page, execute, loads } = fixture(t);
	page.document.body.replaceChildren(page.document.createRange().createContextualFragment(
		'<h2>公告<span hidden>HIDDEN</span></h2><ul><li><a href="/a">甲</a></li><li><a href="/b">乙</a></li></ul>'
		+ '<div role="heading">档案</div><ol><li><a href="/c">丙</a></li><li><a href="/d">丁</a></li></ol>'
		+ '<h3 hidden>HIDDEN</h3><ul><li><a href="/e">戊</a></li></ul>'));
	await execute('BrowserRead', {});
	const tab = 'tab-1';
	await execute('BrowserRead', { tab });
	const query = { tab, selector: 'a', offset: 1, limit: 4, stableMs: 0 };
	const catalog = await execute('BrowserExtract', { ...query, catalog: true });
	assert.ok(!catalog.isError, catalog.content);
	const data = JSON.parse(catalog.content) as { groupHeadings: unknown; count: number };
	assert.equal(data.count, 4);
	assert.deepEqual(data.groupHeadings, [{ first: 1, last: 1, heading: '公告' }, { first: 2, last: 3, heading: '档案' }]);
	assert.doesNotMatch(catalog.content, /HIDDEN/u);
	assert.doesNotMatch((await execute('BrowserExtract', query)).content, /groupHeadings|公告|档案/u);
	assert.deepEqual(loads, []);
});

void test('observation reuses an open tab only after approval and a filter batch returns the change', async t => {
	const { page, approvals, execute, ctx } = fixture(t);
	page.document.querySelector('button')!.addEventListener('click', () => {
		page.document.querySelector('p')!.textContent = page.document.querySelector('select')!.value + ' only';
	});
	const listed = JSON.parse((await execute('BrowserRead', {})).content) as ToolPayload;
	assert.deepEqual(listed.tabs, [{ tab: 'tab-1', origin, title: '', url: origin + '/items' }]);
	const tab = listed.tabs[0]!.tab;
	const premature = await execute('BrowserAct', { tab, url: origin + '/items' });
	assert.equal(premature.isError, true);
	assert.match(premature.content, /BrowserRead.*Skip navigation/u);
	assert.equal(approvals.length, 0);
	assert((await execute('BrowserRead', { tab }, { ...ctx, approve: async () => false })).isError);
	const observed = await execute('BrowserRead', { tab });
	assert(!observed.isError, observed.content);
	assert(!observed.content.includes('HIDDEN'));
	assert(approvals[0]?.humanRequired);
	const { snapshot } = JSON.parse(observed.content) as ToolPayload;
	assert.equal(snapshot?.source, origin + '/items');
	const select = snapshot?.controls.find(control => control.label?.startsWith('Category'))?.ref;
	const apply = snapshot?.controls.find(control => control.label === 'Apply filters')?.ref;
	assert(select && apply, observed.content);
	const result = await execute('BrowserAct', { tab, steps: [
		{ action: 'select', ref: select, value: 'Books' }, { action: 'click', ref: apply }, { action: 'wait', text: 'Books only' },
	] });
	assert(!result.isError, result.content);
	const change = JSON.parse(result.content) as ToolPayload;
	assert.equal(change.completed, 3, result.content);
	assert.deepEqual(change.addedText, ['Books only']);
	assert.deepEqual(change.removedText, ['All items']);
	assert.equal(change.snapshot, undefined);
	assert(!result.content.includes('Catalog'));
	const newTask = createTask({ ...ctx.task.request });
	assert((await execute('BrowserRead', { tab }, { ...ctx, task: newTask, approve: async () => false })).isError);
});

void test('if a step replaces the next control, the batch stops and reports only completed steps', async t => {
	const { page, execute } = fixture(t);
	const original = page.document.querySelector('button')!;
	let clicks = 0;
	original.addEventListener('click', () => {
		clicks++;
		original.replaceWith(original.cloneNode(true));
		page.document.querySelector('button')!.addEventListener('click', () => { clicks++; });
	});
	await execute('BrowserRead', {});
	const observed = JSON.parse((await execute('BrowserRead', { tab: 'tab-1' })).content) as ToolPayload;
	const ref = observed.snapshot?.controls.find(control => control.label === 'Apply filters')?.ref;
	assert(ref);
	const result = await execute('BrowserAct', { tab: 'tab-1', steps: [{ action: 'click', ref }, { action: 'click', ref }] });
	assert.ok(result.isError, result.content);
	assert.deepEqual(result.execution?.progress, { kind: 'browser', completed: 1, total: 2, stop: 'stopped' });
	const change = JSON.parse(result.content) as ToolPayload;
	assert.equal(change.completed, 1);
	assert.match(change.stopped ?? '', /Step 2/u);
	assert.equal(clicks, 1);
});


void test('关闭核心插件时两个入口都提示启用位置，重新启用后同一工具层可继续操作', async t => {
	const { execute, enable, approvals } = fixture(t, false);
	for (const [name, args] of [['BrowserRead', {}], ['BrowserAct', { url: origin }]] as const) {
		const result = await execute(name, args);
		assert(result.isError);
		assert.match(result.content, /Settings → Core plugins → Web viewer/u);
	}
	assert.equal(approvals.length, 0);
	enable();
	assert(!(await execute('BrowserRead', {})).isError);
});

void test('长结果及控件可以翻过初始快照窗口，并按翻页后的编号操作', async t => {
	const { page, execute } = fixture(t);
	const main = page.document.querySelector('main')!.cloneNode(false);
	const template = page.document.querySelector('button')!;
	for (let i = 0; i < 305; i++) {
		const row = page.document.querySelector('p')!.cloneNode(false);
		row.textContent = 'Result ' + i;
		const button = template.cloneNode(false);
		button.textContent = 'Item ' + i;
		main.append(row, button);
	}
	page.document.body.replaceChildren(main);
	await execute('BrowserRead', {});
	const tab = 'tab-1';
	const first = await execute('BrowserRead', { tab, limit: 2 });
	const initial = (JSON.parse(first.content) as ToolPayload).snapshot!;
	assert.equal(initial.controls.length, 2);
	assert.equal(initial.text.length, 2);
	assert.match(first.content, /"nextControlOffset":2,"nextTextOffset":2/u);
	assert((await execute('BrowserRead', { tab, limit: 101 })).isError);
	const bad = await execute('BrowserRead', { tab, unsupported: 'private-data' });
	assert.match(bad.content, /Unsupported: unsupported.*Available fields/u);
	assert.doesNotMatch(bad.content, /private-data/u);
	const read = await execute('BrowserRead', { tab, controlOffset: 300, textOffset: 600 });
	assert(!read.isError, read.content);
	const snapshot = (JSON.parse(read.content) as ToolPayload).snapshot!;
	assert.deepEqual(snapshot.controls.map(control => control.label), Array.from({ length: 5 }, (_, i) => 'Item ' + (300 + i)));
	assert(snapshot.text.includes('Result 304'));
	let clicked = false;
	page.document.querySelectorAll('button')[304]!.onclick = () => { clicked = true; };
	const change = await execute('BrowserAct', { tab, steps: [
		{ action: 'wait', text: 'Result 304' }, { action: 'click', ref: snapshot.controls[4]!.ref },
	] });
	assert.equal((JSON.parse(change.content) as ToolPayload).completed, 2, change.content);
	assert(clicked);
});


void test('本地预览遵守实际路径权限，允许相对资源，关闭后停止服务', async t => {
	const { ctx } = fixture(t);
	const folder = await realpath(await mkdtemp(join(tmpdir(), 'scribe-html-')));
	const elsewhere = await realpath(await mkdtemp(join(tmpdir(), 'scribe-html-outside-')));
	t.after(() => Promise.all([folder, elsewhere].map(path => rm(path, { recursive: true, force: true }))));
	const file = join(folder, '本地.html');
	await Promise.all([writeFile(file, '<title>本地</title>'), writeFile(join(folder, 'style.css'), 'body{}'),
		writeFile(join(elsewhere, 'other.js'), 'external'), writeFile(join(folder, '.private.js'), 'hidden')]);
	await symlink(join(elsewhere, 'other.js'), join(folder, 'outside.js'));
	const local = { ...ctx, cwd: folder };
	const input = pathToFileURL(file);
	input.search = '?category=A';
	input.hash = '#list';
	const prepared = await prepareLocalHtml(input.href, local);
	const preview = await prepared.mount();
	const request = createNodeFetch(() => undefined);
	t.after(() => preview.close());
	assert.equal(preview.source(preview.address.href), input.href);
	assert.equal(await (await request(preview.address)).text(), '<title>本地</title>');
	assert.equal(await (await request(new URL('style.css', preview.address))).text(), 'body{}');
	for (const path of ['outside.js', '.private.js', '/style.css']) {
		assert.equal((await request(new URL(path, preview.address))).status, 404);
	}
	const denied = { ...local, permissions: { ...ctx.permissions, canRead: () => false } };
	await assert.rejects(prepareLocalHtml(file, denied));
	preview.close();
	await assert.rejects(request(preview.address));
});


void test('下拉选项超过首屏时仍可定位并选择后面的筛选值', async t => {
	const { page, execute } = fixture(t);
	const select = page.document.querySelector('select')!;
	for (let i = 0; i < 27; i++) {
		const option = select.options[0]!.cloneNode(false);
		option.removeAttribute('label');
		option.textContent = '筛选 ' + i;
		option.setAttribute('value', 'filter-' + i);
		select.append(option);
	}
	await execute('BrowserRead', {});
	const tab = 'tab-1';
	const read = await execute('BrowserRead', { tab });
	const ref = (JSON.parse(read.content) as ToolPayload).snapshot!.controls.find(item => item.label?.startsWith('Category'))!.ref;
	const result = await execute('BrowserRead', { tab, optionsFor: ref, optionOffset: 20 });
	assert(!result.isError, result.content);
	assert.match(result.content, /筛选 26/u);
	const filtered = await execute('BrowserAct', { tab, steps: [{ action: 'select', ref, value: '筛选 26' }] });
	assert.equal((JSON.parse(filtered.content) as ToolPayload).completed, 1);
	assert.equal(select.value, 'filter-26');
});

interface ExtractPayload {
	rows: { text: string }[];
	count: number;
	rowsHash: string;
	paragraphCount: number;
	completed: { rowsHash: string; skipped?: boolean }[];
	tabs: unknown[];
}
function payload(content: string) { return JSON.parse(content) as ExtractPayload; }

async function extractionFixture(t: TestContext) {
	const setup = fixture(t);
	const { ctx, execute } = setup;
	const cwd = await realpath(await mkdtemp(join(tmpdir(), 'scribe-extract-')));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	ctx.cwd = cwd;
	ctx.task.request.workspace = { mode: 'directory', path: cwd };
	await execute('BrowserRead', {});
	const tab = 'tab-1';
	assert((await execute('BrowserExtract', { tab, selector: 'a' })).isError);
	const observed = await execute('BrowserRead', { tab, summaryOnly: true });
	assert(!observed.isError && !observed.content.includes('Catalog'));
	return { ...setup, tab, cwd };
}

void test('按 CSS 提取可见节点，保留原段及空白，不暴露隐藏文本、敏感网址和输入值', async t => {
	const { tab, page, execute } = await extractionFixture(t);
	const long = '文'.repeat(481);
	page.document.querySelector('main')!.append(page.document.createRange().createContextualFragment(
		'<p><span class="body">　他看了  2 秒。<b hidden>不可见</b></span><span>999</span></p>'
		+ '<p><span class="body"></span><span>899</span></p><span hidden class="body">隐藏</span>'));
	const hints = await execute('BrowserRead', { tab, summaryOnly: true });
	assert.match(hints.content, /"numericOnly":true/u);
	assert.doesNotMatch(hints.content, /999|899|不可见|隐藏|他看了/u);
	page.document.querySelectorAll('.body')[1]!.textContent = long;
	const read = await execute('BrowserExtract', { tab, selector: '.body' });
	assert(!read.isError, read.content);
	assert.deepEqual(payload(read.content).rows, [{ text: '他看了  2 秒。' }, { text: long }]);
	const link = await execute('BrowserExtract', { tab, selector: 'a', fields: { title: 'textContent', url: 'href' } });
	assert.deepEqual(payload(link.content).rows, [{ title: 'Next', url: origin + '/next' }]);
	const all = await execute('BrowserExtract', { tab, selector: 'body' });
	assert.doesNotMatch(all.content, /HIDDEN|不可见/u);
	for (const input of [{ selector: 'a', fields: { value: 'value' } }, { selector: 'a', script: 'invalid' },
		{ selector: 'a', saveTo: '../outside.json' }, { selector: 'a', saveTo: 'file.md' },
		{ selector: 'a', pages: [{ url: 'https://elsewhere.example', sequence: 1, saveTo: 'a.json' }] }]) {
		assert((await execute('BrowserExtract', { tab, ...input })).isError);
	}
});

void test('等待动态内容和数量稳定，可以计数、超时重试及取消', async t => {
	const { tab, page, execute, ctx } = await extractionFixture(t);
	const selector = '.later';
	assert.equal(payload((await execute('BrowserExtract', { tab, selector, countOnly: true })).content).count, 0);
	const pending = execute('BrowserExtract', { tab, selector, minCount: 1, stableMs: 150, timeoutMs: 1500 });
	const node = page.document.querySelector('p')!.cloneNode(false);
	node.className = 'later';
	node.textContent = '开始';
	page.setTimeout(() => { page.document.body.append(node); }, 20);
	page.setTimeout(() => { node.textContent = '完成'; }, 140);
	const result = await pending;
	assert(!result.isError, result.content);
	assert.deepEqual(payload(result.content).rows, [{ text: '完成' }]);
	const fail = await execute('BrowserExtract', { tab, selector, minCount: 2, timeoutMs: 120, retries: 1 });
	assert(fail.isError);
	assert.match(fail.content, /timed out/iu);
	const controller = new AbortController();
	const cancel = execute('BrowserExtract', { tab, selector, minCount: 2 }, { ...ctx, signal: controller.signal });
	controller.abort();
	assert((await cancel).isError);
});

void test('五批提取 50 页并断点续跑，合并乱序记录和复查末页，不将正文发送给模型', async t => {
	const { tab, execute, cwd, loads, page } = await extractionFixture(t);
	const selector = 'main.content .content-text';
	const pages = Array.from({ length: 50 }, (_, i) => ({
		sequence: i + 1, url: origin + '/chapter/' + (i + 1), saveTo: String(i + 1) + '.json', title: '第' + (i + 1) + '章',
	}));
	const link = page.document.querySelector('a')!;
	page.document.body.replaceChildren();
	for (const item of pages) {
		const anchor = link.cloneNode(false);
		anchor.setAttribute('href', item.url);
		if (item.sequence === 1) anchor.setAttribute('aria-label', '点击阅读');
		anchor.textContent = item.title;
		page.document.body.append(anchor);
	}
	const links = await execute('BrowserExtract', { tab, selector: 'a', fields: { title: 'textContent', url: 'href' } });
	assert.deepEqual(payload(links.content).rows, pages.map(({ title, url }) => ({ title, url })));
	assert((await execute('BrowserExtract', { tab, selector, pages: pages.slice(0, 11) })).isError);
	let lastHash = '';
	for (let start = 0; start < 50; start += 10) {
		const input = { tab, selector, stableMs: 0, pages: pages.slice(start, start + 10) };
		const result = await execute('BrowserExtract', input);
		assert(!result.isError, result.content);
		assert(!result.content.includes('末尾'));
		const { completed } = payload(result.content);
		assert.equal(completed.length, 10);
		lastHash = completed[9]!.rowsHash;
		if (!start) {
			const resume = await execute('BrowserExtract', input);
			assert(!resume.isError, resume.content);
			assert(payload(resume.content).completed.every(row => row.skipped));
		}
	}
	assert.equal(loads.length, 50);
	const last = payload(await readFile(join(cwd, '50.json'), 'utf8'));
	assert.equal(last.rows[0]!.text, '段落 50');
	assert.equal(last.rows[1]!.text, '文'.repeat(2100) + '末尾');
	const files = pages.map(p => p.saveTo).reverse();
	const merge = { files, expectedCount: 50, header: '测试书籍', minChars: 2000, maxChars: 6000, saveTo: '合集.txt' };
	const result = await execute('BrowserMerge', merge);
	assert(!result.isError, result.content);
	assert.doesNotMatch(result.content, /outputTailMatched/u);
	assert.equal(payload(result.content).paragraphCount, 100);
	const book = await readFile(join(cwd, '合集.txt'), 'utf8');
	assert.deepEqual(book.match(/^第\d+章$/gmu), pages.map(item => item.title));
	assert(book.includes('　　段落 50') && book.endsWith('末尾\n') && !book.includes('999\n'));
	const reopen = await execute('BrowserAct', { tab, url: pages[49]!.url, summaryOnly: true });
	assert(!reopen.isError && !reopen.content.includes('末尾'));
	const verify = await execute('BrowserExtract', { tab, selector, summaryOnly: true });
	assert.equal(payload(verify.content).rowsHash, lastHash);
	assert((await execute('BrowserMerge', merge)).isError);
	for (const change of [{ expectedCount: 51 }, { minChars: 3000 }, { files: ['1.json', '1.json'], expectedCount: 2 }]) {
		assert((await execute('BrowserMerge', { ...merge, ...change, saveTo: 'bad.txt' })).isError);
	}
	await writeFile(join(cwd, '1.json'), '{}');
	assert((await execute('BrowserExtract', { tab, selector, pages: pages.slice(0, 1) })).isError);
	assert((await execute('BrowserMerge', { ...merge, saveTo: 'bad.txt' })).isError);
	await assert.rejects(readFile(join(cwd, 'bad.txt')));
	assert(!(await execute('BrowserAct', { tab, navigation: 'close' })).isError);
	assert.deepEqual(payload((await execute('BrowserRead', {})).content).tabs, []);
});

void test('批准之前不导航、不写入，拒绝跨站重定向和过期标签', async t => {
	const { ctx, tab, execute, cwd, loads, page, guest } = await extractionFixture(t);
	const pages = [{ url: origin + '/page', sequence: 1, saveTo: 'page.json' }];
	const args = { tab, selector: '.content-text', pages };
	const permissions = { ...ctx.permissions, executionMode: 'ask' as const };
	const rejected = await execute('BrowserExtract', args, { ...ctx, permissions, approve: async () => false });
	assert(rejected.isError);
	assert.equal(loads.length, 0);
	assert((await execute('BrowserExtract', args, { ...ctx, permissions: { ...permissions, canWrite: () => false } })).isError);
	const stale = await execute('BrowserExtract', args, { ...ctx, permissions, approve: async () => {
		Reflect.deleteProperty(page, 'scribeBrowserPage');
		return true;
	} });
	assert(stale.isError);
	assert.equal(loads.length, 0);
	await execute('BrowserRead', { tab });
	guest.loadURL = async () => { page.happyDOM.setURL('https://redirect.example/'); };
	assert((await execute('BrowserExtract', args)).isError);
	await assert.rejects(readFile(join(cwd, 'page.json')));
});

void test('中途页面未就绪时保留已保存的文件，重试只访问未完成的页面', async t => {
	const { tab, guest, page, execute, cwd, loads } = await extractionFixture(t);
	const pages = [1, 2, 3].map(sequence => ({ sequence, url: origin + '/' + sequence, saveTo: sequence + '.json' }));
	const load = guest.loadURL;
	guest.loadURL = async address => {
		await load(address);
		if (address === pages[1]!.url) page.document.body.replaceChildren();
	};
	const args = { tab, pages, selector: '.content-text', timeoutMs: 150, stableMs: 0 };
	const failure = await execute('BrowserExtract', args);
	assert(failure.isError);
	assert.equal(payload(failure.content).completed.length, 1);
	const first = await readFile(join(cwd, '1.json'), 'utf8');
	await assert.rejects(readFile(join(cwd, '2.json')));
	guest.loadURL = load;
	const retry = await execute('BrowserExtract', args);
	assert(!retry.isError, retry.content);
	assert.deepEqual(loads, [pages[0]!.url, pages[1]!.url, pages[1]!.url, pages[2]!.url]);
	assert.equal(first, await readFile(join(cwd, '1.json'), 'utf8'));
});

void test('笔记库内直接保存经过审批，仅返回统计，审批期间出现的文件不会被覆盖', async t => {
	const { tab, execute, cwd, ctx } = await extractionFixture(t);
	delete ctx.task.request.workspace;
	const changes: string[] = [];
	Object.assign(ctx.app.vault, {
		getFileByPath: () => null,
		create: async (path: string, content: string) => writeFile(join(cwd, path), content, { flag: 'wx' }),
	});
	const args = { tab, selector: 'h1', saveTo: 'catalog.json', sequence: 1 };
	const permissions = { ...ctx.permissions, executionMode: 'ask' as const };
	const result = await execute('BrowserExtract', args, { ...ctx, permissions,
		recordFileChange: async change => { changes.push(change.path); },
		approve: async approval => {
			assert.equal(approval.target, args.saveTo);
			assert(!approval.after?.includes('Catalog'));
			return true;
		},
	});
	assert(!result.isError, result.content);
	assert(!result.content.includes('Catalog'));
	assert.deepEqual(changes, [args.saveTo]);
	assert.equal(payload(await readFile(join(cwd, args.saveTo), 'utf8')).rows[0]!.text, 'Catalog');
	const race = await execute('BrowserExtract', { ...args, saveTo: 'race.json' }, { ...ctx, permissions,
		approve: async () => { await writeFile(join(cwd, 'race.json'), 'original'); return true; },
	});
	assert(race.isError);
	assert.equal(await readFile(join(cwd, 'race.json'), 'utf8'), 'original');
});

void test('任务内暂存五十页只落一个文件，先验网络批准、同任务复用、缺项、异任务隔离和独立回读', async t => {
	const { tab, page, ctx, cwd, loads, execute } = await extractionFixture(t);
	const links = Array.from({ length: 50 }, (_, i) => {
		const link = page.document.querySelector('a')!.cloneNode(false);
		link.setAttribute('href', '/trail/' + (i + 1));
		link.textContent = '步道 ' + (i + 1);
		return link;
	});
	page.document.body.replaceChildren(...links);
	const index = await execute('BrowserExtract', { tab, selector: 'a', catalog: true, stableMs: 0 });
	const { catalogId } = JSON.parse(index.content) as { catalogId: string };
	const batch = (start: number) => ({ tab, batch: { catalogId, start, count: 10 }, selector: '.content-text', stableMs: 0, verifyLast: start === 41 });
	const target = { catalogId, expectedCount: 50, saveTo: '步道.txt' };
	const permissions = { ...ctx.permissions, executionMode: 'ask' as const };
	const denied = { ...ctx, permissions, approve: async () => false };
	assert.ok((await execute('BrowserExtract', batch(1), denied)).isError);
	assert.deepEqual(loads, []);
	let size = 0;
	for (let start = 1; start <= 50; start += 10) {
		const result = await execute('BrowserExtract', batch(start), { ...ctx, permissions });
		assert.ok(!result.isError, result.content);
		assert.match(result.content, /"staged":true/u);
		assert.doesNotMatch(result.content, /段落|\.json|末尾/u);
		size += Buffer.byteLength(result.content);
		if (start === 1) {
			const missing = await execute('BrowserMerge', target);
			assert.ok(missing.isError && missing.content.includes('Missing staged record 11'));
			assert.match((await execute('BrowserExtract', batch(1))).content, /"reused":10/u);
			assert.ok((await execute('BrowserExtract', { ...batch(1), selector: 'p' })).isError);
		}
		if (start === 41) assert.match(result.content, /"verifiedLast":true/u);
	}
	assert.equal(loads.length, 51);
	assert.equal(loads.at(-1), origin + '/trail/50');
	assert.ok(size < 1600, String(size));
	t.diagnostic(JSON.stringify({ stagedBatchResultBytes: size, pageLoads: loads.length }));
	assert.ok((await execute('BrowserMerge', target, { ...ctx, task: { ...ctx.task } })).isError);
	assert.ok((await execute('BrowserMerge', target, denied)).isError);
	assert.ok((await execute('BrowserMerge', { ...target, prefix: '文件-' })).isError);
	assert.ok((await execute('BrowserMerge', { ...target, maxChars: 800 })).isError);
	assert.deepEqual(await readdir(cwd), []);
	const written = await execute('BrowserMerge', target, { ...ctx, permissions });
	assert.match(written.content, /"verifiedOutput":true/u);
	assert.match(written.content, /"lastPage":\{"sequence":50,"reopened":true,"outputTailMatched":true\}/u);
	assert.equal(payload(written.content).paragraphCount, 100);
	assert.deepEqual(await readdir(cwd), ['步道.txt']);
	const text = await readFile(join(cwd, '步道.txt'), 'utf8');
	const expected = links.map((_, i) => '步道 ' + (i + 1) + '\n\n　　段落 ' + (i + 1) + '\n　　' + '文'.repeat(2100) + '末尾').join('\n\n────────\n\n');
	assert.equal(text.slice(text.indexOf('\n\n') + 2), expected + '\n');
	assert.ok((await execute('BrowserMerge', target)).isError);
});

void test('合并只消除与目录同名的首个标题，不能删去同文的普通段落', async t => {
	const { tab, page, guest, execute, cwd } = await extractionFixture(t);
	page.document.body.replaceChildren(page.document.createRange().createContextualFragment(
		'<a href="/walk/1">步道</a><a href="/walk/2">步道</a>'));
	const index = await execute('BrowserExtract', { tab, selector: 'a', catalog: true, stableMs: 0 });
	const { catalogId } = JSON.parse(index.content) as { catalogId: string };
	const load = guest.loadURL;
	guest.loadURL = async url => {
		await load(url);
		const range = page.document.createRange();
		const first = url.endsWith('/1') ? range.createContextualFragment('<h1 class="title">步道</h1>')
			: range.createContextualFragment('<p class="title">步道</p>');
		page.document.querySelector('main')!.prepend(first);
	};
	const input = { tab, selector: '.title, .content-text', batch: { catalogId }, paragraphsPerPage: 3, stableMs: 0, verifyLast: true };
	assert.match((await execute('BrowserExtract', input)).content, /"verifiedLast":true/u);
	const result = await execute('BrowserMerge', { catalogId, expectedCount: 2, paragraphsPerPage: 3, saveTo: '徒步.txt' });
	assert.equal(payload(result.content).paragraphCount, 5);
	assert.match(result.content, /"minParagraphs":2,"maxParagraphs":3/u);
	const text = await readFile(join(cwd, '徒步.txt'), 'utf8');
	assert.deepEqual(text.split('\n').filter(line => line.includes('步道')), ['步道', '步道', '　　步道']);
});

void test('重开的末段只对同一任务同一记录生效，支持换行和乱序文件，复核失败会撤销', async t => {
	const { tab, ctx, guest, page, execute } = await extractionFixture(t);
	const load = guest.loadURL;
	let changed = false;
	guest.loadURL = async url => {
		await load(url);
		page.document.querySelectorAll('.content-text')[1]!.textContent = changed ? '更新后的内容' : '多行段落\n🌿';
	};
	const pages = [1, 2].map(sequence => ({ sequence, url: origin + '/walk/' + sequence, saveTo: sequence + '.json' }));
	const input = { tab, selector: '.content-text', pages, verifyLast: true, stableMs: 0 };
	assert.match((await execute('BrowserExtract', input)).content, /"verifiedLast":true/u);
	const files = ['2.json', '1.json'];
	const checked = await execute('BrowserMerge', { files, saveTo: '同一任务.txt' });
	assert.match(checked.content, /"sequence":2,"reopened":true,"outputTailMatched":true/u);
	assert.doesNotMatch(checked.content, /多行段落/u);
	const otherTask = await execute('BrowserMerge', { files, saveTo: '另一任务.txt' }, { ...ctx, task: { ...ctx.task } });
	const otherEnd = await execute('BrowserMerge', { files: ['1.json'], saveTo: '另一末页.txt' });
	changed = true;
	assert.match((await execute('BrowserExtract', input)).content, /"verifiedLast":false/u);
	const expired = await execute('BrowserMerge', { files, saveTo: '上次记录.txt' });
	for (const result of [otherTask, otherEnd, expired]) {
		assert.match(result.content, /"verifiedOutput":true/u);
		assert.doesNotMatch(result.content, /outputTailMatched/u);
	}
});

void test('暂存末页复核不符时停止合并，重试仅重新访问失败页', async t => {
	const { tab, page, guest, execute, loads, cwd } = await extractionFixture(t);
	page.document.body.replaceChildren(page.document.createRange().createContextualFragment(
		'<a href="/walk/1">东站</a><a href="/walk/2">西站</a>'));
	const index = await execute('BrowserExtract', { tab, selector: 'a', catalog: true, stableMs: 0 });
	const { catalogId } = JSON.parse(index.content) as { catalogId: string };
	const input = { tab, selector: '.content-text', batch: { catalogId }, stableMs: 0, verifyLast: true };
	const load = guest.loadURL;
	guest.loadURL = async url => {
		await load(url);
		if (loads.length === 3) page.document.querySelector('.content-text')!.textContent = '本次回查已经变化';
	};
	const failed = await execute('BrowserExtract', input);
	assert.ok(failed.isError && failed.content.includes('"verifiedLast":false'), failed.content);
	assert.equal(payload(failed.content).completed.length, 1);
	const merge = { catalogId, expectedCount: 2, saveTo: '路线.txt' };
	assert.ok((await execute('BrowserMerge', merge)).isError);
	assert.deepEqual(await readdir(cwd), []);
	const retry = await execute('BrowserExtract', input);
	assert.match(retry.content, /"reused":1,"verifiedLast":true/u);
	assert.equal(loads.filter(url => url.endsWith('/1')).length, 1);
	assert.equal(loads.length, 5);
	assert.match((await execute('BrowserMerge', merge)).content, /"verifiedOutput":true/u);
});

void test('目录引用分五批生成 50 页，未传回正文，末页独立复验，序号标题和所有段落一致', async t => {
	const { tab, execute, cwd, loads, page } = await extractionFixture(t);
	const pages = Array.from({ length: 50 }, (_, i) => ({ sequence: i + 1, title: '第' + (i + 1) + '章',
		url: origin + '/chapter/' + (i + 1), saveTo: '文章-' + String(i + 1).padStart(3, '0') + '.json' }));
	const link = page.document.querySelector('a')!;
	page.document.body.replaceChildren();
	for (const item of pages) {
		const anchor = link.cloneNode(false);
		anchor.setAttribute('href', item.url);
		anchor.textContent = item.title;
		page.document.body.append(anchor);
	}
	const selector = '.content-text';
	page.document.querySelector('a')!.setAttribute('aria-label', '打开第一个链接');
	const observed = await execute('BrowserRead', { tab });
	const auto = (JSON.parse(observed.content) as { catalog?: { count: number; catalogId: string; firstUrl: string } }).catalog;
	assert.equal(auto?.count, 50);
	assert.equal(auto.firstUrl, pages[0]!.url);
	const hints = await execute('BrowserRead', { tab, summaryOnly: true });
	assert.deepEqual((JSON.parse(hints.content) as { catalog: unknown }).catalog, auto);
	assert.match(hints.content, /a\[href\]/u);
	assert.doesNotMatch(hints.content, /第1章|HIDDEN/u);
	assert.match(hints.content, /"catalogId".*"count":50.*"firstUrl"/u);
	const preview = await execute('BrowserExtract', { tab, selector: 'a', limit: 2, offset: 7 });
	assert.deepEqual(payload(preview.content).rows, [{ text: '第8章' }, { text: '第9章' }]);
	assert.match(preview.content, /"total":50,"nextOffset":9/u);

	let inputBytes = 0, resultBytes = 0;
	const measured = async (name: string, input: object) => {
		inputBytes += Buffer.byteLength(JSON.stringify(input));
		const result = await execute(name, input);
		assert.ok(!result.isError, result.content);
		assert.doesNotMatch(result.content, /末尾|段落 [0-9]|HIDDEN/u);
		resultBytes += Buffer.byteLength(result.content);
		return result.content;
	};
	const list = await measured('BrowserExtract', { tab, selector: 'a', catalog: true, limit: 50, stableMs: 0 });
	const { catalogId, count } = JSON.parse(list) as { catalogId: string; count: number };
	assert.equal(count, 50);
	assert.ok(catalogId && !list.includes('第23章'));
	assert.equal(auto?.catalogId, catalogId);
	const prefix = '文章-';
	for (let start = 1; start <= count; start += 10) {
		const input = { tab, selector, stableMs: 0, batch: { catalogId, prefix, start, count: 10 }, verifyLast: start === 41 };
		const result = await measured('BrowserExtract', input);
		assert.equal(payload(result).completed.length, 10);
		if (start === 41) assert.match(result, /"verifiedLast":true/u);
		if (start === 1) {
			assert.match(result, /"verifiedLast":null.*verifyLast=true/u);
			const resume = await execute('BrowserExtract', input);
			assert(!resume.isError && payload(resume.content).completed.every(row => row.skipped));
		}
	}
	assert.deepEqual(loads, [...pages.map(p => p.url), pages[49]!.url]);
	const wrongMode = await execute('BrowserExtract', { tab, selector, verifyLast: true, saveTo: '单页.json' });
	assert.ok(wrongMode.isError && wrongMode.content.includes('original batch or pages'));
	const lateCheck = await execute('BrowserExtract', { tab, selector, stableMs: 0, verifyLast: true,
		batch: { catalogId, prefix, start: 41, count: 10 } });
	assert.match(lateCheck.content, /"verifiedLast":true/u);
	assert.ok(payload(lateCheck.content).completed.every(row => row.skipped));
	assert.deepEqual(loads.slice(51), [pages[49]!.url]);
	const wrongRows = await execute('BrowserExtract', { tab, selector, paragraphsPerPage: 1, saveTo: '不应写入.json' });
	assert.ok(wrongRows.isError && wrongRows.content.includes('Paragraphs found: 2'));
	await assert.rejects(readFile(join(cwd, '不应写入.json')), { code: 'ENOENT' });
	const receipt = await measured('BrowserMerge', { prefix, expectedCount: 50, minChars: 2000, maxChars: 6000, saveTo: '全部.txt' });
	assert.equal(payload(receipt).paragraphCount, 100);
	assert.match(receipt, /"verifiedOutput":true/u);
	assert.match(receipt, /"outputTailMatched":true/u);
	assert.match(receipt, /"minParagraphs":2,"maxParagraphs":2/u);
	const invalid = await execute('BrowserMerge', { prefix, expectedCount: 50, paragraphsPerPage: 3, saveTo: '段数不符.txt' });
	assert.ok(invalid.isError && invalid.content.includes('actual paragraphs: 2'));
	const text = await readFile(join(cwd, '全部.txt'), 'utf8');
	const expected = pages.map(p => p.title + '\n\n　　段落 ' + p.sequence + '\n　　' + '文'.repeat(2100) + '末尾').join('\n\n────────\n\n');
	assert.equal(text.slice(text.indexOf('\n\n') + 2), expected + '\n');
	const oldRepeated = Buffer.byteLength(JSON.stringify(pages)) + Buffer.byteLength(JSON.stringify(pages.map(p => p.saveTo)));
	t.diagnostic(JSON.stringify({ inputBytes, resultBytes, oldPageAndFileArraysOnly: oldRepeated }));
	assert.ok(inputBytes < oldRepeated / 4 && resultBytes < 5000);
});

void test('不同网址给出相同正文时保留两篇并在合并回执中标记重复序号', async t => {
	const { tab, execute, cwd } = await extractionFixture(t);
	const pages = [1, 2].map(sequence => ({
		sequence, title: '第' + sequence + '篇', url: origin + '/' + sequence + '/same', saveTo: sequence + '.json',
	}));
	const saved = await execute('BrowserExtract', { tab, selector: '.content-text', stableMs: 0, pages });
	assert.equal(saved.isError, false, saved.content);
	const result = await execute('BrowserMerge', { files: pages.map(p => p.saveTo), expectedCount: 2, saveTo: '合并.txt' });
	assert.equal(result.isError, false, result.content);
	const report = JSON.parse(result.content) as { duplicateCount: number; duplicateText: number[][]; warning: string };
	assert.equal(report.duplicateCount, 1);
	assert.deepEqual(report.duplicateText, [[1, 2]]);
	assert.match(report.warning, /Different URLs returned identical text/u);
	assert.match(await readFile(join(cwd, '合并.txt'), 'utf8'), /第1篇[\s\S]*段落 same[\s\S]*第2篇[\s\S]*段落 same/u);
});

void test('目录拒绝跨站、重复、私密参数和超范围，批次不绕过授权，页面变化后复核失败', async t => {
	const { tab, ctx, execute, page, loads, guest } = await extractionFixture(t);
	const link = page.document.querySelector('a')!;
	const input = { tab, selector: 'a', catalog: true, stableMs: 0 };
	for (const href of ['/a?token=HIDDEN', 'https://other.example/blocked', '/a#secret=HIDDEN']) {
		link.setAttribute('href', href);
		const result = await execute('BrowserExtract', input);
		assert.ok(result.isError && !result.content.includes('HIDDEN'));
	}
	link.setAttribute('href', '/one');
	page.document.body.append(link.cloneNode(true));
	assert((await execute('BrowserExtract', input)).isError);
	const { catalogId } = JSON.parse((await execute('BrowserExtract', { ...input, limit: 1 })).content) as { catalogId: string };
	const batch = { catalogId, prefix: '资料-', start: 1, count: 1 };
	const args = { tab, selector: '.content-text', title: '批量保存', batch, stableMs: 0, paragraphsPerPage: 2 };
	const wrong = await execute('BrowserExtract', { ...args, saveTo: '收件箱' });
	assert.ok(wrong.isError);
	assert.match(wrong.content, /omit outer saveTo .*batch.prefix/u);
	const missing = await execute('BrowserExtract', { ...args, batch: { ...batch, prefix: '不存在/页-' } });
	assert.ok(missing.isError);
	assert.match(missing.content, /Parent directory does not exist.*filename prefix.*existing folder/u);
	assert.doesNotMatch(missing.content, /ENOENT|realpath/u);
	for (const invalid of [{ count: 2 }, { start: 0 }, { count: 11 }, { catalogId: 'other' }, { prefix: '../outside-' }]) {
		assert((await execute('BrowserExtract', { ...args, batch: { ...batch, ...invalid } })).isError);
	}
	const permissions = { ...ctx.permissions, executionMode: 'ask' as const };
	const denied = await execute('BrowserExtract', args, { ...ctx, permissions, approve: async approval => {
		assert.match(approval.after ?? '', /\/one.*资料-001\.json/u);
		return false;
	} });
	assert(denied.isError && !loads.length);
	const load = guest.loadURL;
	guest.loadURL = async url => {
		await load(url);
		if (loads.length === 2) page.document.querySelector('.content-text')!.textContent = '第二次变化';
	};
	const result = await execute('BrowserExtract', { ...args, verifyLast: true });
	assert(result.isError);
	assert.match(result.content, /"verifiedLast":false/u);
	assert.equal(loads.length, 2);
	assert((await execute('BrowserMerge', { prefix: '资料-', files: ['资料-001.json'], expectedCount: 1, saveTo: '合并.txt' })).isError);
});

void test('网页在右侧分栏打开并复用该分栏，不抢走当前标签与输入焦点，关闭分栏后重建', async t => {
	const win = new Window();
	t.after(() => win.happyDOM.close());
	const doc = win.document;
	doc.body.append(doc.createRange().createContextualFragment('<div><textarea></textarea></div>'));
	const noteContainer = doc.body.lastElementChild as unknown as HTMLElement;
	const editor = noteContainer.querySelector('textarea') as unknown as HTMLElement;
	editor.focus();

	type MockGroup = { children: MockLeaf[]; active?: MockLeaf; selectTab(target: MockLeaf): void };
	type MockLeaf = {
		parent: MockGroup;
		view: { getViewType(): string; containerEl: HTMLElement & { isShown(): boolean } };
		setViewState(state: { type: string; active?: boolean; state?: Record<string, unknown> }): Promise<void>;
	};
	const makeGroup = (): MockGroup => {
		const group: MockGroup = { children: [], selectTab(target) { group.active = target; } };
		return group;
	};
	const makeLeaf = (group: MockGroup, type: string): MockLeaf => {
		doc.body.append(doc.createRange().createContextualFragment('<div></div>'));
		const container = doc.body.lastElementChild as unknown as HTMLElement & { isShown(): boolean };
		container.isShown = () => group.active === leaf;
		let viewType = type;
		const leaf: MockLeaf = {
			parent: group,
			view: { getViewType: () => viewType, containerEl: container },
			async setViewState(next) {
				await Promise.resolve();
				assert.equal(next.active, false);
				viewType = next.type;
			},
		};
		group.children.push(leaf);
		group.active = leaf;
		return leaf;
	};

	const leftGroup = makeGroup();
	const noteLeaf: MockLeaf = {
		parent: leftGroup,
		view: { getViewType: () => 'markdown', containerEl: Object.assign(noteContainer, { isShown: () => leftGroup.active === noteLeaf }) },
		async setViewState() { await Promise.resolve(); },
	};
	leftGroup.children.push(noteLeaf);
	leftGroup.active = noteLeaf;

	const groups: MockGroup[] = [leftGroup];
	let activeLeaf: MockLeaf = noteLeaf;
	let splits = 0;
	let inGroupAdds = 0;
	let reveals = 0;
	const setActiveCalls: Array<{ leaf: MockLeaf; focus?: boolean }> = [];
	const app = {
		workspace: {
			rootSplit: {},
			getMostRecentLeaf: () => activeLeaf,
			iterateAllLeaves(cb: (leaf: MockLeaf) => void) {
				for (const g of groups) for (const l of g.children) cb(l);
			},
			iterateRootLeaves(cb: (leaf: MockLeaf) => void) {
				for (const g of groups) for (const l of g.children) cb(l);
			},
			createLeafBySplit(anchor: MockLeaf, direction: string) {
				assert.equal(anchor, noteLeaf);
				assert.equal(direction, 'vertical');
				splits++;
				const right = makeGroup();
				groups.push(right);
				const created = makeLeaf(right, 'empty');
				// 模拟 Obsidian 创建分栏时顺带激活新标签并抢走 DOM 焦点的行为。
				activeLeaf = created;
				const decoy = doc.createRange().createContextualFragment('<input>').firstElementChild as unknown as HTMLElement;
				created.view.containerEl.append(decoy);
				decoy.focus();
				return created;
			},
			createLeafInTabGroup(group: MockGroup) {
				inGroupAdds++;
				const created = makeLeaf(group, 'empty');
				activeLeaf = created;
				return created;
			},
			setActiveLeaf(leaf: MockLeaf, params?: { focus?: boolean }) {
				setActiveCalls.push({ leaf, focus: params?.focus });
				activeLeaf = leaf;
			},
			revealLeaf: async (leaf: MockLeaf) => {
				await Promise.resolve();
				reveals++;
				leaf.parent.active = leaf;
				activeLeaf = leaf;
			},
		},
	} as unknown as App;

	const first = await openViewer(app, 'webviewer', { url: 'https://a.example' }) as unknown as MockLeaf;
	assert.equal(splits, 1);
	assert.equal(inGroupAdds, 0);
	assert.equal(inBrowserPane(app, first as unknown as WorkspaceLeaf), true);
	assert.equal(activeLeaf, noteLeaf);
	assert.equal(doc.activeElement, editor);
	assert.equal(setActiveCalls.at(-1)?.focus, false);

	const second = await openViewer(app, 'webviewer', { url: 'https://b.example' }) as unknown as MockLeaf;
	assert.equal(splits, 1);
	assert.equal(inGroupAdds, 1);
	assert.equal(second.parent, first.parent);
	assert.equal(second.parent.active, second);
	assert.equal(activeLeaf, noteLeaf);
	assert.equal(doc.activeElement, editor);

	// 读取第一个网页时只切换右侧分栏内部标签，不惊动左侧笔记也不走 revealLeaf。
	assert.equal(await showViewer(app, first as unknown as WorkspaceLeaf), true);
	assert.equal(first.parent.active, first);
	assert.equal(reveals, 0);
	assert.equal(activeLeaf, noteLeaf);
	assert.equal(doc.activeElement, editor);

	// 用户手动开在左侧笔记同一标签组里的网页，隐藏时不切过去以免盖住笔记。
	const manual = makeLeaf(leftGroup, 'webviewer');
	leftGroup.active = noteLeaf;
	assert.equal(await showViewer(app, manual as unknown as WorkspaceLeaf), false);
	assert.equal(leftGroup.active, noteLeaf);
	assert.equal(reveals, 0);

	// 关掉整个浏览器分栏后，下一次打开网页重新在右侧新建分栏。
	first.parent.children.length = 0;
	const third = await openViewer(app, 'webviewer', { url: 'https://c.example' }) as unknown as MockLeaf;
	assert.equal(splits, 2);
	assert.notEqual(third.parent, first.parent);
	assert.equal(activeLeaf, noteLeaf);
	assert.equal(doc.activeElement, editor);
});

void test('样页取证只用当前已核对的文档，复核强制重开。保存前与续跑都检查字数上下限', async t => {
	const { tab, execute, cwd, loads } = await extractionFixture(t);
	const url = origin + '/notes/1';
	const open = await execute('BrowserAct', { tab, url, summaryOnly: true });
	assert.equal(open.isError, false, open.content);
	const pages = [{ url, title: '目录标题', sequence: 1, saveTo: '样页.json' }];
	const input = { tab, selector: '.content-text', stableMs: 0, pages };
	for (const limits of [{ minChars: 3000 }, { maxChars: 20 }, { minChars: 2000, maxChars: 100 }]) {
		const bad = await execute('BrowserExtract', { ...input, ...limits });
		assert.ok(bad.isError);
		await assert.rejects(readFile(join(cwd, '样页.json')), { code: 'ENOENT' });
	}
	assert.deepEqual(loads, [url]);
	const ok = await execute('BrowserExtract', { ...input, minChars: 2000, maxChars: 3000, verifyLast: true });
	assert.equal(ok.isError, false, ok.content);
	assert.match(ok.content, /"verifiedLast":true/u);
	assert.match(ok.content, /目录标题/u);
	const stale = await execute('BrowserExtract', { ...input, maxChars: 1000 });
	assert.ok(stale.isError && stale.content.includes('unexpected character count'));
	assert.deepEqual(loads, [url, url]);
});

async function catalogRun(t: TestContext) {
	const { ctx, executor, page, guest, loads, tab, cwd, execute } = await extractionFixture(t);
	const links = Array.from({ length: 4 }, (_, i) => {
		const link = page.document.querySelector('a')!.cloneNode(false);
		link.setAttribute('href', '/trail/' + (i + 1));
		link.textContent = '条目 ' + (i + 1);
		return link;
	});
	page.document.body.replaceChildren(...links);
	const index = await execute('BrowserExtract', { tab, selector: 'a', catalog: true, stableMs: 0 });
	const { catalogId } = JSON.parse(index.content) as { catalogId: string };
	const coordinator = createToolCoordinator(ctx.app, executor);
	const steering = new AbortController();
	const run: RunContext = {
		task: ctx.task, cwd, signal: ctx.signal, permissions: { ...ctx.permissions, executionMode: 'ask' },
		readDelivery: ctx.readDelivery, readFiles: ctx.readFiles, model: { providerId: 'test', model: 'test' },
		observer: {}, nextSteeringSignal: () => steering.signal,
	};
	const first = { tab, batch: { catalogId, start: 1, count: 2 }, selector: '.content-text', stableMs: 0 };
	const second = { ...first, batch: { ...first.batch, start: 3 }, afterBatch: true, verifyLast: true };
	const merge = { catalogId, afterBatch: true, expectedCount: 4, saveTo: '顺序.txt' };
	const collect = async (calls: ToolCall[], approve: NonNullable<ToolContext['approve']>, resumed = false) => {
		const results = [];
		for await (const { result } of coordinator.runCalls({ ...createRunState(run), pendingCalls: calls, resumed }, run, approve)) {
			results.push(result);
		}
		return results;
	};
	const sequence = (next = second, last = merge) => [{ name: 'BrowserExtract', id: 'a', input: first },
		{ name: 'BrowserExtract', id: 'b', input: next }, { name: 'BrowserMerge', id: 'c', input: last }];
	return { cwd, run, first, second, merge, collect, sequence, loads, steering, guest, page, execute };
}

void test('同轮多批网页取证和合并逐步审批，已核实回执为唯一续批依据，末页独立重开且成品逐字回读', async t => {
	const { collect, sequence, loads, cwd, run, execute, merge } = await catalogRun(t);
	const approvals: ToolApproval[] = [];
	const audit: string[] = [];
	run.recordAudit = async event => { if (event.kind === 'tool') audit.push(event.callId + ':' + event.phase); };
	const results = await collect(sequence(), async approval => { approvals.push(approval); return true; });
	assert.ok(results.every(r => !r.isError), results.map(r => r.content).join('\n'));
	assert.deepEqual(approvals.map(item => item.kind ?? 'write'), ['browser', 'browser', 'write']);
	assert.deepEqual(audit, ['a:start', 'a:end', 'b:start', 'b:end', 'c:start', 'c:end']);
	assert.equal(loads.length, 5);
	assert.equal(loads[3], loads[4]);
	assert.match(results[1]!.content, /"verifiedLast":true/u);
	assert.match(results[2]!.content, /"verifiedOutput":true/u);
	assert.match(results[2]!.content, /"outputTailMatched":true/u);
	const text = await readFile(join(cwd, merge.saveTo), 'utf8');
	// 毫秒可以是 999，独立核对采集时间和正文，避免用时间中的数字判断是否混入网页内容。
	const [header, first, last] = /^Collected \(UTC\) (\S+) to (\S+)\n\n/u.exec(text) ?? [];
	assert.ok(header && first && last && first <= last);
	assert.equal(new Date(first).toISOString(), first);
	assert.equal(new Date(last).toISOString(), last);
	const sections = [1, 2, 3, 4].map(id => `条目 ${id}\n\n\u3000\u3000段落 ${id}\n\u3000\u3000${'文'.repeat(2100)}末尾`);
	assert.equal(text.slice(header.length), sections.join('\n\n────────\n\n') + '\n');
	assert.ok((await execute('BrowserMerge', { ...merge, saveTo: '另一份.txt' })).isError);
	assert.deepEqual(await readdir(cwd), [merge.saveTo]);
});

void test('省略目录编号只继承本轮紧邻的成功暂存，显式传入不同编号必须停止', async t => {
	const { collect, first, second, merge, cwd, execute } = await catalogRun(t);
	const next = { ...second, batch: { start: 3, count: 2 } };
	const last = { afterBatch: true, saveTo: merge.saveTo, expectedCount: 4 };
	assert.ok((await execute('BrowserExtract', next)).isError);
	assert.ok((await execute('BrowserMerge', last)).isError);
	const run = (id?: string) => collect([
		{ name: 'BrowserExtract', id: 'a', input: first },
		{ name: 'BrowserExtract', id: 'b', input: next },
		{ name: 'BrowserMerge', id: 'c', input: id ? { ...last, catalogId: id } : last },
	], async () => true);
	assert.ok((await run('无效目录'))[2]?.isError);
	assert.deepEqual(await readdir(cwd), []);
	const results = await run();
	assert.ok(results.every(r => !r.isError), results.map(r => r.content).join('\n'));
	assert.match(results[2]!.content, /"outputTailMatched":true/u);
	assert.deepEqual(await readdir(cwd), [merge.saveTo]);
});

void test('批次失败、复核异常、用户插话或范围不符均阻断同轮合并，即使原有暂存已经齐全', async t => {
	for (const mode of ['拒绝首批', '拒绝续批', '拒绝写入', '更改条件', '范围不符', '不连续', '复核异常', '打断', '续做', '插话']) {
		const { collect, sequence, first, second, merge, cwd, steering, guest, page, execute, loads } = await catalogRun(t);
		if (mode === '拒绝续批') {
			const prior = await execute('BrowserExtract', { ...first, batch: { ...first.batch, count: 4 } });
			assert.equal(prior.isError, false, prior.content);
		}
		if (mode === '复核异常') {
			const load = guest.loadURL;
			guest.loadURL = async address => {
				await load(address);
				if (loads.length === 5) page.document.querySelector('.content-text')!.textContent = '已换版';
			};
		}
		const calls: ToolCall[] = sequence(mode === '更改条件' ? { ...second, selector: 'main p' }
			: mode === '不连续' ? { ...second, batch: { ...second.batch, start: 2 } } : second,
		mode === '范围不符' ? { ...merge, expectedCount: 3 } : merge);
		if (mode === '打断') calls.splice(2, 0, { name: 'BrowserRead', id: 'interrupt', input: {} });
		let approved = 0;
		const results = await collect(calls, async () => {
			approved++;
			if (mode === '插话' && approved === 3) steering.abort();
			return approved !== ['拒绝首批', '拒绝续批', '拒绝写入'].indexOf(mode) + 1;
		}, mode === '续做');
		assert.equal(results.at(-1)?.isError, true, mode);
		assert.equal(approved, ['拒绝首批', '更改条件', '不连续', '续做'].includes(mode) ? 1 : ['插话', '拒绝写入'].includes(mode) ? 3 : 2, mode);
		assert.deepEqual(await readdir(cwd), [], mode);
	}
});

void test('明确指定唯一标签只读摘要并照常审批，多个标签或没有标签时仅列清单', async t => {
	const { ctx, approvals, execute, guest } = fixture(t);
	const workspace = ctx.app.workspace;
	const leaf = workspace.getLeavesOfType('webviewer')[0]!;
	const read = () => execute('BrowserRead', { tab: 'only' });
	const capture = t.mock.method(guest, 'executeJavaScriptInIsolatedWorld');
	for (const leaves of [[], [leaf, { ...leaf }]]) {
		const tabs = t.mock.method(workspace, 'getLeavesOfType', () => leaves);
		const result = await read();
		assert.equal(result.isError, false, result.content);
		assert.equal((JSON.parse(result.content) as ToolPayload).tabs?.length, leaves.length);
		assert.equal(approvals.length, 0);
		assert.equal(capture.mock.callCount(), 0);
		tabs.mock.restore();
	}
	for (const extra of [{ screenshot: true }, { summaryOnly: false }, { limit: 1 }]) {
		assert.equal((await execute('BrowserRead', { tab: 'only', ...extra })).isError, true);
	}
	assert.equal(approvals.length, 0);
	const result = await read();
	assert.equal(result.isError, false, result.content);
	assert.match(result.content, /"tab":"tab-1"/u);
	assert.doesNotMatch(result.content, /HIDDEN|snapshot|Filter|controls/u);
	assert.equal(capture.mock.callCount(), 1);
	assert.equal(approvals.length, 1);
	assert.equal(approvals[0]?.kind, 'browser');
	assert.equal(approvals[0]?.humanRequired, true);
	assert.equal((await execute('BrowserRead', { tab: 'tab-1', summaryOnly: true })).content, result.content);
});

void test('拒绝、同源跳转、替换或新增网页标签均不能建立唯一标签读取权限', async t => {
	for (const change of ['拒绝', '跳转', '替换', '新增']) {
		const { ctx, guest, page, execute } = fixture(t);
		const workspace = ctx.app.workspace;
		const leaf = workspace.getLeavesOfType('webviewer')[0]!;
		const capture = t.mock.method(guest, 'executeJavaScriptInIsolatedWorld');
		let approvals = 0;
		ctx.approve = async () => {
			if (++approvals !== 1) return false;
			if (change === '跳转') page.happyDOM.setURL(origin + '/changed');
			if (change === '替换') t.mock.method(workspace, 'getLeavesOfType', () => [{ ...leaf }]);
			if (change === '新增') t.mock.method(workspace, 'getLeavesOfType', () => [leaf, { ...leaf }]);
			return change !== '拒绝';
		};
		const result = await execute('BrowserRead', { tab: 'only' });
		assert.equal(result.isError, true, change);
		assert.equal(approvals, 1);
		assert.equal(capture.mock.callCount(), 0);
		assert.doesNotMatch(result.content, /HIDDEN|snapshot|Filter|controls/u);
	}
});

void test('浏览器等待入口在页面就绪后返回，标签关闭和取消分别终止', async t => {
	const { guest } = fixture(t);
	let loading = true;
	guest.isLoadingMainFrame = () => { const previous = loading; loading = false; return previous; };
	const tab: Guest = { ...guest, on() {}, off() {}, reload() {},
		navigationHistory: { canGoBack: () => false, canGoForward: () => false, goBack() {}, goForward() {} },
		capturePage: () => assert.fail('等待加载不需要截图'),
	};
	const getGuest = () => tab;
	const controller = new AbortController();
	assert.equal(await readyHandle(() => true, getGuest, controller.signal), tab);
	await assert.rejects(readyHandle(() => false, getGuest, controller.signal), /Browser tab closed/u);
	controller.abort();
	await assert.rejects(readyHandle(() => true, getGuest, controller.signal), { name: 'AbortError' });
});

void test('网页调用完成即释放等待，超时、原始异常和用户取消仍能区分', async () => {
	const controller = new AbortController();
	const { signal } = controller;
	const error = new Error('页面响应异常');
	assert.equal(await timedViewerRequest(signal, async () => '页面', 50), '页面');
	await assert.rejects(timedViewerRequest(signal, async () => { throw error; }), value => value === error);
	const expired = timedViewerRequest(signal, () => delay(40), 5);
	await assert.rejects(expired, /Page response timed out/u);
	assert.equal(signal.aborted, false);
	let started = false;
	const cancelled = timedViewerRequest(signal, async () => { started = true; });
	controller.abort();
	await assert.rejects(cancelled, /Browser action cancelled/u);
	await assert.rejects(timedViewerRequest(signal, async () => { started = true; }), { name: 'AbortError' });
	assert.equal(started, false);
});

void test('截图回执保留独立图片引用，拒绝时不截图，批准后再次核对页面', async t => {
	const { guest, execute, ctx } = fixture(t);
	const cwd = await realpath(await mkdtemp(join(tmpdir(), 'scribe-browser-image-')));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
	let captures = 0;
	Object.assign(guest, { async capturePage() {
		captures++;
		return { toPNG: () => png };
	} });
	await execute('BrowserRead', {});
	const input = { tab: 'tab-1', screenshot: true };
	const denied = await execute('BrowserRead', input, { ...ctx, cwd, approve: async () => false });
	assert.ok(denied.isError);
	assert.equal(captures, 0);
	const result = await execute('BrowserRead', input, { ...ctx, cwd });
	assert.equal(result.isError, false, result.content);
	assert.equal(captures, 1);
	assert.deepEqual(JSON.parse(result.content), { tab: 'tab-1', source: origin + '/items', screenshot: 'Current viewport' });
	assert.equal(result.imageRefs?.length, 1);
	assert.deepEqual(await readFile(join(cwd, result.imageRefs[0]!.path)), png);
});

void test('网页工具拒绝错误步骤和嵌套参数，不能申请授权、加载页面或尝试写入', async t => {
	const { approvals, execute, ctx, loads, page } = fixture(t);
	const tab = 'tab-1';
	await execute('BrowserRead', {});
	await execute('BrowserRead', { tab });
	const prior = approvals.length;
	const input = { ...ctx, permissions: { ...ctx.permissions, executionMode: 'ask' as const } };
	const calls = [
		['BrowserRead', { tab, limit: 0 }],
		['BrowserRead', { tab: 'only', summaryOnly: true, extra: undefined }],
		['BrowserAct', { tab, steps: [{ action: 'wait', text: 'Catalog', extra: 'private' }] }],
		['BrowserAct', { tab, steps: [{ action: 'wait', text: '😀'.repeat(161) }] }],
		['BrowserAct', { tab, navigation: 'reload', steps: [{ action: 'wait', text: 'Catalog' }] }],
		['BrowserExtract', { tab, selector: 'p', fields: { title: 'textContent', other: 'textContent' } }],
		['BrowserExtract', { tab, selector: 'p', pages: [{ url: origin, sequence: 1, saveTo: 'x.json', extra: 'private' }] }],
		['BrowserMerge', { saveTo: 'out.txt', files: ['x.json', 2] }],
	] as const;
	for (const [name, args] of calls) {
		const result = await execute(name, args, input);
		assert.equal(result.isError, true, name + ': ' + result.content);
		assert.doesNotMatch(result.content, /private/u);
	}
	assert.equal(approvals.length, prior);
	assert.deepEqual(loads, []);
	assert.equal(page.location.pathname, '/items');
	const waited = await execute('BrowserAct', { tab, steps: [{ action: 'wait', text: ' '.repeat(200) + 'Catalog', value: undefined }] });
	assert.equal(waited.isError, false, waited.content);
	assert.match(waited.content, /"completed":1/u);
	// 和声明校验一致，以 Unicode 码点计量，裁剪空白后刚好达到上限仍合法。
	const text = '😀'.repeat(160);
	page.document.querySelector('p')!.textContent = text;
	const full = await execute('BrowserAct', { tab, steps: [{ action: 'wait', text }] });
	assert.equal(full.isError, false, full.content);
});

void test('浏览器类型校验保留标签排他锁和只读调用的串行边界', async t => {
	const { execute, executor, ctx, guest } = fixture(t);
	await execute('BrowserRead', {});
	const tab = 'tab-1';
	const call = { id: 'one', name: 'BrowserRead', input: { tab } };
	assert.equal(executor.concurrentCall?.(call, ctx), false);
	assert.equal(await executor.prepareConcurrentGroup?.([call, { ...call, id: 'two' }], ctx), undefined);
	await execute('BrowserRead', { tab });
	let entered!: () => void, release!: () => void;
	const busy = new Promise<void>(resolve => { entered = resolve; });
	const resume = new Promise<void>(resolve => { release = resolve; });
	const original = guest.executeJavaScriptInIsolatedWorld;
	const hold = t.mock.method(guest, 'executeJavaScriptInIsolatedWorld', async (...args: Parameters<typeof original>) => {
		entered();
		await resume;
		return original(...args);
	});
	const first = execute('BrowserRead', { tab });
	try {
		assert.ok(await Promise.race([busy.then(() => true), first.then(() => false)]), '首次读取未进入页面');
		const second = await execute('BrowserRead', { tab });
		assert.ok(second.isError);
		assert.match(second.content, /Tab busy with another action/u);
	} finally {
		release();
		hold.mock.restore();
	}
	assert.equal((await first).isError, false);
	assert.equal((await execute('BrowserRead', { tab })).isError, false);
});

void test('类型化校验保留动态范围、安全整数、空白文本、旧 undefined 字段和动作参数语义', async t => {
	const { tab, page, execute, cwd } = await extractionFixture(t);
	page.document.querySelector('main')!.append(page.document.createRange().createContextualFragment(
		'<input type="text" aria-label="Search" value="old"><a href="/item/1">项目一</a><a href="/item/2">项目二</a>'));
	const observed = JSON.parse((await execute('BrowserRead', { tab })).content) as ToolPayload;
	const controls = observed.snapshot!.controls;
	const search = controls.find(c => c.label === 'Search')!.ref;
	const select = controls.find(c => c.label?.startsWith('Category'))!.ref;
	const apply = controls.find(c => c.label === 'Apply filters')!.ref;
	const unsafe = Number.MAX_SAFE_INTEGER + 1;
	const index = await execute('BrowserExtract', { tab, selector: 'a[href^="/item/"]', catalog: true, stableMs: 0 });
	assert.equal(index.isError, false, index.content);
	const { catalogId } = JSON.parse(index.content) as { catalogId: string };

	const rejected: readonly [string, object, RegExp][] = [
		['BrowserRead', { tab, controlOffset: unsafe }, /Offset must be a nonnegative integer/u],
		['BrowserRead', { tab, textOffset: unsafe }, /Offset must be a nonnegative integer/u],
		['BrowserRead', { tab, optionsFor: select, optionOffset: unsafe }, /Offset must be a nonnegative integer/u],
		['BrowserRead', { tab, optionsFor: '   ' }, /optionsFor must be nonempty text/u],
		['BrowserRead', { tab, limit: 101 }, /limit must be 1–100/u],
		['BrowserAct', { url: '   ' }, /url must be nonempty text/u],
		['BrowserAct', { tab, steps: [{ action: 'click', ref: apply, value: 'x' }] }, /Step must be/u],
		['BrowserAct', { tab, steps: [{ action: 'fill', ref: search }] }, /value must be nonempty text/u],
		['BrowserAct', { tab, steps: [{ action: 'select', ref: select, value: '   ' }] }, /value must be nonempty text/u],
		['BrowserAct', { tab, steps: [{ action: 'wait' }] }, /text must be nonempty text/u],
		['BrowserAct', { tab, steps: [{ action: 'scroll' }] }, /value must be nonempty text/u],
		['BrowserAct', { tab, steps: [{ action: 'key', value: 'Enter', ref: '   ' }] }, /ref must be nonempty text/u],
		['BrowserExtract', { tab, selector: 'a', catalog: true, limit: 501 }, /Supply an integer from 1 to 500/u],
		['BrowserExtract', { tab, selector: 'a', timeoutMs: 200, stableMs: 200 }, /Supply an integer from 0 to 199/u],
		['BrowserExtract', { tab, selector: 'a', timeoutMs: 99 }, /Supply an integer from 100 to 60000/u],
		['BrowserExtract', { tab, selector: 'a', retries: 4 }, /Supply an integer from 0 to 3/u],
		['BrowserExtract', { tab, selector: 'a', paragraphsPerPage: 5001 }, /Supply an integer from 1 to 5000/u],
		['BrowserExtract', { tab, selector: 'a', minCount: 0 }, /Supply an integer from 1 to 5000/u],
		['BrowserExtract', { tab, selector: 'a', offset: unsafe }, /Supply an integer from 0 to 1000000/u],
		['BrowserExtract', { tab, selector: 'a', batch: { catalogId, extra: 'secret' } }, /Check batch/u],
		['BrowserExtract', { tab, selector: 'a', batch: { catalogId: '   ' } }, /catalogId must be nonempty text/u],
		['BrowserExtract', { tab, selector: 'a', batch: { catalogId, prefix: '   ' } }, /prefix must be nonempty text/u],
		['BrowserExtract', { tab, selector: 'a', batch: { catalogId, start: 3 } }, /Supply an integer from 1 to 2/u],
		['BrowserExtract', { tab, selector: 'a', batch: { catalogId, start: 2, count: 2 } }, /Batch outside catalog range/u],
		['BrowserMerge', { saveTo: 'out.txt', files: ['a.json'], afterBatch: 'yes' }, /afterBatch must be a boolean/u],
		['BrowserMerge', { saveTo: '   ', files: ['a.json'] }, /saveTo must be nonempty text/u],
		['BrowserMerge', { saveTo: 'out.txt', files: ['   '] }, /Specify 1–500 JSON paths/u],
		['BrowserMerge', { saveTo: 'out.txt', files: ['a.json'], expectedCount: 501 }, /Supply an integer from 1 to 500/u],
		['BrowserMerge', { saveTo: 'out.txt', files: ['a.json'], header: '   ' }, /header must be nonempty text/u],
		['BrowserMerge', { saveTo: 'out.txt', prefix: '   ', expectedCount: 1 }, /prefix must be nonempty text/u],
		['BrowserMerge', { saveTo: 'out.txt', catalogId: '   ', expectedCount: 1 }, /catalogId must be nonempty text/u],
		['BrowserMerge', { saveTo: 'out.txt', files: ['a.json'], minChars: 2000, maxChars: 100 }, /Supply an integer from 2000 to \d+/u],
	];
	for (const [name, args, pattern] of rejected) {
		const res = await execute(name, args);
		assert.equal(res.isError, true, name + ': ' + JSON.stringify(args));
		assert.match(res.content, pattern, name + ': ' + res.content);
		assert.doesNotMatch(res.content, /secret/u);
	}

	const cleared = await execute('BrowserAct', { tab, steps: [{ action: 'fill', ref: search, value: '' }] });
	assert.equal(cleared.isError, false, cleared.content);
	assert.equal((JSON.parse(cleared.content) as ToolPayload).completed, 1, cleared.content);
	assert.equal((page.document.querySelector('input[type="text"]') as unknown as { value: string }).value, '');

	const legacyBatch = await execute('BrowserExtract', {
		tab, selector: '.content-text', stableMs: 0,
		batch: { catalogId, prefix: undefined, start: undefined, count: undefined },
	});
	assert.equal(legacyBatch.isError, false, legacyBatch.content);
	assert.match(legacyBatch.content, /"staged":true.*"count":2/u);

	const legacyPages = await execute('BrowserExtract', {
		tab, selector: '.content-text', stableMs: 0,
		pages: [{ url: origin + '/item/1', sequence: 1, saveTo: 'legacy.json', title: undefined }],
	});
	assert.equal(legacyPages.isError, false, legacyPages.content);
	assert.equal(payload(await readFile(join(cwd, 'legacy.json'), 'utf8')).count, 2);
});

void test('BrowserExtract 与 BrowserMerge 通过 prepareFileMutation 写入并登记变更与指纹，条件变化时阻断', async t => {
	const { tab, ctx, cwd, execute } = await extractionFixture(t);
	const recorded: { path: string; operation: string; tool?: string }[] = [];
	const tracked: ToolContext = {
		...ctx,
		recordFileChange: async change => { recorded.push({ path: change.path, operation: change.operation, tool: change.tool }); },
	};
	const saved = await execute('BrowserExtract', {
		tab, selector: '.content-text', stableMs: 0,
		pages: [{ url: origin + '/doc/1', sequence: 1, saveTo: 'doc-1.json', title: '文档一' }],
	}, tracked);
	assert.equal(saved.isError, false, saved.content);
	const merged = await execute('BrowserMerge', { files: ['doc-1.json'], expectedCount: 1, saveTo: 'doc.txt' }, tracked);
	assert.equal(merged.isError, false, merged.content);
	assert.deepEqual(recorded, [
		{ path: 'doc-1.json', operation: 'created', tool: 'BrowserExtract' },
		{ path: 'doc.txt', operation: 'created', tool: 'BrowserMerge' },
	]);
	assert.ok(tracked.readFiles.has(join(cwd, 'doc-1.json')));
	assert.ok(tracked.readFiles.has(join(cwd, 'doc.txt')));

	const blocked = await execute('BrowserMerge', { files: ['doc-1.json'], expectedCount: 1, saveTo: 'blocked.txt' }, {
		...tracked, createOnlyPath: 'other.md',
	});
	assert.equal(blocked.isError, true);
	await assert.rejects(readFile(join(cwd, 'blocked.txt')), { code: 'ENOENT' });
});

void test('外发否决允许原页观察，阻止重新导航', async t => {
	const { execute, ctx, loads } = fixture(t);
	ctx.permissions.canSendOutbound = () => false;
	const tab = 'tab-1';
	await execute('BrowserRead', {});
	const observed = await execute('BrowserRead', { tab });
	assert.equal(observed.isError, false, observed.content);
	const result = await execute('BrowserAct', { tab, url: origin + '/next' });
	assert.match(result.content, /Outbound requests/u);
	assert.deepEqual(loads, []);
});

void test('页面核验后撤权不得关闭标签，批次拒绝、取消和响应丢失均保留已确认进度', async t => {
	for (const mode of ['close', 'deny', 'second', 'lost', 'abort']) {
		const { ctx, guest, page, execute } = fixture(t);
		let enabled = true, allowed = true, clicks = 0, calls = 0;
		const controller = new AbortController();
		ctx.signal = controller.signal;
		ctx.permissions = { ...ctx.permissions, executionMode: 'ask', canCallTool: () => enabled, canSendOutbound: () => allowed };
		const tab = 'tab-1';
		await execute('BrowserRead', {});
		const observation = JSON.parse((await execute('BrowserRead', { tab })).content) as ToolPayload;
		const ref = observation.snapshot!.controls.find(item => item.label === 'Apply filters')!.ref;
		page.document.querySelector('button')!.addEventListener('click', () => {
			clicks++;
			if (mode === 'second') allowed = false;
		});
		const invoke = guest.executeJavaScriptInIsolatedWorld;
		guest.executeJavaScriptInIsolatedWorld = async (...args) => {
			calls++;
			if (mode === 'abort' && calls === 3) { controller.abort(); throw new Error('cancel'); }
			const value = await invoke(...args);
			if (mode === 'close') enabled = false;
			if (mode === 'lost' && clicks) throw new Error('lost');
			return value;
		};
		if (mode === 'deny') allowed = false;
		const ends: Extract<ConversationAudit, { kind: 'tool' }>[] = [];
		ctx.recordAudit = async event => { if (event.kind === 'tool' && event.phase === 'end') ends.push(event); };
		const step = { action: 'click', ref };
		const steps = mode === 'second' ? [step, step] : mode === 'abort' ? [step, { action: 'wait', text: 'later' }] : [step];
		const result = await execute('BrowserAct', mode === 'close' ? { tab, navigation: 'close' } : { tab, steps });
		assert.ok(result.isError, result.content);
		assert.equal(ctx.app.workspace.getLeavesOfType('webviewer').length, 1);
		assert.equal(clicks, mode === 'deny' || mode === 'close' ? 0 : 1);
		assert.equal(ends.length, 1);
		const [end] = ends;
		assert.equal(end?.ok, false);
		if (mode === 'close') continue;
		assert.equal(calls, mode === 'abort' ? 3 : clicks + 1);
		assert.deepEqual(result.execution?.progress, { kind: 'browser', total: steps.length, completed: steps.length - 1,
			stop: mode === 'lost' ? 'uncertain' : mode === 'abort' ? 'stopped' : 'denied' });
		assert.deepEqual(end.progress, result.execution.progress);
		assert.equal(end.code, mode === 'lost' ? 'browser-outcome-unknown' : mode === 'deny' ? 'tool-not-authorized' : 'browser-partial');
	}
});

void test('等待文字每次轮询都核对权限和原页面，已开始的赋值失败按结果未知交付', async t => {
	for (const mode of ['revoke', 'navigate', 'fill']) {
		const { ctx, guest, page, execute } = fixture(t);
		page.document.querySelector('main')!.append(page.document.createRange().createContextualFragment(
			'<input type="number" value="37" aria-label="Amount">'));
		const field = page.document.querySelector('input[type="number"]')!;
		let enabled = true, calls = 0;
		ctx.permissions = { ...ctx.permissions, canCallTool: () => enabled };
		const tab = 'tab-1';
		await execute('BrowserRead', {});
		const snapshot = (JSON.parse((await execute('BrowserRead', { tab })).content) as ToolPayload).snapshot!;
		const ref = snapshot.controls.find(row => row.label === 'Amount')!.ref;
		const invoke = guest.executeJavaScriptInIsolatedWorld;
		guest.executeJavaScriptInIsolatedWorld = async (...args) => {
			const response = await invoke(...args);
			if (++calls === 2) {
				if (mode === 'revoke') enabled = false;
				if (mode === 'navigate') page.happyDOM.setURL(origin + '/next');
				page.document.querySelector('p')!.textContent = 'Ready';
			}
			return response;
		};
		const ends: Extract<ConversationAudit, { kind: 'tool' }>[] = [];
		ctx.recordAudit = async e => { if (e.kind === 'tool' && e.phase === 'end') ends.push(e); };
		const step = mode === 'fill' ? { action: 'fill', ref, value: 'bad' } : { action: 'wait', text: 'Ready' };
		const result = await execute('BrowserAct', { tab, steps: [step] });
		assert.equal(calls, 2);
		assert.ok(result.isError);
		assert.deepEqual(result.execution?.progress, { kind: 'browser', total: 1, completed: 0,
			stop: mode === 'fill' ? 'uncertain' : mode === 'revoke' ? 'denied' : 'stopped' });
		assert.equal(ends[0]?.ok, false);
		assert.deepEqual(ends[0]?.progress, result.execution.progress);
		if (mode === 'fill') {
			assert.ok('value' in field && field.value === '');
			assert.match(result.content, /Check before retrying/u);
			assert.equal(ends[0]?.code, 'browser-outcome-unknown');
		}
	}
});

void test('关闭等候期间或控件聚焦后撤权，后续脚本和按键均不派发', async t => {
	for (const mode of ['close', 'focus', 'normal']) {
		const { ctx, guest, execute } = fixture(t);
		let allowed = true, calls = 0, keys = 0;
		ctx.permissions = { ...ctx.permissions, canCallTool: () => allowed };
		const tab = 'tab-1';
		await execute('BrowserRead', {});
		const observation = JSON.parse((await execute('BrowserRead', { tab })).content) as ToolPayload;
		const ref = observation.snapshot!.controls.find(item => item.label === 'Apply filters')!.ref;
		if (mode === 'close') guest.isLoadingMainFrame = () => { const waiting = allowed; allowed = false; return waiting; };
		guest.sendInputEvent = () => { keys++; };
		const invoke = guest.executeJavaScriptInIsolatedWorld;
		guest.executeJavaScriptInIsolatedWorld = async (...args) => {
			const response = await invoke(...args);
			if (++calls === 2 && mode === 'focus') allowed = false;
			return response;
		};
		const result = await execute('BrowserAct', mode === 'close' ? { tab, navigation: 'close' }
			: { tab, steps: [{ action: 'key', ref, value: 'Tab' }] });
		assert.equal(ctx.app.workspace.getLeavesOfType('webviewer').length, 1);
		assert.equal(keys, mode === 'normal' ? 2 : 0);
		if (mode === 'focus') assert.match(result.content, /Focus may have changed. No key was sent/u);
		assert.equal(result.isError, mode !== 'normal', result.content);
		if (mode !== 'normal') {
			assert.equal(allowed, false);
			assert.equal(calls, mode === 'close' ? 0 : 2);
		}
	}
});

void test('窗口隐藏或标签被遮挡时截图直接报错不拉起窗口，按键步骤临时借用焦点并还原', async t => {
	const { ctx, guest, execute } = fixture(t);
	const cwd = await realpath(await mkdtemp(join(tmpdir(), 'scribe-browser-focus-')));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	const hostWin = new Window();
	t.after(() => hostWin.happyDOM.close());
	const hostDoc = hostWin.document;
	hostDoc.body.append(hostDoc.createRange().createContextualFragment(
		'<div class="chat"><textarea></textarea></div><div class="viewer"><button></button></div>'));
	const chatEl = hostDoc.querySelector('.chat') as unknown as HTMLElement;
	const chatInput = hostDoc.querySelector('.chat textarea') as unknown as HTMLElement;
	const viewerEl = hostDoc.querySelector('.viewer') as unknown as HTMLElement;
	const webviewEl = hostDoc.querySelector('.viewer button') as unknown as HTMLElement;
	chatInput.focus();

	let hidden = true;
	let shown = true;
	let windowShown = 0;
	let captures = 0;
	let keys = 0;
	Object.defineProperty(hostDoc, 'visibilityState', { configurable: true, get: () => hidden ? 'hidden' : 'visible' });
	const leaf = ctx.app.workspace.getLeavesOfType('webviewer')[0]! as unknown as {
		view: { containerEl: HTMLElement & { isShown?(): boolean } };
	};
	const chatLeaf = { view: { containerEl: chatEl } } as unknown as WorkspaceLeaf;
	Object.assign(viewerEl, {
		isShown: () => shown,
		querySelector: () => ({
			focus: () => { webviewEl.focus(); },
			isConnected: true,
			getWebContentsId: () => 1,
			ownerDocument: {
				visibilityState: hidden ? 'hidden' : 'visible',
				defaultView: { electron: { remote: { getCurrentWindow: () => ({ show: () => { windowShown++; }, focus: () => { windowShown++; } }), webContents: { fromId: () => guest } } } },
			},
		}),
	});
	leaf.view.containerEl = viewerEl;
	let activeLeaf: WorkspaceLeaf = chatLeaf;
	Object.assign(ctx.app.workspace, {
		getMostRecentLeaf: () => activeLeaf,
		iterateAllLeaves(cb: (item: WorkspaceLeaf) => void) { cb(chatLeaf); cb(leaf as unknown as WorkspaceLeaf); },
		setActiveLeaf(next: WorkspaceLeaf) { activeLeaf = next; },
		revealLeaf: async (next: WorkspaceLeaf) => { await Promise.resolve(); activeLeaf = next; },
	});
	Object.assign(guest, {
		capturePage: async () => { await Promise.resolve(); captures++; return { toPNG: () => Buffer.from([1]) }; },
		sendInputEvent: () => { keys++; },
	});

	await execute('BrowserRead', {});
	const tab = 'tab-1';
	// 窗口隐藏时截图报错，不拉起窗口也不调用 capturePage。
	const hiddenShot = await execute('BrowserRead', { tab, screenshot: true }, { ...ctx, cwd });
	assert.equal(hiddenShot.isError, true);
	assert.match(hiddenShot.content, /hidden or minimized/u);
	assert.equal(windowShown, 0);
	assert.equal(captures, 0);

	// 窗口可见但标签在非浏览器分栏中被遮挡时，截图报错不强切标签。
	hidden = false;
	shown = false;
	const obscuredShot = await execute('BrowserRead', { tab, screenshot: true }, { ...ctx, cwd });
	assert.equal(obscuredShot.isError, true);
	assert.match(obscuredShot.content, /hidden behind another tab/u);
	assert.equal(captures, 0);
	assert.equal(activeLeaf, chatLeaf);
	assert.equal(hostDoc.activeElement, chatInput);

	// 窗口隐藏时按键直接报错；可见时临时切去按键，结束后立即把活动标签和输入焦点还给聊天框。
	shown = true;
	const read = JSON.parse((await execute('BrowserRead', { tab })).content) as ToolPayload;
	const ref = read.snapshot!.controls.find(item => item.label === 'Apply filters')!.ref;
	hidden = true;
	const hiddenKey = await execute('BrowserAct', { tab, steps: [{ action: 'key', ref, value: 'Enter' }] });
	assert.equal(hiddenKey.isError, true);
	assert.match(hiddenKey.content, /hidden or minimized/u);
	assert.equal(keys, 0);

	hidden = false;
	const okKey = await execute('BrowserAct', { tab, steps: [{ action: 'key', ref, value: 'Enter' }] });
	assert.equal(okKey.isError, false, okKey.content);
	assert.equal(keys, 2);
	assert.equal(activeLeaf, chatLeaf);
	assert.equal(hostDoc.activeElement, chatInput);
	assert.equal(windowShown, 0);
});

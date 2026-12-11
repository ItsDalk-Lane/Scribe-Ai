import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test, { type TestContext } from 'node:test';
import { runInNewContext } from 'node:vm';
import { Window } from 'happy-dom';
import type { App } from 'obsidian';
import { createToolRegistry } from '..';
import { createNodeFetch } from '../../communication/nodeFetch';
import { createReadDelivery } from '../../runtime/readDelivery';
import { createTask } from '../../orchestration/taskManager';
import type { ToolApproval, ToolContext } from '../../types';
import { createToolExecutor } from '../executor';
import { browserTools } from '../external/browserTools';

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
	const guest = {
		getURL: () => page.location.href,
		isLoadingMainFrame: () => false,
		executeJavaScriptInIsolatedWorld: (world: number, [script]: { code: string }[]) => {
			assert.notEqual(world, 0);
			return Promise.resolve(script && runInNewContext(script.code, {
				window: page, document: page.document, location: page.location, crypto: page.crypto, NodeFilter: page.NodeFilter,
				Event: page.Event, getComputedStyle: page.getComputedStyle.bind(page),
			}) as unknown);
		},
	};
	const webview = { isConnected: true, getWebContentsId: () => 1, ownerDocument: {
		defaultView: { electron: { remote: { webContents: { fromId: () => guest } } } },
	} };
	const leaf = { view: { containerEl: { querySelector: () => webview } } };
	const app = { internalPlugins: { getEnabledPluginById: () => enabled },
		workspace: { getLeavesOfType: () => [leaf], revealLeaf: async () => {} },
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
	return { page, approvals, execute, ctx, enable: () => { enabled = true; } };
}

type ToolPayload = {
	tabs?: { tab: string; origin: string }[];
	snapshot?: { source: string; text: string[]; controls: { ref: string; label?: string }[] };
	completed?: number;
	addedText?: string[];
	removedText?: string[];
	stopped?: string;
};

void test('observation reuses an open tab only after approval and a filter batch returns the change', async t => {
	const { page, approvals, execute, ctx } = fixture(t);
	page.document.querySelector('button')!.addEventListener('click', () => {
		page.document.querySelector('p')!.textContent = page.document.querySelector('select')!.value + ' only';
	});
	const listed = JSON.parse((await execute('BrowserRead', {})).content) as ToolPayload;
	assert.deepEqual(listed.tabs, [{ tab: 'tab-1', origin, title: '', url: origin + '/items' }]);
	const tab = listed.tabs[0]!.tab;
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
	assert(!result.isError, result.content);
	const change = JSON.parse(result.content) as ToolPayload;
	assert.equal(change.completed, 1);
	assert.match(change.stopped ?? '', /第 2 步/u);
	assert.equal(clicks, 1);
});


void test('关闭核心插件时两个入口都提示启用位置，重新启用后同一工具层可继续操作', async t => {
	const { execute, enable, approvals } = fixture(t, false);
	for (const [name, args] of [['BrowserRead', {}], ['BrowserAct', { url: origin }]] as const) {
		const result = await execute(name, args);
		assert(result.isError);
		assert.match(result.content, /设置 → 核心插件 → 网页浏览器/u);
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

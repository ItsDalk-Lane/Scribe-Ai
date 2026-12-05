import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import type { TestContext } from 'node:test';
import type { App } from 'obsidian';
import { useState } from 'react';
import { flushSync } from 'react-dom';
import { renderToStaticMarkup } from 'react-dom/server';
import { testWindow } from '../../ui/tests/domWindow';
import { renderInDom } from '../../ui/tests/renderInDom';
import { VIEW_PARTITION, VIEW_PREFERENCES, VIEW_START_HEIGHT } from '../interactiveViewDocument';
import { ViewHostError, type InteractiveViewHost, type PreparedInteractiveView } from '../interactiveViewHost';

type FakeView = HTMLElement & { executeJavaScript?(code: string): Promise<unknown> };
const views: FakeView[] = [];
let supported = true;
const createElement = testWindow.document.createElement.bind(testWindow.document);
const element = <T extends HTMLElement = HTMLElement>(tag: string) => createElement(tag) as unknown as T;

Object.assign(testWindow.HTMLElement.prototype, {
	createSpan(this: HTMLElement, options?: { attr?: Record<string, string> }) {
		const span = element('span');
		for (const [name, value] of Object.entries(options?.attr ?? {})) span.setAttribute(name, value);
		this.appendChild(span);
		return span;
	},
});

const createElementNS = testWindow.document.createElementNS.bind(testWindow.document);
testWindow.document.createElementNS = (...args: Parameters<typeof createElementNS>) => {
	const created = createElementNS(...args);
	if (args[0] === 'http://www.w3.org/1999/xhtml' && args[1] === 'webview') {
		const view = created as unknown as FakeView;
		if (supported) view.executeJavaScript = async () => undefined;
		views.push(view);
	}
	return created;
};

const emit = (target: EventTarget, type: string, init: object = {}) => {
	const event = Object.assign(new testWindow.Event(type, { cancelable: true }), init);
	flushSync(() => { target.dispatchEvent(event as unknown as Event); });
	return event;
};

async function flushUpdates() {
	for (let i = 0; i < 6; i++) await Promise.resolve();
	await new Promise<void>((resolve) => setImmediate(resolve));
	for (let i = 0; i < 6; i++) await Promise.resolve();
}

function stubObsidian(t: TestContext) {
	const hooks = registerHooks({
		resolve: (id, context, next) => id === 'obsidian'
			? { shortCircuit: true, format: 'commonjs', url: 'test:obsidian-interactive-view-card' } : next(id, context),
		load: (url, context, next) => url === 'test:obsidian-interactive-view-card'
			? { shortCircuit: true, format: 'commonjs', source: "exports.getLanguage = () => 'en'; exports.Component = class {}; exports.Keymap = {}; exports.MarkdownRenderer = {}; exports.Notice = class {}; exports.Modal = class { constructor() { this.titleEl = { setText() {} }; this.modalEl = { addClass() {} }; this.contentEl = {}; } open() {} close() {} }; exports.parseLinktext = () => ({}); exports.setIcon = () => {}; exports.setTooltip = () => {};" }
			: next(url, context),
	});
	t.after(() => hooks.deregister());
}

void test('AnswerContent gates ::visualize rendering by context and turn completion', async (t) => {
	stubObsidian(t);
	const { default: AnswerContent } = await import('../components/AnswerContent');
	const { InteractiveViewContext } = await import('../components/InteractiveViewCard');
	const app = { workspace: { getActiveFile: () => null } } as unknown as App;
	const reply = '图表如下：\n\n::visualize{"path":".scribe-ai/conversations/c1/views/chart.html","title":"月度统计"}';
	const host: InteractiveViewHost = {
		prepare: async () => ({ url: 'http://127.0.0.1:1/__scribe__/v/a', origin: 'http://127.0.0.1:1', relativePath: '', release() {} }),
		dispose() {},
	};

	// 没有开启 views 或缺少上下文时不渲染交互卡片。
	assert.doesNotMatch(renderToStaticMarkup(<AnswerContent app={app} content={reply} />), /scribe-view/u);
	assert.doesNotMatch(renderToStaticMarkup(<AnswerContent app={app} content={reply} views="ready" />), /scribe-view/u);

	const pendingMarkup = renderToStaticMarkup(
		<InteractiveViewContext.Provider value={{ host, conversationId: 'c1' }}>
			<AnswerContent app={app} content={reply} views="pending" />
		</InteractiveViewContext.Provider>,
	);
	assert.match(pendingMarkup, /scribe-view-pending/u);

	const readyMarkup = renderToStaticMarkup(
		<InteractiveViewContext.Provider value={{ host, conversationId: 'c1' }}>
			<AnswerContent app={app} content={reply} views="ready" />
		</InteractiveViewContext.Provider>,
	);
	assert.match(readyMarkup, /class="scribe-view" role="group" aria-label="月度统计"/u);
});

void test('InteractiveViewCard mounts hardened webview from loopback host, follows height and blocks navigation', async (t) => {
	stubObsidian(t);
	supported = true;
	const { default: InteractiveViewCard, InteractiveViewContext } = await import('../components/InteractiveViewCard');
	let released = 0;
	let seq = 0;
	const urls: string[] = [];
	const host: InteractiveViewHost = {
		async prepare() {
			const url = `http://127.0.0.1:41234/__scribe__/v/${String(++seq).padStart(48, 'a')}`;
			urls.push(url);
			const ready: PreparedInteractiveView = {
				url,
				origin: 'http://127.0.0.1:41234',
				relativePath: '.scribe-ai/conversations/c1/views/demo.html',
				release() { released++; },
			};
			return ready;
		},
		dispose() {},
	};
	const themeChanges: (() => void)[] = [];
	const app = {
		workspace: {
			on: (_type: string, cb: () => void) => { themeChanges.push(cb); return {}; },
			offref() {},
		},
	} as unknown as App;

	let rerenderParent = () => {};
	function Harness() {
		const [, setTick] = useState(0);
		rerenderParent = () => setTick((value) => value + 1);
		return (
			<InteractiveViewContext.Provider value={{ host, conversationId: 'c1' }}>
				<InteractiveViewCard app={app} reference={{ path: '.scribe-ai/conversations/c1/views/demo.html', title: '演示' }} />
			</InteractiveViewContext.Provider>
		);
	}
	const mounted = renderInDom(t, <Harness />);
	await flushUpdates();

	const view = mounted.container.querySelector<HTMLElement>('webview')!;
	assert.ok(view);
	assert.equal(view.getAttribute('partition'), VIEW_PARTITION);
	assert.equal(view.getAttribute('webpreferences'), VIEW_PREFERENCES);
	assert.equal(view.getAttribute('src'), urls[0]);
	assert.equal(view.style.height, `${VIEW_START_HEIGHT}px`);
	// 渲染出右下角复制图像与放大查看按钮。
	assert.ok(mounted.container.querySelector('[aria-label="Copy view image"]'));
	assert.ok(mounted.container.querySelector('[aria-label="Expand view"]'));

	// 外层状态重绘传入同值的新上下文对象时，不得销毁重建 webview（避免点击历史按钮等操作引发闪烁）。
	const createdBeforeRerender = seq;
	flushSync(() => { rerenderParent(); });
	await flushUpdates();
	assert.equal(seq, createdBeforeRerender);
	assert.equal(mounted.container.querySelector<HTMLElement>('webview'), view);

	for (const type of ['will-navigate', 'new-window']) {
		assert.equal(emit(view, type, { url: 'https://example.com/' }).defaultPrevented, true, type);
	}
	emit(view, 'did-navigate', { url: urls[0] });
	assert.ok(mounted.container.contains(view));

	emit(view, 'console-message', { message: '__scribe_view__ {"type":"height","height":418.2}' });
	assert.equal(view.style.height, '419px');

	// 试图跳转到其他地址时立即停掉卡片。
	emit(view, 'did-navigate', { url: 'about:blank' });
	assert.equal(mounted.container.contains(view), false);
	assert.match(mounted.container.textContent ?? '', /tried to leave its sandbox/u);

	mounted.unmount();
	assert.equal(released, 1);
});

void test('InteractiveViewCard explains missing skill and unsupported host clearly', async (t) => {
	stubObsidian(t);
	const { default: InteractiveViewCard, InteractiveViewContext } = await import('../components/InteractiveViewCard');
	const app = { workspace: { on: () => ({}), offref() {} } } as unknown as App;

	const missingHost: InteractiveViewHost = {
		async prepare() { throw new ViewHostError('missing-skill', '未安装 visualize 技能'); },
		dispose() {},
	};
	const missing = renderInDom(t, (
		<InteractiveViewContext.Provider value={{ host: missingHost, conversationId: 'c1' }}>
			<InteractiveViewCard app={app} reference={{ path: '.scribe-ai/conversations/c1/views/demo.html' }} />
		</InteractiveViewContext.Provider>
	));
	await flushUpdates();
	assert.match(missing.container.textContent ?? '', /Install the visualize skill/u);

	supported = false;
	const okHost: InteractiveViewHost = {
		async prepare() {
			return { url: 'http://127.0.0.1:41234/__scribe__/v/' + 'b'.repeat(48), origin: 'http://127.0.0.1:41234', relativePath: '', release() {} };
		},
		dispose() {},
	};
	const unsupported = renderInDom(t, (
		<InteractiveViewContext.Provider value={{ host: okHost, conversationId: 'c1' }}>
			<InteractiveViewCard app={app} reference={{ path: '.scribe-ai/conversations/c1/views/demo.html' }} />
		</InteractiveViewContext.Provider>
	));
	await flushUpdates();
	assert.match(unsupported.container.textContent ?? '', /not supported here/u);
	supported = true;
});

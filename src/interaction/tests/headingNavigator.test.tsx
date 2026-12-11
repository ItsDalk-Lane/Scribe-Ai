import { dispatchInDom, fireEvent, renderInDom } from '../../ui/tests/renderInDom';
import { testWindow } from '../../ui/tests/domWindow';
import { Button } from '../../ui/Button';
import { waitFor, within } from '@testing-library/react/pure';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test, { type TestContext } from 'node:test';
import { useState } from 'react';
import type { App } from 'obsidian';
import type { Message, RunState, SkillRegistry, TaskRequest } from '../../types';
import type { ChatExecution, DisplayedRun } from '../context';
import type { TimelineItem } from '../chatTimeline';

function mockHost(t: TestContext) {
	const mock = registerHooks({
		resolve: (id, context, next) => id === 'obsidian'
			? { url: 'test:heading-navigator-host', format: 'commonjs', shortCircuit: true } : next(id, context),
		load: (url, context, next) => url === 'test:heading-navigator-host' ? {
			format: 'commonjs', shortCircuit: true, source: `
				Object.assign(global, {
					Element: window.Element, HTMLElement: window.HTMLElement, HTMLImageElement: window.HTMLImageElement,
					Node: window.Node, NodeFilter: window.NodeFilter,
					MutationObserver: window.MutationObserver,
					getComputedStyle: window.getComputedStyle.bind(window),
					requestAnimationFrame: window.requestAnimationFrame.bind(window),
					cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
				});
				window.Node.prototype.instanceOf = function(type) { return this instanceof type; };
				window.HTMLElement.prototype.addClass = function(cls) { this.classList.add(cls); };
				const append = function(tag, { cls = '', text } = {}) {
					const node = this.appendChild(this.ownerDocument.createElement(tag));
					node.className = cls;
					if (text) node.textContent = text;
					return node;
				};
				window.HTMLElement.prototype.createDiv = function(options) { return append.call(this, 'div', options); };
				window.HTMLElement.prototype.createEl = function(tag, options) { return append.call(this, tag, options); };
				window.HTMLElement.prototype.onWindowMigrated = () => () => {};
				exports.getLanguage = () => 'en';
				exports.setIcon = () => {};
				exports.setTooltip = (element, label) => element.setAttribute('data-host-tooltip', label);
				exports.Notice = class {};
				exports.Component = class { load() {} unload() {} registerDomEvent() {} register() {} };
				// 标题成为真正的标题元素；围栏内的行不生成标题。
				exports.MarkdownRenderer = { async render(_app, markdown, element) {
					let fenced = false;
					for (const line of markdown.split('\\n')) {
						if (/^\\s*(\`\`\`|~~~)/u.test(line)) fenced = !fenced;
						else if (fenced || !line.trim()) continue;
						else {
							const heading = /^(#{1,6})\\s+(.*)$/u.exec(line);
							if (heading) element.createEl('h' + heading[1].length, { text: heading[2] });
							else element.createEl('p', { text: line });
						}
					}
				} };`,
		} : next(url, context),
	});
	t.after(() => mock.deregister());
}

function run(id: string, instruction: string, answer: string, draft?: string): DisplayedRun {
	const messages: Message[] = [
		{ role: 'user', content: instruction },
		{ role: 'assistant', id: `${id}:a`, content: answer },
	];
	const state: RunState = { taskId: id, turn: 1, status: 'done', pendingCalls: [], messages };
	const items: TimelineItem[] = [
		...(draft ? [{ kind: 'text' as const, id: `${id}:draft`, messageId: `${id}:a`, content: draft }] : []),
		{ kind: 'text', id: `${id}:final`, messageId: `${id}:a`, content: answer, final: true },
	];
	const displayed: ChatExecution = { state, turn: 1, items };
	return { state, request: { instruction } as TaskRequest, displayed } as unknown as DisplayedRun;
}

const firstAnswer = '## Alpha\n\nText.\n\n### Alpha detail\n\n```md\n# Not a heading\n```\n\n## Beta';
const replySelector = '.scribe-assistant-turn > .scribe-answer-markdown';
const doc = testWindow.document as unknown as Document;

let cached: Promise<{
	ExecutionView: typeof import('../components/ExecutionView').default;
	PortalProvider: typeof import('../../ui/host/PortalProvider').PortalProvider;
}> | undefined;
// The host mock must be registered before the components first load.
const components = () => cached ??= (async () => ({
	ExecutionView: (await import('../components/ExecutionView')).default,
	PortalProvider: (await import('../../ui/host/PortalProvider')).PortalProvider,
}))();

function Scene({ noteDialog, appended, editing, onAppend, onEdit, ExecutionView, PortalProvider }: {
	noteDialog: boolean; appended: boolean; editing?: string; onAppend: () => void; onEdit: () => void;
	ExecutionView: typeof import('../components/ExecutionView').default;
	PortalProvider: typeof import('../../ui/host/PortalProvider').PortalProvider;
}) {
	const [root, setRoot] = useState<HTMLDivElement | null>(null);
	const app = {
		workspace: { getActiveFile: () => null },
		vault: { adapter: { getBasePath: () => '/vault' }, getFileByPath: () => null },
	} as unknown as App;
	return <div className={noteDialog ? 'scribe-note-dialog' : undefined} ref={setRoot}><PortalProvider root={root}>
		<div className="scribe-app">
			<ExecutionView app={app} skills={{} as SkillRegistry} execution={{ state: null, turn: 0, items: [] }} loading={false}
				conversationId="headings" editingId={editing} history={[
					run('a', '## User heading', firstAnswer + (appended ? '\n\n## Gamma' : ''), '## Draft heading'),
					run('b', 'Second request', '## Only one\n\nText.'),
				]} />
			<Button className="scribe-goal-status">Goal fixture</Button>
		</div>
		<Button onClick={onAppend}>Append section</Button>
		<Button onClick={onEdit}>Edit first turn</Button>
	</PortalProvider></div>;
}

// happy-dom has no layout: the test supplies the positions a browser would report.
function place(element: Element, top: number) {
	Object.defineProperty(element, 'offsetTop', { get: () => top, configurable: true });
}

async function open(t: TestContext, wide: boolean, noteDialog = false) {
	mockHost(t);
	const { ExecutionView, PortalProvider } = await components();
	// 宽面板显示短线轨道；不足 600 像素时收成按钮。测试窗口原本对任何元素都返回全零矩形。
	const prototype = testWindow.Element.prototype;
	const empty = () => new testWindow.DOMRect();
	if (wide) prototype.getBoundingClientRect = function () {
		return this.classList.contains('scribe-app') ? new testWindow.DOMRect(0, 0, 800, 600) : empty();
	};
	t.after(() => { prototype.getBoundingClientRect = empty; });
	let appended = false, editing: string | undefined, rerender = () => {};
	const controls = { append: () => { appended = true; rerender(); }, edit: () => { editing = 'a'; rerender(); } };
	function Host() {
		const [, redraw] = useState(0);
		rerender = () => redraw((count) => count + 1);
		return <Scene noteDialog={noteDialog} appended={appended} editing={editing} onAppend={controls.append} onEdit={controls.edit}
			ExecutionView={ExecutionView} PortalProvider={PortalProvider} />;
	}
	const view = renderInDom(t, <Host />);
	const scroller = view.container.querySelector<HTMLElement>('.scribe-chat-scroll')!;
	const column = view.container.querySelector<HTMLElement>('.scribe-chat-column')!;
	const [rowA, rowB] = Array.from(column.querySelectorAll<HTMLElement>(':scope > .scribe-chat-run'));
	const reply = Array.from(rowA!.querySelectorAll<HTMLElement>(`${replySelector} :is(h1,h2,h3,h4,h5,h6)`));
	let position = 0;
	Object.defineProperty(scroller, 'scrollTop', { get: () => position, set: (value: number) => { position = value; }, configurable: true });
	Object.defineProperty(scroller, 'clientHeight', { get: () => 300, configurable: true });
	Object.defineProperty(scroller, 'scrollHeight', { get: () => 2000, configurable: true });
	place(rowA!, 0);
	place(rowB!, 1000);
	[50, 150, 500].forEach((top, index) => place(reply[index]!, top));
	return {
		view, scroller, reply, controls,
		// 滚动是连续事件：界面库把更新合并到后续一拍提交，断言前要等界面稳定。
		scroll: (top: number) => { position = top; dispatchInDom(() => fireEvent.scroll(scroller)); },
		rail: () => view.container.querySelector<HTMLElement>('nav[aria-label="Jump to heading"]'),
		ticks: (scope: ParentNode = view.container) => Array.from(scope.querySelectorAll<HTMLElement>('[aria-label="Jump to heading"] .scribe-turn-marker')),
		currentTurn: () => Array.from(view.container.querySelectorAll<HTMLElement>('[aria-label="Jump within conversation"] .scribe-turn-marker'))
			.findIndex((tick) => tick.getAttribute('aria-current') === 'location'),
	};
}

const labels = (ticks: HTMLElement[]) => ticks.map((tick) => tick.getAttribute('aria-label') ?? tick.textContent);
const active = (ticks: HTMLElement[]) => labels(ticks.filter((tick) => tick.getAttribute('aria-current') === 'location'));

void test('the right rail lists the current turn’s reply headings, follows the reading position and jumps', async t => {
	const scene = await open(t, true);
	// 用户提问里的标题同样是标题元素，靠所在位置排除。
	assert.deepEqual(Array.from(scene.view.container.querySelectorAll('.scribe-chat-column h1,h2,h3,h4,h5,h6')).map(({ tagName, textContent }) => [tagName, textContent]), [
		['H2', 'User heading'], ['H2', 'Alpha'], ['H3', 'Alpha detail'], ['H2', 'Beta'], ['H2', 'Only one'],
	]);
	assert(!scene.rail(), 'no turn is current before the transcript settles');
	scene.scroll(0);
	await waitFor(() => assert(scene.rail()));
	assert.equal(scene.rail()!.dataset.edge, 'end');
	assert.equal(scene.rail()!.hasAttribute('data-compact'), false);
	// 只列助手最终答复里的标题：提问、过程区草稿和代码块里的都不算。
	assert.deepEqual(labels(scene.ticks()), ['Alpha', 'Alpha detail', 'Beta']);
	assert.deepEqual(active(scene.ticks()), []);
	scene.scroll(140);
	await waitFor(() => assert.deepEqual(active(scene.ticks()), ['Alpha detail']));
	// 右侧只跟随左侧标出的当前轮次；该轮不足两个标题时不显示。
	scene.scroll(1100);
	await waitFor(() => assert(!scene.rail()));
	assert.equal(scene.currentTurn(), 1);

	scene.scroll(0);
	await waitFor(() => assert(scene.rail()));
	assert.equal(scene.currentTurn(), 0);
	dispatchInDom(() => { assert(fireEvent.click(scene.ticks()[2]!)); });
	assert.equal(scene.scroller.scrollTop, 500);
	assert(scene.view.getByRole('button', { name: 'Jump to latest' }), 'leaving the bottom stops following new output');
	// 浏览器为程序滚动补发的事件不改变已跳到的轮次。
	scene.scroll(500);
	await waitFor(() => assert.deepEqual(active(scene.ticks()), ['Beta']));
	assert.equal(scene.currentTurn(), 0);

	// 悬停卡片显示标题文字，点卡片跳到同一处。
	scene.scroll(0);
	await waitFor(() => assert.deepEqual(active(scene.ticks()), []));
	dispatchInDom(() => { fireEvent.mouseEnter(scene.ticks()[0]!); });
	const card = await waitFor(() => {
		const card = doc.body.querySelector<HTMLElement>('.scribe-turn-preview-action');
		assert(card);
		return card;
	});
	assert.equal(card.getAttribute('aria-label'), 'Alpha');
	assert.equal(card.textContent, 'Alpha');
	dispatchInDom(() => { assert(fireEvent.click(card)); });
	assert.equal(scene.scroller.scrollTop, 50);

	// 流式输出追加标题后目录随之更新；编辑当前轮次时答复离开对话栏，目录消失。
	dispatchInDom(() => { fireEvent.click(scene.view.getByRole('button', { name: 'Append section' })); });
	await waitFor(() => assert.deepEqual(labels(scene.ticks()), ['Alpha', 'Alpha detail', 'Beta', 'Gamma']));
	dispatchInDom(() => { fireEvent.click(scene.view.getByRole('button', { name: 'Edit first turn' })); });
	await waitFor(() => assert(!scene.rail()));
});

void test('the compact rail becomes a bottom-right button with an indented heading list', async t => {
	const scene = await open(t, false);
	scene.scroll(0);
	const toggle = await scene.view.findByRole('button', { name: 'Jump to heading' });
	assert(toggle.closest('nav')?.matches('[data-compact][data-edge="end"]'));
	assert(scene.view.getByRole('button', { name: 'Jump within conversation' }));
	dispatchInDom(() => { assert(fireEvent.click(toggle)); });
	const list = await within(doc.body).findByRole('list');
	const items = Array.from(list.querySelectorAll<HTMLElement>('.scribe-turn-marker'));
	assert.deepEqual(labels(items), ['Alpha', 'Alpha detail', 'Beta']);
	assert.deepEqual(items.map((item) => item.querySelector<HTMLElement>('.scribe-heading-nav-label')?.style.getPropertyValue('--scribe-heading-depth')), ['0', '1', '0']);
	dispatchInDom(() => { assert(fireEvent.click(items[2]!)); });
	assert.equal(scene.scroller.scrollTop, 500);
	await waitFor(() => assert(!list.isConnected));
	// 宿主内核会让被聚焦的标题变为可聚焦，键盘与读屏用户落在跳到的章节。
	assert(doc.activeElement === scene.reply[2]);
	assert(scene.view.getByRole('button', { name: 'Jump to latest' }), 'the jump left the followed bottom');
});

void test('narrow floating note conversations keep both rails and focus the chosen reply heading', async t => {
	const scene = await open(t, false, true);
	scene.scroll(0);
	await waitFor(() => assert(scene.rail()));
	const rails = Array.from(scene.view.container.querySelectorAll('.scribe-turn-navigator'));
	assert.equal(rails.length, 2);
	assert(rails.every((rail) => !rail.hasAttribute('data-compact')));
	dispatchInDom(() => { fireEvent.click(scene.ticks()[2]!); });
	assert.equal(scene.scroller.scrollTop, 500);
	assert.equal(scene.reply[2]?.getAttribute('tabindex'), '-1');
	assert.ok(doc.activeElement === scene.reply[2]);
});

void test('a disclosure keeps the conversation viewport in place until the reader returns to the latest turn', async t => {
	const scene = await open(t, true);
	scene.scroll(1700);
	Object.defineProperty(scene.scroller, 'scrollHeight', { value: 2400, configurable: true });
	const { disclosureGesture } = await import('../../ui/host/disclosurePosition');
	dispatchInDom(() => fireEvent(scene.scroller, new testWindow.Event(disclosureGesture) as unknown as Event));
	scene.scroll(1700);
	dispatchInDom(() => fireEvent.click(scene.view.getByRole('button', { name: 'Append section' })));
	assert.equal(scene.scroller.scrollTop, 1700);
	const latest = scene.view.getByRole('button', { name: 'Jump to latest' });
	dispatchInDom(() => fireEvent.click(latest));
	assert.equal(scene.scroller.scrollTop, 2400);
});

void test('a composer disclosure preserves the transcript without scrolling their shared ancestor', async t => {
	const scene = await open(t, true);
	const surface = scene.scroller.closest('.scribe-app')!;
	const goal = scene.view.getByRole('button', { name: 'Goal fixture' });
	const { disclosureStart, disclosureGesture } = await import('../../ui/host/disclosurePosition');
	scene.scroll(1700);
	dispatchInDom(() => {
		const start = new testWindow.CustomEvent(disclosureStart, { bubbles: true, cancelable: true, detail: surface }) as unknown as Event;
		assert.equal(fireEvent(goal, start), false);
		scene.scroller.scrollTop = 1500;
		fireEvent(goal, new testWindow.Event(disclosureGesture, { bubbles: true }) as unknown as Event);
	});
	assert.equal(scene.scroller.scrollTop, 1700);
});

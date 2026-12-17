import { dispatchInDom, fireEvent, renderInDom } from '../../ui/tests/renderInDom';
import { testWindow } from '../../ui/tests/domWindow';
import { Button } from '../../ui/Button';
import { waitFor, within } from '@testing-library/react/pure';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test, { type TestContext } from 'node:test';
import { flushSync } from 'react-dom';
import { useRef, useState } from 'react';

function mockHost(t: TestContext) {
	const mock = registerHooks({
		resolve: (id, context, next) => id === 'obsidian'
			? { url: 'test:turn-navigator-host', format: 'commonjs', shortCircuit: true } : next(id, context),
		load: (url, context, next) => url === 'test:turn-navigator-host' ? {
			format: 'commonjs', shortCircuit: true, source: `
				Object.assign(global, {
					Element: window.Element, HTMLElement: window.HTMLElement, Node: window.Node,
					MutationObserver: window.MutationObserver,
					getComputedStyle: window.getComputedStyle.bind(window),
					requestAnimationFrame: window.requestAnimationFrame.bind(window),
					cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
				});
				window.HTMLElement.prototype.createDiv = function({ cls = '' } = {}) {
					const node = this.appendChild(this.ownerDocument.createElement('div'));
					node.className = cls;
					return node;
				};
				window.HTMLElement.prototype.onWindowMigrated = () => () => {};
				exports.getLanguage = () => window.document.documentElement.lang || 'en';
				exports.setIcon = () => {};
				exports.setTooltip = (element, label) => element.setAttribute('data-host-tooltip', label);`,
		} : next(url, context),
	});
	t.after(() => mock.deregister());
}

void test('the compact turn navigator preserves list semantics, focus handoff and the original jump', async t => {
	mockHost(t);
	const { default: TurnNavigator } = await import('../components/TurnNavigator');
	const { PortalProvider } = await import('../../ui/host/PortalProvider');
	const doc = testWindow.document as unknown as Document;
	const jump = t.mock.fn<(id: string, active: Element | null) => void>();
	function Fixture() {
		const [root, setRoot] = useState<HTMLDivElement | null>(null);
		const transcript = useRef<HTMLDivElement>(null);
		return <div ref={setRoot}>
			<style>{'.turn-navigator-test-rtl { direction: rtl; }'}</style>
			<PortalProvider root={root}>
				<div className="scribe-app"><div className="scribe-execution-view">
					<div tabIndex={-1} ref={transcript} role="region" aria-label="Transcript" />
					<TurnNavigator entries={[
						{ id: 'first', prompt: 'First request', reply: 'First reply' },
						{ id: 'second', prompt: 'Second request', reply: 'Second reply' },
					]} current="second" onJump={id => {
						jump(id, doc.activeElement);
						transcript.current?.focus();
					}} />
					<Button>Next control</Button>
				</div></div>
			</PortalProvider>
		</div>;
	}

	const view = renderInDom(t, <Fixture />);
	const toggle = view.getByRole('button', { name: 'Jump within conversation' });
	const next = view.getByRole('button', { name: 'Next control' });
	const click = (button: HTMLElement) => dispatchInDom(() => fireEvent.click(button));
	const nextFrame = () => new Promise<void>(resolve => testWindow.requestAnimationFrame(() => resolve()));
	toggle.focus();
	click(toggle);
	const list = await within(doc.body).findByRole('list');
	const popup = list.closest<HTMLElement>('.scribe-ui-popover');
	assert(list.tagName === 'OL' && popup && !view.container.contains(list));
	const app = view.container.querySelector<HTMLElement>('.scribe-app');
	assert(app);
	app.classList.add('turn-navigator-test-rtl');
	await waitFor(() => {
		assert.equal(popup.dir, 'rtl');
		assert.equal(popup.parentElement?.dir, 'rtl');
	});
	assert.equal(toggle.getAttribute('data-host-tooltip'), 'Jump within conversation');
	assert.equal(toggle.getAttribute('aria-controls'), list.id);
	assert.equal(toggle.getAttribute('aria-expanded'), 'true');
	const last = within(list).getByRole('button', { name: /Second request/u });
	assert.equal(last.getAttribute('aria-current'), 'location');
	const position = view.container.querySelector<HTMLElement>('.scribe-turn-tab-position');
	assert(position && position.tabIndex === -1);
	dispatchInDom(() => last.focus());
	dispatchInDom(() => { assert(fireEvent.keyDown(last, { key: 'Tab' })); });
	assert(doc.activeElement === position);
	await nextFrame();
	assert(doc.activeElement === last);
	dispatchInDom(() => { assert(fireEvent.keyDown(last, { key: 'Tab', altKey: true })); });
	dispatchInDom(() => next.focus());
	await nextFrame();
	assert(doc.activeElement === next);
	assert(!list.isConnected);

	click(toggle);
	const reopened = await within(doc.body).findByRole('list');
	const first = within(reopened).getByRole('button', { name: /First request/u });
	first.focus();
	click(first);
	assert.equal(jump.mock.callCount(), 1);
	assert.equal(jump.mock.calls[0]?.arguments[0], 'first');
	assert(jump.mock.calls[0]?.arguments[1] === toggle);
	assert(doc.activeElement === view.getByRole('region', { name: 'Transcript' }));
	assert(!reopened.isConnected);
});

void test('live and saved turn labels, focus and jump targets survive changes to the open list', async t => {
	mockHost(t);
	const { default: TurnNavigator } = await import('../components/TurnNavigator');
	const { PortalProvider } = await import('../../ui/host/PortalProvider');
	const doc = testWindow.document as unknown as Document;
	const previous = doc.documentElement.lang;
	t.after(() => { doc.documentElement.lang = previous; });
	const original = { id: 'one', prompt: 'First', reply: 'Saved' };
	const entries = [original];
	const live = { id: 'two', prompt: 'Second', reply: 'Draft' };
	const initial = { entries, liveEntry: live as typeof live | undefined, current: live.id, revision: 1 };
	const jumps: [string, number][] = [];
	let update: (props: typeof initial) => void;
	function Fixture() {
		const [root, setRoot] = useState<HTMLDivElement | null>(null);
		const [props, setProps] = useState(initial);
		update = setProps;
		return <div ref={setRoot}><PortalProvider root={root}>
			<div className="scribe-app"><div className="scribe-execution-view">
				<TurnNavigator {...props} onJump={id => jumps.push([id, props.revision])} />
			</div></div>
		</PortalProvider></div>;
	}

	const view = renderInDom(t, <Fixture />);
	const toggle = view.getByRole('button', { name: 'Jump within conversation' });
	dispatchInDom(() => fireEvent.click(toggle));
	const list = await within(doc.body).findByRole('list');
	const button = (name: string) => within(list).getByRole('button', { name });
	const first = button('Jump to turn 1 · First');
	const second = button('Jump to turn 2 · Second');
	dispatchInDom(() => second.focus());
	const revised = { ...live, prompt: 'Revised', reply: 'Complete' };
	flushSync(() => update({ ...initial, liveEntry: revised, current: 'one' }));
	assert.equal(first.getAttribute('aria-current'), 'location');
	assert(!second.hasAttribute('aria-current'));
	assert(button('Jump to turn 2 · Revised') === second && doc.activeElement === second);
	assert.equal(second.textContent, 'RevisedComplete');
	const saved = [...entries, revised];
	flushSync(() => update({ ...initial, entries: saved, liveEntry: undefined }));
	assert(doc.activeElement === second && second.isConnected && first.isConnected);
	assert.equal(second.getAttribute('aria-current'), 'location');
	const next = { id: 'three', prompt: '', reply: '' };
	doc.documentElement.lang = 'zh-CN';
	flushSync(() => update({ entries: saved, liveEntry: next, current: 'three', revision: 2 }));
	assert(button('跳转到第 2 轮 · Revised') === second);
	assert.equal(button('跳转到第 3 轮').getAttribute('aria-current'), 'location');
	doc.documentElement.lang = 'zh-TW';
	flushSync(() => update({ entries: [{ ...original, prompt: 'Edited' }, revised], liveEntry: undefined,
		current: 'one', revision: 3 }));
	assert(button('跳轉到第 1 輪 · Edited') === first);
	assert.equal(within(list).getAllByRole('button').length, 2);
	dispatchInDom(() => fireEvent.click(second));
	assert.deepEqual(jumps, [['two', 3]]);
	assert(!list.isConnected && doc.activeElement === toggle);
});

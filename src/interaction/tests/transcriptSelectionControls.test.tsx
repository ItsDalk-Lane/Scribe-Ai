import { dispatchInDom, fireEvent, renderInDom } from '../../ui/tests/renderInDom';
import { Button } from '../../ui/Button';
import { testWindow } from '../../ui/tests/domWindow';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { useRef, useState } from 'react';
import { waitFor, within } from '@testing-library/react/pure';

void test('the transcript popover preserves the range until an action and returns keyboard focus', async t => {
	const mock = registerHooks({
		resolve: (id, ctx, next) => id === 'obsidian'
			? { url: 'test:transcript-selection', format: 'commonjs', shortCircuit: true } : next(id, ctx),
		load: (url, ctx, next) => url === 'test:transcript-selection' ? {
			format: 'commonjs', shortCircuit: true, source: `
				Object.assign(global, { Element: window.Element, HTMLElement: window.HTMLElement, Node: window.Node,
					MutationObserver: window.MutationObserver, getComputedStyle: window.getComputedStyle.bind(window),
					requestAnimationFrame: window.requestAnimationFrame.bind(window),
					cancelAnimationFrame: window.cancelAnimationFrame.bind(window) });
				window.HTMLElement.prototype.createDiv = function({ cls = '' } = {}) {
					const child = this.appendChild(this.ownerDocument.createElement('div'));
					child.className = cls;
					return child;
				};
				window.HTMLElement.prototype.onWindowMigrated = () => () => {};
				exports.getLanguage = () => 'en';`,
		} : next(url, ctx),
	});
	t.after(() => mock.deregister());
	const { default: TranscriptSelection } = await import('../components/TranscriptSelection');
	const { PortalProvider } = await import('../../ui/host/PortalProvider');
	const doc = testWindow.document as unknown as Document;
	const darkScheme = '(prefers-color-scheme: dark)';
	const colorScheme = testWindow.matchMedia(darkScheme);
	const matchMedia = testWindow.matchMedia.bind(testWindow);
	t.mock.method(testWindow, 'matchMedia', (query: string) => query === darkScheme ? colorScheme : matchMedia(query));
	const watchScheme = t.mock.method(colorScheme, 'addEventListener');
	const unwatchScheme = t.mock.method(colorScheme, 'removeEventListener');
	const onQuote = t.mock.fn<(quote: string) => void>();
	function Fixture() {
		const [root, setRoot] = useState<HTMLDivElement | null>(null);
		const region = useRef<HTMLDivElement>(null);
		const column = useRef<HTMLDivElement>(null);
		return <div ref={setRoot}><PortalProvider root={root}>
			<div ref={region} role="region" aria-label="Transcript" tabIndex={0}>
				<div ref={column}>Saved passage in the transcript</div>
			</div>
			<TranscriptSelection scroll={region} content={column} onQuote={onQuote}/>
			<Button>Jump to latest</Button>
		</PortalProvider></div>;
	}
	let current: Selection | null = null;
	const original = Object.getOwnPropertyDescriptor(doc, 'getSelection');
	Object.defineProperty(doc, 'getSelection', { configurable: true, value: () => current });
	t.after(() => {
		if (original) Object.defineProperty(doc, 'getSelection', original);
		else Reflect.deleteProperty(doc, 'getSelection');
	});
	const view = renderInDom(t, <Fixture />);
	const body = within(doc.body);
	const region = view.getByRole('region', { name: 'Transcript' });
	const column = view.getByText('Saved passage in the transcript');
	const sourceTheme = region.parentElement?.style;
	assert(sourceTheme);
	sourceTheme.setProperty('--scribe-raised', 'navy');
	sourceTheme.setProperty('--font-interface', 'monospace');
	sourceTheme.setProperty('--cursor', 'crosshair');
	sourceTheme.direction = 'rtl';
	const viewport = new testWindow.DOMRect(20, 30, 220, 180);
	const line = new testWindow.DOMRect(40, 100, 90, 20);
	Object.defineProperty(region, 'clientWidth', { value: 220 });
	Object.defineProperty(region, 'getBoundingClientRect', { value: () => viewport });
	Object.defineProperty(column, 'getClientRects', { value: () => [viewport] });
	function select() {
		current = {
			isCollapsed: false, anchorNode: column.firstChild, focusNode: column.firstChild, toString: () => '  Saved passage  ',
			getRangeAt: () => ({ getClientRects: () => [line] }), removeAllRanges: () => { current = null; },
		} as unknown as Selection;
		doc.dispatchEvent(new testWindow.Event('selectionchange') as unknown as Event);
	}
	select();
	const panel = await body.findByRole('group', { name: 'Selected text preview' });
	assert(panel.classList.contains('scribe-ui-popover'));
	assert.equal(panel.style.getPropertyValue('--scribe-surface-raised'), 'navy');
	assert.equal(panel.style.getPropertyValue('--scribe-font'), 'monospace');
	assert.equal(panel.style.getPropertyValue('--scribe-cursor'), 'crosshair');
	assert.equal(panel.getAttribute('dir'), 'rtl');
	const selection = current;
	sourceTheme.setProperty('--scribe-raised', 'maroon');
	await waitFor(() => assert.equal(panel.style.getPropertyValue('--scribe-surface-raised'), 'maroon'));
	assert.equal(current, selection);
	const action = panel.querySelector('button');
	assert(action);
	dispatchInDom(() => fireEvent.pointerDown(action, { button: 0 }));
	assert.equal(current, selection);
	dispatchInDom(() => fireEvent.click(action));
	assert.deepEqual(onQuote.mock.calls.map(call => call.arguments), [['Saved passage']]);
	assert.equal(current, null);
	assert.equal(watchScheme.mock.callCount(), 1);
	assert.deepEqual(unwatchScheme.mock.calls[0]?.arguments, watchScheme.mock.calls[0]?.arguments);
	select();
	const reopened = await body.findByRole('group', { name: 'Selected text preview' });
	const first = reopened.querySelector('button');
	assert(first);
	region.focus();
	dispatchInDom(() => fireEvent.keyDown(region, { key: 'F10', shiftKey: true }));
	assert.equal(doc.activeElement, first);
	const position = view.container.querySelector<HTMLElement>('.scribe-selection-tab-position');
	assert(position && position.tabIndex === 0 && position.getAttribute('aria-hidden') === 'true');
	const visibleSelection = current;
	for (const modifier of ['ctrlKey', 'metaKey', 'shiftKey'] as const) {
		dispatchInDom(() => { assert(fireEvent.keyDown(first, { key: 'Tab', [modifier]: true })); });
		assert(doc.activeElement === first, modifier + ' should leave Tab to the browser');
		assert.equal(current, visibleSelection);
	}
	const latest = view.getByRole('button', { name: 'Jump to latest' });
	const nextFrame = () => new Promise<void>(resolve => testWindow.requestAnimationFrame(() => resolve()));
	const pressTab = (altKey: boolean) => dispatchInDom(() => { assert(fireEvent.keyDown(first, { key: 'Tab', altKey })); });
	for (const altKey of [false, true]) {
		const keys = altKey ? 'Option+Tab' : 'Tab';
		pressTab(altKey);
		assert(doc.activeElement === position);
		await nextFrame();
		assert(doc.activeElement === first, keys + ' restores the last action when native focus stays on the bridge');
		pressTab(altKey);
		latest.focus();
		await nextFrame();
		assert(doc.activeElement === latest, keys + ' preserves focus moved by the browser or host');
		// Native Shift+Tab reaches this position before handing focus to the portaled action.
		position.focus();
		assert(doc.activeElement === first);
		assert.equal(current, visibleSelection);
	}
	dispatchInDom(() => fireEvent.keyDown(first, { key: 'Escape' }));
	assert.equal(current, null);
	assert.equal(doc.activeElement, region);
	assert(!position.isConnected);
	assert.equal(onQuote.mock.callCount(), 1);
});

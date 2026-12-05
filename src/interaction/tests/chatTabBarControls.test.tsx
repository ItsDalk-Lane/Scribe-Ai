import { dispatchInDom, fireEvent, renderInDom } from '../../ui/tests/renderInDom';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { createRef, useImperativeHandle, useState } from 'react';
import { flushSync } from 'react-dom';
import type { Menu as HostMenu } from 'obsidian';
import { Button } from '../../ui/Button';
import { Textarea } from '../../ui/Textarea';
import { waitFor } from '@testing-library/react/pure';

void test('chat tabs navigate overflow, keep panes mounted and retain the host rename and close actions', async t => {
	const mock = registerHooks({
		resolve: (id, ctx, next) => id === 'obsidian'
			? { url: 'test:chat-tab-host', format: 'commonjs', shortCircuit: true } : next(id, ctx),
		load: (url, ctx, next) => url === 'test:chat-tab-host' ? {
			format: 'commonjs', shortCircuit: true, source: `
				Object.assign(global, { CSS: window.CSS, ResizeObserver: window.ResizeObserver,
					Element: window.Element, HTMLElement: window.HTMLElement, Node: window.Node,
					MutationObserver: window.MutationObserver,
					getComputedStyle: window.getComputedStyle.bind(window),
					requestAnimationFrame: window.requestAnimationFrame.bind(window),
					cancelAnimationFrame: window.cancelAnimationFrame.bind(window) });
				exports.getLanguage = () => 'en'; exports.setIcon = () => {};
				exports.setTooltip = (element, text) => element.setAttribute('aria-label', text);
				exports.Menu = class {
					items = new Map();
					icons = new Map();
					addItem(build) {
						let title;
						let icon;
						const item = { setTitle(value) { title = value; return item; }, setIcon(value) { icon = value; return item; },
							onClick: (handler) => { this.items.set(title, handler); this.icons.set(title, icon); } };
						build(item);
						return this;
					}
					onHide(handler) { this.hidden = handler; return this; }
					hide() { this.hidden?.(); }
					showAtPosition(_position, doc) { this.document = doc; this.constructor.last = this; }
				};`,
		} : next(url, ctx),
	});
	t.after(() => mock.deregister());
	const NativeMenu = (await import('obsidian')).Menu as typeof HostMenu & {
		last: { items: Map<string, () => void>; icons: Map<string, string | undefined>; document: Document; hide: () => void };
	};
	const { default: ChatTabBar } = await import('../components/ChatTabBar');
	const { Tabs, Tab, TabList, TabPanel } = await import('../../ui/Tabs');
	await t.test('a shared tab keeps its own native hover title and accessible name', scope => {
		function SharedTab() {
			const [title, setTitle] = useState<string | undefined>('Hover description');
			return <Tabs defaultValue="a">
				<TabList><Tab value="a" aria-label="Accessible name" title={title}>Visible text</Tab></TabList>
				<Button onClick={() => setTitle(undefined)}>Remove tooltip</Button>
			</Tabs>;
		}
		const view = renderInDom(scope, <SharedTab />);
		const tab = view.getByRole('tab');
		assert.equal(tab.getAttribute('aria-label'), 'Accessible name');
		assert.equal(tab.getAttribute('title'), 'Hover description');
		flushSync(() => view.getByRole('button', { name: 'Remove tooltip' }).click());
		assert.equal(tab.getAttribute('title'), null);
		assert.equal(view.getByRole('tab', { name: 'Accessible name' }), tab);
	});
	const original = [
		{ id: 'one', title: 'First chat' },
		{ id: 'two', title: 'Middle chat', status: 'attention' as const },
		{ id: 'three', title: 'Last chat' },
	];
	const selected: string[] = [];
	const renamed: string[] = [];
	const closed: string[] = [];
	const setMiddleStatus = createRef<(status?: 'attention') => void>();
	function Fixture() {
		const [tabs, setTabs] = useState(original);
		const [current, setCurrent] = useState('one');
		useImperativeHandle(setMiddleStatus, () => status => setTabs(previous => previous.map(tab =>
			tab.id === 'two' ? { ...tab, status } : tab)), []);
		return <Tabs value={current}><ChatTabBar tabs={tabs} activeId={current}
			onActivate={id => { selected.push(id); setCurrent(id); }} onClose={id => {
				closed.push(id);
				setTabs(previous => previous.filter(tab => tab.id !== id));
				setCurrent('one');
			}} onRename={async (id, title) => {
				renamed.push(title);
				if (title === 'Rejected') return false;
				setTabs(previous => previous.map(tab => tab.id === id ? { ...tab, title } : tab));
				return true;
			}} />
			{original.map(({ id }) => <TabPanel key={id} value={id} keepMounted hidden={id !== current} tabIndex={undefined}
				aria-labelledby={`scribe-tab-${id}`} id={`scribe-tab-panel-${id}`}><Textarea aria-label={`${id} draft`}/></TabPanel>)}
		</Tabs>;
	}
	const view = renderInDom(t, <Fixture />);
	const getTab = (name: string) => view.getByRole<HTMLButtonElement>('tab', { name });
	const press = (element: HTMLElement, key: string, extra?: KeyboardEventInit) => {
		dispatchInDom(() => fireEvent.keyDown(element, { key, ...extra }));
	};
	const pick = (title: string, anchor: HTMLElement) => {
		assert.equal(NativeMenu.last.document, anchor.ownerDocument);
		const action = NativeMenu.last.items.get(title);
		assert(action);
		flushSync(() => { action(); NativeMenu.last.hide(); });
	};
	const first = getTab('First chat');
	assert.equal(first.querySelector('.scribe-ui-icon'), null);
	const draft = view.getByRole<HTMLTextAreaElement>('textbox', { name: 'one draft' });
	const panel = view.getByRole<HTMLElement>('tabpanel', { name: 'First chat' });
	assert.equal(first.getAttribute('aria-controls'), panel.id);
	assert.equal(panel.hasAttribute('tabindex'), false);
	const label = first.lastElementChild;
	assert(label);
	Object.defineProperty(label, 'scrollWidth', { value: 180, configurable: true });
	dispatchInDom(() => fireEvent.pointerEnter(first));
	assert.equal(first.getAttribute('aria-label'), 'First chat');
	assert.equal(first.getAttribute('title'), null);
	Object.defineProperty(label, 'scrollWidth', { value: label.clientWidth });
	dispatchInDom(() => fireEvent.pointerEnter(first));
	assert.equal(first.getAttribute('aria-label'), '');
	draft.value = 'Unsaved draft';
	assert.equal(view.getAllByRole('tab').length, 1);
	first.focus();
	press(first, 'ArrowRight');
	const middle = getTab('Middle chat');
	assert.equal(middle.ownerDocument.activeElement, middle);
	assert.equal(middle.getAttribute('aria-selected'), 'true');
	assert.equal(middle.getAttribute('aria-description'), 'Needs attention');
	assert.equal(middle.getAttribute('aria-label'), 'Middle chat · Needs attention');
	assert.equal(middle.getAttribute('title'), null);
	assert(middle.querySelector('.scribe-ui-icon'));
	flushSync(() => setMiddleStatus.current?.());
	assert.equal(middle.getAttribute('aria-label'), null);
	assert.equal(middle.getAttribute('aria-description'), null);
	assert.equal(middle.querySelector('.scribe-ui-icon'), null);
	assert.equal(getTab('Middle chat'), middle);
	flushSync(() => setMiddleStatus.current?.('attention'));
	assert.equal(middle.getAttribute('aria-label'), 'Middle chat · Needs attention');
	assert(middle.querySelector('.scribe-ui-icon'));
	assert.equal(middle.ownerDocument.activeElement, middle);
	assert(panel.hidden && draft.isConnected);
	press(middle, 'End');
	const last = getTab('Last chat');
	assert.equal(last.ownerDocument.activeElement, last);
	press(last, 'ArrowRight');
	assert.equal(getTab('First chat').ownerDocument.activeElement, getTab('First chat'));
	assert.equal(view.getByRole('textbox', { name: 'one draft' }), draft);
	assert.equal(draft.value, 'Unsaved draft');
	assert.deepEqual(selected, ['two', 'three', 'one']);

	const more = view.getByRole('button', { name: 'More tabs' });
	dispatchInDom(() => fireEvent.click(more));
	assert.deepEqual([...NativeMenu.last.items.keys()], ['Middle chat · Needs attention', 'Last chat']);
	assert.equal(NativeMenu.last.icons.get('Middle chat · Needs attention'), 'bell-dot');
	assert.equal(NativeMenu.last.icons.get('Last chat'), undefined);
	pick('Middle chat · Needs attention', more);
	const active = getTab('Middle chat');
	press(active, 'F10', { shiftKey: true });
	pick('Rename chat', active);
	const editor = view.getByRole<HTMLInputElement>('textbox', { name: 'Chat title' });
	assert.equal(editor.ownerDocument.activeElement, editor);
	assert.equal(editor.selectionEnd, 'Middle chat'.length);
	press(editor, 'Escape', { isComposing: true });
	press(editor, 'Home');
	assert.equal(view.getByRole('textbox', { name: 'Chat title' }), editor);
	assert.deepEqual(selected, ['two', 'three', 'one', 'two']);
	dispatchInDom(() => fireEvent.change(editor, { target: { value: 'Rejected' } }));
	press(editor, 'Enter');
	await waitFor(() => assert.equal(editor.readOnly, false));
	assert.deepEqual(renamed, ['Rejected']);
	assert.equal(view.getByRole('textbox', { name: 'Chat title' }), editor);
	dispatchInDom(() => fireEvent.change(editor, { target: { value: ' New title ' } }));
	press(editor, 'Enter');
	const updated = await view.findByRole<HTMLButtonElement>('tab', { name: 'New title' });
	assert.deepEqual(renamed, ['Rejected', 'New title']);
	assert.equal(updated.ownerDocument.activeElement, updated);
	press(updated, 'Delete');
	assert.deepEqual(closed, ['two']);
	assert.equal(getTab('First chat').ownerDocument.activeElement, getTab('First chat'));
});

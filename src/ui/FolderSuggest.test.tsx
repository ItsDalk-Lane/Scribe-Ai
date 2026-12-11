import { dispatchInDom, fireEvent, renderInDom } from './tests/renderInDom';
import { testWindow } from './tests/domWindow';
import { waitFor, within } from '@testing-library/react/pure';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { useState } from 'react';
import { setImmediate } from 'node:timers/promises';

void test('folder suggest lists, filters and fills like the host suggest while free text stays valid', async t => {
	const mock = registerHooks({
		resolve: (id, context, next) => id === 'obsidian'
			? { url: 'test:folder-suggest-host', format: 'commonjs', shortCircuit: true } : next(id, context),
		load: (url, context, next) => url === 'test:folder-suggest-host' ? {
			format: 'commonjs', shortCircuit: true, source: `
				Object.assign(global, {
					Element: window.Element, HTMLElement: window.HTMLElement, Node: window.Node,
					MutationObserver: window.MutationObserver,
					getComputedStyle: window.getComputedStyle.bind(window),
					requestAnimationFrame: window.requestAnimationFrame.bind(window),
					cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
				});
				window.HTMLElement.prototype.createDiv = function({ cls = '' } = {}) {
					const child = this.appendChild(this.ownerDocument.createElement('div'));
					child.className = cls;
					return child;
				};
				window.HTMLElement.prototype.onWindowMigrated = () => () => {};
				exports.getLanguage = () => 'en';
				exports.setIcon = () => {};
				exports.setTooltip = (element, text) => element.setAttribute('aria-label', text);
				exports.Platform = { isMacOS: true };
				exports.Scope = class {};`,
		} : next(url, context),
	});
	t.after(() => mock.deregister());
	const { FolderSuggest } = await import('./FolderSuggest');
	const { PortalProvider } = await import('./host/PortalProvider');
	const doc = testWindow.document as unknown as Document;
	const folders = ['Projects/Notes', 'Archive', 'Attachments/Photos', 'Projects', 'Attachments'];
	const sorted = ['Archive', 'Attachments', 'Projects', 'Attachments/Photos', 'Projects/Notes'];
	const changes: string[] = [];
	const submit = t.mock.fn();

	function Fixture({ disabled = false }: { disabled?: boolean }) {
		const [host, setHost] = useState<HTMLDivElement | null>(null);
		const [value, setValue] = useState('');
		return <div ref={setHost}><PortalProvider root={host}>
			<form className="scribe-app" onSubmit={event => { event.preventDefault(); submit(); }}>
				<FolderSuggest aria-label="Save folder" folders={folders} value={value} disabled={disabled}
					onChange={next => { changes.push(next); setValue(next); }}/>
				<button type="submit">Send</button>
			</form>
			<button>Outside</button>
		</PortalProvider></div>;
	}
	const view = renderInDom(t, <Fixture />);
	const input = view.getByRole<HTMLInputElement>('combobox', { name: 'Save folder' });
	const outer = within(doc.body);
	const key = (element: HTMLElement, key: string) => dispatchInDom(() => fireEvent.keyDown(element, { key }));
	const change = (element: HTMLElement, value: string) => dispatchInDom(() => fireEvent.input(element, { inputType: 'insertText', target: { value } }));
	const click = (element: HTMLElement) => dispatchInDom(() => {
		fireEvent.pointerDown(element, { pointerType: 'mouse', isPrimary: true });
		fireEvent.mouseDown(element, { button: 0 });
		fireEvent.click(element);
	});
	const listbox = () => outer.queryByRole('listbox');
	const active = () => doc.getElementById(input.getAttribute('aria-activedescendant') ?? '');

	// 点击输入框列出全部目录：浅层在前、同层字母序，首项默认高亮。
	Object.defineProperty(input, 'getClientRects', { value: () => [new testWindow.DOMRect(0, 0, 220, 28)] });
	input.focus();
	click(input);
	const list = await outer.findByRole('listbox');
	assert.equal(input.getAttribute('aria-expanded'), 'true');
	assert.equal(input.getAttribute('aria-controls'), list.id);
	const options = within(list).getAllByRole('option');
	assert.deepEqual(options.map(option => option.textContent), sorted);
	await waitFor(() => assert.equal(active()?.id, options[0]?.id, 'The first candidate is highlighted by default'));

	// 方向键移动、回车选定：焦点留在输入框，不提交表单。
	key(input, 'ArrowDown');
	assert.equal(active()?.id, options[1]?.id);
	key(input, 'Enter');
	await waitFor(() => assert.equal(changes.at(-1), 'Attachments'));
	assert.equal(input.value, 'Attachments');
	await waitFor(() => assert(!listbox()));
	assert(doc.activeElement === input);
	assert.equal(submit.mock.callCount(), 0);

	// 键入过滤：子串匹配，高亮回到第一条。
	change(input, 'proj');
	const filtered = await outer.findByRole('listbox');
	const matches = within(filtered).getAllByRole('option');
	assert.deepEqual(matches.map(option => option.textContent), ['Projects', 'Projects/Notes']);
	await waitFor(() => assert.equal(active()?.id, matches[0]?.id));
	key(input, 'ArrowDown');
	key(input, 'Enter');
	await waitFor(() => assert.equal(input.value, 'Projects/Notes'));
	assert.equal(submit.mock.callCount(), 0);

	// 自由文本始终有效：没有候选就不弹窗，键入内容不被吞掉。
	change(input, 'no-such-folder');
	await waitFor(() => assert(!listbox()));
	assert.equal(input.value, 'no-such-folder');
	assert.equal(changes.at(-1), 'no-such-folder');

	// Esc 只收起候选弹窗，焦点留在输入框。
	change(input, 'proj');
	await outer.findByRole('listbox');
	key(input, 'Escape');
	await waitFor(() => assert(!listbox()));
	assert(doc.activeElement === input);

	// 鼠标：悬停高亮，点击选定。
	click(input);
	const again = await outer.findByRole('listbox');
	const second = within(again).getAllByRole('option')[1];
	assert(second);
	const move = new testWindow.MouseEvent('mousemove', { bubbles: true, clientX: 15, clientY: 15 });
	Object.defineProperty(move, 'movementX', { value: 2 });
	dispatchInDom(() => fireEvent(second, move as unknown as Event));
	await waitFor(() => assert.equal(active()?.id, second.id));
	click(second);
	await waitFor(() => assert.equal(input.value, 'Projects/Notes'));
	await waitFor(() => assert(!listbox()));

	// 点击外部收起弹窗。
	change(input, 'proj');
	await outer.findByRole('listbox');
	click(view.getByText('Outside', { selector: 'button' }));
	await waitFor(() => assert(!listbox()));

	// 禁用时点击不弹窗。
	const disabledView = renderInDom(t, <Fixture disabled />);
	const disabledInput = disabledView.getByRole<HTMLInputElement>('combobox', { name: 'Save folder' });
	assert(disabledInput.disabled);
	click(disabledInput);
	await setImmediate();
	assert(!listbox());
	assert.equal(submit.mock.callCount(), 0);
});

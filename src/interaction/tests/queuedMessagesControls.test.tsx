import { dispatchInDom, fireEvent, renderInDom } from '../../ui/tests/renderInDom';
import { center, layoutGrid, pointer } from '../../ui/tests/sortableDom';
import { testWindow } from '../../ui/tests/domWindow';
import { Button } from '../../ui/Button';
import { Textarea } from '../../ui/Textarea';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { createRef, useState, type ComponentProps, type Dispatch, type SetStateAction } from 'react';
import { flushSync } from 'react-dom';
import { waitFor, within } from '@testing-library/react/pure';
import type QueuedMessages from '../components/QueuedMessages';

type Props = ComponentProps<typeof QueuedMessages>;
type RoleQueries = Pick<ReturnType<typeof renderInDom>, 'getByRole'>;

void test('queued attachments keep their names and the original actions keep focus through async results', async t => {
	const mock = registerHooks({
		resolve: (id, context, next) => id === 'obsidian'
			? { shortCircuit: true, format: 'commonjs', url: 'test:queue-host' } : next(id, context),
		load: (url, context, next) => url === 'test:queue-host' ? {
			shortCircuit: true, format: 'commonjs', source: [
				"exports.getLanguage = () => 'en'; exports.Platform = { isMacOS: true };",
				'exports.Modal = class {}; exports.Scope = class {}; exports.Component = class {}; exports.TFile = class {};',
				'exports.setIcon = (node, icon) => { node.dataset.testIcon = icon; };',
				'exports.setTooltip = (node, text) => { node.dataset.testTooltip = text; node.setAttribute("aria-label", text); };',
				'exports.Menu = class {',
				'	constructor() { this.items = []; }',
				'	addItem(callback) {',
				'		const item = { title: "", disabled: false,',
				'			setTitle(value) { this.title = value; return this; },',
				'			setIcon() { return this; },',
				'			setDisabled(value) { this.disabled = value; return this; },',
				'			onClick(handler) { this.click = handler; return this; } };',
				'		callback(item); this.items.push(item); return this;',
				'	}',
				'	onHide(handler) { this.hideHandler = handler; }',
				'	hide() { for (const node of document.querySelectorAll(".fixture-queue-menu")) node.remove(); }',
				'	showAtPosition() {',
				'		for (const node of document.querySelectorAll(".fixture-queue-menu")) node.remove();',
				'		const menu = document.body.appendChild(document.createElement("div"));',
				'		menu.className = "fixture-queue-menu";',
				'		for (const item of this.items) {',
				'			const button = menu.appendChild(document.createElement("button"));',
				'			button.setAttribute("role", "menuitem"); button.textContent = item.title;',
				'			if (item.disabled) button.disabled = true;',
				'			button.addEventListener("click", () => item.click());',
				'		}',
				'	}',
				'};',
				'exports.Notice = class { constructor(message) {',
				'	const node = document.body.appendChild(document.createElement("span"));',
				'	node.className = "fixture-queue-notice"; node.textContent = message;',
				'} };',
			].join('\n'),
		} : next(url, context),
	});
	t.after(() => mock.deregister());

	const { default: Queue } = await import('../components/QueuedMessages');
	const { TFile } = await import('obsidian');
	const doc = testWindow.document as unknown as Document;
	t.after(() => doc.querySelectorAll('.fixture-queue-notice').forEach(notice => notice.remove()));
	const inputRef = createRef<HTMLTextAreaElement>();
	const longName = 'Long queued filename with important text beyond the visible width.md';
	const shortName = 'Short.md';
	const imageName = 'Queued.png';
	const entries = new Map([longName, shortName, imageName].map(name => [
		'Fixture/' + name, Object.assign(new TFile(), { name, stat: { size: 1200 } }),
	]));
	const app = { vault: {
		getAbstractFileByPath: (path: string) => entries.get(path),
		getResourcePath: () => 'data:image/png,fixture',
	} } as unknown as Props['app'];
	const row = (id: string, instruction: string, refs: Props['rows'][number]['request']['refs'] = []) => ({
		id, request: { conversationId: 'fixture', instruction, refs },
	});
	const initialRows: Props['rows'] = [
		row('first', 'Plain queued draft'),
		row('media', 'Draft with attachments', [longName, shortName, imageName].map(name => ({ path: 'Fixture/' + name, kind: 'file' }))),
		{ ...row('third', 'Another queued draft'), pending: true },
		row('last', 'Last queued draft'),
	];
	let changeRows: Dispatch<SetStateAction<Props['rows']>> = () => assert.fail('The queue has not mounted');
	const deferred: { edit?: { resolve: () => void; reject: (error: Error) => void }; side?: () => void } = {};
	const edit = t.mock.fn<Props['onEdit']>(async (id, draft) => {
		await new Promise<void>((resolve, reject) => { deferred.edit = { resolve, reject }; });
		changeRows(rows => rows.map(item => item.id === id
			? { ...item, request: { ...item.request, instruction: draft.instruction } } : item));
	});
	const handoff = t.mock.fn<Props['onSideChat']>(async (id, beforeRemove) => {
		await new Promise<void>(resolve => { deferred.side = resolve; });
		beforeRemove();
		changeRows(rows => rows.filter(item => item.id !== id));
	});
	const remove = t.mock.fn<Props['onDelete']>();
	const steer = t.mock.fn<Props['onSteer']>();
	const reorder = t.mock.fn<Props['onReorder']>(async (ids) => {
		changeRows(rows => ids.flatMap(id => rows.filter(item => item.id === id)));
	});
	const skills = { scope: () => [] } as unknown as Props['skills'];

	function Fixture() {
		const [rows, setRows] = useState(initialRows);
		changeRows = setRows;
		return <div className="scribe-app scribe-ui">
			<Queue app={app} skills={skills} rows={rows} canSteer={false} inputRef={inputRef}
				onEdit={edit} onDelete={remove} onReorder={reorder} onSteer={steer} onSideChat={handoff} />
			<Textarea ref={inputRef} aria-label="Main draft" />
			<Button>Outside the queue</Button>
		</div>;
	}
	t.after(layoutGrid());
	const view = renderInDom(t, <Fixture />);
	const button = (scope: RoleQueries, name: string) => scope.getByRole<HTMLButtonElement>('button', { name });
	const click = (node: HTMLElement) => flushSync(() => node.click());
	const escape = (node: HTMLElement) => dispatchInDom(() => fireEvent.keyDown(node, { key: 'Escape' }));
	const list = view.getByRole('list', { name: '4 queued messages' });
	assert(list.tagName === 'UL' && !list.hasAttribute('inert') && list.parentElement?.classList.contains('scribe-queued-messages'));
	assert.equal(doc.querySelector('.scribe-queue-heading'), null);
	const items = Array.from(list.children);
	assert.ok(items.length === 4 && items.every(item => item.tagName === 'LI'));
	const scopes = items.map(item => within(item as HTMLElement));
	const [plain, media, third, last] = scopes;
	assert(plain && media && third && last);

	const namedFile = (name: string) => media.getByRole('img', { name: 'Queued file ' + name });
	for (const [name, overflow] of [[longName, true], [shortName, false]] as const) {
		const file = namedFile(name);
		assert.equal(file.dataset.testTooltip || '', '');
		const label = file.querySelector('.scribe-queue-file-name');
		assert(label);
		Object.defineProperties(label, {
			clientWidth: { value: 36, configurable: true }, scrollWidth: { value: overflow ? 90 : 36, configurable: true },
		});
		dispatchInDom(() => fireEvent.pointerOver(file));
		assert.equal(file.dataset.testTooltip, overflow ? name : '');
		assert(!file.hasAttribute('title'));
		assert(namedFile(name) === file);
		assert.equal(file.getAttribute('aria-description'), overflow ? name : null);
	}
	const longFile = namedFile(longName);
	const resized = longFile.querySelector('.scribe-queue-file-name');
	assert(resized);
	Object.defineProperty(resized, 'clientWidth', { value: 90 });
	dispatchInDom(() => { fireEvent.pointerOut(longFile); fireEvent.pointerOver(longFile); });
	assert.equal(longFile.dataset.testTooltip, '');
	assert.equal(longFile.getAttribute('aria-description'), null);
	const image = media.getByRole('img', { name: 'Queued message image' });
	assert.equal(image.getAttribute('aria-description'), imageName);
	assert.equal(image.tagName, 'IMG');
	assert.equal(image.getAttribute('loading'), 'lazy');
	assert.equal(image.getAttribute('alt'), 'Queued message image');
	assert.equal(image.dataset.testTooltip, imageName);
	dispatchInDom(() => fireEvent.error(image));
	assert.equal(namedFile(imageName).querySelector('[data-test-icon]')?.getAttribute('data-test-icon'), 'image');
	const editMedia = button(media, 'Edit queued message');
	assert.equal(editMedia.getAttribute('aria-description'), 'Messages with non-text content cannot be edited yet');
	editMedia.focus();
	assert(doc.activeElement === editMedia && !editMedia.disabled);
	assert.equal(editMedia.getAttribute('aria-disabled'), 'true');
	assert.equal(editMedia.dataset.testTooltip, 'Messages with non-text content cannot be edited yet');
	click(editMedia);
	click(button(media, 'Send into current task'));
	assert(!media.queryByRole('textbox'));
	assert.equal(steer.mock.callCount(), 0);
	assert.equal(third.getByRole('status').textContent, 'Sending…');
	click(button(third, 'Delete queued message'));
	assert.equal(remove.mock.callCount(), 0);

	const editPlain = () => button(plain, 'Edit queued message');
	const editor = () => plain.getByRole<HTMLTextAreaElement>('textbox', { name: 'Edit queued message' });
	click(editPlain());
	const nativeEditor = editor();
	assert(nativeEditor.matches('textarea.scribe-queue-editor.scribe-ui-textarea') && nativeEditor.getAttribute('rows') === '2');
	assert(doc.activeElement === nativeEditor);
	assert.equal(button(plain, 'Reorder queued message').getAttribute('aria-disabled'), 'true');
	escape(editor());
	assert(doc.activeElement === editPlain());
	click(editPlain());
	dispatchInDom(() => fireEvent.change(editor(), { target: { value: 'Revised queued draft' } }));
	const save = () => button(plain, 'Save queued message');
	click(save());
	assert(editor().readOnly);
	escape(editor());
	click(button(plain, 'Cancel edit'));
	click(save());
	assert.equal(edit.mock.callCount(), 1);
	assert.equal(edit.mock.calls[0]?.arguments[0], 'first');
	assert.equal(edit.mock.calls[0]?.arguments[1].instruction, 'Revised queued draft');
	deferred.edit?.reject(new Error('Fixture cannot save this draft yet'));
	await waitFor(() => assert.equal(doc.querySelector('.fixture-queue-notice')?.textContent, 'Fixture cannot save this draft yet'));
	assert.equal(editor().value, 'Revised queued draft');
	await waitFor(() => assert(!editor().readOnly));
	click(save());
	deferred.edit?.resolve();
	await waitFor(() => assert(!plain.queryByRole('textbox')));
	assert.equal(plain.getByText('Revised queued draft').textContent, 'Revised queued draft');
	assert(doc.activeElement === editPlain());

	flushSync(() => changeRows(rows => rows.map(item => ({ ...item, pending: false }))));
	const order = () => Array.from(list.children).map(item => item.querySelector('.scribe-queue-preview')?.textContent);
	const handle = (scope: RoleQueries) => button(scope, 'Reorder queued message');
	assert.equal(handle(media).getAttribute('aria-disabled'), 'false');
	assert(list.classList.contains('scribe-sortable'));
	click(handle(plain));
	const menuNode = doc.querySelector<HTMLElement>('.fixture-queue-menu');
	assert.equal(menuNode?.className, 'fixture-queue-menu');
	const firstMenu = within(menuNode);
	const menuItem = (name: string) => firstMenu.getByRole<HTMLButtonElement>('menuitem', { name });
	assert.equal(menuItem('Move up').disabled, true);
	click(menuItem('Move down'));
	await waitFor(() => assert.equal(reorder.mock.callCount(), 1));
	assert.deepEqual(reorder.mock.calls[0]?.arguments[0], ['media', 'first', 'third', 'last']);
	assert.deepEqual(order(), ['Draft with attachments', 'Revised queued draft', 'Another queued draft', 'Last queued draft']);

	// 拖动：按住末条的手柄拖到首条中线下方，其余行实时让位；松手后按新顺序保存，落位后不留浮层。
	pointer.down(handle(last), 10, center(3));
	pointer.move(10, center(0) + 10);
	assert.deepEqual(order(), ['Draft with attachments', 'Last queued draft', 'Revised queued draft', 'Another queued draft']);
	assert(list.hasAttribute('data-sorting'));
	pointer.up(10, center(0) + 10);
	await waitFor(() => assert.equal(reorder.mock.callCount(), 2));
	assert.deepEqual(reorder.mock.calls[1]?.arguments[0], ['media', 'last', 'first', 'third']);
	assert.deepEqual(order(), ['Draft with attachments', 'Last queued draft', 'Revised queued draft', 'Another queued draft']);
	await waitFor(() => assert.ok(!list.hasAttribute('data-sorting')));
	assert.ok(list.querySelector('.scribe-sort-overlay') === null);
	flushSync(() => changeRows(rows => {
		const current = new Map(rows.map(item => [item.id, item]));
		return ['first', 'media', 'third', 'last'].flatMap(id => current.has(id) ? [current.get(id)!] : []);
	}));

	const side = (scope: RoleQueries) => button(scope, 'Ask in side chat');
	for (const [from, expected] of [[media, third], [last, third]] as const) {
		const action = side(from);
		action.focus();
		click(action);
		assert.equal(action.getAttribute('aria-description'), 'An action on this message is in progress…');
		deferred.side?.();
		const item = action.closest('li');
		await waitFor(() => assert(!item?.isConnected));
		assert(doc.activeElement === side(expected));
	}
	const outside = button(view, 'Outside the queue');
	const late = side(third);
	late.focus();
	click(late);
	outside.focus();
	deferred.side?.();
	await waitFor(() => assert(!late.isConnected));
	assert(doc.activeElement === outside);
	side(plain).focus();
	click(side(plain));
	deferred.side?.();
	await waitFor(() => assert(!list.isConnected));
	assert(doc.activeElement === inputRef.current);
	assert.deepEqual(handoff.mock.calls.map(call => call.arguments[0]), ['media', 'last', 'third', 'first']);
});

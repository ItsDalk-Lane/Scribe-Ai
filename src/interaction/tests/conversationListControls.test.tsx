import { dispatchInDom, fireEvent, renderInDom } from '../../ui/tests/renderInDom';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test, { type TestContext } from 'node:test';
import { testWindow } from '../../ui/tests/domWindow';
import { useState } from 'react';
import { flushSync } from 'react-dom';
import type { App } from 'obsidian';
import type { ConversationSummary } from '../../types';

function mockHost(t: TestContext) {
	const mock = registerHooks({
		resolve: (id, context, next) => id === 'obsidian'
			? { url: 'test:conversation-list-host', format: 'commonjs', shortCircuit: true } : next(id, context),
		load: (url, context, next) => url === 'test:conversation-list-host' ? {
			format: 'commonjs', shortCircuit: true, source: `exports.getLanguage = () => window.document.documentElement.lang || 'en'; exports.setIcon = () => {};
				exports.setTooltip = (element, label, options) => {
					element.setAttribute('aria-label', label);
					if (options?.placement) element.dataset.tooltipPlacement = options.placement;
				};`,
		} : next(url, context),
	});
	t.after(() => mock.deregister());
}

void test('history and recent rows keep the current marker, independent actions and overflow-only labels', async t => {
	mockHost(t);
	const { ConversationList, WorkspaceConversationList } = await import('../components/ChatNavigation');
	const note: ConversationSummary = { id: 'conversation', title: 'An existing long title', updatedAt: Date.UTC(2025, 1, 1) };
	const archived: ConversationSummary = { id: 'older', title: '', updatedAt: 0, archived: true };
	const onSelect = t.mock.fn((id: string) => id);
	const onArchive = t.mock.fn((entry: ConversationSummary, trigger: HTMLElement) => [entry, trigger]);
	const props = { app: { vault: { adapter: { getBasePath: () => '/vault' } } } as unknown as App,
		conversations: [note, archived], conversationId: note.id, disabled: false, onSelect, onArchive,
		onRename: async () => true, onDelete: () => {} };
	const view = renderInDom(t, <ConversationList {...props} />);
	assert.equal(view.getAllByRole('listitem').length, 2);
	const row = view.getByRole<HTMLButtonElement>('button', { name: /^An existing long title/u });
	assert.equal(row.getAttribute('aria-current'), 'true');
	assert.equal(row.type, 'button');
	assert.equal(row.ownerDocument.querySelectorAll('.scribe-conversation-row[aria-current]').length, 1);
	const unarchive = view.getByRole('button', { name: 'Unarchive chat Untitled conversation' });
	dispatchInDom(() => fireEvent.click(unarchive));
	assert.deepEqual(onArchive.mock.calls.map(call => call.result), [[archived, unarchive]]);
	assert.equal(onSelect.mock.callCount(), 0);
	dispatchInDom(() => fireEvent.click(row));
	assert.deepEqual(onSelect.mock.calls.map(call => call.result), [note.id]);

	const title = view.getByText(note.title);
	Object.defineProperty(title, 'scrollWidth', { value: 170, configurable: true });
	dispatchInDom(() => fireEvent.pointerEnter(title));
	assert.equal(title.getAttribute('aria-label'), note.title);
	assert.equal(title.getAttribute('title'), null);
	assert.equal(view.getByRole('button', { name: /^An existing long title/u }), row);
	Object.defineProperty(title, 'scrollWidth', { value: title.clientWidth });
	dispatchInDom(() => fireEvent.pointerEnter(title));
	assert.equal(title.getAttribute('aria-label'), '');

	const busy = renderInDom(t, <ConversationList {...props} disabled />);
	const disabled = busy.getByRole<HTMLButtonElement>('button', { name: /^An existing long title/u });
	assert(disabled.disabled);
	dispatchInDom(() => disabled.click());
	assert.equal(onSelect.mock.callCount(), 1);

	const onNew = t.mock.fn((path: string) => path);
	const grouped = renderInDom(t, <WorkspaceConversationList {...props} conversations={[
		note, { ...archived, title: 'Project chat', workspacePath: '/old-project' },
	]} groups={{ rootName: 'Vault', activePath: '/old-project', onNew, items: [
		{ id: '/vault', folders: ['/vault'] }, { id: '/old-project', folders: ['/Project'], previousFolders: ['/old-project'], pinned: true },
		{ id: '/Empty', folders: ['/Empty'] },
	] }} />);
	assert.equal(grouped.container.querySelector('.scribe-workspace-groups')?.firstElementChild?.getAttribute('class'), 'scribe-workspace-pinned');
	assert.equal(grouped.getByRole('button', { name: 'Project' }).getAttribute('aria-expanded'), 'true');
	const project = grouped.getByRole<HTMLElement>('button', { name: 'Project' });
	assert.equal(project.dataset.tooltipPlacement, 'bottom');
	assert.equal(project.getAttribute('aria-label'), 'Project\n/Project');
	assert.equal(grouped.getByRole('button', { name: 'Vault' }).getAttribute('aria-expanded'), 'false');
	assert.equal(grouped.getByRole('button', { name: 'Empty' }).getAttribute('aria-expanded'), 'false');
	assert.equal(grouped.queryByText(note.title), null);
	assert.ok(grouped.getByText('Project chat'));
	dispatchInDom(() => fireEvent.click(grouped.getByRole('button', { name: 'Vault' })));
	assert.ok(grouped.getByText(note.title));
	dispatchInDom(() => fireEvent.click(grouped.getByRole('button', { name: 'New chat in Empty' })));
	assert.deepEqual(onNew.mock.calls.map(({ result }) => result), ['/Empty']);
});

void test('history refresh keeps a pending edit and sends actions to the latest row and callbacks', async t => {
	mockHost(t);
	const { ConversationList } = await import('../components/ChatNavigation');
	const doc = testWindow.document as unknown as Document;
	const language = doc.documentElement.lang;
	t.after(() => { doc.documentElement.lang = language; });
	const original = { id: 'one', title: 'First', updatedAt: Date.UTC(2025, 1, 1) };
	const second = { id: 'two', title: 'Second', updatedAt: 0 };
	const initial = { conversations: [original, second] as ConversationSummary[], conversationId: 'one', disabled: false, version: 1 };
	const calls: [string, string, number][] = [];
	const snapshots: ConversationSummary[] = [];
	let update: (data: typeof initial) => void;
	function Fixture() {
		const [state, setState] = useState(initial);
		update = setState;
		return <ConversationList app={{} as App} {...state}
			onSelect={id => calls.push(['open', id, state.version])}
			onArchive={row => { snapshots.push(row); calls.push(['archive', row.id, state.version]); }}
			onDelete={row => { snapshots.push(row); calls.push(['delete', row.id, state.version]); }}
			onRename={async (id, value) => { calls.push([value, id, state.version]); return false; }} />;
	}

	const view = renderInDom(t, <Fixture />);
	const button = (name: string | RegExp) => view.getByRole<HTMLButtonElement>('button', { name });
	const click = (name: string | RegExp) => dispatchInDom(() => fireEvent.click(button(name)));
	const current = button(/^First/u);
	const expected = new Date(original.updatedAt).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' });
	assert.equal(current.querySelector('time')?.textContent, expected);
	const changed = { ...original, latestReply: 'New reply', workspacePath: '/recent' };
	flushSync(() => update({ ...initial, conversations: [changed, second], version: 2 }));
	assert(button(/^First/u) === current);
	click(/^First/u);
	click('Archive chat First');
	assert(snapshots[0] === changed);
	click('Rename chat First');
	const input = view.getByRole<HTMLInputElement>('textbox', { name: 'Chat title' });
	dispatchInDom(() => fireEvent.change(input, { target: { value: 'Edited' } }));
	const latest = { ...changed, title: 'Updated elsewhere' };
	flushSync(() => update({ conversations: [second, latest], conversationId: 'two', disabled: false, version: 3 }));
	assert(input.isConnected && doc.activeElement === input);
	assert.equal(input.value, 'Edited');
	const form = input.form;
	assert(form);
	dispatchInDom(() => fireEvent.submit(form));
	dispatchInDom(() => fireEvent.keyDown(input, { key: 'Escape' }));
	assert.equal(button(/^Second/u).getAttribute('aria-current'), 'true');
	assert(!button(/^Updated elsewhere/u).hasAttribute('aria-current'));
	click('Delete chat Updated elsewhere');
	assert(snapshots[1] === latest);
	assert.deepEqual(calls, [['open', 'one', 2], ['archive', 'one', 2], ['Edited', 'one', 3], ['delete', 'one', 3]]);
	doc.documentElement.lang = 'zh-CN';
	flushSync(() => update({ ...initial, conversations: [second, latest], conversationId: 'two', version: 4 }));
	assert(button('删除对话 Updated elsewhere').isConnected);
	flushSync(() => update({ ...initial, disabled: true, conversations: [second, { ...latest, updatedAt: NaN }], version: 5 }));
	assert(button('归档对话 Updated elsewhere').disabled);
	assert.equal(button(/^Updated elsewhere/u).querySelector('time')?.textContent, new Date(NaN).toLocaleString());
});

void test('history dates match the host clock and relative rows change at minute, hour and week boundaries', async t => {
	mockHost(t);
	const { ConversationList } = await import('../components/ChatNavigation');
	const start = Date.UTC(2025, 2, 9, 7, 30);
	const minute = 60_000;
	let now = start;
	t.mock.method(Date, 'now', () => now);
	const times = [-1, 59, 60, 23 * 60 + 59, 24 * 60, 7 * 24 * 60 - 1, 7 * 24 * 60];
	const conversations = times.map(age => ({ id: String(age), title: String(age), updatedAt: start - minute * age }));
	const props = { app: {} as App, conversations, conversationId: '', disabled: false, onSelect: () => {},
		onArchive: () => {}, onDelete: () => {}, onRename: async () => false };
	const absolute = (age: number) => new Date(start - age * minute).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' });
	const relative = new Intl.RelativeTimeFormat('en', { style: 'short', numeric: 'auto' });
	let refresh: () => void;
	function Fixture() {
		const [, render] = useState(0);
		refresh = () => render(n => n + 1);
		return <ConversationList {...props} relativeTimes />;
	}
	const view = renderInDom(t, <Fixture />);
	const read = () => Array.from(view.container.querySelectorAll('time'), time => time.textContent);
	assert.deepEqual(read(), [relative.format(-0, 'minute'), relative.format(-59, 'minute'), relative.format(-1, 'hour'),
		relative.format(-23, 'hour'), relative.format(-1, 'day'), relative.format(-6, 'day'), absolute(10080)]);
	now += minute;
	flushSync(() => refresh());
	assert.deepEqual(read(), [relative.format(-0, 'minute'), relative.format(-1, 'hour'), relative.format(-1, 'hour'),
		relative.format(-1, 'day'), relative.format(-1, 'day'), absolute(10079), absolute(10080)]);
});

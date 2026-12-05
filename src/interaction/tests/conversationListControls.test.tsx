import { dispatchInDom, fireEvent, renderInDom } from '../../ui/tests/renderInDom';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import type { App } from 'obsidian';
import type { ConversationSummary } from '../../types';

void test('history and recent rows keep the current marker, independent actions and overflow-only labels', async t => {
	const mock = registerHooks({
		resolve: (id, context, next) => id === 'obsidian'
			? { url: 'test:conversation-list-host', format: 'commonjs', shortCircuit: true } : next(id, context),
		load: (url, context, next) => url === 'test:conversation-list-host' ? {
			format: 'commonjs', shortCircuit: true, source: `exports.getLanguage = () => 'en'; exports.setIcon = () => {};
				exports.setTooltip = (element, label) => element.setAttribute('aria-label', label);`,
		} : next(url, context),
	});
	t.after(() => mock.deregister());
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
		note, { ...archived, title: 'Project chat', workspacePath: '/project' },
	]} groups={{ activePath: '/project', onNew, items: [
		{ name: 'Vault', path: '/vault' }, { name: 'Project', path: '/project' }, { name: 'Empty', path: '/empty' },
	] }} />);
	assert.equal(grouped.getByRole('button', { name: 'Project' }).getAttribute('aria-expanded'), 'true');
	assert.equal(grouped.getByRole('button', { name: 'Vault' }).getAttribute('aria-expanded'), 'false');
	assert.equal(grouped.getByRole('button', { name: 'Empty' }).getAttribute('aria-expanded'), 'false');
	assert.equal(grouped.queryByText(note.title), null);
	assert.ok(grouped.getByText('Project chat'));
	dispatchInDom(() => fireEvent.click(grouped.getByRole('button', { name: 'Vault' })));
	assert.ok(grouped.getByText(note.title));
	dispatchInDom(() => fireEvent.click(grouped.getByRole('button', { name: 'New chat in Empty' })));
	assert.deepEqual(onNew.mock.calls.map(({ result }) => result), ['/empty']);
});

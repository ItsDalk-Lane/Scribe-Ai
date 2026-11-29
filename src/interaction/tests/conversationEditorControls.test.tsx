import { dispatchInDom, fireEvent, renderInDom } from '../../ui/tests/renderInDom';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

void test('conversation actions preserve distinct tooltip text, editor focus and approval of nonblank titles', async t => {
	const mock = registerHooks({
		resolve: (id, context, next) => id === 'obsidian'
			? { url: 'test:conversation-editor-host', format: 'commonjs', shortCircuit: true } : next(id, context),
		load: (url, context, next) => url === 'test:conversation-editor-host'
			? { source: `exports.getLanguage = () => 'en'; exports.setIcon = () => {};
				exports.setTooltip = (el, text) => el.setAttribute('aria-label', text);`, format: 'commonjs', shortCircuit: true }
			: next(url, context),
	});
	t.after(() => mock.deregister());
	const { default: EditableConversation } = await import('../components/EditableConversation');
	const title = { id: 'fixture', title: 'Original title', updatedAt: 0 };
	const names: string[][] = [];
	const actions: HTMLButtonElement[] = [];
	const view = renderInDom(t, <EditableConversation conversation={title} disabled={false}
		onRename={async (id, name) => { names.push([id, name]); return true; }}
		onArchive={(_entry, trigger) => actions.push(trigger)} onDelete={(_entry, trigger) => actions.push(trigger)} />);
	const getRename = () => view.getByRole<HTMLButtonElement>('button', { name: 'Rename chat Original title' });
	const rename = getRename();
	assert.equal(rename.getAttribute('aria-label'), 'Rename chat');
	assert.equal(rename.getAttribute('title'), null);
	const archive = view.getByRole<HTMLButtonElement>('button', { name: 'Archive chat Original title' });
	const remove = view.getByRole<HTMLButtonElement>('button', { name: 'Delete chat Original title' });
	dispatchInDom(() => { fireEvent.click(archive); fireEvent.click(remove); fireEvent.click(rename); });
	assert.deepEqual(actions, [archive, remove]);
	const editBox = () => view.getByRole<HTMLInputElement>('textbox', { name: 'Chat title' });
	let field = editBox();
	assert.equal(field.ownerDocument.activeElement, field);
	assert.deepEqual([field.selectionStart, field.selectionEnd], [0, title.title.length]);
	dispatchInDom(() => fireEvent.keyDown(field, { key: 'Escape', isComposing: true }));
	assert.equal(editBox(), field);
	dispatchInDom(() => fireEvent.keyDown(field, { key: 'Escape' }));
	assert.equal(getRename().ownerDocument.activeElement, getRename());
	dispatchInDom(() => fireEvent.click(getRename()));
	field = editBox();
	dispatchInDom(() => fireEvent.change(field, { target: { value: '  ' } }));
	assert.equal(view.getByRole<HTMLButtonElement>('button', { name: 'Save' }).disabled, true);
	dispatchInDom(() => fireEvent.change(field, { target: { value: ' New title ' } }));
	assert.ok(field.form);
	dispatchInDom(() => fireEvent.submit(field.form!));
	await view.findByRole('button', { name: 'Rename chat Original title' });
	assert.deepEqual(names, [['fixture', 'New title']]);
});

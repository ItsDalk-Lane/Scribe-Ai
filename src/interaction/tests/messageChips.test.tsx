import { dispatchInDom, fireEvent, renderInDom } from '../../ui/tests/renderInDom';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import type { App } from 'obsidian';

void test('message context badges retain list semantics, native disclosure and their original tooltip text', async t => {
	const mock = registerHooks({
		resolve: (id, context, next) => id === 'obsidian'
			? { url: 'test:message-chips-host', format: 'commonjs', shortCircuit: true } : next(id, context),
		load: (url, context, next) => url === 'test:message-chips-host'
			? { source: `exports.getLanguage = () => 'en'; exports.setIcon = () => {};
				exports.setTooltip = (el, text) => el.setAttribute('aria-label', text);`, format: 'commonjs', shortCircuit: true }
			: next(url, context),
	});
	t.after(() => mock.deregister());
	const { UserMessage } = await import('../components/ChatTurn');
	const app = { workspace: { getActiveFile: () => null } } as unknown as App;
	const onEdit = t.mock.fn();
	const first = renderInDom(t, <UserMessage app={app} content="" onEdit={onEdit} request={{
		instruction: 'fixture', refs: [{ path: 'parent/Attachment.md' }], chatQuotes: ['Quoted text'],
	}}/>);
	const attach = first.getByText('Attachment.md').closest('li');
	assert.ok(attach);
	assert.ok(attach.classList.contains('scribe-ui-badge'));
	assert.equal(attach.parentElement?.tagName, 'UL');
	assert.equal(attach.getAttribute('aria-label'), 'parent/Attachment.md');
	assert.equal(attach.getAttribute('title'), null);
	assert.equal(first.getByText('Quoted text').closest('details')?.open, false);
	dispatchInDom(() => fireEvent.click(first.getByRole('button', { name: 'Edit from here' })));
	assert.equal(onEdit.mock.callCount(), 1);
	const second = renderInDom(t, <UserMessage app={app} content="" readOnly request={{
		instruction: 'fixture', refs: [], selection: { path: 'folder/Selected.md', title: 'Selection', text: 'Example', lines: [1, 1] },
	}}/>);
	const summary = second.getByText('Selection').closest('summary');
	assert.ok(summary);
	assert.equal(summary.getAttribute('aria-label'), 'folder/Selected.md');
	const label = summary.getAttribute('aria-labelledby') ?? '';
	assert.equal(summary.ownerDocument.getElementById(label)?.textContent, 'Selection');
});

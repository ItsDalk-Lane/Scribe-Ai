import { dispatchInDom, fireEvent, renderInDom } from './tests/renderInDom';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { createRef } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

void test('icon buttons have a single host tooltip, square size variants and a native action target', async t => {
	const mock = registerHooks({
		resolve: (id, ctx, next) => id === 'obsidian'
			? { url: 'test:icon-button', format: 'commonjs', shortCircuit: true } : next(id, ctx),
		load: (url, ctx, next) => url === 'test:icon-button'
			? { source: `exports.setIcon = () => {};
				exports.setTooltip = (el, text) => el.setAttribute('aria-label', text);`, format: 'commonjs', shortCircuit: true } : next(url, ctx),
	});
	t.after(() => mock.deregister());
	const { IconButton } = await import('./IconButton');
	const native = { title: 'unused', 'aria-label': '添加' };
	for (const size of ['sm', 'md'] as const) {
		for (const variant of ['default', 'ghost'] as const) {
			const html = renderToStaticMarkup(<IconButton {...native} icon="plus" size={size} variant={variant} disabled/>);
			assert.equal(html.match(/data-size=/gu)?.length, 2);
			assert.ok(html.includes('data-size="' + size + '"'));
			assert.ok(html.includes('data-variant="' + variant + '"'));
			assert.equal(html.match(/aria-label=/gu)?.length, 1);
			assert.match(html, /disabled=""/u);
			assert.doesNotMatch(html, / title=/u);
		}
	}
	const ref = createRef<HTMLButtonElement>(); let clicks = 0;
	const view = renderInDom(t, <IconButton ref={ref} className="custom" name="action" aria-label="保存" icon="save" onClick={() => clicks++}/>);
	const button = view.getByRole('button', {name: '保存'});
	assert.equal(ref.current, button);
	assert.ok(button.classList.contains('custom'));
	assert.equal(button.getAttribute('aria-description'), null);
	dispatchInDom(() => fireEvent.click(button));
	assert.equal(clicks, 1);
	const described = renderInDom(t, <>
		<IconButton aria-label="Open file" title="Open" icon="file-text"/>
		<IconButton aria-label="Save" title="Save" icon="save"/>
		<IconButton aria-label="Edit" title="Edit" aria-description="Update the name" icon="pencil"/>
		<IconButton aria-label="Remove" title="Remove" aria-describedby="remove-help" icon="trash-2"/>
		<span id="remove-help">Removes the selected item</span>
	</>);
	const open = described.getByRole('button', { name: 'Open file' });
	assert.equal(open.getAttribute('aria-label'), 'Open');
	assert.equal(open.getAttribute('aria-description'), 'Open');
	assert.equal(described.getByRole('button', { name: 'Save' }).getAttribute('aria-description'), 'Save');
	assert.equal(described.getByRole('button', { name: 'Edit' }).getAttribute('aria-description'), 'Update the name');
	assert.equal(described.getByRole('button', { name: 'Remove', description: 'Removes the selected item' }).getAttribute('aria-description'), null);
});

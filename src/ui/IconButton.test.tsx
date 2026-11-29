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
			? { source: 'exports.setIcon = () => {};', format: 'commonjs', shortCircuit: true } : next(url, ctx),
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
	dispatchInDom(() => fireEvent.click(button));
	assert.equal(clicks, 1);
});

import { dispatchInDom, fireEvent, renderInDom } from './tests/renderInDom';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { createRef, useState } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

void test('icons preserve their span, accessible attributes and ref when the host replaces a glyph', async t => {
	const mock = registerHooks({
		resolve: (id, ctx, next) => id === 'obsidian'
			? { url: 'test:icons', format: 'commonjs', shortCircuit: true } : next(id, ctx),
		load: (url, ctx, next) => url === 'test:icons'
			? { source: 'exports.setIcon = (element, name) => { element.dataset.testGlyph = name; };', format: 'commonjs', shortCircuit: true } : next(url, ctx),
	});
	t.after(() => mock.deregister());
	const { Icon } = await import('./Icon');
	assert.match(renderToStaticMarkup(<Icon name="sun"/>), /<span aria-hidden="true" data-size="sm" class="scribe-ui-icon"><\/span>/u);
	const ref = createRef<HTMLSpanElement>();
	function Sample() {
		const [name, change] = useState('sun');
		return <Icon name={name} size="md" ref={ref} className="custom" role="img" aria-hidden={false}
			aria-labelledby="caption" onClick={() => change('moon')}/>;
	}
	const view = renderInDom(t, <Sample/>);
	const span = view.getByRole('img');
	assert.equal(ref.current, span);
	assert.equal(span.dataset.testGlyph, 'sun');
	assert.equal(span.dataset.size, 'md');
	assert.ok(span.classList.contains('custom'));
	assert.equal(span.getAttribute('aria-labelledby'), 'caption');
	dispatchInDom(() => fireEvent.click(span));
	assert.equal(ref.current, span);
	assert.equal(span.dataset.testGlyph, 'moon');
	view.unmount();
	assert.equal(ref.current, null);
});

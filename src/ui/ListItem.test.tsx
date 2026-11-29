import { dispatchInDom, fireEvent, renderInDom } from './tests/renderInDom';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createRef } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ListItem } from './ListItem';

void test('list rows keep ordered numbering, host list roles, and independent child actions', t => {
	const html = renderToStaticMarkup(<ol><ListItem value={3} aria-current="step">Three</ListItem></ol>);
	assert.match(html, /^<ol><li value="3" aria-current="step" class="scribe-ui-list-item">Three<\/li><\/ol>$/u);
	const ref = createRef<HTMLDivElement>(); let clicks = 0;
	const view = renderInDom(t, <div role="list"><ListItem ref={ref} as="div" className="custom">
		<button onClick={() => clicks++}>Open</button></ListItem></div>);
	const row = view.getByRole('listitem');
	assert.equal(ref.current, row);
	assert.ok(row.classList.contains('custom'));
	assert.equal(row.hasAttribute('tabindex'), false);
	assert.equal(row.hasAttribute('aria-label'), false);
	dispatchInDom(() => fireEvent.click(view.getByRole('button')));
	assert.equal(clicks, 1);
});

import { dispatchInDom, fireEvent, renderInDom } from './tests/renderInDom';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createRef } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Switch } from './Switch';

void test('native switches expose disabled and checked states and honour controlled, cancelled and local activation', t => {
	const html = renderToStaticMarkup(<Switch defaultChecked disabled/>);
	for (const attr of ['type="button"', 'role="switch"', 'aria-checked="true"', 'disabled=""']) assert.ok(html.includes(attr));
	const ref = createRef<HTMLButtonElement>(); const changes: boolean[] = [];
	const view = renderInDom(t, <><span id="name">Switch</span>
		<Switch ref={ref} aria-labelledby="name" className="custom" onCheckedChange={next => changes.push(next)}/>
		<Switch checked={false} onCheckedChange={next => changes.push(next)}/>
		<Switch onClick={event => event.preventDefault()} onCheckedChange={next => changes.push(next)}/>
	</>);
	const [local, controlled, cancelled] = view.getAllByRole('switch');
	assert.ok(local && controlled && cancelled);
	assert.equal(view.getByRole('switch', { name: 'Switch' }), ref.current);
	for (const el of [local, local, controlled, cancelled]) dispatchInDom(() => fireEvent.click(el));
	assert.deepEqual(changes, [true, false, true]);
	for (const el of [local, controlled, cancelled]) assert.equal(el.getAttribute('aria-checked'), 'false');
});

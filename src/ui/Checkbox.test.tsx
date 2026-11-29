import { dispatchInDom, fireEvent, renderInDom } from './tests/renderInDom';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createRef, useState } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Checkbox } from './Checkbox';

void test('square and round checkboxes keep native multi-select form and label semantics', t => {
	const html = renderToStaticMarkup(<Checkbox shape="round" defaultChecked disabled name="model" value="two"/>);
	for (const part of ['type="checkbox"', 'checked=""', 'disabled=""', 'data-shape="round"', 'name="model"']) assert.ok(html.includes(part));
	const ref = createRef<HTMLInputElement>(); let changes = 0;
	function Sample() {
		const [on, setOn] = useState(false);
		return <form><label><Checkbox ref={ref} name="entry" value="a" checked={on}
			onChange={e => { changes++; setOn(e.currentTarget.checked); }}/>Alpha</label>
			<label><Checkbox name="entry" value="b" defaultChecked/>Beta</label></form>;
	}
	const view = renderInDom(t, <Sample/>), first = view.getByRole('checkbox', {name: 'Alpha'});
	const second = view.getByRole('checkbox', {name: 'Beta'}) as HTMLInputElement;
	assert.equal(ref.current, first);
	dispatchInDom(() => fireEvent.click(first));
	assert.equal(changes, 1);
	assert.equal(ref.current?.checked, true);
	assert.equal(second.checked, true);
	assert.equal(ref.current?.form, second.form);
});

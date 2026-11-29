import { dispatchInDom, fireEvent, renderInDom } from './tests/renderInDom';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createRef } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SegmentedRadio, SegmentedRadioGroup } from './SegmentedRadio';

void test('native radios submit one named value and leave a second, independently named group alone', t => {
	const html = renderToStaticMarkup(<SegmentedRadioGroup name="mode" disabled><SegmentedRadio value="edit">Edit</SegmentedRadio></SegmentedRadioGroup>);
	assert.match(html, /<fieldset role="radiogroup" disabled="" name="mode"/u);
	assert.match(html, /<input [^>]*type="radio"[^>]*name="mode"/u);
	const ref = createRef<HTMLInputElement>(); let changes = 0;
	const view = renderInDom(t, <form><SegmentedRadioGroup>
		<SegmentedRadio defaultChecked value="a">A</SegmentedRadio>
		<SegmentedRadio ref={ref} value="b" onChange={() => changes++}>B</SegmentedRadio>
	</SegmentedRadioGroup><SegmentedRadioGroup><SegmentedRadio defaultChecked value="c">C</SegmentedRadio></SegmentedRadioGroup></form>);
	const [a, b, c] = view.getAllByRole('radio') as HTMLInputElement[];
	assert.ok(a && b && c);
	assert.equal(ref.current, b); assert.equal(a.name, b.name); assert.notEqual(b.name, c.name);
	dispatchInDom(() => fireEvent.click(view.getByRole('radio', { name: 'B' })));
	assert.deepEqual([a.checked, b.checked, c.checked, changes], [false, true, true, 1]);
});

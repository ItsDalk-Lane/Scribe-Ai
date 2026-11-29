import { dispatchInDom, fireEvent, renderInDom } from './tests/renderInDom';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createRef, useState } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { DiscreteSlider } from './DiscreteSlider';

void test('slider has native discrete bounds, exposes the level description and delivers numeric changes', t => {
	const html = renderToStaticMarkup(<DiscreteSlider max={1} value={1} ticks={['only']} aria-valuetext="only"/>);
	for (const part of ['type="range"', 'min="1"', 'max="1"', 'step="1"', 'disabled=""', 'aria-valuetext="only"']) assert.ok(html.includes(part));
	assert.ok(html.includes('data-state="current"'));
	const ref = createRef<HTMLInputElement>();
	function Sample() {
		const [value, setValue] = useState(0);
		return <label>Level<DiscreteSlider ref={ref} min={0} max={2} name="level" value={value} ticks={['low', 'medium', 'high']}
			aria-valuetext={['low', 'medium', 'high'][value]} onChange={e => setValue(e.currentTarget.valueAsNumber)}/></label>;
	}
	const view = renderInDom(t, <Sample/>), slider = view.getByRole('slider', { name: 'Level' });
	assert.equal(ref.current, slider);
	dispatchInDom(() => fireEvent.change(slider, { target: { value: '2' } }));
	assert.equal(ref.current?.valueAsNumber, 2);
	assert.equal(slider.getAttribute('aria-valuetext'), 'high');
	assert.deepEqual(Array.from(slider.parentElement!.querySelectorAll('[data-state]'), tick => tick.getAttribute('data-state')),
		['filled', 'filled', 'current']);
});

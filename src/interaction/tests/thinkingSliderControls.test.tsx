import { dispatchInDom, fireEvent, renderInDom } from '../../ui/tests/renderInDom';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { useState } from 'react';
import { Button } from '../../ui/Button';
import { Textarea } from '../../ui/Textarea';

void test('thinking level keeps its discrete choices and does not implicitly submit the chat draft', async t => {
	const mock = registerHooks({
		resolve: (id, context, next) => id === 'obsidian'
			? { url: 'test:thinking-slider-host', format: 'commonjs', shortCircuit: true } : next(id, context),
		load: (url, context, next) => url === 'test:thinking-slider-host' ? {
			format: 'commonjs', shortCircuit: true, source: `exports.getLanguage = () => 'en';
				exports.setTooltip = (node, label) => node.setAttribute('aria-label', label);`,
		} : next(url, context),
	});
	t.after(() => mock.deregister());
	const { default: ThinkingSlider } = await import('../components/ThinkingSlider');
	const chosen = t.mock.fn<(level: string) => void>();
	const submitted = t.mock.fn();
	function Fixture() {
		const [level, setLevel] = useState('old-level');
		return <form onSubmit={event => { event.preventDefault(); submitted(); }}>
			<Textarea aria-label="Draft" defaultValue="Draft message" />
			<ThinkingSlider levels={['off', 'medium', 'custom']} level={level} disabled={false}
				onChange={next => { chosen(next); setLevel(next); }} />
			<Button type="submit">Send</Button>
		</form>;
	}
	const view = renderInDom(t, <Fixture />);
	const slider = view.getByRole<HTMLInputElement>('slider', { name: 'Thinking level' });
	const track = slider.closest('section');
	assert.equal(slider.value, '1');
	assert.equal(track?.hasAttribute('data-at-start'), true);
	assert.equal(slider.getAttribute('aria-valuetext'), 'Off');
	const ticks = view.container.querySelector('.scribe-ui-slider-ticks');
	assert.equal(ticks?.children.length, 3);
	assert.equal(ticks?.getAttribute('aria-hidden'), 'true');
	dispatchInDom(() => fireEvent.change(slider, { target: { value: '2' } }));
	dispatchInDom(() => fireEvent.change(slider, { target: { value: '2' } }));
	assert.deepEqual(chosen.mock.calls.map(call => call.arguments[0]), ['medium']);
	assert.equal(track?.hasAttribute('data-at-start'), false);
	assert.equal(slider.getAttribute('aria-valuetext'), 'Medium');
	dispatchInDom(() => {
		assert.equal(fireEvent.keyDown(slider, { key: 'ArrowUp' }), false);
		assert.equal(fireEvent.keyDown(slider, { key: 'End', isComposing: true }), false);
		assert.equal(fireEvent.keyDown(slider, { key: 'End' }), true);
	});
	const send = view.getByRole<HTMLButtonElement>('button', { name: 'Send' });
	assert(slider.form && slider.form === send.form);
	slider.focus();
	dispatchInDom(() => {
		assert.equal(fireEvent.keyDown(slider, { key: 'Enter' }), false);
		assert.equal(fireEvent.keyDown(slider, { key: 'Enter', isComposing: true }), false);
		assert.equal(fireEvent.keyDown(slider, { key: 'Enter', keyCode: 229 }), false);
	});
	assert.equal(submitted.mock.callCount(), 0);
	assert.equal(view.getByRole<HTMLTextAreaElement>('textbox', { name: 'Draft' }).value, 'Draft message');
	dispatchInDom(() => fireEvent.click(send));
	assert.equal(submitted.mock.callCount(), 1);

	const caption = view.getByText('Medium');
	Object.defineProperty(caption, 'scrollWidth', { value: 180, configurable: true });
	dispatchInDom(() => fireEvent.pointerEnter(caption));
	assert.equal(caption.getAttribute('aria-label'), 'Medium');
	assert.equal(caption.getAttribute('title'), null);
	Object.defineProperty(caption, 'scrollWidth', { value: caption.clientWidth });
	dispatchInDom(() => fireEvent.pointerEnter(caption));
	assert.equal(caption.getAttribute('aria-label'), '');
	dispatchInDom(() => fireEvent.change(slider, { target: { value: '3' } }));
	assert.equal(track?.hasAttribute('data-at-start'), false);
	dispatchInDom(() => fireEvent.change(slider, { target: { value: '1' } }));
	assert.equal(track?.hasAttribute('data-at-start'), true);

	const single = renderInDom(t, <ThinkingSlider levels={['off']} disabled={false} onChange={chosen} />);
	assert.equal(single.getByRole<HTMLInputElement>('slider').disabled, true);
	assert.equal(single.getByRole<HTMLInputElement>('slider').closest('section')?.hasAttribute('data-at-start'), false);
	const busy = renderInDom(t, <ThinkingSlider levels={['off', 'high']} disabled onChange={chosen} />);
	assert.equal(busy.getByRole<HTMLInputElement>('slider').disabled, true);
	const empty = renderInDom(t, <ThinkingSlider levels={[]} disabled={false} onChange={chosen} />);
	assert.equal(empty.queryByRole('slider'), null);
});

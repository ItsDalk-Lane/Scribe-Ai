import { dispatchInDom, fireEvent, renderInDom } from './tests/renderInDom';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createRef, useState } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NativeSlot } from './NativeSlot';

void test('native mount owns an empty container and each replacement cleans up the existing host control exactly once', t => {
	const events: string[] = [];
	const ref = createRef<HTMLDivElement>();
	function mount(version: string) {
		return (slot: HTMLDivElement) => {
			assert.equal(slot.childElementCount, 0);
			events.push('mount ' + version);
			const control = slot.appendChild(slot.ownerDocument.createElementNS(slot.namespaceURI, 'button'));
			control.textContent = version;
			const click = () => events.push('click ' + version);
			control.addEventListener('click', click);
			return () => { events.push('close ' + version); control.removeEventListener('click', click); };
		};
	}
	const first = mount('one'), second = mount('two');
	assert.match(renderToStaticMarkup(<NativeSlot mount={first}/>), /^<div [^>]*><\/div>$/u);
	assert.deepEqual(events, []);
	function Sample() {
		const [changed, change] = useState(false);
		return <><button onClick={() => change(true)}>replace</button><NativeSlot ref={ref} id="host" className="custom" mount={changed ? second : first}/></>;
	}
	const view = renderInDom(t, <Sample/>), old = view.getByRole('button', {name:'one'}), host = ref.current!;
	assert.ok(host.classList.contains('custom'));
	dispatchInDom(() => fireEvent.click(view.getByRole('button', {name:'replace'})));
	assert.equal(ref.current, host);
	assert.equal(old.isConnected, false);
	old.click();
	view.getByRole('button', {name:'two'}).click();
	view.unmount();
	assert.equal(host.childElementCount, 0);
	assert.equal(ref.current, null);
	assert.deepEqual(events, ['mount one', 'close one', 'mount two', 'click two', 'close two']);
});

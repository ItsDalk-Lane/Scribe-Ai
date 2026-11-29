import assert from 'node:assert/strict';
import test from 'node:test';
import { dispatchInDom, fireEvent, renderInDom } from './renderInDom';
import { useEffect, useState } from 'react';
import { Button } from '../Button';
import { Input } from '../Input';

void test('shared controls receive clicks and keys in the focused document and release effects on unmount', t => {
	let cleanups = 0;
	function Editor() {
		const [count, setCount] = useState(0);
		const [text, setText] = useState('');
		useEffect(() => () => { cleanups++; }, []);
		return <><Button onClick={() => setCount(n => n + 1)}>{count}</Button>
			<output>{text}</output>
			<Input value={text} onChange={event => setText(event.currentTarget.value)} onKeyDown={event => { if (event.key === 'Enter') setCount(n => n + 1); }}/></>;
	}
	const view = renderInDom(t, <Editor/>);
	const button = view.getByRole('button', { name: '0' });
	const input = view.getByRole('textbox');
	dispatchInDom(() => fireEvent.click(button));
	assert.equal(button.textContent, '1');
	input.focus();
	assert.equal(input.ownerDocument.activeElement, input);
	dispatchInDom(() => fireEvent.change(input, { target: { value: 'ab' } }));
	assert.equal(view.getByRole('status').textContent, 'ab');
	dispatchInDom(() => fireEvent.keyDown(input, { key: 'Tab' }));
	assert.equal(button.textContent, '1');
	dispatchInDom(() => fireEvent.keyDown(input, { key: 'Enter' }));
	assert.equal(button.textContent, '2');
	view.unmount();
	assert.equal(cleanups, 1);
	assert.equal(view.queryByRole('textbox'), null);
});

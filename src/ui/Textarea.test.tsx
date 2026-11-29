import { dispatchInDom, fireEvent, renderInDom } from './tests/renderInDom';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createRef, useState } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Textarea } from './Textarea';

void test('textarea preserves multiline form attributes, native validity, accessible overrides and rows', () => {
	const html = renderToStaticMarkup(<Textarea name="draft" rows={4} cols={12} required disabled
		variant="error" aria-invalid={false} defaultValue={'first\nnext'} className="custom"/>);
	for (const text of ['<textarea', 'name="draft"', 'rows="4"', 'cols="12"', 'required=""', 'disabled=""',
		'aria-invalid="false"', 'data-variant="error"', 'custom', 'first\nnext</textarea>']) assert.ok(html.includes(text));
	assert.match(renderToStaticMarkup(<Textarea variant="error"/>), /aria-invalid="true"/u);
});

void test('textarea keeps the native selection and delivers edits, composition and Enter to its caller', t => {
	const ref = createRef<HTMLTextAreaElement>(), events: string[] = [];
	function Editor() {
		const [value, setValue] = useState('');
		return <Textarea ref={ref} value={value} onChange={e => { events.push('change'); setValue(e.currentTarget.value); }}
			onCompositionStart={() => events.push('start')} onCompositionEnd={() => events.push('end')}
			onKeyDown={e => events.push(e.key)} />;
	}
	const view = renderInDom(t, <Editor/>), field = view.getByRole('textbox');
	assert.equal(ref.current, field);
	dispatchInDom(() => {
		fireEvent.compositionStart(field);
		fireEvent.change(field, { target: { value: '第一行\n第二行' } });
		fireEvent.keyDown(field, { key: 'Enter', isComposing: true });
		fireEvent.compositionEnd(field);
	});
	assert.deepEqual(events, ['start', 'change', 'Enter', 'end']);
	assert.equal(ref.current?.value, '第一行\n第二行');
	ref.current?.setSelectionRange(4, 7);
	assert.equal(ref.current?.selectionStart, 4);
	assert.equal(ref.current?.selectionEnd, 7);
});

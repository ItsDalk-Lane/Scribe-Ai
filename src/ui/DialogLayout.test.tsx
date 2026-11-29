import { dispatchInDom, fireEvent, renderInDom } from './tests/renderInDom';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createRef } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { DialogActions, DialogBody, DialogHeading, DialogLayout } from './DialogLayout';

void test('dialog layout adds only content to an existing host dialog and never handles Escape or focus', t => {
	const empty = renderToStaticMarkup(<DialogLayout>body</DialogLayout>);
	assert.doesNotMatch(empty, /heading|actions|tabindex|role=/iu);
	let escapes = 0, clicks = 0;
	const ref = createRef<HTMLDivElement>();
	const view = renderInDom(t, <div role="dialog" onKeyDown={e => { if (e.key === 'Escape') escapes++; }}>
		<DialogLayout id="content" className="custom" ref={ref}>
			<DialogHeading>Title</DialogHeading><DialogBody>Message</DialogBody>
			<DialogActions><button onClick={() => clicks++}>OK</button></DialogActions>
		</DialogLayout>
	</div>);
	assert.equal(view.getAllByRole('dialog').length, 1);
	assert.equal(ref.current?.id, 'content');
	assert.ok(ref.current?.classList.contains('custom'));
	assert.deepEqual(Array.from(ref.current!.children, node => node.textContent), ['Title', 'Message', 'OK']);
	const button = view.getByRole('button', { name: 'OK' });
	button.focus();
	dispatchInDom(() => { fireEvent.keyDown(button, { key: 'Escape' }); fireEvent.click(button); });
	assert.equal(escapes, 1);
	assert.equal(clicks, 1);
	assert.equal(button.ownerDocument.activeElement, button);
});

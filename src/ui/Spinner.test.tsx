import assert from 'node:assert/strict';
import test from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { Spinner } from './Spinner';

void test('a loading indicator stays decorative beside its single status announcement', () => {
	const html = renderToStaticMarkup(<p role="status"><Spinner className="custom"/> Loading</p>);
	assert.equal(html, '<p role="status"><span aria-hidden="true" class="scribe-ui-spinner custom"></span> Loading</p>');
	assert.match(renderToStaticMarkup(<Spinner aria-hidden={false} id="progress"/>), /id="progress" aria-hidden="false"/u);
});

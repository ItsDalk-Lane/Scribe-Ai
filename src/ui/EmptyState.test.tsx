import assert from 'node:assert/strict';
import test from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { EmptyState } from './EmptyState';

void test('static empty text stays a paragraph and opt-in announcements keep the original attributes', () => {
	assert.equal(renderToStaticMarkup(<EmptyState>Empty</EmptyState>), '<p class="scribe-ui-empty-state">Empty</p>');
	const html = renderToStaticMarkup(<EmptyState as="div" role="status" aria-live="polite" id="result" className="extra">
		<p>No match</p></EmptyState>);
	assert.match(html, /^<div role="status" aria-live="polite" id="result" class="scribe-ui-empty-state extra"><p>No match<\/p><\/div>$/u);
});

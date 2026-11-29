import assert from 'node:assert/strict';
import test from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { Badge } from './Badge';

void test('badges retain the surrounding list, text and caller-selected announcement semantics', () => {
	for (const tone of ['neutral', 'active', 'done', 'stopped', 'error'] as const) {
		const html = renderToStaticMarkup(<ul><li><Badge tone={tone} className="source">file.md</Badge></li></ul>);
		assert.ok(html.includes('data-tone="' + tone + '"'));
		assert.match(html, /^<ul><li><span .*class="scribe-ui-badge source">file\.md<\/span><\/li><\/ul>$/u);
		assert.doesNotMatch(html, /role=|title=|aria-label=/u);
	}
	assert.match(renderToStaticMarkup(<Badge role="status" aria-live="polite">Done</Badge>), /role="status" aria-live="polite"/u);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { Button } from './Button';

void test('buttons render one native control, preserving explicit native attributes and visual variants', () => {
	const standard = renderToStaticMarkup(<Button />);
	assert.match(standard, /^<button [^>]*><\/button>$/u);
	assert.match(standard, /type="button"/u);
	assert.match(standard, /data-size="md"/u);
	assert.match(standard, /data-variant="default"/u);
	for (const variant of ['primary', 'ghost', 'danger'] as const) {
		const action = renderToStaticMarkup(<Button type="submit" size="sm" variant={variant} className="existing"
			disabled name="action" value="save" />);
		assert.match(action, /type="submit"/u);
		assert.match(action, /data-size="sm"/u);
		assert.ok(action.includes('data-variant="' + variant + '"'));
		assert.match(action, /class="scribe-ui-button existing"/u);
		assert.match(action, /disabled=""/u);
		assert.match(action, /name="action"/u);
		assert.match(action, /value="save"/u);
	}
});

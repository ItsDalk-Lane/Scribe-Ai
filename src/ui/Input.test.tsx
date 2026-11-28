import assert from 'node:assert/strict';
import test from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { Input } from './Input';

void test('single-line inputs preserve native size, types and validation attributes', () => {
	const standard = renderToStaticMarkup(<Input />);
	assert.match(standard, /^<input [^>]*\/>$/u);
	assert.match(standard, /type="text"/u);
	assert.match(standard, /data-size="md"/u);
	assert.doesNotMatch(standard, /aria-invalid/u);
	const search = renderToStaticMarkup(<Input type="search" className="existing" size="sm" htmlSize={18} name="q" required />);
	for (const attr of ['type="search"', 'class="scribe-ui-input existing"', 'data-size="sm"', 'size="18"', 'name="q"', 'required=""']) {
		assert.ok(search.includes(attr));
	}
	const nativeWidth = renderToStaticMarkup(<Input size={26} />);
	assert.match(nativeWidth, / size="26"/u);
	assert.match(nativeWidth, /data-size="md"/u);
	const numeric = renderToStaticMarkup(<Input type="number" variant="error" min={0} max={14} step={2} defaultValue={8} />);
	for (const attr of ['type="number"', 'aria-invalid="true"', 'min="0"', 'max="14"', 'step="2"', 'value="8"']) {
		assert.ok(numeric.includes(attr));
	}
	for (const value of [false, 'grammar', 'spelling'] as const) {
		assert.ok(renderToStaticMarkup(<Input variant="error" aria-invalid={value} />).includes('aria-invalid="' + String(value) + '"'));
	}
});

import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';

void test('before the portal mounts a single select shows the original label and exposes its form key', async t => {
	const hook = registerHooks({
		resolve: (id, context, next) => id === 'obsidian'
			? { shortCircuit: true, format: 'commonjs', url: 'test:obsidian-select' } : next(id, context),
		load: (url, context, next) => url === 'test:obsidian-select'
			? { shortCircuit: true, format: 'commonjs', source: 'exports.Scope = class {};' } : next(url, context),
	});
	t.after(() => hook.deregister());
	const { Select, SelectOption } = await import('./Select');
	const items = <><SelectOption value="">Inherit</SelectOption><SelectOption value="saved">Saved choice</SelectOption></>;
	const html = renderToStaticMarkup(<Select id="choice" aria-labelledby="label" className="existing"
		name="preset" defaultValue="" placeholder="Choose one" size="sm">{items}</Select>);
	assert.match(html, /<button[^>]*role="combobox"/u);
	assert.match(html, /aria-labelledby="label"/u);
	assert.match(html, /aria-expanded="false"/u);
	assert.match(html, /class="[^"]*existing/u);
	assert.match(html, /data-size="sm"/u);
	assert.match(html, />Inherit<\/span>/u);
	assert.match(html, /<input[^>]*name="preset"/u);
	assert.doesNotMatch(html, /role="listbox"|Saved choice|Choose one/u);
	for (const props of [{value: ''}, {defaultValue: ''}, {value: null}, {defaultValue: null}, {}]) {
		const closed = renderToStaticMarkup(<Select {...props} placeholder="Choose one">{items}</Select>);
		const label = ('value' in props && props.value === '') || ('defaultValue' in props && props.defaultValue === '') ? 'Inherit' : 'Choose one';
		assert.ok(closed.includes('>' + label + '</span>'));
	}
});

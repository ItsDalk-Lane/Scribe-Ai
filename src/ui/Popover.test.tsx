import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { Button } from './Button';

void test('before an owning portal exists a popover renders the supplied trigger without mounting its surface', async t => {
	const hook = registerHooks({
		resolve: (id, context, next) => id === 'obsidian'
			? { shortCircuit: true, format: 'commonjs', url: 'test:obsidian-popover' } : next(id, context),
		load: (url, context, next) => url === 'test:obsidian-popover'
			? { shortCircuit: true, format: 'commonjs', source: 'exports.Scope = class {};' } : next(url, context),
	});
	t.after(() => hook.deregister());
	const { Popover } = await import('./Popover');
	const html = renderToStaticMarkup(<Popover defaultOpen id="surface" trigger={<Button id="toggle" size="sm">Open</Button>}>Contents</Popover>);
	assert.equal((html.match(/<button\b/gu) ?? []).length, 1);
	assert.match(html, /id="toggle"/u);
	assert.match(html, /data-size="sm"/u);
	assert.match(html, /aria-expanded="false"/u);
	assert.doesNotMatch(html, /id="surface"|Contents/u);
	assert.equal(renderToStaticMarkup(<Popover open anchor={null}>Contents</Popover>), '');
});

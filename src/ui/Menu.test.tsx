import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { Button } from './Button';

void test('a menu renders its named button while its owned portal is unavailable', async t => {
	const hook = registerHooks({
		resolve: (id, context, next) => id === 'obsidian'
			? { shortCircuit: true, format: 'commonjs', url: 'test:obsidian-menu' } : next(id, context),
		load: (url, context, next) => url === 'test:obsidian-menu'
			? { shortCircuit: true, format: 'commonjs', source: 'exports.Scope = class {};' } : next(url, context),
	});
	t.after(() => hook.deregister());
	const { Menu, MenuItem, Submenu } = await import('./Menu');
	const markup = renderToStaticMarkup(<Menu defaultOpen trigger={<Button id="actions" size="sm">Actions</Button>}>
		<Submenu trigger={<div>More</div>}><MenuItem>Run</MenuItem></Submenu>
	</Menu>);
	assert.equal((markup.match(/<button\b/gu) ?? []).length, 1);
	assert.match(markup, /id="actions"/u);
	assert.match(markup, /aria-haspopup="menu"/u);
	assert.match(markup, /aria-expanded="false"/u);
	assert.match(markup, />Actions<\/button>/u);
	assert.doesNotMatch(markup, /role="menu"|More|Run/u);
});

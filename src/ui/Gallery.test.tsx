import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';

void test('development gallery shares every button state and one host tooltip with both surfaces', async t => {
	const mock = registerHooks({
		resolve: (id, ctx, next) => id === 'obsidian'
			? { url: 'test:gallery-host', format: 'commonjs', shortCircuit: true } : next(id, ctx),
		load: (url, ctx, next) => url === 'test:gallery-host'
			? { source: 'exports.Scope = class {}; exports.setIcon = () => {};', format: 'commonjs', shortCircuit: true } : next(url, ctx),
	});
	t.after(() => mock.deregister());
	const { GalleryContent } = await import('../../dev/GalleryContent');
	const markup = renderToStaticMarkup(<GalleryContent/>);
	const table = markup.match(/<table>.*?<\/table>/su)?.[0] ?? '';
	const samples = [...table.matchAll(/<button\b([^>]+)>/gu)].map(match => match[1] ?? '');
	assert.equal(samples.length, 16);
	for (const variant of ['default', 'primary', 'ghost', 'danger']) {
		for (const size of ['sm','md']) {
			const pair = samples.filter(attributes => attributes.includes('data-variant="' + variant + '"') && attributes.includes('data-size="' + size + '"'));
			assert.equal(pair.length, 2);
			assert.equal(pair.filter(attributes => attributes.includes('disabled')).length, 1);
		}
	}
	assert.equal((markup.match(/aria-label="刷新示例"/gu) ?? []).length, 1);
	assert.doesNotMatch(markup, /\stitle="/u);
	assert.match(markup, /aria-invalid="true"/u);
	assert.match(markup, /弹层外焦点测试区/u);
});

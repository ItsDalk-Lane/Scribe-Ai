import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import test from 'node:test';

function ruleBody(css: string, selector: string): string {
	const index = css.indexOf(selector + ' {');
	assert.ok(index >= 0, '缺少样式规则: ' + selector);
	const start = css.indexOf('{', index) + 1;
	const end = css.indexOf('}', start);
	return css.slice(start, end);
}

void test('来源对话框限制溢出', async () => {
	const css = await readFile(resolve(process.cwd(), 'styles.css'), 'utf8');
	const src = ruleBody(css, '.scribe-ui .scribe-ui-dialog-layout.scribe-source-dialog');
	assert.match(src, /overflow:\s*hidden/u);
});

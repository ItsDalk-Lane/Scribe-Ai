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

function specificity(selector: string): [number, number, number] {
	const ids = (selector.match(/#[\w-]+/gu) ?? []).length;
	const classes = (selector.match(/\.[\w-]+/gu) ?? []).length
		+ (selector.match(/\[[^\]]+\]/gu) ?? []).length
		+ (selector.match(/:(?!:)[\w-]+/gu) ?? []).filter(item => item !== ':not' && item !== ':where' && item !== ':is').length;
	const stripped = selector.replace(/#[\w-]+|\.[\w-]+|\[[^\]]+\]|::?[\w-]+|\([^)]*\)/gu, ' ');
	const elements = stripped.split(/[\s>+~]+/u).filter(Boolean).length;
	return [ids, classes, elements];
}

void test('记忆列表行样式选择器优先级高于通用小按钮，并包含自适应高度、独立滚动与窄屏约束', async () => {
	const css = await readFile(resolve(process.cwd(), 'styles.css'), 'utf8');
	const rowSelector = '.scribe-ui .scribe-ui-button.scribe-memory-list-row[data-size="sm"]';
	const smallButtonSelector = '.scribe-ui .scribe-ui-button[data-size="sm"]';
	const row = ruleBody(css, rowSelector);
	assert.match(row, /height:\s*auto/u, '行高必须自适应两行内容');
	assert.match(row, /min-height:\s*var\(--scribe-control-md\)/u);
	assert.match(row, /block-size:\s*auto/u);
	assert.match(row, /white-space:\s*normal/u);
	const rowSpecificity = specificity(rowSelector);
	const smallSpecificity = specificity(smallButtonSelector);
	assert.ok(rowSpecificity[1] > smallSpecificity[1]
		|| (rowSpecificity[1] === smallSpecificity[1] && rowSpecificity[2] > smallSpecificity[2]),
		`列表行规则特异性 ${rowSpecificity.join(',')} 必须高于通用小按钮 ${smallSpecificity.join(',')}`);
	const main = ruleBody(css, '.scribe-ui .scribe-memory-list .scribe-memory-list-main');
	assert.match(main, /flex:\s*1 1 auto/u);
	assert.match(main, /min-block-size:\s*0/u);
	const root = ruleBody(css, '.scribe-ui.scribe-memory-center');
	assert.match(root, /overflow:\s*hidden/u);
	assert.match(root, /min-block-size:\s*0/u);
	const body = ruleBody(css, '.scribe-memory-tab-panel > .scribe-ui-dialog-body,\n.scribe-memory-center .scribe-ui-dialog-body');
	assert.match(body, /overflow:\s*auto/u);
	assert.match(body, /min-block-size:\s*0/u);
	const settingsBody = ruleBody(css, '.scribe-memory-settings > .scribe-ui-dialog-body');
	assert.match(settingsBody, /overflow:\s*auto/u);
	assert.match(settingsBody, /min-block-size:\s*0/u);
	const src = ruleBody(css, '.scribe-ui .scribe-ui-dialog-layout.scribe-source-dialog');
	assert.match(src, /overflow:\s*hidden/u);
});

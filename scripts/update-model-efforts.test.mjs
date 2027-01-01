import test from 'node:test';
import assert from 'node:assert/strict';
import { collectEfforts, checkReplacement, googleEfforts, openaiEfforts, cerebrasEfforts, groqEfforts } from './update-model-efforts.mjs';

const google = `| Model | Default Thinking | Levels Supported |
| --- | --- | --- |
| gemini-example | On (high) | low, medium, high |
| gemini-unknown | On | low, high |`;
const cerebras = `### Example

[\`example-2\`](https://inference-docs.cerebras.ai/models/example-2) always enables reasoning.

| Value | Behavior |
| - | - |
| \`low\` | Selects low |
| \`high\` (default) | Selects high |
| \`medium\`, \`none\` | Not supported |`;
const groq = `### [Options for Reasoning Effort (Example)](#example)

[Example](https://console.groq.com/docs/model/org/example) always reasons.

| reasoning\\_effort Options | Description |
| low | Supports low. |
| high | This is the default. |`;
const openai = [
	'Model ID: `example`',
	'Reasoning.effort supports: none, low, medium (default), high and xhigh.',
	'- Output modalities: text',
	'- Default snapshot: `example-2099-01-01`',
].join('\n');

test('公开资料只采纳明确的默认值和可用选项，不凭排列、系列、相邻段落或反例推断', () => {
	assert.deepEqual(googleEfforts(google), [{ model: 'gemini-example', supported: ['low', 'medium', 'high'], original: 'high' }]);
	assert.equal(googleEfforts(google.replace('On (high)', 'On (other)')).length, 0);
	assert.deepEqual(cerebrasEfforts(cerebras), [{ model: 'example-2', supported: ['low', 'high'], original: 'high', required: true }]);
	assert.equal(cerebrasEfforts(cerebras.replace('`low`', '`low` (default)')).length, 0);
	assert.equal(groqEfforts(groq)[0].required, true);
	assert.equal(groqEfforts(groq.replace('This is the default.', 'Option.')).length, 0);
	assert.deepEqual(openaiEfforts(openai, 'example').map(r => r.model), ['example', 'example-2099-01-01']);
	assert.equal(openaiEfforts(openai.replace('medium (default)', 'medium'), 'example').length, 0);
	assert.equal(openaiEfforts(openai, 'other').length, 0);
	assert.equal(openaiEfforts(openai.replace('none,', 'none (default),'), 'example').length, 0);
});

test('批量更新仅访问固定站点，重复、格式缺失或意外丢失的旧记录均阻止替换', async () => {
	const index = '[A](/api/docs/models/example.md) [B](https://other.invalid/test.md) [C](/api/docs/models/../test.md)';
	const pages = new Map([
		['https://aistudio.google.com/docs/thinking.md', google],
		['https://inference-docs.cerebras.ai/capabilities/reasoning.md', cerebras],
		['https://console.groq.com/docs/reasoning.md', groq],
		['https://developers.openai.com/api/docs/models.md', index],
		['https://developers.openai.com/api/docs/models/example.md', openai],
	]);
	const read = url => { assert.ok(pages.has(url)); return pages.get(url); };
	const rows = await collectEfforts(read);
	assert.equal(rows.length, 5);
	checkReplacement(rows.slice(0, 1), rows);
	assert.throws(() => checkReplacement(rows, rows.slice(1)), /missing/u);
	pages.set('https://aistudio.google.com/docs/thinking.md', google + '\n| gemini-example | On (high) | high |');
	await assert.rejects(collectEfforts(read), /duplicate/u);
	pages.set('https://aistudio.google.com/docs/thinking.md', 'unknown');
	await assert.rejects(collectEfforts(read), /Empty/u);
});


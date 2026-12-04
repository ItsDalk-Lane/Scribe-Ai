import assert from 'node:assert/strict';
import test from 'node:test';
import { parseInteractiveViewParts } from '../interactiveViewReferences';

const tick = '\x60';
const fence = (info: string, body: string) => `${tick.repeat(3)}${info}\n${body}\n${tick.repeat(3)}`;

void test('parses JSON, key=value and legacy ::visualize references when completed', () => {
	const jsonRef = '::visualize{"path":".scribe-ai/conversations/c1/views/usage-dashboard.html","title":"用量看板","mode":"wide"}';
	const kvRef = '::visualize{path=".scribe-ai/conversations/c1/views/summary.html" title="总览"}';
	const legacyRef = '\uE200visualize\uE202{"path":".scribe-ai/conversations/c1/views/old-card.html"}\uE201';

	const parts = parseInteractiveViewParts(`前文\n\n${jsonRef}\n\n中间\n\n${kvRef}\n\n${legacyRef}\n\n结尾`, true);
	const views = parts.filter((part) => part.kind === 'view');
	assert.equal(views.length, 3);
	assert.deepEqual(views[0]?.reference, {
		path: '.scribe-ai/conversations/c1/views/usage-dashboard.html',
		title: '用量看板',
		mode: 'wide',
	});
	assert.deepEqual(views[1]?.reference, {
		path: '.scribe-ai/conversations/c1/views/summary.html',
		title: '总览',
	});
	assert.deepEqual(views[2]?.reference, {
		path: '.scribe-ai/conversations/c1/views/old-card.html',
	});
	assert.equal(parts.filter((part) => part.kind === 'text').map((part) => part.text).join(''), '前文\n\n\n\n中间\n\n\n\n\n\n结尾');
});

void test('holds directives as pending and hides trailing partial prefixes while streaming', () => {
	const completeLine = '说明\n::visualize{"path":".scribe-ai/conversations/c1/views/demo.html"}';
	assert.deepEqual(
		parseInteractiveViewParts(completeLine, false).map((part) => part.kind),
		['text', 'pending'],
	);

	const unclosed = '说明\n::visualize{"path":".scribe-ai/conversations/c1/views/demo';
	assert.deepEqual(
		parseInteractiveViewParts(unclosed, false).map((part) => part.kind),
		['text', 'pending'],
	);

	const partialPrefix = '说明\n::vis';
	assert.deepEqual(parseInteractiveViewParts(partialPrefix, false), [{ kind: 'text', text: '说明\n' }]);
});

void test('ignores ::visualize directives inside fenced code blocks and inline code', () => {
	const directive = '::visualize{"path":".scribe-ai/conversations/c1/views/demo.html"}';
	const samples = [
		fence('markdown', directive),
		`~~~text\n${directive}\n~~~`,
		`示例 ${tick}${directive}${tick} 不会渲染`,
	];
	for (const sample of samples) {
		const parts = parseInteractiveViewParts(sample, true);
		assert.deepEqual(parts, [{ kind: 'text', text: sample }], sample);
	}
});

void test('rejects invalid ::visualize payloads strictly', () => {
	const invalids = [
		'::visualize{"path":".scribe-ai/conversations/c1/views/BadName.html"}',
		'::visualize{"path":".scribe-ai/conversations/c1/views/demo.txt"}',
		'::visualize{"path":"../escape/demo.html"}',
		'::visualize{"path":".scribe-ai/conversations/c1/views/demo.html","extra":"nope"}',
		'::visualize{"path":".scribe-ai/conversations/c1/views/demo.html","mode":"narrow"}',
		`::visualize{"path":".scribe-ai/conversations/c1/views/demo.html","title":"${'a'.repeat(251)}"}`,
		'::visualize{not valid}',
	];
	for (const raw of invalids) {
		const parts = parseInteractiveViewParts(raw, true);
		assert.deepEqual(parts.map((part) => part.kind), ['invalid'], raw);
	}
});

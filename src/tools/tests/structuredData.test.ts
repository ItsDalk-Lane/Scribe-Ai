import assert from 'node:assert/strict';
import test from 'node:test';
import { dataShape, parseData } from '../support/structuredData';

function parse(extension: string, content: string, first = 1) {
	const lines = new Map(content.split(/\r\n?|\n/u).map((text, i) => [first + i, text]));
	return parseData('records.' + extension, lines);
}

void test('结构化表格支持列名、引号、换行、空字段和前导零，坏行保留物理行号', () => {
	const data = parse('csv', '\uFEFFcode,note,q\r\n01,"a,b""c\r\nd",3\r\n02,,4\r\n03,5');
	assert.deepEqual(data.rows, [
		{ line: 2, value: { code: '01', note: 'a,b"c\nd', q: '3' } },
		{ line: 4, value: { code: '02', note: '', q: '4' } },
	]);
	assert.deepEqual(data.issues, [{ line: 5, reason: 'column count mismatch' }]);
	assert.deepEqual(parse('TSV', 'a\tb\nx\t0', 12).rows, [{ line: 13, value: { a: 'x', b: '0' } }]);
	assert.throws(() => parse('csv', 'id,id\n1,2'), /duplicate/u);
	assert.throws(() => parse('csv', 'id,\n1,2'), /Missing/u);
	assert.throws(() => parse('csv', 'id,value\n1,"a'), /Unterminated/u);
	assert.throws(() => parse('csv', 'id,value\n1,"a"x'), /Ambiguous/u);
});

void test('结构化 JSON 保留嵌套关系，坏行与精度异常分开，结构示例不带值', () => {
	const data = parse('json', '[{"values":[{"key":"private text","n":105}]}]');
	assert.deepEqual(data.rows, [{ value: { values: [{ key: 'private text', n: 105 }] } }]);
	assert.equal(dataShape(data), '{"format":"json","firstRecord":{"values":[{"key":"string","n":"number"}]}}');
	const log = parse('jsonl', '{"ok":false}\n\nbad\n{"ok":true}', 4);
	assert.deepEqual(log.rows, [{ line: 4, value: { ok: false } }, { line: 7, value: { ok: true } }]);
	assert.deepEqual(log.issues, [{ line: 6, reason: 'invalid JSON' }]);
	assert.throws(() => parse('jsonl', '{"amount":9007199254740992}'), /Unsafe/u);
	assert.throws(() => parse('json', 'not JSON'));
	assert.throws(() => parse('bin', 'text'), /Unknown/u);
});

void test('结构化 Markdown 跳过代码块，区分多张表与转义竖线', () => {
	const text = '~~~\n|h|\n|---|\n|ignore|\n~~~\n\nk|v\n:---|---:\na|b\\|c\n\n|m|\n|-|\n|x|';
	assert.deepEqual(parse('md', text).rows, [{ line: 9, value: { k: 'a', v: 'b|c' } }, { line: 13, value: { m: 'x' } }]);
	assert.throws(() => parse('md', '# regular prose'), /No Markdown/u);
});

void test('结构化提示只给出多行稳定且唯一的分隔符，不泄露行内容或擅自转表', () => {
	const log = parse('log', 'raw;private;abc\nother;value;xyz');
	assert.deepEqual(log.rows[0], { value: 'raw;private;abc', line: 1 });
	assert.match(dataShape(log), /"delimiter":";","width":3/u);
	assert.doesNotMatch(dataShape(log), /private|raw|other|value/u);
	for (const content of ['a,b,c', 'a,b\nb,c,d', 'a|b,c\na|c,d']) {
		assert.doesNotMatch(dataShape(parse('txt', content)), /possibleLayout/u);
	}
});

void test('附件类型核对遍历子项，保留前导零，不用样本值替代字段类型', () => {
	const profile = (s: string) => JSON.parse(dataShape(parse('jsonl', s), true)) as {
		firstRecord: unknown; uniform?: boolean; validRows: number; rejectedRows: number;
	};
	assert.deepEqual(profile('{"id":"007","list":[{"k":3}]}\ninvalid\n{"list":[{"k":5}],"id":"009"}'), {
		format: 'jsonl', firstRecord: { id: 'string', list: [{ k: 'integer' }] }, uniform: true, validRows: 2, rejectedRows: 1,
	});
	assert.equal(profile('{"values":[12,13,1.5]}').uniform, false);
	assert.equal(profile('{"id":1}\n{"user":1}').uniform, false);
	assert.equal(profile('{"v":[]}\n{"v":[1]}').uniform, false);
	assert.equal(profile(JSON.stringify(Object.fromEntries(Array.from({length: 17}, (_, i) => ['k' + i, i])))).uniform, undefined);
	assert.match(dataShape(parse('csv', 'a,b\n003,22\n004,17'), true), /"a":"string","b":"integer string"/u);
});

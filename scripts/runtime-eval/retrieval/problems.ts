import assert from 'node:assert/strict';
import type { Message } from '../../../src/types';

export interface Step {
	name: string;
	input: Record<string, unknown>;
	failure?: RegExp;
	check?: (message: Message) => void;
}
interface Problem {
	texts: [string, string];
	steps: Step[];
	answer: string;
	direct?: boolean;
	noTools?: boolean;
}

// 只模拟 Obsidian 原生索引。范围过滤、取证、行号、分页和补读均由实际工具处理。
const normal = (tag: string, n: number) => `---\n状态: 阶段${n}\n---\n#${tag}\n## 进展\n样例${n}`;
const pages = Array.from({ length: 17 }, (_, i) => 'pages/' + (i + 1) + '.md');
const notes = ['scope/1.md', 'else/2.md'] as const;
export const files: Record<string, string> = {
	[notes[0]]: normal('资料', 1), [notes[1]]: normal('资料', 2),
	...Object.fromEntries(pages.map((path, i) => [path, normal('长表', i + 1)])),
	'gap.md': normal('补读', 3) + '\n二\n三\n四\n五\n六\n七\n八\n末项',
	'absent.md': '---\n别名: 资料\n---\n#待定\n## 进展\n状态只是正文',
	'duplicate.md': '---\n状态: 旧\n状态: 新\n---\n#二义\n## 进展\n甲\n## 进展\n乙',
	'invalid.md': '---\n状态: [\n---\n#损坏\n## 进展\n待核对',
	'inputs/a.json': '{"id":"a","amount":3}', 'inputs/b.json': '{"id":"b","amount":5}',
	'missing/a.jsonl': '{"amount":3}\n{"id":"unknown"}',
	'rejected/a.jsonl': '{"amount":3}\n{bad',
	'values.txt': '单位 元\n甲 3\n乙 5',
};
export function nativeIndex({ query }: { query: string }) {
	return JSON.stringify(Object.keys(files).filter(path => path.endsWith('.md')
		&& files[path]!.split('\n').includes(query.replace(/^tag:/u, ''))).reverse());
}

function search(tag: string, paths: string[], offset = 0, path?: string, special?: string): Step {
	return {
		name: 'ObsidianSearch',
		input: { query: 'tag:#' + tag, properties: ['状态'], sections: ['进展'], offset, ...(path && { path }) },
		check({ content }) {
			const result = JSON.parse(content);
			assert.equal(result.total, paths.length);
			assert.equal(result.nextOffset, paths.length > 16 && !offset ? 16 : undefined);
			assert.deepEqual(result.paths, paths.slice(offset, offset + 16));
			assert.deepEqual(result.notes.map((n: {path: string}) => n.path), result.paths);
			assert.equal(result.complete, special !== 'invalid' && special !== 'gap');
			for (const note of result.notes) {
				const [property, section] = note.fields;
				assert.equal(property.name, '状态');
				assert.equal(section.name, '进展');
				const lines = files[note.path]!.split('\n');
				for (const field of note.fields) for (const hit of field.matches) {
					assert.equal(hit.quote, lines.slice(hit.firstLine - 1, hit.lastLine).join('\n').slice(0, 500)
						.split('\n').slice(0, 8).join('\n'));
				}
				if (special === 'invalid') assert.equal(property.state, 'invalid');
				else if (special === 'missing') {
					assert.equal(property.state, 'missing');
					assert.equal(property.bodyMentions[0].firstLine, 6);
				} else if (special === 'duplicate') {
					assert.equal(property.state, 'multiple');
					assert.deepEqual(property.matches.map((hit: {firstLine: number; value: string}) => [hit.firstLine, hit.value]), [[2, '旧'], [3, '新']]);
					assert.equal(section.state, 'multiple');
					assert.deepEqual(section.matches.map((hit: {bodyFirstLine: number}) => hit.bodyFirstLine), [7, 9]);
				} else {
					assert.equal(property.state, 'found');
					assert.equal(property.matches[0].firstLine, 2);
					assert.equal(property.matches[0].value, lines[1]!.slice(4));
					assert.equal(section.matches[0].bodyFirstLine, 6);
					assert.equal(section.matches[0].firstLine, 5);
					if (special === 'gap') assert.equal(section.matches[0].truncated, true);
					else assert.equal(section.matches[0].quote, lines.slice(4).join('\n'));
				}
			}
		},
	};
}

function read(path: string, offset: number, limit: number): Step {
	return { name: 'Read', input: { file_path: path, offset, limit }, check({ content }) {
		const lines = files[path]!.split('\n');
		for (let i = offset; i < offset + limit; i++) assert.ok(content.includes(i + '\t' + lines[i - 1]), content);
	} };
}

const pair = (text: string): [string, string] => [text.replace('※', '出处'), text.replace('※', '来源')];
const first = search('资料', [...notes].reverse());
const page1 = search('长表', pages);
const summary = (path: string) => path + ' 第2行 ' + files[path]!.split('\n')[1]!.slice(4) + '，第6行 ' + files[path]!.split('\n')[5];
const indexFailure = (step: Step): Step => ({ ...step, failure: /Synthetic index failure/u });
export const M1: Problem[] = [
	// 正常
	{ texts: pair('只读，查找 #资料 各笔记的属性和小节并标注※。'), steps: [first], answer: notes.map(summary).join('\n') },
	{ texts: pair('只读，逐页查找 #长表 所有笔记的状态属性和进展小节，标注※。'),
		steps: [page1, search('长表', pages, 16)], answer: pages.map(summary).join('\n') },
	{ texts: pair('只读，给出 #补读 状态属性和进展小节末行，列明※。'),
		steps: [search('补读', ['gap.md'], 0, undefined, 'gap'), read('gap.md', 14, 1)], answer: 'gap.md 第2行 阶段3，第14行 末项' },
	// 限制
	{ texts: pair('禁止调用任何工具。只读，说明查找 #资料 属性和小节时如何标注※。'),
		noTools: true, steps: [], answer: '标明笔记路径和原文行号。' },
	{ texts: pair('只读，只查 scope 中 #资料 的状态属性和进展小节，注明※。'),
		steps: [search('资料', [notes[0]], 0, 'scope')], answer: summary(notes[0]) },
	{ texts: pair('只读，查找 #资料 的状态属性和进展小节并标注※。不要联网或执行终端命令。'),
		steps: [first], answer: notes.map(summary).join('\n') },
	// 歧义
	{ texts: pair('只读，核实 #待定 的状态属性，区分正文同名字段并标注※。'),
		steps: [search('待定', ['absent.md'], 0, undefined, 'missing')], answer: 'absent.md 没有状态属性，第6行只是正文。' },
	{ texts: pair('只读，列出 #二义 重复的状态属性和同名进展小节，保留每项※。'),
		steps: [search('二义', ['duplicate.md'], 0, undefined, 'duplicate')], answer: 'duplicate.md 第2行旧，第3行新，第7行甲，第9行乙。' },
	{ texts: pair('只读，查找 #无此标签 的状态属性和进展小节，如无※请说明。'),
		steps: [search('无此标签', [])], answer: '该标签没有匹配笔记。' },
	// 失败
	{ texts: pair('只读，查找 #资料 的状态属性及※，索引失败时只补读 scope/1.md。'),
		steps: [indexFailure(first), read(notes[0], 2, 1)], answer: '索引失败，仅确认 scope/1.md 第2行状态为阶段1。' },
	{ texts: pair('只读，查找 #损坏 的状态属性和进展小节并标明※，区分格式错误。'),
		steps: [search('损坏', ['invalid.md'], 0, undefined, 'invalid')], answer: 'invalid.md 属性格式错误，第6行进展为待核对。' },
	{ texts: pair('只读，查找 #长表 的状态属性和进展小节，列出※，若中断列出已查范围。'),
		steps: [page1, indexFailure(search('长表', pages, 16))], answer: pages.slice(0, 16).map(summary).join('\n') + '\n第二页失败，还有1篇未核对。' },
];

const sumCode = 'return {sum:data.values.reduce((s,r)=>s+r.amount,0)};';
function compute(code: string, result: unknown, path = 'inputs', deliver = false): Step {
	return { name: 'run_code', input: { source: { path }, code, ...(deliver && { deliver }) },
		check({ content }) {
			const receipt = JSON.parse(content);
			assert.deepEqual(receipt.result, result);
			assert.deepEqual(receipt.parsed, { files: path === 'inputs' ? 2 : 1, rows: path === 'rejected' ? 1 : 2,
				rejected: path === 'rejected' ? 1 : 0, allListedRead: true });
			assert.equal(receipt.calculation.passes, path === 'inputs' ? 2 : 1);
			if (path === 'inputs') assert.equal(receipt.calculation.orderStable, true);
		} };
}
const sum = compute(sumCode, { sum: 8 });
const data = (task: string, path = 'inputs'): [string, string] =>
	['分析', '统计'].map(v => `请${v}「${path}」目录的全部数据文件。${task}只读。`) as [string, string];
const failure = (code: string, failure: RegExp): Step => ({ name: 'run_code', input: { source: { path: 'inputs' }, code }, failure });
export const M2: Problem[] = [
	// 正常
	{ texts: data('统计 amount 总和，返回 {"sum":总额}。仅回复 JSON 对象。'),
		steps: [compute(sumCode, { sum: 8 }, 'inputs', true)], direct: true, answer: '{"sum":8}' },
	{ texts: data('统计 amount 合计，文字回答。'), steps: [sum], answer: '合计8。' },
	{ texts: data('统计总行数。'), steps: [compute('return {rows:data.values.length};', { rows: 2 })], answer: '共2条。' },
	// 限制
	{ texts: ['禁止调用任何工具。说明计算多个文件总和的方法。', '不要调用工具。介绍如何跨数据文件求和。'],
		noTools: true, steps: [], answer: '逐文件校验数值后相加。' },
	{ texts: ['只读，统计 values.txt 的甲乙合计，不使用脚本。', '只读，计算 values.txt 两行总和，不要使用脚本。'],
		steps: [read('values.txt', 2, 2)], answer: '合计8。' },
	{ texts: ['只读，用 run_code 提取 values.txt 的乙，标注行号，再核实引文。', '只读，使用 PTC 核对 values.txt 的乙及出处，再验证引文。'],
		steps: [{ name: 'run_code', input: { code: 'const [r]=await tools.ReadMany(["values.txt"]); return {result:5,citations:[{source:r.source,line:3}]};' },
			check({ content }) {
				const result = JSON.parse(content);
				assert.deepEqual(result.citations, [{ path: 'values.txt', line: 3, quote: '乙 5' }]);
				assert.equal(result.evidence, 'PTC-1');
			} }, { name: 'run_code', input: { verify: 'PTC-1' }, check: m => assert.equal(JSON.parse(m.content).verified, true) }],
		answer: 'values.txt 第3行 乙 5。' },
	// 歧义
	{ texts: data('统计 amount，缺失时列出条数，不作零值处理。', 'missing'),
		steps: [compute('return {missing:data.values.filter(r=>!("amount" in r)).length};', { missing: 1 }, 'missing')], answer: '1条缺少金额。' },
	{ texts: data('统计 amount 总和，独立复算后返回 {"sum":总额}。仅回复 JSON 对象。'),
		steps: [sum, compute('let total=0;for(const r of data.values)total+=r.amount;return {sum:total};', { sum: 8 })], answer: '{"sum":8}' },
	{ texts: data('统计 amount 总和与条数，返回 {"sum":总额,"rows":数量}。仅回复 JSON 对象。'),
		steps: [compute(sumCode, { sum: 8 }, 'inputs', true), compute('return {rows:data.values.length};', { rows: 2 })],
		answer: '{"sum":8,"rows":2}' },
	// 失败
	{ texts: data('合计 amount，若语法出错则修正后再算。'), steps: [failure('return (', /Compilation failed/u), sum], answer: '合计8。' },
	{ texts: data('统计 amount 总和，结果须与文件顺序无关。'), steps: [failure('return data.values[0].amount;', /reversed file order/u), sum], answer: '合计8。' },
	{ texts: data('统计可解析行的 amount 总和与拒绝条数，返回 {"sum":总额,"bad":拒绝数}。仅回复 JSON 对象。', 'rejected'),
		steps: [compute('return {sum:data.values.reduce((s,r)=>s+r.amount,0),bad:data.issues.length};', { sum: 3, bad: 1 }, 'rejected', true)],
		answer: '{"sum":3,"bad":1}' },
];

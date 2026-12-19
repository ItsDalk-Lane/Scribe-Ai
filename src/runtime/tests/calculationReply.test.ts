import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Message, ModelRequest } from '../../types';
import { createToolLayer } from '../../tools';
import { calculationGuide } from '../../tools/support/calculationCapabilities';
import { observedScale, workEstimate } from '../../tools/support/calculationScale';
import { parseData } from '../../tools/support/structuredData';
import { calculationContract, calculationEvidence, calculationPurpose, calculationReply, evidenceGuidance } from '../calculationReply';
import { emptyModelResponse, fakeStream, fixture, sessionsFor } from './agentFixture';

const prompt = '请分析「inputs」目录的全部数据文件。统计各组条数，返回 {"groups":{名称:数量},"ids":[标识,...]}。只读。仅回复 JSON 对象。';
const input = { source: { path: 'inputs' }, deliver: true, code: 'return {groups:{total:data.values.length},ids:data.values.map(r=>r.id).sort()};' };
const call = { id: 'first', name: 'run_code', input };

void test('计算直交仅接受明确指定的输出、相同范围、完整且通过换序的原生结果', () => {
	const result = { groups: { a: 2 }, ids: ['a', 'b'] };
	const good = { result, citations: [], parsed: { allListedRead: true, files: 2, rows: 2, rejected: 0 }, calculation: { passes: 2, orderStable: true } };
	const receipt = (overrides: object = {}): Message => ({ role: 'tool', toolCallId: call.id, toolName: call.name, content: JSON.stringify({ ...good, ...overrides }) });
	assert.equal(calculationReply(prompt, call, receipt()), JSON.stringify(result));
	const ranked = prompt + '选择评分最高的候选，遇到并列优先较早提交者。';
	assert.equal(calculationReply(ranked, call, receipt()), undefined);
	assert.equal(calculationReply(ranked, call, receipt({ calculation: { ...good.calculation, priorities: 2 } })), JSON.stringify(result));
	for (const altered of [prompt + '请再复核。', prompt + '请附原文出处。', prompt + '另一个格式 {"key":0}',
		prompt.replace('仅回复', '可以回复'), prompt.replace('全部', '部分'),
		prompt.replace('"ids"', '"groups"'), prompt.replace('"ids"', 'ids'), prompt.replace(']}', ']')]) {
		assert.equal(calculationContract(altered), undefined, altered);
	}
	for (const changes of [{ source: { path: 'other' } }, { source: { path: 'inputs', pattern: '*' } }, { deliver: false }]) {
		assert.equal(calculationReply(prompt, { ...call, input: { ...input, ...changes } }, receipt()), undefined);
	}
	for (const fields of [{ calculation: { ...good.calculation, keyTypeConflict: true } }, { incomplete: true }, { calculation: { passes: 2 } }, { citations: [{}] },
		{ parsed: { ...good.parsed, rejected: 1 } }, { parsed: { ...good.parsed, allListedRead: false } },
		{ result: { ...result, debug: 1 } }, { result: { ...result, ids: {} } }, { result: { ...result, groups: { a: '2' } } },
		{ calculation: { orderStable: false, passes: 2 } }, { parsed: { ...good.parsed, rows: 0 } },
		{ result: { groups: {}, ids: [] } }, { result: { groups: { a: 0 }, ids: [[]] } }, { result: { ...result, ids: [null] } }]) {
		assert.equal(calculationReply(prompt, call, receipt(fields)), undefined);
	}
	for (const flags of [{ skipped: true }, { truncated: true as const }, { isError: true }, { toolCallId: 'another' }]) {
		assert.equal(calculationReply(prompt, call, { ...receipt(), ...flags }), undefined);
	}
});

void test('一次模型请求交付已核对的计算结果，拒绝直交时仍由模型收尾', async t => {
	const { app, cwd } = await fixture(t);
	await mkdir(join(cwd, 'inputs'));
	for (const id of ['a', 'b']) await writeFile(join(cwd, 'inputs', id + '.json'), JSON.stringify({ id }));
	for (const [scenario, deliver, direct] of [['ok', true, true], ['review', false, false], ['explain', true, false], ['recheck', true, false]] as const) {
		const requests: ModelRequest[] = [];
		const session = sessionsFor(app, { stream(r) {
			requests.push(r);
			return fakeStream(requests.length === 1
				? emptyModelResponse(scenario === 'explain' ? '仍有疑问。' : '', [{ ...call, input: { ...input, deliver } }])
				: emptyModelResponse('reviewed'));
		} }, createToolLayer());
		t.after(() => session.dispose());
		const conversationId = 'calculation-' + scenario;
		const instruction = scenario === 'recheck' ? prompt + '请独立验证。' : prompt;
		const state = await session.submit({ conversationId, instruction, refs: [] }, { approve: async () => true }).result;
		assert.equal(state.status, 'done', state.error);
		assert.equal(Boolean(requests[0]?.calculationDelivery), scenario !== 'recheck');
		const answer = direct ? '{"groups":{"total":2},"ids":["a","b"]}' : 'reviewed';
		assert.equal(state.messages.at(-1)?.content, answer, state.messages.find(m => m.role === 'tool')?.content);
		assert.equal(requests.length, direct ? 1 : 2);
		assert.equal((await session.openConversation(conversationId))?.runs[0]?.state.messages.at(-1)?.content, answer);
	}
});

void test('候选规模以授权预览为限，区分组合数、分区和父子行', () => {
	assert.match(workEstimate('两两计算', 10), /pairs=45 .*simple/u);
	assert.match(workEstimate('subsets', 40), /1099511627776 .*Avoid/u);
	assert.match(workEstimate('全排列', 100), />9e15/u);
	assert.match(workEstimate('三元组', 10), /triples=120/u);
	assert.equal(workEstimate('求平均', 100), '');
	assert.equal(workEstimate('有序对', 10), '');
	const search = calculationGuide('最短路径，择优并统计同分路径数');
	assert.doesNotMatch(search.examples, /data\.select/u);
	assert.match(search.guidance, /complete alternatives/u);
	assert.doesNotMatch(search.guidance + workEstimate('子集', 10), /BigInt|reachable states/u);
	assert.match(workEstimate('子集', 68), /reachable states.*BigInt/u);
	assert.match(calculationGuide('按组选择最优记录').examples, /data\.select/u);
	assert.match(calculationGuide('嵌套数组分组择优').examples, /data\.items\(parents,/u);
	assert.match(calculationGuide('关联分组求和').examples, /data\.group\(matched,/u);
	assert.equal(calculationPurpose('分析「组合复核」目录的全部数据文件。只读。'), '分析「」目录的全部数据文件。只读。');
	const strings = observedScale('按 level 分组求 price', { level: 'string', price: 'integer string' });
	strings.add(parseData('items.csv', new Map([[1, 'level,price'], [2, '001,12']])));
	assert.match(strings.describe(), /Numeric strings in price\. Convert with Number/u);
	assert.doesNotMatch(strings.describe(), /Numeric strings in level/u);
	const grouped = observedScale('按 city 分组，组内两两配对', { city: 'string' });
	grouped.add(parseData('group.json', new Map([[1, JSON.stringify(['a', 'b', 'a', 'b', 'a'].map(city => ({ city })))]])));
	assert.match(grouped.describe(), /within groups, unordered pairs=4/u);
	assert.doesNotMatch(grouped.describe(false), /pairs=/u);
	const preview = observedScale('按 kind 分组，计算 x，枚举子集', { kind: 'string', x: 'integer', list: [] });
	for (const x of [1, -1]) preview.add(parseData('input.json', new Map([[1, JSON.stringify({ kind: 'hidden', x, list: [1, 2] })]])));
	assert.match(preview.describe(), /"list":4/u);
	assert.match(preview.describe(), /largest group 2/u);
	assert.doesNotMatch(preview.describe(), /hidden|subsets|Nonnegative/u);
});

void test('回执的证据不能跨调用、跨目录或覆盖显式复核要求', () => {
	const parsed = { files: 1, rows: 5, rejected: 0, allListedRead: true };
	const receipt = (edits: object = {}): Message => ({ role: 'tool', toolName: call.name, toolCallId: call.id,
		content: JSON.stringify({ result: 0, citations: [], parsed, calculation: { passes: 1 }, ...edits }) });
	assert.match(evidenceGuidance('合计', 'inputs', call, receipt()), /answer now/u);
	assert.doesNotMatch(evidenceGuidance('合计', 'inputs', call, receipt()), /Reversing/u);
	assert.match(evidenceGuidance('排名', 'inputs', call, receipt({ calculation: { passes: 1, used: ['select'] } })), /counts\[i\]/u);
	assert.doesNotMatch(evidenceGuidance('排名', 'inputs', call, receipt()), /counts\[i\]/u);
	assert.match(evidenceGuidance('合计', 'inputs', call, receipt({ calculation: { passes: 1, keyTypeConflict: true } })), /lookup missed/u);
	assert.match(evidenceGuidance('复算', 'inputs', call, receipt()), /independent/u);
	assert.match(evidenceGuidance(prompt, 'inputs', call, receipt()), /lacks requested fields/u);
	assert.match(evidenceGuidance('合计', 'inputs', call, receipt({ result: [] })), /empty result/u);
	assert.match(evidenceGuidance('合计', 'inputs', call, receipt({ parsed: { ...parsed, rejected: 1 } })), /rejection policy.*no extra note.*material gap/u);
	assert.equal(calculationEvidence('other', call, receipt()), undefined);
	for (const invalid of [{ rows: -2 }, { rejected: -1 }, { files: 1.5 }, { allListedRead: false }, { files: 2 }]) {
		assert.equal(calculationEvidence('inputs', call, receipt({ parsed: { ...parsed, ...invalid } })), undefined);
	}
});

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { toolResultPreview } from '../../context/toolResultBudget';
import {
	DEEP_SYSTEM_PROMPT, DEEP_USER_TEMPLATE, MEMORY_V2_TOOL_PROMPT_VERSION, type MemoryV2SearchResult,
	SEARCH_TOOL_DESCRIPTION, WRITE_TOOL_DESCRIPTION,
	parseDeepOutputRaw, renderDeepUserMessage, serializeDeepPayload, validateSearchInputShape,
	validateSearchResultShape, validateWriteInputShape, validateWriteResultShape,
} from '../toolContract';

const guide = readFileSync(join(process.cwd(), 'docs/agent-memory-v2/记忆系统提示词设计与实现规范.md'), 'utf8');

function promptBody(name: string): string {
	const match = guide.match(new RegExp('<!-- prompt:' + name + ' -->\\n```text\\n([\\s\\S]*?)\\n```', 'u'));
	assert.ok(match, '规范中缺少提示正文 ' + name);
	return match[1]!;
}

void test('S4-CONTRACT 1：两个工具描述与深度提示正文逐字对齐规范 2.9.0', () => {
	assert.equal(MEMORY_V2_TOOL_PROMPT_VERSION, '2.9.0');
	assert.equal(SEARCH_TOOL_DESCRIPTION, promptBody('SEARCH.description'));
	assert.match(SEARCH_TOOL_DESCRIPTION, /每段条数.+limit/u);
	assert.match(SEARCH_TOOL_DESCRIPTION,/逐字引用.+先快速搜索.+同一条记录的 id 和 ref.+保留句首、句末标点和空格/u);
	assert.equal(WRITE_TOOL_DESCRIPTION, promptBody('WRITE.description'));
	assert.equal(DEEP_SYSTEM_PROMPT, promptBody('DEEP.system'));
	assert.equal(DEEP_USER_TEMPLATE, promptBody('DEEP.user'));
});

void test('S4-CONTRACT 2：深度载荷按字段顺序紧凑编码并转义敏感字符', () => {
	const input = {
		goal: 'apply', question: '外发周报发哪些内容？', context: '', maxSelected: 2,
		items: [{ id: 'M1', origin: '记忆', v: 1, scope: 'workspace', text: '周报先列风险 <a>&b</a>', when: '', at: null, refs: ['U1'] }],
		evidence: [],
	};
	const serialized = serializeDeepPayload(input);
	assert.equal(serialized.includes('<'), false);
	assert.equal(serialized.includes('>'), false);
	assert.equal(serialized.includes('&'), false);
	assert.equal(serialized.includes('\\u003c'), true);
	assert.equal(serialized.includes('\\u0026'), true);
	assert.deepEqual(JSON.parse(serialized.replace(/\\u00(?:3c|3e|26)/gu, c => String.fromCharCode(parseInt(c.slice(2), 16)))), input);
	const rendered = renderDeepUserMessage(input);
	assert.equal(rendered, '本次输入（只读 JSON）\n' + serialized);
});

void test('S4-CONTRACT 3：工具输入契约严格拒绝未知字段、旧写入参数和非法分支', () => {
	assert.equal(validateSearchInputShape({ query: '周报' }), undefined);
	assert.equal(validateSearchInputShape({ mode: 'history', query: '周报', scope: 'workspace' }), undefined);
	assert.ok(validateSearchInputShape({ mode: 'history' }));
	assert.ok(validateSearchInputShape({ mode: 'history', query: '周报', scope: 'personal' }));
	assert.ok(validateSearchInputShape({ mode: 'history', query: '周报', id: 'M1' }));
	assert.ok(validateSearchInputShape({ mode: 'history', query: '周报', ref: 'M1' }));
	assert.equal(validateSearchInputShape({ mode: 'fast', query: '周报', limit: 20 }), undefined);
	assert.ok(validateSearchInputShape({ mode: 'fast' } as never), 'fast 缺少 query 必须拒绝');
	assert.ok(validateSearchInputShape({ mode: 'source', id: 'M1' } as never));
	assert.ok(validateSearchInputShape({ query: '周报', after: '2026-02-30' }), '非法日期必须拒绝');
	assert.ok(validateSearchInputShape({ query: '周报', after: '2026-06-10', before: '2026-06-01' }));
	assert.ok(validateSearchInputShape({ query: '周报', ref: 'U1' }), 'ref 只能与 source 同传');
	assert.equal(validateWriteInputShape({ action: 'remember', quote: '记住：周报先列风险', text: '周报先列风险' }), undefined);
	assert.ok(validateWriteInputShape({ action: 'remember', quote: '记住：周报先列风险', text: '周报先列风险', id: 'M1' } as never));
	assert.ok(validateWriteInputShape({ action: 'correct', quote: '更正', id: 'M1', text: '新结论' } as never));
	assert.equal(validateWriteInputShape({ action: 'remember', quote: '记住', text: '结论', pin: false, scope: 'personal' }), undefined);
	assert.ok(validateWriteInputShape({ action: 'forget', quote: '忘记', id: 'M1', expectedVersion: 1, scope: 'workspace' } as never));
	assert.ok(validateWriteInputShape({ action: 'undo', quote: '撤销', undo: 'u_abc', text: 'x' } as never));
});

void test('S4-CONTRACT 4：结果形状校验严格统一字段；深度输出拒绝围栏与重复键', () => {
	const okSearch = {
		status: 'ok', items: [{ id: 'M1', origin: '记忆', v: 1, scope: 'workspace', text: '周报先列风险', when: '周报', at: '2026-06-03', refs: ['src_1'] }],
		analysis: null, excerpt: null, job: null, gaps: [], truncated: false, detail: null,
	};
	assert.equal(validateSearchResultShape(okSearch), true);
	const card = okSearch.items[0]!;
	const original = { ...card, id: 'H_' + 'a'.repeat(32), origin: '用户原话', when: '聊天原话 · 用户 · 2026-06-03T12:00:00.000Z' };
	assert.equal(validateSearchResultShape({ ...okSearch, items: [card, original] }), true);
	const mixed = { ...okSearch, items: [original, card], analysis: {
		selected: [original.id, card.id], facts: [{ text: '原话与摘要相符', ids: [original.id, card.id] }],
		inferences: [], gaps: [], advice: '',
	} };
	const preview = toolResultPreview({ role: 'tool', toolName: 'SearchMemory', toolCallId: 'lookup', content: JSON.stringify(mixed) });
	const shortened = JSON.parse(preview.render(1)) as MemoryV2SearchResult;
	assert.ok(validateSearchResultShape(shortened));
	assert.deepEqual(shortened.items, [original], '缩短结果仍保留对应发言人标识与原文');
	assert.equal(shortened.analysis, null, '缺少第二条依据时移除依赖两类来源的判断');
	for (const bad of [{ ...card, origin: undefined }, { ...card, origin: '用户原话' }, { ...original, origin: '记忆' },
		{ ...original, origin: '助手原话' }, { ...original, scope: 'personal' }]) {
		assert.equal(validateSearchResultShape({ ...okSearch, items: [bad] }), false);
	}
	assert.equal(validateSearchResultShape({ ...okSearch, extra: 1 }), false);
	assert.equal(validateSearchResultShape({ ...okSearch, job: 'j1' }), false, '非 pending 不得带 job');
	assert.equal(validateSearchResultShape({ ...okSearch, status: 'empty' }), false, 'empty 不得带卡片');
	assert.equal(validateSearchResultShape({ ...okSearch, analysis: { selected: [], facts: [], inferences: [], gaps: ['缺依据'], advice: '' }, status: 'empty' }), false);
	const okWrite = { status: 'applied', id: 'M1', v: 1, undo: 'u_123', reason: '' };
	assert.equal(validateWriteResultShape(okWrite), true);
	assert.equal(validateWriteResultShape({ ...okWrite, status: 'preview' }), false, 'preview 不得携带成功凭据');
	assert.equal(validateWriteResultShape({ status: 'cancelled', id: null, v: null, undo: null, reason: '' }), true);
	assert.equal(validateWriteResultShape({ ...okWrite, extra: true }), false);
	assert.equal(parseDeepOutputRaw('```json\n{"selected":[],"facts":[],"inferences":[],"gaps":["无依据"],"advice":""}\n```').ok, false);
	assert.equal(parseDeepOutputRaw('{"selected":[],"selected":[],"facts":[],"inferences":[],"gaps":["无依据"],"advice":""}').ok, false);
	assert.equal(parseDeepOutputRaw('{"selected":[],"facts":[],"inferences":[],"gaps":["无依据"],"advice":""}').ok, true);
});

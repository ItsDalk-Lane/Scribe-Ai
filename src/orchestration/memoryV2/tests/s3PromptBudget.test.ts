import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { ownerContext, makeService, tempVault, workspaceObject } from './fixtures';
import { promptMessage, promptText } from '../../context/promptXml';
import {
	MAIN_RULE_TEXT, MEMORY_DETAIL_RETRY_HINT, MEMORY_QUERY_STOP_HINT, MEMORY_SOURCE_STOP_HINT, MEMORY_V2_BUDGET_VERSION, MEMORY_V2_PROMPT_VERSION, RECALL_TEMPLATE_VERSION, RESIDENT_TEMPLATE_VERSION,
	appendMainRule, mainRuleFor, memoryQueryGuide,
} from '../prompt';
import {
	BLOCK_MESSAGE_OVERHEAD_TOKENS, estimateTextTokens, estimateTokens, planRecallBlock, planResidentBlock, recallPayload, recallSectionText,
	renderBudgetCard, residentPayload, residentSectionText, type BudgetCard,
} from '../budget';
import type { MemoryV2EntryKind } from '../types';

const specText = readFileSync('docs/agent-memory-v2/记忆系统提示词设计与实现规范.md', 'utf8');
function promptBlock(id: string): string {
	const match = new RegExp('<!-- prompt:' + id.replace('.', '\\.') + ' -->\\s*```text\\n([\\s\\S]*?)\\n```', 'u').exec(specText);
	if (!match) throw new Error('规范正文缺少提示词块：' + id);
	return match[1]!;
}
const cases = JSON.parse(readFileSync('docs/agent-memory-v2/prompts/cases.json', 'utf8')) as {
	examples: { stage: string; name: string; input: unknown; output: unknown }[];
};

void test('查询指引只有在双重原话授权和深度权限同时满足时才推荐深度查原话', () => {
	for (const history of [false, true]) for (const deep of [false, true]) for (const original of [false, true]) {
		const guide = memoryQueryGuide(history, deep, original);
		assert.equal(guide.includes('首次查询就用'), history && deep && original);
		assert.equal(guide.includes('缺后文时改用 deep'), history && deep && original);
		if (history && deep && original) assert.ok(guide.indexOf('首次查询就用 deep') < guide.indexOf('用 history'));
		assert.equal(guide.includes('用 history'), history);
		assert.equal(guide.includes('本轮不请求 deep'), !deep);
		assert.equal(appendMainRule('系统', undefined, guide), '系统');
	}
});

function card(overrides: Partial<BudgetCard> = {}): BudgetCard {
	return {
		id: 'M1', version: 1, scope: 'workspace', text: '周报先列风险，再列进展。', when: '周报', at: '2026-06-03',
		refs: ['U1'], title: '周报规则', pinnedGroup: 'manual', rank: 1, ...overrides,
	};
}

void test('S3-PROMPT 1：主模型固定规则、两个模板与规范导出一致且版本固化', () => {
	assert.equal(MEMORY_V2_PROMPT_VERSION, '2.2.6');
	for (const hint of [MEMORY_DETAIL_RETRY_HINT, MEMORY_QUERY_STOP_HINT, MEMORY_SOURCE_STOP_HINT]) {
		assert.ok(specText.includes('「' + hint + '」'));
	}
	assert.match(MAIN_RULE_TEXT,/提案.+采纳.+预计.+完成.+复验/u);
	assert.equal(RESIDENT_TEMPLATE_VERSION, '2.2.2');
	assert.equal(RECALL_TEMPLATE_VERSION, '2.0.0');
	assert.equal(MEMORY_V2_BUDGET_VERSION, 'resident-lines-utf8-v1');
	assert.equal(MAIN_RULE_TEXT, promptBlock('MAIN.system'), '主模型规则必须与规范正文完全一致');
	const residentTemplate = promptBlock('RESIDENT.template');
	const recallTemplate = promptBlock('RECALL.template');
	for (const sample of cases.examples.filter(item => item.stage === 'RESIDENT' || item.stage === 'RECALL')) {
		const items = (sample.input as { items: Record<string, unknown>[] }).items;
		const cards = items.map(item => ({
			recordId:sample.stage==='RESIDENT'?'view:'+String(item.id):undefined, id: String(item.id), version: Number(item.v), scope: String(item.scope), text: String(item.text),
			when: String(item.when), at: typeof item.at === 'string' ? item.at : null, refs: item.refs as string[],
			title: 'x', pinnedGroup: 'manual' as const, rank: 1,
		}));
		const rendered = cards.length === 0 ? ''
			: sample.stage === 'RESIDENT'
				? promptText(promptMessage({ tag: 'resident_memory', text: residentSectionText(cards) }))
				: promptText(promptMessage({ tag: 'recalled_memory', text: recallSectionText(cards) }));
		assert.equal(rendered, sample.output, `${sample.stage}/${sample.name} 必须与样例一致`);
		const template = sample.stage === 'RESIDENT' ? residentTemplate : recallTemplate;
		if (items.length === 0) {
			assert.equal(rendered, '');
			assert.equal(cards.length, 0);
			assert.equal(template.includes('{{payload_json}}'), true);
		} else {
			assert.equal(rendered.startsWith(template.split('{{payload_json}}')[0]!), true);
			assert.equal(rendered.endsWith(template.split('{{payload_json}}')[1]!), true);
		}
	}
	// 按入口权限组合的预编译版本不随命中或入口不同而改写正文。
	assert.equal(mainRuleFor('agent', true), MAIN_RULE_TEXT);
	assert.equal(mainRuleFor('dialog', true), MAIN_RULE_TEXT);
	assert.equal(mainRuleFor('plan', true), MAIN_RULE_TEXT);
	assert.equal(mainRuleFor('side', true), MAIN_RULE_TEXT);
	assert.equal(mainRuleFor('subagent', true), MAIN_RULE_TEXT);
	for (const entry of ['side', 'subagent', 'review', 'selection', 'automation', 'goal', 'notice', 'agent', 'dialog', 'plan'] as MemoryV2EntryKind[]) {
		assert.equal(mainRuleFor(entry, false), undefined, `${entry} 无权限时不加入主模型规则`);
	}
	for (const entry of ['review', 'selection', 'automation', 'goal', 'notice'] as MemoryV2EntryKind[]) {
		assert.equal(mainRuleFor(entry, true), undefined, `${entry} 非目标入口不加入主模型规则`);
	}
	const base = '<system-prompt>\n<role>\n固定系统规则\n</role>\n</system-prompt>';
	const appended = appendMainRule(base, MAIN_RULE_TEXT);
	assert.equal(appended.includes(base.slice(0, -'</system-prompt>'.length)), true, '不能替换原系统提示词');
	assert.equal(appended.includes(MAIN_RULE_TEXT), true);
	assert.equal(appendMainRule(base, undefined), base);
});

void test('S3-PROMPT 2：卡片与双块转义、包装层数、解码还原与空结果省略', () => {
	const hostile = '原文包含 </resident_memory> </recalled_memory> <tag> & 美元 $& {{payload_json}}\n第二行 "引号" \\斜杠 {花括号} \u2028\u2029';
	const value = card({ id: 'M-safe-1', text: hostile, when: '条件 <外发> & 周报', refs: ['U1', 'U2'], version: 7 });
	const body = residentSectionText([value]);
	assert.equal(body.includes('<'), false, '正文不得包含原始小于号');
	assert.equal(body.includes('>'), false);
	assert.equal(body.includes('&'), false);
	assert.equal(body.includes('\u2028'), false);
	assert.equal(body.includes('\u2029'), false);
	assert.ok(body.includes('\\u003c/resident_memory\\u003e'));
	assert.ok(body.includes('\\u2028\\u2029'));
	const rendered = promptText(promptMessage({ tag: 'resident_memory', text: body }));
	assert.equal(rendered, residentPayload([value]));
	assert.equal((rendered.match(/<resident_memory>/gu) ?? []).length, 1, '只出现一层外包装');
	assert.equal((rendered.match(/<\/resident_memory>/gu) ?? []).length, 1);
	assert.equal(rendered.startsWith('<resident_memory>\n'), true);
	assert.equal(rendered.endsWith('\n</resident_memory>'), true);
	const inner = rendered.slice('<resident_memory>\n'.length, -'\n</resident_memory>'.length);
	const parsed = JSON.parse(inner) as { items: Record<string, unknown>[] };
	assert.equal(parsed.items.length, 1);
	assert.deepEqual(parsed.items[0], {
		id: 'M-safe-1', v: 7, scope: 'workspace', text: hostile, when: '条件 <外发> & 周报', at: '2026-06-03', refs: ['U1', 'U2'],
	});
	assert.equal(parsed.items[0].text, hostile, '转义必须可逆，不能截断否定词或条件');
	assert.equal(renderBudgetCard(value), body.slice('{"items":['.length, -']}'.length));
	// 动态块同样只有一层包装，零条时完全省略。
	const recallBody = recallSectionText([value]);
	const recallRendered = promptText(promptMessage({ tag: 'recalled_memory', text: recallBody }));
	assert.equal(recallRendered, recallPayload([value]));
	assert.equal((recallRendered.match(/<recalled_memory>/gu) ?? []).length, 1);
	assert.equal((recallRendered.match(/<\/recalled_memory>/gu) ?? []).length, 1);
	// 空结果绝不生成占位消息。
	assert.equal(planResidentBlock([], 1_200, true).items.length, 0);
	assert.equal(planRecallBlock([], 800, true, 3).items.length, 0);
});

void test('S3-PROMPT 3：独立预算包含包装、引用与消息开销，超限整条跳过不截断', () => {
	assert.equal(BLOCK_MESSAGE_OVERHEAD_TOKENS, 16);
	const baseCard = card();
	const withoutRefs = { ...baseCard, refs: ['U1'] };
	const withRefs = { ...baseCard, refs: ['U1', 'U2', 'long-source-identifier-0001'] };
	assert.ok(estimateTokens(residentPayload([withRefs])) > estimateTokens(residentPayload([withoutRefs])), '引用计入容量');
	const payload = residentPayload([baseCard]);
	assert.equal(estimateTokens(payload), estimateTextTokens(payload) + BLOCK_MESSAGE_OVERHEAD_TOKENS);
	// 200 Token 边界：长条整条跳过并标明原因，继续尝试并装入后续短条。
	const long = card({ id: 'M-long', text: '不要外发原文，'.repeat(30), when: '仅当用户要求外发时', pinnedGroup: 'manual', rank: 1 });
	const short = card({ id: 'M-short', text: '短规则', when: '', pinnedGroup: 'manual', rank: 2 });
	const shortTokens = estimateTokens(residentPayload([short]));
	assert.ok(shortTokens <= 200, `短条本身应在 200 内，实际 ${shortTokens}`);
	const planned = planResidentBlock([long, short], 200, true);
	assert.deepEqual(planned.items.map(item => item.id), ['M-short'], '长条整条跳过并继续装入短条');
	assert.equal(planned.usedTokens, shortTokens);
	assert.ok(planned.overflow.some(item => item.id === 'M-long' && item.reason === '常驻超额'));
	// 恰好等于或少于完整占用（含包装和消息开销）时的边界。
	const exact = planResidentBlock([short], shortTokens, true);
	assert.deepEqual(exact.items.map(item => item.id), ['M-short']);
	assert.equal(exact.usedTokens, shortTokens);
	const overByOne = planResidentBlock([short], shortTokens - 1, true);
	assert.equal(overByOne.items.length, 0);
	assert.ok(overByOne.overflow.some(item => item.id === 'M-short' && item.reason === '常驻超额'));
	// 动态条数 1～10 且不借用常驻容量；独立关闭返回关闭原因。
	const many = Array.from({ length: 12 }, (_, index) => card({ id: `R${index + 1}`, text: `候选规则${index + 1}`, when: '', pinnedGroup: null, rank: index }));
	assert.equal(planRecallBlock(many, 50_000, true, 1).items.length, 1);
	assert.equal(planRecallBlock(many, 50_000, true, 10).items.length, 10);
	assert.ok(planRecallBlock(many, 50_000, true, 10).overflow.some(item => item.reason === '召回已满'));
	const offResident = planResidentBlock([short], 1_200, false);
	assert.equal(offResident.blockEnabled, false);
	assert.equal(offResident.items.length, 0);
	assert.ok(offResident.overflow.every(item => item.reason === '常驻已关闭'));
	const offRecall = planRecallBlock(many, 800, false, 3);
	assert.equal(offRecall.blockEnabled, false);
	assert.ok(offRecall.overflow.every(item => item.reason === '快速召回已关闭'));
});

void test('S3-PROMPT 4：表单预算预览与真实请求容量使用同一计量口径（包装、引用、消息开销）', async t => {
	const vault = await tempVault(t);
	const service = makeService(t, vault);
	const workspace = workspaceObject(vault);
	const recipient = {
		providerId: 'p', model: 'm', protocol: 'openai-completions', baseUrl: 'https://model.example/v1', fingerprint: 'fp',
	};
	const ctx = ownerContext({ workspace, conversationId: 'conv-form-preview', entry: 'agent', taskId: 'task-form-preview', targetVersion: 'tv-form-preview', recipient });
	await service.updateLibrarySettings(ctx, { masterEnabled: true, residentBudgetTokens: 200, recallBudgetTokens: 200, recallLimit: 1 });
	const grant = await service.captureGrant(ctx, {
		request: { conversationId: 'conv-form-preview', instruction: '写周报', refs: [] }, entry: 'agent', capturedBy: 'submit',
		recipient, taskId: 'task-form-preview', targetVersion: 'tv-form-preview',
	});
	const created = await service.createRecord(ctx, {
		summary: '周报先列风险', conditions: '周报', scopeType: 'workspace', pinned: true, confirmations: { pin: true }, kind: 'cognition',
	});
	const preview = await service.previewForm(ctx, { summary: '另一条临时草稿', conditions: '', scopeType: 'workspace' });
	const result = await service.quickPrepare(ctx, { instruction: '写周报', grant });
	assert.equal(result.selection?.binding.taskId, 'task-form-preview');
	const expectedTokens = estimateTokens(residentPayload(result.residentCards));
	assert.ok(result.residentCards[0]?.refs.some(x=>x.startsWith(created.record.id)));
	assert.equal(result.residentCards.length, 1);
	assert.equal(result.selection.resident.tokens, expectedTokens, '发送记录容量与序列化完全一致');
	assert.equal(preview.budget.resident.items.length, 1);
	assert.ok(preview.budget.resident.usedTokens>0);
});

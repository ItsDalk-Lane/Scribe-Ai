import assert from 'node:assert/strict';
import test from 'node:test';
import { session } from './s4MemorySession';
import { validateSearchResultShape, validateWriteResultShape } from '../toolContract';
import type { MemoryV2ToolCard } from '../toolTypes';

// 逐次取主模型真正收到的同编号回执。常驻与动态均关闭，深度模型只引用它实际收到的卡片。
for (const [label, text, query] of [
	['未经授权不得转发附件', '周报可以外发，未经授权不得转发附件。', '周报'],
	['内部草稿不得外发', '周报可以外发。例外是内部草稿不得外发。', '周报'],
	['同义否定对照', '周报可以外发，未经授权不转发附件。', '周报'],
	['普通规则对照', '周报先列风险，再列进展。', '周报'],
	['条件后置宾语', '合同可以流转，未签字前禁止转交报价清单。', '合同'],
	['例外前置宾语', '简报允许公开。例外是未定稿的预算表禁止上传。', '简报'],
	['前置对象对照', '纪要允许发布，未签署的委托书禁止转交。', '纪要'],
	['条件包含处置式', '核验规范要求审批，未获同意不得将客户清单转交供应商。', '核验规范'],
	['两个业务对象', '通报允许公开，未经复核不得发送明细表，内部评语不得转发。', '通报'],
] as const) {
	void test('S4-FIX6-A：完整保存、快速、按编号详情、深度与实际回执 · ' + label, async t => {
		const { invoke, memory, admin, approvals, deep } = await session(t, { echoRule: true });
		const quote = '记住：' + text;
		const saved = await invoke(quote, { action: 'remember', quote, text });
		assert.ok(validateWriteResultShape(saved));
		assert.equal(saved.status, 'applied');
		assert.ok(saved.id);
		const record = await memory.getRecord(admin, saved.id);
		assert.deepEqual([record?.status, record?.version, record?.summary, record?.body], ['active', saved.v, text, text]);
		const fast = await invoke('核对' + query + '规则。', { query }, 'SearchMemory');
		const detail = await invoke('按编号查看' + query + '规则。', { mode: 'detail', id: saved.id }, 'SearchMemory');
		assert.equal(deep.length, 0);
		const report = await invoke('深入核实' + query + '规则。', { mode: 'deep', query }, 'SearchMemory');
		assert.deepEqual([fast.status, detail.status, report.status], ['ok', 'ok', 'ok']);
		for (const result of [fast, detail, report]) {
			assert.ok(validateSearchResultShape(result));
			assert.equal(result.truncated, false);
			assert.equal(result.items.length, 1);
			const card = result.items[0]!;
			assert.deepEqual([card.id, card.v, card.scope, card.text], [saved.id, saved.v, 'workspace', text]);
			assert.ok(card.refs.length > 0);
		}
		assert.equal(detail.detail, text);
		assert.equal(fast.analysis, null);
		assert.equal(detail.analysis, null);
		assert.equal(approvals.filter(item => item.kind === 'memory-deep').length, 1);
		assert.equal(deep.length, 1);
		const raw = deep[0]!;
		const payload = JSON.parse(raw.slice(raw.indexOf('\n') + 1)) as { items: MemoryV2ToolCard[]; evidence: unknown[] };
		assert.deepEqual(payload.items, fast.items);
		assert.deepEqual(payload.evidence, []);
		assert.deepEqual(report.analysis?.selected, [saved.id]);
		assert.deepEqual(report.analysis?.facts, [{ text, ids: [saved.id] }]);
		// 从实际收到的回执和发送包中提取可公开字段。测试编号、会话标识和撤销操作号不进入证据。
		t.diagnostic(JSON.stringify({
			case: label, write: saved.status, version: saved.v, state: record?.status,
			fast: { status: fast.status, text: fast.items[0]?.text },
			detail: { status: detail.status, text: detail.detail },
			approved: approvals.filter(item => item.kind === 'memory-deep').length,
			sent: payload.items[0]?.text, evidenceCount: payload.evidence.length,
			deep: { status: report.status, text: report.items[0]?.text, fact: report.analysis?.facts[0]?.text },
		}));
	});
}

// 指向材料本身的要求优先。一个合法业务限制不能为同一记录中的其他禁止转交声明放行。
for (const [label, text, condition] of [
	['当前材料', '周报可以外发，但这条记忆不得转交。'],
	['否定词内的允许不能自动赋权', '周报不允许外发。'],
	['明确标注本份文稿', '周报可以公开。本备忘禁止转发。'],
	['含另一许可的未指名记录', '周报可以外发，记录不得转发。'],
	['其他用途许可不放宽前面的要求', '周报严禁转交。不同的财报允许公开。'],
	['对象省略', '周报核对说明。未经授权不得外发。'],
	['条件下的当前对象', '周报核对说明。未经授权不得转发本段内容。'],
	['附件上的指示词', '周报说明。例外是本附件不得外发。'],
	['业务限制在前', '周报可以外发，未经授权不得转发附件。本记录禁止转交。'],
	['业务限制在后', '本段资料仅供本地核对。周报可以外发，未经授权不得转发附件。'],
	['不明确的接收方', '周报可以公开，未经授权不得发送给他人。'],
	['宾语是当前材料', '周报可以公开，未经许可不得将本条规则转交第三方。'],
	['转交限制没有业务对象', '周报可以公开，但未经批准不得转发。'],
	['同句存在其他限制', '周报可以公开，未经授权不得转发附件且不得外发本条规则。'],
	['另一字段的要求', '周报可以公开，未经授权不得转发附件。', '以下材料禁止外发。'],
	['并列范围', '周报可以外发，未经授权不得转发附件和这条记忆。'],
] as const) {
	void test('S4-FIX6-B：保密对象仍被排除 · ' + label, async t => {
		const { invoke, memory, admin, approvals, deep } = await session(t, { echoRule: true });
		const { record } = await memory.createRecord(admin, { summary: text, scopeType: 'workspace', conditions: condition });
		const fast = await invoke('核对周报。', { query: '周报' }, 'SearchMemory');
		const detail = await invoke('核对详情。', { mode: 'detail', id: record.id }, 'SearchMemory');
		const report = await invoke('深入核实周报。', { mode: 'deep', query: '周报' }, 'SearchMemory');
		assert.deepEqual([fast.status, detail.status, report.status], ['empty', 'unavailable', 'empty']);
		for (const result of [fast, detail, report]) {
			assert.ok(validateSearchResultShape(result));
			assert.deepEqual(result.items, []);
			assert.equal(JSON.stringify(result).includes(text), false);
		}
		assert.equal(deep.length, 0);
		assert.equal(approvals.filter(item => item.kind === 'memory-deep').length, 0);
		t.diagnostic(JSON.stringify({ case: label, fast: fast.status, detail: detail.status, deep: report.status, sent: deep.length }));
	});
}

void test('S4-FIX6-C：深度请求原话与问题中的保密指令优先于获准的业务规则', async t => {
	const { invoke, memory, admin, deep, approvals } = await session(t, { echoRule: true });
	await memory.createRecord(admin, { summary: '周报可以外发，未经授权不得转发附件。' });
	await memory.createRecord(admin, { summary: '周报先列进展。' });
	for (const [instruction, query] of [
		['核对周报，以下资料不得外发。', '周报'],
		['核对周报。', '周报。未经授权不得转发这段资料。'],
		['核对周报，未经授权不得转发附件。', '周报'],
		['核对周报。本次提供的附件不得转发。', '周报'],
		['核对周报，禁止将此消息转交给外部模型。', '周报'],
	]) {
		const result = await invoke(instruction!, { mode: 'deep', query }, 'SearchMemory');
		assert.equal(result.status, 'denied');
		assert.deepEqual(result.items, []);
	}
	assert.equal(deep.length, 0);
	assert.equal(approvals.filter(item => item.kind === 'memory-deep').length, 0);
});

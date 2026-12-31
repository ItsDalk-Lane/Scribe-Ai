import assert from 'node:assert/strict';
import test from 'node:test';
import { ADDRESS, BELIEF, harness3, payloadOf } from './s5Fix3Harness';
import { seedOldTask } from './s5Fix2Harness';
import { json, result, rows, task } from './s5Fix3CoreHelpers';
import { messagesFor } from './s5Fix5GroundHarness';
import { DREAM_SYSTEM_PROMPT, EXTRACT_SYSTEM_PROMPT, RECONCILE_SYSTEM_PROMPT, type BackgroundCard, type BackgroundEvidence } from '../backgroundContract';

const query = '查看归档状态';
const done = '完成周报归档。';
const checked = '归档检查完成。';
const observed = '归档检查完成，已完成周报归档。';
const denied = '归档检查完成，未完成周报归档。';
const example = '归档检查完成，示例标题：完成周报归档。';
const prerequisite = '归档检查完成，完成周报归档后再通知。';
const firstBatch = '批量归档前校验清单，发现缺页，补齐后复验通过。';
const secondBatch = '批量归档前校验清单，补齐漏项后复验通过。';
const cases: [string, string, string, string, string, string, boolean, boolean][] = [
	['示例文字并非证据', query, example, example, checked, done, false, false],
	['前置条件并非结果', query, prerequisite, prerequisite, checked, done, false, false],
	['正式归档样例', '批量归档', firstBatch, secondBatch, '归档前先校验清单。', '两次归档都在校验清单后补齐了缺项。', false, true],
	['两个未完成', query, denied, denied, checked, done, false, false],
	['两个尚需完成', query, '归档检查完成，尚需完成周报归档。', '归档检查完成，尚需完成周报归档。', checked, done, false, false],
	['一正一反', query, observed, denied, checked, done, false, false],
	['查询只证明现状', query, observed, observed, checked, done, false, true],
	['查询动作本身', query, denied, observed, checked, '查看归档状态。', true, true],
	['只证明已完成检查', query, denied, denied, checked, checked, true, true],
	['真实业务动作及结果', '执行周报归档', '归档检查完成，已完成周报归档。', '归档检查完成，完成周报归档。', done, done, true, true],
	['执行已返回但结果为否', '执行周报归档', denied, denied, checked, done, false, false],
	['被忽略的数字差异', 'npm test', '19 tests passed', '19 tests passed', '运行 npm test，19 tests passed。', '9 tests passed。', false, false],
];
for (const change of ['，操作已回滚。', '。最终状态：未完成。', '。但实际上并没有完成。', '，月报尚未完成。']) {
	const proof = '归档检查完成，已完成周报归档' + change;
	const confirmed = change.includes('月报');
	cases.push(['S5-FIX6 查询' + change, query, proof, proof, checked, done, false, confirmed],
		['S5-FIX6 实际操作' + change, '执行周报归档', proof, proof, done, done, confirmed, confirmed]);
}
for (const [label, command, first, second, summary, text, method, pattern] of cases) {
	for (const type of ['method', 'pattern']) void test('S5-FIX5-E 两个独立任务实际整理 ' + label + ' ' + type, async t => {
		const when = command === '批量归档' ? command : command === 'npm test' ? '验证测试' : command === query ? '归档检查' : '周报归档';
		const seen: BackgroundEvidence[][] = [];
		const h = await harness3(t, { consolidate: true, send: async req => {
			await req.onDispatch!(ADDRESS, 0);
			if (req.system !== DREAM_SYSTEM_PROMPT) return result(req);
			const { items, evidence } = payloadOf(req) as { items: BackgroundCard[]; evidence: BackgroundEvidence[] };
			seen.push(evidence);
			return json({ proposals: [{ type, ids: items.map(i => i.id), refs: evidence.map(e => e.id), text, when }] });
		} });
		for (const [id, receipt] of [['first', first], ['second', second]] as const) {
			const taskId = 't-' + id;
			const instruction = '请处理' + id + '的核实任务。';
			await seedOldTask(h, id, taskId, instruction, { messages: messagesFor(instruction, command, receipt) });
			const source = await h.service.createSource(h.ctx, { kind: 'receipt', conversationId: id, taskId, callId: 'call-1' });
			const { record } = await h.service.createRecord(h.ctx, { scopeType: 'workspace', kind: 'episode', summary,
				topic:'验证测试',subject: '核实' + id, conditions: when, evidenceKind: 'verified', sourceIds: [source.id] });
			assert.deepEqual([record.status, record.evidenceKind], ['active', 'verified']);
		}
		await h.service.backgroundEnqueueConsolidation(h.ctx, { scopeType: 'workspace' });
		await h.service.backgroundDrain();
		assert.equal(seen.length, 1);
		const packet = seen[0]!;
		assert.equal(new Set(packet.map(e => e.id)).size, 2);
		assert.deepEqual(packet.filter(e => e.kind === 'verified').map(e => e.text).sort(), [first, second].sort());
		const jobs = await h.service.backgroundListJobs(h.ctx);
		assert.ok(jobs.some(j => j.kind === 'dream' && j.status === 'success'));
		const proposals = await rows(h, "SELECT kind FROM derived_items WHERE status='valid' AND kind LIKE 'consolidation-%'");
		const allowed = type === 'method' ? method : pattern;
		assert.deepEqual(proposals.map(p => p.kind), allowed ? ['consolidation-' + type] : []);
	});
}

for (const type of ['method', 'pattern']) for (const accurate of [true, false]) {
	void test('S5-FIX5-E 两次自动提取再整理 ' + type + (accurate ? '有对应结论' : '无关结论'), async t => {
		let extracted = 0;
		let seen: BackgroundEvidence[] = [];
		const h = await harness3(t, { consolidate: true, send: async req => {
			await req.onDispatch!(ADDRESS, 0);
			if (req.system === EXTRACT_SYSTEM_PROMPT) {
				const summary = ++extracted === 1 ? '运行 npm test，9 tests passed。' : '执行 npm test，9 tests passed。';
				return json({ candidates: [{ ...BELIEF, kind: 'method', summary, subject: '测试', topic: '测试', when: '验证测试',
					refs: ['V1'], steps: ['npm test'], quote: '', result: '9 tests passed' }] });
			}
			if (req.system === RECONCILE_SYSTEM_PROMPT) {
				const { current } = payloadOf(req) as { current: BackgroundCard[] };
				const { id, v } = current[0]!;
				return json({ action: 'parallel', target: { id, v }, refs: ['V1'], reason: '独立任务成功验证。' });
			}
			if (req.system !== DREAM_SYSTEM_PROMPT) return result(req);
			const { items, evidence } = payloadOf(req) as { items: BackgroundCard[]; evidence: BackgroundEvidence[] };
			seen = evidence;
			const text = accurate ? '执行 npm test，9 tests passed。' : '完成周报归档。';
			return json({ proposals: [{ type, ids: items.map(i => i.id), refs: evidence.map(e => e.id), text, when: '验证测试' }] });
		} });
		await task(h, 'one', '请运行第一项 npm test。');
		await task(h, 'two', '请运行另一项 npm test。');
		await h.service.backgroundDrain();
		await h.service.backgroundEnqueueConsolidation(h.ctx,{scopeType:'workspace'});
		await h.service.backgroundDrain();
		const records = await h.service.listRecords(h.ctx, { status: 'active' });
		assert.deepEqual(records.map(r => r.evidenceKind), ['verified', 'verified']);
		assert.deepEqual([extracted, seen.length, seen.filter(e => e.kind === 'verified').length], [2, 2, 2]);
		const derived = await rows(h, "SELECT kind FROM derived_items WHERE status='valid' AND kind LIKE 'consolidation-%'");
		assert.deepEqual(derived.map(d => d.kind), accurate ? ['consolidation-' + type] : []);
	});
}

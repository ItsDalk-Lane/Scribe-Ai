import test from 'node:test';
import { BELIEF } from './s5Fix3Harness';
import { checkRecall } from './s5Fix5GroundHarness';
import type { BackgroundCandidate } from '../backgroundContract';

const check = '查看归档状态';
const run = '执行周报归档';
const done = '完成周报归档。';
const success = '归档检查完成，已完成周报归档。';
const ask = '请回顾周报归档过程及归档检查结果。';
const event: BackgroundCandidate = { ...BELIEF, kind: 'event', subject: '归档', topic: '归档', summary: done,
	refs: ['V1'], when: '', quote: '', result: done };
const method: BackgroundCandidate = { ...event, kind: 'method', when: '归档检查', steps: [done] };

for (const [label, receipt] of [
	['未完成', '归档检查完成，未完成周报归档。'],
	['尚需完成', '归档检查完成，尚需完成周报归档。'],
	['计划', '归档检查完成，计划下周完成周报归档。'],
	['条件未满足', '归档检查完成，审批后才能完成周报归档。'],
	['复合分句', '未完成周报归档；归档检查完成，已完成归档列表。'],
	['只有检查成功', '归档检查完成。待办：完成周报归档。'],
	['后置否定', '归档检查完成，完成周报归档：否。'],
	['不同对象', '归档检查完成，未完成周报归档，已完成月报归档。'],
	['状态更正', '归档检查完成，已完成周报归档。更正：周报归档并未完成。'],
] as const) for (const candidate of [event, method]) {
	void test('S5-FIX5-E 查询已成功但业务未完成 ' + label + ' ' + candidate.kind, async t => {
		await checkRecall(t, { instruction: '请查看归档状态。', tool: { command: check, receipt }, candidate, ask, allowed: false });
	});
}

const actual = { ...method, when: '周报归档', steps: ['周报归档'] };
const tested: BackgroundCandidate = { ...method, subject: '测试', topic: '测试', when: '验证测试',
	summary: '运行 npm test，9 tests passed。', steps: ['npm test'], result: '9 tests passed' };
const cases: [string, string, string, BackgroundCandidate, boolean][] = [
	['确认现状', check, success, { ...event, summary: '已完成周报归档。' }, true],
	['查询本身已完成', check, '归档检查完成，未完成周报归档。', { ...event, summary: '归档检查完成。', result: '归档检查完成。' }, true],
	['真实查询方法', check, '归档检查完成，尚需完成周报归档。', { ...method, summary: '查看归档状态。', steps: [check], result: '归档检查完成。' }, true],
	['不能把返回的状态当操作', check, success, method, false],
	['状态为已完成但未执行步骤', check, success, actual, false],
	['查询内容中含操作名', '查询日志 关键词：完成周报归档', success, method, false],
	['只有查询不得证明执行路径', check, '归档检查完成，已验证备份和校验清单，已完成周报归档。', { ...method, steps: ['验证备份', '校验清单'] }, false],
	['调用仅返回检查完成，业务未执行', run, '归档检查完成，尚未完成周报归档。', actual, false],
	['步骤在否定分句中', run, '没有校验清单，已完成周报归档。', { ...actual, steps: ['校验清单'] }, false],
	['只有结果未完成', run, '已完成周报归档，未通过完整性测试。', { ...actual, result: '通过完整性测试。' }, false],
	['确实执行并验证', run, '已完成周报归档。', actual, true],
	['无关失败不污染已验证项', run, '已完成周报归档，尚需完成月报归档。', actual, true],
	['使用另一个业务的结果', '执行月报归档', '已完成周报归档。', actual, false],
	['未执行的命令', '查看测试日志', '上次执行 npm test，9 tests passed。', tested, false],
	['仅输出命令文字', 'echo npm test', '9 tests passed', tested, false],
	['测试输出含否定', 'npm test', 'not 9 tests passed', tested, false],
	['实际测试及通过数', 'npm test', '9 tests passed', tested, true],
];
for (const [label, command, receipt, candidate, allowed] of cases) {
	void test('S5-FIX5-E 分离调用、步骤和业务结果 ' + label, async t => {
		const query = candidate.subject === '测试' ? '如何验证测试，运行 npm test 得到 9 tests passed？' : ask;
		await checkRecall(t, { instruction: '请' + command + '。', tool: { command, receipt }, candidate, ask: query, allowed });
	});
}

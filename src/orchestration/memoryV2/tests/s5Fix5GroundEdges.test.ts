import test from 'node:test';
import { BELIEF } from './s5Fix3Harness';
import { checkRecall } from './s5Fix5GroundHarness';
import type { BackgroundCandidate } from '../backgroundContract';

const reports: [string, string, string, string, boolean, string?][] = [
	['明确日期与谓语分开', '我在2024年1月2日，完成周报归档。', '周报', '完成周报归档', true, '2024-01-02'],
	['引文替换日期', '我在2024年1月2日完成周报归档。', '周报', '在2024年1月3日完成周报归档', false],
	['否定与完成不是同一事项', '我没有提交初稿；我昨天已经提交了周报。', '周报', '提交周报', true, '2026-06-02'],
	['同一动作出现两次相互矛盾', '我已提交周报。实际上我未提交周报。', '周报', '提交周报', false],
	['条件中的完成', '如果我已提交周报，请汇总。', '周报', '提交周报', false],
	['真实申请', '我已提交周报发布申请。', '周报', '提交周报发布申请', true],
	['需求是对象', '我昨天完成需求分析。', '需求', '完成需求分析', true, '2026-06-02'],
	['未来时间和真日期分开', '明天需完成评审。我在2024年2月29日提交周报。', '周报', '提交周报', true, '2024-02-29'],
	['命令有明确日期', '请务必在2024年1月2日提交周报。', '周报', '提交周报', false],
];
for (const [label, instruction, subject, claim, allowed, date] of reports) void test('S5-FIX5-C 自述边界 ' + label, async t => {
	const quote = instruction.split(/[；。]/u).find(p => p.includes(subject))!;
	await checkRecall(t, { instruction, date, allowed, ask: '请回顾周报提交与发布申请、需求分析及归档的进展。',
		candidate: { ...BELIEF, kind: 'event', subject, topic: subject, summary: '用户报告已' + claim + '。', quote, when: '' } });
});

const testEvent: BackgroundCandidate = { ...BELIEF, subject: '测试', topic: '测试', kind: 'event', refs: ['V1'], quote: '',
	summary: '运行 npm test，9 tests passed。', when: '', result: '9 tests passed' };
const archive: BackgroundCandidate = { ...testEvent, subject: '归档', topic: '归档', summary: '已完成周报归档。', result: '完成周报归档。' };
const toolCases: [string, string, string, BackgroundCandidate, boolean][] = [
	['完整调用与数字结果', 'npm test', '9 tests passed', testEvent, true],
	['数字仅共享后缀', 'npm test', '19 tests passed', testEvent, false],
	['一个回执中有执行通过和未开始', 'npm test', '9 tests passed, 3 tests pending', testEvent, true],
	['检查完成和业务待办不共享状态', '查看归档状态', '待办：完成周报归档，归档检查完成。', archive, false],
	['未完成在前的另一件事', '查看归档状态', '月报仍未完成，已完成周报归档。', archive, true],
	['未完成及真实检查', '查看归档状态', '周报归档尚未完成，归档检查完成。', { ...archive, summary: '归档检查完成。', result: '归档检查完成。' }, true],
	['真实检查后附未完成', '查看归档状态', '归档检查完成但尚未完成周报归档。', { ...archive, summary: '归档检查完成。', result: '归档检查完成。' }, true],
	['状态有否定后缀', '查看归档状态', '状态：完成周报归档（未执行）', archive, false],
	['回执引用另一个命令', '查看归档状态', '历史命令：完成周报归档。', archive, false],
	['回执有未执行步骤', '执行周报归档', '未校验清单，已完成周报归档。', { ...archive, kind: 'method', steps: ['校验清单'], when: '周报归档' }, false],
	['回执文本里的步骤不等于本次操作', '读取周报归档日志', '已完成周报归档。', { ...archive, kind: 'method', steps: ['完成周报归档'], when: '周报归档' }, false],
	['仅通用条件与不相干动作相同', '执行月报归档', '已完成周报归档。', { ...archive, kind: 'method', steps: ['完成周报归档'], when: '归档' }, false],
];
for (const [label, command, receipt, candidate, allowed] of toolCases) void test('S5-FIX5-E 工具边界 ' + label, async t => {
	await checkRecall(t, { instruction: '请' + command + '。', tool: { command, receipt }, candidate, allowed,
		ask: candidate.subject === '测试' ? '请确认测试的 npm test 实际结果。' : '请核对周报归档与归档检查的实际结果。' });
});

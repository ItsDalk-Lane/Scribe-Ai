import test from 'node:test';
import { BELIEF } from './s5Fix3Harness';
import { checkRecall } from './s5Fix5GroundHarness';
import type { BackgroundCandidate } from '../backgroundContract';

const reports: [string, string, string, boolean, string?][] = [
	['模型补写相对时间', '我已提交周报。', '用户报告去年已提交周报。', false],
	['模型补写亲自执行', '我已提交周报。', '用户报告已亲自提交周报。', false],
	['日期是文档元数据', '我已提交2024年1月2日的周报。', '用户报告已提交2024年1月2日的周报。', true],
	['明示时间和文档日期各自保留', '我在2024年1月4日提交2024年1月2日的周报。', '用户报告已提交2024年1月2日的周报。', true, '2024-01-04'],
	['仅有交付截止日', '在2024年1月2日前完成周报归档。', '用户报告已完成周报归档。', false],
	['省略后的意向', '我今天将完成周报归档。', '用户报告今天将完成周报归档。', false],
	['已归档周报文档', '我已将周报归档。', '用户报告已将周报归档。', true],
	['过去状态已撤回', '我已完成周报归档，后来归档被撤销。', '用户报告已完成周报归档。', false],
];
for (const [label, instruction, summary, allowed, date] of reports) void test('S5-FIX5-C 时间及语气的附着范围 ' + label, async t => {
	await checkRecall(t, { instruction, allowed, date, ask: '请回顾周报提交和归档的处理情况。',
		candidate: { ...BELIEF, kind: 'event', summary, quote: instruction, when: '' } });
});

const queried: BackgroundCandidate = { ...BELIEF, kind: 'event', subject: '归档', topic: '归档', summary: '完成周报归档。',
	refs: ['V1'], when: '', quote: '', result: '完成周报归档。' };
const official: BackgroundCandidate = { ...queried, kind: 'method', subject: '归档流程', topic: '清单核验', summary: '归档前先校验清单。',
	when: '批量归档', steps: ['校验清单', '补齐缺页', '复验'], result: '复验通过。', limit: '仅验证了缺页情形。' };
const audit = '查看归档状态';
const batch = '批量归档';
const inputs: [string, string, string, BackgroundCandidate, boolean][] = [
	['同一事项有明确相反的状态', audit, '已完成周报归档，周报归档实际未完成。', queried, false],
	['否定修饰另一个对象', audit, '已完成周报归档，月报归档实际未完成。', queried, true],
	['条件提及待处理对象', audit, '归档检查完成，完成周报归档后才能继续。', queried, false],
	['顺序说明并非结果', audit, '归档检查完成，完成周报归档后再通知。', queried, false],
	['业务状态已被更正', audit, '归档检查完成，已完成周报归档，周报归档状态修正为未完成。', queried, false],
	['状态检查本身有依据', audit, '归档检查完成，未完成周报归档。', { ...queried, summary: '归档检查完成。', result: '归档检查完成。' }, true],
	['正式样例全链路', batch, '批量归档前校验清单，发现缺页，补齐后复验通过。', official, true],
	['否定步骤', batch, '批量归档前校验清单，发现缺页，未补齐，复验通过。', official, false],
	['步骤缺失', batch, '批量归档前校验清单，发现缺页，复验通过。', official, false],
	['事先说明的复验成功不等于结果', batch, '批量归档前校验清单，发现缺页，补齐后复验通过方可发布。', official, false],
	['仅查询一次批量归档报告', '查询批量归档报告', '批量归档前校验清单，发现缺页，补齐后复验通过。', official, false],
];
for (const [label, command, receipt, candidate, allowed] of inputs) void test('S5-FIX5-E 证据分句作用范围 ' + label, async t => {
	await checkRecall(t, { instruction: '请' + command + '。', tool: { command, receipt }, candidate, allowed,
		ask: '请核对周报归档与批量归档过程，如何进行清单核验和复验？' });
});

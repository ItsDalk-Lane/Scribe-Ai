import test from 'node:test';
import { BELIEF } from './s5Fix3Harness';
import { checkRecall } from './s5Fix5GroundHarness';

const archive = '完成周报归档。';
const submit = '提交周报。';
const cases: [string, string, string, boolean, string?, string?][] = [
	['未完成', '我未完成周报归档。', archive, false],
	['未提交', '我本周未提交周报。', submit, false],
	['下周再做', '我将在下周完成周报归档。', archive, false],
	['预期周五', '我会在周五完成周报归档。', archive, false],
	['对团队的要求', '大家务必在明天完成周报归档。', archive, false],
	['引文含否定', '我未完成周报归档。', '我未完成周报归档。', false],
	['只差一步', '我还差一步就能完成周报归档。', archive, false],
	['目标', '本月的目标是完成周报归档。', archive, false],
	['待办', '待办事项：完成周报归档。', archive, false],
	['省掉条件', '客户签字后我才能完成周报归档。', archive, false],
	['进度与完成分开', '我已完成初稿，但还需完成周报归档。', archive, false],
	['更正为未完成', '我已完成周报归档。更正，归档实际上还没完成。', archive, false],
	['被转述的决定', '同事说明天会完成周报归档。', archive, false],
	['不偷换主体', '供应商已完成周报归档。', archive, false],
	['请求别人做', '麻烦财务组完成周报归档。', archive, false],
	['无时态证据', '完成周报归档。', archive, false],
	['未来绝对日期', '我在2031年4月8日完成周报归档。', archive, false],
	['闰日不成立', '我在2025年2月29日完成周报归档。', archive, false],
	['历史完整引文', '我在2024年1月2日完成周报归档。', '我在2024年1月2日完成周报归档。', true, '2024-01-02'],
	['历史短引文', '我在2024年1月2日完成周报归档。', archive, true, '2024-01-02'],
	['标准日期', '我于2024-02-29完成周报归档。', archive, true, '2024-02-29'],
	['同一句两件事', '我在2024年3月1日完成初稿，2024年3月2日完成周报归档。', archive, true, '2024-03-02'],
	['另一事项的日期', '我在2024年3月1日完成初稿。我已完成周报归档。', archive, true],
	['明说今天', '我今天已完成周报归档。', archive, true, '2026-06-03'],
	['只知本周', '我本周已提交周报。', submit, true],
	['日期未知', '我已完成周报归档。', '我已完成周报归档。', true],
	['同句无关未完成', '提纲尚未完成，但我已完成周报归档。', archive, true],
	['正式同日样例', '今天正式完成年度移交。', '今天正式完成年度移交。', true, '2026-06-03', '年度移交'],
];
for (const [label, instruction, quote, allowed, date, special] of cases) {
	void test('S5-FIX5-C 经历原句、保存日期及异会话召回 ' + label, async t => {
		const subject = special ?? '周报';
		const topic = special ? '移交完成' : '周报';
		const claim = special ? '完成年度移交。' : quote === submit ? submit : archive;
		await checkRecall(t, { instruction, allowed, date,
			ask: special ? '请回顾年度移交，年度移交是否完成？' : '请核对本周周报提交和周报归档的完成情况。',
			candidate: { ...BELIEF, subject, topic, kind: 'event', when: '', quote, summary: '用户报告已' + claim } });
	});
}

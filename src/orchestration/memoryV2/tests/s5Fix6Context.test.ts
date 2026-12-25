import test from 'node:test';
import { BELIEF } from './s5Fix3Harness';
import { checkRecall } from './s5Fix5GroundHarness';
import type { BackgroundCandidate } from '../backgroundContract';

const ask = '请回顾周报归档过程及归档检查结果。';
const command = '执行周报归档';
const done = '完成周报归档。';
const event: BackgroundCandidate = { ...BELIEF, kind: 'event', subject: '归档', topic: '归档', summary: done,
	refs: ['V1'], when: '', quote: '', result: done };
const method: BackgroundCandidate = { ...event, kind: 'method', when: '周报归档', steps: ['周报归档'] };
export const finalStates = [
	'，操作已回滚。', '。最终状态：未完成。', '。但实际上并没有完成。', '。本次操作已被撤销。',
	'。最终状态待确认。', '。核实后发现该操作失败。', '。Result: rolled back.', '。实际并未成功。',
];
for (const state of [...finalStates, '，月报尚未完成。', '。']) {
	for (const operation of [command, '查看归档状态']) for (const candidate of [event, method]) {
		void test('S5-FIX6 回执终态 ' + operation + ' ' + candidate.kind + state, async t => {
			const receipt = '归档检查完成，已完成周报归档' + state;
			await checkRecall(t, { instruction: '请' + operation + '。', tool: { command: operation, receipt }, candidate, ask,
				allowed: !finalStates.includes(state) && (operation === command || candidate === event) });
		});
	}
}

const withdrawn = ['，实际上我还没完成。', '。后来核实，这件事并未完成。', '，但现在确认这件事尚未完成。',
	'。上一句是客户的原话。', '，这只是例句。', '，那只是个假设。', '。这是别人的话。', '。前面说的并不属实。',
	'。其实并没有。', '。但刚才发现实际没做完。', '，最后又撤销了。', '。我说的是同事的经历。'];
for (const tail of [...withdrawn, '。', '，但我还没完成月报。', '，月报尚未完成。']) {
	void test('S5-FIX6 后文自述 ' + tail, async t => {
		await checkRecall(t, { instruction: '我已完成周报归档' + tail, allowed: !withdrawn.includes(tail), ask,
			candidate: { ...BELIEF, kind: 'event', when: '', quote: '完成周报归档', summary: '用户报告已' + done } });
	});
}
for (const tail of ['上一句是客户的原话。', '这是同事的要求。', '这只是个例子。', '这不是我的偏好。', '']) {
	void test('S5-FIX6 偏好归属 ' + (tail || '本人'), async t => {
		await checkRecall(t, { instruction: BELIEF.quote + tail, allowed: !tail, ask: '周报风险和进展如何排序？',
			candidate: { ...BELIEF, kind: 'belief' } });
	});
}

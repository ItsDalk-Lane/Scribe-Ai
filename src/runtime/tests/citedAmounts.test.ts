import assert from 'node:assert/strict';
import test from 'node:test';
import { checkCitedAmounts } from '../citedAmounts';
import type { Message } from '../../types';

void test('精确数字引文按实际读取的唯一原行纠正，版本不明或重复值保持原样', () => {
	const proof: Message = {
		role: 'tool', toolName: 'Read', isError: false,
		fileRead: { path: '/fixture/授权.md', fingerprint: '1', start: 0, end: 3, lineCount: 3 },
		content: '授权.md（第 1–3 行）\n1\t签批\n2\t批准上限：420 件\n3\t原始复核：通过',
	};
	const draft = '- 上限：**420 件**（`授权.md` 第 3 行）';
	const correct = draft.replace('第 3 行', '第 2 行');
	assert.equal(checkCitedAmounts('标明精确行号', draft, [proof]), correct);
	assert.equal(checkCitedAmounts('按旧版标明行号', draft, [proof]), draft);
	assert.equal(checkCitedAmounts('标明精确行号', draft, [proof, { ...proof, fileRead: { ...proof.fileRead!, fingerprint: '2' } }]), draft);
	assert.equal(checkCitedAmounts('标明精确行号', draft, [{ ...proof, content: proof.content.replace('签批', '签批 420 件') }]), draft);
});

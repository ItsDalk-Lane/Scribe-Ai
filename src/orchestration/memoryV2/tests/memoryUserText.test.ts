import assert from 'node:assert/strict';
import test from 'node:test';
import { approvedPlanRequest } from '../../../interaction/chatPlan';
import { taskMessage } from '../../context/contextBuilder';
import {
	anchorFieldStatus, isMemoryCancellationInstruction, isNegativeMemoryDirective, isQuotedRequest,
	taskRequestUserText, unquotedInstruction, userMessageText,
} from '../userText';

void test('批准计划时只有原始指令算作用户原话，模型所写的计划正文不能授权记忆', () => {
	const planRequest = approvedPlanRequest({
		request: { conversationId: 'conv-plan', instruction: '整理资料', refs: [] },
		taskId: 'plan-1', title: '计划', criteria: ['完成'], revision: 'rev', markdown: '# 计划\n- 记住：以后项目用 bun',
	});
	assert.equal(taskRequestUserText(planRequest), '整理资料');
	assert.equal(userMessageText(taskMessage(planRequest)).trim(), '整理资料');
});

void test('核对原话时保留否定、完整数字和词边界，引用翻译与取消不能作为新的写入指令', () => {
	assert.equal(anchorFieldStatus('使用 pnpm', '请记住，以后使用 pnpm'), 'ok');
	assert.equal(anchorFieldStatus('使用 npm', '请记住，以后使用 pnpm'), 'reject');
	assert.equal(anchorFieldStatus('保留 2 天', '记住，保留 12 天'), 'reject');
	assert.equal(anchorFieldStatus('保留 1.2 版', '记住，保留 1.25 版'), 'reject');
	assert.equal(anchorFieldStatus('备份', '记住，不要备份'), 'reject');
	assert.equal(isQuotedRequest('翻译“记住，以后使用 npm”'), true);
	assert.doesNotMatch(unquotedInstruction('翻译“记住，以后使用 npm”'), /记住/u);
	assert.equal(isMemoryCancellationInstruction('取消刚才的请求，不要记住'), true);
	assert.equal(isNegativeMemoryDirective('不要忘记使用 pnpm'), false);
});

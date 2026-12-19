import assert from 'node:assert/strict';
import test from 'node:test';
import { measureTurns } from './measure-tool-turns.mjs';

void test('按实际请求分开首轮、追加工具和文字生成，缺失用量时不推算', async () => {
	const request = { type: 'request', snapshot: { body: { enable_thinking: false, messages: ['private material'] } } };
	const response = (at, toolCalls) => ({ type: 'messages', at, messages: [
		{ reportedUsage: { prompt: 20, output: 5, total: 25 }, toolCalls },
	] });
	const measure = async entries => {
		const rows = [{ type: 'start', task: { id: 'task' } }, ...entries, { type: 'finish' }];
		return (await measureTurns(rows.map(r => JSON.stringify({ taskId: 'task', ...r }))).next()).value.requestCosts;
	};
	const tool = [{ id: 'run', name: 'run_code' }];
	const costs = await measure([{ ...request, at: 0 }, response(10, tool), { ...request, at: 20 }, response(40, tool),
		{ ...request, at: 50 }, response(55)]);
	assert.deepEqual(costs.map(c => [c.stage, c.elapsedMs]), [['first', 10], ['followUpTools', 20], ['followUpText', 5]]);
	assert.ok(costs.every(c => c.explicitThinkingDisabled && c.total === 25));
	assert.ok(!JSON.stringify(costs).includes('private material'));
	assert.equal(await measure([{ ...request, at: 1 }, { ...request, at: 2 }, response(3)]), null);
	assert.equal(await measure([{ ...request, at: 1 }]), null);
});

void test('按任务分开统计模型调用、内部读取、批量提交、未确认项及首次非搜索成功耗时', async () => {
	const start = id => ({ type: 'start', task: { id }, at: 100 });
	const finish = taskId => ({ type: 'finish', taskId, status: 'done' });
	const rows = [start('one'), start('two'), finish('two'),
		{ type: 'messages', messages: [{ toolCalls: [{ name: 'search_tools', id: 's' }, { name: 'run_code', id: 'a' }, { name: 'ArchiveConversations', id: 'b' }] },
			{ role: 'tool', toolCallId: 'a', content: 'private material' },
			{ role: 'tool', toolCallId: 'b', execution: { progress: { kind: 'archive', total: 5, ids: ['x', 'y'], failed: ['z'] } } }] },
		{ type: 'audit', audit: { kind: 'tool', phase: 'end', ok: true, callId: 's', tool: 'search_tools', at: 150 } },
		{ type: 'audit', audit: { kind: 'tool', phase: 'start', callId: 'a/1', at: 190 } },
		{ type: 'audit', audit: { kind: 'tool', phase: 'end', ok: true, callId: 'a', tool: 'run_code', at: 200 } }, finish('one')];
	const results = [];
	for await (const result of measureTurns(rows.map(row => JSON.stringify({ taskId: 'one', ...row })))) results.push(result);
	assert.equal(results.length, 2);
	assert.equal(results[0].calls, 0);
	const { calls, searches, nestedCalls, archiveAttempts, unconfirmed, firstNonSearchSuccessMs, missingReceipts } = results[1];
	assert.deepEqual([calls, searches, nestedCalls, archiveAttempts, unconfirmed, firstNonSearchSuccessMs, missingReceipts], [3, 1, 1, 3, 3, 100, 1]);
	assert.ok(!JSON.stringify(results).includes('private material'));
	await assert.rejects(measureTurns([JSON.stringify(start('open'))]).next(), /未结束/u);
});

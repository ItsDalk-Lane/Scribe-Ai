import assert from 'node:assert/strict';
import test from 'node:test';
import type { App } from 'obsidian';
import { createReadDelivery } from '../../runtime/readDelivery';
import { ToolReviewDeniedError } from '../../types';
import type { ApprovalRecord, ApprovalResult, PermissionPolicy, ToolContext, ToolDefinition } from '../../types';
import { createToolExecutor } from '../executor';

const tool: ToolDefinition = {
	name: 'Demo', description: '演示工具', isReadOnly: false,
	inputSchema: { type: 'object', properties: {} },
	prepare: async () => ({
		approval: { title: 'Demo', target: '/vault', after: 'echo hi', kind: 'shell' as const },
		approvalIdentity: 'identity',
		run: async () => '完成',
	}),
};
const registry = { all: () => [tool], find: (name: string) => name === 'Demo' ? tool : undefined };

function context(permissions: Partial<PermissionPolicy>, records: ApprovalRecord[], approve?: ToolContext['approve']): ToolContext {
	return {
		task: { id: 'task', request: { conversationId: 'c', instruction: '演示', refs: [] }, status: 'pending', createdAt: 1, updatedAt: 1 },
		app: {} as App, signal: new AbortController().signal, cwd: '/vault',
		readFiles: new Map(), readDelivery: createReadDelivery(),
		permissions: { canRead: () => true, canWrite: () => true, canCallTool: () => true, canSendOutbound: () => true, ...permissions },
		recordApproval: async (record) => { records.push(record); },
		...(approve && { approve }),
	};
}

async function run(permissions: Partial<PermissionPolicy>, approve?: ToolContext['approve']): Promise<ApprovalRecord[]> {
	const records: ApprovalRecord[] = [];
	const result = await createToolExecutor(registry).execute({ id: 'call', name: 'Demo', input: {} }, context(permissions, records, approve));
	assert.equal(result.isError, false, result.content);
	return records;
}

void test('命中始终允许规则时短路放行，也留下成对记录与规则依据', async () => {
	const records = await run({ executionMode: 'ask', isPreApproved: () => true }, () => assert.fail('预批准不应再问用户'));
	assert.equal(records.length, 2);
	const [request, decision] = records;
	assert.equal(request!.phase, 'request');
	assert.equal(decision!.phase, 'decision');
	assert.equal(request!.approvalId, decision!.approvalId);
	assert.equal(decision!.outcome, 'pre-approved');
	assert.equal(decision!.decidedBy, 'rule');
	// 命中的规则要能查：工作目录加完整命令。
	assert.deepEqual(decision!.rule, { cwd: '/vault', command: 'echo hi' });
	// 副作用范围结构化：任意命令可起子进程、出库、联网。
	assert.deepEqual(request!.effects, ['subprocess', 'outside-vault', 'network']);
});

void test('自动审核的通过、拒绝、超时与无效结果各自留证', async () => {
	const cases: { name: string; approve: ToolContext['approve']; outcome: ApprovalRecord['outcome'] }[] = [
		{ name: '通过', approve: async () => ({ allow: true }), outcome: 'auto-approved' },
		{ name: '拒绝', approve: async () => { throw new ToolReviewDeniedError('AI 审核未批准本次操作。'); }, outcome: 'auto-denied' },
		{ name: '超时', approve: async () => { const error = new Error('审核超时'); error.name = 'TimeoutError'; throw error; }, outcome: 'auto-timeout' },
		{ name: '无效', approve: async () => { throw new Error('AI 未给出有效的审核结果。'); }, outcome: 'auto-incomplete' },
	];
	for (const item of cases) {
		const records: ApprovalRecord[] = [];
		await createToolExecutor(registry).execute({ id: 'call', name: 'Demo', input: {} },
			context({ executionMode: 'auto-review' }, records, item.approve)).catch(() => undefined);
		const decision = records.find((record) => record.phase === 'decision');
		assert.ok(decision, item.name);
		assert.equal(decision.outcome, item.outcome, item.name);
		assert.equal(decision.decidedBy, 'auto-review', item.name);
		assert.equal(records.filter((record) => record.phase === 'request').length, 1, item.name);
	}
});

void test('用户拒绝时记下说明，中断时记为中断而不是拒绝', async () => {
	const denied: ApprovalRecord[] = [];
	const result = await createToolExecutor(registry).execute({ id: 'call', name: 'Demo', input: {} },
		context({ executionMode: 'ask' }, denied, async () => ({ allow: false, instruction: '先别动。' } satisfies ApprovalResult)));
	assert.equal(result.isError, true);
	const decision = denied.find((record) => record.phase === 'decision');
	assert.equal(decision?.outcome, 'deny');
	assert.equal(decision?.instruction, '先别动。');
	assert.equal(result.approvalId, decision?.approvalId);

	const aborted: ApprovalRecord[] = [];
	const controller = new AbortController();
	const ctx = context({ executionMode: 'ask' }, aborted, async () => { controller.abort(); return false; });
	await createToolExecutor(registry).execute({ id: 'call', name: 'Demo', input: {} }, { ...ctx, signal: controller.signal });
	assert.equal(aborted.find((record) => record.phase === 'decision')?.outcome, 'aborted');
});
void test('批准决定写入失败时工具不会开始执行', async () => {
	const journal: ApprovalRecord[] = [];
	let executed = false;
	const testTool = { ...tool, async prepare() {
		return { approval: { title: 'Demo', target: '/vault', kind: 'shell' as const },
			run: () => { executed = true; return '完成'; } };
	} };
	const executor = createToolExecutor({ all: () => [testTool], find: () => testTool });
	const result = await executor.execute({ id: 'call', name: 'Demo', input: {} }, {
		...context({ executionMode: 'ask' }, journal, async () => true),
		recordApproval: async (record) => {
			if (record.phase === 'decision') throw new Error('写盘失败');
			journal.push(record);
		},
	});
	assert.equal(result.isError, true);
	assert.equal(executed, false);
	assert.deepEqual(journal.map(({ phase }) => phase), ['request']);
});

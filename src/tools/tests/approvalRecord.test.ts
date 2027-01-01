import { createRequestToolScope } from '../toolScope';
import assert from 'node:assert/strict';
import test from 'node:test';
import type { App } from 'obsidian';
import { createReadDelivery } from '../../runtime/readDelivery';
import { createRunContext } from '../../orchestration/runContext';
import { isMainEntry } from '../../orchestration/storage/taskStore';
import { createTask } from '../../orchestration/taskManager';
import { createRunState } from '../../runtime/runState';
import { createToolCoordinator } from '../../runtime/toolCoordinator';
import { ToolReviewDeniedError } from '../../types';
import type { ApprovalRecord, ApprovalResult, AutoReviewDenial, PermissionPolicy, ToolContext, ToolDefinition } from '../../types';
import { createToolExecutor } from '../executor';
import { createToolRegistry, registerModule } from '../toolRegistry';

const commandScope = { shell: 'Bash', binary: '/bin/bash', sandbox: 'unrestricted', directoryId: '[1,2]', background: false, timeout: 120000 } as const;
const tool: ToolDefinition = {
	name: 'Bash', description: 'Run a test command.', isReadOnly: false,
	inputSchema: { type: 'object', properties: {} },
	prepare: async () => ({
		approval: { commandScope, title: 'Bash', target: '/vault', after: 'echo hi', kind: 'shell' as const },
		approvalIdentity: 'identity',
		run: async () => '完成',
	}),
};
const registry = createToolRegistry([registerModule('shell', () => [tool])]);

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
	const result = await createToolExecutor(registry).execute({ id: 'call', name: 'Bash', input: {} }, context(permissions, records, approve));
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
	// 命中的规则要能查：工作目录、完整命令和执行范围。
	assert.deepEqual(decision!.rule, { cwd: '/vault', command: 'echo hi', scope: commandScope });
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
		await createToolExecutor(registry).execute({ id: 'call', name: 'Bash', input: {} },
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
	const result = await createToolExecutor(registry).execute({ id: 'call', name: 'Bash', input: {} },
		context({ executionMode: 'ask' }, denied, async () => ({ allow: false, instruction: '先别动。' } satisfies ApprovalResult)));
	assert.equal(result.isError, true);
	const decision = denied.find((record) => record.phase === 'decision');
	assert.equal(decision?.outcome, 'deny');
	assert.equal(decision?.instruction, '先别动。');
	assert.equal(result.approvalId, decision?.approvalId);

	const aborted: ApprovalRecord[] = [];
	const controller = new AbortController();
	const ctx = context({ executionMode: 'ask' }, aborted, async () => { controller.abort(); return false; });
	await createToolExecutor(registry).execute({ id: 'call', name: 'Bash', input: {} }, { ...ctx, signal: controller.signal });
	assert.equal(aborted.find((record) => record.phase === 'decision')?.outcome, 'aborted');
});
for (const phase of ['request', 'decision'] as const) {
	void test(`审批记录写入失败时不开始执行（${phase}）`, async () => {
		const journal: ApprovalRecord[] = [];
		let approved = 0, started = 0;
		let executed = false;
		const testTool = { ...tool, async prepare() {
			return { approval: { title: 'Bash', target: '/vault', kind: 'shell' as const },
				run: () => { executed = true; return '完成'; } };
		} };
		const executor = createToolExecutor({ all: () => [testTool], find: () => testTool });
		const result = await executor.execute({ id: 'call', name: 'Bash', input: {} }, {
			...context({ executionMode: 'ask' }, journal, async () => { approved++; return true; }),
			recordApproval: async (record) => {
				if (record.phase === phase) throw new Error('写盘失败');
				journal.push(record);
			},
			recordAudit: async row => { if (row.kind === 'tool' && row.phase === 'start') started++; },
		});
		assert.equal(result.isError, true);
		assert.equal(executed, false);
		assert.equal(started, 0);
		assert.equal(approved, phase === 'request' ? 0 : 1);
		assert.ok(result.approvalId);
		if (phase === 'decision') assert.equal(result.approvalId, journal[0]?.approvalId);
		assert.match(result.content, /Could not save approval record.*not executed/u);
		assert.doesNotMatch(result.content, /写盘失败/u);
		assert.deepEqual(journal.map(row => row.phase), phase === 'request' ? [] : ['request']);
	});
}

void test('人工重试绑定原自动拒绝号与快照，只允许一次，重新核对预览、工作区和权限', async () => {
	for (const scenario of ['allow', 'changed-preview', 'changed-identity', 'changed-version', 'revoked', 'aborted', 'journal-failure'] as const) {
		const records: ApprovalRecord[] = [];
		const retries: AutoReviewDenial[] = [];
		const executed: unknown[] = [];
		const ctx = await createRunContext(createTask({ conversationId: 'retry', instruction: 'Review', refs: [] }), {
			cwd: process.cwd(), model: { providerId: 'test', model: 'test' }, signal: new AbortController().signal,
			observer: { onAutoReviewDenied: denial => retries.push(denial) },
		}, 'plugin-config', () => true, false, 'auto-review');
		ctx.recordApproval = async row => {
			if (row.outcome === 'auto-denied' && scenario === 'journal-failure') throw new Error('Approval journal unavailable');
			assert.ok(isMainEntry(JSON.parse(JSON.stringify({ type: 'approval', taskId: ctx.task.id, approval: row }))));
			records.push(row);
		};
		let retried = false;
		let reviews = 0;
		const shell: ToolDefinition = { ...tool, prepare(input) {
			const changed = retried && scenario === 'changed-preview';
			return { approval: { title: 'Bash', target: '/vault', after: changed ? 'echo changed' : 'echo hi', kind: 'shell', commandScope },
				approvalIdentity: retried && scenario === 'changed-identity' ? 'other' : 'original',
				run() { executed.push(input); return 'done'; } };
		} };
		const coordinator = createToolCoordinator({} as App, createToolExecutor(createToolRegistry([registerModule('shell', () => [shell])])));
		const call = { id: 'c', name: 'Bash', input: { command: 'echo hi' } };
		ctx.toolScope = createRequestToolScope({ direct: ['Bash'] });
		for await (const row of coordinator.runCalls({ ...createRunState(ctx), pendingCalls: [call] }, ctx, async () => {
			reviews++;
			call.input.command = 'echo changed';
			call.name = 'Other';
			throw new ToolReviewDeniedError('Denied');
		})) {
			assert.equal(row.result.approvalReview, 'denied');
			assert.equal(row.result.approvalId, records[0]?.approvalId);
		}
		if (scenario === 'journal-failure') {
			assert.equal(retries.length, 0);
			assert.equal(executed.length, 0);
			assert.equal(records.length, 1);
			continue;
		}
		assert.equal(retries.length, 1);
		assert.equal(records[1]?.outcome, 'auto-denied');
		assert.equal(records[1]?.decidedBy, 'auto-review');
		const denial = retries[0]!;
		denial.approval.after = 'echo changed';
		retried = true;
		// 下一轮的声明不决定上轮重试资格，但撤销实时权限仍须阻止执行。
		ctx.toolScope = createRequestToolScope({ direct: ['Read'] });
		if (scenario === 'changed-version') shell.description = 'Changed command provider.';
		ctx.permissions.isPreApproved = () => true;
		if (scenario === 'revoked') ctx.permissions.canCallTool = () => false;
		if (scenario === 'aborted') {
			await assert.rejects(denial.retry(AbortSignal.abort()), { name: 'AbortError' });
		} else {
			const result = await denial.retry(ctx.signal);
			assert.equal(result.isError, scenario !== 'allow', result.content);
			await assert.rejects(denial.retry(ctx.signal), /already attempted/u);
			if (scenario === 'allow') assert.equal(result.approvalId, records[3]?.approvalId);
		}
		assert.equal(reviews, 1);
		if (scenario !== 'allow') {
			assert.equal(executed.length, 0);
			assert.equal(records.length, 2);
			continue;
		}
		assert.deepEqual(executed, [{ command: 'echo hi' }]);
		assert.deepEqual(records.map(row => row.phase), ['request', 'decision', 'request', 'decision']);
		assert.ok(records.every(row => row.callId === 'c' && row.toolName === 'Bash'));
		assert.equal(records[2]!.approvalId, records[3]!.approvalId);
		assert.notEqual(records[2]!.approvalId, records[1].approvalId);
		assert.deepEqual(records.map(row => row.retryOf), [undefined, undefined, records[1].approvalId, records[1].approvalId]);
		assert.equal(records[3]!.outcome, 'allow-once');
		assert.equal(records[3]!.decidedBy, 'user');
		assert.deepEqual(records[3]!.input, { command: 'echo hi' });
	}
});

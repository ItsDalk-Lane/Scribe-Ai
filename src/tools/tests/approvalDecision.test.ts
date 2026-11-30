import assert from 'node:assert/strict';
import test from 'node:test';
import type { App } from 'obsidian';
import { createTask } from '../../orchestration/taskManager';
import { createPermissionPolicy } from '../../orchestration/policies/permissions';
import { createReadDelivery } from '../../runtime/readDelivery';
import { createToolExecutor } from '../executor';
import { approvalAllowed, deniedToolContent, isToolNotApproved } from '../support/approvalDecision';
import { TOOL_NOT_APPROVED } from '../../types';
import type { ToolCall, ToolContext, ToolDefinition, ToolExecutor, ToolRegistry, ToolResult } from '../../types';

const tool: ToolDefinition = {
	name: 'FixtureCommand', description: 'fixture command', inputSchema: { type: 'object' }, isReadOnly: false,
	prepare: () => ({
		approval: { kind: 'shell', title: 'Bash', target: '/work/project', after: 'npm test' },
		run: () => 'command ran',
	}),
};
const toolCall: ToolCall = { id: 'fixture', name: tool.name, input: {} };

const registry: ToolRegistry = { all: () => [tool], find: () => tool };

function context(overrides: Partial<ToolContext> = {}): ToolContext {
	return {
		app: {} as App,
		task: createTask({ conversationId: 'fixture', instruction: 'fixture', refs: [] }),
		signal: new AbortController().signal,
		permissions: { canRead: () => true, canWrite: () => false, canCallTool: () => true, canSendOutbound: () => true },
		readFiles: new Map(),
		readDelivery: createReadDelivery(),
		cwd: '/work/project',
		...overrides,
	};
}

function runTool(runner: ToolExecutor, ctx: ToolContext): Promise<ToolResult> {
	const run = runner.execute.bind(runner);
	return run(toolCall, ctx);
}

void test('拒绝时把用户写给模型的下一步说明接在标准未批准结果里', async () => {
	const runner = createToolExecutor(registry);
	const result = await runTool(runner,
		context({ approve: async () => ({ allow: false, instruction: '改用 npm run lint' }) }));
	assert.equal(result.isError, true);
	assert.ok(result.content.includes(TOOL_NOT_APPROVED));
	assert.ok(result.content.includes('改用 npm run lint'));
	assert.equal(isToolNotApproved(result.content), true);
	assert.equal(approvalAllowed(true), true);
	assert.equal(approvalAllowed({ allow: false }), false);
	assert.equal(deniedToolContent({ allow: false }, true), '任务已停止。');
});

void test('已记住的完整命令不经过请求审批直接执行', async () => {
	const runner = createToolExecutor(registry);
	const result = await runTool(runner, context({
		permissions: { canRead: () => true, canWrite: () => false, canCallTool: () => true, canSendOutbound: () => true,
			isPreApproved: () => true },
		approve: async () => assert.fail('已记住的命令不应再次询问'),
	}));
	assert.equal(result.isError, false);
	assert.equal(result.content, 'command ran');
});

void test('允许结果中的记住与切换模式不改变本次执行', async () => {
	const runner = createToolExecutor(registry);
	const result = await runTool(runner,
		context({ approve: async () => ({ allow: true, remember: true, switchMode: 'auto-review' }) }));
	assert.equal(result.isError, false);
	assert.equal(result.content, 'command ran');
});

void test('权限策略只把记录过的完整命令视为已批准', async () => {
	const cwd = process.cwd();
	const permissions = await createPermissionPolicy(cwd, 'plugin-config', [], () => true, 'ask', true,
		(folder, command) => folder === '/work/project' && command === 'npm test');
	assert.equal(permissions.isPreApproved?.({ kind: 'shell', title: 'Bash', target: '/work/project', after: 'npm test' }), true);
	assert.equal(permissions.isPreApproved?.({ kind: 'vault-shell', title: 'Bash', target: '/work/project', after: 'npm test' }), true);
	assert.equal(permissions.isPreApproved?.({ kind: 'shell', title: 'Bash', target: '/work/project', after: 'npm test --watch' }), false);
	assert.equal(permissions.isPreApproved?.({ kind: 'shell', title: 'Bash', target: '/other', after: 'npm test' }), false);
	assert.equal(permissions.isPreApproved?.({ kind: 'access', title: 'Access', target: '/work/project' }), false);
});

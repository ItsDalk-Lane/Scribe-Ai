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
import { createToolRegistry, registerModule } from '../toolRegistry';
import { matchesCommand } from '../support/commandApproval';

const commandScope = { shell: 'Bash', binary: '/bin/bash', sandbox: 'unrestricted', directoryId: '[1,2]', background: false, timeout: 120000 } as const;
const tool: ToolDefinition = {
	name: 'Bash', description: 'fixture command', inputSchema: { type: 'object' }, isReadOnly: false,
	prepare: () => ({
		approval: { kind: 'shell', commandScope, title: 'Bash', target: '/work/project', after: 'npm test' },
		run: () => 'command ran',
	}),
};
const toolCall: ToolCall = { id: 'fixture', name: tool.name, input: {} };

const registry: ToolRegistry = createToolRegistry([registerModule('shell', () => [tool])]);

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
	assert.equal(deniedToolContent({ allow: false }, true), 'Task stopped.');
	assert.ok(isToolNotApproved('用户未批准本次操作。\n用户的下一步说明：保留原文'));
	assert.ok(!isToolNotApproved('原文中出现了用户未批准本次操作。'));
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

void test('权限策略要求解释器、实际目录、沙箱、后台状态、超时与完整命令全部匹配', async () => {
	const rule = { cwd: '/work/project', command: 'npm test', scope: commandScope };
	const permissions = await createPermissionPolicy(process.cwd(), 'plugin-config', [], () => true, 'ask', true,
		(folder, command, scope) => matchesCommand(rule, folder, command, undefined, scope));
	const allowed = permissions.isPreApproved!;
	const sample = { kind: 'shell' as const, title: 'Bash', target: rule.cwd, after: rule.command, commandScope };
	assert.equal(allowed(sample), true);
	assert.equal(allowed({ ...sample, commandScope: undefined }), false);
	assert.equal(allowed({ ...sample, kind: 'vault-shell' }), false);
	assert.equal(allowed({ ...sample, kind: 'vault-shell', commandScope: { ...commandScope, sandbox: 'vault-write' } }), false);
	assert.equal(allowed({ ...sample, title: 'PowerShell', commandScope: { ...commandScope, shell: 'PowerShell' } }), false);
	assert.equal(allowed({ ...sample, commandScope: { ...commandScope, binary: '/usr/bin/bash' } }), false);
	assert.equal(allowed({ ...sample, commandScope: { ...commandScope, directoryId: '[1,3]' } }), false);
	assert.equal(allowed({ ...sample, commandScope: { ...commandScope, timeout: 300 } }), false);
	assert.equal(allowed({ ...sample, background: true, commandScope: { ...commandScope, background: true } }), false);
	assert.equal(allowed({ ...sample, background: true }), false);
	assert.equal(allowed({ ...sample, after: 'npm test --watch' }), false);
	assert.equal(allowed({ ...sample, target: '/other' }), false);
	assert.equal(allowed({ ...sample, workspace: rule.cwd }), false);
	assert.equal(allowed({ ...sample, kind: 'access' }), false);
});

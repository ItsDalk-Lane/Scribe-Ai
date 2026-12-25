import type { RegisteredTool, ToolApproval, ToolCall, ToolContext, ToolDefinition, ToolImpact, ToolRegistry } from '../types';
import { snapshotToolInput } from './support/toolSnapshot';
import { deferredInvokeName, deferredSearchName, isDeferredTool, resolveDeferred, resolveDeferredTarget } from './deferredTools';
import { isDirectMcpToolName, toolExecutionInput } from './support/toolInput';
import { bindToolCall } from './defineTool';
import { initialBehavior, finalizeBehavior, parallelAllowed } from './toolBehavior';
import { subagentOperation, subagentToolNames } from './subagentTools';
import { toolMetadata } from './toolMetadata';
import { ToolError } from './toolErrors';
import { lookupTool } from './toolRegistry';
import { obsidianSearchToolName } from './workspaceTools';

export interface ToolInvocation {
	entry: RegisteredTool;
	target: RegisteredTool;
	readonly route?: string;
	input: unknown;
}

function authorize(tool: ToolDefinition, ctx: ToolContext) {
	if (!ctx.permissions.canCallTool(tool)) throw new ToolError('tool-not-authorized', `Tool not authorized: ${tool.name}`);
}

function currentEntry(registry: ToolRegistry, name: string, ctx: ToolContext, probe = false) {
	if (ctx.task?.request.workspace?.mode === 'directory' && name === obsidianSearchToolName) {
		throw new ToolError('tool-unavailable', 'This capability is unavailable in directory workspace mode.');
	}
	const entry = lookupTool(registry, name);
	if (!entry) throw new ToolError('tool-unavailable', `Tool unavailable: ${name}`);
	if (probe && !parallelAllowed(entry.tool)) return;
	authorize(entry.tool, ctx);
	if (entry.tool.mcp && !ctx.mcpRun?.canInvoke(entry.tool)) {
		throw new ToolError('mcp-definition-changed', 'MCP tool is not loaded or its definition has changed.');
	}
	return entry;
}

/** 先校验入口，再按当前场景解析目标。审批、预算和行为判断只读这份解析结果。 */
export function resolveInvocation(registry: ToolRegistry, call: ToolCall, ctx: ToolContext): ToolInvocation;
export function resolveInvocation(registry: ToolRegistry, call: ToolCall, ctx: ToolContext, probe: true): ToolInvocation | undefined;
export function resolveInvocation(registry: ToolRegistry, call: ToolCall, ctx: ToolContext, probe = false): ToolInvocation | undefined {
	const entry = currentEntry(registry, call.name, ctx, probe);
	if (!entry) return;
	if (ctx.toolAllowList && !ctx.toolAllowList.has(entry.tool.name)) {
		// 未声明 call_tool 时严禁放行；仅当目标是本轮已直接声明的非通道工具时给出直接调用纠错提示，依然拒绝执行。
		if (entry.category === 'channel' && call.name === deferredInvokeName
			&& call.input && typeof call.input === 'object' && !Array.isArray(call.input)) {
			const targetName = (call.input as { name?: unknown }).name;
			if (typeof targetName === 'string' && !isDeferredTool(targetName) && !targetName.startsWith('mcp__')
				&& ctx.toolAllowList.has(targetName)) {
				throw new ToolError('tool-unavailable', `This tool was not offered via call_tool and was not executed. Call ${targetName} directly by name, without call_tool. No further search needed.`);
			}
		}
		throw new ToolError('tool-unavailable', `This tool was not offered in the current request and was not executed: ${entry.tool.name}`);
	}
	const remote = entry.tool.mcp?.kind === 'tool' || entry.tool.mcp?.kind === 'resource' || isDirectMcpToolName(call.name);
	const input = remote ? call.input : toolExecutionInput(call.input, ctx.callOrigin);
	if (entry.category === 'channel' && call.name === deferredInvokeName) {
		const resolved = resolveDeferred(input, ctx, name => lookupTool(registry, name));
		const allowedTarget = resolved.target.tool.mcp
			? (!ctx.channelTargetAllowList || ctx.channelTargetAllowList.has(resolved.target.tool.name) || Boolean(ctx.toolAllowList?.has(resolved.target.tool.name)) || Boolean(ctx.mcpRun?.resolve(resolved.target.tool.name, tool => ctx.permissions.canCallTool(tool))))
			: (ctx.channelTargetAllowList
				? ctx.channelTargetAllowList.has(resolved.target.tool.name)
				: (!ctx.toolAllowList || ctx.toolAllowList.has(resolved.target.tool.name)));
		if (!allowedTarget) {
			throw new ToolError('tool-unavailable', `This tool was not offered in the current request and was not executed: ${resolved.target.tool.name}`);
		}
		return { entry, route: resolved.route, target: resolved.target, input: snapshotToolInput(resolved.input) };
	}
	return { entry, target: entry, input: snapshotToolInput(input) };
}

export function recheckAccess({ entry, target }: ToolInvocation, ctx: ToolContext) {
	authorize(entry.tool, ctx);
	if (entry.id !== target.id) authorize(target.tool, ctx);
}

export function verifyInvocation(registry: ToolRegistry, call: ToolCall, ctx: ToolContext, previous: ToolInvocation) {
	const entry = currentEntry(registry, call.name, ctx)!;
	const target = previous.route !== undefined && entry.category === 'channel' && call.name === deferredInvokeName
		? resolveDeferredTarget(previous.route, ctx, name => lookupTool(registry, name)) : entry;
	const current = { entry, target };
	for (const key of ['entry', 'target'] as const) {
		if (current[key].id !== previous[key].id || current[key].version !== previous[key].version
			|| current[key].exemption !== previous[key].exemption) {
			throw new ToolError('tool-definition-changed', 'Tool configuration or chat permissions have changed; please retry.');
		}
	}
}

const writes = new Set<ToolImpact>(['file-write', 'file-delete', 'vault-write', 'memory-write', 'conversation-write', 'task-write']);

/** 只读沙箱的实际约束只作用于本次执行和审计，不改变命令的静态并发资格。 */
function sandboxRead({ invocation: { target, input }, prepared, mode }: ReadyInvocation) {
	const args = input as Record<string, unknown> | undefined;
	return target.category === 'shell' && target.tool.name === 'Bash' && (mode === 'ask' || mode === 'auto-review')
		&& prepared.independent === true && !prepared.approval && !args?.elevated && !args?.vault_write
		&& prepared.effects?.length === 1 && prepared.effects[0] === 'subprocess';
}

export function executionProtection(operation: ReadyInvocation, ctx: ToolContext) {
	const tool = operation.invocation.target.tool;
	const restricted = sandboxRead(operation);
	const readOnly = restricted || tool.isReadOnly || (toolMetadata(tool).dialogReadOnly && ctx.task.request.conversationKind === 'dialog');
	const { name } = tool;
	const agent = subagentToolNames.has(name);
	return { tool: name, readOnly, destructive: !restricted && operation.behavior.destructive,
		...(agent && { operation: subagentOperation({ name, input: operation.invocation.input }) }),
		...((agent || name === 'Glob' || name === 'Grep') && { impacts: [...operation.behavior.effects] }),
	};
}

/** 独立执行只是准备结果。最终放行取决于注册来源、实际影响和仍然生效的执行模式。 */
export function canSkipPreview(operation: ReadyInvocation, ctx: ToolContext) {
	const { invocation, prepared, behavior, mode } = operation;
	const { target, input } = invocation;
	const { tool, category, exemption } = target;
	if (prepared.approval || mode !== ctx.permissions.executionMode || behavior.effects.includes('unknown')) return false;
	if (mode === 'full-access' && prepared.independent === true) return true;
	const dialog = ctx.task?.request.conversationKind === 'dialog';
	if (tool.mcp) return dialog && toolMetadata(tool).dialogReadOnly;
	if (tool.isReadOnly) {
		if (category === 'channel' && tool.name === deferredSearchName) {
			return !behavior.destructive && behavior.effects.every(effect =>
				effect === 'history-read' || effect === 'network' || effect === 'subprocess');
		}
		return !behavior.destructive && !tool.effects?.some(effect => writes.has(effect) || effect === 'subprocess')
			&& !behavior.effects.some(effect => writes.has(effect) || effect === 'subprocess');
	}
	if (prepared.independent !== true) return false;
	// 批量入口只派发固定清单中的子调用，不能直接提交变更。每项重新走完整执行和审批路径。
	if (category === 'batch') return (tool.name === 'BatchFiles' || tool.name === 'BatchTasks')
		&& behavior.effects.length === 1 && behavior.effects[0] === 'tool-call';
	if (category === 'task' || category === 'plan') return !behavior.destructive && behavior.effects.every(effect => effect === 'task-write');
	if (category === 'conversation') return !mode && !behavior.destructive;
	if (category === 'web' && dialog) return !behavior.destructive && behavior.effects.every(effect => effect === 'network');
	// 当前用户指令的原文核对在工具准备阶段完成；通过后按记忆写入豁免直接执行，不额外弹审批。
	if (exemption === 'memory-write') {
		return tool.name === 'WriteMemory' && behavior.effects.every(effect => effect === 'memory-write');
	}
	if (mode !== 'ask' && mode !== 'auto-review') return false;
	const args = input as Record<string, unknown> | undefined;
	if (category === 'shell') return sandboxRead(operation);
	if (behavior.destructive) return false;
	// 仅注册模块的内建确认流程可以处理这些影响，独立执行标志本身不能授权。
	if (exemption === 'skill-confirmation') {
		return (tool.name === 'propose_skill' || tool.name === 'install_skill')
			&& behavior.effects.every(effect => effect === 'file-write' || effect === 'user-interaction'
				|| (effect === 'network' && tool.name === 'install_skill'));
	}
	if (behavior.effects.some(effect => writes.has(effect))) return false;
	if (category === 'web') return tool.name === 'web_search' && Array.isArray(args?.expand) && !behavior.effects.length;
	switch (exemption) {
		case 'browser-preview': return tool.name === 'BrowserExtract' && behavior.effects.every(effect => effect === 'browser-control')
			&& args?.saveTo === undefined
			&& args?.pages === undefined && args?.batch === undefined;
		case 'job-stop': return tool.name === 'ShellJobStop' && behavior.effects.every(effect => effect === 'subprocess');
		default: return false;
	}
}

/** 并发仅沿用入口本身已开放的能力，通道不能因内层只读而获得新资格。 */
export async function prepareInvocation(registry: ToolRegistry, invocation: ToolInvocation, call: ToolCall, ctx: ToolContext, concurrent: boolean) {
	const { target: { tool }, input } = invocation;
	const mode = ctx.permissions.executionMode;
	const completion: NonNullable<ToolContext['completion']> = { issues: new Set() };
	const permissions = ctx.permissions;
	let rule: ToolApproval | undefined;
	const checkAccess = () => {
		ctx.signal.throwIfAborted();
		ctx.checkAccess?.();
		verifyInvocation(registry, call, ctx, invocation);
		if (ctx.permissions !== permissions || mode !== permissions.executionMode || (rule && !permissions.isPreApproved?.(rule))) {
			throw new ToolError('tool-not-authorized', 'Tool permissions have changed; resubmit the task.');
		}
		return tool;
	};
	const scoped = { ...ctx, toolCallId: call.id, toolName: tool.name, completion, checkAccess };
	// 仅注册的轻应用与批量入口可以把审批服务转交给独立调用。业务工具只返回预览。
	delete scoped.retryApproval;
	if (invocation.target.category !== 'skill-app' && invocation.target.category !== 'batch') {
		delete scoped.approve;
		delete scoped.recordApproval;
		delete scoped.saveApprovalMode;
	}
	const bound = bindToolCall(tool, input, scoped, concurrent);
	const initial = initialBehavior(tool, bound.classify);
	if (invocation.entry.id !== invocation.target.id) initial.parallel = false;
	if (concurrent && !initial.parallel) return;
	const prepared = await bound.prepare();
	ctx.signal.throwIfAborted();
	// 目标在准备之前已经绑定。准备结果不能冒充其他工具或取得其授权。
	if ('resolvedTool' in prepared) throw new ToolError('tool-definition-changed', 'Tools cannot change execution targets after preparation.');
	const behavior = finalizeBehavior(tool, initial, prepared);
	if (concurrent && !behavior.parallel) return;
	return { invocation, prepared, behavior, mode, completion, checkAccess,
		bindRule(approval: ToolApproval) { rule = approval; } };
}

export type ReadyInvocation = NonNullable<Awaited<ReturnType<typeof prepareInvocation>>>;

import type { ModelRequest, RequestToolScope, RunContext, ToolCall } from '../types';
import { deferredInvokeName, deferredSearchName, isDeferredTool } from './deferredTools';
import { obsidianSearchToolName } from './workspaceTools';

export interface CreateRequestToolScopeOptions {
	direct?: Iterable<string>;
	channelTargets?: Iterable<string>;
	trimmed?: Iterable<string>;
	unavailable?: boolean;
	memoryAuthorized?: boolean;
	memoryV2Access?: RunContext['memoryV2Access'];
}

type ToolScopeCarrier = Pick<
	RunContext,
	'toolScope' | 'memoryAuthorized' | 'memoryV2Access'
>;

type DirectScopeView = Pick<RequestToolScope, 'direct'> & Partial<Pick<RequestToolScope, 'trimmed' | 'unavailable'>>;
type ChannelScopeView = Pick<RequestToolScope, 'direct' | 'channelTargets'> & Partial<Pick<RequestToolScope, 'trimmed' | 'unavailable'>>;

/** 按实际声明与原生增删事件顺序计算本请求最终声明的工具名集合。 */
export function declaredToolNames(request: Pick<ModelRequest, 'tools' | 'messages'>): Set<string> {
	const offered = new Set(request.tools.map(tool => tool.name));
	for (const message of request.messages) {
		for (const name of message.toolsRemoved ?? []) offered.delete(name);
		for (const tool of message.toolsAdded ?? []) offered.add(tool.name);
	}
	return offered;
}

/**
 * 构造单次请求的不可变工具与记忆访问范围：
 * - direct 与 channelTargets 严格分离，绝不合并；
 * - trimmed 能力不得出现在 direct 或 channelTargets；
 * - unavailable 为真时 direct 与 channelTargets 均为空；
 * - call_tool 未直接声明时 channelTargets 为空。
 */
export function createRequestToolScope(options: CreateRequestToolScopeOptions = {}): RequestToolScope {
	const unavailable = options.unavailable === true;
	const trimmed = new Set<string>(options.trimmed ?? []);
	const direct = new Set<string>();
	if (!unavailable) {
		for (const name of options.direct ?? []) {
			if (!trimmed.has(name)) direct.add(name);
		}
	}
	const channelTargets = new Set<string>();
	if (!unavailable && direct.has(deferredInvokeName)) {
		for (const name of options.channelTargets ?? []) {
			if (!trimmed.has(name)) channelTargets.add(name);
		}
	}
	return Object.freeze({
		direct,
		channelTargets,
		trimmed,
		unavailable,
		memoryAuthorized: options.memoryAuthorized === true,
		...(options.memoryV2Access !== undefined ? { memoryV2Access: options.memoryV2Access } : {}),
	});
}

/** 以不可枚举内部属性挂载到请求对象，避免日志快照或模型序列化泄漏含用户原文的 memoryV2Access。 */
export function attachRequestToolScope(request: ModelRequest, scope: RequestToolScope): void {
	Object.defineProperty(request, 'toolScope', {
		value: scope,
		enumerable: false,
		configurable: true,
	});
}

/**
 * 统一范围传递入口（供主循环将本次响应范围传给工具执行层）：
 * 返回绑定本轮 RequestToolScope 的新上下文对象，不修改原 requestContext/ctx，
 * 使当轮工具执行及审批拒绝后的手动重试始终对应各自响应的范围，避免多处逐项复制。
 */
export function withRequestToolScope<T extends ToolScopeCarrier>(
	ctx: T,
	scope: RequestToolScope | undefined,
): T {
	if (!scope) return ctx;
	return {
		...ctx,
		toolScope: scope,
		memoryAuthorized: scope.memoryAuthorized,
		memoryV2Access: scope.memoryV2Access,
	};
}

function scopeGuidance(direct: ReadonlySet<string>): string {
	return direct.has(deferredSearchName)
		? `Deliver within the current scope, or use ${deferredSearchName} if another capability is genuinely needed.`
		: 'Deliver within the current scope.';
}

/**
 * 直接调用入口的声明准入判断（主循环批次准入与工具执行前复核共用拒绝原因与纠正建议）。
 * 只判断本次请求是否提供过 call.name 这一入口；未提供 call_tool 而目标已直接声明且非通道工具时给出直接调用建议。
 */
export function directToolDenial(
	call: Pick<ToolCall, 'name' | 'input'>,
	scope: DirectScopeView | undefined,
	workspaceMode?: 'vault' | 'directory',
): string | undefined {
	if (!scope || scope.direct.has(call.name)) return undefined;
	if (workspaceMode === 'directory' && call.name === obsidianSearchToolName) {
		return 'This capability is unavailable in directory workspace mode.';
	}
	if (scope.unavailable) {
		return 'Tool not authorized: tools are unavailable and were not offered in the current request; this tool was not executed. Deliver within the current scope without calling tools.';
	}
	if (call.name === deferredInvokeName && call.input && typeof call.input === 'object' && !Array.isArray(call.input)) {
		const targetName = (call.input as { name?: unknown }).name;
		if (typeof targetName === 'string' && !isDeferredTool(targetName) && !targetName.startsWith('mcp__')
			&& scope.direct.has(targetName)) {
			return `Tool not authorized: call_tool was not offered in the current request and was not executed. Call ${targetName} directly by name, without call_tool. No further search needed.`;
		}
	}
	const guidance = scopeGuidance(scope.direct);
	if (scope.trimmed?.has(call.name)) {
		return `Tool not authorized: ${call.name} was trimmed by the tool declaration limit and was not offered in the current request; it was not executed. ${guidance}`;
	}
	return `Tool not authorized: ${call.name} is unavailable or was not offered in the current request and was not executed. ${guidance}`;
}

/**
 * 经 call_tool 间接调用时的目标声明校验（与直接调用准入共用拒绝语义和纠正建议）。
 * 保持 direct 与 channelTargets 严格分离；对已直接声明的非通道内置目标给出直接调用纠错建议并拒绝经通道执行。
 */
export function channelTargetDenial(
	targetName: string,
	scope: ChannelScopeView | undefined,
	options?: { workspaceMode?: 'vault' | 'directory'; isMcp?: boolean },
): string | undefined {
	if (!scope || scope.channelTargets.has(targetName)) return undefined;
	if (options?.workspaceMode === 'directory' && targetName === obsidianSearchToolName) {
		return 'This capability is unavailable in directory workspace mode.';
	}
	if (scope.unavailable) {
		return 'Tool not authorized: tools are unavailable and were not offered in the current request; this tool was not executed. Deliver within the current scope without calling tools.';
	}
	const guidance = scopeGuidance(scope.direct);
	if (scope.trimmed?.has(targetName)) {
		return `Tool not authorized: call_tool target ${targetName} was trimmed by the tool declaration limit and was not offered in the current request; it was not executed. ${guidance}`;
	}
	if (!options?.isMcp && !isDeferredTool(targetName) && targetName !== deferredInvokeName && scope.direct.has(targetName)) {
		return `Call ${targetName} directly by name, without call_tool. No further search needed.`;
	}
	return `Tool not authorized: call_tool target ${targetName} was not offered in the current request and was not executed. ${guidance}`;
}

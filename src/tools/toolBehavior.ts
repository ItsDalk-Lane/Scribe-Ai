import type { PreparedTool, ToolBehaviorFinal, ToolBehaviorInitial, ToolBehaviorHint, ToolContext, ToolDefinition, ToolImpact } from '../types';
import { approvalEffects } from './support/approvalDecision';
import { toolMetadata } from './toolMetadata';

export function parallelAllowed(tool: ToolDefinition) {
	return toolMetadata(tool).parallel;
}

function withinBounds(value: readonly ToolImpact[], declared: readonly ToolImpact[]) {
	return Array.isArray(value) && value.every((effect: ToolImpact) => declared.includes(effect));
}

const concurrentReads = new Set<ToolImpact>(['file-read', 'directory-read', 'history-read']);

/** 仅包含本地读取的分支可以并发。路径在准备后还必须解析到本地并取得资源标识。 */
function parallelHint(effects: readonly ToolImpact[], key: boolean) {
	return effects.every(effect => concurrentReads.has(effect) || (key && effect === 'outside-vault'));
}

/** 初判只读取参数与场景。分类失败或缺少影响声明时只能串行。 */
export function classifyTool(tool: ToolDefinition, input: unknown, ctx: ToolContext): ToolBehaviorInitial {
	return initialBehavior(tool, tool.classify && (() => tool.classify!(input, ctx)));
}

export function initialBehavior(tool: ToolDefinition, classify?: () => ToolBehaviorHint | undefined): ToolBehaviorInitial {
	const { effects, parallel } = toolMetadata(tool);
	const fallback = { parallel: false, effects, requireResourceKey: false };
	if (!classify) return { ...fallback, parallel: parallel && parallelHint(effects, false) };
	try {
		const hint = classify();
		if (!hint || (hint.parallel !== undefined && typeof hint.parallel !== 'boolean')
			|| (hint.requireResourceKey !== undefined && typeof hint.requireResourceKey !== 'boolean')
			|| (hint.effects !== undefined && !withinBounds(hint.effects, effects))) {
			return fallback;
		}
		const scoped = tool.mcp ? effects : hint.effects ?? effects;
		const requireResourceKey = hint.requireResourceKey === true;
		return {
			parallel: parallel && hint.parallel === true && (!effects.length || scoped.length > 0)
				&& parallelHint(scoped, requireResourceKey),
			effects: scoped,
			requireResourceKey,
		};
	} catch {
		return fallback;
	}
}

/** 准备结果只补充事实，不能放宽并发资格、移除审批或变更工具身份。 */
export function finalizeBehavior(tool: ToolDefinition, initial: ToolBehaviorInitial, prepared: PreparedTool): ToolBehaviorFinal {
	const { resourceKeys: keys = [] } = prepared;
	const validKeys = Array.isArray(keys) && keys.every(key => typeof key === 'string' && key.trim().length > 0);
	const resourceKeys = validKeys ? [...new Set(keys)] : [];
	const metadata = toolMetadata(tool);
	const valid = !metadata.effects.includes('unknown') && (prepared.effects === undefined || withinBounds(prepared.effects, metadata.effects));
	// 越界事实不能被忽略，也不能代替原有上界。外部绑定始终保留完整的服务风险。
	const effects = new Set<ToolImpact>(tool.mcp || !valid ? metadata.effects : prepared.effects ?? initial.effects);
	if (!valid) effects.add('unknown');
	if (prepared.approval) {
		for (const effect of approvalEffects(prepared.approval) ?? []) effects.add(effect);
	}
	const parallel = initial.parallel && metadata.parallel && !prepared.approval && !('resolvedTool' in prepared)
		&& (prepared.parallel === undefined || prepared.parallel === true) && validKeys && (!initial.requireResourceKey || resourceKeys.length > 0)
		&& [...effects].every(effect => concurrentReads.has(effect));
	return { parallel, resourceKeys, effects: [...effects], destructive: metadata.destructive };
}

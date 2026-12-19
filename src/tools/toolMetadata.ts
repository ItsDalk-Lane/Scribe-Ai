import type { ToolDefinition, ToolImpact, ToolMetadata } from '../types';

const remoteEffects: readonly ToolImpact[] = ['subprocess', 'network'];
const undeclared: readonly ToolImpact[] = ['unknown'];
const defaultResultLimit = 300_000;

/** 版本摘要沿用原始声明的次序和缺省值，不能把缺省改写为 false 或空数组。 */
export function metadataVersionFields(tool: ToolMetadata) {
	return [tool.isReadOnly, tool.destructive, tool.concurrentSafe, tool.effects, tool.maxResultSizeChars] as const;
}

/** 只在本地解析运行时默认值。会话内的 MCP 只读标记不授予本地并发或程序化读取资格。 */
export function toolMetadata(tool: ToolDefinition) {
	const effects: readonly ToolImpact[] = tool.mcp ? remoteEffects : Array.isArray(tool.effects) ? tool.effects : undeclared;
	const localRead = tool.isReadOnly === true && !tool.destructive && !tool.mcp;
	return {
		localRead,
		dialogReadOnly: tool.isReadOnly || tool.mcp?.dialogReadOnly === true,
		parallel: localRead && tool.concurrentSafe === true && !effects.includes('unknown'),
		destructive: Boolean(tool.destructive),
		effects,
		maxResultSizeChars: tool.maxResultSizeChars ?? defaultResultLimit,
	};
}

export function resultLimit(entry: ToolDefinition, target: ToolDefinition) {
	return Math.min(toolMetadata(entry).maxResultSizeChars, toolMetadata(target).maxResultSizeChars);
}

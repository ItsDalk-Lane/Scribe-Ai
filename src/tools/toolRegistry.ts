import { createHash } from 'node:crypto';
import { metadataVersionFields } from './toolMetadata';
import type { RegisteredTool, ToolDefinition, ToolModule, ToolRegistry } from '../types';

type Category = RegisteredTool['category'];
interface ModuleOptions {
	exemption?: RegisteredTool['exemption'];
	/** 只用于名称范围固定的模块，避免查本地工具时加载外部连接和凭据。 */
	accepts?: (name: string) => boolean;
	configuration?: (name: string) => unknown;
}

// 只在注册模块时指定来源。复制工具、同名声明或准备结果都不会继承模块的特权。
const registrationKey = Symbol('tool registration');
type Registration = ModuleOptions & { category: Category };
type RegisteredModule = ToolModule & { [registrationKey]?: Registration };

export function registerModule(category: Category, create: ToolModule, options: ModuleOptions = {}): ToolModule {
	return Object.assign(() => create(), { [registrationKey]: { ...options, category } });
}

function registration(tool: ToolDefinition, provider: number, module?: Registration): RegisteredTool {
	const category = tool.mcp ? 'mcp' : module?.category ?? 'standard';
	const dynamic = Boolean(module?.configuration) || category === 'shell' || category === 'automation';
	const source = tool.mcp ? 'mcp' : dynamic ? 'dynamic' : 'builtin';
	// 身份区分同一注册表内的提供方。配置快照只保存摘要，MCP 沿用服务端的绑定。
	const id = JSON.stringify([source, category, tool.name]);
	const version = tool.mcp?.binding ?? createHash('sha256').update(JSON.stringify([
		provider, tool.inputSchema, tool.description, ...metadataVersionFields(tool),
		module?.configuration?.(tool.name),
	])).digest('hex');
	return { tool, id, version, category, source, ...(!tool.mcp && module?.exemption && { exemption: module.exemption }) };
}

export function unscopedTool(tool: ToolDefinition): RegisteredTool {
	return registration(tool, -1);
}

export function lookupTool(registry: ToolRegistry, name: string): RegisteredTool | undefined {
	if (registry.lookup) return registry.lookup(name);
	// 简化注册表不具备任何内置模块的特殊授权。
	const tool = registry.find(name);
	return tool && unscopedTool(tool);
}

export function createToolRegistry(modules: RegisteredModule[]): ToolRegistry {
	// 模块会随配置和连接变化。仅收集本次查询的可用项，不能靠先后顺序覆盖同名工具。
	function collect(name?: string) {
		const found = new Map<string, { tool: ToolDefinition; provider: number }>();
		for (const [provider, create] of modules.entries()) {
			const accepts = create[registrationKey]?.accepts;
			if (name !== undefined && accepts && !accepts(name)) continue;
			for (const tool of create()) {
				if (name !== undefined && tool.name !== name) continue;
				if (tool.isAvailable && !tool.isAvailable()) continue;
				if (found.has(tool.name)) throw new Error(`Duplicate tool name: ${tool.name}`);
				found.set(tool.name, { tool, provider });
			}
		}
		return found;
	}
	return {
		all: () => Array.from(collect().values(), entry => entry.tool),
		find: name => collect(name).get(name)?.tool,
		lookup(name) {
			const entry = collect(name).get(name);
			if (!entry) return;
			return registration(entry.tool, entry.provider, modules[entry.provider]?.[registrationKey]);
		},
	};
}

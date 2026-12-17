import type { App } from 'obsidian';
import { askUserQuestion } from './askUserQuestion';
import { backupTools } from './backupTools';
import { conversationTools } from './conversationTools';
import { chatTaskTools } from './chatTaskTools';
import { createToolExecutor } from './executor';
import { goalTools } from './goalTool';
import { memoryTools } from './memoryTools';
import { planTools } from './planTools';
import { readTools } from './readTools';
import { skillTools } from './skillTools';
import { searchTools } from './searchTools';
import { subagentTools } from './subagentTools';
import { taskTools } from './taskTools';
import { structuredOutputTool } from './structuredOutputTool';
import type { McpManager } from './external/mcp';
import { createMcpTools } from './external/mcpTools';
import { browserTools } from './external/browserTools';
import { deferredTools } from './deferredTools';
import { ShellJobs } from './external/shellJobs';
import type { ShellJobHistory } from './external/shellJobs';
import { shellTools } from './external/shellTool';
import { workspaceTools } from './workspaceTools';
import { writeTools } from './writeTools';
import { programmaticReadTools } from './programmaticRead';
import { skillAppTool } from './skillAppTool';
import type { ToolExecutor, ToolLayer, ToolModule, ToolRegistry } from '../types';

export function createToolRegistry(modules: ToolModule[]): ToolRegistry {
	const all = () => modules.flatMap((module) => module()).filter((tool) => tool.isAvailable?.() ?? true);
	return {
		all,
		find(name) {
			// 模块可能依赖实时权限或连接。命中即停，不缓存下一次请求的可用性。
			for (const create of modules) {
				const match = create().find(tool => tool.name === name && (tool.isAvailable?.() ?? true));
				if (match) return match;
			}
			return undefined;
		},
	};
}

/** 工具层的统一出口：能力清单 + 统一执行入口 */
export function createToolLayer(history?: ShellJobHistory, mcp?: McpManager, cacheDirectory?: string, web: ToolModule = () => [], app?: App,
	media: ToolModule = () => [], shellPreference?: 'bash' | 'powershell', automationDraft: ToolModule = () => []): ToolLayer {
	const shellJobs = new ShellJobs(history, cacheDirectory);
	const external = { web, shell: () => shellTools(shellJobs, shellPreference), mcp: () => mcp ? createMcpTools(mcp) : [] };
	const browser = browserTools(app);
	const registry: ToolRegistry = createToolRegistry([
		readTools,
		() => writeTools(app),
		backupTools,
		searchTools,
		() => workspaceTools(app),
		programmaticReadTools((name) => registry.find(name), () => executor),
		skillAppTool(() => executor, name => registry.find(name)),
		() => taskTools(shellJobs),
		chatTaskTools,
		conversationTools,
		planTools,
		askUserQuestion,
		automationDraft,
		goalTools,
		subagentTools,
		structuredOutputTool,
		skillTools,
		memoryTools,
		external.web,
		browser,
		media,
		external.shell,
		external.mcp,
		deferredTools(() => registry.all()),
	]);
	const executor: ToolExecutor = createToolExecutor(registry, cacheDirectory);
	return { registry, executor, external, shellJobs, mcp, disposeBrowser: browser.dispose };
}

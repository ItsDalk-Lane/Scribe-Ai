import type { App } from 'obsidian';
import { askUserQuestion } from './askUserQuestion';
import { batchTools } from './batchTools';
import { backupTools } from './backupTools';
import { conversationTools } from './conversationTools';
import { chatTaskTools } from './chatTaskTools';
import { createToolExecutor } from './executor';
import { goalTools } from './goalTool';
import { knowledgeTools } from './knowledgeTools';
import { createMemoryTools, memoryTools } from './memoryTools';
import { planTools } from './planTools';
import { readFilesTool } from './readFiles';
import { readTools } from './readTools';
import { skillTools } from './skillTools';
import { searchTools } from './searchTools';
import { subagentTools } from './subagentTools';
import { taskTools } from './taskTools';
import { structuredOutputTool } from './structuredOutputTool';
import type { McpManager } from './external/mcp';
import { createMcpTools } from './external/mcpTools';
import { browserTools } from './external/browserTools';
import { browserAvailable } from './external/browserHeadless';
import type { BrowserMode } from './external/browserHost';
import { deferredTools } from './deferredTools';
import { ShellJobs } from './external/shellJobs';
import type { ShellJobHistory } from './external/shellJobs';
import { shellModule } from './external/shellTool';
import { workspaceTools } from './workspaceTools';
import { writeTools } from './writeTools';
import { programmaticReadTools } from './programmaticRead';
import { skillAppTool } from './skillAppTool';
import { createToolRegistry, registerModule } from './toolRegistry';
import { isDirectMcpToolName } from './support/toolInput';
import type { ToolExecutor, ToolLayer, ToolModule, ToolRegistry } from '../types';

export { createToolRegistry };

/** 工具层的统一出口：能力清单 + 统一执行入口 */
export function createToolLayer(history?: ShellJobHistory, mcp?: McpManager, cacheDirectory?: string, web: ToolModule = () => [], app?: App,
	media: ToolModule = () => [], shellPreference?: 'bash' | 'powershell', automationDraft: ToolModule = () => [],
	browserMode?: () => BrowserMode, memoryRuntime?: () => import('../orchestration/memoryV2/runtime').MemoryPipeline): ToolLayer {
	const shellJobs = new ShellJobs(history, cacheDirectory);
	const external = { web, shell: shellModule(shellJobs, shellPreference), mcp: () => mcp ? createMcpTools(mcp) : [] };
	const browser = browserTools(app, browserMode ? { getMode: browserMode } : undefined);
	const jobTools = taskTools(shellJobs);
	const registry: ToolRegistry = createToolRegistry([
		readTools,
		readFilesTool(() => executor, name => registry.find(name)),
		() => writeTools(app),
		backupTools,
		batchTools(() => executor, name => registry.find(name)),
		searchTools,
		() => workspaceTools(app),
		programmaticReadTools((name) => registry.find(name), () => executor),
		skillAppTool(() => executor, name => registry.find(name)),
		registerModule('standard', () => jobTools, { exemption: 'job-stop' }),
		chatTaskTools,
		conversationTools,
		planTools,
		askUserQuestion,
		registerModule('automation', automationDraft),
		goalTools,
		subagentTools,
		structuredOutputTool,
		skillTools,
		knowledgeTools,
		memoryRuntime ? createMemoryTools(memoryRuntime) : memoryTools,
		external.web,
		browser,
		media,
		external.shell,
		registerModule('mcp', external.mcp, { accepts: isDirectMcpToolName }),
		deferredTools(() => registry.all(), host => browserAvailable(host, browserMode?.() ?? 'headless')),
	]);
	const executor: ToolExecutor = createToolExecutor(registry, cacheDirectory);
	return { registry, executor, external, shellJobs, mcp, disposeBrowser: browser.dispose };
}

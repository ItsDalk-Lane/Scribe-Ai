import { conversationSearch, conversationToolNames } from './conversationTools';
import { isDeepStrictEqual } from 'node:util';
import { toolExecutionInput } from './support/toolInput';
import { obsidianSearchToolName } from './workspaceTools';
import { sceneTools } from './toolVisibility';
import type { ToolContext, ToolDefinition, ToolModule } from '../types';

export const deferredSearchName = 'search_tools';
export const deferredInvokeName = 'call_tool';

interface ToolSearchPage {
	tools: unknown[];
	offset?: number;
	nextOffset?: number;
}

function searchJson(page: ToolSearchPage): string {
	return JSON.stringify(page).replaceAll('<', '\\u003c');
}

/** 低频内置工具不进常驻集合，按需搜索后调用。 */
export const deferredToolNames: ReadonlySet<string> = new Set([...conversationToolNames, 'list_skills', 'BrowserRead', 'BrowserAct']);

export function isDeferredTool(name: string): boolean {
	return deferredToolNames.has(name);
}

function objectArgs(input: unknown): Record<string, unknown> {
	if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('工具参数必须是对象。');
	return input as Record<string, unknown>;
}

/** 执行时按同一套场景重新判定，避免沿用组装请求时的旧许可。 */
function candidates(all: readonly ToolDefinition[], ctx: ToolContext): ToolDefinition[] {
	return sceneTools(all, ctx).filter((tool) => isDeferredTool(tool.name));
}

function definition(tool: ToolDefinition) {
	return { name: tool.name, description: tool.description, inputSchema: tool.inputSchema };
}

export function replayDeferredSearch(content: string, builtins: readonly ToolDefinition[],
	mcp: ToolContext['mcpRun'], allowed: ToolContext['permissions']['canCallTool']): string {
	if (!content.startsWith('{')) return content;
	const unavailable = '按需工具定义已变更或不再获准。需要时请重新搜索。';
	try {
		const page = JSON.parse(content) as ToolSearchPage;
		if (!Array.isArray(page.tools)) return unavailable;
		const tools = page.tools.filter((entry): boolean => {
			if (!entry || typeof entry !== 'object' || !('name' in entry) || typeof entry.name !== 'string') return false;
			if ('tool' in entry) return mcp?.canReplay(JSON.stringify({ tools: [entry] }), allowed) === true;
			const builtin = builtins.find(({ name }) => name === entry.name && isDeferredTool(name));
			return Boolean(builtin && allowed(builtin) && isDeepStrictEqual(entry, definition(builtin)));
		});
		if (tools.length === page.tools.length) return content;
		// 筛掉条目后，原始续页位置仍保留，但剩余条目不再对应连续偏移。
		return tools.length || page.nextOffset !== undefined ? searchJson({ tools, nextOffset: page.nextOffset }) : unavailable;
	} catch {
		return unavailable;
	}
}

export function deferredTools(all: () => readonly ToolDefinition[]): ToolModule {
	return () => [{
		name: deferredSearchName,
		description: '按名称或用途搜索按需提供的工具（Obsidian 网页浏览器、本地 HTML、对话管理、技能清单、MCP）。知道英文工具名时只用工具名搜索。取得参数定义后用 call_tool 调用。翻页时沿用 query，把 nextOffset 填入 offset。',
		inputSchema: { type: 'object', properties: { query: { type: 'string' }, offset: { type: 'integer', minimum: 0 } },
			required: ['query'], additionalProperties: false },
		isReadOnly: true,
		concurrentSafe: true,
		prepare(input, ctx) {
			const args = objectArgs(input);
			const query = typeof args.query === 'string' ? args.query.trim().toLowerCase() : '';
			const offset = typeof args.offset === 'number' && Number.isSafeInteger(args.offset) && args.offset >= 0 ? args.offset : 0;
			const words = query.split(/\s+/).filter(Boolean);
			const conversations = conversationSearch(query);
			return { run: () => {
				const allowed = (tool: ToolDefinition) => ctx.permissions.canCallTool(tool);
				const matching = candidates(all(), ctx).filter((tool) => {
					if (words.includes(tool.name.toLowerCase())) return true;
					if (conversations && conversationToolNames.has(tool.name)) return conversations.has(tool.name);
					const text = (tool.name + ' ' + tool.description).toLowerCase();
					return words.every((word) => text.includes(word));
				});
				const batch = matching.slice(offset, offset + 5).map(definition);
				if (offset + batch.length < matching.length) {
					return searchJson({ tools: batch, offset, nextOffset: offset + batch.length });
				}
				// 统一偏移先经过内置候选，再进入 MCP 目录。MCP 的页长可能还受参数预算限制。
				const mcp = ctx.mcpRun?.search({ query, offset: Math.max(0, offset - matching.length) }, allowed);
				if (mcp?.startsWith('{')) {
					const remote = JSON.parse(mcp) as ToolSearchPage;
					return searchJson({ tools: [...batch, ...remote.tools], offset,
						nextOffset: remote.nextOffset === undefined ? undefined : matching.length + remote.nextOffset });
				}
				if (batch.length) return searchJson({ tools: batch, offset });
				return mcp ?? '没有更多匹配的按需工具。';
			} };
		},
	}, {
		name: deferredInvokeName,
		description: '调用按需提供的工具。name 填工具名，arguments 按该工具的参数定义填写（不要再放 intent）。审批与权限按被调用的真实工具执行。',
		inputSchema: { type: 'object', properties: { name: { type: 'string' }, arguments: { type: 'object', additionalProperties: true } },
			required: ['name', 'arguments'], additionalProperties: false },
		isReadOnly: false,
		// 通道可能触达删除对话这类不可逆操作，按最高风险标记。
		destructive: true,
		maxResultSizeChars: 100_000,
		async prepare(input, ctx) {
			const args = objectArgs(input);
			if (typeof args.name !== 'string') throw new Error('请提供要调用的工具名。');
			if (args.name === obsidianSearchToolName && ctx.task.request.workspace?.mode === 'directory') {
				throw new Error('该能力在通用工作区模式下不可用。');
			}
			const builtin = candidates(all(), ctx).find((tool) => tool.name === args.name);
			if (builtin) {
				if (!ctx.permissions.canCallTool(builtin)) throw new Error('当前任务无法调用这个工具。');
				return { ...await builtin.prepare(toolExecutionInput(args.arguments ?? {}), ctx), resolvedTool: builtin };
			}
			const remote = ctx.mcpRun?.resolve(args.name, (tool) => ctx.permissions.canCallTool(tool));
			if (remote) return { ...await remote.prepare(objectArgs(args.arguments ?? {}), ctx), resolvedTool: remote };
			throw new Error('当前场景没有这个工具，或 MCP 工具尚未搜索。请先用 search_tools 查询。');
		},
	}];
}
/** 历史记录与界面按真实工具名判断，经通道调用时先解包。 */
export function unwrapToolCall<T extends { name: string; input?: unknown }>(call: T): T {
	if (call.name !== deferredInvokeName) return call;
	const args = call.input as { name?: unknown; arguments?: unknown } | null | undefined;
	return typeof args?.name === 'string' ? { ...call, name: args.name, input: args.arguments } : call;
}

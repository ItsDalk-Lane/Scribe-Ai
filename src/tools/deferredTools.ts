import { conversationSearch, conversationToolNames } from './conversationTools';
import { isDeepStrictEqual } from 'node:util';
import { toolExecutionInput } from './support/toolInput';
import { obsidianSearchToolName } from './workspaceTools';
import { viewerEnabled } from './external/browserHost';
import { browserToolNames, requestedTool, toolKeywords } from './toolDiscovery';
import { sceneTools } from './toolVisibility';
import type { Message, ToolContext, ToolDefinition, ToolModule } from '../types';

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

/** 兼容既有调用通道，其他本机工具通过搜索直接加载独立定义，不经通道执行。 */
export const deferredToolNames: ReadonlySet<string> = new Set([...conversationToolNames, 'list_skills', ...browserToolNames]);

export function isDeferredTool(name: string): boolean {
	return deferredToolNames.has(name);
}

function objectArgs(input: unknown): Record<string, unknown> {
	if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('工具参数必须是对象。');
	return input as Record<string, unknown>;
}

/** 执行时按同一套场景重新判定，避免沿用组装请求时的旧许可。 */
function candidates(all: readonly ToolDefinition[], ctx: ToolContext): ToolDefinition[] {
	return sceneTools(all, ctx).filter(tool => !tool.mcp && tool.name !== deferredSearchName && tool.name !== deferredInvokeName
		&& ctx.permissions.canCallTool(tool));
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
			const builtin = builtins.find(({ name, mcp }) => !mcp && name === entry.name && name !== deferredInvokeName && name !== deferredSearchName);
			return Boolean(builtin && allowed(builtin) && (isDeepStrictEqual(entry, { name: builtin.name, direct: true })
				|| (isDeferredTool(builtin.name) && isDeepStrictEqual(entry, definition(builtin)))));
		});
		if (tools.length === page.tools.length) return content;
		// 筛掉条目后，原始续页位置仍保留，但剩余条目不再对应连续偏移。
		return tools.length || page.nextOffset !== undefined ? searchJson({ tools, nextOffset: page.nextOffset }) : unavailable;
	} catch {
		return unavailable;
	}
}

// 仅消费当前运行的真实工具回执。可见性和权限仍在本次组装时取交集。
export function discoveredTools(current: readonly Message[]): Set<string> | undefined {
	// 未检索与检索无结果需要区分，后者应允许模型换一种办法。
	let result: Set<string> | undefined;
	// 只查看最近一次模型回复之后的工具回执。并行检索共享下一次调用机会，此后只优先保留实际使用过的工具。
	for (let i = current.length - 1; i >= 0; i--) {
		const message = current[i]!;
		if (message.role === 'assistant') break;
		if (message.role !== 'tool' || message.toolName !== deferredSearchName) continue;
		result ??= new Set<string>();
		if (message.skipped || message.isError || !message.content.startsWith('{')) continue;
		try {
			const page = JSON.parse(message.content) as ToolSearchPage;
			if (!Array.isArray(page.tools)) continue;
			for (const item of page.tools) {
				if (!item || typeof item !== 'object' || !('name' in item) || typeof item.name !== 'string') continue;
				if ('direct' in item && item.direct === true) result.add(item.name);
				else result.add(deferredInvokeName);
			}
		} catch { /* 存量、截断或非结构化结果不恢复定义。 */ }
	}
	return result;
}

/** 自然语言优先匹配用途，精确名避免命中在说明里提及这个工具的其他工具。 */
function relevance(tool: ToolDefinition, words: string[], conversations: ReadonlySet<string> | undefined): number {
	const name = tool.name.toLowerCase();
	if (words.includes(name)) return 100;
	if (conversations) {
		if (tool.name === 'SearchChatHistory' && /(?:历史|记录|本轮|当前|history|current)/iu.test(words.join(' '))) return 95;
		return conversations.has(tool.name) ? 90 : 0;
	}
	const keywords = toolKeywords(tool.name);
	const description = (name + ' ' + keywords + ' ' + tool.description).toLowerCase();
	if (words.every(word => keywords.includes(word) || name.includes(word))) return 70;
	if (words.every(word => description.includes(word))) return 50;
	const phrase = words.join(' ');
	const tokens = new Set(phrase.match(/[a-z_]\w*/gu));
	if (tokens.has(name)) return 85;
	// 区分创建目录、写文件和建待办。仍只在当前场景可用且获准的候选中排序。
	if (tokens.has('mkdir') || /(?:新建|创建|建立)(?:一个)?(?:文件夹|目录)|\b(?:make|create) (?:a |new |a new )?(?:folder|director(?:y|ies))\b/iu.test(phrase)) {
		if (tool.name === 'Bash' || tool.name === 'PowerShell') return 80;
		if (tool.name === 'TaskCreate' && !requestedTool(tool.name, phrase)) return 0;
		if (tool.name === 'Write' && !/写入|写文件|新建文件(?!夹)|\b(?:write|file)\b/iu.test(phrase)) return 0;
	}
	if (!keywords) return 0;
	// 按用途词匹配不分词的中文短句和带介词的英文。单独一个泛词不足以扩展结果。
	const hits = keywords.split(' ').filter(word => word.length >= 2
		&& (/[a-z]/u.test(word) ? tokens.has(word) || tokens.has(word + 's') : phrase.includes(word)));
	const requested = !tool.name.startsWith('Task') && requestedTool(tool.name, phrase);
	if (hits.length >= 2 || hits.some(word => word.length >= 4) || requested) {
		return Math.min(49, hits.length * 10 + (requested ? 15 : 0));
	}
	return 0;
}

export function deferredTools(all: () => readonly ToolDefinition[]): ToolModule {
	return () => [{
		name: deferredSearchName,
		description: '按用途或名称找工具，可空格分隔多个名称。direct=true 的工具下一步直接调用，返回参数定义的用 call_tool。用原查询和 nextOffset 翻页。',
		inputSchema: { type: 'object', properties: { query: { type: 'string' }, offset: { type: 'integer', minimum: 0 } },
			required: ['query'], additionalProperties: false },
		isReadOnly: true,
		concurrentSafe: true,
		prepare(input, ctx) {
			const args = objectArgs(input);
			const query = typeof args.query === 'string' ? args.query.trim().toLowerCase() : '';
			if (query.length > 512) throw new Error('请用 512 个字符以内的用途或工具名称查询。');
			const offset = typeof args.offset === 'number' && Number.isSafeInteger(args.offset) && args.offset >= 0 ? args.offset : 0;
			const words = query.split(/[\s,，、]+/u).filter(Boolean);
			const conversations = conversationSearch(query);
			return { run: async () => {
				const allowed = (tool: ToolDefinition) => ctx.permissions.canCallTool(tool);
				const definitions = all();
				const available = candidates(definitions, ctx);
				const invoke = definitions.find(tool => tool.name === deferredInvokeName);
				const channel = Boolean(invoke && allowed(invoke));
				const exact = words.length > 0 && words.every(word => available.some(tool => tool.name.toLowerCase() === word));
				const ranked = available.map(tool => ({ tool, rank: relevance(tool, words, conversations) }))
					.filter(({ rank }) => exact ? rank === 100 : rank > 0)
					.sort((a, b) => b.rank - a.rank);
				// 高确信度的完整名称或整句命中优先，避免 file、text、JSON 等泛词连带加载无关工具。
				const threshold = (ranked[0]?.rank ?? 0) >= 70 ? 50 : 0;
				const matching = ranked.filter(({ rank }) => rank >= threshold);
				const batch = matching.slice(offset, offset + 5).map(({ tool }) => {
					const directBrowser = browserToolNames.has(tool.name) && ctx.app && viewerEnabled(ctx.app);
					return channel && isDeferredTool(tool.name) && !directBrowser ? definition(tool) : { name: tool.name, direct: true };
				});
				if (offset + batch.length < matching.length) {
					return searchJson({ tools: batch, offset, nextOffset: offset + batch.length });
				}
				// 统一偏移先经过内置候选，再进入 MCP 目录。MCP 的页长可能还受参数预算限制。
				const remoteSearch = !exact && channel && ctx.mcpRun?.canProject(allowed) ? ctx.mcpRun : undefined;
				// 冷启动时本机已有可用结果，无需为检索本机能力等待外部服务。已连接的候选仍一起返回。
				if (!batch.length && remoteSearch?.hasServers()) await remoteSearch.ready(allowed, ctx.signal);
				const mcp = remoteSearch?.search({ query, offset: Math.max(0, offset - matching.length) }, allowed);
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
		description: '调用查询到的工具，arguments 不含 intent。沿用真实权限与审批。',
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
			const builtin = isDeferredTool(args.name) && candidates(all(), ctx).find((tool) => tool.name === args.name);
			if (builtin) {
				if (!ctx.permissions.canCallTool(builtin)) throw new Error('当前任务无法调用这个工具。');
				return { ...await builtin.prepare(toolExecutionInput(args.arguments ?? {}), { ...ctx, toolName: builtin.name }), resolvedTool: builtin };
			}
			const remote = ctx.mcpRun?.resolve(args.name, (tool) => ctx.permissions.canCallTool(tool));
			if (remote) return { ...await remote.prepare(objectArgs(args.arguments ?? {}), { ...ctx, toolName: remote.name }), resolvedTool: remote };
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

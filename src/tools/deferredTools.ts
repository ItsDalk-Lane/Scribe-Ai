import { deferredToolNames } from './toolCatalog';
export { deferredToolNames } from './toolCatalog';
import { checkOutbound, ToolError } from './toolErrors';
import { adaptInvocation } from './toolCompatibility';
import { conversationSearch, conversationToolNames } from './conversationTools';
import { isDeepStrictEqual } from 'node:util';
import { createForwardParser, defineTool, objectSchema, textOutput } from './defineTool';
import { registerModule, unscopedTool } from './toolRegistry';
import { modelToolSpec } from './support/toolInput';
import { obsidianSearchToolName } from './workspaceTools';
import type { App } from 'obsidian';
import { browserAvailable } from './external/browserHeadless';
import { browserToolNames, requestedTool, toolKeywords, toolSearchInput } from './toolDiscovery';
import { sceneTools } from './toolVisibility';
import type { RegisteredTool, ToolContext, ToolDefinition, ToolModule } from '../types';

export const deferredSearchName = 'search_tools';
export const deferredInvokeName = 'call_tool';

interface ToolSearchPage {
	notice?: string;
	tools: unknown[];
	offset?: number;
	nextOffset?: number;
}

function searchJson(page: ToolSearchPage): string {
	return JSON.stringify(page).replaceAll('<', '\\u003c');
}

/** 兼容既有调用通道，其他本机工具通过搜索直接加载独立定义，不经通道执行。 */
export function isDeferredTool(name: string): boolean {
	return deferredToolNames.has(name);
}

const invokeSchema = objectSchema({
	name: { type: 'string' }, arguments: { type: 'object', additionalProperties: true },
}, ['name', 'arguments']);

export const parseDeferredInvocation = createForwardParser(invokeSchema, adaptInvocation);

/** 执行时按同一套场景重新判定，避免沿用组装请求时的旧许可。 */
function candidates(all: readonly ToolDefinition[], ctx: ToolContext): ToolDefinition[] {
	return sceneTools(all, ctx, 'execute').filter(tool => !tool.mcp && tool.name !== deferredSearchName && tool.name !== deferredInvokeName);
}

export function replayDeferredSearch(content: string, builtins: readonly ToolDefinition[],
	mcp: ToolContext['mcpRun'], allowed: ToolContext['permissions']['canCallTool']): string {
	if (!content.startsWith('{')) return content;
	const unavailable = 'Deferred tool changed or access revoked. Search again if needed.';
	try {
		const page = JSON.parse(content) as ToolSearchPage;
		if (!Array.isArray(page.tools)) return unavailable;
		const tools = page.tools.filter((entry): boolean => {
			if (!entry || typeof entry !== 'object' || !('name' in entry) || typeof entry.name !== 'string') return false;
			if ('tool' in entry) return mcp?.canReplay(JSON.stringify({ tools: [entry] }), allowed) === true;
			const builtin = builtins.find(({ name, mcp }) => !mcp && name === entry.name && name !== deferredInvokeName && name !== deferredSearchName);
			return Boolean(builtin && allowed(builtin) && (isDeepStrictEqual(entry, { name: builtin.name, direct: true })
				|| (isDeferredTool(builtin.name) && isDeepStrictEqual(entry, modelToolSpec(builtin)))));
		});
		if (tools.length === page.tools.length) return content;
		// 筛掉条目后，原始续页位置仍保留，但剩余条目不再对应连续偏移。
		return tools.length || page.nextOffset !== undefined ? searchJson({ tools, nextOffset: page.nextOffset }) : unavailable;
	} catch {
		return unavailable;
	}
}

/** 自然语言优先匹配用途，精确名避免命中在说明里提及这个工具的其他工具。 */
function relevance(tool: ToolDefinition, words: string[], conversations: ReadonlySet<string> | undefined): number {
	const name = tool.name.toLowerCase();
	if (words.includes(name)) return 100;
	const phrase = words.join(' ');
	// 搜索会话历史也可能是在找跨会话原话。先于会话管理工具的筛选，仍只参与已获准工具的排序。
	if (tool.name === 'SearchMemory'
		&& /原话|跨会话|回忆|(?:会话|聊天|对话)历史|\b(?:deep recall|memory history|past decisions?|across chats?)\b/iu.test(phrase)
		&& !/(?:本次|当前|这个|本)(?:会话|聊天|对话)|\b(?:this|current) (?:chat|conversation|session)\b/iu.test(phrase)) return 97;
	if ((tool.name === 'ReadFiles' || tool.name === 'BatchFiles' || tool.name === 'BatchTasks' || tool.name === 'Bash' || tool.name === 'PowerShell')
		&& requestedTool(tool.name, phrase)) return 89;
	if (tool.name === 'ArchiveConversations' && conversations?.has(tool.name)) return 96;
	if (tool.name === 'run_code' && requestedTool(tool.name, phrase)) return 87;
	if (conversations) {
		if (tool.name === 'SearchChatHistory' && /(?:历史|记录|本轮|当前|history|current)/iu.test(words.join(' '))) return 95;
		return conversations.has(tool.name) ? 90 : 0;
	}
	const keywords = toolKeywords(tool.name);
	const description = (name + ' ' + keywords + ' ' + tool.description).toLowerCase();
	if (words.every(word => keywords.includes(word) || name.includes(word))) return 70;
	if (words.every(word => description.includes(word))) return 50;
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

/** 复用已校验的路由名，每次都按当前场景、权限和连接重新绑定目标。 */
export function resolveDeferredTarget(name: string, ctx: ToolContext, lookup: (name: string) => RegisteredTool | undefined) {
	if (name === obsidianSearchToolName && ctx.task.request.workspace?.mode === 'directory') {
		throw new ToolError('tool-unavailable', 'This capability is unavailable in directory workspace mode.');
	}
	const target = isDeferredTool(name) ? lookup(name) : undefined;
	if (!target && !isDeferredTool(name) && !name.startsWith('mcp__')) {
		const direct = lookup(name);
		if (direct && !direct.tool.mcp) {
			if (candidates([direct.tool], ctx).length) {
				throw new ToolError('tool-unavailable', `Call ${name} directly by name, without call_tool. No further search needed.`);
			}
			if (!ctx.permissions.canCallTool(direct.tool)) {
				throw new ToolError('tool-not-authorized', `Tool not authorized: ${direct.tool.name}`);
			}
		}
	}
	if (target) {
		if (candidates([target.tool], ctx).length) {
			return target;
		}
		if (!ctx.permissions.canCallTool(target.tool)) {
			throw new ToolError('tool-not-authorized', `Tool not authorized: ${target.tool.name}`);
		}
		throw new ToolError('tool-unavailable', `Tool unavailable in current scene: ${target.tool.name}`);
	}
	// 远端按需选择和直接加载分别绑定，轻应用还可能限定服务范围。
	// 只在本次同步解析内复用同一对象的裁决，适配器返回其他对象时必须再核对。
	let checked: ToolDefinition | undefined;
	const remote = ctx.mcpRun?.resolve(name, tool => {
		const allowed = ctx.permissions.canCallTool(tool);
		checked = allowed ? tool : undefined;
		return allowed;
	});
	if (remote?.mcp && remote.name === name && (remote === checked || ctx.permissions.canCallTool(remote))) {
		return unscopedTool(remote);
	}
	const live = lookup(name);
	if (live?.tool.mcp) {
		if (!ctx.permissions.canCallTool(live.tool)) {
			throw new ToolError('tool-not-authorized', `Tool not authorized: ${live.tool.name}`);
		}
		throw new ToolError('mcp-definition-changed', 'MCP tool is not loaded or its definition has changed. Search again with search_tools before calling.');
	}
	if (name.startsWith('mcp__')) {
		throw new ToolError('mcp-definition-changed', 'MCP tool is not loaded or its definition has changed. Search again with search_tools before calling.');
	}
	throw new ToolError('tool-unavailable', 'Unavailable tool or undiscovered MCP tool. Use search_tools first.');
}

export function deferredTools(all: () => readonly ToolDefinition[], isBrowserEnabled?: (app: App) => boolean): ToolModule {
	const search = defineTool({
		name: deferredSearchName,
		description: 'Search by purpose or names. Call direct=true by name, others via call_tool. Page with query and nextOffset.',
		...toolSearchInput,
		...textOutput,
		isReadOnly: true,
		effects: ['history-read', 'network', 'subprocess'],
		concurrentSafe: true,
		classify(_input, ctx) {
			// 本机目录可并发。连接服务可能启动进程或发起网络请求。
			return ctx.mcpRun?.hasServers() ? { parallel: false } : { parallel: true, effects: ['history-read'] };
		},
		prepare(input, ctx) {
			const localOnly = !ctx.mcpRun?.hasServers();
			const query = input.query.trim().toLowerCase();
			if (query.length > 512) throw new Error('Search by purpose or tool name in at most 512 characters.');
			const offset = input.offset ?? 0;
			const words = query.split(/[\s,，、]+/u).filter(Boolean);
			const conversations = conversationSearch(query);
			return { run: async () => {
				const allowed = (tool: ToolDefinition) => ctx.permissions.canCallTool(tool);
				const definitions = all();
				const available = candidates(definitions, ctx);
				const invoke = definitions.find(tool => tool.name === deferredInvokeName);
				const channel = Boolean(invoke && allowed(invoke));
				// 精确工具名即使刚被撤权，也不能退化成在其他工具的说明文字中模糊搜索。
				const exact = words.length > 0 && words.every(word => definitions.some(tool => !tool.mcp && tool.name.toLowerCase() === word));
				const ranked = available.map(tool => ({ tool, rank: relevance(tool, words, conversations) }))
					.filter(({ rank }) => exact ? rank === 100 : rank > 0)
					.sort((a, b) => b.rank - a.rank);
				// 高确信度的完整名称或整句命中优先，避免 file、text、JSON 等泛词连带加载无关工具。
				const threshold = (ranked[0]?.rank ?? 0) >= 70 ? 50 : 0;
				const matching = ranked.filter(({ rank }) => rank >= threshold);
				const batch = matching.slice(offset, offset + 5).map(({ tool }) => {
					const directBrowser = browserToolNames.has(tool.name) && ctx.app && (isBrowserEnabled ? isBrowserEnabled(ctx.app) : browserAvailable(ctx.app));
					const directChat = ctx.callOrigin === 'model' && conversationToolNames.has(tool.name);
					const direct = !isDeferredTool(tool.name)
						|| (browserToolNames.has(tool.name) ? Boolean(directBrowser)
							: conversationToolNames.has(tool.name) ? Boolean(directChat) : true);
					return channel && isDeferredTool(tool.name) && !direct ? modelToolSpec(tool) : { name: tool.name, direct: true };
				});
				if (offset + batch.length < matching.length) {
					return searchJson({ tools: batch, offset, nextOffset: offset + batch.length });
				}
				// 统一偏移先经过内置候选，再进入 MCP 目录。MCP 的页长可能还受参数预算限制。
				// 准备时只获本地并发资格的调用不能在启动后升级到外部连接，也不能重放已执行的组员。
				if (localOnly && !exact && channel && ctx.mcpRun?.hasServers()) {
					const notice = 'MCP configuration changed. Only local tools searched. Search again for server tools.';
					return batch.length ? searchJson({ tools: batch, notice }) : notice;
				}
				const remoteSearch = !localOnly && !exact && channel && ctx.mcpRun?.canProject(allowed) ? ctx.mcpRun : undefined;
				// 冷启动时本机已有可用结果，无需为检索本机能力等待外部服务。已连接的候选仍一起返回。
				if (!batch.length && remoteSearch?.hasServers()) await remoteSearch.ready(allowed, ctx.signal, remote => remote ? checkOutbound(ctx) : ctx.checkAccess?.());
				const mcp = remoteSearch?.search({ query, offset: Math.max(0, offset - matching.length) }, allowed);
				if (mcp?.startsWith('{')) {
					const remote = JSON.parse(mcp) as ToolSearchPage;
					return searchJson({ tools: [...batch, ...remote.tools], offset,
						nextOffset: remote.nextOffset === undefined ? undefined : matching.length + remote.nextOffset });
				}
				if (batch.length) return searchJson({ tools: batch, offset });
				return mcp ?? 'No more matching deferred tools.';
			} };
		},
	});
	const invoke = defineTool({
		name: deferredInvokeName,
		description: 'Invoke a discovered tool. Omit intent from arguments. Its permissions and approvals still apply.',
		inputSchema: invokeSchema,
		...textOutput,
		asyncPreparation: true,
		isReadOnly: false,
		effects: ['tool-call'],
		// 通道可能触达删除对话这类不可逆操作，按最高风险标记。
		destructive: true,
		maxResultSizeChars: 100_000,
		prepare() { throw new Error('Deferred tools must run through the executor.'); },
	});
	return registerModule('channel', () => [search, { ...invoke }]);
}
/** 历史记录与界面按真实工具名判断，经通道调用时先解包。 */
export function unwrapToolCall<T extends { name: string; input?: unknown }>(call: T): T {
	if (call.name !== deferredInvokeName) return call;
	const args = call.input as { name?: unknown; arguments?: unknown } | null | undefined;
	return typeof args?.name === 'string' ? { ...call, name: args.name, input: args.arguments } : call;
}

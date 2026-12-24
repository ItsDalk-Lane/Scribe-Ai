import { trackExternal } from '../support/completion';
import { checkOutbound } from '../toolErrors';
import { legacyToolSearch } from '../toolCompatibility';
import { toolMetadata } from '../toolMetadata';
import { Buffer } from 'node:buffer';
import { neutralizePromptTags } from '../../orchestration/context/promptXml';
import { defineTool, objectSchema, textOutput, type InferSchema, type ToolOperation } from '../defineTool';
import { toolSearchInput } from '../toolDiscovery';
import { imageContentSchema } from '../support/fileToolResults';
import { withToolIntent } from '../support/toolInput';
import { mcpDigest } from './mcp';
import { declarationFingerprint } from '../toolWindow';
import type { McpToolInfo } from './mcpConnection';
import type { McpLiveServer, McpManager } from './mcp';
import type { McpToolMetadata, ToolContext, ToolDefinition, ToolSpec } from '../../types';

const searchName = 'search_mcp_tools';

export function isReadOnlyMcpTool(tool: McpToolInfo): boolean {
	const { readOnlyHint, destructiveHint } = tool.annotations ?? {};
	return readOnlyHint === true && (destructiveHint === undefined || destructiveHint === false);
}

function alias(server: McpLiveServer['server'], name: string, kind: string): string {
	const slug = (value: string, length: number) => value.replace(/[^a-z0-9_-]/gi, '_').slice(0, length);
	const suffix = mcpDigest([server.id, kind, name]).slice(0, 12);
	return `mcp__${slug(server.name, 16)}__${slug(name, 24)}_${suffix}`;
}

// 外部 Schema 可能采用不同草案、引用和扩展。它原样用于发现和绑定，不能作为本地可信声明编译。
// 只约束传输边界和连接层已经转换好的回执，保留 i、intent 等远端业务字段。
const remoteArgs = { type: 'object', additionalProperties: true } as const;
const listResourcesArgs = { type: 'object', properties: {}, additionalProperties: false } as const;
const readResourceArgs = objectSchema({ uri: { type: 'string' } }, ['uri']);
const remoteOutput = objectSchema({
	content: { type: 'string' }, isError: { type: 'boolean' }, images: { type: 'array', items: imageContentSchema },
}, ['content', 'isError']);
type McpOutput = InferSchema<typeof remoteOutput>;
type McpTool = ToolDefinition & { mcp: McpToolMetadata };

function isWebSearch(tool: McpTool): boolean {
	if (tool.mcp.kind !== 'tool') return false;
	const label = `${tool.mcp.remoteName ?? ''} ${tool.description}`
		.replace(/([a-z\d])([A-Z])/gu, '$1 $2').replace(/[_-]+/gu, ' ');
	return /\b(?:web|internet|online|exa|tavily|brave|serper)\s+search\b|\bsearch(?:es|ing)?\s+(?:(?:for|the|public)\s+)*(?:web|internet)\b|网页搜索|搜索网页|联网搜索/iu.test(label);
}

const annotations = new Set(['description', 'title', '$comment', 'markdownDescription', 'markdownEnumDescriptions']);
const schemaGroups = new Set(['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas', 'dependencies']);
const schemaBranches = new Set(['additionalProperties', 'unevaluatedProperties', 'additionalItems', 'unevaluatedItems',
	'items', 'prefixItems', 'contains', 'propertyNames', 'allOf', 'anyOf', 'oneOf', 'not', 'if', 'then', 'else', 'contentSchema']);

function schemaAnnotations(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(schemaAnnotations);
	if (!value || typeof value !== 'object') return value;
	return Object.fromEntries(sortedEntries(value).map(([key, child]) => {
		if (annotations.has(key)) {
			if (typeof child === 'string') return [key, neutralizePromptTags(child)];
			if (Array.isArray(child)) return [key, child.map((entry: unknown) => typeof entry === 'string' ? neutralizePromptTags(entry) : entry)];
		}
		if (schemaGroups.has(key) && child && typeof child === 'object' && !Array.isArray(child)) {
			return [key, Object.fromEntries(sortedEntries(child).map(([name, schema]) => [name, schemaAnnotations(schema)]))];
		}
		return [key, schemaBranches.has(key) ? schemaAnnotations(child) : child];
	}));
}

function compare(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0;
}

function sortedEntries(value: object): [string, unknown][] {
	return Object.entries(value).sort(([a], [b]) => compare(a, b));
}

/** 远端工具发给模型的声明。会话记录恢复时由组装方拿场景里的定义调用它核对指纹，不必重建远端目录。 */
export function mcpDeclaration({ name, description, inputSchema, mcp }: McpTool): ToolSpec {
	return mcp.serverId === undefined ? withToolIntent({ name, description, inputSchema })
		: { name, description: neutralizePromptTags(description), inputSchema: schemaAnnotations(inputSchema) as Record<string, unknown> };
}

// Preserve JSON Schema argument literals when presenting the definition as model-visible text.
const discoveryJson = (value: unknown) => JSON.stringify(value).replaceAll('<', '\\u003c');

type RemoteTarget = McpLiveServer['tools'][number] | 'list_resources' | 'read_resource';

function remoteTool(live: McpLiveServer, target: RemoteTarget): McpTool {
	const { connection, server } = live;
	const remote = typeof target === 'string' ? undefined : target;
	const kind = remote ? 'tool' : 'resource';
	const name = typeof target === 'string' ? target : target.tool.name;
	const signature = remote?.signature;
	const dialogReadOnly = remote?.dialogReadOnly ?? false;
	const readOnly = remote ? isReadOnlyMcpTool(remote.tool) : false;
	const label = live.server.name + ' / ' + name;
	const binding = mcpDigest([live.generation, kind, name, signature, ...(dialogReadOnly ? [true] : [])]);
	const spec = {
		name: alias(server, name, kind),
		outputSchema: remoteOutput, emptyInput: true as const,
		render: (result: McpOutput) => Promise.resolve(result),
		resultError: 'mcp' as const,
		isReadOnly: readOnly,
		effects: ['subprocess', 'network'] as const,
		maxResultSizeChars: 100_000,
		beforeValidate(_ctx: ToolContext, input: unknown) {
			if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('MCP arguments must be an object.');
		},
	};
	// 三种入口共享审批和连接复核。各分支只接收由自己的参数声明推导出的值。
	function prepare(args: Record<string, unknown>, ctx: ToolContext,
		invoke: (signal: AbortSignal, owner: string, verify: () => void) => Promise<McpOutput>): ToolOperation<McpOutput> {
		const { signal, permissions, task, diagnosticOwner } = ctx;
		const combined = AbortSignal.any([signal, live.signal]);
		const dialog = task.request.conversationKind === 'dialog';
		const verify = () => {
			combined.throwIfAborted();
			const checked = server.type === 'stdio' ? ctx.checkAccess?.() : checkOutbound(ctx);
			if (checked !== tool && !permissions.canCallTool(tool)) throw new Error('MCP tool permissions changed.');
			live.verify(signature, signature ? name : undefined, dialog && dialogReadOnly);
		};
		const request = trackExternal(ctx, 'mcp', verify);
		const run = async () => {
			verify();
			// 自定义连接以调用接口为派发边界。内置传输在异步准备后还会再次核验。
			let checked = false;
			try {
				const result = await invoke(combined, diagnosticOwner ?? task.request.conversationId, () => {
					checked = true;
					verify();
					request.sent();
				});
				request.responded();
				return result;
			} catch (error) {
				if (!connection.reportsDispatch && !checked) request.sent();
				throw error;
			}
		};
		if (permissions.executionMode === 'full-access' || (dialog && (readOnly || dialogReadOnly))) return { independent: true, run };
		const details = live.connection.redact(JSON.stringify(args, null, 2));
		// 审批内容必须完整可见，避免隐藏发送给外部服务的参数。
		if (details.length > 65_536) throw new Error('MCP arguments exceed the full preview limit. Split the operation.');
		return { approval: {
			title: 'Approve MCP tool call', kind: 'mcp', target: label, after: details,
			reason: live.server.url
				? `Arguments will be sent to remote MCP server ${new URL(live.server.url).origin}.`
				: 'Arguments will be passed to the enabled local program.',
		}, approvalIdentity: binding, run };
	}
	const contract = remote ? defineTool({
		...spec, inputSchema: remoteArgs, modelInputSchema: remote.tool.inputSchema,
		description: `[${server.name} / ${name}]` + (remote.tool.description ? ' ' + remote.tool.description : ''),
		prepare: (args, ctx) => prepare(args, ctx, (signal, owner, verify) => connection.callTool(name, args, signal, owner, verify)),
	}) : target === 'list_resources' ? defineTool({
		...spec, inputSchema: listResourcesArgs,
		description: `List MCP resources and resource templates from ${server.name}.`,
		prepare: (args, ctx) => prepare(args, ctx, (signal, owner, verify) => connection.listResources(signal, owner, verify)),
	}) : defineTool({
		...spec, inputSchema: readResourceArgs,
		description: `Read an MCP resource from ${server.name}. Use a listed URI or supply parameters from a resource template.`,
		fieldError: () => 'Specify a resource URI.',
		prepare(args, ctx) {
			if (!args.uri.trim()) throw new Error('Specify a resource URI.');
			return prepare(args, ctx, (signal, owner, verify) => connection.readResource(args.uri, signal, owner, verify));
		},
	});
	const tool: McpTool = {
		...contract,
		mcp: { kind, binding, label, serverId: live.server.id, connectionKey: live.connectionKey,
			...(kind === 'tool' && { remoteName: name }), ...(dialogReadOnly && { dialogReadOnly: true }) },
	};
	return tool;
}

const discoverTools = defineTool({
	name: searchName,
	description: 'Find MCP tools by server, name or purpose. Page with offset. Results include tool IDs and parameter schemas for tools and on-demand resource access.',
	...toolSearchInput,
	...textOutput,
	isReadOnly: true,
	effects: ['subprocess', 'network'],
	prepare(value, ctx) {
		return { run: () => ctx.mcpRun?.search(value, (tool) => ctx.permissions.canCallTool(tool)) ?? 'MCP tools disabled for this chat.' };
	},
});
const discovery: McpTool = { ...discoverTools, mcp: { kind: 'search', binding: searchName, label: 'Search MCP tools' } };

export function createMcpTools(manager: McpManager, serverId?: string): McpTool[] {
	const live = manager.live().filter(({ server }) => serverId === undefined || server.id === serverId);
	if (!manager.settings().servers.some((server) => server.enabled && (serverId === undefined || server.id === serverId))) return [];
	const tools = live.flatMap((entry) => {
		const tools = entry.tools.map(target => remoteTool(entry, target));
		if (entry.resources) tools.push(remoteTool(entry, 'list_resources'), remoteTool(entry, 'read_resource'));
		return tools;
	}).sort((a, b) => compare(a.name, b.name));
	// 搜索与调用通道已泛化为通用延迟工具，这里只返回远端定义。
	return tools;
}

interface McpServerSnapshot {
	id: string;
	name: string;
	key: string;
	instructions?: string;
	revision: string;
}

export interface McpPromptWindow {
	tools?: McpTool[];
	servers?: McpServerSnapshot[];
	/** 可发现工具目录的字节上限，随连接快照确定一次；名单本身每次投影按实时场景重算。 */
	catalogRoom?: number;
	compaction?: string;
}

/** 消息参考块里 MCP 内容的当前快照：仍授权的服务说明与可发现工具，各带稳定身份（服务编号与连接配置指纹）。 */
export interface McpReference {
	instructions: { server: string; connection: string; name: string; text: string }[];
	tools: { server: string; connection: string; name: string; label: string }[];
}

/** 可发现工具目录的开头说明；目录每行是“服务 / 工具”。 */
export const mcpCatalogHeader = 'Only some authorized tool names are shown. Search by a single English tool name to get the parameters before calling.\n';

export function createMcpRun(manager: McpManager, targetServerId?: string, readOnly = false, window: McpPromptWindow = {}) {
	let published = window.tools;
	let offered = new Map<string, McpTool>();
	let hideWebSearch = false;
	const available = (tool: McpTool) => !hideWebSearch || !isWebSearch(tool);
	const selected = new Map<string, string>();
	const pending = new Map<string, string>();
	let searchBudget = 0;
	const target = () => targetServerId === undefined ? undefined : manager.settings().servers.find(({ id }) => id === targetServerId);
	const currentTools = () => createMcpTools(manager, targetServerId).filter((tool) => !readOnly || toolMetadata(tool).dialogReadOnly);
	const servers = () => manager.live().filter(({ server, tools }) =>
		(targetServerId === undefined || server.id === targetServerId)
		&& (!readOnly || tools.some(({ tool, dialogReadOnly }) => dialogReadOnly || isReadOnlyMcpTool(tool))))
		.map(({ server, connectionKey, generation, instructions, resources, tools }) => ({
			id: server.id, name: server.name, key: connectionKey, instructions,
			revision: mcpDigest([generation, server.name, instructions, resources, tools.map(({ signature, dialogReadOnly }) =>
				readOnly && dialogReadOnly ? `manual:${signature}` : signature).sort()]),
		})).sort((a, b) => compare(a.id, b.id));
	let initial = window.servers;
	let projected: ReturnType<typeof servers> | undefined;
	let projectedRevision: string | undefined;
	let catalogVisible = new Set<string>();
	/** 本次请求获准场景里的全部远端工具（含已直接声明的）；已交付的目录条目回放前据此核对。 */
	let scene = new Set<string>();
	/** 本次获准场景里的远端工具，按名称排序；目录候选每次从这里面按实时授权挑选。 */
	let catalogTools: McpTool[] = [];
	const helpers = (tool: McpTool) => tool.mcp.serverId === undefined;
	const remote = (tool: McpTool) => tool.mcp.serverId !== undefined;
	const definitionAllowed = ({ mcp }: McpTool) => mcp.serverId !== undefined && mcp.connectionKey !== undefined
		&& manager.allowsDefinition(mcp.serverId, mcp.connectionKey, mcp.remoteName);
	const revision = (live: ReturnType<typeof servers>) => mcpDigest([
		live,
		initial?.map(({ id, key }) => manager.allowsDefinition(id, key)),
		published?.filter(remote).map(definitionAllowed),
	]);

	function fit(items: McpTool[], limit: number): McpTool[] {
		return items.filter((tool) => {
			const size = Buffer.byteLength(JSON.stringify(mcpDeclaration(tool)));
			if (size > limit) return false;
			limit -= size;
			return true;
		});
	}

	/**
	 * 目录候选按实时场景计算：本次获准、仍可发现（没有在这次请求里直接声明）的远端工具，按名称排序，受同一字节上限约束。
	 * 名单不再冻结在首次投影：同一进程里晚连上的服务、后来启用的工具同样进入目录，重启后算出的名单也与此一致。
	 * 已交付的目录由会话记录原样回放，这里的增减只体现为后面追加的增量。
	 */
	const catalog = () => {
		const entries: McpReference['tools'] = [];
		if (!projected || window.catalogRoom === undefined) return entries;
		let room = window.catalogRoom;
		for (const { mcp } of catalogTools) {
			if (!mcp.serverId || !mcp.connectionKey || !mcp.remoteName || !catalogVisible.has(JSON.stringify([mcp.serverId, mcp.remoteName]))) continue;
			const server = projected.find(({ id }) => id === mcp.serverId)?.name;
			if (!server) continue;
			room -= Buffer.byteLength(`${server} / ${mcp.remoteName}\n`);
			if (room < 0) break;
			entries.push({ server: mcp.serverId, connection: mcpDigest(mcp.connectionKey), name: mcp.remoteName, label: `${server} / ${mcp.remoteName}` });
		}
		return entries;
	};

	interface McpRestoreIdentity {
		server: string; connection: string; name?: string; important?: boolean; fingerprint?: string;
	}
	type McpRestoreState = 'ready' | 'recovered' | 'reconnecting' | 'timed-out' | 'disabled' | 'revoked'
		| 'failed' | 'auth' | 'definition-changed';
	let lastRestoreStatuses: { server: string; name?: string; state: McpRestoreState }[] = [];
	const liveDeclarationFingerprint = (identity: McpRestoreIdentity): string | undefined => {
		if (!identity.name) return undefined;
		const tool = createMcpTools(manager).find((candidate) => candidate.mcp.serverId === identity.server
			&& (candidate.mcp.remoteName === identity.name || candidate.mcp.kind === identity.name));
		return tool ? declarationFingerprint(mcpDeclaration(tool)) : undefined;
	};
	const restoreStatuses = (identities: readonly McpRestoreIdentity[], options: { wasConnecting?: ReadonlySet<string> } = {}) => {
		const seen = new Set<string>();
		const restored = new Map<string, boolean>();
		const wasRestored = (serverId: string): boolean => {
			if (restored.has(serverId)) return restored.get(serverId)!;
			const value = manager.consumeRestored(serverId);
			restored.set(serverId, value);
			return value;
		};
		const statuses: { server: string; name?: string; state: McpRestoreState }[] = [];
		for (const identity of identities) {
			const key = JSON.stringify([identity.server, identity.name ?? '']);
			if (seen.has(key)) continue;
			seen.add(key);
			const state = manager.savedConnectionState(identity.server, identity.connection, identity.name);
			let value: McpRestoreState;
			if (state === 'disabled') value = 'disabled';
			else if (state === 'changed') value = 'definition-changed';
			else if (state === 'revoked') value = 'revoked';
			else {
				const server = manager.serverState(identity.server);
				if (server === 'connecting') value = options.wasConnecting && !options.wasConnecting.has(identity.server) ? 'timed-out' : 'reconnecting';
				else if (server === 'auth') value = 'auth';
				else if (server === 'error') value = 'failed';
				else if (server === 'disabled') value = 'disabled';
				else if (server === 'ready') {
					// 先消费恢复标记，避免 wasConnecting 为真时短路跳过清理而在下一轮重复标为恢复。
					const restoredFlag = wasRestored(identity.server);
					const recovered = Boolean(options.wasConnecting?.has(identity.server)) || restoredFlag;
					if (identity.fingerprint !== undefined) {
						const live = liveDeclarationFingerprint(identity);
						if (live === undefined) value = 'revoked';
						else if (live !== identity.fingerprint) value = 'definition-changed';
						else value = recovered ? 'recovered' : 'ready';
					} else value = recovered ? 'recovered' : 'ready';
				} else value = 'disabled';
			}
			// waitForRestore 等待结束后仍在连接的记录统一标成“超时暂缺（仍在重连）”。
			if (value === 'reconnecting' && options.wasConnecting?.has(identity.server)) value = 'timed-out';
			statuses.push({ server: identity.server, ...(identity.name && { name: identity.name }), state: value });
		}
		return statuses;
	};

	return {
		advanceWindow(compaction: string) {
			if (window.compaction === compaction) return;
			window.compaction = compaction;
			window.servers = undefined;
			window.tools = undefined;
			window.catalogRoom = undefined;
			// The in-flight request still uses its offered bindings. Rebuild on the next projection.
		},
		/** 可发现工具目录的字节上限：本次连接快照确定一次，重启后可从会话记录沿用，直到真实压缩换窗。 */
		catalogRoom: () => window.catalogRoom,
		restoreCatalogRoom(room?: number) {
			if (window.catalogRoom === undefined && Number.isSafeInteger(room) && Number(room) > 0) window.catalogRoom = room;
		},
		serverState: (serverId: string) => manager.serverState(serverId),
		savedDefinitionAllowed: (identity: { server: string; connection: string; name?: string }) =>
			manager.allowsSavedDefinition(identity.server, identity.connection, identity.name),
		/** 仅所在服务仍在连接、且保存的服务身份与连接配置仍有效时，才保留占位等待原位恢复。 */
		canRestorePending: (identity: { server: string; connection: string; name?: string }) =>
			manager.serverState(identity.server) === 'connecting'
			&& manager.allowsSavedDefinition(identity.server, identity.connection, identity.name),
		/** 有界等待已保存或待恢复服务重连；禁用、撤权、配置变化和故障不会进入等待。 */
		async waitForRestore(identities: readonly McpRestoreIdentity[], signal: AbortSignal,
			timeoutMs?: number, beforeConnect?: (remote: boolean) => void, onWait?: () => void) {
			const eligible = identities.filter((identity) => manager.allowsSavedDefinition(identity.server, identity.connection, identity.name));
			const ids = [...new Set(eligible.map(({ server }) => server))];
			const wasConnecting = new Set(ids.filter((id) => manager.serverState(id) === 'connecting'));
			if (ids.length) {
				const explicit = timeoutMs !== undefined;
				if (explicit) {
					if (timeoutMs > 0) await manager.waitForServers(ids, signal, timeoutMs, beforeConnect, { onWait });
				} else {
					// 已加载工具与仅说明/目录引用分开估算，并行等待各自期限，低优先级慢连接不借用重要工具的长预算。
					const important = eligible.filter(({ important }) => important);
					const importantIds = new Set(important.map(({ server }) => server));
					const other = eligible.filter(({ server }) => !importantIds.has(server));
					const importantBudget = important.length ? manager.estimateRestoreWait(important) : 0;
					const otherBudget = other.length ? manager.estimateRestoreWait(other) : 0;
					const budgets = new Map<string, number>();
					for (const id of ids) budgets.set(id, importantIds.has(id) ? importantBudget : otherBudget);
					const total = Math.max(0, ...budgets.values());
					if (total > 0) await manager.waitForServers(ids, signal, total, beforeConnect, { fromConnectStart: true, onWait, serverTimeouts: budgets });
				}
			}
			const statuses = restoreStatuses(identities, { wasConnecting });
			const pending = [...new Set(statuses.filter(({ state }) => state === 'timed-out' || state === 'reconnecting').map(({ server }) => server))];
			if (pending.length) manager.markRestorePending(pending);
			lastRestoreStatuses = statuses;
			return statuses;
		},
		restoreStatuses(identities: readonly McpRestoreIdentity[]) {
			return restoreStatuses(identities);
		},
		lastRestoreStatuses: () => lastRestoreStatuses,
		serverLabel: (serverId: string) => manager.settings().servers.find((server) => server.id === serverId)?.name ?? serverId,
		targetName: () => target()?.name,
		/** 有没有已启用的服务，决定按需通道是否值得常驻。 */
		hasServers: () => readOnly ? servers().length > 0 : manager.settings().servers.some((server) => server.enabled),
		canProject: (allowed: (tool: ToolDefinition) => boolean) => allowed(discovery),
		async ready(allowed: (tool: ToolDefinition) => boolean, signal: AbortSignal, beforeConnect?: (remote: boolean) => void) {
			if (targetServerId !== undefined && !allowed(discovery)) {
				throw new Error('MCP tools unavailable. Check tool switches and chat mode.');
			}
			if (initial) return;
			const check = (remote: boolean) => {
				signal.throwIfAborted();
				if (!allowed(discovery)) throw new Error('MCP tools disabled for this chat.');
				beforeConnect?.(remote);
			};
			if (targetServerId === undefined) {
				if (!readOnly && allowed(discovery)) await manager.waitForRequired(signal, check);
				return;
			}
			const server = target();
			if (!server?.enabled) throw new Error('Selected MCP server disabled or removed. Check settings.');
			await manager.waitForServer(targetServerId, signal, check);
			const tools = currentTools();
			if (!manager.live().some(({ server }) => server.id === targetServerId)) {
				throw new Error(`MCP server "${server.name}" unavailable. Check connection settings.`);
			}
			if (!tools.some((tool) => remote(tool) && allowed(tool))) {
				throw new Error(`No tools available on MCP server "${server.name}". Check enabled tools.`);
			}
		},
		project(definitions: ToolDefinition[], maxBytes: number, enabled = definitions.some(({ mcp }) => Boolean(mcp)), hideBackupSearch = false, autoSlots = Infinity,
			include?: ReadonlyMap<string, string>) {
			// 聚焦场景不预发远端定义，但主动查询仍须有预算。
			searchBudget = Math.min(16_000, Math.floor(maxBytes));
			offered = new Map();
			hideWebSearch = hideBackupSearch;
			catalogVisible.clear();
			projected = undefined;
			projectedRevision = undefined;
			if (!enabled) return [];
			published = window.tools;
			initial = window.servers;
			projected = servers();
			initial = window.servers ??= projected;
			const all = definitions.filter((tool): tool is McpTool => Boolean(tool.mcp)).filter((tool) =>
				targetServerId === undefined || helpers(tool) || tool.mcp.serverId === targetServerId);
			const current = new Map(all.map((tool) => [tool.name, tool]));
			catalogVisible = new Set(all.filter(available).flatMap(({ mcp }) => mcp.remoteName && mcp.serverId ? [JSON.stringify([mcp.serverId, mcp.remoteName])] : []));
			scene = new Set(catalogVisible);
			catalogTools = all.filter(({ mcp }) => mcp.kind === 'tool').sort((a, b) => compare(a.name, b.name));
			if (!published) {
				const control = all.filter(helpers);
				const candidates = all.filter(({ mcp }) => mcp.kind === 'tool').sort((a, b) => compare(a.name, b.name));
				const total = candidates.reduce((size, tool) => size + Buffer.byteLength(JSON.stringify(mcpDeclaration(tool))), 0);
				const { loading, threshold } = manager.settings();
				const direct = targetServerId !== undefined || loading === 'direct' || (loading === 'auto' && total <= threshold);
				published = window.tools = fit([...control, ...(direct ? candidates : [])], maxBytes);
			}
			// 目录的字节上限随连接快照确定一次，之后的请求沿用，名单本身按实时场景重算。
			window.catalogRoom ??= Math.max(0, Math.min(2_600, Math.floor(maxBytes / 5)));
			for (const [name, binding] of pending) selected.set(name, binding);
			const validRemote = (tool: McpTool) => {
				const { name, mcp } = tool;
				if (!available(tool) || !definitionAllowed(tool)) return false;
				if (readOnly && !toolMetadata(tool).dialogReadOnly) return false;
				if (readOnly && mcp.dialogReadOnly && current.get(name)?.mcp.binding !== mcp.binding) return false;
				if (projected?.some(({ id }) => id === mcp.serverId) && !current.has(name)) return false;
				return current.get(name)?.mcp.binding === mcp.binding;
			};
			const chosen: McpTool[] = [];
			const chosenNames = new Set<string>();
			let usedBytes = 2;
			const add = (tool: McpTool) => {
				const entrySize = Buffer.byteLength(JSON.stringify(mcpDeclaration(tool))) + (chosen.length ? 1 : 0);
				if (usedBytes + entrySize > maxBytes) return false;
				chosen.push(tool);
				chosenNames.add(tool.name);
				usedBytes += entrySize;
				return true;
			};
			// 顺序：刚发现的工具优先，其后保留之前有效的声明，最后按自动名额补齐；全程严格受字节预算约束。
			for (const [name, binding] of pending) {
				const tool = all.find((candidate) => candidate.name === name);
				if (!tool || !remote(tool) || tool.mcp.binding !== binding || !validRemote(tool)) continue;
				selected.set(name, binding);
				if (!chosenNames.has(name)) add(tool);
			}
			for (const [name, binding] of include ?? []) {
				const tool = all.find((candidate) => candidate.name === name);
				if (!tool || !remote(tool) || tool.mcp.binding !== binding || !validRemote(tool)) continue;
				selected.set(name, binding);
				if (!chosenNames.has(name)) add(tool);
			}
			// 连接快照跨轮复用，自动模式的剩余名额必须随当前任务重算。用户点选与显式直出沿用原配置。
			const countLimited = targetServerId === undefined && manager.settings().loading === 'auto';
			const autoLimit = countLimited ? Math.max(0, Math.floor(autoSlots)) : Infinity;
			let autoCount = 0;
			for (const tool of published) {
				if (chosenNames.has(tool.name)) continue;
				if (tool.mcp.serverId === undefined) {
					if (!available(tool)) continue;
				} else if (!validRemote(tool)) continue;
				if (autoCount >= autoLimit) break;
				if (!add(tool)) continue;
				autoCount++;
			}
			for (const { mcp } of chosen) catalogVisible.delete(JSON.stringify([mcp.serverId, mcp.remoteName]));
			offered = new Map(chosen.map((tool) => [tool.name, tool]));
			projectedRevision = revision(projected);
			return chosen.map(mcpDeclaration);
		},
		/** 请求实际发出后清掉已处理的发现队列；之后只按窗口里保留的绑定跨轮复用。 */
		commitDiscovery() {
			pending.clear();
		},
		beforeSend() {
			if (projectedRevision !== undefined && projectedRevision !== revision(servers())) {
				throw new Error('MCP connection, tools or server instructions changed before sending. Retry.');
			}
		},
		instructions() {
			if (!projected) return [];
			return (initial ?? []).flatMap(({ id, name, key, instructions }) => instructions && manager.allowsDefinition(id, key)
				? [{ server: name, instructions }] : []);
		},
		directory() {
			if (!projected) return undefined;
			const entries = catalog();
			return entries.length ? mcpCatalogHeader + entries.map(({ label }) => label).join('\n') : undefined;
		},
		/** 本次请求不带 MCP 时为 undefined。说明取当前在线的内容，与目录条目一起带稳定身份，供会话记录保存与回放核对。 */
		reference(): McpReference | undefined {
			if (!projected) return undefined;
			return {
				instructions: projected.flatMap(({ id, name, key, instructions }) => instructions && manager.allowsDefinition(id, key)
					? [{ server: id, connection: mcpDigest(key), name, text: instructions }] : []),
				tools: catalog(),
			};
		},
		/**
		 * 已交付的参考块条目此刻是否仍获授权：服务在线且仍启用、连接配置未变、工具仍启用，
		 * 目录条目还须仍在本次请求获准的场景里。重连（连接代号变化）与工具改为直接声明都不影响。
		 */
		authorized(entry: { server: string; connection: string; name?: string }): boolean {
			const live = projected?.find(({ id }) => id === entry.server);
			if (!live || mcpDigest(live.key) !== entry.connection || !manager.allowsDefinition(live.id, live.key, entry.name)) return false;
			return entry.name === undefined || scene.has(JSON.stringify([entry.server, entry.name]));
		},
		changes() {
			if (!initial || !projected) return [];
			const previous = new Map(initial.map((server) => [server.id, server]));
			const latest = new Map(projected.map((server) => [server.id, server]));
			return [...new Set([...previous.keys(), ...latest.keys()])].flatMap((id) => {
				const was = previous.get(id);
				const now = latest.get(id);
				if (!now && was) return [`MCP service "${was.name}" disconnected or paused. Previous tools unavailable.`];
				if (now && !was) return [`MCP service "${now.name}" connected. Search for current definitions as needed.`];
				return now && now.revision !== was?.revision
					? [`MCP connection or catalog updated for "${now.name}". Search again before calling.`,
						...(now.instructions !== was?.instructions ? [now.instructions
							? `Current reference instructions for MCP service "${now.name}" (supersede previous instructions):\n${now.instructions.slice(0, 2_000)}`
							: `MCP service "${now.name}" withdrew its previous reference instructions.`] : [])] : [];
			});
		},
		label(name: string, input?: unknown) {
			const projectedTool = offered.get(name);
			if (projectedTool && name === 'call_tool') {
				const args = input as { name?: unknown } | undefined;
				return currentTools().find((tool) => tool.name === args?.name)?.mcp.label ?? projectedTool.mcp.label;
			}
			return projectedTool?.mcp.label;
		},
		canInvoke(tool: ToolDefinition) {
			return tool.mcp !== undefined && offered.get(tool.name)?.mcp.binding === tool.mcp.binding;
		},
		/** 发现回执仍有效时，恢复这次运行对该远程工具的调用绑定。 */
		admit(name: string, allowed: (tool: ToolDefinition) => boolean) {
			const tool = currentTools().find((candidate) => remote(candidate) && available(candidate) && candidate.name === name);
			if (!tool || !allowed(tool) || !definitionAllowed(tool)) return false;
			selected.set(name, tool.mcp.binding);
			pending.set(name, tool.mcp.binding);
			return true;
		},
		resolve(name: unknown, allowed: (tool: ToolDefinition) => boolean) {
			if (typeof name !== 'string') return;
			return currentTools().find((tool) => remote(tool) && available(tool) && tool.name === name && allowed(tool)
				&& selected.get(name) === tool.mcp.binding);
		},
		resolveAppTool(server: string, name: string, allowed: (tool: ToolDefinition) => boolean) {
			const matches = manager.settings().servers.filter(config => config.enabled
				&& (config.id === server || config.name === server));
			if (matches.length !== 1) return;
			return currentTools().find(tool => tool.mcp.serverId === matches[0]!.id && tool.mcp.kind === 'tool'
				&& tool.mcp.remoteName === name && tool.isReadOnly && !tool.destructive && allowed(tool));
		},
		canReplay(content: string, allowed: (tool: ToolDefinition) => boolean = () => true) {
			if (!content.startsWith('{')) return true;
			try {
				const result: unknown = JSON.parse(content);
				if (!result || typeof result !== 'object' || !('tools' in result) || !Array.isArray(result.tools)) return false;
				const current = new Map(currentTools().filter((tool) => remote(tool) && available(tool) && allowed(tool)).map((tool) => [tool.name, tool]));
				return result.tools.every((entry: unknown) => {
					if (!entry || typeof entry !== 'object' || !('name' in entry) || typeof entry.name !== 'string') return false;
					const tool = current.get(entry.name);
					if (!tool) return false;
					if ('inputSchema' in entry) {
						const { direct, ...definition } = entry as Record<string, unknown>;
						return (direct === undefined || direct === true)
							&& JSON.stringify({ ...mcpDeclaration(tool), tool: tool.mcp.label }) === JSON.stringify(definition);
					}
					return JSON.stringify({ name: tool.name, tool: tool.mcp.label, description: tool.description }) === JSON.stringify(entry);
				});
			} catch { return false; }
		},
		search(args: Record<string, unknown>, allowed: (tool: ToolDefinition) => boolean) {
			const { query: raw, offset = 0 } = legacyToolSearch(args);
			const query = raw.trim().toLowerCase();
			const keywords = query.split(/\s+/).filter(Boolean);
			const inventory = currentTools().filter((tool) => remote(tool) && available(tool) && allowed(tool));
			const identifiers = new Set(query.match(/[a-z0-9_][a-z0-9_.:/-]*/gu));
			const exact = inventory.filter(({ name, mcp }) => identifiers.has(name.toLowerCase())
				|| Boolean(mcp.remoteName && identifiers.has(mcp.remoteName.toLowerCase())));
			const matching = exact.length ? exact : inventory.filter((tool) =>
				keywords.every((keyword) => (tool.mcp.label + ' ' + tool.name + ' ' + tool.description).toLowerCase().includes(keyword)));
			const definitions = (tool: McpTool) => ({ ...mcpDeclaration(tool), tool: tool.mcp.label, direct: true });
			const fitting = matching.filter((tool) => Buffer.byteLength(discoveryJson(definitions(tool))) + 64 <= searchBudget);
			const batch: ReturnType<typeof definitions>[] = [];
			let remaining = searchBudget - 64;
			for (const tool of fitting.slice(offset, offset + 5)) {
				const entry = definitions(tool);
				remaining -= Buffer.byteLength(discoveryJson(entry)) + 1;
				if (remaining < 0) break;
				batch.push(entry);
				pending.set(tool.name, tool.mcp.binding);
			}
			if (!batch.length) return matching.length && !offset ? 'Matching MCP tool schema exceeds model capacity.' : 'No more matching MCP tools.';
			return discoveryJson({
				tools: batch,
				nextOffset: offset + batch.length < fitting.length ? offset + batch.length : undefined,
			});
		},
	};
}

export type McpRun = ReturnType<typeof createMcpRun>;

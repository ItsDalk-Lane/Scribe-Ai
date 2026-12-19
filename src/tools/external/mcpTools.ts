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

function spec({ name, description, inputSchema, mcp }: McpTool): ToolSpec {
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
	index?: { serverId: string; key: string; server: string; name: string }[];
	compaction?: string;
}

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
			const size = Buffer.byteLength(JSON.stringify(spec(tool)));
			if (size > limit) return false;
			limit -= size;
			return true;
		});
	}

	return {
		advanceWindow(compaction: string) {
			if (window.compaction === compaction) return;
			window.compaction = compaction;
			window.servers = undefined;
			window.tools = undefined;
			window.index = undefined;
			// The in-flight request still uses its offered bindings. Rebuild on the next projection.
		},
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
		project(definitions: ToolDefinition[], maxBytes: number, enabled = definitions.some(({ mcp }) => Boolean(mcp)), hideBackupSearch = false, autoSlots = Infinity) {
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
			if (!published) {
				const control = all.filter(helpers);
				const candidates = all.filter(({ mcp }) => mcp.kind === 'tool').sort((a, b) => compare(a.name, b.name));
				const total = candidates.reduce((size, tool) => size + JSON.stringify(spec(tool)).length, 0);
				const { loading, threshold } = manager.settings();
				const direct = targetServerId !== undefined || loading === 'direct' || (loading === 'auto' && total <= threshold);
				published = window.tools = fit([...control, ...(direct ? candidates : [])], maxBytes);
				if (candidates.length && (loading === 'auto' || published.length < control.length + candidates.length)) {
					let room = Math.min(2_600, maxBytes / 5);
					window.index = candidates.flatMap(({ mcp }) => {
						if (!mcp.serverId || !mcp.connectionKey || !mcp.remoteName) return [];
						const server = projected?.find(({ id }) => id === mcp.serverId)?.name;
						if (!server) return [];
						const item = { serverId: mcp.serverId, key: mcp.connectionKey, server, name: mcp.remoteName };
						room -= Buffer.byteLength(`${server} / ${item.name}\n`);
						return room >= 0 ? [item] : [];
					});
				}
			}
			for (const [name, binding] of pending) selected.set(name, binding);
			pending.clear();
			// 连接快照跨轮复用，自动模式的剩余名额必须随当前任务重算。用户点选与显式直出沿用原配置。
			const countLimited = targetServerId === undefined && manager.settings().loading === 'auto';
			const visible = published.filter((tool) => {
				const { name, mcp } = tool;
				if (mcp.serverId === undefined) return true;
				if (!available(tool) || !definitionAllowed(tool)) return false;
				if (readOnly && mcp.dialogReadOnly) return current.get(name)?.mcp.binding === mcp.binding;
				// Revisions keep the old declaration in the window; canInvoke still verifies the live binding.
				return !projected?.some(({ id }) => id === mcp.serverId) || current.has(name);
			}).slice(0, countLimited ? autoSlots : Infinity);
			for (const { mcp } of visible) catalogVisible.delete(JSON.stringify([mcp.serverId, mcp.remoteName]));
			offered = new Map(visible.map((tool) => [tool.name, tool]));
			projectedRevision = revision(projected);
			return visible.map(spec);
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
			const entries = window.index?.filter(({ serverId, key, name }) => manager.allowsDefinition(serverId, key, name)
				&& catalogVisible.has(JSON.stringify([serverId, name])));
			return entries?.length ? 'Only some authorized tool names are shown. Search by a single English tool name to get the parameters before calling.\n'
				+ entries.map(({ server, name }) => `${server} / ${name}`).join('\n') : undefined;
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
					if ('inputSchema' in entry) return JSON.stringify({ ...spec(tool), tool: tool.mcp.label }) === JSON.stringify(entry);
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
			const definitions = (tool: McpTool) => ({ ...spec(tool), tool: tool.mcp.label });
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

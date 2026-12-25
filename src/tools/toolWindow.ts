import { createHash } from 'node:crypto';
import type { McpToolMetadata, RunContext, ToolSpec } from '../types';

/** 声明随请求送出的方式：扁平列表，或随协议原生工具变更事件。 */
export type ToolTransport = 'flat' | 'native-additions' | 'native-changes' | 'native-deferred';

export interface ToolWindowEvent {
	/** 稳定的消息锚点；新增工具放在首次发现后的消息边界。 */
	anchor: string;
	tools?: ToolSpec[];
	removed?: string[];
}

export interface ToolWindowState {
	mode: ToolTransport;
	surface: string;
	initial: ToolSpec[];
	events: ToolWindowEvent[];
	/** 已处理并真正追加过工具的发现回执，历史重放时不再重复追加。 */
	processed: string[];
	/** 本轮见过但没有新增的回执（如重复搜索同一工具）：只用于本轮去重，不随会话记录保存，内容不变也就不触发保存。 */
	redundant?: string[];
	/** 已声明远程工具的绑定；定义变化后不再沿用旧授权。 */
	mcpBindings?: Record<string, string>;
	/** 最近一次实际发出的上下文压缩窗口标识；仅真实压缩/摘要换窗时变化。 */
	windowKey?: string;
	/** MCP 可发现目录的字节上限；首次投影或真实压缩换窗时确定，重启后沿用。 */
	mcpCatalogRoom?: number;
}

/** 跨轮复用的会话窗口宿主；只在请求真实发出后写入状态。 */
export interface ToolWindowHost {
	state?: ToolWindowState;
	/** 显式禁用、只读等隔离模式各自保留窗口，不覆盖主会话。 */
	isolated?: Record<string, ToolWindowState>;
	/** 模型路由、工作区与权限模式的指纹，由运行入口提供；会话记录里路由相同的窗口才能沿用。 */
	route?: string;
	/** 从会话记录读回的窗口；首次组装按当前有效工具与权限还原，提交后清空。 */
	restored?: SavedToolWindow;
	/** 最近一次成功写入会话记录的内容标识，内容不变时不重复写。 */
	saved?: string;
	/** 上一次没写成的窗口：下一次提交会被新的内容取代，本轮结束时补写一次。 */
	unsaved?: { window: SavedToolWindow; key: string };
	/** 请求实际发出后追加到会话记录；仅主聊天提供。 */
	persist?: (window: SavedToolWindow) => Promise<void>;
}

/** 会话记录里的声明只留名称与声明指纹，不保存定义正文。 */
export interface SavedToolDeclaration {
	name: string;
	fingerprint: string;
}

export interface SavedToolWindowEvent {
	anchor: string;
	tools?: SavedToolDeclaration[];
	removed?: string[];
}

/** 远端工具的稳定身份；连接代号每次重启都会变，不保存。 */
export interface SavedMcpIdentity {
	server: string;
	tool: string;
	/** 连接配置的指纹：同一服务编号下地址或配置也可能更换。 */
	connection: string;
}

/** 写入会话记录的主聊天工具声明窗口；试组装或未发出的请求不写。 */
export interface SavedToolWindow {
	/** 模型路由（目的地指纹与协议，不含地址和密钥）、工作区与权限模式的指纹；不含会话编号，分叉出的对话可以沿用。 */
	route: string;
	transport: ToolTransport;
	/** 子场景表面（含权限与固定工具契约版本）；缺省按主场景兼容旧记录。 */
	surface?: string;
	/** 提交时本轮已保存的消息数；从中间改写时丢弃其后的窗口，不留下未来状态。 */
	after: number;
	initial: SavedToolDeclaration[];
	events: SavedToolWindowEvent[];
	processed: string[];
	mcp?: Record<string, SavedMcpIdentity>;
	windowKey?: string;
	mcpCatalogRoom?: number;
}

export interface ToolWindowCandidate {
	spec: ToolSpec;
	mcpBinding?: string;
}

export interface ToolWindowDiscovery {
	anchor: string;
	names: string[];
}

export interface PlanToolWindowOptions {
	previous?: ToolWindowState;
	mode: ToolTransport;
	surface: string;
	reset: boolean;
	/** 当前任务首次选择出的工具名，用于新窗或重整。 */
	initialNames: readonly string[];
	/** 重整时的优先保留顺序（当前任务、刚发现、活跃工具等）。 */
	keepNames?: readonly string[];
	/** 超出软预算也必须保留的工具名。 */
	alwaysNames?: readonly string[];
	/** 普通续轮中新出现的当前任务必需工具。 */
	requiredNames?: readonly string[];
	/** 优先保留的控制工具与固定记忆工具；硬上限下先裁掉可选推荐。 */
	protectedNames?: readonly string[];
	turnAnchor: string;
	discoveries: readonly ToolWindowDiscovery[];
	candidates: ReadonlyMap<string, ToolWindowCandidate>;
	/** 当前消息里仍存在的锚点；压缩后清理无效的旧去重记录。 */
	validAnchors?: ReadonlySet<string>;
	softLimit?: number;
	/** 模型单次请求可声明的工具硬上限（默认 128）；超出时按优先级裁减。 */
	hardLimit?: number;
}

export interface ToolWindowPlan {
	state: ToolWindowState;
	/** 请求顶层声明的工具：原生模式是稳定首批，扁平模式是完整有序列表。 */
	requestTools: ToolSpec[];
	/** 当前仍可调用的工具（重放全部事件后）。 */
	active: ToolSpec[];
	/** 必要控制工具本身已超过硬上限：本轮工具不可用，拒绝直接或间接调用。 */
	unavailable?: boolean;
	/** 因硬上限被裁掉或整体不可用的工具名，执行阶段同样拒绝。 */
	trimmed?: string[];
}

export const defaultToolSoftLimit = 20;
export const toolDeclarationHardLimit = 128;

export function declarationOf({ name, description, inputSchema }: ToolSpec): string {
	return JSON.stringify([name, description, inputSchema]);
}

export function declarationFingerprint(spec: ToolSpec): string {
	return createHash('sha256').update(declarationOf(spec)).digest('hex');
}

/** 模型路由（服务商、模型、目的地指纹与协议）、工作区与权限模式；保持旧序列化以兼容附件/技能/文件等既存交付路由，仅思考档位不同仍共享同一工具窗口。 */
export function toolWindowRoute(model: RunContext['model'], destination: RunContext['modelDestination'], cwd: string,
	executionMode: RunContext['permissions']['executionMode']): string {
	return createHash('sha256').update(JSON.stringify([{ providerId: model.providerId, model: model.model },
		destination?.fingerprint ?? null, destination?.api ?? null, cwd, executionMode ?? null])).digest('hex');
}

/** 旧版本把思考档位一起算进窗口路由；兼容旧记录时按当前模型实际支持的档位拼出旧指纹。 */
function legacyToolWindowRoutes(model: RunContext['model'], destination: RunContext['modelDestination'], cwd: string,
	executionMode: RunContext['permissions']['executionMode'], levels?: readonly string[]): string[] {
	const reasonings = new Set<string>();
	if (typeof model.reasoning === 'string') reasonings.add(model.reasoning);
	if (levels?.length) for (const level of levels) reasonings.add(level);
	else for (const level of ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'off']) reasonings.add(level);
	const candidates: RunContext['model'][] = [model, { providerId: model.providerId, model: model.model },
		{ providerId: model.providerId, model: model.model, reasoning: null },
		...[...reasonings].map((reasoning) => ({ providerId: model.providerId, model: model.model, reasoning }))];
	const routes = new Set<string>();
	for (const candidate of candidates) {
		routes.add(createHash('sha256').update(JSON.stringify([candidate, destination?.fingerprint ?? null, destination?.api ?? null,
			cwd, executionMode ?? null])).digest('hex'));
	}
	return [...routes];
}

/** 窗口内容标识，不含消息位置：连续请求内容相同就不重复写会话记录。 */
export function savedToolWindowKey({ route, transport, surface, initial, events, processed, mcp, windowKey, mcpCatalogRoom }: SavedToolWindow): string {
	return JSON.stringify([route, transport, surface ?? null, initial, events, processed, mcp ?? null, windowKey ?? null, mcpCatalogRoom ?? null]);
}

/** 只保留与连接无关的稳定身份：服务编号、远端工具名（资源入口记类别）和连接配置的指纹，不写地址、命令或密钥。 */
function mcpIdentity(current: McpToolMetadata | undefined): SavedMcpIdentity | undefined {
	return current?.serverId && current.connectionKey
		? { server: current.serverId, tool: current.remoteName ?? current.kind, connection: createHash('sha256').update(current.connectionKey).digest('hex') }
		: undefined;
}

export function saveToolWindow(state: ToolWindowState, route: string, after: number,
	remote: (name: string) => McpToolMetadata | undefined): SavedToolWindow {
	// 占位定义沿用保存时的指纹，避免把空定义指纹写回会话记录。
	const declaration = (spec: ToolSpec): SavedToolDeclaration => spec.pending
		? { name: spec.name, fingerprint: spec.pending.fingerprint }
		: { name: spec.name, fingerprint: declarationFingerprint(spec) };
	const mcp: Record<string, SavedMcpIdentity> = {};
	for (const name of Object.keys(state.mcpBindings ?? {})) {
		const identity = mcpIdentity(remote(name));
		if (identity) mcp[name] = identity;
	}
	for (const spec of [...state.initial, ...state.events.flatMap((event) => event.tools ?? [])]) {
		if (spec.pending && !mcp[spec.name]) mcp[spec.name] = { ...spec.pending.identity };
	}
	return {
		route, transport: state.mode, after,
		...(state.surface !== 'default' && { surface: state.surface }),
		initial: state.initial.map(declaration),
		events: state.events.map((event) => ({ anchor: event.anchor,
			...(event.tools?.length && { tools: event.tools.map(declaration) }),
			...(event.removed?.length && { removed: [...event.removed] }) })),
		processed: [...state.processed],
		...(Object.keys(mcp).length && { mcp }),
		...(state.windowKey && { windowKey: state.windowKey }),
		...(state.mcpCatalogRoom !== undefined && { mcpCatalogRoom: state.mcpCatalogRoom }),
	};
}

/** 请求实际发出后才追加到会话记录，由派发路径等待完成；写入成功才记为已保存，失败则下次提交重试。 */
export function persistToolWindow(host: ToolWindowHost, state: ToolWindowState, after: number,
	remote: (name: string) => McpToolMetadata | undefined): Promise<void> | undefined {
	if (!host.route || !host.persist) return;
	const window = saveToolWindow(state, host.route, after, remote);
	const key = savedToolWindowKey(window);
	if (key === host.saved) {
		// 最新派发的内容与已落盘的相同：之前没写成的那份已被取代，不能再补写。
		host.unsaved = undefined;
		return;
	}
	// 记录写不进去不影响已经发出的请求：不记为已保存，留待下一次提交或本轮结束时补写。
	const unsaved = host.unsaved = { window, key };
	return host.persist(window).then(() => {
		host.saved = key;
		if (host.unsaved === unsaved) host.unsaved = undefined;
	}, () => undefined);
}

/** 本轮结束时补写一次没写成的窗口；仍然失败就只留下会话记录里已有的上一份。 */
export async function flushToolWindow(host: ToolWindowHost): Promise<void> {
	const { unsaved } = host;
	host.unsaved = undefined;
	if (!unsaved || !host.persist || unsaved.key === host.saved) return;
	await host.persist(unsaved.window).then(() => { host.saved = unsaved.key; }, () => undefined);
}

/** 主聊天的跨轮窗口取自会话记录：改写、替换或分叉后沿用的就是记录里仍有效的那一份。 */
export function restoreToolWindowHost(context: Pick<RunContext, 'model' | 'modelDestination' | 'cwd' | 'savedToolWindows' | 'recordToolWindow' | 'reasoningLevels'> & {
	permissions: Pick<RunContext['permissions'], 'executionMode'>;
}): ToolWindowHost {
	const route = toolWindowRoute(context.model, context.modelDestination, context.cwd, context.permissions.executionMode);
	const legacy = new Set(legacyToolWindowRoutes(context.model, context.modelDestination, context.cwd, context.permissions.executionMode, context.reasoningLevels));
	const restored = [...context.savedToolWindows ?? []].reverse().find((window) => window.route === route || legacy.has(window.route));
	return {
		route, ...(restored && { restored, saved: savedToolWindowKey(restored) }),
		persist: (window) => context.recordToolWindow?.(window) ?? Promise.resolve(),
	};
}

const transports = new Set<string>(['flat', 'native-additions', 'native-changes', 'native-deferred']);
const anchorLimit = 2048;
const nameLimit = 256;

function isDeclaration(value: unknown): boolean {
	if (!value || typeof value !== 'object') return false;
	const { name, fingerprint } = value as SavedToolDeclaration;
	return typeof name === 'string' && name.length > 0 && name.length <= nameLimit
		&& typeof fingerprint === 'string' && /^[a-f0-9]{64}$/u.test(fingerprint);
}

function isAnchorList(value: unknown): boolean {
	return Array.isArray(value) && value.length <= 4096
		&& value.every((item: unknown) => typeof item === 'string' && item.length > 0 && item.length <= anchorLimit);
}

/** 内容无效的窗口按没有记录处理，对话照常重建；它只是可重建的缓存，不参与对话完整性。 */
export function isSavedToolWindow(value: unknown): value is SavedToolWindow {
	if (!value || typeof value !== 'object') return false;
	const { route, transport, surface, after, initial, events, processed, mcp, windowKey, mcpCatalogRoom } = value as SavedToolWindow;
	return typeof route === 'string' && /^[a-f0-9]{64}$/u.test(route) && typeof transport === 'string' && transports.has(transport)
		&& (surface === undefined || typeof surface === 'string' && surface.length > 0 && surface.length <= 256)
		&& Number.isSafeInteger(after) && after >= 0
		&& Array.isArray(initial) && initial.length <= 2048 && initial.every(isDeclaration)
		&& Array.isArray(events) && events.length <= 2048 && events.every((event: unknown) => Boolean(event) && typeof event === 'object'
			&& typeof (event as SavedToolWindowEvent).anchor === 'string' && (event as SavedToolWindowEvent).anchor.length > 0
			&& (event as SavedToolWindowEvent).anchor.length <= anchorLimit
			&& ((event as SavedToolWindowEvent).tools === undefined || Array.isArray((event as SavedToolWindowEvent).tools)
				&& (event as SavedToolWindowEvent).tools!.every(isDeclaration))
			&& ((event as SavedToolWindowEvent).removed === undefined || Array.isArray((event as SavedToolWindowEvent).removed)
				&& (event as SavedToolWindowEvent).removed!.every((name: unknown) => typeof name === 'string' && name.length <= nameLimit)))
		&& isAnchorList(processed)
		&& (mcp === undefined || Boolean(mcp) && typeof mcp === 'object' && !Array.isArray(mcp)
			&& Object.values(mcp).every((item: unknown) => Boolean(item) && typeof item === 'object' && isIdentity(item as object)))
		&& (windowKey === undefined || typeof windowKey === 'string' && windowKey.length <= 4096)
		&& (mcpCatalogRoom === undefined || Number.isSafeInteger(mcpCatalogRoom) && mcpCatalogRoom > 0 && mcpCatalogRoom <= 1_000_000);
}

function isIdentity(value: object): boolean {
	const { server, tool, connection } = value as SavedMcpIdentity;
	return typeof server === 'string' && server.length > 0 && server.length <= 256
		&& typeof tool === 'string' && tool.length > 0 && tool.length <= 256
		&& typeof connection === 'string' && /^[a-f0-9]{64}$/u.test(connection);
}

/**
 * 按会话记录还原窗口，定义取自当前候选集。未给候选集时只用名称、锚点和去重记录，定义留空占位且不进入请求。
 * pending 判断某个已保存远端工具此刻是否只是所在服务仍在重连：返回真时以占位保留原位置、身份与定义指纹，
 * 不发送声明；服务连上且定义指纹一致后原位恢复，禁用、撤权、定义变化或故障都不保留占位。
 */
export function restoredToolWindow(saved: SavedToolWindow, candidates?: ReadonlyMap<string, ToolWindowCandidate>,
	rebound?: ReadonlyMap<string, string>, options: { pending?: (name: string, identity: SavedMcpIdentity) => boolean } = {}): ToolWindowState {
	const live = (declaration: SavedToolDeclaration): ToolSpec | undefined => {
		if (!candidates) return { name: declaration.name, description: '', inputSchema: {} };
		const candidate = candidates.get(declaration.name);
		// 内置工具以最新授权定义为准并留在原位；远端工具只有预校验通过、已改绑当前连接的才恢复。
		if (candidate?.spec && (!candidate.mcpBinding || rebound?.has(declaration.name))) return candidate.spec;
		const identity = saved.mcp?.[declaration.name];
		if (identity && options.pending?.(declaration.name, identity)) {
			return { name: declaration.name, description: '', inputSchema: {}, pending: { fingerprint: declaration.fingerprint, identity } };
		}
		return undefined;
	};
	const kept = (declarations: SavedToolDeclaration[] | undefined) => declarations?.flatMap((declaration) => live(declaration) ?? []);
	return {
		mode: saved.transport, surface: saved.surface ?? 'default',
		initial: saved.initial.flatMap((declaration) => live(declaration) ?? []),
		events: saved.events.flatMap((event) => {
			const tools = kept(event.tools);
			return tools?.length || event.removed?.length
				? [{ anchor: event.anchor, ...(tools?.length && { tools }), ...(event.removed?.length && { removed: [...event.removed] }) }] : [];
		}),
		processed: [...saved.processed],
		...(saved.windowKey && { windowKey: saved.windowKey }),
		...(saved.mcpCatalogRoom !== undefined && { mcpCatalogRoom: saved.mcpCatalogRoom }),
	};
}

/** 连接代号每次进程重启都会变：服务、远端工具名与连接配置指纹都未变，才改用当前连接的代号。 */
function sameRemoteTool(saved: SavedToolWindow, name: string, current: McpToolMetadata | undefined): boolean {
	const identity = saved.mcp?.[name];
	const live = mcpIdentity(current);
	return Boolean(identity && current?.binding && live?.server === identity.server && live.tool === identity.tool
		&& live.connection === identity.connection);
}

function savedFingerprint(saved: SavedToolWindow, name: string): string | undefined {
	return saved.initial.find(({ name: declared }) => declared === name)?.fingerprint
		?? saved.events.flatMap(({ tools }) => tools ?? []).find(({ name: declared }) => declared === name)?.fingerprint;
}

/**
 * 生成候选集之前先核对：身份或定义指纹对不上的远端工具不进入本次投影，
 * 既不会被重新选进重整后的首批，也不会登记为本轮可经通道调用。
 */
export function reboundMcpBinding(saved: SavedToolWindow, name: string, current: McpToolMetadata | undefined, declared?: ToolSpec): string | undefined {
	if (!sameRemoteTool(saved, name, current)) return undefined;
	const fingerprint = savedFingerprint(saved, name);
	return fingerprint === undefined || declared && declarationFingerprint(declared) === fingerprint ? current?.binding : undefined;
}

/** 重连中的占位工具在服务连上后重新绑定：服务、远端定义名、连接配置与定义指纹都一致才恢复，不扩大权限。 */
export function pendingMcpBinding(identity: SavedMcpIdentity, fingerprint: string, current: McpToolMetadata | undefined, declared?: ToolSpec): string | undefined {
	const live = mcpIdentity(current);
	if (!live || !current?.binding || live.server !== identity.server || live.tool !== identity.tool || live.connection !== identity.connection) return undefined;
	return declared && declarationFingerprint(declared) === fingerprint ? current.binding : undefined;
}

export function sortToolSpecs(tools: readonly ToolSpec[]): ToolSpec[] {
	return [...tools].sort((a, b) => a.name.localeCompare(b.name));
}

/** 按转录顺序重放首配与事件：新增追加，移除删除，同名再次声明原位更新。 */
export function replayToolSpecs(initial: readonly ToolSpec[], events: readonly ToolWindowEvent[]): ToolSpec[] {
	const active = new Map<string, ToolSpec>();
	for (const tool of initial) active.set(tool.name, tool);
	for (const event of events) {
		for (const name of event.removed ?? []) active.delete(name);
		for (const tool of event.tools ?? []) active.set(tool.name, tool);
	}
	return [...active.values()];
}

function uniqueNames(names: readonly (string | undefined)[]): string[] {
	const seen = new Set<string>();
	const result: string[] = [];
	for (const name of names) {
		if (!name || seen.has(name)) continue;
		seen.add(name);
		result.push(name);
	}
	return result;
}

function bindingsFor(names: readonly string[], candidates: ReadonlyMap<string, ToolWindowCandidate>): Record<string, string> | undefined {
	const bindings: Record<string, string> = {};
	for (const name of names) {
		const binding = candidates.get(name)?.mcpBinding;
		if (binding) bindings[name] = binding;
	}
	return Object.keys(bindings).length ? bindings : undefined;
}

const isPending = (spec: ToolSpec): spec is ToolSpec & { pending: NonNullable<ToolSpec['pending']> } => Boolean(spec.pending);

function enforceHardLimit(state: ToolWindowState, options: PlanToolWindowOptions, hardLimit: number): { state: ToolWindowState; unavailable?: boolean; trimmed?: string[] } {
	const declared = replayToolSpecs(state.initial, state.events).filter(tool => !isPending(tool));
	if (declared.length <= hardLimit) return { state };
	const protectedSet = new Set(options.protectedNames ?? []);
	const protectedCount = declared.filter(tool => protectedSet.has(tool.name)).length;
	if (protectedCount > hardLimit) {
		return { state: { ...state, initial: [], events: [] }, unavailable: true, trimmed: declared.map(tool => tool.name) };
	}
	const order = new Map(declared.map((tool, index) => [tool.name, index]));
	const always = new Set(options.alwaysNames ?? []);
	const keep = new Set(options.keepNames ?? []);
	const initial = new Set(options.initialNames);
	const rank = (name: string) => protectedSet.has(name) ? 0 : always.has(name) ? 1 : keep.has(name) ? 2 : initial.has(name) ? 3 : 4;
	const ordered = [...declared].sort((a, b) => rank(a.name) - rank(b.name) || (order.get(a.name)! - order.get(b.name)!));
	const allowed = new Set(ordered.slice(0, hardLimit).map(tool => tool.name));
	const trimmed = declared.filter(tool => !allowed.has(tool.name)).map(tool => tool.name);
	const filterSpecs = (tools: ToolSpec[] | undefined) => tools?.flatMap(tool => allowed.has(tool.name) ? [tool] : []);
	const events = state.events.flatMap(event => {
		const tools = filterSpecs(event.tools);
		const removed = event.removed?.filter(name => !allowed.has(name));
		if (event.tools && !tools?.length && !removed?.length) return [];
		return [{ ...event, ...(tools?.length ? { tools } : { tools: undefined }), ...(removed?.length ? { removed } : { removed: undefined }) }];
	});
	return { state: { ...state, initial: filterSpecs(state.initial) ?? [], events }, ...(trimmed.length ? { trimmed } : {}) };
}

export function planToolWindow(options: PlanToolWindowOptions): ToolWindowPlan {
	const { previous, mode, surface, candidates, discoveries } = options;
	const softLimit = Math.max(1, options.softLimit ?? defaultToolSoftLimit);
	const reset = options.reset || !previous || previous.mode !== mode || previous.surface !== surface;
	// 回执分两层记：真正追加过工具的随窗口保存；没有新增的（如重复搜索同一工具）只留在内存里用于本轮去重，不触发保存。
	const processed = new Set([...(previous?.processed ?? []), ...(previous?.redundant ?? [])]
		.filter((anchor) => !options.validAnchors || options.validAnchors.has(anchor)));
	const redundant = new Set((previous?.redundant ?? []).filter((anchor) => processed.has(anchor)));
	const initial = previous && !reset ? previous.initial : undefined;
	const take = (batch: ToolWindowDiscovery, active: Map<string, ToolSpec>, events: ToolWindowEvent[]) => {
		if (processed.has(batch.anchor)) return;
		processed.add(batch.anchor);
		const added = sortToolSpecs(uniqueNames(batch.names)
			.filter((name) => candidates.has(name) && !active.has(name))
			.map((name) => candidates.get(name)!.spec));
		if (!added.length) {
			redundant.add(batch.anchor);
			return;
		}
		events.push({ anchor: batch.anchor, tools: added });
		for (const tool of added) active.set(tool.name, tool);
	};
	const processedList = () => [...processed].filter((anchor) => !redundant.has(anchor));
	const memory = () => redundant.size ? { redundant: [...redundant] } : {};

	if (reset) {
		const freshDiscovered = discoveries
			.filter((batch) => !processed.has(batch.anchor))
			.flatMap((batch) => batch.names)
			.filter((name) => candidates.has(name));
		const always = uniqueNames([...(options.alwaysNames ?? []), ...freshDiscovered])
			.filter((name) => candidates.has(name));
		const keep = uniqueNames([...always, ...(options.keepNames ?? []), ...options.initialNames])
			.filter((name) => candidates.has(name));
		const chosen = [...always];
		for (const name of keep) {
			if (chosen.includes(name) || chosen.length >= softLimit) continue;
			chosen.push(name);
		}
		const initialTools = sortToolSpecs(chosen.map((name) => candidates.get(name)!.spec));
		const active = new Map(initialTools.map((tool) => [tool.name, tool]));
		const events: ToolWindowEvent[] = [];
		// 新窗把已有发现折进首批；历史回执只标记已处理，之后不再重复追加。
		for (const batch of discoveries) take(batch, active, events);
		const bindings = bindingsFor([...active.keys()], candidates);
		const state: ToolWindowState = {
			mode, surface, initial: initialTools, events, processed: processedList(), ...memory(),
			...(bindings && { mcpBindings: bindings }),
			...(previous?.windowKey && { windowKey: previous.windowKey }),
			...(previous?.mcpCatalogRoom !== undefined && { mcpCatalogRoom: previous.mcpCatalogRoom }),
		};
		const limited = enforceHardLimit(state, options, Math.max(1, options.hardLimit ?? toolDeclarationHardLimit));
		const plan = finish(limited.state, mode);
		return { ...plan, ...(limited.unavailable ? { unavailable: true } : {}), ...(limited.trimmed?.length ? { trimmed: limited.trimmed } : {}) };
	}

	const previousInitial = initial!;
	const active = new Map<string, ToolSpec>();
	const removed: string[] = [];
	const changed: ToolSpec[] = [];
	// 占位工具在连接成功且定义指纹一致时原位恢复；定义变化则撤下占位，等待正常发现流程再纳入，不借旧缓存恢复权限。
	const replacements = new Map<string, ToolSpec | null>();
	const declaredAll = replayToolSpecs(previousInitial, previous.events);
	for (const declared of declaredAll) {
		if (isPending(declared)) {
			const live = candidates.get(declared.name);
			if (live && live.mcpBinding) {
				if (declarationFingerprint(live.spec) === declared.pending.fingerprint) {
					replacements.set(declared.name, live.spec);
					active.set(declared.name, live.spec);
				} else replacements.set(declared.name, null);
			} else if (live) replacements.set(declared.name, null);
			continue;
		}
		const live = candidates.get(declared.name);
		if (!live) {
			active.delete(declared.name);
			removed.push(declared.name);
			continue;
		}
		if (declarationOf(live.spec) !== declarationOf(declared)) changed.push(live.spec);
		active.set(declared.name, live.spec);
	}
	const removedSet = new Set(removed);
	const replaceSpec = (tool: ToolSpec): ToolSpec | undefined => {
		if (!isPending(tool)) return removedSet.has(tool.name) ? undefined : tool;
		if (!replacements.has(tool.name)) return tool;
		return replacements.get(tool.name) ?? undefined;
	};
	// 已撤权的工具不再出现在初始声明或历史事件里；其余事件保持原位置可重放。无变化时沿用原数组。
	const initialChanged = removedSet.size > 0 || [...replacements.values()].some((spec) => spec !== null);
	const sanitizedInitial = initialChanged ? previousInitial.flatMap((tool) => replaceSpec(tool) ?? []) : previousInitial;
	const events: ToolWindowEvent[] = previous.events.flatMap((event) => {
		const tools = event.tools?.flatMap((tool) => replaceSpec(tool) ?? []);
		const removedNames = event.removed?.filter((name) => !removedSet.has(name));
		if (!tools?.length && !removedNames?.length) return [];
		return [{ ...event, ...(tools?.length && { tools }), ...(removedNames?.length && { removed: removedNames }),
			...(event.tools && !tools?.length && { tools: undefined }), ...(event.removed && !removedNames?.length && { removed: undefined }) }];
	});
	if (removed.length || changed.length) {
		if (changed.length) events.push({ anchor: options.turnAnchor, tools: sortToolSpecs(changed) });
	}
	for (const batch of discoveries) take(batch, active, events);
	const required = sortToolSpecs(uniqueNames(options.requiredNames ?? [])
		.filter((name) => candidates.has(name) && !active.has(name))
		.map((name) => candidates.get(name)!.spec));
	if (required.length) {
		events.push({ anchor: options.turnAnchor, tools: required });
		for (const tool of required) active.set(tool.name, tool);
	}
	const activeTools = [...active.values()];
	const bindings = bindingsFor(activeTools.map((tool) => tool.name), candidates);
	const state: ToolWindowState = {
		mode, surface, initial: sanitizedInitial, events, processed: processedList(), ...memory(),
		...(bindings && { mcpBindings: bindings }),
		...(previous.windowKey && { windowKey: previous.windowKey }),
		...(previous.mcpCatalogRoom !== undefined && { mcpCatalogRoom: previous.mcpCatalogRoom }),
	};
	const limited = enforceHardLimit(state, options, Math.max(1, options.hardLimit ?? toolDeclarationHardLimit));
	const plan = finish(limited.state, mode);
	return { ...plan, ...(limited.unavailable ? { unavailable: true } : {}), ...(limited.trimmed?.length ? { trimmed: limited.trimmed } : {}) };
}

function finish(state: ToolWindowState, mode: ToolTransport): ToolWindowPlan {
	const active = replayToolSpecs(state.initial, state.events).filter((tool) => !isPending(tool));
	const requestTools = mode === 'flat' || mode === 'native-deferred' ? active : state.initial.filter((tool) => !isPending(tool));
	return { state, requestTools, active };
}

/** 请求实际发送的工具事件：占位工具不发送声明，只剩占位的事件跳过。 */
export function visibleToolEvents(events: readonly ToolWindowEvent[]): ToolWindowEvent[] {
	return events.flatMap((event) => {
		const tools = event.tools?.filter((tool) => !isPending(tool));
		if (event.tools && !tools?.length && !event.removed?.length) return [];
		return [{ ...event, ...(tools?.length ? { tools } : { tools: undefined }), ...(event.removed?.length && { removed: [...event.removed] }) }];
	});
}

interface AnchorMessage {
	role: string;
	id?: string;
	toolCallId?: string;
	content?: string;
	toolCalls?: readonly { id: string }[];
}

function hashAnchorText(text: string): string {
	let hash = 2166136261;
	for (let index = 0; index < text.length; index++) {
		hash ^= text.charCodeAt(index);
		hash = Math.imul(hash, 16777619);
	}
	return `${(hash >>> 0).toString(36)}:${text.length}`;
}

/**
 * 为消息生成稳定锚点。工具回执的锚点带上所属助手回复（或其上下文签名），
 * 因此不同轮次复用同一个 toolCallId 也能区分；重试或历史回放的同一条记录仍得到同一个锚点。
 */
export function messageAnchorKeys(messages: readonly AnchorMessage[]): (string | undefined)[] {
	const seen = new Map<string, number>();
	const unique = (base: string) => {
		const count = seen.get(base) ?? 0;
		seen.set(base, count + 1);
		return count ? `${base}#${count}` : base;
	};
	let contextKey = 'start';
	let assistantKey: string | undefined;
	let assistantTools = new Map<string, string>();
	const keys: (string | undefined)[] = [];
	for (const message of messages) {
		let key: string | undefined;
		if (message.role === 'user') {
			if (message.id) key = 'u:' + message.id;
			else if (message.content) key = unique('u:' + hashAnchorText(message.content));
			if (key) contextKey = key;
		} else if (message.role === 'assistant') {
			if (message.id) key = 'a:' + message.id;
			else if (message.content || message.toolCalls?.length) {
				const signature = JSON.stringify({ content: message.content ?? '', toolCalls: message.toolCalls ?? [] });
				key = unique('a:' + contextKey + ':' + hashAnchorText(signature));
			}
			if (key) {
				assistantKey = key;
				assistantTools = new Map();
				for (const call of message.toolCalls ?? []) if (!assistantTools.has(call.id)) assistantTools.set(call.id, key);
			}
		} else if (message.role === 'tool' && message.toolCallId) {
			const owner = assistantTools.get(message.toolCallId) ?? assistantKey;
			key = owner ? `t:${owner}:${message.toolCallId}` : unique(`t:${contextKey}:${message.toolCallId}`);
		} else if (message.id) key = 'm:' + message.id;
		keys.push(key);
	}
	return keys;
}

/** 找到锚点后的消息边界；跟随连续工具回执，避免拆散工具批次。 */
export function anchorBoundary(messages: readonly AnchorMessage[], anchor: string): number | undefined {
	if (anchor === 'start') return 0;
	const keys = messageAnchorKeys(messages);
	const index = keys.findIndex((key) => key === anchor);
	if (index < 0) return undefined;
	let end = index + 1;
	while (end < messages.length && messages[end]?.role === 'tool') end++;
	return end;
}

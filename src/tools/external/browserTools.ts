import { setTimeout as delay } from 'node:timers/promises';
import { diffArrays } from 'diff';
import type { App, EventRef, WorkspaceLeaf } from 'obsidian';
import type { PreparedTool, Task, ToolContext, ToolModule } from '../../types';
import { fileToolInput, requiredText } from '../support/fileAccess';
import { snapshotCatalog } from './browserCatalog';
import { browserUrl, navigateViewer, readyViewer, rememberViewerOrigin, revealViewerWindow, timedViewerRequest, runInViewer, sourceUrl, viewerEnabled, viewerFrames, viewerGuest, viewerUrl, webViewerType } from './browserHost';
import type { BrowserControl, BrowserSnapshot, BrowserStep } from './browserPage';

import { extractDescription, extractSchema, prepareExtraction } from './browserExtract';
import { mergeTool } from './browserRecords';
import { prepareLocalHtml } from './browserLocalFile';
import { imageContent, MAX_IMAGE_BYTES } from '../support/imageData';

const pageSize = 20;
const maxSteps = 8;
const browserReadName = 'BrowserRead';
const browserActName = 'BrowserAct';

const tabParameter = { type: 'string', description: '由 BrowserRead 列表或 BrowserAct 打开网页时返回的标签编号。' };
const offsetParameter = { type: 'integer', minimum: 0 };
const stringParameter = { type: 'string', minLength: 1 };

function offset(input: unknown): number {
	if (input === undefined) return 0;
	if (typeof input !== 'number' || !Number.isSafeInteger(input) || input < 0) throw new Error('翻页偏移量必须是非负整数。');
	return input;
}

function visibleControl({ ref, label, role, state, displayTarget }: BrowserControl) {
	return { ref, role, ...(label && { label }), ...(state && { state }), ...(displayTarget && { target: displayTarget }) };
}

function snapshotPage(snapshot: BrowserSnapshot, limit = pageSize) {
	const controls = snapshot.controls.slice(0, limit).map(visibleControl);
	const text = snapshot.text.slice(0, limit);
	return { source: snapshot.source, title: snapshot.title, selectorHints: snapshot.selectorHints, viewport: snapshot.viewport, frameLayout: snapshot.frameLayout, controls, text,
		...((controls.length < snapshot.controls.length || snapshot.moreControls) && { nextControlOffset: snapshot.controlOffset + controls.length }),
		...((text.length < snapshot.text.length || snapshot.moreText) && { nextTextOffset: snapshot.textOffset + text.length }),
		...(snapshot.limited && { limited: true }) };
}

function snapshotDiff(before: BrowserSnapshot, after: BrowserSnapshot) {
	if (before.page !== after.page || before.location !== after.location) return { snapshot: snapshotPage(after) };
	const old = new Map(before.controls.map(control => [control.ref, control]));
	const current = new Set(after.controls.map(control => control.ref));
	const changedControls = after.controls.filter(control => JSON.stringify(old.get(control.ref)) !== JSON.stringify(control)).map(visibleControl);
	const removedControls = before.controls.filter(control => !current.has(control.ref)).map(control => control.ref);
	const chunks = diffArrays(before.text, after.text);
	const addedText = chunks.filter(chunk => chunk.added).flatMap(chunk => chunk.value);
	const removedText = chunks.filter(chunk => chunk.removed).flatMap(chunk => chunk.value);
	const moved = before.viewport.x !== after.viewport.x || before.viewport.y !== after.viewport.y;
	const layoutChanged = JSON.stringify(before.frameLayout) !== JSON.stringify(after.frameLayout);
	const changes = { changedControls, removedControls, addedText, removedText };
	const limited = Object.values(changes).some(lines => lines.length > pageSize) || before.limited || after.limited;
	return { source: after.source, ...(moved && { viewport: after.viewport }), ...(before.title !== after.title && { title: after.title }),
		...Object.fromEntries(Object.entries(changes).filter(([, lines]) => lines.length).map(([key, lines]) => [key, lines.slice(0, pageSize)])),
		...(layoutChanged && { frameLayout: after.frameLayout ?? null }),
		...(limited && { limited: true }), ...(!moved && !layoutChanged && before.title === after.title && !Object.values(changes).some(lines => lines.length) && { changed: false }) };
}

function browserSteps(input: unknown): BrowserStep[] {
	if (!Array.isArray(input) || !input.length || input.length > maxSteps) throw new Error('每批需要 1 至 8 个网页步骤。');
	return input.map(entry => {
		const data = fileToolInput(entry, ['action', 'ref', 'value', 'text']);
		if (data.action === 'wait') {
			const text = requiredText(data, 'text').trim();
			if (text.length > 160 || data.ref !== undefined || data.value !== undefined) throw new Error('等待步骤只接受 1 至 160 字的可见文本。');
			return { action: 'wait', text };
		}
		if (data.action === 'key' || data.action === 'scroll') {
			const value = requiredText(data, 'value');
			const ref = data.ref === undefined ? undefined : requiredText(data, 'ref');
			const allowed = data.action === 'scroll' ? ['up', 'down', 'left', 'right']
				: ['Enter', 'Escape', 'Tab', 'Shift+Tab', 'Space', 'Home', 'End', 'PageUp', 'PageDown', 'Up', 'Down', 'Left', 'Right', 'Backspace', 'Delete'];
			if (!allowed.includes(value) || data.text !== undefined) throw new Error('请使用工具定义中列出的按键或滚动方向。');
			return { action: data.action, ref, value };
		}
		const ref = requiredText(data, 'ref');
		if (!/^e\d{1,10}-\d{1,9}$/u.test(ref) || data.text !== undefined) throw new Error('请使用网页快照返回的控件编号。');
		if (data.action === 'click' && data.value === undefined) return { action: 'click', ref };
		if (data.action === 'fill' || data.action === 'select') {
			const value = requiredText(data, 'value', data.action === 'fill');
			if (value.length > 2_000) throw new Error('网页输入最多 2000 字。');
			return { action: data.action, ref, value };
		}
		throw new Error('网页步骤必须为 click、fill、select、wait、key 或 scroll。');
	});
}

type Viewer = Awaited<ReturnType<typeof readyViewer>>;
type Frame = ReturnType<typeof viewerFrames>[number];
interface ControlSession {
	origin: string;
	frameId?: number;
	frameOrigin?: string;
	snapshot: BrowserSnapshot;
	mainUrl: string;
	batchNavigation?: true;
}
type LocalMount = Awaited<ReturnType<Awaited<ReturnType<typeof prepareLocalHtml>>['mount']>>;

function frameById(guest: Viewer, id: unknown) {
	if (id === undefined) return undefined;
	const frame = viewerFrames(guest).find(item => item.frameTreeNodeId === id);
	if (!frame) throw new Error('内嵌页面已变化，请重新读取标签快照。');
	return frame;
}

async function waitForText(guest: Viewer, origin: string, text: string, signal: AbortSignal, frame?: Frame) {
	const deadline = Date.now() + 4_000;
	do {
		if (await runInViewer(guest, { kind: 'wait', origin, text }, signal, frame)) return;
		await delay(100, undefined, { signal });
	} while (Date.now() < deadline);
	throw new Error('在网页中等候指定文本超时。');
}

export function browserTools(app?: App) {
	const tabIds = new WeakMap<WorkspaceLeaf, string>();
	const access = new WeakMap<Task, WeakMap<WorkspaceLeaf, ControlSession>>();
	const busy = new WeakSet<WorkspaceLeaf>();
	const mounts = new Map<WorkspaceLeaf, LocalMount>();
	let layout: EventRef | undefined;
	let disposed = false;
	let nextTab = 1;
	const tabId = (leaf: WorkspaceLeaf) => {
		let id = tabIds.get(leaf);
		if (!id) { id = 'tab-' + nextTab++; tabIds.set(leaf, id); }
		return id;
	};
	const available = () => Boolean(app && 'internalPlugins' in app);
	const visible = ({ task, sideChat, subagentId }: Pick<ToolContext, 'task' | 'sideChat' | 'subagentId'>) =>
		!sideChat && !subagentId && !task.request.intent && task.request.conversationKind !== 'dialog';
	const check = (ctx: ToolContext) => {
		if (!app || !visible(ctx) || disposed) throw new Error('请在主会话的执行模式中使用网页浏览器。');
		if (!viewerEnabled(app)) throw new Error('Obsidian 核心插件「网页浏览器」尚未启用。请提示用户在「设置 → 核心插件 → 网页浏览器」中启用后重试。');
		return app;
	};
	const findTab = (host: App, id: unknown) => {
		const leaf = host.workspace.getLeavesOfType(webViewerType).find(item => tabIds.get(item) === id);
		if (!leaf) throw new Error('网页标签不可用。请用 BrowserRead 列出当前标签后重试。');
		return leaf;
	};
	const sessions = (task: Task) => {
		let tabs = access.get(task);
		if (!tabs) { tabs = new WeakMap(); access.set(task, tabs); }
		return tabs;
	};
	const source = (leaf: WorkspaceLeaf, raw: string) => sourceUrl(mounts.get(leaf)?.source(raw) ?? raw);
	async function capture(leaf: WorkspaceLeaf, guest: Viewer, origin: string, signal: AbortSignal, frame?: Frame, controlOffset = 0, textOffset = 0) {
		const snapshot = await runInViewer(guest, { kind: 'snapshot', origin, controlOffset, textOffset }, signal, frame) as BrowserSnapshot;
		snapshot.source = source(leaf, frame && frame.url !== 'about:srcdoc' ? frame.url : guest.getURL());
		for (const control of snapshot.controls) {
			if (control.target) control.displayTarget = source(leaf, control.target).slice(0, 500);
		}
		return snapshot;
	}
	function frames(leaf: WorkspaceLeaf, guest: Viewer) {
		const items = viewerFrames(guest).map(f => ({ frame: f.frameTreeNodeId, name: f.name, url: source(leaf, f.url) }));
		return items.length ? { frames: items } : {};
	}
	// 打开和读取主页面共享目录证据。摘要只省略长字段，不要求再访问一次才能取得样页网址。
	function mainPage(task: Task, leaf: WorkspaceLeaf, guest: Viewer, snapshot: BrowserSnapshot, summaryOnly: boolean, limit = pageSize) {
		const tab = tabId(leaf);
		const catalog = snapshotCatalog(task, snapshot);
		return JSON.stringify(summaryOnly
			? { tab, catalog, source: snapshot.source, selectorHints: snapshot.selectorHints, frameLayout: snapshot.frameLayout,
				...((snapshot.limited || snapshot.moreControls || snapshot.moreText) && { limited: true }) }
			: { tab, catalog, snapshot: snapshotPage(snapshot, limit), ...frames(leaf, guest) });
	}
	async function useTab<T>(leaf: WorkspaceLeaf, run: () => Promise<T>): Promise<T> {
		if (busy.has(leaf)) throw new Error('这个标签正在处理另一项网页操作，请稍后重试。');
		busy.add(leaf);
		try { return await run(); } finally { busy.delete(leaf); }
	}
	async function verifySession(ctx: ToolContext, leaf: WorkspaceLeaf, session: ControlSession) {
		const guest = await readyViewer(check(ctx), leaf, ctx.signal);
		if (sessions(ctx.task).get(leaf) !== session || guest.getURL() !== session.mainUrl) throw new Error('标签已变化，请重新读取。');
		const { page, location } = session.snapshot;
		await runInViewer(guest, { kind: 'verify', origin: session.frameOrigin ?? session.origin, page, location }, ctx.signal, frameById(guest, session.frameId));
		return guest;
	}
	async function load(ctx: ToolContext, leaf: WorkspaceLeaf, guest: Viewer, url: URL) {
		const tabs = sessions(ctx.task);
		tabs.delete(leaf);
		await timedViewerRequest(ctx.signal, () => guest.loadURL(url.href), 30_000);
		const current = await readyViewer(check(ctx), leaf, ctx.signal);
		const mainUrl = current.getURL();
		if (browserUrl(mainUrl)?.origin !== url.origin) return;
		const snapshot = await capture(leaf, current, url.origin, ctx.signal);
		if (snapshot.location !== mainUrl || current.getURL() !== mainUrl) throw new Error('页面已跳转，请重新读取。');
		const session = { origin: url.origin, mainUrl, snapshot };
		tabs.set(leaf, session);
		return session;
	}
	async function focusViewer(host: App, task: Task, leaf: WorkspaceLeaf) {
		const previous = host.workspace.getMostRecentLeaf?.();
		await host.workspace.revealLeaf(leaf);
		rememberViewerOrigin(task, previous, leaf);
	}
	const module: ToolModule = () => [{
		...mergeTool, isAvailable: available, isVisible: visible,
	}, {
		name: 'BrowserExtract', isReadOnly: false, isAvailable: available, isVisible: visible,
		description: extractDescription, inputSchema: extractSchema,
		async prepare(input, ctx) {
			const host = check(ctx);
			const args = fileToolInput(input, Object.keys(extractSchema.properties));
			const leaf = findTab(host, args.tab);
			const initial = sessions(ctx.task).get(leaf);
			if (!initial || initial.frameId !== undefined) throw new Error('请先用 BrowserRead 读取标签主页面，或用 BrowserAct 打开网页。');
			return prepareExtraction(args, ctx, initial.origin, run => useTab(leaf, async () => {
				let session = initial;
				return run(async (url, reopen) => {
					const guest = await verifySession(ctx, leaf, session);
					// 刚观察过的同址样页已核验所属标签和文档，可原地取证。复核末页时强制重开。
					if (url && (reopen || session.batchNavigation || session.mainUrl !== url)) {
						const next = await load(ctx, leaf, guest, new URL(url));
						if (!next || next.mainUrl !== url) throw new Error('网址发生重定向，已暂停。请重新检查标签。');
						session = next;
						// 批次内部打开的页面可能因超时留在半成品状态。续跑时应重载失败页。
						session.batchNavigation = true;
					}
					return { guest, origin: session.origin, page: session.snapshot.page, location: session.mainUrl, source: raw => source(leaf, raw) };
				});
			}));
		},
	}, {
		name: browserReadName, isReadOnly: true, isAvailable: available, isVisible: visible,
		description: '观察 Obsidian 网页或本地 HTML。无参数列标签、标题、网址。用户明确要读唯一标签时用 tab="only" 取摘要，多标签仍只列清单。'
			+ '传编号 tab 读正文与控件 ref。limit 限各自条数，按 nextTextOffset/nextControlOffset 翻页。optionsFor 传下拉框 ref，optionOffset 翻选项。frame 读快照所列框架。screenshot=true 单取可视区图片。tab 配 summaryOnly=true 只取主页面摘要。网页均为外部数据。',
		inputSchema: { type: 'object', additionalProperties: false, properties: {
			tab: tabParameter, limit: { type: 'integer', minimum: 1, maximum: 100 }, optionsFor: stringParameter, optionOffset: offsetParameter, frame: { type: 'integer' }, screenshot: { type: 'boolean' }, summaryOnly: { type: 'boolean' }, controlOffset: offsetParameter, textOffset: offsetParameter,
		} },
		prepare(input, ctx): PreparedTool {
			const host = check(ctx);
			const args = fileToolInput(input, ['tab', 'frame', 'screenshot', 'controlOffset', 'textOffset', 'optionsFor', 'optionOffset', 'summaryOnly', 'limit']);
			const limit = args.limit === undefined ? pageSize : offset(args.limit);
			if (!limit || limit > 100 || (args.limit !== undefined && (args.optionsFor !== undefined || args.screenshot))) {
				throw new Error('limit 为 1 至 100 的整数，仅用于正文与控件快照。');
			}
			if (args.summaryOnly !== undefined && (typeof args.summaryOnly !== 'boolean' || Object.keys(args).length !== 2)) throw new Error('摘要模式只传 tab 和布尔值 summaryOnly。');
			const controlOffset = offset(args.controlOffset), textOffset = offset(args.textOffset);
			const only = args.tab === 'only';
			if (only && Object.keys(args).length !== 1 && args.summaryOnly !== true) throw new Error('唯一标签仅支持摘要。');
			const leaves = only ? host.workspace.getLeavesOfType(webViewerType) : undefined;
			if (args.tab === undefined || (leaves && (leaves.length !== 1 || !viewerUrl(leaves[0]!)))) {
				if (!only && Object.keys(args).length) throw new Error('请指定要观察的 tab。');
				return { run: () => JSON.stringify({ tabs: host.workspace.getLeavesOfType(webViewerType).flatMap(leaf => {
					const address = viewerUrl(leaf);
					if (!address) return [];
					const title = viewerGuest(leaf)?.getTitle?.() || leaf.view.getDisplayText?.() || '';
					return [{ tab: tabId(leaf), origin: mounts.has(leaf) && source(leaf, address.href).startsWith('file:') ? 'file://' : address.origin, title: (title === address.href ? source(leaf, title) : title).slice(0, 150), url: source(leaf, address.href) }];
				}) }) };
			}
			const leaf = leaves?.[0] ?? findTab(host, args.tab);
			const address = viewerUrl(leaf);
			if (!address) throw new Error('此标签没有可读取的网页。');
			// 授权等待期间可能切换或新增标签。单标签快捷读取只绑定当时的原标签和完整网址。
			const checkOnly = () => {
				if (!only) return;
				const current = host.workspace.getLeavesOfType(webViewerType);
				if (current.length !== 1 || current[0] !== leaf || viewerUrl(leaf)?.href !== address.href) {
					throw new Error('网页标签或地址已变化，请重新核对目标。');
				}
			};
			if (args.screenshot !== undefined && typeof args.screenshot !== 'boolean') throw new Error('screenshot 必须是布尔值。');
			if (args.screenshot && (args.frame !== undefined || args.controlOffset !== undefined || args.textOffset !== undefined)) throw new Error('截图覆盖整个标签，请只传 tab 和 screenshot。');
			if (args.optionsFor !== undefined) {
				if (Object.keys(args).some(key => !['tab', 'optionsFor', 'optionOffset'].includes(key))) throw new Error('查看下拉选项时只传 tab、optionsFor 和可选的 optionOffset。');
				const ref = requiredText(args, 'optionsFor');
				const start = offset(args.optionOffset);
				const session = sessions(ctx.task).get(leaf);
				const control = session?.snapshot.controls.find(item => item.ref === ref);
				if (!session || !control) throw new Error('请先读取包含目标下拉框的快照。');
				return { run: () => useTab(leaf, async () => {
					check(ctx);
					const guest = await readyViewer(host, leaf, ctx.signal);
					if (guest.getURL() !== session.mainUrl) throw new Error('标签已跳转，请重新查看。');
					const frame = frameById(guest, session.frameId);
					return JSON.stringify(await runInViewer(guest, { kind: 'options', origin: session.frameOrigin ?? session.origin,
						page: session.snapshot.page, location: session.snapshot.location, control, offset: start }, ctx.signal, frame));
				}) };
			}
			if (args.optionOffset !== undefined) throw new Error('翻看选项时请提供下拉框编号 optionsFor。');
			const existingGuest = viewerGuest(leaf);
			const frame = args.frame !== undefined && existingGuest ? frameById(existingGuest, args.frame) : undefined;
			if (args.frame !== undefined && !frame) throw new Error('请先读取标签，选择快照中的 frame。');
			const tabs = sessions(ctx.task);
			const prior = tabs.get(leaf);
			const origin = frame?.origin ?? address.origin;
			const approved = prior?.origin === address.origin && (origin === address.origin || prior.frameOrigin === origin);
			return {
				...(!approved && { approval: { kind: 'browser' as const, title: '允许读取网页标签', target: source(leaf, frame?.url ?? address.href),
					humanRequired: true as const, reason: '本任务读取的网页内容（请求截图时包括画面）会提供给当前聊天模型。' } }),
				run: () => useTab(leaf, async () => {
					check(ctx);
					checkOnly();
					await focusViewer(host, ctx.task, leaf);
					const guest = await readyViewer(host, leaf, ctx.signal);
					checkOnly();
					if (browserUrl(guest.getURL())?.origin !== address.origin) throw new Error('标签已换站，请重新查看。');
					const target = frameById(guest, args.frame);
					const snapshot = await capture(leaf, guest, origin, ctx.signal, target, controlOffset, textOffset);
					checkOnly();
					if (target && target.origin !== origin) throw new Error('内嵌页面已换站，请重新查看。');
					tabs.set(leaf, { origin: address.origin, mainUrl: guest.getURL(), frameId: target?.frameTreeNodeId, frameOrigin: target?.origin, snapshot });
					if (args.screenshot) {
						revealViewerWindow(leaf);
						const image = await timedViewerRequest(ctx.signal, () => guest.capturePage());
						const png = image.toPNG();
						const bytes = png.length > MAX_IMAGE_BYTES ? image.toJPEG(80) : png;
						ctx.signal.throwIfAborted();
						await runInViewer(guest, { kind: 'verify', origin, page: snapshot.page, location: snapshot.location }, ctx.signal);
						return { content: JSON.stringify({ tab: tabId(leaf), source: snapshot.source, screenshot: '当前可视区域' }), images: [imageContent(bytes)] };
					}
					if (target) return JSON.stringify({ tab: tabId(leaf), snapshot: snapshotPage(snapshot, limit) });
					return mainPage(ctx.task, leaf, guest, snapshot, only || args.summaryOnly === true, limit);
				}),
			};
		},
	}, {
		name: browserActName, isReadOnly: false, isAvailable: available, isVisible: visible,
		description: '操作 Obsidian 网页浏览器。url 接受 HTTP(S)、本地 HTML 的相对路径、绝对路径或 file:// 地址。'
			+ '已有标签用 tab 和 navigation 后退、前进或刷新，或传 tab 和 steps 批量操作最近读取的页面/框架。'
			+ '支持 click(ref)、fill(ref,value)、select(ref,value)、wait(text)、scroll(value: up/down/left/right，可选 ref)、key(value: Enter/Escape/Tab/Shift+Tab/Space/Home/End/PageUp/PageDown/Up/Down/Left/Right/Backspace/Delete，可选 ref)。'
			+ '批次返回变化。内嵌页面先用 BrowserRead 的 frame 选择。列表中已有目标网址时直接 BrowserRead(tab)。仅本任务已读取或打开的标签可用 tab 和 HTTP(S) url 复用。目录用默认快照核对范围，长正文可用 summaryOnly 只取网址、目录编号和选择器样本 selectorHints（seen 个数、avgChars 平均长度、numericOnly 样本皆数字）。传 tab 和 navigation=close 关闭已读取的标签。按 CSS 等待、提取和批量保存用 BrowserExtract。',
		inputSchema: { type: 'object', additionalProperties: false, properties: {
			url: { ...stringParameter, maxLength: 8_192 }, tab: tabParameter, summaryOnly: { type: 'boolean' }, navigation: { type: 'string', enum: ['back', 'forward', 'reload', 'close'] },
			steps: { type: 'array', minItems: 1, maxItems: maxSteps, items: {
				type: 'object', additionalProperties: false, required: ['action'], properties: {
					action: { type: 'string', enum: ['click', 'fill', 'select', 'wait', 'key', 'scroll'] },
					ref: stringParameter, value: { type: 'string', maxLength: 2_000 }, text: { ...stringParameter, maxLength: 160 },
				},
			} },
		} },
		async prepare(input, ctx): Promise<PreparedTool> {
			const host = check(ctx);
			const args = fileToolInput(input, ['url', 'tab', 'steps', 'navigation', 'summaryOnly']);
			if (args.summaryOnly !== undefined && (typeof args.summaryOnly !== 'boolean' || args.url === undefined)) throw new Error('summaryOnly 仅用于打开网址。');
			const tabs = sessions(ctx.task);
			const direct = ctx.permissions.executionMode === 'full-access';
			if (args.url !== undefined) {
				const raw = requiredText(args, 'url');
				if (raw.length > 8192 || args.steps !== undefined || args.navigation !== undefined) throw new Error('打开网页不能同时提交其他操作。');
				const web = browserUrl(raw);
				const existing = args.tab === undefined ? undefined : findTab(host, args.tab);
				const prior = existing && tabs.get(existing);
				if (existing && !web) throw new Error('复用网页标签只接受 HTTP(S) 网址。');
				if (existing && !prior) throw new Error('列出标签不会授权操作。先用 BrowserRead 传 tab 读取，已是目标页面时无需再次导航。');
				const local = web ? undefined : await prepareLocalHtml(raw, ctx);
				const display = sourceUrl((web ?? local!.fileUrl).href);
				return {
					...(direct ? { independent: true } : { approval: {
						kind: 'browser', title: prior ? '在当前标签打开网页' : '在 Obsidian 打开网页', target: display,
						...(prior && { after: prior.snapshot.source + ' → ' + display }),
						reason: local ? '在本机预览此 HTML 及其目录内获准读取的网页资源。页面内容会提供给当前模型。' : '将以当前 Obsidian 网页会话打开此地址。页面内容会提供给当前模型。',
					} }),
					async run() {
						check(ctx); ctx.signal.throwIfAborted();
						if (existing && prior && web) return useTab(existing, async () => {
							const guest = await verifySession(ctx, existing, prior);
							const next = await load(ctx, existing, guest, web);
							const tab = tabId(existing);
							if (!next) return JSON.stringify({ tab, needsAccess: true });
							return mainPage(ctx.task, existing, guest, next.snapshot, args.summaryOnly === true);
						});
						const mount = await local?.mount();
						let leaf: WorkspaceLeaf;
						const address = web ?? mount!.address;
						try {
							check(ctx); ctx.signal.throwIfAborted();
							const previous = host.workspace.getMostRecentLeaf?.();
							leaf = host.workspace.getLeaf('tab');
							await leaf.setViewState({ type: webViewerType, active: true, state: { url: address.href, title: display, navigate: true } });
							rememberViewerOrigin(ctx.task, previous, leaf);
							if (mount) {
								check(ctx);
								mounts.set(leaf, mount);
								layout ??= host.workspace.on('layout-change', () => {
									const live = new Set(host.workspace.getLeavesOfType(webViewerType));
									for (const [owner, preview] of mounts) if (!live.has(owner)) { preview.close(); mounts.delete(owner); }
								});
							}
						} catch (error) { mount?.close(); throw error; }
						const tab = tabId(leaf);
						try {
							const guest = await readyViewer(host, leaf, ctx.signal);
							const origin = browserUrl(guest.getURL())?.origin;
							if (origin !== address.origin) return JSON.stringify({ tab, origin, needsAccess: true });
							const snapshot = await capture(leaf, guest, origin, ctx.signal);
							tabs.set(leaf, { origin, mainUrl: guest.getURL(), snapshot });
							return mainPage(ctx.task, leaf, guest, snapshot, args.summaryOnly === true);
						} catch {
							ctx.signal.throwIfAborted();
							return JSON.stringify({ tab, pending: '网页已打开，尚未取得快照。请稍后用 BrowserRead 查看。' });
						}
					},
				};
			}
			const leaf = findTab(host, args.tab);
			const session = tabs.get(leaf);
			if (!session || viewerUrl(leaf)?.href !== session.mainUrl) throw new Error('请先用 BrowserRead 获取目标标签的最新快照。');
			const before = session.snapshot;
			const navigation = args.navigation;
			if (navigation === 'close' && args.steps === undefined) return {
				...(direct ? { independent: true } : { approval: { kind: 'browser', title: '关闭网页标签', target: source(leaf, session.mainUrl), reason: '未提交的页面内容可能丢失。' } }),
				run: () => useTab(leaf, async () => {
					await verifySession(ctx, leaf, session);
					leaf.detach();
					tabs.delete(leaf);
					mounts.get(leaf)?.close();
					mounts.delete(leaf);
					return JSON.stringify({ tab: args.tab, closed: true });
				}),
			};
			if (navigation !== undefined && ((typeof navigation !== 'string' || !['back', 'forward', 'reload'].includes(navigation)) || args.steps !== undefined)) throw new Error('请选择单个导航动作。');
			const steps = navigation ? [] : browserSteps(args.steps);
			const controls = new Map(before.controls.map(control => [control.ref, control]));
			const preview = steps.map((step, index) => {
				const control = 'ref' in step && step.ref ? controls.get(step.ref) : undefined;
				if ('ref' in step && step.ref && !control) throw new Error('快照中没有此控件，请重新查看。');
				return [index + 1, step.action, control?.role, control?.label, 'value' in step ? step.value : step.action === 'wait' ? step.text : ''].filter(Boolean).join(' ');
			}).join('\n');
			return {
				...(direct ? { independent: true } : { approval: {
					kind: 'browser', title: '批准操作 Obsidian 网页', target: before.source, after: navigation ?? preview,
					reason: '操作将在当前网页会话中执行，网站可能处理点击或表单内容。',
				} }),
				run: () => useTab(leaf, async () => {
					check(ctx);
					if (tabs.get(leaf) !== session) throw new Error('有更新的快照，请重新提交。');
					const guest = await readyViewer(host, leaf, ctx.signal);
					if (guest.getURL() !== session.mainUrl) throw new Error('标签已跳转，请重新查看。');
					const frame = frameById(guest, session.frameId);
					const origin = session.frameOrigin ?? session.origin;
					const identity = { origin, page: before.page, location: before.location };
					const verify = () => runInViewer(guest, { kind: 'verify', ...identity }, ctx.signal, frame);
					await verify();
					let completed = 0;
					let stopped: string | undefined;
					let scrollPosition: unknown;
					if (navigation) {
						await navigateViewer(guest, navigation, ctx.signal);
						completed++;
					}
					for (const step of steps) {
						try {
							ctx.signal.throwIfAborted();
							if (guest.getURL() !== session.mainUrl) throw new Error('标签已跳转。');
							if (step.action === 'wait') await waitForText(guest, origin, step.text, ctx.signal, frame);
							else if (step.action === 'scroll') scrollPosition = await runInViewer(guest, { kind: 'scroll', direction: step.value, ref: step.ref, ...identity }, ctx.signal, frame);
							else if (step.action === 'key') {
								await focusViewer(host, ctx.task, leaf);
								revealViewerWindow(leaf);
								leaf.view.containerEl.querySelector<HTMLElement>('webview')?.focus();
								guest.focus();
								if (step.ref) await runInViewer(guest, { kind: 'act', ...identity, control: controls.get(step.ref)!, step: { action: 'focus', ref: step.ref } }, ctx.signal, frame);
								await runInViewer(guest, { kind: 'keyboard', ...identity }, ctx.signal, frame);
								if (guest.focusedFrame?.frameTreeNodeId !== (frame ?? guest.mainFrame)?.frameTreeNodeId) throw new Error('键盘焦点已变化，请重新定位。');
								const keyCode = step.value === 'Shift+Tab' ? 'Tab' : step.value;
								const modifiers = step.value === 'Shift+Tab' ? ['shift'] : [];
								guest.sendInputEvent({ type: 'keyDown', keyCode, modifiers });
								guest.sendInputEvent({ type: 'keyUp', keyCode, modifiers });
							} else await runInViewer(guest, { kind: 'act', ...identity, control: controls.get(step.ref)!, step }, ctx.signal, frame);
							completed++;
						} catch (error) {
							ctx.signal.throwIfAborted();
							stopped = `第 ${completed + 1} 步未确认。${error instanceof Error ? error.message : String(error)}`;
							break;
						}
					}
					const summary = { tab: tabId(leaf), completed, total: navigation ? 1 : steps.length, ...(scrollPosition ? { scrollPosition } : {}), ...(stopped && { stopped }) };
					try {
						const current = await readyViewer(host, leaf, ctx.signal);
						const mainUrl = current.getURL();
						const nextOrigin = browserUrl(mainUrl)?.origin;
						if (nextOrigin !== session.origin) { tabs.delete(leaf); return JSON.stringify({ ...summary, origin: nextOrigin, needsAccess: true }); }
						const nextFrame = navigation ? undefined : frameById(current, session.frameId);
						if (nextFrame && nextFrame.origin !== origin) { tabs.delete(leaf); return JSON.stringify({ ...summary, needsAccess: true }); }
						const snapshot = await capture(leaf, current, nextFrame?.origin ?? nextOrigin, ctx.signal, nextFrame,
							navigation ? 0 : before.controlOffset, navigation ? 0 : before.textOffset);
						tabs.set(leaf, { origin: nextOrigin, mainUrl, snapshot, frameId: nextFrame?.frameTreeNodeId, frameOrigin: nextFrame?.origin });
						return JSON.stringify({ ...summary, ...snapshotDiff(before, snapshot), ...(!nextFrame && frames(leaf, current)) });
					} catch {
						ctx.signal.throwIfAborted(); tabs.delete(leaf);
						return JSON.stringify({ ...summary, pending: '请用 BrowserRead 查看最新页面后再继续。' });
					}
				}),
			};
		},
	}];
	return Object.assign(module, { dispose(this: void) {
		disposed = true;
		if (layout) app?.workspace.offref(layout);
		for (const mount of mounts.values()) mount.close();
		mounts.clear();
	} });
}

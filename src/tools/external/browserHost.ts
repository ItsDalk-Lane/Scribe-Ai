import { clearTimeout, setTimeout } from 'node:timers';
import { setTimeout as delay } from 'node:timers/promises';
import type { Buffer } from 'node:buffer';
import type { App, WorkspaceLeaf } from 'obsidian';
import type { Task } from '../../types';
import { CHAT_VIEW_TYPE } from '../../constants';
import { browserPageScript, type PageRequest } from './browserPage';

export const webViewerType = 'webviewer';

interface ViewerFrame {
	frameTreeNodeId: number;
	framesInSubtree: ViewerFrame[];
	url: string;
	origin: string;
	name: string;
	executeJavaScript(code: string): Promise<unknown>;
}
export interface Guest {
	mainFrame?: ViewerFrame;
	focusedFrame?: ViewerFrame;
	on(name: string, listener: (...args: unknown[]) => void): void;
	off(name: string, listener: (...args: unknown[]) => void): void;
	getTitle?(): string;
	navigationHistory: { canGoBack(): boolean; canGoForward(): boolean; goBack(): void; goForward(): void };
	reload(): void;
	focus(): void;
	sendInputEvent(event: { type: 'keyDown' | 'keyUp'; keyCode: string; modifiers?: string[] }): void;
	capturePage(): Promise<{ toPNG(): Buffer; toJPEG(quality: number): Buffer }>;
	getURL(): string;
	loadURL(url: string): Promise<void>;
	isLoadingMainFrame(): boolean;
	executeJavaScriptInIsolatedWorld(world: number, scripts: { code: string }[]): Promise<unknown>;
}

type BrowserWindow = Window & { electron?: { remote?: { getCurrentWindow?(): { show(): void; focus(): void }; webContents?: { fromId(id: number): Guest | undefined } } } };
type ViewerElement = HTMLElement & { getWebContentsId?(): number };
type CorePlugins = { getEnabledPluginById?(id: string): unknown };

export function browserUrl(input: unknown): URL | undefined {
	if (typeof input !== 'string') return;
	try {
		const url = new URL(input);
		if ((url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password) return url;
	} catch { /* Non-web or incomplete address. */ }
	return undefined;
}

// Preserve reproducible filters and fragments without passing common credential parameters to the model.
export function sourceUrl(raw: string): string {
	const address = new URL(raw);
	address.username = '';
	address.password = '';
	const sensitive = /(?:token|secret|password|credential|session|signature|api[_-]?key|^key$|^code$|^auth$)/iu;
	for (const name of Array.from(address.searchParams.keys())) if (sensitive.test(name)) address.searchParams.delete(name);
	if (sensitive.test(address.hash.split('=')[0] ?? '') || /(?:token|secret|password|session|credential|signature|api[_-]?key|[&#]code)=/iu.test(address.hash)) address.hash = '';
	return address.href;
}

export function viewerFrames(guest: Guest) {
	const root = guest.mainFrame;
	return root?.framesInSubtree.filter(frame => frame.frameTreeNodeId !== root.frameTreeNodeId && /^https?:\/\//u.test(frame.origin)) ?? [];
}

export function viewerEnabled(app: App): boolean {
	const internal = (app as App & { internalPlugins?: CorePlugins }).internalPlugins;
	return Boolean(internal?.getEnabledPluginById?.(webViewerType));
}

// 打开网页可能刚好把发起任务的聊天盖住。只在下一次人工审批时返回该聊天，用户切到别处时不抢焦点。
const browserOrigins = new WeakMap<Task, { chat: WorkspaceLeaf; viewer: WorkspaceLeaf }>();

export function rememberViewerOrigin(task: Task, chat: WorkspaceLeaf | null, viewer: WorkspaceLeaf) {
	if (chat?.view.getViewType() === CHAT_VIEW_TYPE && chat.parent === viewer.parent) browserOrigins.set(task, { chat, viewer });
}

export async function revealBrowserApproval(app: App, task: Task) {
	const origin = browserOrigins.get(task);
	if (!origin) return;
	browserOrigins.delete(task);
	const { chat, viewer } = origin;
	try {
		if (app.workspace.getMostRecentLeaf() === viewer && viewer.view.getViewType() === webViewerType
			&& viewer.parent === chat.parent && app.workspace.getLeavesOfType(CHAT_VIEW_TYPE).includes(chat)) {
			await app.workspace.revealLeaf(chat);
		}
	} catch { /* 切换或关闭标签不应改变审批本身。 */ }
}

export function revealViewerWindow(leaf: WorkspaceLeaf) {
	const document = leaf.view.containerEl.ownerDocument;
	if (document?.visibilityState !== 'hidden') return;
	const owner = (document.defaultView as BrowserWindow | null)?.electron?.remote?.getCurrentWindow?.();
	owner?.show();
	owner?.focus();
}

export function viewerGuest(leaf: WorkspaceLeaf): Guest | undefined {
	const webview = leaf.view?.containerEl?.querySelector<ViewerElement>('webview');
	if (!webview?.isConnected || !webview.getWebContentsId) return;
	const owner = webview.ownerDocument.defaultView as BrowserWindow | null;
	try {
		return owner?.electron?.remote?.webContents?.fromId(webview.getWebContentsId());
	} catch { /* A restored or closing tab may not have a guest yet. */ }
	return undefined;
}

export function viewerUrl(leaf: WorkspaceLeaf): URL | undefined {
	const guest = viewerGuest(leaf);
	try {
		const current = browserUrl(guest?.getURL());
		return current ?? (!guest || guest.isLoadingMainFrame() ? browserUrl(leaf.getViewState().state?.url) : undefined);
	} catch { return undefined; }
}

export async function readyViewer(app: App, leaf: WorkspaceLeaf, signal: AbortSignal): Promise<Guest> {
	const deadline = Date.now() + 10_000;
	do {
		signal.throwIfAborted();
		if (!app.workspace.getLeavesOfType(webViewerType).includes(leaf)) throw new Error('网页标签已关闭。');
		const guest = viewerGuest(leaf);
		if (guest && browserUrl(guest.getURL()) && !guest.isLoadingMainFrame()) return guest;
		await delay(70, undefined, { signal });
	} while (Date.now() < deadline);
	throw new Error('网页尚未就绪。请检查 Obsidian 中的标签是否可加载，再查看这个标签。');
}

/** 读取常在几毫秒内结束。完成、异常和取消都应释放本次的超时计时器。 */
export function viewerDeadline(signal: AbortSignal, ms: number) {
	signal.throwIfAborted();
	const controller = new AbortController();
	const scoped = AbortSignal.any([signal, controller.signal]);
	const timer = setTimeout(() => controller.abort(), ms).unref();
	return { signal: scoped, clear: () => clearTimeout(timer) };
}

export async function navigateViewer(guest: Guest, direction: string, signal: AbortSignal) {
	const history = guest.navigationHistory;
	if ((direction === 'back' && !history.canGoBack()) || (direction === 'forward' && !history.canGoForward())) {
		throw new Error('当前标签没有对应的浏览历史。');
	}
	const { signal: timeout, clear } = viewerDeadline(signal, 10_000);
	await new Promise<void>((resolve, reject) => {
		const finish = (error?: unknown) => {
			guest.off('did-navigate', moved);
			guest.off('did-navigate-in-page', movedWithin);
			timeout.removeEventListener('abort', cancel);
			if (error) reject(error instanceof Error ? error : new Error('网页导航失败。'));
			else resolve();
		};
		const moved = () => finish();
		const movedWithin = (_event: unknown, _url: unknown, main: unknown) => { if (main) finish(); };
		const cancel = () => finish(new Error('等待网页导航超时或操作已取消，请重新查看标签。'));
		guest.on('did-navigate', moved);
		guest.on('did-navigate-in-page', movedWithin);
		timeout.addEventListener('abort', cancel, { once: true });
		try {
			if (direction === 'back') history.goBack();
			else if (direction === 'forward') history.goForward();
			else guest.reload();
		} catch (error) { finish(error); }
	}).finally(clear);
}

type WithoutExpiry<T> = T extends PageRequest ? Omit<T, 'expires'> : never;
type PageCommand = WithoutExpiry<PageRequest>;

export async function timedViewerRequest<T>(signal: AbortSignal, run: () => Promise<T>, timeoutMs = 6_000): Promise<T> {
	const { signal: deadline, clear } = viewerDeadline(signal, timeoutMs);
	return new Promise<T>((resolve, reject) => {
		const cancel = () => reject(new Error(signal.aborted ? '网页操作已取消。' : '网页响应超时，请显示目标标签后重试。'));
		deadline.addEventListener('abort', cancel, { once: true });
		void Promise.resolve().then(() => { deadline.throwIfAborted(); return run(); })
			.then(resolve, reject).finally(() => deadline.removeEventListener('abort', cancel));
	}).finally(clear);
}

export async function runInViewer(guest: Guest, request: PageCommand, signal: AbortSignal, frame?: ViewerFrame): Promise<unknown> {
	const code = browserPageScript({ ...request, expires: Date.now() + 6_000 });
	const answer = await timedViewerRequest(signal, () => {
		if (!frame) return guest.executeJavaScriptInIsolatedWorld(1297, [{ code }]);
		if (frame.origin !== request.origin || !viewerFrames(guest).some(item => item.frameTreeNodeId === frame.frameTreeNodeId)) {
			throw new Error('内嵌页面已变化，请重新查看标签。');
		}
		return frame.executeJavaScript(code);
	});
	if (!answer || typeof answer !== 'object') throw new Error('未收到网页响应。');
	if ('error' in answer) throw new Error(String(answer.error));
	if (!('value' in answer)) throw new Error('网页返回了无法识别的响应。');
	return answer.value;
}

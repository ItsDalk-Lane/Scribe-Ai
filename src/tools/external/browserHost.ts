import { clearTimeout, setTimeout } from 'node:timers';
import { setTimeout as delay } from 'node:timers/promises';
import type { Buffer } from 'node:buffer';
import type { App, WorkspaceLeaf } from 'obsidian';
import { browserPageScript, type PageRequest } from './browserPage';

export const webViewerType = 'webviewer';

export interface CapturedImage {
	toPNG(): Buffer;
	toJPEG(quality: number): Buffer;
	isEmpty?(): boolean;
}
export interface ViewerFrame {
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
	capturePage(): Promise<CapturedImage>;
	getURL(): string;
	loadURL(url: string): Promise<void>;
	isLoadingMainFrame(): boolean;
	executeJavaScriptInIsolatedWorld(world: number, scripts: { code: string }[]): Promise<unknown>;
}

export type BrowserMode = 'headless' | 'split-pane';

export interface ViewerHandle {
	readonly kind: 'webviewer' | 'headless';
	readonly leaf?: WorkspaceLeaf;
}

export interface ScreenshotCheck {
	readonly ok: boolean;
	readonly reason?: string;
}

export interface KeyFocusHooks {
	onFocusStart(): void;
	checkBeforeFocus(): void;
}

export interface ViewerBackend {
	readonly kind: 'webviewer' | 'headless';
	isAvailable(): boolean;
	listHandles(): ViewerHandle[];
	isAlive(handle: ViewerHandle): boolean;
	getGuest(handle: ViewerHandle): Guest | undefined;
	getUrl(handle: ViewerHandle): URL | undefined;
	getTitle(handle: ViewerHandle): string;
	open(url: URL, title: string): Promise<ViewerHandle>;
	close(handle: ViewerHandle): void;
	prepareRead(handle: ViewerHandle, screenshot: boolean): Promise<ScreenshotCheck>;
	captureScreenshot(handle: ViewerHandle, guest: Guest, signal: AbortSignal, checkAccess?: () => void): Promise<CapturedImage>;
	withKeyFocus<T>(handle: ViewerHandle, guest: Guest, hooks: KeyFocusHooks, run: () => Promise<T>): Promise<T>;
	onClosed(listener: (handle: ViewerHandle) => void): () => void;
	dispose(): void;
}

type BrowserWindow = Window & { electron?: { remote?: { webContents?: { fromId(id: number): Guest | undefined } } } };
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

export async function readyHandle(
	isAlive: () => boolean,
	getGuest: () => Guest | undefined,
	signal: AbortSignal,
): Promise<Guest> {
	const deadline = Date.now() + 10_000;
	do {
		signal.throwIfAborted();
		if (!isAlive()) throw new Error('Browser tab closed.');
		const guest = getGuest();
		if (guest && browserUrl(guest.getURL()) && !guest.isLoadingMainFrame()) return guest;
		await delay(70, undefined, { signal });
	} while (Date.now() < deadline);
	throw new Error('Page not ready. Check that the tab can load in Obsidian and inspect it again.');
}

export async function readyViewer(app: App, leaf: WorkspaceLeaf, signal: AbortSignal): Promise<Guest> {
	return readyHandle(
		() => app.workspace.getLeavesOfType(webViewerType).includes(leaf),
		() => viewerGuest(leaf),
		signal,
	);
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
		throw new Error('No matching history in this tab.');
	}
	const { signal: timeout, clear } = viewerDeadline(signal, 10_000);
	await new Promise<void>((resolve, reject) => {
		const finish = (error?: unknown) => {
			guest.off('did-navigate', moved);
			guest.off('did-navigate-in-page', movedWithin);
			timeout.removeEventListener('abort', cancel);
			if (error) reject(error instanceof Error ? error : new Error('Navigation failed.'));
			else resolve();
		};
		const moved = () => finish();
		const movedWithin = (_event: unknown, _url: unknown, main: unknown) => { if (main) finish(); };
		const cancel = () => finish(new Error('Navigation timed out or was cancelled. Inspect the tab again.'));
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
		const cancel = () => reject(new Error(signal.aborted ? 'Browser action cancelled.' : 'Page response timed out. Show the target tab and retry.'));
		deadline.addEventListener('abort', cancel, { once: true });
		void Promise.resolve().then(() => { deadline.throwIfAborted(); return run(); })
			.then(resolve, reject).finally(() => deadline.removeEventListener('abort', cancel));
	}).finally(clear);
}

// 页面返回了明确错误，区别于宿主没有收到响应。
export class ViewerCommandError extends Error {}

export async function runInViewer(guest: Guest, request: PageCommand, signal: AbortSignal, frame?: ViewerFrame, check?: () => void): Promise<unknown> {
	const code = browserPageScript({ ...request, expires: Date.now() + 6_000 });
	const answer = await timedViewerRequest(signal, () => {
		check?.();
		if (!frame) return guest.executeJavaScriptInIsolatedWorld(1297, [{ code }]);
		if (frame.origin !== request.origin || !viewerFrames(guest).some(item => item.frameTreeNodeId === frame.frameTreeNodeId)) {
			throw new Error('Frame changed. Inspect the tab again.');
		}
		return frame.executeJavaScript(code);
	});
	if (!answer || typeof answer !== 'object') throw new Error('No page response.');
	if ('error' in answer) {
		if ('started' in answer && answer.started) throw new Error('Page action did not confirm completion.');
		throw new ViewerCommandError(String(answer.error));
	}
	if (!('value' in answer)) throw new Error('Unrecognized page response.');
	return answer.value;
}

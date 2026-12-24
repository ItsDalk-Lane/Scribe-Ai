import { clearInterval, clearTimeout, setInterval, setTimeout } from 'node:timers';
import type { App } from 'obsidian';
import {
	browserUrl,
	timedViewerRequest,
	viewerEnabled,
	webViewerType,
	type BrowserMode,
	type CapturedImage,
	type Guest,
	type KeyFocusHooks,
	type ScreenshotCheck,
	type ViewerBackend,
	type ViewerHandle,
} from './browserHost';

const DEFAULT_WIDTH = 1280;
const DEFAULT_HEIGHT = 800;
const DEFAULT_MAX_WINDOWS = 3;
const DEFAULT_IDLE_CLOSE_MS = 10 * 60_000;
const IDLE_PAUSE_PAINT_MS = 15_000;
const SWEEP_INTERVAL_MS = 60_000;
const ACTIVE_FRAME_RATE = 30;
const PAINT_WAIT_MS = 500;

export interface RemoteWebContents extends Guest {
	setFrameRate?(fps: number): void;
	startPainting?(): void;
	stopPainting?(): void;
	isPainting?(): boolean;
	invalidate?(): void;
	setWindowOpenHandler?(handler: (details: { url: string }) => { action: 'deny' | 'allow' }): void;
}

export interface RemoteBrowserWindowOptions {
	width: number;
	height: number;
	useContentSize: boolean;
	show: boolean;
	paintWhenInitiallyHidden: boolean;
	webPreferences: {
		offscreen: true;
		backgroundThrottling: false;
		partition?: string;
		nodeIntegration: false;
		nodeIntegrationInSubFrames: false;
		contextIsolation: true;
		sandbox: true;
		webSecurity: true;
		webviewTag: false;
		allowRunningInsecureContent: false;
		navigateOnDragDrop: false;
	};
}

export interface RemoteBrowserWindowInstance {
	readonly webContents: RemoteWebContents;
	destroy(): void;
	isDestroyed?(): boolean;
	on?(event: string, listener: (...args: unknown[]) => void): void;
	off?(event: string, listener: (...args: unknown[]) => void): void;
}

export type RemoteBrowserWindowCtor = new (options: RemoteBrowserWindowOptions) => RemoteBrowserWindowInstance;

export interface ElectronRemote {
	BrowserWindow?: RemoteBrowserWindowCtor;
}

type ElectronHostWindow = Window & { electron?: { remote?: ElectronRemote } };
type VaultApp = App & { getWebviewPartition?(): string; appId?: string };

export class HeadlessQuotaError extends Error {
	constructor(message = 'Too many active headless browser tabs. Close an unused tab and retry.') {
		super(message);
		this.name = 'HeadlessQuotaError';
	}
}

export interface HeadlessBackendOptions {
	resolveRemote?: () => ElectronRemote | undefined;
	isBusy?: (handle: ViewerHandle) => boolean;
	maxWindows?: number;
	idleCloseMs?: number;
	idlePausePaintMs?: number;
	sweepIntervalMs?: number;
}

interface HeadlessEntry {
	readonly handle: ViewerHandle;
	readonly win: RemoteBrowserWindowInstance;
	readonly webContents: RemoteWebContents;
	readonly fallbackTitle: string;
	pendingUrl: URL;
	starting: boolean;
	painting: boolean;
	closed: boolean;
	lastUsedAt: number;
}

function hostWindow(): ElectronHostWindow | undefined {
	if (typeof activeWindow !== 'undefined') return activeWindow;
	if (typeof window !== 'undefined') return window;
	return undefined;
}

export function defaultElectronRemote(): ElectronRemote | undefined {
	const active = typeof activeWindow !== 'undefined' ? (activeWindow as ElectronHostWindow).electron?.remote : undefined;
	if (active?.BrowserWindow) return active;
	const fallback = typeof window !== 'undefined' ? (window as ElectronHostWindow).electron?.remote : undefined;
	return fallback?.BrowserWindow ? fallback : undefined;
}

export function headlessSupported(resolveRemote: () => ElectronRemote | undefined = defaultElectronRemote): boolean {
	try {
		return typeof resolveRemote()?.BrowserWindow === 'function';
	} catch {
		return false;
	}
}

export function browserAvailable(
	app: App,
	mode: BrowserMode = 'headless',
	resolveRemote: () => ElectronRemote | undefined = defaultElectronRemote,
): boolean {
	if (mode === 'headless' && headlessSupported(resolveRemote)) return true;
	return viewerEnabled(app);
}

/**
 * 复用 Obsidian 内置 Web viewer 的 Electron session partition（默认 persist:vault-<appId>），
 * 使无头窗口自动继承用户在 Web viewer 中完成的登录状态与 Cookie。
 */
export function resolveVaultPartition(app: App): string | undefined {
	const vaultApp = app as VaultApp;
	try {
		if (typeof vaultApp.getWebviewPartition === 'function') {
			const partition = vaultApp.getWebviewPartition();
			if (typeof partition === 'string' && partition.trim()) return partition;
		}
	} catch { /* 改用其他来源读取分区名。 */ }
	try {
		const leaves = app.workspace?.getLeavesOfType?.(webViewerType) ?? [];
		for (const leaf of leaves) {
			const webview = leaf.view?.containerEl?.querySelector?.('webview');
			const partition = webview?.getAttribute?.('partition');
			if (partition?.trim()) return partition;
		}
	} catch { /* 忽略不可用视图。 */ }
	if (typeof vaultApp.appId === 'string' && vaultApp.appId.trim()) {
		return 'persist:vault-' + vaultApp.appId.trim();
	}
	return undefined;
}

function preventNonWebNavigation(event: unknown, targetUrl: unknown): void {
	if (browserUrl(targetUrl)) return;
	const cancelable = event as { preventDefault?(): void } | null | undefined;
	try { cancelable?.preventDefault?.(); } catch { /* 忽略已关闭的 IPC 事件。 */ }
}

export function createHeadlessBackend(app: App, options: HeadlessBackendOptions = {}): ViewerBackend {
	const resolveRemote = options.resolveRemote ?? defaultElectronRemote;
	const isBusy = options.isBusy ?? (() => false);
	const maxWindows = Math.max(1, options.maxWindows ?? DEFAULT_MAX_WINDOWS);
	const idleCloseMs = Math.max(1_000, options.idleCloseMs ?? DEFAULT_IDLE_CLOSE_MS);
	const idlePausePaintMs = Math.max(500, options.idlePausePaintMs ?? IDLE_PAUSE_PAINT_MS);
	const sweepIntervalMs = Math.max(100, options.sweepIntervalMs ?? SWEEP_INTERVAL_MS);

	const entries = new Map<ViewerHandle, HeadlessEntry>();
	const closedListeners = new Set<(handle: ViewerHandle) => void>();
	let sweepTimer: ReturnType<typeof setInterval> | undefined;
	let unloadCleanup: (() => void) | undefined;
	let disposed = false;

	const touch = (entry: HeadlessEntry) => { entry.lastUsedAt = Date.now(); };

	const wakePainting = (entry: HeadlessEntry) => {
		if (entry.closed) return;
		try {
			entry.webContents.startPainting?.();
			entry.webContents.setFrameRate?.(ACTIVE_FRAME_RATE);
			entry.painting = true;
		} catch { /* 窗口可能正在销毁。 */ }
	};

	const pausePainting = (entry: HeadlessEntry) => {
		if (entry.closed || !entry.painting) return;
		try {
			entry.webContents.stopPainting?.();
			entry.painting = false;
		} catch { /* 窗口可能正在销毁。 */ }
	};

	const stopSweepIfEmpty = () => {
		if (entries.size > 0) return;
		if (sweepTimer) {
			clearInterval(sweepTimer);
			sweepTimer = undefined;
		}
		unloadCleanup?.();
		unloadCleanup = undefined;
	};

	const removeEntry = (handle: ViewerHandle) => {
		const entry = entries.get(handle);
		if (!entry) return;
		entry.closed = true;
		entries.delete(handle);
		stopSweepIfEmpty();
		for (const listener of closedListeners) {
			try { listener(handle); } catch { /* 单个监听器异常不影响其余清理。 */ }
		}
	};

	const destroyEntry = (entry: HeadlessEntry) => {
		const alreadyClosed = entry.closed;
		entry.closed = true;
		try {
			if (!entry.win.isDestroyed?.()) entry.win.destroy();
		} catch { /* 忽略已销毁窗口。 */ }
		if (!alreadyClosed) removeEntry(entry.handle);
	};

	const sweep = () => {
		const now = Date.now();
		for (const entry of Array.from(entries.values())) {
			if (entry.closed || isBusy(entry.handle)) continue;
			const idle = now - entry.lastUsedAt;
			if (idle >= idleCloseMs) destroyEntry(entry);
			else if (idle >= idlePausePaintMs) pausePainting(entry);
		}
	};

	const ensureLifecycle = () => {
		if (!sweepTimer) {
			sweepTimer = setInterval(sweep, sweepIntervalMs);
			sweepTimer.unref?.();
		}
		if (!unloadCleanup) {
			const host = hostWindow();
			if (host && typeof host.addEventListener === 'function') {
				const onBeforeUnload = () => dispose();
				host.addEventListener('beforeunload', onBeforeUnload);
				unloadCleanup = () => {
					try { host.removeEventListener('beforeunload', onBeforeUnload); } catch { /* 窗口已关闭。 */ }
				};
			}
		}
	};

	const evictIfFull = () => {
		if (entries.size < maxWindows) return;
		let oldest: HeadlessEntry | undefined;
		for (const entry of entries.values()) {
			if (isBusy(entry.handle)) continue;
			if (!oldest || entry.lastUsedAt < oldest.lastUsedAt) oldest = entry;
		}
		if (!oldest) throw new HeadlessQuotaError();
		destroyEntry(oldest);
	};

	const waitForPaint = async (entry: HeadlessEntry, signal: AbortSignal): Promise<void> => {
		const wc = entry.webContents;
		wakePainting(entry);
		await new Promise<void>((resolve) => {
			let settled = false;
			const done = () => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				try { wc.off('paint', onPaint); } catch { /* 窗口可能已销毁。 */ }
				signal.removeEventListener('abort', done);
				resolve();
			};
			const onPaint = () => done();
			const timer = setTimeout(done, PAINT_WAIT_MS);
			timer.unref?.();
			signal.addEventListener('abort', done, { once: true });
			try {
				wc.on('paint', onPaint);
				wc.invalidate?.();
			} catch {
				done();
			}
		});
		signal.throwIfAborted();
	};

	const dispose = () => {
		disposed = true;
		for (const entry of Array.from(entries.values())) destroyEntry(entry);
		stopSweepIfEmpty();
		closedListeners.clear();
	};

	return {
		kind: 'headless',
		isAvailable() {
			return !disposed && headlessSupported(resolveRemote);
		},
		listHandles() {
			return Array.from(entries.keys());
		},
		isAlive(handle) {
			const entry = entries.get(handle);
			if (!entry || entry.closed) return false;
			try {
				if (entry.win.isDestroyed?.()) {
					removeEntry(handle);
					return false;
				}
			} catch {
				removeEntry(handle);
				return false;
			}
			return true;
		},
		getGuest(handle) {
			const entry = entries.get(handle);
			if (!entry || entry.closed) return undefined;
			try {
				if (entry.win.isDestroyed?.()) {
					removeEntry(handle);
					return undefined;
				}
			} catch {
				removeEntry(handle);
				return undefined;
			}
			return entry.webContents;
		},
		getUrl(handle) {
			const entry = entries.get(handle);
			if (!entry || entry.closed) return undefined;
			try {
				const current = browserUrl(entry.webContents.getURL());
				if (current) {
					entry.starting = false;
					return current;
				}
				return entry.starting || entry.webContents.isLoadingMainFrame() ? entry.pendingUrl : undefined;
			} catch {
				return undefined;
			}
		},
		getTitle(handle) {
			const entry = entries.get(handle);
			if (!entry || entry.closed) return '';
			try {
				return entry.webContents.getTitle?.() || entry.fallbackTitle;
			} catch {
				return entry.fallbackTitle;
			}
		},
		open(url, title) {
			if (disposed) return Promise.reject(new Error('Browser backend has been disposed.'));
			const RemoteBrowserWindow = resolveRemote()?.BrowserWindow;
			if (typeof RemoteBrowserWindow !== 'function') {
				return Promise.reject(new Error('Headless browser window is unavailable in this environment.'));
			}
			evictIfFull();
			const partition = resolveVaultPartition(app);
			const win = new RemoteBrowserWindow({
				width: DEFAULT_WIDTH,
				height: DEFAULT_HEIGHT,
				useContentSize: true,
				show: false,
				paintWhenInitiallyHidden: true,
				webPreferences: {
					offscreen: true,
					backgroundThrottling: false,
					...(partition ? { partition } : {}),
					nodeIntegration: false,
					nodeIntegrationInSubFrames: false,
					contextIsolation: true,
					sandbox: true,
					webSecurity: true,
					webviewTag: false,
					allowRunningInsecureContent: false,
					navigateOnDragDrop: false,
				},
			});
			const handle: ViewerHandle = { kind: 'headless' };
			const wc = win.webContents;
			const entry: HeadlessEntry = {
				handle,
				win,
				webContents: wc,
				fallbackTitle: title,
				pendingUrl: url,
				starting: true,
				painting: true,
				closed: false,
				lastUsedAt: Date.now(),
			};
			try {
				wc.setFrameRate?.(ACTIVE_FRAME_RATE);
				wc.setWindowOpenHandler?.(() => ({ action: 'deny' }));
				wc.on('will-navigate', preventNonWebNavigation);
				wc.on('will-redirect', preventNonWebNavigation);
				wc.on('render-process-gone', () => destroyEntry(entry));
				win.on?.('closed', () => removeEntry(handle));
			} catch (error) {
				try { if (!win.isDestroyed?.()) win.destroy(); } catch { /* 清理失败则忽略。 */ }
				return Promise.reject(error instanceof Error ? error : new Error('Failed to configure headless browser window.'));
			}
			entries.set(handle, entry);
			ensureLifecycle();
			void Promise.resolve().then(() => wc.loadURL(url.href)).catch(() => {}).finally(() => {
				entry.starting = false;
			});
			return Promise.resolve(handle);
		},
		close(handle) {
			const entry = entries.get(handle);
			if (entry) destroyEntry(entry);
		},
		prepareRead(handle, screenshot): Promise<ScreenshotCheck> {
			const entry = entries.get(handle);
			if (!entry || entry.closed) return Promise.resolve({ ok: false, reason: 'Browser tab closed.' });
			touch(entry);
			if (screenshot) wakePainting(entry);
			return Promise.resolve({ ok: true });
		},
		async captureScreenshot(handle, guest, signal, checkAccess): Promise<CapturedImage> {
			const entry = entries.get(handle);
			if (!entry || entry.closed) throw new Error('Browser tab closed.');
			touch(entry);
			wakePainting(entry);
			const attempt = () => timedViewerRequest(signal, () => {
				checkAccess?.();
				return guest.capturePage();
			});
			let image = await attempt();
			if (image.isEmpty?.()) {
				await waitForPaint(entry, signal);
				image = await attempt();
			}
			if (image.isEmpty?.()) {
				throw new Error('Headless page has not painted yet. Retry shortly or use the text snapshot.');
			}
			return image;
		},
		async withKeyFocus<T>(handle: ViewerHandle, guest: Guest, hooks: KeyFocusHooks, run: () => Promise<T>): Promise<T> {
			const entry = entries.get(handle);
			if (!entry || entry.closed) throw new Error('Browser tab closed.');
			touch(entry);
			wakePainting(entry);
			hooks.onFocusStart();
			hooks.checkBeforeFocus();
			guest.focus();
			return await run();
		},
		onClosed(listener) {
			closedListeners.add(listener);
			return () => { closedListeners.delete(listener); };
		},
		dispose,
	};
}

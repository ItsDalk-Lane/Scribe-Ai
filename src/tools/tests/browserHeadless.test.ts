import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { setTimeout as delay } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import { runInNewContext } from 'node:vm';
import { Window } from 'happy-dom';
import type { App, WorkspaceLeaf } from 'obsidian';
import { createToolRegistry } from '..';
import { createReadDelivery } from '../../runtime/readDelivery';
import { createTask } from '../../orchestration/taskManager';
import { normalizeSettings } from '../../orchestration/settings/defaults';
import type { ScribeSettings, ToolContext } from '../../types';
import { createToolExecutor } from '../executor';
import {
	browserAvailable,
	createHeadlessBackend,
	resolveVaultPartition,
	type ElectronRemote,
	type RemoteBrowserWindowInstance,
	type RemoteBrowserWindowOptions,
	type RemoteWebContents,
} from '../external/browserHeadless';
import type { BrowserMode, CapturedImage } from '../external/browserHost';
import { browserTools } from '../external/browserTools';

const origin = 'https://headless.example';

interface MockHeadlessWindow {
	readonly options: RemoteBrowserWindowOptions;
	readonly instance: RemoteBrowserWindowInstance;
	readonly webContents: RemoteWebContents;
	readonly page: Window;
	readonly events: Map<string, Set<(...args: unknown[]) => void>>;
	readonly winEvents: Map<string, Set<(...args: unknown[]) => void>>;
	windowOpenHandler?: (details: { url: string }) => { action: 'deny' | 'allow' };
	destroyed: boolean;
	focused: number;
	stopPaintingCalls: number;
	startPaintingCalls: number;
	invalidateCalls: number;
	keys: { type: string; keyCode: string; modifiers?: string[] }[];
	nextCaptures: CapturedImage[];
	emitWebContents(event: string, ...args: unknown[]): void;
	emitWindow(event: string, ...args: unknown[]): void;
}

function createMockRemote(t: TestContext, options?: { throwOnCreate?: boolean }) {
	const created: MockHeadlessWindow[] = [];

	class FakeBrowserWindow implements RemoteBrowserWindowInstance {
		readonly webContents: RemoteWebContents;
		private readonly record: MockHeadlessWindow;

		constructor(winOptions: RemoteBrowserWindowOptions) {
			if (options?.throwOnCreate) throw new Error('BrowserWindow unavailable');
			const page = new Window({ url: 'about:blank' });
			t.after(() => page.happyDOM.close());
			const events = new Map<string, Set<(...args: unknown[]) => void>>();
			const winEvents = new Map<string, Set<(...args: unknown[]) => void>>();
			const keys: { type: string; keyCode: string; modifiers?: string[] }[] = [];
			const nextCaptures: CapturedImage[] = [];
			let loading = false;
			let painting = true;
			let currentUrl = 'about:blank';

			const emit = (map: Map<string, Set<(...args: unknown[]) => void>>, name: string, ...args: unknown[]) => {
				for (const listener of Array.from(map.get(name) ?? [])) listener(...args);
			};

			const webContents: RemoteWebContents = {
				mainFrame: {
					frameTreeNodeId: 1,
					framesInSubtree: [],
					url: currentUrl,
					origin,
					name: '',
					executeJavaScript: () => Promise.resolve(undefined),
				},
				focusedFrame: undefined,
				on(name, listener) {
					let set = events.get(name);
					if (!set) { set = new Set(); events.set(name, set); }
					set.add(listener);
				},
				off(name, listener) {
					events.get(name)?.delete(listener);
				},
				getTitle: () => page.document.title,
				navigationHistory: {
					canGoBack: () => false,
					canGoForward: () => false,
					goBack() {},
					goForward() {},
				},
				reload() {},
				focus: () => {
					record.focused++;
					webContents.focusedFrame = webContents.mainFrame;
				},
				sendInputEvent: (event) => { keys.push(event); },
				capturePage: () => {
					const next = nextCaptures.shift();
					if (next) return Promise.resolve(next);
					return Promise.resolve({
						isEmpty: () => false,
						toPNG: () => Buffer.from([137, 80, 78, 71]),
						toJPEG: () => Buffer.from([255, 216, 255]),
					});
				},
				getURL: () => currentUrl,
				loadURL: async (url: string) => {
					loading = true;
					await Promise.resolve();
					currentUrl = url;
					page.happyDOM.setURL(url);
					Reflect.deleteProperty(page, 'scribeBrowserPage');
					page.document.title = 'Headless page';
					page.document.body.replaceChildren(page.document.createRange().createContextualFragment(
						'<main><h1>Headless</h1><input aria-label="Search" value="abc"><button>Go</button></main>',
					));
					loading = false;
				},
				isLoadingMainFrame: () => loading,
				executeJavaScriptInIsolatedWorld: (world, [script]) => {
					assert.notEqual(world, 0);
					return Promise.resolve(script && structuredClone(runInNewContext(script.code, {
						URL: page.URL, window: page, document: page.document, location: page.location,
						crypto: page.crypto, NodeFilter: page.NodeFilter, Event: page.Event,
						HTMLInputElement: page.HTMLInputElement, getComputedStyle: page.getComputedStyle.bind(page),
					}) as unknown));
				},
				setFrameRate() {},
				startPainting: () => { record.startPaintingCalls++; painting = true; },
				stopPainting: () => { record.stopPaintingCalls++; painting = false; },
				isPainting: () => painting,
				invalidate: () => {
					record.invalidateCalls++;
					emit(events, 'paint');
				},
				setWindowOpenHandler: (handler) => { record.windowOpenHandler = handler; },
			};

			const record: MockHeadlessWindow = {
				options: winOptions,
				instance: this,
				webContents,
				page,
				events,
				winEvents,
				destroyed: false,
				focused: 0,
				stopPaintingCalls: 0,
				startPaintingCalls: 0,
				invalidateCalls: 0,
				keys,
				nextCaptures,
				emitWebContents: (name, ...args) => emit(events, name, ...args),
				emitWindow: (name, ...args) => emit(winEvents, name, ...args),
			};
			this.webContents = webContents;
			this.record = record;
			created.push(record);
		}

		destroy() {
			if (this.record.destroyed) return;
			this.record.destroyed = true;
			this.record.emitWindow('closed');
		}

		isDestroyed() {
			return this.record.destroyed;
		}

		on(event: string, listener: (...args: unknown[]) => void) {
			let set = this.record.winEvents.get(event);
			if (!set) { set = new Set(); this.record.winEvents.set(event, set); }
			set.add(listener);
		}

		off(event: string, listener: (...args: unknown[]) => void) {
			this.record.winEvents.get(event)?.delete(listener);
		}
	}

	const remote: ElectronRemote = { BrowserWindow: FakeBrowserWindow };
	return { remote, created };
}

function makeCtx(app: App): ToolContext {
	return {
		app,
		cwd: process.cwd(),
		readDelivery: createReadDelivery(),
		readFiles: new Map(),
		signal: new AbortController().signal,
		task: createTask({ conversationId: 'headless-test', instruction: 'Inspect page', refs: [] }),
		permissions: {
			executionMode: 'full-access',
			canCallTool: () => true,
			canRead: () => true,
			canWrite: () => true,
			canSendOutbound: () => true,
		},
		approve: () => Promise.resolve(true),
	};
}

void test('resolveVaultPartition 按 getWebviewPartition、webview 属性和 appId 顺序解析共享分区', () => {
	const appWithMethod = {
		getWebviewPartition: () => 'persist:vault-direct',
		appId: 'fallback-id',
		workspace: { getLeavesOfType: () => [] },
	} as unknown as App;
	assert.equal(resolveVaultPartition(appWithMethod), 'persist:vault-direct');

	const appWithWebview = {
		appId: 'fallback-id',
		workspace: {
			getLeavesOfType: () => [{
				view: { containerEl: { querySelector: () => ({ getAttribute: () => 'persist:vault-from-dom' }) } },
			}],
		},
	} as unknown as App;
	assert.equal(resolveVaultPartition(appWithWebview), 'persist:vault-from-dom');

	const appWithId = {
		appId: 'abc123',
		workspace: { getLeavesOfType: () => [] },
	} as unknown as App;
	assert.equal(resolveVaultPartition(appWithId), 'persist:vault-abc123');

	const bareApp = { workspace: { getLeavesOfType: () => [] } } as unknown as App;
	assert.equal(resolveVaultPartition(bareApp), undefined);
});

void test('无头窗口严格锁定 OSR 安全配置，拦截弹窗与非 HTTP(S) 跳转，且未启 Web viewer 时依然可用', async t => {
	const { remote, created } = createMockRemote(t);
	const app = {
		vault: { configDir: 'test-config' },
		getWebviewPartition: () => 'persist:vault-shared',
		internalPlugins: { getEnabledPluginById: () => false },
		workspace: { getLeavesOfType: () => [] },
	} as unknown as App;

	assert.equal(browserAvailable(app, 'headless', () => remote), true);
	assert.equal(browserAvailable(app, 'split-pane', () => remote), false);

	const headless = createHeadlessBackend(app, { resolveRemote: () => remote });
	const mod = browserTools(app, { getMode: () => 'headless', headless });
	t.after(() => mod.dispose());
	const executor = createToolExecutor(createToolRegistry([mod]));
	const ctx = makeCtx(app);

	const opened = await executor.execute({ id: '1', name: 'BrowserAct', input: { url: origin + '/home' } }, ctx);
	assert.equal(opened.isError, false, opened.content);
	assert.equal(created.length, 1);

	const win = created[0]!;
	assert.equal(win.options.show, false);
	assert.equal(win.options.width, 1280);
	assert.equal(win.options.height, 800);
	assert.equal(win.options.paintWhenInitiallyHidden, true);
	assert.deepEqual(win.options.webPreferences, {
		offscreen: true,
		backgroundThrottling: false,
		partition: 'persist:vault-shared',
		nodeIntegration: false,
		nodeIntegrationInSubFrames: false,
		contextIsolation: true,
		sandbox: true,
		webSecurity: true,
		webviewTag: false,
		allowRunningInsecureContent: false,
		navigateOnDragDrop: false,
	});

	// 弹窗被拦截
	assert.deepEqual(win.windowOpenHandler?.({ url: 'https://popup.example' }), { action: 'deny' });

	// will-navigate 与 will-redirect 放行 http(s)，拦截 file://、obsidian://、javascript:
	for (const eventName of ['will-navigate', 'will-redirect']) {
		let prevented = 0;
		win.emitWebContents(eventName, { preventDefault: () => { prevented++; } }, 'https://safe.example/page');
		assert.equal(prevented, 0);
		for (const bad of ['file:///etc/passwd', 'obsidian://open?vault=x', 'javascript:alert(1)']) {
			prevented = 0;
			win.emitWebContents(eventName, { preventDefault: () => { prevented++; } }, bad);
			assert.equal(prevented, 1, `${eventName} should block ${bad}`);
		}
	}

	// BrowserRead 列出标签带 headless: true
	const list = await executor.execute({ id: '2', name: 'BrowserRead', input: {} }, ctx);
	assert.equal(list.isError, false, list.content);
	const parsed = JSON.parse(list.content) as { tabs: { tab: string; headless?: boolean; url: string }[] };
	assert.equal(parsed.tabs.length, 1);
	assert.equal(parsed.tabs[0]?.headless, true);
	assert.equal(parsed.tabs[0]?.url, origin + '/home');
	const tab = parsed.tabs[0].tab;

	// 首帧空图时自动等待 paint 并重试一次，最终成功返回截图
	const validPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
	win.nextCaptures.push(
		{ isEmpty: () => true, toPNG: () => Buffer.alloc(0), toJPEG: () => Buffer.alloc(0) },
		{ isEmpty: () => false, toPNG: () => validPng, toJPEG: () => Buffer.from([0xff, 0xd8, 0xff]) },
	);
	const shot = await executor.execute({ id: '3', name: 'BrowserRead', input: { tab, screenshot: true } }, ctx);
	assert.equal(shot.isError, false, shot.content);
	assert.equal(win.invalidateCalls >= 1, true);

	// 连续空图时返回明确错误
	win.nextCaptures.push(
		{ isEmpty: () => true, toPNG: () => Buffer.alloc(0), toJPEG: () => Buffer.alloc(0) },
		{ isEmpty: () => true, toPNG: () => Buffer.alloc(0), toJPEG: () => Buffer.alloc(0) },
	);
	const emptyShot = await executor.execute({ id: '4', name: 'BrowserRead', input: { tab, screenshot: true } }, ctx);
	assert.equal(emptyShot.isError, true);
	assert.match(emptyShot.content, /has not painted yet/u);

	// 无头按键不依赖可见窗口，直接聚焦 webContents 并派发按键
	const snap = JSON.parse((await executor.execute({ id: '5', name: 'BrowserRead', input: { tab } }, ctx)).content) as {
		snapshot: { controls: { ref: string; label?: string }[] };
	};
	const ref = snap.snapshot.controls.find(c => c.label === 'Search')!.ref;
	const keyRes = await executor.execute({ id: '6', name: 'BrowserAct', input: { tab, steps: [{ action: 'key', ref, value: 'Enter' }] } }, ctx);
	assert.equal(keyRes.isError, false, keyRes.content);
	assert.equal(win.focused >= 1, true);
	assert.equal(win.keys.length, 2);

	// 关闭标签调用 destroy()
	const closed = await executor.execute({ id: '7', name: 'BrowserAct', input: { tab, navigation: 'close' } }, ctx);
	assert.equal(closed.isError, false, closed.content);
	assert.equal(win.destroyed, true);
});

void test('无头模式支持配额 LRU 回收、渲染进程崩溃清理、空闲销毁及 dispose 全部销毁', async t => {
	const { remote, created } = createMockRemote(t);
	const app = {
		internalPlugins: { getEnabledPluginById: () => false },
		workspace: { getLeavesOfType: () => [] },
	} as unknown as App;

	const closedHandles: unknown[] = [];
	const backend = createHeadlessBackend(app, {
		resolveRemote: () => remote,
		maxWindows: 2,
		idleCloseMs: 60_000,
	});
	backend.onClosed(handle => closedHandles.push(handle));
	t.after(() => backend.dispose());

	const h1 = await backend.open(new URL(origin + '/1'), 'One');
	await delay(10);
	const h2 = await backend.open(new URL(origin + '/2'), 'Two');
	assert.equal(backend.listHandles().length, 2);

	// 打开第 3 个窗口时按 LRU 回收最早的 h1
	const h3 = await backend.open(new URL(origin + '/3'), 'Three');
	assert.equal(created[0]?.destroyed, true);
	assert.equal(backend.isAlive(h1), false);
	assert.equal(backend.isAlive(h2), true);
	assert.equal(backend.isAlive(h3), true);
	assert.equal(closedHandles.includes(h1), true);

	// 渲染进程崩溃自动清理
	created[1]?.emitWebContents('render-process-gone');
	assert.equal(created[1]?.destroyed, true);
	assert.equal(backend.isAlive(h2), false);
	assert.equal(closedHandles.includes(h2), true);

	// dispose 销毁剩余所有窗口
	backend.dispose();
	assert.equal(created[2]?.destroyed, true);
	assert.equal(backend.listHandles().length, 0);
});

void test('全部无头窗口繁忙时抛出配额错误，不静默弹出可见标签；构造失败时自动降级到右侧分栏', async t => {
	// 1. 构造失败 -> 自动降级到 Web viewer 右侧分栏
	const broken = createMockRemote(t, { throwOnCreate: true });
	const visibleLeaves: WorkspaceLeaf[] = [];
	const app = {
		vault: { configDir: 'test-config' },
		internalPlugins: { getEnabledPluginById: () => true },
		workspace: {
			getLeavesOfType: () => visibleLeaves,
			getLeaf: () => {
				const leaf = {
					setViewState: () => Promise.resolve(),
					detach: () => {},
					view: { containerEl: { querySelector: () => undefined } },
				} as unknown as WorkspaceLeaf;
				visibleLeaves.push(leaf);
				return leaf;
			},
			revealLeaf: () => Promise.resolve(),
		},
	} as unknown as App;

	const fallbackMod = browserTools(app, {
		getMode: () => 'headless',
		headless: createHeadlessBackend(app, { resolveRemote: () => broken.remote }),
	});
	t.after(() => fallbackMod.dispose());
	const fallbackExec = createToolExecutor(createToolRegistry([fallbackMod]));
	const res = await fallbackExec.execute({ id: '1', name: 'BrowserAct', input: { url: origin + '/fallback' } }, makeCtx(app));
	assert.equal(res.isError, false, res.content);
	assert.equal(visibleLeaves.length, 1);

	// 2. 设置为 split-pane 时即使 headless 可用也走右侧分栏
	const working = createMockRemote(t);
	let mode: BrowserMode = 'split-pane';
	const modeMod = browserTools(app, {
		getMode: () => mode,
		headless: createHeadlessBackend(app, { resolveRemote: () => working.remote }),
	});
	t.after(() => modeMod.dispose());
	const modeExec = createToolExecutor(createToolRegistry([modeMod]));
	const splitRes = await modeExec.execute({ id: '2', name: 'BrowserAct', input: { url: origin + '/split' } }, makeCtx(app));
	assert.equal(splitRes.isError, false, splitRes.content);
	assert.equal(working.created.length, 0);
	assert.equal(visibleLeaves.length, 2);

	// 切回 headless 后新开走无头窗口
	mode = 'headless';
	const headlessRes = await modeExec.execute({ id: '3', name: 'BrowserAct', input: { url: origin + '/bg' } }, makeCtx(app));
	assert.equal(headlessRes.isError, false, headlessRes.content);
	assert.equal(working.created.length, 1);

	// 3. 所有无头窗口都繁忙时直接返回配额错误，不回退弹出可见标签
	const busyRemote = createMockRemote(t);
	const busyBackend = createHeadlessBackend(app, {
		resolveRemote: () => busyRemote.remote,
		maxWindows: 1,
		isBusy: () => true,
	});
	await busyBackend.open(new URL(origin + '/busy'), 'Busy');
	const quotaMod = browserTools(app, { getMode: () => 'headless', headless: busyBackend });
	t.after(() => quotaMod.dispose());
	const quotaExec = createToolExecutor(createToolRegistry([quotaMod]));
	const leavesBefore = visibleLeaves.length;
	const quotaRes = await quotaExec.execute({ id: '4', name: 'BrowserAct', input: { url: origin + '/second' } }, makeCtx(app));
	assert.equal(quotaRes.isError, true);
	assert.match(quotaRes.content, /Too many active headless browser tabs/u);
	assert.equal(visibleLeaves.length, leavesBefore);
});

void test('normalizeSettings 对 browserMode 缺省为 headless 并校验合法值', () => {
	assert.equal(normalizeSettings({}).browserMode, 'headless');
	assert.equal(normalizeSettings({ browserMode: 'split-pane' }).browserMode, 'split-pane');
	assert.equal(normalizeSettings({ browserMode: 'headless' }).browserMode, 'headless');
	assert.equal(normalizeSettings({ browserMode: 'invalid' as unknown as ScribeSettings['browserMode'] }).browserMode, 'headless');
});

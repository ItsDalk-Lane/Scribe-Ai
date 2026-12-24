import type { App, EventRef, Workspace, WorkspaceLeaf, WorkspaceParent } from 'obsidian';
import {
	timedViewerRequest,
	viewerEnabled,
	viewerGuest,
	viewerUrl,
	webViewerType,
	type ViewerBackend,
	type ViewerHandle,
} from './browserHost';

// 智能体打开的网页集中放在编辑区右侧的独立分栏里：网页保持可见以便读取和截图，
// 但当前标签、编辑器光标和聊天输入框的焦点始终留在用户原来的位置。

type TabGroup = WorkspaceParent & { children?: unknown[]; selectTab?(leaf: WorkspaceLeaf): void };
type ShownElement = HTMLElement & { isShown?(): boolean };
type WorkspaceInternals = Workspace & { createLeafInTabGroup?(group: WorkspaceParent): WorkspaceLeaf };

const panes = new WeakMap<Workspace, TabGroup>();

function currentDocument(leaf?: WorkspaceLeaf | null): Document | undefined {
	if (typeof activeDocument !== 'undefined') return activeDocument;
	return leaf?.view?.containerEl?.ownerDocument;
}

function findActiveLeaf(workspace: Workspace, element: HTMLElement | null): WorkspaceLeaf | null {
	let matched: WorkspaceLeaf | null = null;
	let marked: WorkspaceLeaf | null = null;
	workspace.iterateAllLeaves?.(candidate => {
		const container = candidate.view?.containerEl;
		if (!container) return;
		if (element && typeof container.contains === 'function' && container.contains(element)) matched = candidate;
		else if (!marked && typeof container.closest === 'function' && container.closest('.workspace-leaf.mod-active')) marked = candidate;
	});
	return matched ?? marked ?? workspace.getMostRecentLeaf?.() ?? null;
}

/** 记住当前活动标签与键盘焦点，返回的函数把二者还原，不改变用户看到的布局。 */
export function keepFocus(app: App, fallbackLeaf?: WorkspaceLeaf): () => void {
	const workspace = app.workspace;
	const initialDoc = currentDocument(fallbackLeaf ?? workspace.getMostRecentLeaf?.());
	const active = initialDoc?.activeElement;
	const element = active && typeof (active as HTMLElement).focus === 'function' ? active as HTMLElement : null;
	const leaf = findActiveLeaf(workspace, element);
	return () => {
		try {
			if (leaf && (leaf.view?.containerEl?.isConnected ?? true)) {
				workspace.setActiveLeaf?.(leaf, { focus: false });
			}
			const doc = element?.ownerDocument ?? initialDoc;
			const current = doc?.activeElement as HTMLElement | null | undefined;
			if (element && element.isConnected && element !== doc?.body) {
				if (current !== element) element.focus({ preventScroll: true });
			} else if (current && current !== doc?.body && typeof current.blur === 'function') {
				current.blur();
			}
		} catch { /* 原标签已关闭时保持现状。 */ }
	};
}

function liveGroup(workspace: Workspace, group: WorkspaceParent | undefined): boolean {
	if (!group) return false;
	let found = false;
	workspace.iterateRootLeaves?.(leaf => { if (leaf.parent === group) found = true; });
	return found;
}

/** 浏览器分栏仍在主编辑区时复用，否则在用户最近使用的编辑区标签右侧新建分栏。 */
function paneLeaf(workspace: Workspace): WorkspaceLeaf {
	const pane = panes.get(workspace);
	if (pane && liveGroup(workspace, pane)) {
		const internal = workspace as WorkspaceInternals;
		if (typeof internal.createLeafInTabGroup === 'function') return internal.createLeafInTabGroup(pane);
		if (typeof workspace.createLeafInParent === 'function') return workspace.createLeafInParent(pane, pane.children?.length ?? 0);
	}
	const anchor = workspace.getMostRecentLeaf?.(workspace.rootSplit);
	const leaf = anchor && typeof workspace.createLeafBySplit === 'function'
		? workspace.createLeafBySplit(anchor, 'vertical')
		: workspace.getLeaf('tab');
	if (leaf.parent) panes.set(workspace, leaf.parent);
	return leaf;
}

export function inBrowserPane(app: App, leaf: WorkspaceLeaf): boolean {
	const pane = panes.get(app.workspace);
	return Boolean(pane) && leaf.parent === pane;
}

export function viewerShown(leaf: WorkspaceLeaf): boolean {
	const element = leaf.view?.containerEl as ShownElement | undefined;
	return typeof element?.isShown === 'function' ? element.isShown() : true;
}

async function revealInPane(app: App, leaf: WorkspaceLeaf): Promise<void> {
	if (viewerShown(leaf)) return;
	const group = leaf.parent as TabGroup | undefined;
	if (typeof group?.selectTab === 'function') {
		try { group.selectTab(leaf); } catch { /* 改用公开接口。 */ }
	}
	if (!viewerShown(leaf)) await app.workspace.revealLeaf(leaf);
}

/** 在浏览器分栏中打开网页且不激活。打开后在分栏内切到该标签，使页面可见。 */
export async function openViewer(app: App, viewType: string, state: Record<string, unknown>): Promise<WorkspaceLeaf> {
	const restore = keepFocus(app);
	try {
		const leaf = paneLeaf(app.workspace);
		await leaf.setViewState({ type: viewType, active: false, state });
		await revealInPane(app, leaf);
		return leaf;
	} finally { restore(); }
}

/**
 * 让网页在所在分栏中可见而不抢焦点。只在浏览器分栏内切换标签；
 * 网页与用户的笔记同处一个标签组时不切换，以免盖住用户正在看的内容。
 */
export async function showViewer(app: App, leaf: WorkspaceLeaf): Promise<boolean> {
	if (leaf.isDeferred) await leaf.loadIfDeferred();
	if (viewerShown(leaf) || !inBrowserPane(app, leaf)) return viewerShown(leaf);
	const restore = keepFocus(app, leaf);
	try { await revealInPane(app, leaf); } finally { restore(); }
	return viewerShown(leaf);
}

export function viewerWindowHidden(leaf: WorkspaceLeaf): boolean {
	return leaf.view?.containerEl?.ownerDocument?.visibilityState === 'hidden';
}

export function createWebViewerBackend(app: App): ViewerBackend {
	const handles = new WeakMap<WorkspaceLeaf, ViewerHandle>();
	const tracked = new Set<ViewerHandle>();
	const closedListeners = new Set<(handle: ViewerHandle) => void>();
	let layoutRef: EventRef | undefined;

	const handleFor = (leaf: WorkspaceLeaf): ViewerHandle => {
		let handle = handles.get(leaf);
		if (!handle) {
			handle = { kind: 'webviewer', leaf };
			handles.set(leaf, handle);
		}
		tracked.add(handle);
		return handle;
	};

	const ensureLayoutWatch = () => {
		if (layoutRef || typeof app.workspace?.on !== 'function') return;
		layoutRef = app.workspace.on('layout-change', () => {
			const live = new Set(app.workspace.getLeavesOfType(webViewerType));
			for (const handle of Array.from(tracked)) {
				if (handle.leaf && live.has(handle.leaf)) continue;
				tracked.delete(handle);
				for (const listener of closedListeners) {
					try { listener(handle); } catch { /* 单个监听器异常不影响其余清理。 */ }
				}
			}
		});
	};

	return {
		kind: 'webviewer',
		isAvailable() {
			return viewerEnabled(app);
		},
		listHandles() {
			return app.workspace.getLeavesOfType(webViewerType).map(handleFor);
		},
		isAlive(handle) {
			return Boolean(handle.leaf && app.workspace.getLeavesOfType(webViewerType).includes(handle.leaf));
		},
		getGuest(handle) {
			return handle.leaf ? viewerGuest(handle.leaf) : undefined;
		},
		getUrl(handle) {
			return handle.leaf ? viewerUrl(handle.leaf) : undefined;
		},
		getTitle(handle) {
			const leaf = handle.leaf;
			if (!leaf) return '';
			return viewerGuest(leaf)?.getTitle?.() || leaf.view.getDisplayText?.() || '';
		},
		async open(url, title) {
			const leaf = await openViewer(app, webViewerType, { url: url.href, title, navigate: true });
			return handleFor(leaf);
		},
		close(handle) {
			handle.leaf?.detach();
			tracked.delete(handle);
		},
		async prepareRead(handle, screenshot) {
			const leaf = handle.leaf;
			if (!leaf) return { ok: false, reason: 'Browser tab closed.' };
			const shown = await showViewer(app, leaf);
			if (!screenshot) return { ok: true };
			// 截图只拍可见画面。不把 Obsidian 窗口拉到前台，也不切换用户正在看的标签。
			if (viewerWindowHidden(leaf)) {
				return { ok: false, reason: 'Obsidian window is hidden or minimized, so no screenshot was taken. Use the text snapshot, or ask the user to show Obsidian and retry.' };
			}
			if (!shown) {
				return { ok: false, reason: 'Tab is hidden behind another tab, so no screenshot was taken. Use the text snapshot, or reopen the URL with BrowserAct without tab to show it in the browser pane.' };
			}
			return { ok: true };
		},
		captureScreenshot(_handle, guest, signal, checkAccess) {
			return timedViewerRequest(signal, () => {
				checkAccess?.();
				return guest.capturePage();
			});
		},
		async withKeyFocus(handle, guest, hooks, run) {
			const leaf = handle.leaf;
			if (!leaf) throw new Error('Browser tab closed.');
			if (viewerWindowHidden(leaf)) {
				throw new Error('Obsidian window is hidden or minimized. Key input needs a visible window. Use click or fill, or ask the user to show Obsidian.');
			}
			hooks.onFocusStart();
			// 按键必须让网页拿到键盘焦点。只临时借用，按完即把标签和焦点还给用户。
			const restore = keepFocus(app, leaf);
			try {
				await app.workspace.revealLeaf(leaf);
				hooks.checkBeforeFocus();
				leaf.view.containerEl.querySelector<HTMLElement>('webview')?.focus();
				guest.focus();
				return await run();
			} finally { restore(); }
		},
		onClosed(listener) {
			closedListeners.add(listener);
			ensureLayoutWatch();
			return () => { closedListeners.delete(listener); };
		},
		dispose() {
			if (layoutRef) {
				app.workspace.offref?.(layoutRef);
				layoutRef = undefined;
			}
			tracked.clear();
			closedListeners.clear();
		},
	};
}

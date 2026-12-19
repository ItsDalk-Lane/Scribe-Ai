import type { App, Workspace, WorkspaceLeaf, WorkspaceParent } from 'obsidian';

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

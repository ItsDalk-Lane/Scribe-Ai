import type { App, WorkspaceLeaf } from 'obsidian';
import { isPublicVaultItem } from './vaultSuggestions';

/**
 * 聊天界面的活跃笔记：编辑区内最近聚焦的那篇笔记。
 * 聊天在侧栏或独立窗口里时，编辑区仍显示着这篇笔记。聊天在编辑器标签页里时，原来的笔记标签页已被盖住，
 * 但记录没有变，所以仍是进入聊天前聚焦的那篇。
 */
export class ActiveNote {
	private focused: WorkspaceLeaf | null = null;

	constructor(private app: App) {}

	/** 记录编辑区内最近聚焦的笔记。聚焦聊天、侧栏或独立窗口里的内容时保持原记录。 */
	track = (leaf: WorkspaceLeaf | null) => {
		if (leaf?.getRoot() === this.app.workspace.rootSplit && leaf.getViewState().type === 'markdown') this.focused = leaf;
	};

	/** 布局恢复不触发活动标签页事件，启动时先记下编辑区当前显示的笔记。 */
	seed = () => {
		const { workspace } = this.app;
		const { notes } = this.editor();
		this.track(workspace.getMostRecentLeaf(workspace.rootSplit));
		// 启动时停在聊天等非笔记标签页：以上次最后离开的笔记恢复“进入聊天前”的那篇。
		const recent = workspace.getLastOpenFiles().find((path) => notes.has(path));
		if (!this.focused && recent) this.track(notes.get(recent) ?? null);
	};

	/** 返回活跃笔记的路径。聊天界面在编辑器标签页且编辑区只打开一篇笔记时，无需历史记录，直接取这一篇。 */
	note = (host: HTMLElement): string | null => {
		const { vault } = this.app;
		const { notes, inEditor } = this.editor(host);
		const focused = this.focused?.getViewState().state?.file as string | undefined;
		const [only] = notes.keys();
		const path = inEditor && notes.size === 1 ? only : focused && notes.has(focused) ? focused : undefined;
		const file = path ? vault.getAbstractFileByPath(path) : null;
		return file && isPublicVaultItem(vault, file) ? file.path : null;
	};

	/** 编辑区里打开的笔记，以及聊天界面是否也在编辑区。后台标签页可能已被 Obsidian 卸载，所以按保存的视图状态取路径。 */
	private editor(host?: HTMLElement) {
		const notes = new Map<string, WorkspaceLeaf>();
		let inEditor = false;
		this.app.workspace.iterateAllLeaves((leaf) => {
			if (leaf.getRoot() !== this.app.workspace.rootSplit) return;
			if (host && leaf.view.containerEl.contains(host)) inEditor = true;
			const { type, state } = leaf.getViewState();
			if (type === 'markdown' && typeof state?.file === 'string') notes.set(state.file, leaf);
		});
		return { notes, inEditor };
	}
}

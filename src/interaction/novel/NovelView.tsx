import { ItemView, Notice, type FileSystemAdapter, type ViewStateResult, type WorkspaceLeaf } from 'obsidian';
import type ScribeAiPlugin from '../../main';
import { NovelAssistant } from '../../orchestration/novel/assistant';
import { NovelDesk, messageOf } from '../../orchestration/novel/desk';
import { bookRoots } from '../../orchestration/novel/library';
import { isNovelMetadata } from '../../orchestration/novel/format';
import { NovelQueue, novelStorage } from '../../orchestration/novel/storage';
import { createHostContentRoot } from '../../ui/host/createHostContentRoot';
import { t } from './copy';
import { Shelf } from './Shelf';
import { Workbench } from './Workbench';
import { createNovelDrive } from './vault';

const type = 'scribe-ai-novel-workbench';
const icon = 'book-open-text';

class NovelView extends ItemView {
	private root?: ReturnType<typeof createHostContentRoot>;
	private current?: NovelAssistant;
	private readonly drive = createNovelDrive(this.app);
	private readonly queue = new NovelQueue();
	private readonly store = novelStorage((this.app.vault.adapter as FileSystemAdapter).getBasePath());
	private folder = '';
	private revision = 0;
	private closed = false;

	constructor(leaf: WorkspaceLeaf, private readonly plugin: ScribeAiPlugin) { super(leaf); }

	override getViewType() { return type; }
	override getDisplayText() { return t('title'); }
	override getIcon() { return icon; }
	override getState() { return this.folder ? {folder: this.folder} : {}; }

	override async setState(state: unknown, result: ViewStateResult) {
		const folder = state && typeof state === 'object' && 'folder' in state && typeof state.folder === 'string' ? state.folder : '';
		if (!this.root) this.folder = folder;
		else if (folder && folder !== this.folder) await this.enter(folder).catch(error => this.render(messageOf(error)));
		await super.setState(state, result);
	}

	private async release() {
		const current = this.current;
		if (!current) return;
		try { await current.dispose(); }
		finally { await current.desk.close(); }
		this.current = undefined;
	}

	private enter = (folder: string) => this.queue.run(async () => {
		if (this.closed) return;
		if (folder && !bookRoots(this.drive).includes(folder)) throw new Error('未找到这本书，请从书架重新打开。');
		if (this.current) {
			if (!this.current.desk.busy) await this.current.desk.flush();
			await this.release();
		}
		this.folder = '';
		if (folder) {
			const desk = await NovelDesk.open(this.drive, this.store, folder);
			this.current = new NovelAssistant(desk, this.plugin.services);
			this.folder = folder;
		}
		this.render();
		this.app.workspace.requestSaveLayout();
	});

	private openNote = async (path: string) => {
		const file = this.app.vault.getFileByPath(path);
		if (!file || file.extension !== 'md') throw new Error('找不到这篇笔记。');
		const workspace = this.app.workspace;
		const existing = workspace.getLeavesOfType('markdown').find(leaf => leaf.getViewState().state?.file === path);
		if (existing) await workspace.revealLeaf(existing);
		else await workspace.getLeaf('tab').openFile(file);
	};

	private render(problem?: string) {
		if (this.closed) return;
		const settings = () => { void this.plugin.openSettingsPage('knowledge').catch(error => new Notice(messageOf(error))); };
		this.root?.render(this.current
			? <Workbench key={this.folder} ai={this.current} onOpen={this.openNote} onShelf={() => this.enter('')}
				onSettings={settings}/>
			: <Shelf drive={this.drive} open={this.enter} revision={this.revision} problem={problem}
				services={this.plugin.services} onSettings={settings}/>);
	}

	override async onOpen() {
		this.closed = false;
		this.contentEl.classList.add('scribe-novel-host');
		this.root = createHostContentRoot(this.contentEl, {
			root: this.contentEl, keyboard: {keymap: this.app.keymap, parentScope: this.scope ?? this.app.scope},
		});
		const changed = (path: string, editor = false) => {
			if (!editor) this.drive.invalidate(path);
			if (this.current) this.current.desk.changed(path);
			else if (isNovelMetadata(path)) { this.revision++; this.render(); }
		};
		const {vault, workspace} = this.app;
		this.registerEvent(vault.on('create', file => changed(file.path)));
		this.registerEvent(vault.on('delete', file => changed(file.path)));
		this.registerEvent(vault.on('modify', file => changed(file.path)));
		this.registerEvent(vault.on('rename', (file, oldPath) => { changed(oldPath); changed(file.path); }));
		this.registerEvent(workspace.on('editor-change', (_editor, info) => { if (info.file) changed(info.file.path, true); }));
		if (this.folder) await this.enter(this.folder).catch(error => this.render(messageOf(error)));
		else this.render();
	}

	override async onClose() {
		this.closed = true;
		this.root?.unmount();
		this.root = undefined;
		this.contentEl.classList.remove('scribe-novel-host');
		await this.queue.run(() => this.release()).catch(error => new Notice(messageOf(error)));
	}
}

export function registerNovelWorkbench(plugin: ScribeAiPlugin) {
	plugin.registerView(type, leaf => new NovelView(leaf, plugin));
	const open = async () => {
		const workspace = plugin.app.workspace;
		const current = workspace.getLeavesOfType(type)[0];
		const leaf = current ?? workspace.getLeaf('tab');
		if (!current) await leaf.setViewState({type, active: true});
		await workspace.revealLeaf(leaf);
	};
	const run = () => { void open().catch(error => new Notice(messageOf(error))); };
	plugin.addCommand({id: 'open-novel-workbench', name: t('openStudio'), icon, callback: run});
	return {icon, label: t('title'), run};
}

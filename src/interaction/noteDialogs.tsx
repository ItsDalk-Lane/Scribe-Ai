import { randomUUID } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { MarkdownView, Modal, Notice, type FileSystemAdapter, type TFile } from 'obsidian';
import type ScribeAiPlugin from '../main';
import type { ConversationSnapshot, NoteRef } from '../types';
import { isWithinPath, normalizeVaultRelativePath } from '../tools/support/pathUtils';
import { createModalContentRoot } from '../ui/host/createModalContentRoot';
import { onPluginLayoutReady } from '../ui/host/pluginLayout';
import App from './App';
import { openNoteHistory } from './noteHistory';
import { installNoteDialogResize } from './noteDialogResize';
import { uiText } from './uiText';
import { tr } from './locales/translate';
import { isPublicVaultItem } from './vaultSuggestions';

interface SelectionQuote {
	text: string;
	verify(): Promise<boolean>;
	onClose?: () => void;
}

export class NoteDialogs {
	private readonly buttons = new Map<MarkdownView, { chat: HTMLElement; history: HTMLElement; panel?: ReturnType<typeof openNoteHistory> }>();
	private modal?: Modal;

	constructor(private plugin: ScribeAiPlugin) {}

	register() {
		const { app } = this.plugin;
		const state = this.plugin.services.localState;
		const onMove = (oldPath: string, newPath?: string) => {
			void state.moveNoteDialogs(oldPath, newPath).catch(() => new Notice(tr('dialog-note-open-failed')));
			this.refreshHeaders();
		};
		this.plugin.registerEvent(app.vault.on('rename', (file, oldPath) => onMove(oldPath, file.path)));
		this.plugin.registerEvent(app.vault.on('delete', (file) => onMove(file.path)));
		this.plugin.registerEvent(app.workspace.on('layout-change', this.refreshHeaders));
		this.plugin.registerEvent(app.workspace.on('active-leaf-change', this.refreshHeaders));
		this.plugin.registerEvent(app.workspace.on('file-open', this.refreshHeaders));
		onPluginLayoutReady(this.plugin, this.refreshHeaders);
		this.plugin.register(() => {
			this.modal?.close();
			for (const view of this.buttons.keys()) this.removeHeader(view);
			this.buttons.clear();
		});
	}

	private removeHeader(view: MarkdownView) {
		const header = this.buttons.get(view);
		header?.panel?.dispose();
		header?.chat.remove();
		header?.history.remove();
		this.buttons.delete(view);
	}

	private refreshHeaders = () => {
		const { app } = this.plugin;
		const views = new Set<MarkdownView>();
		app.workspace.iterateAllLeaves(({ view }) => {
			if (!(view instanceof MarkdownView)) return;
			views.add(view);
			const allowed = Boolean(view.file && isPublicVaultItem(app.vault, view.file));
			let header = this.buttons.get(view);
			if (header && (!header.chat.isConnected || !header.history.isConnected)) {
				this.removeHeader(view);
				header = undefined;
			}
			if (allowed && !header) {
				const history = view.addAction('history', uiText().chatHistory, () => {
					const file = view.file;
					const current = this.buttons.get(view);
					if (!file || !current || !isPublicVaultItem(app.vault, file)) return;
					if (current.panel?.file === file) { current.panel.toggle(); return; }
					current.panel?.dispose();
					current.panel = openNoteHistory(this.plugin, view, history, file, (id) => {
						if (view.file === file) this.open(file, undefined, id);
					});
				});
				history.setAttribute('aria-haspopup', 'dialog');
				history.setAttribute('aria-expanded', 'false');
				const chat = view.addAction('message-circle', tr('dialog-mode'), () => {
					if (view.file) this.open(view.file);
				});
				header = { chat, history };
				this.buttons.set(view, header);
			}
			if (!header) return;
			header.chat.hidden = header.history.hidden = !allowed;
			if (header.panel && (!allowed || header.panel.file !== view.file)) {
				header.panel.dispose();
				delete header.panel;
			}
		});
		for (const view of this.buttons.keys()) if (!views.has(view)) this.removeHeader(view);
	};

	open(file: TFile, selection?: SelectionQuote, historyId?: string) {
		const { app, services } = this.plugin;
		const { conversations, sessions } = services.orchestration;
		const path = file.path;
		if (!isPublicVaultItem(app.vault, file) || file.extension !== 'md') return;
		this.modal?.close();

		const modal = new Modal(app);
		modal.containerEl.addClass('scribe-note-dialog-container');
		modal.modalEl.addClass('scribe-note-dialog');
		modal.modalEl.setAttribute('role', 'dialog');
		modal.modalEl.setAttribute('aria-label', tr('dialog-mode'));
		modal.setTitle(tr('dialog-mode'));
		const mount = createModalContentRoot(modal, app.keymap);
		this.modal = modal;

		const current = () => this.modal === modal;
		const verifyNote = async () => {
			const relativePath = normalizeVaultRelativePath(path);
			if (!relativePath || file.path !== path || app.vault.getFileByPath(path) !== file || !isPublicVaultItem(app.vault, file)) return false;
			try {
				const vault = await realpath((app.vault.adapter as FileSystemAdapter).getBasePath());
				const requested = resolve(vault, relativePath);
				const actual = await realpath(requested);
				if (actual !== requested || !isWithinPath(vault, actual)) return false;
				const entry = await stat(actual);
				return entry.isFile() && entry.nlink === 1 && app.vault.getFileByPath(path) === file;
			} catch { return false; }
		};
		const local = services.localState;
		const resize = installNoteDialogResize(modal, local);
		let sequence = 0;
		const openSnapshot = async (id?: string, quote?: SelectionQuote, title?: string) => {
			const version = ++sequence;
			if (!await verifyNote()) throw new Error(tr('dialog-note-open-failed'));
			if (quote && !await quote.verify()) throw new Error(tr('the-original-selection-is-unavailable'));
			const snapshot: ConversationSnapshot = id ? await conversations.load(id) : { id: randomUUID(), kind: 'dialog', runs: [] };
			if (!current() || sequence !== version) return;
			if (id && !snapshot.runs.length && !snapshot.queue?.length && !snapshot.emptySaved && !snapshot.hasGoal) {
				throw new Error(uiText().chatHistoryError);
			}
			const noteDialog = {
				path, quote: quote?.text, attachNote: !id || local.noteDialogIds(path).includes(snapshot.id),
				async onSend() {
					if (app.vault.getFileByPath(file.path) === file && isPublicVaultItem(app.vault, file)) {
						await local.linkNoteDialog(file.path, snapshot.id);
					}
				},
				async verify(refs: readonly NoteRef[], quotes: readonly string[]) {
					if (refs.some((ref) => ref.path === path) && !await verifyNote()) throw new Error(tr('dialog-note-open-failed'));
					if (quote && quotes.includes(quote.text) && !await quote.verify()) throw new Error(tr('the-original-selection-is-unavailable'));
				},
			};
			let mode = local.loadExecutionMode(snapshot.id);
			const render = () => {
				if (!current() || sequence !== version) return;
				mount.render(<App key={snapshot.id} plugin={this.plugin} conversation={snapshot} mode={mode} selected open
					conversations={[]} initialError="" noteDialog={noteDialog}
					onModeChange={(next) => {
						mode = next;
						void local.saveExecutionMode(next, snapshot.id, false).catch(() => new Notice(uiText().saveFailed));
						render();
					}} onActivity={() => {}}
					onRefresh={async () => {
						if (!title || !(await conversations.load(snapshot.id)).runs.length) return;
						await sessions.renameConversation(snapshot.id, title);
						title = undefined;
					}}
					onOpen={(next) => openSnapshot(next)}
					onRename={async (target, name) => { await sessions.renameConversation(target, name); return true; }}
					onArchive={(target, archived) => sessions.setConversationArchived(target, archived)}
					onDelete={(target) => sessions.deleteConversation(target)}
					onFork={(fork) => { void openSnapshot(fork.id).catch(fail); }}
					onNew={(name) => { void openSnapshot(undefined, undefined, name).catch(fail); }} />);
			};
			render();
		};
		const fail = (cause: unknown) => {
			if (!current()) return;
			new Notice(cause instanceof Error ? cause.message : tr('dialog-note-open-failed'));
			modal.close();
		};
		modal.onClose = () => {
			if (current()) this.modal = undefined;
			resize();
			mount.unmount();
			selection?.onClose?.();
		};
		modal.open();
		void openSnapshot(historyId, selection).catch(fail);
	}
}

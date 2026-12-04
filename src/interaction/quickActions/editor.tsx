import { realpath, stat } from 'node:fs/promises';
import { relative, resolve } from 'node:path';
import { EditorState, Prec, type Extension } from '@codemirror/state';
import { EditorView, ViewPlugin, type ViewUpdate } from '@codemirror/view';
import { editorInfoField, Notice, type FileSystemAdapter, type Modal, type TFile } from 'obsidian';
import type ScribeAiPlugin from '../../main';
import { mapQuickRange, quickReceiver } from '../../orchestration/quickAction';
import { DEFAULT_QUICK_ACTIONS, visibleQuickEntries, type QuickAction } from '../../orchestration/settings/quickActions';
import { isWithinPath, normalizeVaultRelativePath } from '../../tools/support/pathUtils';
import { createHostContentRoot } from '../../ui/host/createHostContentRoot';
import { errorText, tr } from '../skills/dialog';
import { isPublicVaultItem } from '../vaultSuggestions';
import { openQuickResult } from './result';
import { QuickToolbar } from './toolbar';

interface Target { from: number; to: number; text: string; file: TFile; path: string; changed?: true }

export function quickActionEditor(plugin: ScribeAiPlugin): Extension {
	let modal: Modal | undefined;
	plugin.register(() => modal?.close());
	const settings = () => plugin.services.settings.quickActions ?? DEFAULT_QUICK_ACTIONS;
	const extensions = ViewPlugin.fromClass(class {
		private owner = crypto.randomUUID();
		private frame?: number;
		private host?: HTMLElement;
		private root?: ReturnType<typeof createHostContentRoot>;
		private shown?: Target;
		private shownSettings?: ReturnType<typeof settings>;
		private tracked?: Target;
		private dismissed = false;
		private pointer?: number;
		private win?: Window;
		private dropListeners?: () => void;
		private offMigration: () => void;
		private offSettings: () => void;
		private destroyed = false;

		constructor(readonly view: EditorView) {
			this.bindWindow();
			this.offMigration = view.dom.onWindowMigrated(() => this.bindWindow());
			this.offSettings = plugin.subscribeSettings(this.schedule);
		}

		private bindWindow() {
			this.dropListeners?.();
			const doc = this.view.dom.ownerDocument;
			const win = doc.defaultView;
			if (!win) return;
			this.win = win;
			const start = (event: PointerEvent) => {
				if (event.button !== 0 || this.inToolbar(event.target)) return;
				this.dismiss();
				if (event.target instanceof win.Node && this.view.contentDOM.contains(event.target)) this.pointer = event.pointerId;
			};
			const end = (event: PointerEvent) => {
				if (this.pointer !== event.pointerId) return;
				this.pointer = undefined;
				this.dismissed = false;
				this.schedule();
			};
			const blur = () => { this.pointer = undefined; this.dismiss(); };
			doc.addEventListener('pointerdown', start, true);
			doc.addEventListener('pointerup', end, true);
			doc.addEventListener('pointercancel', end, true);
			win.addEventListener('blur', blur);
			this.dropListeners = () => {
				win.cancelAnimationFrame(this.frame ?? 0);
				this.frame = undefined;
				doc.removeEventListener('pointerdown', start, true);
				doc.removeEventListener('pointerup', end, true);
				doc.removeEventListener('pointercancel', end, true);
				win.removeEventListener('blur', blur);
			};
			this.hide();
			this.schedule();
		}

		private inToolbar(node: EventTarget | null) {
			const win = this.view.dom.ownerDocument.defaultView;
			return Boolean(win && node instanceof win.Element && node.closest(`[data-scribe-quick-owner="${this.owner}"]`));
		}

		private get file() {
			if (!this.view.dom.closest('.markdown-source-view')) return null;
			return this.view.state.field(editorInfoField, false)?.file ?? null;
		}

		private get editable() {
			return this.view.state.facet(EditorView.editable) && !this.view.state.facet(EditorState.readOnly);
		}

		private matches(target: Target): boolean {
			return !this.destroyed && !target.changed && this.view.dom.isConnected && this.editable
				&& this.file === target.file && target.file.path === target.path && plugin.app.vault.getFileByPath(target.path) === target.file
				&& isPublicVaultItem(plugin.app.vault, target.file) && this.view.state.sliceDoc(target.from, target.to) === target.text;
		}

		private async verify(target: Target): Promise<boolean> {
			if (!this.matches(target)) return false;
			try {
				const relativePath = normalizeVaultRelativePath(target.path);
				if (!relativePath) return false;
				const root = await realpath((plugin.app.vault.adapter as FileSystemAdapter).getBasePath());
				const requested = resolve(root, relativePath);
				const actual = await realpath(requested);
				if (!isWithinPath(root, actual) || relative(requested, actual)) return false;
				const file = await stat(actual);
				return file.isFile() && file.nlink === 1 && this.matches(target);
			} catch { return false; }
		}

		update(update: ViewUpdate): void {
			if (this.tracked && update.docChanged && !this.tracked.changed) {
				const mapped = mapQuickRange(this.tracked, update.changes);
				if (mapped) Object.assign(this.tracked, mapped);
				else this.tracked.changed = true;
			}
			if (update.selectionSet && !update.startState.selection.eq(update.state.selection) || update.docChanged) this.dismissed = false;
			if (update.selectionSet || update.docChanged || update.focusChanged || update.viewportChanged || update.geometryChanged) this.schedule();
		}

		private schedule = () => {
			if (this.frame !== undefined || !this.win) return;
			this.frame = this.win.requestAnimationFrame(() => {
				this.frame = undefined;
				this.render();
			});
		};

		private hide() {
			if (!this.shown) return;
			this.shown = undefined;
			this.root?.render(null);
		}

		private dismiss = () => {
			this.dismissed = true;
			this.hide();
		};

		private render() {
			const { view } = this;
			const config = settings();
			const file = this.file;
			const { main, ranges } = view.state.selection;
			const text = view.state.sliceDoc(main.from, main.to);
			if (!config.enabled || this.dismissed || modal || this.pointer !== undefined || !file || file.extension !== 'md' || !this.editable
				|| !isPublicVaultItem(plugin.app.vault, file) || ranges.length !== 1 || !text.trim()
				|| (!view.hasFocus && !this.inToolbar(view.dom.ownerDocument.activeElement))) {
				this.hide();
				return;
			}
			const coordinate = () => view.coordsAtPos(main.from, 1) ?? view.coordsAtPos(main.to, -1);
			if (!coordinate()) { this.hide(); return; }
			if (this.shown?.file === file && this.shown.text === text && this.shown.from === main.from && this.shown.to === main.to
				&& this.shownSettings === config) return;
			const target: Target = { from: main.from, to: main.to, text, file, path: file.path };
			this.shown = target;
			this.shownSettings = config;
			if (!this.root) {
				this.host = view.dom.createDiv({ cls: 'scribe-quick-editor-host' });
				this.root = createHostContentRoot(this.host, { root: this.host });
			}
			const anchor = { contextElement: view.contentDOM, getBoundingClientRect: () => {
				const box = coordinate();
				const win = view.dom.ownerDocument.defaultView;
				return box && win ? new win.DOMRect(box.left, box.top, 1, box.bottom - box.top) : view.contentDOM.getBoundingClientRect();
			} };
			this.root.render(<QuickToolbar anchor={anchor} owner={this.owner} entries={visibleQuickEntries(config.entries)} limit={config.limit}
				dismiss={this.dismiss} copy={cut => void this.copy(target, cut)} action={entry => this.run(target, entry)} />);
		}

		keyDown(event: KeyboardEvent) {
			if (!this.shown || event.isComposing) return false;
			if (event.key === 'Escape') {
				this.dismiss();
				return true;
			}
			if (event.key !== 'Tab' || event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return false;
			const first = this.view.dom.ownerDocument.querySelector<HTMLButtonElement>(`.scribe-quick-toolbar[data-scribe-quick-owner="${this.owner}"] button`);
			if (!first) return false;
			first.focus({ preventScroll: true });
			return true;
		}

		private async copy(target: Target, cut: boolean) {
			if (!this.matches(target)) return;
			this.tracked = target;
			this.dismiss();
			try {
				const clipboard = this.view.dom.ownerDocument.defaultView?.navigator.clipboard;
				if (!clipboard || !await this.verify(target)) throw new Error(tr('无法读取原选区。', 'The original selection is unavailable.'));
				await clipboard.writeText(target.text);
				if (cut) {
					if (!await this.verify(target)) throw new Error(tr('已复制，原选区变化后无法剪切。', 'Copied. The altered selection could not be cut.'));
					this.view.dispatch({ changes: { from: target.from, to: target.to, insert: '' }, userEvent: 'delete.cut' });
				}
			} catch (cause) { new Notice(errorText(cause)); }
			finally { if (this.tracked === target) this.tracked = undefined; }
		}

		private run(target: Target, entry: QuickAction) {
			if (modal || !this.matches(target)) return;
			const { settings, communication } = plugin.services;
			try {
				const receiver = quickReceiver(entry, settings, communication.models);
				this.tracked = target;
				this.dismiss();
				modal = openQuickResult(plugin, entry, {
					text: target.text,
					verify: () => this.verify(target),
					write: async (text, mode) => {
						if (!await this.verify(target)) return false;
						const insert = mode === 'append' ? '\n\n' + text : text;
						const from = mode === 'append' ? target.to : target.from;
						this.view.dispatch({ changes: { from, to: target.to, insert },
							selection: { anchor: from + this.view.state.toText(insert).length }, userEvent: 'input.scribe-quick-action' });
						return true;
					},
				}, receiver, () => { modal = undefined; this.tracked = undefined; });
			} catch (cause) {
				new Notice(errorText(cause));
			}
		}

		destroy() {
			this.destroyed = true;
			this.dropListeners?.();
			this.offMigration();
			this.offSettings();
			this.root?.unmount();
			this.host?.remove();
		}
	});
	return [extensions, Prec.high(EditorView.domEventHandlers({
		keydown: (event, view) => view.plugin(extensions)?.keyDown(event) ?? false,
	}))];
}

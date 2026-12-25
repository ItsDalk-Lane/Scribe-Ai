import { EditorState, Prec, StateEffect, StateField, type Extension, type Text } from '@codemirror/state';
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate } from '@codemirror/view';
import { language } from '@codemirror/language';
import { editorInfoField, type App } from 'obsidian';
import { sensitiveFilePath } from '../filePrivacy';
import { textFormat } from '../textFormat';
import { editorFile } from './nativeEditor';
import type { CompletionService } from '../orchestration/completion/pipeline';
import type { CompletionSettings } from '../orchestration/completion/settings';
import { keyBinding, triggerAction } from '../orchestration/completion/trigger';

interface Ghost {
	path?: string;
	text: string;
	pos: number;
	doc: Text;
	loading?: boolean;
}

const setGhost = StateEffect.define<Ghost>();
const clearGhost = StateEffect.define<void>();
const AUTO_TRIGGER_DELAY_MS = 500;
const editable = (view: EditorView) => view.state.facet(EditorView.editable) && !view.state.facet(EditorState.readOnly);

class GhostWidget extends WidgetType {
	constructor(readonly text: string) { super(); }

	eq(other: GhostWidget): boolean { return this.text === other.text; }

	toDOM(view: EditorView): HTMLElement {
		const doc = view.dom.ownerDocument;
		// 宿主助手只在父节点上创建，先挂到同一份文档的 body 再摘下来，弹出窗口里才不会挂错文档。
		const span = doc.body.createSpan({ cls: 'scribe-completion-ghost', text: this.text, attr: { 'aria-hidden': 'true' } });
		span.remove();
		return span;
	}

	ignoreEvent(): boolean { return true; }
}

/** 手动与自动触发共用请求和建议状态。 */
export function completionExtension(service: CompletionService, read: () => CompletionSettings, app?: App): Extension {
	const source = (view: EditorView) => app ? editorFile(view, app) : view.state.field(editorInfoField, false)?.file;
	const allowed = (view: EditorView) => {
		const file = source(view);
		return file ? !sensitiveFilePath(file.path) : !app;
	};
	const ghostField = StateField.define<Ghost | null>({
		create: () => null,
		// 文档或光标一变就自行清除：更新过程中不能再派发事务。
		update(value, transaction) {
			if (transaction.docChanged || transaction.selection) return null;
			if (value && transaction.state.field(editorInfoField, false)?.file !== transaction.startState.field(editorInfoField, false)?.file) return null;
			for (const effect of transaction.effects) {
				if (effect.is(setGhost)) return effect.value.doc === transaction.newDoc ? effect.value : null;
				if (effect.is(clearGhost)) return null;
			}
			return value;
		},
		provide: (field) => EditorView.decorations.from(field, (ghost): DecorationSet => ghost
			? Decoration.set([Decoration.widget({ widget: new GhostWidget(ghost.text), side: 1 }).range(ghost.pos)])
			: Decoration.none),
	});

	const completionPlugin = ViewPlugin.fromClass(class {
		private controller: AbortController | undefined;
		private timer: number | undefined;
		private waitingForComposition = false;
		private epoch = 0;
		private version = 0;

		constructor(readonly view: EditorView) {}

		get pending(): boolean { return Boolean(this.controller); }
		get scheduled(): boolean { return this.timer !== undefined || this.waitingForComposition; }

		private stop(): void {
			this.epoch++;
			this.controller?.abort();
			this.controller = undefined;
			if (this.timer !== undefined) this.view.dom.ownerDocument.defaultView?.clearTimeout(this.timer);
			this.timer = undefined;
			this.waitingForComposition = false;
		}

		private schedule(): void {
			this.timer = this.view.dom.ownerDocument.defaultView?.setTimeout(() => {
				this.timer = undefined;
				const view = this.view;
				if (!(read().autoTrigger && view.hasFocus && allowed(view) && editable(view) && view.state.selection.main.empty)) return;
				if (view.compositionStarted) {
					this.waitingForComposition = true;
					return;
				}
				if (service.available()) void this.request(true);
			}, AUTO_TRIGGER_DELAY_MS);
		}

		compositionEnded(): void {
			if (!this.waitingForComposition) return;
			this.waitingForComposition = false;
			this.schedule();
		}

		cancel(): void {
			this.stop();
			if (this.view.state.field(ghostField, false)) this.view.dispatch({ effects: clearGhost.of(undefined) });
		}

		accept(ghost: Ghost): void {
			this.stop();
			this.view.dispatch({
				changes: { from: ghost.pos, insert: ghost.text },
				selection: { anchor: ghost.pos + ghost.text.length },
				effects: clearGhost.of(undefined),
			});
		}

		update(update: ViewUpdate): void {
			if (update.docChanged) {
				this.version++;
				this.stop();
				const { enabled, autoTrigger } = read();
				if (enabled && autoTrigger && this.view.hasFocus && allowed(this.view)) this.schedule();
			} else if (update.selectionSet || (update.focusChanged && !this.view.hasFocus)
				|| update.startState.field(editorInfoField, false)?.file !== update.state.field(editorInfoField, false)?.file) {
				this.stop();
			}
		}

		async request(automatic = false): Promise<void> {
			this.stop();
			const view = this.view;
			if (!allowed(view)) return;
			const file = source(view);
			const path = file?.path;
			const format = file ? textFormat(file.name, view.state.facet(language)?.name) : undefined;
			const doc = view.state.doc;
			const cursor = view.state.selection.main.head;
			const input = {
				doc: doc.toString(), cursor, docVersion: this.version, automatic,
				format,
				title: read().includeHeadingContext && format?.kind === 'markdown' ? file?.basename : undefined,
			};
			const epoch = this.epoch;
			const controller = this.controller = new AbortController();
			view.dispatch({ effects: setGhost.of({ text: '…', pos: cursor, doc, path, loading: true }) });
			const result = await service.request(input, controller.signal, () => ({
				doc: view.state.doc === doc ? input.doc : view.state.doc.toString(),
				cursor: view.state.selection.main.head, docVersion: this.version,
			}));
			// 期间有过任何编辑或取消，这次结果就不再落地。
			if (epoch !== this.epoch || this.controller !== controller) return;
			this.controller = undefined;
			view.dispatch({ effects: source(view) === file && file?.path === path && result.ok && result.text
				? setGhost.of({ text: result.text, pos: cursor, doc, path })
				: clearGhost.of(undefined) });
		}

		destroy(): void { this.stop(); }
	});

	return [
		ghostField,
		completionPlugin,
		EditorView.focusChangeEffect.of((_state, focusing) => focusing ? null : clearGhost.of(undefined)),
		EditorView.domEventObservers({ compositionend: (_event, view) => view.plugin(completionPlugin)?.compositionEnded() }),
		Prec.highest(EditorView.domEventHandlers({
			keydown: (event, view) => {
				const instance = view.plugin(completionPlugin);
				if (!instance) return false;
				const escape = event.key === 'Escape';
				const key = escape ? '' : keyBinding(event);
				const { triggerKey } = read();
				if (!escape && key !== triggerKey) return false;
				const ghost = view.state.field(ghostField, false);
				if (!escape && (!allowed(view) || (ghost && ghost.path !== source(view)?.path))) {
					instance.cancel();
					return false;
				}
				const action = triggerAction({
					key, triggerKey, escape, repeating: event.repeat,
					ghost: ghost ? (ghost.loading ? 'loading' : 'ready') : 'none',
					pending: instance.pending || (escape && instance.scheduled), available: service.available(),
					editable: editable(view),
					collapsed: view.state.selection.main.empty,
					composing: event.isComposing || view.composing,
				});
				if (action === 'pass') return false;
				event.preventDefault();
				if (action === 'accept' && ghost) instance.accept(ghost);
				else if (action === 'dismiss') instance.cancel();
				else if (action === 'request') void instance.request();
				return true;
			},
		})),
	];
}

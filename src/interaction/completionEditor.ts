import { Prec, StateEffect, StateField, type Extension } from '@codemirror/state';
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate } from '@codemirror/view';
import { editorInfoField } from 'obsidian';
import type { CompletionService } from '../orchestration/completion/pipeline';
import type { CompletionSettings } from '../orchestration/completion/settings';
import { keyBinding, triggerAction } from '../orchestration/completion/trigger';

interface Ghost {
	text: string;
	pos: number;
	loading?: boolean;
}

const setGhost = StateEffect.define<Ghost>();
const clearGhost = StateEffect.define<void>();
const revealTimers = new WeakMap<HTMLElement, number>();

/** 幽灵文字按码点逐步显现；接受的永远是完整文本，不是已显现的部分。 */
class GhostWidget extends WidgetType {
	constructor(readonly text: string, readonly revealMs: number) { super(); }

	eq(other: GhostWidget): boolean { return this.text === other.text && this.revealMs === other.revealMs; }

	toDOM(view: EditorView): HTMLElement {
		const doc = view.dom.ownerDocument;
		// 宿主助手只在父节点上创建，先挂到同一份文档的 body 再摘下来，弹出窗口里才不会挂错文档。
		const span = doc.body.createSpan({ cls: 'scribe-completion-ghost', attr: { 'aria-hidden': 'true' } });
		span.remove();
		const chars = [...this.text];
		const reduced = doc.defaultView?.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;
		if (!this.revealMs || reduced || chars.length < 2) {
			span.textContent = this.text;
			return span;
		}
		const step = Math.max(1, Math.ceil(chars.length / Math.max(1, Math.round(this.revealMs / 16))));
		let shown = 0;
		const timer = window.setInterval(() => {
			shown = Math.min(chars.length, shown + step);
			span.textContent = chars.slice(0, shown).join('');
			if (shown >= chars.length) window.clearInterval(timer);
		}, 16);
		revealTimers.set(span, timer);
		return span;
	}

	ignoreEvent(): boolean { return true; }

	destroy(dom: HTMLElement): void {
		const timer = revealTimers.get(dom);
		if (timer) window.clearInterval(timer);
		revealTimers.delete(dom);
	}
}

/** 按设置的组合键请求补全，同一个键在有建议时接受；任何编辑、光标移动或失焦立即清除并取消在途请求。 */
export function completionExtension(service: CompletionService, read: () => CompletionSettings): Extension {
	const ghostField = StateField.define<Ghost | null>({
		create: () => null,
		// 文档或光标一变就自行清除：更新过程中不能再派发事务。
		update(value, transaction) {
			for (const effect of transaction.effects) {
				if (effect.is(setGhost)) return effect.value;
				if (effect.is(clearGhost)) return null;
			}
			return value && !transaction.docChanged && !transaction.selection ? value : null;
		},
		provide: (field) => EditorView.decorations.from(field, (ghost): DecorationSet => ghost
			? Decoration.set([Decoration.widget({ widget: new GhostWidget(ghost.text, ghost.loading ? 0 : read().revealMs), side: 1 }).range(ghost.pos)])
			: Decoration.none),
	});

	const completionPlugin = ViewPlugin.fromClass(class {
		private controller: AbortController | undefined;
		private epoch = 0;
		private version = 0;

		constructor(readonly view: EditorView) {}

		get pending(): boolean { return Boolean(this.controller); }

		private stop(): void {
			this.epoch++;
			this.controller?.abort();
			this.controller = undefined;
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
			if (update.docChanged) this.version++;
			const moved = update.docChanged || update.selectionSet || (update.focusChanged && !this.view.hasFocus);
			if (moved && (this.pending || update.state.field(ghostField, false))) this.stop();
		}

		async request(): Promise<void> {
			const view = this.view;
			const cursor = view.state.selection.main.head;
			const input = {
				doc: view.state.doc.toString(), cursor, docVersion: this.version,
				// 只有开启标题上下文时才需要笔记名。
				title: read().includeHeadingContext ? view.state.field(editorInfoField, false)?.file?.basename : undefined,
			};
			const epoch = ++this.epoch;
			const controller = this.controller = new AbortController();
			view.dispatch({ effects: setGhost.of({ text: '…', pos: cursor, loading: true }) });
			const result = await service.request(input, controller.signal, () => ({
				doc: view.state.doc.toString(), cursor: view.state.selection.main.head, docVersion: this.version,
			}));
			// 期间有过任何编辑或取消，这次结果就不再落地。
			if (epoch !== this.epoch || this.controller !== controller) return;
			this.controller = undefined;
			view.dispatch({ effects: result.ok && result.text
				? setGhost.of({ text: result.text, pos: view.state.selection.main.head })
				: clearGhost.of(undefined) });
		}

		destroy(): void { this.stop(); }
	});

	return [
		ghostField,
		completionPlugin,
		EditorView.focusChangeEffect.of((_state, focusing) => focusing ? null : clearGhost.of(undefined)),
		Prec.highest(EditorView.domEventHandlers({
			keydown: (event, view) => {
				const instance = view.plugin(completionPlugin);
				if (!instance) return false;
				const escape = event.key === 'Escape';
				const key = escape ? '' : keyBinding(event);
				const { triggerKey } = read();
				if (!escape && key !== triggerKey) return false;
				const ghost = view.state.field(ghostField, false);
				const action = triggerAction({
					key, triggerKey, escape,
					ghost: ghost ? (ghost.loading ? 'loading' : 'ready') : 'none',
					pending: instance.pending, available: service.available(),
					editable: view.state.facet(EditorView.editable),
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

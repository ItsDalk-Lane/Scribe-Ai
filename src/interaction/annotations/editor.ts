import { syntaxTree } from '@codemirror/language';
import type { SyntaxNode } from '@lezer/common';
import { Prec, RangeSetBuilder, type ChangeDesc, type Extension, type Text } from '@codemirror/state';
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate } from '@codemirror/view';
import { Notice, type TFile } from 'obsidian';
import type ScribeAiPlugin from '../../main';
import { annotationReceiver, streamAnnotation } from '../../orchestration/annotations/generate';
import { contextOf, locateAll, annotationPlain, overlaps, repeatedQuote, trimRange, type Placement, type TextRange } from '../../orchestration/annotations/locate';
import type { Annotation, AnnotationKind } from '../../orchestration/annotations/model';
import { annotationSettings } from '../../orchestration/annotations/settings';
import { mapQuickRange } from '../../orchestration/quickAction';
import { applyAnnotationTones, createAnnotationIcon } from '../../ui/annotationMark';
import { tr } from '../locales/translate';
import { editorFile } from '../nativeEditor';
import { confirmEditorSend } from '../editorSend';
import { markdownText } from '../../textFormat';
import { isPublicVaultItem } from '../vaultSuggestions';
import { holdQuickToolbar, holdSelectionHighlight, selectionTarget, verifyNote, verifySelection, type QuickTarget } from '../quickActions/selection';
import { AnnotationOverlayHost, annotationErrorText, type AnnotationAnchor, type EditSession } from './overlays';
import { openAnnotation } from './navigation';

const blockNames = /^(?:Document|Paragraph|Heading|ATXHeading[1-6]|SetextHeading[12]|Blockquote|List|ListItem|Task|Table|TableRow|TableCell|TableHeader|CodeBlock|FencedCode|HorizontalRule|HTMLBlock|Frontmatter|Callout|Lemma|BlockMath|Math|Comment|Block)$/;
const marks = {
	comment: Decoration.mark({ class: 'scribe-annotation scribe-annotation-comment' }),
	remark: Decoration.mark({ class: 'scribe-annotation scribe-annotation-remark' }),
};
const rank = (kind: AnnotationKind) => kind === 'comment' ? 0 : 1;

/** 选区的起点或终点落在加粗、链接等标记内部时，吸附到完整的标记。 */
export function snapRange(view: EditorView, range: TextRange): TextRange {
	const tree = syntaxTree(view.state);
	const block = (node: SyntaxNode) => node.type.isTop || blockNames.test(node.name)
		|| (node.to - node.from < 2000 && view.state.doc.sliceString(node.from, node.to).includes('\n'));
	// 从最内层的节点往上走：位置落在节点内部就扩到它的边界；正好在边界上时继续看上一级。
	const expand = (position: number, forward: boolean) => {
		let edge = position;
		for (let node: SyntaxNode | null = tree.resolveInner(position, forward ? 1 : -1); node && node.from < node.to && !block(node); node = node.parent) {
			if (node.from < position && position < node.to) edge = forward ? Math.max(edge, node.to) : Math.min(edge, node.from);
		}
		return edge;
	};
	return { from: expand(range.from, false), to: Math.max(range.from, expand(range.to, true)) };
}

class IconWidget extends WidgetType {
	constructor(readonly record: Annotation, readonly lost: boolean) { super(); }
	eq(other: IconWidget) {
		return other instanceof IconWidget && other.record === this.record && other.lost === this.lost && other.label === this.label;
	}
	private get label() {
		return tr(this.record.kind === 'comment' ? (this.lost ? 'annotation-lost-comment-card' : 'annotation-comment-card')
			: (this.lost ? 'annotation-lost-remark-card' : 'annotation-remark-card'), { body: this.record.body });
	}
	toDOM(view: EditorView) {
		return createAnnotationIcon({ id: this.record.id, kind: this.record.kind, lost: this.lost, label: this.label }, view.dom.ownerDocument);
	}
	ignoreEvent() { return true; }
}

function annotationLabel(kind: AnnotationKind) {
	return tr(kind === 'comment' ? 'annotation-comment' : 'annotation-remark');
}

/** 把定位结果变成编辑器装饰：范围两头的标记、原文末尾的图标按钮，失联的只剩图标。 */
export function decorate(placements: Placement[], doc: Text): DecorationSet {
	if (!placements.length) return Decoration.none;
	const items: { from: number; to: number; rank: number; value: Decoration }[] = [];
	for (const item of placements) {
		const { record } = item;
		if (item.lost) {
			// 失联图标留在最后一次已知的位置；位置正好在行首时放到这一行的开头。
			const at = Math.min(item.from, doc.length);
			items.push({ from: at, to: at, rank: rank(record.kind),
				value: Decoration.widget({ side: at > 0 && at < doc.length && doc.lineAt(at).from === at ? 1 : -1, widget: new IconWidget(record, true) }) });
		} else if (item.from < item.to) {
			items.push({ from: item.from, to: item.to, rank: rank(record.kind), value: marks[record.kind] });
			items.push({ from: item.to, to: item.to, rank: rank(record.kind), value: Decoration.widget({ side: -1, widget: new IconWidget(record, false) }) });
		}
	}
	items.sort((a, b) => a.from - b.from || a.value.startSide - b.value.startSide || a.rank - b.rank);
	const builder = new RangeSetBuilder<Decoration>();
	for (const item of items) builder.add(item.from, item.to, item.value);
	return builder.finish();
}

/** 选区的矩形：跨行时取首行起点到末行终点的包围盒。 */
function rangeRect(view: EditorView, from: number, to: number): DOMRect {
	const win = view.dom.ownerDocument.defaultView!;
	const content = view.contentDOM.getBoundingClientRect();
	const first = view.coordsAtPos(from, 1), last = view.coordsAtPos(to, -1) ?? first;
	if (!first || !last) return content;
	const doc = view.state.doc;
	const single = doc.lineAt(Math.min(from, doc.length)).number === doc.lineAt(Math.min(to, doc.length)).number;
	const left = single ? Math.min(first.left, last.left) : Math.min(first.left, content.left);
	const right = single ? Math.max(first.right, last.right) : Math.max(last.right, content.right);
	return new win.DOMRect(left, first.top, Math.max(1, right - left), Math.max(last.bottom, first.bottom) - first.top);
}

/** 两次定位结果相同就不重画；正文改了图标的无障碍名称要跟着换，所以正文也算在内。 */
const same = (a: Placement[], b: Placement[], bodies: WeakMap<Annotation, string>) => a === b || (a.length === b.length && a.every((item, index) => {
	const other = b[index]!;
	return other.record === item.record && other.from === item.from && other.to === item.to && other.lost === item.lost
		&& other.fuzzy === item.fuzzy && bodies.get(item.record) === item.record.body;
}));

const icons = new WeakMap<EditorView, AnnotationEditor>();

/** 编辑器里的批注：正文边框与图标、悬浮卡片、悬浮输入框和重新附着。 */
class AnnotationEditor {
	private placements: Placement[] = [];
	private bodies = new WeakMap<Annotation, string>();
	private set: DecorationSet = Decoration.none;
	private overlays: AnnotationOverlayHost;
	private waiting: Annotation | undefined;
	private confirmed: TextRange | undefined;
	private file: TFile | null;
	private noticeAt = 0;
	private destroyed = false;
	private offStore: () => void;
	private offSettings: () => void;
	private releaseHighlight?: () => void;

	constructor(readonly view: EditorView, private plugin: ScribeAiPlugin) {
		this.overlays = new AnnotationOverlayHost({
			// 弹层限制在编辑器的滚动区域内。
			root: view.dom, collisionArea: { root: view.scrollDOM },
			edit: (record, anchor) => this.open(record, anchor), focus: () => { if (!this.destroyed) view.focus(); },
			onDismiss: () => { this.clearHighlight(); },
		}, { peers: record => this.service.peers(record), openPeer: record => void openAnnotation(plugin, record) });
		this.file = this.currentFile;
		this.paintTones();
		view.contentDOM.addEventListener('pointerover', this.onOver);
		view.contentDOM.addEventListener('pointerout', this.onOut);
		view.contentDOM.addEventListener('click', this.onClick);
		this.offStore = this.service.subscribe(path => {
			if (path !== this.file?.path) return;
			this.overlays.closeIfRemoved(this.service.recordsOf(path));
			this.refreshFromStore();
		});
		this.offSettings = plugin.subscribeSettings(this.paintTones);
		this.reconcile();
	}

	private get service() { return this.plugin.services.annotations; }
	private get currentFile() {
		return editorFile(this.view, this.plugin.app);
	}

	update(update: ViewUpdate) {
		const session = this.overlays.current?.mode === 'edit' ? this.overlays.current.session : undefined;
		if (session?.target && this.currentFile === session.target.file && update.docChanged && !session.target.changed) {
			const mapped = mapQuickRange(session.target, update.changes);
			if (mapped) Object.assign(session.target, mapped);
			else session.target.changed = true;
		}
		const file = this.currentFile;
		if (file !== this.file) {
			this.leave();
			this.file = file;
			this.reconcile();
		} else if (update.docChanged) this.reconcile(update.changes);
		const moved = update.selectionSet && !update.startState.selection.eq(update.state.selection);
		if (moved) this.watchSelection();
		// 新建批注的生成期间选区变化或原文被改：停止生成并提示。编辑已有批注时不跟随选区。
		if (session?.target && (moved || session.target.changed) && this.overlays.stopGeneration()) new Notice(tr('annotation-generation-stopped'));
	}

	get decorations() { return this.set; }

	private paintTones = () => {
		const settings = annotationSettings(this.plugin.services.settings);
		applyAnnotationTones(this.view.dom.ownerDocument.body, settings.commentColor, settings.remarkColor);
	};

	/** 存储通知发生在编辑事务之外，需主动刷新装饰，不能等用户下一次输入。 */
	private refreshFromStore() {
		const previous = this.set;
		this.reconcile();
		if (this.set !== previous) queueMicrotask(() => {
			if (!this.destroyed) this.view.dispatch({});
		});
	}

	private reconcile = (changes?: ChangeDesc) => {
		const file = this.destroyed ? null : this.currentFile;
		const service = this.service;
		if (!file) { this.paint([]); return; }
		const records = service.recordsOf(file.path);
		if (!records.length) {
			this.paint([]);
			// 启动时不读取批注文件：第一次遇到时才载入，载入后再定位一次。
			if (!service.store.settled) void service.load().then(() => { if (!this.destroyed && this.currentFile === file) this.refreshFromStore(); });
			return;
		}
		if (changes) service.edited(file.path);
		this.paint(service.resolve(file.path, this.view.state.doc.toString(), changes));
	};

	private paint(placements: Placement[]) {
		if (same(this.placements, placements, this.bodies)) return;
		for (const item of placements) this.bodies.set(item.record, item.record.body);
		this.placements = placements;
		this.set = decorate(placements, this.view.state.doc);
	}

	private iconOf(event: Event) {
		const target = event.target as Node | null;
		return target?.nodeType === 1 ? (target as Element).closest<HTMLElement>('.scribe-annotation-icon') : null;
	}

	private recordOf(id: string | undefined) {
		return id ? this.service.recordsOf(this.file?.path ?? '').find(record => record.id === id) : undefined;
	}

	private onOver = (event: PointerEvent) => {
		if (event.pointerType !== 'mouse') return;
		const icon = this.iconOf(event);
		const related = event.relatedTarget as Node | null;
		if (!icon || (related && typeof related.nodeType === 'number' && icon.contains(related))) return;
		const record = this.recordOf(icon.dataset.scribeAnnotation);
		if (record) this.overlays.hover(icon, record);
	};

	private onOut = (event: PointerEvent) => {
		// 指针还在图标内部移动不算离开。
		const icon = this.iconOf(event);
		const related = event.relatedTarget as Node | null;
		if (!icon || (related && typeof related.nodeType === 'number' && icon.contains(related))) return;
		this.overlays.unhover();
	};

	private onClick = (event: MouseEvent) => {
		const icon = this.iconOf(event);
		const record = icon && this.recordOf(icon.dataset.scribeAnnotation);
		if (!icon || !record) return;
		event.preventDefault();
		event.stopPropagation();
		this.open(record, icon);
	};

	keyDown(event: KeyboardEvent) {
		if (event.isComposing) return false;
		const target = event.target;
		const icon = target && 'closest' in target ? (target as Element).closest<HTMLElement>('.scribe-annotation-icon') : null;
		// 焦点落在图标按钮上时，回车和空格只触发按钮，不再交给编辑器的按键命令。
		if (icon && (event.key === 'Enter' || event.key === ' ')) { icon.click(); return true; }
		if (event.key !== 'Escape' || !this.waiting) return false;
		this.cancelWaiting();
		return true;
	}

	private highlight(from: number, to: number) {
		this.clearHighlight();
		this.releaseHighlight = holdSelectionHighlight(this.view, from, to);
	}

	private clearHighlight() {
		this.releaseHighlight?.();
		this.releaseHighlight = undefined;
	}

	private open(record: Annotation, anchor?: AnnotationAnchor) {
		const item = this.placements.find(placement => placement.record === record);
		if (!item) return;
		anchor ??= this.view.contentDOM.querySelector<HTMLElement>(`.scribe-annotation-icon[data-scribe-annotation="${record.id}"]`)
			?? this.rangeAnchor(() => rangeRect(this.view, item.from, Math.max(item.from, item.to)));
		if (!item.lost && item.from < item.to) this.highlight(item.from, item.to);
		else this.clearHighlight();
		this.overlays.show({ mode: 'edit', session: this.editSession(record, anchor) });
	}

	/** 工具栏上的评论、备注：选区与同类型的批注重叠时进入那一条的编辑，否则弹出输入框。 */
	async annotate(kind: AnnotationKind) {
		if (this.overlays.current?.mode === 'edit') return;
		// 批注文件可能还没读过：读完再判断重叠，否则会漏掉已有的批注。
		if (!this.service.store.settled) await this.service.load();
		const target = this.snapped();
		if (!target) return;
		holdQuickToolbar(this.view);
		const existing = this.placements.find(item => !item.lost && item.record.kind === kind && overlaps(item, target));
		if (existing) { this.open(existing.record); return; }
		this.highlight(target.from, target.to);
		this.overlays.show({ mode: 'edit', session: this.newSession(kind, target) });
	}

	/** AI 快捷操作的结果弹窗里的「保存为评论」「保存为备注」：保存后正文里随即出现标记，工具栏不重新出现。 */
	async saveAs(kind: AnnotationKind, body: string, original?: QuickTarget) {
		const target = this.snapped(original);
		if (!target) return false;
		const { outcome, cause } = await this.create(kind, target, body);
		const name = annotationLabel(kind);
		if (outcome === 'gone') new Notice(tr('annotation-original-gone', { kind: name }));
		else if (outcome === 'overlap') new Notice(tr('annotation-overlap-saved', { kind: name }));
		else if (outcome === 'error') new Notice(annotationErrorText(cause));
		return outcome === 'saved';
	}

	/** 当前主选区：去掉首尾空白，落在标记内部的边界吸附到完整标记。 */
	private snapped(original?: QuickTarget): QuickTarget | undefined {
		const target = original ?? selectionTarget(this.plugin, this.view);
		if (!target) return undefined;
		if (!markdownText(target.path)) return target;
		const text = this.view.state.sliceDoc(target.from, target.to);
		const trimmed = trimRange(text, 0, text.length);
		if (trimmed.from === trimmed.to) return undefined;
		const range = snapRange(this.view, { from: target.from + trimmed.from, to: target.from + trimmed.to });
		return { ...target, from: range.from, to: range.to, text: this.view.state.sliceDoc(range.from, range.to) };
	}

	private overlaps(kind: AnnotationKind, range: TextRange, except?: Annotation) {
		return this.placements.some(item => !item.lost && item.record !== except && item.record.kind === kind && overlaps(item, range));
	}

	private async create(kind: AnnotationKind, target: QuickTarget, body: string, leavingDoc?: string): Promise<{ outcome: 'saved' | 'overlap' | 'gone' | 'error'; cause?: unknown }> {
		// 保存前复核选区没有变化；与同类型批注重叠时拒绝，不覆盖已有批注。
		if (!this.service.store.settled) await this.service.load();
		let doc: string;
		if (await verifySelection(this.plugin, this.view, target)) doc = this.view.state.doc.toString();
		else {
			const { file, path } = target;
			if (leavingDoc === undefined || target.changed || file.path !== path || this.plugin.app.vault.getFileByPath(path) !== file
				|| !isPublicVaultItem(this.plugin.app.vault, file) || !await verifyNote(this.plugin, path)) return { outcome: 'gone' };
			doc = (await this.plugin.app.vault.read(file)).replace(/\r\n?/gu, '\n');
			if (doc !== leavingDoc || doc.slice(target.from, target.to) !== target.text) return { outcome: 'gone' };
		}
		const placed = locateAll(doc, this.service.recordsOf(target.path));
		if (placed.some(item => !item.lost && item.record.kind === kind && overlaps(item, target))) return { outcome: 'overlap' };
		try {
			const { from, to, text, path } = target;
			this.service.create({ kind, path, original: text, quote: text, plain: annotationPlain(path, text), body, from, to, repeatCount: repeatedQuote(doc, text), ...contextOf(doc, from, to) });
		} catch (cause) { return { outcome: 'error', cause }; }
		this.reconcile();
		return { outcome: 'saved' };
	}

	private newSession(kind: AnnotationKind, target: QuickTarget): EditSession {
		const name = annotationLabel(kind);
		const originalDoc = this.view.state.doc.toString();
		return {
			kind, target, value: '', anchor: this.rangeAnchor(() => rangeRect(this.view, target.from, target.to)),
			save: async (value, leaving) => {
				if (!value.trim()) return undefined;
				const { outcome, cause } = await this.create(kind, target, value, leaving ? originalDoc : undefined);
				if (outcome === 'gone') new Notice(tr('annotation-original-gone', { kind: name }));
				else if (outcome === 'overlap') new Notice(tr('annotation-overlap-saved', { kind: name }));
				else if (outcome === 'error') return annotationErrorText(cause);
				return undefined;
			},
			remove: () => {},
			generate: (input, signal, onText) => this.generate(kind, target, input, signal, onText, () => verifySelection(this.plugin, this.view, target)),
		};
	}

	private editSession(record: Annotation, anchor: AnnotationAnchor): EditSession {
		const item = this.placements.find(placement => placement.record === record);
		const doc = this.view.state.doc;
		const file = this.file;
		// 失联批注的原文已经找不到：生成时用创建时的原文，只复核笔记本身。
		const selection = item && !item.lost ? { from: item.from, to: item.to, text: doc.sliceString(item.from, item.to) } : { from: -1, to: -1, text: record.original };
		return {
			kind: record.kind, record, anchor, value: record.body,
			save: async value => {
				try { this.service.save(record, value); this.reconcile(); return undefined; }
				catch (cause) { return annotationErrorText(cause); }
			},
			remove: () => {
				try { this.service.remove(record); this.reconcile(); }
				catch (cause) { new Notice(annotationErrorText(cause)); }
			},
			reattach: () => this.wait(record),
			generate: (input, signal, onText) => this.generate(record.kind, selection, input, signal, onText,
				() => file && selection.from >= 0 ? verifySelection(this.plugin, this.view, { ...selection, file, path: record.path }) : verifyNote(this.plugin, record.path)),
		};
	}

	private async generate(kind: AnnotationKind, selection: TextRange & { text: string }, input: string, signal: AbortSignal, onText: (text: string) => void,
		verify: () => Promise<boolean>) {
		const file = this.currentFile;
		if (!file) throw new Error(tr('the-original-selection-is-unavailable'));
		const path = file.path;
		await confirmEditorSend(this.plugin.app, path, signal);
		if (file !== this.currentFile || file.path !== path) throw new Error(tr('the-original-selection-is-unavailable'));
		const { settings, communication: { models } } = this.plugin.services;
		const receiver = annotationReceiver(settings, models);
		const { text, from, to } = selection;
		await streamAnnotation({ kind, input, selection: text, note: this.view.state.doc.toString(), from, to, receiver, settings, models, signal,
			verifySelection: async () => this.currentFile === file && file.path === path && await verify(), onText });
	}

	private rangeAnchor(rect: () => DOMRect): AnnotationAnchor {
		return { contextElement: this.view.contentDOM, getBoundingClientRect: rect };
	}

	/** 重新附着：收起输入框，等待用户在正文中选中一段文字。 */
	private wait(record: Annotation) {
		this.waiting = record;
		this.confirmed = undefined;
		this.view.contentDOM.querySelector(`.scribe-annotation-icon[data-scribe-annotation="${record.id}"]`)?.setAttribute('data-scribe-target', '');
		new Notice(tr('annotation-pick-hint'));
		this.watchSelection();
	}

	private cancelWaiting() {
		if (!this.waiting) return;
		this.view.contentDOM.querySelector(`[data-scribe-annotation="${this.waiting.id}"]`)?.removeAttribute('data-scribe-target');
		this.waiting = undefined;
		this.confirmed = undefined;
		if (this.overlays.current?.mode === 'confirm') this.overlays.clear();
	}

	private watchSelection() {
		const record = this.waiting;
		if (!record) return;
		const { main } = this.view.state.selection;
		const text = this.view.state.sliceDoc(main.from, main.to);
		const trimmed = trimRange(text, 0, text.length);
		const range = { from: main.from + trimmed.from, to: main.from + trimmed.to };
		if (range.from === range.to || this.overlaps(record.kind, range, record)) {
			// 新选区与同类型的批注重叠：不出确认条，选中的当下就提示。
			if (this.confirmed) { this.confirmed = undefined; this.overlays.clear(); }
			if (range.from !== range.to && Date.now() - this.noticeAt > 1500) {
				this.noticeAt = Date.now();
				new Notice(tr('annotation-overlap-pick', { kind: annotationLabel(record.kind) }));
			}
			return;
		}
		if (this.confirmed?.from === range.from && this.confirmed.to === range.to) return;
		this.confirmed = range;
		this.overlays.show({ mode: 'confirm', record, anchor: this.rangeAnchor(() => rangeRect(this.view, range.from, range.to)),
			confirm: () => this.attach(record, range), cancel: () => this.cancelWaiting() });
	}

	private attach(record: Annotation, range: TextRange) {
		if (this.overlaps(record.kind, range, record)) { this.cancelWaiting(); return; }
		try { this.service.attach(record, range.from, range.to, this.view.state.doc.toString()); }
		catch (cause) { new Notice(annotationErrorText(cause)); }
		this.cancelWaiting();
		this.reconcile();
	}

	/** 关闭或切换笔记：内容非空且原文仍然有效时保存，否则不保存并提示原因。切换到其他应用不算，这里不会被触发。 */
	private leave() {
		const session = this.overlays.current?.mode === 'edit' ? this.overlays.current.session : undefined;
		this.overlays.stopGeneration();
		this.cancelWaiting();
		this.overlays.close('leave');
		if (session && (session.record || session.value.trim())) void session.save(session.value, true).then(problem => {
			if (problem) new Notice(problem);
			// 插件可能随即卸载，不再等防抖，直接写盘。
			return this.service.flush();
		}).catch(() => {});
	}

	destroy() {
		this.destroyed = true;
		this.leave();
		this.view.contentDOM.removeEventListener('pointerover', this.onOver);
		this.view.contentDOM.removeEventListener('pointerout', this.onOut);
		this.view.contentDOM.removeEventListener('click', this.onClick);
		this.offStore();
		this.offSettings();
		this.overlays.destroy();
	}
}

export function annotationEditor(plugin: ScribeAiPlugin): Extension {
	const extensions = ViewPlugin.fromClass(class {
		private editor: AnnotationEditor;
		constructor(readonly view: EditorView) {
			this.editor = new AnnotationEditor(view, plugin);
			icons.set(view, this.editor);
		}
		update(update: ViewUpdate) { this.editor.update(update); }
		get decorations() { return this.editor.decorations; }
		destroy() { icons.delete(this.view); this.editor.destroy(); }
	}, { decorations: instance => instance.decorations });
	return [extensions, Prec.high(EditorView.domEventHandlers({
		keydown: (event, view) => icons.get(view)?.keyDown(event) ?? false,
	}))];
}

export function annotateSelection(view: EditorView, kind: AnnotationKind) { void icons.get(view)?.annotate(kind); }

export async function saveSelectionAs(view: EditorView, kind: AnnotationKind, body: string, original?: QuickTarget): Promise<boolean> {
	return icons.get(view)?.saveAs(kind, body, original) ?? false;
}

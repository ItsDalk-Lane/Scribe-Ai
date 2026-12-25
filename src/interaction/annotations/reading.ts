import { MarkdownRenderChild, Notice, type MarkdownPostProcessor, type MarkdownPostProcessorContext, type MarkdownSectionInformation } from 'obsidian';
import type ScribeAiPlugin from '../../main';
import { annotationReceiver, streamAnnotation } from '../../orchestration/annotations/generate';
import { inLines, lineOffsets, locateAll, markdownPlain, similarity, type Placement } from '../../orchestration/annotations/locate';
import { AnnotationFailure, type Annotation, type AnnotationKind } from '../../orchestration/annotations/model';
import { annotationSettings } from '../../orchestration/annotations/settings';
import { applyAnnotationTones, createAnnotationIcon, createAnnotationMark } from '../../ui/annotationMark';
import { tr } from '../locales/translate';
import { confirmEditorSend } from '../editorSend';
import { verifyNote } from '../quickActions/selection';
import { AnnotationOverlayHost, annotationErrorText, type EditSession } from './overlays';
import { openAnnotation } from './navigation';

const excluded = '.hover-preview, .markdown-embed, .internal-embed, .print, .markdown-export, .canonical-js-export-view';
const blockTags = /^(?:P|LI|TD|TH|DIV|UL|OL|TABLE|THEAD|TBODY|TR|BLOCKQUOTE|H[1-6]|SECTION|PRE|DL|DD|DT)$/;
const blockSelector = 'li, p, td, th, h1, h2, h3, h4, h5, h6, pre, blockquote, div, dd, dt';
const blockOf = (node: Node) => node.parentElement?.closest(blockSelector) ?? null;
const normalize = (text: string) => text.replace(/\s+/gu, ' ');
const label = (record: Annotation, lost: boolean) => tr(record.kind === 'comment'
	? (lost ? 'annotation-lost-comment-card' : 'annotation-comment-card') : (lost ? 'annotation-lost-remark-card' : 'annotation-remark-card'), { body: record.body });

/** 一段渲染结果里的文字：把各个文字节点拼起来并折叠空白，记下每个位置落在哪个节点。块与块之间补一个分隔。 */
function textMap(root: HTMLElement): { text: string; at(index: number, left?: boolean): { node: Text; offset: number } } {
	const win = root.ownerDocument.defaultView!;
	const walker = root.ownerDocument.createTreeWalker(root, win.NodeFilter.SHOW_TEXT, {
		acceptNode: (node: Node) => (node.parentElement?.closest('.scribe-annotation-icon, script, style, .math') ? win.NodeFilter.FILTER_REJECT : win.NodeFilter.FILTER_ACCEPT),
	});
	const nodes: Text[] = [], starts: number[] = [], parts: string[] = [];
	let length = 0, block: Element | null | undefined;
	for (let node = walker.nextNode(); node; node = walker.nextNode()) {
		const owner = node.parentElement?.closest(blockSelector) ?? null;
		if (nodes.length && owner !== block) { parts.push(' '); length++; }
		block = owner;
		nodes.push(node as Text);
		starts.push(length);
		parts.push((node as Text).data);
		length += (node as Text).data.length;
	}
	const raw = parts.join(''), text = normalize(raw);
	// 折叠后的第 j 个字符对应原文的位置
	const rawAt: number[] = [];
	let spaced = false;
	for (let i = 0; i < raw.length; i++) {
		if (/\s/u.test(raw[i]!)) { if (spaced) continue; spaced = true; }
		else spaced = false;
		rawAt.push(i);
	}
	rawAt.push(raw.length);
	return { text, at(index, left = false) {
		const target = rawAt[Math.min(index, rawAt.length - 1)]!;
		let low = 0, high = starts.length - 1;
		while (low < high) {
			const middle = (low + high + 1) >> 1;
			if (starts[middle]! <= target) low = middle;
			else high = middle - 1;
		}
		// 两个相邻文字节点的接缝上，终点偏向前面节点的末尾，这样整段落在同一个节点里时两头指向同一个节点。
		if (left && low > 0 && starts[low] === target && starts[low - 1]! + nodes[low - 1]!.data.length === target) low--;
		return { node: nodes[low]!, offset: Math.min(target - starts[low]!, nodes[low]!.data.length) };
	} };
}

/** 把一段渲染出的文字包进标记。整段落在同一个文字节点里时直接切分节点；跨节点时交给选区接口，选区切进元素内部（比如只到半个链接）时先把两边拆开再包。 */
function wrapText(doc: Document, span: HTMLElement, start: { node: Text; offset: number }, end: { node: Text; offset: number }) {
	if (start.node === end.node) {
		const tail = start.node.splitText(end.offset);
		const matched = start.node.splitText(start.offset);
		// 切分后留下的空文字节点去掉，外层包装里只剩这一个标记。
		if (!start.node.data) start.node.remove();
		if (!tail.data) tail.remove();
		matched.replaceWith(span);
		span.append(matched);
		return;
	}
	const range = doc.createRange();
	range.setStart(start.node, start.offset);
	range.setEnd(end.node, end.offset);
	try { range.surroundContents(span); }
	catch { span.append(range.extractContents()); range.insertNode(span); }
}

/** 用引文前后的文字区分重复；已经被别的批注占住的位置跳过。 */
function pick(text: string, needle: string, record: Annotation, used: [number, number][]): number | undefined {
	const before = normalize(markdownPlain(record.before)).slice(-12), after = normalize(markdownPlain(record.after)).slice(0, 12);
	let best: { at: number; score: number } | undefined;
	for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + 1)) {
		if (used.some(([from, to]) => at < to && at + needle.length > from)) continue;
		const score = (before ? similarity(before, text.slice(Math.max(0, at - before.length), at)) : 0)
			+ (after ? similarity(after, text.slice(at + needle.length, at + needle.length + after.length)) : 0);
		if (!best || score > best.score) best = { at, score };
	}
	return best?.at;
}

/** 阅读视图里的一篇笔记：承载它的批注标记、悬浮卡片和编辑界面。可以查看和编辑，不能创建。 */
class ReadingAnnotations {
	private overlays: AnnotationOverlayHost;
	private records: Annotation[] = [];
	private placements: Placement[] = [];
	private source: string | undefined;
	private path: string | undefined;
	private marked = new WeakMap<HTMLElement, Annotation[]>();
	private unsubscribe: () => void;

	constructor(private plugin: ScribeAiPlugin, private root: HTMLElement) {
		this.overlays = new AnnotationOverlayHost({
			root,
			// 阅读段落可能先在文档外渲染，等显示卡片时再取整块阅读区。
			get collisionArea() { return { root: root.closest<HTMLElement>('.markdown-preview-view') ?? root }; },
			edit: (record, anchor) => this.open(record, anchor), focus: () => root.focus(),
		}, { peers: record => this.plugin.services.annotations.peers(record), openPeer: record => void openAnnotation(this.plugin, record) });
		const settings = annotationSettings(plugin.services.settings);
		applyAnnotationTones(root.ownerDocument.body, settings.commentColor, settings.remarkColor);
		root.addEventListener('pointerover', this.onOver);
		root.addEventListener('pointerout', this.onOut);
		root.addEventListener('click', this.onClick);
		this.unsubscribe = plugin.services.annotations.subscribe(path => {
			if (path === this.path) this.refreshRecords(path);
		});
	}

	private refreshRecords(path: string) {
		const next = this.plugin.services.annotations.recordsOf(path);
		const retained = new Set(next);
		const removed = new Set(this.records.filter(record => !retained.has(record)).map(record => record.id));
		this.records = next;
		this.placements = this.placements.filter(item => retained.has(item.record));
		if (!removed.size) return;
		this.overlays.closeIfRemoved(next);
		this.root.querySelectorAll<HTMLElement>('.scribe-annotation-icon').forEach(icon => {
			if (removed.has(icon.dataset.scribeAnnotation ?? '')) icon.remove();
		});
		this.root.querySelectorAll<HTMLElement>('.scribe-annotation').forEach(span => {
			const records = this.marked.get(span);
			if (!records?.some(record => removed.has(record.id))) return;
			const remaining = records.filter(record => retained.has(record));
			if (!remaining.length) span.replaceWith(...Array.from(span.childNodes));
			else {
				this.marked.set(span, remaining);
				span.dataset.scribeAnnotation = remaining[0]?.id;
				for (const { kind } of records) span.classList.toggle(`scribe-annotation-${kind}`, remaining.some(record => record.kind === kind));
			}
		});
	}

	/** 打开或切换笔记：换了一篇时收起正在编辑的界面，内容非空就保存。 */
	async openNote(path: string, records: Annotation[]) {
		if (this.path !== path) {
			const session = this.overlays.current?.mode === 'edit' ? this.overlays.current.session : undefined;
			this.overlays.close('leave');
			if (session) void session.save(session.value);
			this.path = path;
			this.source = undefined;
		}
		this.records = records;
	}

	/** 给一个已渲染的段落加上标记。取到段落信息时只处理原文落在这些行里的批注。 */
	async render(element: HTMLElement, info: MarkdownSectionInformation | null, docId: string) {
		const file = this.path ? this.plugin.app.vault.getFileByPath(this.path) : null;
		if (!file) return;
		const source = await this.plugin.app.vault.cachedRead(file);
		if (source !== this.source) {
			this.source = source;
			this.placements = locateAll(source, this.records);
		}
		const offsets = info ? lineOffsets(source) : undefined;
		const items = info && offsets
			? this.placements.filter(item => inLines(item, [info.lineStart + 1, info.lineEnd + 1], offsets))
			: this.placements;
		if (!items.length) return;
		element.dataset.scribeAnnotations = docId;
		const doc = element.ownerDocument;
		const used: [number, number][] = [];
		const done: { from: number; to: number; top: HTMLElement; span: HTMLElement }[] = [];
		for (const item of items) {
			const { record } = item;
			const kind: AnnotationKind = record.kind;
			if (item.lost) {
				// 失联图标留在最后一次已知的位置所在的段落开头。
				element.prepend(createAnnotationIcon({ id: record.id, kind, lost: true, label: label(record, true) }, doc));
				continue;
			}
			const icon = () => createAnnotationIcon({ id: record.id, kind, label: label(record, false) }, doc);
			// 评论与备注落在同一段文字上：共用同一个标记，图标评论在前、备注在后。
			const shared = done.find(entry => entry.from === item.from && entry.to === item.to);
			if (shared) {
				shared.span.classList.add(`scribe-annotation-${kind}`);
				this.marked.get(shared.span)?.push(record);
				let last: Node = shared.top;
				while (last.nextSibling?.nodeName === 'BUTTON') last = last.nextSibling;
				last.parentNode?.insertBefore(icon(), last.nextSibling);
				continue;
			}
			const needle = normalize(markdownPlain(source.slice(item.from, item.to)));
			if (!needle) continue;
			const map = textMap(element);
			const at = pick(map.text, needle, record, used);
			if (at === undefined) continue;
			const start = map.at(at), end = map.at(at + needle.length, true);
			// 跨出所在段落的文字（比如引了两个列表项）没法用一个标记包住，阅读视图里不画。
			if (blockOf(start.node) !== blockOf(end.node)) continue;
			const span = createAnnotationMark(kind, doc);
			this.marked.set(span, [record]);
			span.dataset.scribeAnnotation = record.id;
			wrapText(doc, span, start, end);
			// 图标排在最外层的包装之后，不落进链接或加粗里面：包装里除了这个标记没有别的有效内容时继续向外走。
			let top = span;
			for (let parent = top.parentElement; parent && parent !== element && !blockTags.test(parent.tagName)
				&& Array.from(parent.childNodes).every(node => node === top || (node.nodeType === 3 && !node.textContent)); parent = top.parentElement) top = parent;
			top.after(icon());
			used.push([at, at + needle.length]);
			done.push({ from: item.from, to: item.to, top, span });
		}
	}

	private recordOf(id: string | undefined) {
		return id ? this.records.find(record => record.id === id) : undefined;
	}

	private iconOf(event: Event) {
		const target = event.target as Node | null;
		return target?.nodeType === 1 ? (target as Element).closest<HTMLElement>('.scribe-annotation-icon') : null;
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
		this.open(record, icon);
	};

	private open(record: Annotation, anchor: HTMLElement) {
		this.overlays.show({ mode: 'edit', session: this.session(record, anchor) });
	}

	private session(record: Annotation, anchor: HTMLElement): EditSession {
		const { plugin } = this;
		const service = plugin.services.annotations;
		return {
			kind: record.kind, record, anchor, value: record.body,
			save: async value => {
				try { service.save(record, value); }
				catch (cause) { return annotationErrorText(cause); }
				return undefined;
			},
			remove: () => {
				try { service.remove(record); }
				catch (cause) { new Notice(annotationErrorText(cause)); return; }
			},
			generate: async (input, signal, onText) => {
				const file = plugin.app.vault.getFileByPath(record.path);
				if (!file) throw new AnnotationFailure('annotations-selection-changed');
				const path = record.path;
				await confirmEditorSend(plugin.app, path, signal);
				if (file.path !== path || record.path !== path) throw new AnnotationFailure('annotations-selection-changed');
				const source = await plugin.app.vault.read(file);
				const item = locateAll(source, service.recordsOf(record.path)).find(placement => placement.record === record && !placement.lost);
				const { settings, communication: { models } } = plugin.services;
				const receiver = annotationReceiver(settings, models);
				await streamAnnotation({ kind: record.kind, input, selection: item ? source.slice(item.from, item.to) : record.original,
					note: source, from: item?.from ?? -1, to: item?.to ?? -1, receiver, settings, models, signal, onText,
					verifySelection: async () => path === record.path && plugin.app.vault.getFileByPath(record.path) === file && await verifyNote(plugin, record.path)
						&& service.recordsOf(record.path).includes(record) && await plugin.app.vault.read(file) === source });
			},
		};
	}

	destroy() {
		const state = this.overlays.current;
		this.overlays.stopGeneration();
		if (state?.mode === 'edit') void state.session.save(state.session.value);
		this.unsubscribe();
		this.root.removeEventListener('pointerover', this.onOver);
		this.root.removeEventListener('pointerout', this.onOut);
		this.root.removeEventListener('click', this.onClick);
		this.overlays.destroy();
	}
}

/** 阅读视图的批注：边框、尾部图标、悬浮卡片和失联图标。悬停预览、嵌入和导出 PDF 中不显示。 */
export function annotationReadingView(plugin: ScribeAiPlugin): MarkdownPostProcessor {
	const views = new WeakMap<HTMLElement, ReadingAnnotations>();
	return async (element: HTMLElement, context: MarkdownPostProcessorContext) => {
		if (element.closest(excluded)) return;
		const service = plugin.services.annotations;
		if (!service.store.settled) await service.load();
		const records = service.recordsOf(context.sourcePath);
		if (!records.length) return;
		const root = element.closest<HTMLElement>('.markdown-preview-view') ?? element;
		if (element.dataset.scribeAnnotations === context.docId) return;
		let view = views.get(root);
		if (!view) {
			view = new ReadingAnnotations(plugin, root);
			views.set(root, view);
			const readingView = view;
			const child = new MarkdownRenderChild(root);
			child.register(() => {
				views.delete(root);
				readingView.destroy();
			});
			context.addChild(child);
		}
		await view.openNote(context.sourcePath, records);
		await view.render(element, context.getSectionInfo(element), context.docId);
	};
}

import { ViewPlugin } from '@codemirror/view';
import type ScribeAiPlugin from '../main';

/** 两次定位超过这个距离视为重新落点：直接到位，不滑行。 */
const JUMP_DISTANCE = 600;

/** 聊天与批注输入框是原生 textarea，选区 API 取不到框内光标，只能靠镜像量。 */
const CARET_FIELDS = '.scribe-composer-skill-field > textarea.scribe-ui-textarea, .scribe-annotation-composer textarea.scribe-annotation-input';

/** 镜像要复刻的实测值：少一项换行位置就和输入框不一致。 */
const MIRRORED = ['boxSizing', 'width', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft',
	'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth', 'fontFamily', 'fontSize',
	'fontWeight', 'fontStyle', 'fontVariant', 'fontStretch', 'letterSpacing', 'wordSpacing', 'textIndent',
	'textTransform', 'lineHeight', 'tabSize', 'whiteSpace', 'wordBreak', 'overflowWrap', 'direction', 'textAlign'] as const;

interface CaretGeometry {
	left: number;
	top: number;
	height: number;
	/** 编辑器里跟随所在行的文字色；输入框沿用样式表给的默认色。 */
	color?: string;
}

/** 折叠选区相邻字符的边缘比整行矩形准，软换行和块边界都靠它。 */
function adjacentRect(doc: Document, range: Range): CaretGeometry | undefined {
	const container = range.startContainer;
	const offset = range.startOffset;
	if (container.nodeType !== 3) return;
	const length = container.nodeValue?.length ?? 0;
	for (const after of [true, false]) {
		if (after ? offset >= length : offset <= 0) continue;
		const start = after ? offset : offset - 1;
		const probe = doc.createRange();
		probe.setStart(container, start);
		probe.setEnd(container, start + 1);
		const rect = Array.from(probe.getClientRects()).find((item) => item.height > 0);
		if (rect) return { left: after ? rect.left : rect.right, top: rect.top, height: rect.height };
	}
	return;
}

function editorCaret(win: Window, active: Element): CaretGeometry | undefined {
	if (!active.matches('.cm-content[contenteditable="true"]') || active.getAttribute('aria-readonly') === 'true') return;
	const selection = win.getSelection();
	if (selection?.rangeCount !== 1 || !selection.isCollapsed) return;
	const range = selection.getRangeAt(0);
	const node = range.startContainer;
	const element = node.nodeType === 1 ? node as Element : node.parentElement;
	const line = element?.closest('.cm-line');
	// 表格等嵌套编辑器各自持有焦点。旧选区、不可编辑的组件和 Vim 光标都交还宿主。
	if (!line || line.closest('.cm-content') !== active || element?.closest('[contenteditable]') !== active
		|| line.closest('.cm-vimMode')) return;
	const style = win.getComputedStyle(line);
	const color = style.color;
	const text = adjacentRect(win.document, range);
	if (text) return { ...text, color };
	const box = range.getBoundingClientRect();
	if (box.height > 0) return { left: box.left, top: box.top, height: box.height, color };
	// 空行自身没有文本矩形，退回整行。
	const lineBox = line.getBoundingClientRect();
	if (lineBox.height <= 0) return;
	const height = Number.parseFloat(style.lineHeight) || lineBox.height;
	return {
		left: lineBox.left + (Number.parseFloat(style.paddingLeft) || 0),
		top: lineBox.top + Math.max(0, (lineBox.height - height) / 2),
		height,
		color,
	};
}

/** 光标前的文字放进镜像，紧随其后的 span 起点就是光标；减去输入框自己的滚动量。 */
function fieldCaret(win: Window, field: HTMLTextAreaElement, mirror: HTMLElement): CaretGeometry | undefined {
	if (field.readOnly || field.disabled || field.selectionStart !== field.selectionEnd) return;
	const box = field.getBoundingClientRect();
	if (box.height <= 0) return;
	const style = win.getComputedStyle(field);
	// 镜像不可见，只用于量坐标：这里复制的是宿主实测值，不是插件的视觉取值。
	for (const property of MIRRORED) mirror.style[property] = style[property];
	mirror.textContent = field.value.slice(0, field.selectionStart);
	const marker = mirror.createSpan();
	marker.textContent = field.value.slice(field.selectionStart) || '.';
	const rect = marker.getClientRects()[0];
	const origin = mirror.getBoundingClientRect();
	if (!rect?.height) return;
	return {
		left: box.left + rect.left - origin.left - field.scrollLeft,
		top: box.top + rect.top - origin.top - field.scrollTop,
		height: rect.height,
	};
}

/** 主题可能隐藏覆盖层，或让它继承完全透明的行文字色。检查实际样式再交接光标。 */
function canPaint(win: Window, el: HTMLElement): boolean {
	if (!el.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return false;
	const { width, height, backgroundColor } = win.getComputedStyle(el);
	if (width === '0px' || height === '0px') return false;
	// 浏览器将完全透明的颜色序列化成 rgba(..., 0) 或现代颜色格式的 ... / 0)。
	return backgroundColor !== 'transparent' && !/^rgba\(.+,\s*0\)$|\/\s*0\)$/u.test(backgroundColor);
}

/** 在指定窗口装上光标覆盖层，返回拆干净的入口。 */
function installCaret(win: Window): () => void {
	const doc = win.document;
	const body = doc.body;
	const el = body.createDiv({ cls: 'scribe-caret', attr: { 'aria-hidden': 'true' } });
	let target: Element | undefined;
	let composing = false;
	let mirror: HTMLElement | undefined;
	let frame: number | undefined;
	let last: { x: number; y: number } | undefined;
	let stopped = false;

	const hide = () => {
		target?.classList.remove('scribe-caret-target');
		target = undefined;
		el.toggleClass('scribe-caret-visible', false);
	};
	const geometry = (active: Element): CaretGeometry | undefined => {
		if (!active.matches(CARET_FIELDS)) return editorCaret(win, active);
		mirror ??= body.createDiv({ cls: 'scribe-caret-mirror', attr: { 'aria-hidden': 'true' } });
		return fieldCaret(win, active as HTMLTextAreaElement, mirror);
	};

	const update = () => {
		const active = doc.activeElement;
		if (!active || composing || doc.hidden || !doc.hasFocus() || !el.isConnected) { hide(); return; }
		// 浏览器顶层的对话框、弹窗和全屏元素会盖住挂在 body 的光标。
		if (active.closest('dialog[open], [popover]') || (doc.fullscreenElement && !doc.fullscreenElement.contains(el))) {
			hide();
			return;
		}
		const found = geometry(active);
		// 重绘或滚动时，无法在本页绘制就立即恢复原生光标，保留上次落点。
		if (!found || !Number.isFinite(found.height) || found.height <= 0) { hide(); return; }
		const x = Math.round(found.left);
		const y = Math.round(found.top);
		if (!(x >= 0 && x < win.innerWidth && y < win.innerHeight && y + found.height > 0)) { hide(); return; }
		if (target && target !== active) hide();
		const jump = !last || Math.abs(x - last.x) > JUMP_DISTANCE || Math.abs(y - last.y) > JUMP_DISTANCE;
		el.style.height = `${Math.max(1, found.height)}px`;
		if (found.color) el.style.setProperty('--scribe-caret-tone', found.color);
		else el.style.removeProperty('--scribe-caret-tone');
		el.toggleClass('scribe-caret-visible', true);
		if (!canPaint(win, el)) { hide(); return; }
		el.toggleClass('scribe-caret-jump', jump);
		el.style.transform = `translate3d(${x}px, ${y}px, 0)`;
		// 落位后才收回抑制，下一次移动重新滑行。
		if (jump) { void el.offsetWidth; el.toggleClass('scribe-caret-jump', false); }
		last = { x, y };
		target = active;
		target.classList.toggle('scribe-caret-target', true);
	};

	const schedule = () => {
		if (stopped || frame !== undefined) return;
		frame = win.requestAnimationFrame(() => { frame = undefined; update(); });
	};
	const startComposition = () => { composing = true; hide(); };
	const endComposition = () => { composing = false; schedule(); };
	const blur = () => { composing = false; last = undefined; hide(); };

	doc.addEventListener('selectionchange', schedule);
	doc.addEventListener('input', schedule, true);
	// 输入框里的光标移动不走选区 API，select 与 keyup 是它的信号。
	doc.addEventListener('select', schedule, true);
	doc.addEventListener('keyup', schedule, true);
	doc.addEventListener('focusin', schedule);
	doc.addEventListener('focusout', blur);
	// 输入法上屏后重新量一次，中间不接管光标。
	doc.addEventListener('compositionstart', startComposition, true);
	doc.addEventListener('compositionend', endComposition, true);
	doc.addEventListener('visibilitychange', schedule);
	win.addEventListener('resize', schedule);
	win.addEventListener('scroll', schedule, true);
	win.addEventListener('focus', schedule);
	win.addEventListener('blur', blur);
	schedule();

	return () => {
		stopped = true;
		if (frame !== undefined) win.cancelAnimationFrame(frame);
		frame = undefined;
		doc.removeEventListener('selectionchange', schedule);
		doc.removeEventListener('input', schedule, true);
		doc.removeEventListener('select', schedule, true);
		doc.removeEventListener('keyup', schedule, true);
		doc.removeEventListener('focusin', schedule);
		doc.removeEventListener('focusout', blur);
		doc.removeEventListener('compositionstart', startComposition, true);
		doc.removeEventListener('compositionend', endComposition, true);
		doc.removeEventListener('visibilitychange', schedule);
		win.removeEventListener('resize', schedule);
		win.removeEventListener('scroll', schedule, true);
		win.removeEventListener('focus', schedule);
		win.removeEventListener('blur', blur);
		hide();
		mirror?.remove();
		el.remove();
	};
}

/** 每个文档有独立的焦点、选区和坐标系。同页编辑器共享一层光标，最后一个嵌入编辑器离开时拆除。 */
export function registerSmoothCaret(plugin: ScribeAiPlugin): void {
	const workspace = plugin.app?.workspace;
	const windows = new Set<Window>([window]);
	const embedded = new Set<HTMLElement>();
	const mounted = new Map<Document, () => void>();
	let unloaded = false;

	const sync = () => {
		const documents = new Set<Document>();
		if (!unloaded && plugin.services.settings.smoothCaret) {
			for (const win of windows) if (!win.closed) documents.add(win.document);
			for (const dom of embedded) documents.add(dom.ownerDocument);
		}
		for (const [doc, dispose] of mounted) {
			if (documents.has(doc)) continue;
			dispose();
			mounted.delete(doc);
		}
		for (const doc of documents) {
			const win = doc.defaultView;
			if (win && !win.closed && doc.body && !mounted.has(doc)) mounted.set(doc, installCaret(win));
		}
	};

	const collectWindows = () => {
		if (unloaded) return;
		workspace?.iterateAllLeaves?.((leaf) => {
			const win = leaf.view?.containerEl?.ownerDocument?.defaultView;
			if (win && !win.closed) windows.add(win);
		});
		sync();
	};

	// 白板先创建编辑器，再把它移进内嵌页面。跟随宿主编辑器迁移，无需扫描或访问其他 iframe。
	plugin.registerEditorExtension(ViewPlugin.define(({ dom }) => {
		const bind = () => {
			if (unloaded) return;
			if (dom.ownerDocument.defaultView?.frameElement) embedded.add(dom);
			else if (!embedded.delete(dom)) return;
			sync();
		};
		const off = dom.onWindowMigrated(bind);
		bind();
		return {
			destroy() {
				off();
				if (embedded.delete(dom)) sync();
			},
		};
	}));

	if (workspace?.on) {
		plugin.registerEvent(workspace.on('window-open', (_, win) => {
			if (unloaded || win.closed) return;
			windows.add(win);
			sync();
		}));
		plugin.registerEvent(workspace.on('window-close', (_, win) => {
			windows.delete(win);
			sync();
		}));
	}
	workspace?.onLayoutReady?.(collectWindows);
	plugin.register(plugin.subscribeSettings(collectWindows));
	plugin.register(() => {
		unloaded = true;
		embedded.clear();
		windows.clear();
		sync();
	});
	collectWindows();
}

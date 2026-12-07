import type ScribeAiPlugin from '../main';

/** 两次定位超过这个距离视为重新落点：直接到位，不滑行。 */
const JUMP_DISTANCE = 600;

/** 聊天与批注输入框是原生 textarea，选区 API 取不到框内光标，只能靠镜像量。与样式表里的抑制规则同一批表面。 */
const CARET_FIELDS = '.scribe-composer-skill-field > .scribe-ui-textarea, .scribe-annotation-composer .scribe-annotation-input';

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
function adjacentRect(range: Range): CaretGeometry | undefined {
	const container = range.startContainer;
	const offset = range.startOffset;
	if (container.nodeType !== 3) return;
	const length = container.nodeValue?.length ?? 0;
	for (const after of [true, false]) {
		if (after ? offset >= length : offset <= 0) continue;
		const start = after ? offset : offset - 1;
		const probe = document.createRange();
		probe.setStart(container, start);
		probe.setEnd(container, start + 1);
		const rect = Array.from(probe.getClientRects()).find((item) => item.height > 0);
		if (rect) return { left: after ? rect.left : rect.right, top: rect.top, height: rect.height };
	}
	return;
}

function editorCaret(): CaretGeometry | undefined {
	const selection = window.getSelection();
	if (!selection?.rangeCount || !selection.isCollapsed) return;
	const range = selection.getRangeAt(0);
	const node = range.startContainer;
	const element = node.nodeType === 1 ? node as Element : node.parentElement;
	const line = element?.closest('.cm-line');
	// vim 模式由宿主自己画光标，再画一个会重叠。
	if (!line || !element?.closest('.cm-content') || line.closest('.cm-vimMode')) return;
	const style = window.getComputedStyle(line);
	const color = style.color;
	const text = adjacentRect(range);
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
function fieldCaret(field: HTMLTextAreaElement, mirror: HTMLElement): CaretGeometry | undefined {
	if (field.readOnly || field.disabled || field.selectionStart !== field.selectionEnd) return;
	const box = field.getBoundingClientRect();
	if (box.height <= 0) return;
	const style = window.getComputedStyle(field);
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

/** 装上光标覆盖层，返回拆干净的入口。监听只挂主窗口：弹出窗口保留系统光标。 */
function installCaret(): () => void {
	const body = document.body;
	const el = body.createDiv({ cls: 'scribe-caret', attr: { 'aria-hidden': 'true' } });
	body.toggleClass('scribe-caret-on', true);
	let mirror: HTMLElement | undefined;
	let frame: number | undefined;
	let last: { x: number; y: number } | undefined;
	let stopped = false;

	const hide = () => el.toggleClass('scribe-caret-visible', false);
	const geometry = (): CaretGeometry | undefined => {
		const active = document.activeElement;
		if (!active?.matches(CARET_FIELDS)) return editorCaret();
		mirror ??= body.createDiv({ cls: 'scribe-caret-mirror', attr: { 'aria-hidden': 'true' } });
		return fieldCaret(active as HTMLTextAreaElement, mirror);
	};

	const update = () => {
		if (!document.hasFocus()) { hide(); return; }
		const found = geometry();
		// 重绘的瞬间可能量不到：只藏一帧，保留落点，下次出现仍能滑行。
		if (!found) { hide(); return; }
		const x = Math.round(found.left);
		const y = Math.round(found.top);
		const jump = !last || Math.abs(x - last.x) > JUMP_DISTANCE || Math.abs(y - last.y) > JUMP_DISTANCE;
		el.style.height = `${Math.max(1, found.height)}px`;
		if (found.color) el.style.setProperty('--scribe-caret-tone', found.color);
		else el.style.removeProperty('--scribe-caret-tone');
		el.toggleClass('scribe-caret-jump', jump);
		el.style.transform = `translate3d(${x}px, ${y}px, 0)`;
		// 落位后才收回抑制，下一次移动重新滑行。
		if (jump) { void el.offsetWidth; el.toggleClass('scribe-caret-jump', false); }
		last = { x, y };
		el.toggleClass('scribe-caret-visible', true);
	};

	const schedule = () => {
		if (stopped || frame !== undefined) return;
		frame = window.requestAnimationFrame(() => { frame = undefined; update(); });
	};

	document.addEventListener('selectionchange', schedule);
	document.addEventListener('input', schedule, true);
	// 输入框里的光标移动不走选区 API，select 与 keyup 是它的信号。
	document.addEventListener('select', schedule, true);
	document.addEventListener('keyup', schedule, true);
	document.addEventListener('focusin', schedule);
	document.addEventListener('focusout', hide);
	// 输入法上屏后重新量一次，中间不接管光标。
	document.addEventListener('compositionend', schedule, true);
	document.addEventListener('visibilitychange', schedule);
	window.addEventListener('resize', schedule);
	window.addEventListener('scroll', schedule, true);
	window.addEventListener('blur', hide);
	schedule();

	return () => {
		stopped = true;
		if (frame !== undefined) window.cancelAnimationFrame(frame);
		frame = undefined;
		document.removeEventListener('selectionchange', schedule);
		document.removeEventListener('input', schedule, true);
		document.removeEventListener('select', schedule, true);
		document.removeEventListener('keyup', schedule, true);
		document.removeEventListener('focusin', schedule);
		document.removeEventListener('focusout', hide);
		document.removeEventListener('compositionend', schedule, true);
		document.removeEventListener('visibilitychange', schedule);
		window.removeEventListener('resize', schedule);
		window.removeEventListener('scroll', schedule, true);
		window.removeEventListener('blur', hide);
		body.toggleClass('scribe-caret-on', false);
		mirror?.remove();
		el.remove();
	};
}

/** 平滑光标：移动时滑行，停下后呼吸。开关随设置即时生效，卸载时拆掉监听与元素。 */
export function registerSmoothCaret(plugin: ScribeAiPlugin): void {
	let dispose: (() => void) | undefined;
	const sync = () => {
		if (plugin.services.settings.smoothCaret) dispose ??= installCaret();
		else { dispose?.(); dispose = undefined; }
	};
	plugin.register(plugin.subscribeSettings(sync));
	plugin.register(() => { dispose?.(); dispose = undefined; });
	sync();
}
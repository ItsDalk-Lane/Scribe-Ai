import { Scope } from 'obsidian';
import type { Keymap } from 'obsidian';

export interface SortableOptions {
	/** 列表的直接子项。 */
	item: string;
	/** 行内唯一能发起拖动的手柄；手柄禁用时不响应。 */
	handle: string;
	/** 横向列表按左右判断落点，默认按上下。 */
	axis?: 'x' | 'y';
	/** 被拖的行怎样占位：ghost 盖住内容、保留行自身的边线（默认）；hidden 整行不可见。 */
	hole?: 'ghost' | 'hidden';
	/** 必须留在末尾的元素，例如添加按钮。 */
	end?: string;
	/** 紧跟在行后的附属块（展开的子列表），随行一起移动。 */
	tail?: string;
	/** 接受「拖入」的行：指针停在行中段时预览为拖入该行，松手回调 onInside，例如拖进操作组。 */
	inside?: string;
	/** 不参与本列表换位的后代区域（如展开的子列表）；指针在其中或列表外时松手回调 onOutside。 */
	exclude?: string;
	onInside?: (moved: HTMLElement, target: HTMLElement) => void;
	onOutside?: (moved: HTMLElement, point: { x: number; y: number }) => void;
	/** 宿主键盘栈：拖动期间压入一个只接管 Esc 的作用域。省略时改在窗口捕获阶段接管。 */
	keymap?: Keymap;
	/** 松手且位置变化时调用一次。target 是落点位置上原来的那一行。 */
	onReorder: (moved: HTMLElement, target: HTMLElement) => void;
}

/** 鼠标移动超过这个距离才算拖动，轻点手柄仍交给点击处理。 */
const DRAG_THRESHOLD = 4;
/** 松手后等调用方按新顺序重绘；超时按现状落位，保存失败时行随之回到原位。 */
const RELEASE_TIMEOUT = 400;
const AUTOSCROLL_EDGE = 36;
const AUTOSCROLL_SPEED = 14;

interface Box {
	left: number;
	top: number;
	width: number;
	height: number;
}

interface Drag {
	id: number;
	source: HTMLElement;
	wrapper: HTMLElement;
	clone: HTMLElement;
	/** 拖动开始时列表的全部直接子项，松手后按它恢复原顺序。 */
	all: Element[];
	/** 拖动开始时参与排序的行。 */
	rows: HTMLElement[];
	from: number;
	/** 拖动开始时焦点在被拖的行里：拖动期间行不可见，焦点会掉走，落位后还给新位置上的手柄。 */
	focused: boolean;
	tail: Element | null;
	inside: HTMLElement | null;
	outside: boolean;
	offsetX: number;
	offsetY: number;
	x: number;
	y: number;
	scroller: HTMLElement | null;
	scroll: string;
	frame: number;
}

/** 浮起的副本挂在被拖的行里面：同一套祖先选择器照常命中，副本与原行长得一样。 */
function lift(row: HTMLElement) {
	const bounds = row.getBoundingClientRect();
	const clone = row.cloneNode(true) as HTMLElement;
	clone.removeAttribute('id');
	clone.querySelectorAll('[id]').forEach((node) => node.removeAttribute('id'));
	// 原行此时带着占位标记，副本必须摘掉，否则内容会跟着被藏成一张空卡。
	clone.classList.remove('scribe-sort-source');
	clone.setAttribute('aria-hidden', 'true');
	clone.setAttribute('inert', '');
	// 定位容器带上原行的尺寸，副本里的“最大宽度 100%”才有参照。
	const wrapper = row.createDiv({ cls: 'scribe-sort-overlay' });
	wrapper.style.width = bounds.width + 'px';
	wrapper.style.height = bounds.height + 'px';
	clone.style.width = bounds.width + 'px';
	clone.style.height = bounds.height + 'px';
	wrapper.appendChild(clone);
	return { wrapper, clone };
}

/** 横向：单行只看 x；换行后先按 y 找到所在行，再看落在行内哪一项之后。 */
function horizontalIndex(boxes: Box[], x: number, y: number) {
	if (boxes.every((bounds) => Math.abs(bounds.top - boxes[0]!.top) < 2)) {
		let at = -1;
		boxes.forEach((bounds, index) => {
			if (x > bounds.left + bounds.width / 2) at = index;
		});
		return at;
	}
	let at = -1, start = 0;
	for (let index = 0; index <= boxes.length; index++) {
		if (index < boxes.length && Math.abs(boxes[index]!.top - boxes[start]!.top) < 2) continue;
		const first = boxes[start]!;
		if (y < first.top) break;
		at = index - 1;
		for (let line = start; line < index; line++) {
			if (x < boxes[line]!.left + boxes[line]!.width / 2) {
				at = line - 1;
				break;
			}
		}
		if (y < first.top + first.height) break;
		start = index;
	}
	return at;
}

/** 副本的落位动画实际持续多久；系统要求减少动态效果时为 0。 */
function landingTime(win: Window, clone: HTMLElement) {
	return win.getComputedStyle(clone).transitionDuration.split(',').reduce((longest, part) => {
		const text = part.trim();
		const seconds = text.endsWith('ms') ? Number.parseFloat(text) / 1000 : Number.parseFloat(text);
		return Math.max(longest, (Number.isFinite(seconds) ? seconds : 0) * 1000);
	}, 0);
}

/**
 * 拖动排序：被拖的行浮起并贴着鼠标走，其余行实时让位，松手才通知调用方换位。
 * 不改动调用方的数据与重绘方式，列表可以随时整体重建；返回的函数用于卸载。
 */
export function makeSortable(list: HTMLElement, options: SortableOptions): () => void {
	const view = list.ownerDocument.defaultView;
	if (!view) return () => {};
	const win: Window = view;
	// 页面结构监听器随所属窗口取，弹出窗口里也指向同一个文档环境。
	const Observer = view.MutationObserver;
	const horizontal = options.axis === 'x';
	list.classList.add('scribe-sortable');
	list.setAttribute('data-sort-hole', options.hole ?? 'ghost');

	let pending: { id: number; source: HTMLElement; x: number; y: number } | undefined;
	let drag: Drag | undefined;
	let landing: (() => void) | undefined;
	/** 松手后等调用方按新顺序重排时的收场函数；下一次拖动或卸载前先把它了结。 */
	let release: (() => void) | undefined;
	/** 拖动期间压入宿主键盘栈的 Esc 作用域；没有宿主键盘栈时改在窗口捕获阶段接管。 */
	let escape: { scope: Scope; key: ReturnType<Scope['register']> } | undefined;

	const box = (element: Element): Box => element.getBoundingClientRect();
	const items = () => (Array.from(list.children) as HTMLElement[]).filter((row) => row.matches(options.item));
	const tailOf = (row: HTMLElement) => {
		const next = row.nextElementSibling;
		return options.tail && next?.matches(options.tail) ? next : null;
	};
	// shortcut: 只自动滚动纵向，出现横向滚动的排序列表时再补。
	function findScroller() {
		for (let element: HTMLElement | null = list; element && element !== element.ownerDocument.body; element = element.parentElement) {
			if (/(?:auto|scroll)/u.test(win.getComputedStyle(element).overflowY) && element.scrollHeight > element.clientHeight + 1) return element;
		}
		return null;
	}

	function follow(active: Drag) {
		const origin = box(active.wrapper);
		active.clone.style.transform = `translate(${active.x - active.offsetX - origin.left}px, ${active.y - active.offsetY - origin.top}px)`;
	}

	/** 把一行钉在给定的偏移上；偏移经样式变量交给样式表里的让位规则。 */
	function hold(element: HTMLElement, dx: number, dy: number) {
		element.classList.add('scribe-sort-shift', 'scribe-sort-pinned');
		element.setCssProps({ '--scribe-sort-x': dx + 'px', '--scribe-sort-y': dy + 'px' });
	}
	/** 解除钉住：偏移归零，让位规则把这一行平滑送回它在列表里的位置。 */
	function unhold(element: HTMLElement) {
		element.classList.remove('scribe-sort-pinned');
		element.style.removeProperty('--scribe-sort-x');
		element.style.removeProperty('--scribe-sort-y');
	}

	/** 指针落在哪：本列表换位、拖入某行中段，还是交给调用方跨层落位。 */
	function regionAt(x: number, y: number) {
		const within = (bounds: Box) => x >= bounds.left && x <= bounds.left + bounds.width
			&& y >= bounds.top && y <= bounds.top + bounds.height;
		if (options.exclude) for (const region of Array.from(list.querySelectorAll<HTMLElement>(options.exclude))) {
			if (within(box(region))) return { outside: true, inside: null as HTMLElement | null };
		}
		// 未接跨层回调的列表沿用旧行为：指针出框不算跨层，避免平坦列表的框不含子行时误判。
		if (!within(box(list))) return { outside: Boolean(options.onOutside), inside: null as HTMLElement | null };
		let inside: HTMLElement | null = null;
		if (options.inside) for (const row of items()) {
			if (!row.matches(options.inside)) continue;
			const bounds = box(row);
			if (y >= bounds.top + bounds.height / 4 && y < bounds.top + bounds.height * 3 / 4) { inside = row; break; }
		}
		return { outside: false, inside };
	}

	function update() {
		const active = drag;
		if (!active) return;
		const region = regionAt(active.x, active.y);
		active.outside = region.outside;
		if (active.inside !== region.inside) {
			active.inside?.removeAttribute('data-drop-inside');
			active.inside = region.inside;
			region.inside?.setAttribute('data-drop-inside', '');
		}
		if (region.outside || region.inside) {
			// 跨层预览：被拖的行回到原位，落点交给调用方按指针判定。
			if (items().indexOf(active.source) !== active.from) {
				const home = active.rows[active.from + 1] ?? (options.end ? list.querySelector(options.end) : null);
				flip(() => {
					if (active.tail) list.insertBefore(active.tail, home);
					list.insertBefore(active.source, active.tail ?? home);
				});
			}
			return;
		}
		const others = items().filter((row) => row !== active.source);
		if (!others.length) return;
		const boxes = others.map(box);
		let at = -1;
		if (horizontal) at = horizontalIndex(boxes, active.x, active.y);
		else boxes.forEach((bounds, index) => {
			if (active.y > bounds.top + bounds.height / 2) at = index;
		});
		if (items().indexOf(active.source) === at + 1) return;
		const next = others[at + 1] ?? (options.end ? list.querySelector(options.end) : null);
		const { source, tail } = active;
		flip(() => {
			if (tail) list.insertBefore(tail, next);
			list.insertBefore(source, tail ?? next);
		});
	}

	/** 先记位置、再改顺序、再用变换倒回去、最后放回：其余条目平滑让位。 */
	function flip(mutate: () => void) {
		const active = drag;
		if (!active) return;
		const units = Array.from(list.children) as HTMLElement[];
		const before = units.map(box);
		mutate();
		const moved: { element: HTMLElement; dx: number; dy: number }[] = [];
		units.forEach((element, index) => {
			if (element === active.source) return;
			const now = box(element);
			const dx = before[index]!.left - now.left, dy = before[index]!.top - now.top;
			if (dx || dy) moved.push({ element, dx, dy });
		});
		if (!moved.length) return;
		for (const { element, dx, dy } of moved) hold(element, dx, dy);
		void list.offsetWidth;
		for (const { element } of moved) unhold(element);
	}

	function autoScroll(active: Drag) {
		// 没有滚动容器时以文档根元素的框为准，也就是视口。
		const bounds = box(active.scroller ?? win.document.documentElement);
		const edge = bounds.top + AUTOSCROLL_EDGE, bottom = bounds.top + bounds.height - AUTOSCROLL_EDGE;
		let delta = 0;
		if (active.y < edge) delta = -Math.min(AUTOSCROLL_SPEED, (edge - active.y) / 2);
		else if (active.y > bottom) delta = Math.min(AUTOSCROLL_SPEED, (active.y - bottom) / 2);
		if (!delta) return;
		if (active.scroller) active.scroller.scrollTop += delta;
		else win.scrollBy(0, delta);
	}

	function tick() {
		const active = drag;
		if (!active) return;
		// 拖动途中列表被整体移除（弹窗关闭等）：安静收场。
		if (!list.isConnected) {
			finish(true);
			return;
		}
		autoScroll(active);
		const key = `${active.scroller?.scrollTop ?? 0}:${active.scroller?.scrollLeft ?? 0}|${win.scrollY}|${win.scrollX}`;
		if (key !== active.scroll) {
			active.scroll = key;
			follow(active);
			update();
		}
		active.frame = win.requestAnimationFrame(tick);
	}

	function cancel(event: KeyboardEvent) {
		event.preventDefault();
		event.stopPropagation();
		finish(true);
		return false;
	}
	function watchEscape() {
		if (options.keymap) {
			const scope = new Scope();
			escape = { scope, key: scope.register(null, 'Escape', cancel) };
			options.keymap.pushScope(scope);
		} else win.addEventListener('keydown', cancel, true);
	}
	function dropEscape() {
		if (!escape) return win.removeEventListener('keydown', cancel, true);
		options.keymap?.popScope(escape.scope);
		escape.scope.unregister(escape.key);
		escape = undefined;
	}

	function unlisten() {
		win.removeEventListener('pointermove', move);
		win.removeEventListener('pointerup', up);
		win.removeEventListener('pointercancel', up);
	}

	/** 拖动结束后鼠标带出的那一下点击不当作“点手柄”；下一次按下先于点击时撤掉这份拦截。 */
	function swallow(event: MouseEvent) {
		// 键盘或脚本触发的点击不带点击次数，也不是拖动带出来的那一下。
		if (event.detail === 0) return;
		forgetClick();
		event.preventDefault();
		event.stopPropagation();
	}
	function forgetClick() {
		win.removeEventListener('click', swallow, true);
		win.removeEventListener('pointerdown', forgetClick, true);
	}

	function begin(event: PointerEvent) {
		const source = pending?.source;
		pending = undefined;
		const rows = items();
		// 单行列表本来无处换位，但跨层拖拽要把唯一成员拖出去。
		if (!source || (rows.length < 2 && !options.onOutside && !options.onInside)) {
			unlisten();
			return;
		}
		release?.();
		const bounds = box(source);
		const focused = source.contains(win.document.activeElement);
		const lifted = lift(source);
		source.classList.add('scribe-sort-source');
		list.setAttribute('data-sorting', '');
		watchEscape();
		win.addEventListener('click', swallow, true);
		win.addEventListener('pointerdown', forgetClick, true);
		drag = {
			id: event.pointerId, source, wrapper: lifted.wrapper, clone: lifted.clone,
			all: Array.from(list.children), rows, from: rows.indexOf(source), focused, tail: tailOf(source),
			inside: null, outside: false,
			offsetX: event.clientX - bounds.left, offsetY: event.clientY - bounds.top,
			x: event.clientX, y: event.clientY, scroller: findScroller(), scroll: '', frame: 0,
		};
		follow(drag);
		update();
		drag.frame = win.requestAnimationFrame(tick);
	}

	function finish(cancelled: boolean) {
		const active = drag;
		if (!active) return;
		drag = undefined;
		pending = undefined;
		win.cancelAnimationFrame(active.frame);
		unlisten();
		dropEscape();
		active.inside?.removeAttribute('data-drop-inside');
		const external = !cancelled && Boolean((active.inside && options.onInside) || (active.outside && options.onOutside));
		const position = items().indexOf(active.source);
		// 拖动途中列表被重建：副本已随旧行离开，无可恢复。
		if (position < 0) {
			settle(active, [], -1);
			return;
		}
		const intended = items();
		const units = Array.from(list.children) as HTMLElement[];
		const before = units.map(box);
		// 拖动途中有行被增删或替换时不冻结画面，直接回到原状再等重排。
		const intact = units.length === active.all.length && units.every((element) => active.all.includes(element));
		// 恢复原顺序；恢复期间用变换把画面钉在松手时的样子，等调用方按新顺序重绘。
		for (const element of active.all) if (element.parentElement === list) list.appendChild(element);
		const frozen: HTMLElement[] = [];
		if (intact) units.forEach((element, index) => {
			if (element === active.source) return;
			const now = box(element);
			const dx = before[index]!.left - now.left, dy = before[index]!.top - now.top;
			if (!dx && !dy) return;
			frozen.push(element);
			hold(element, dx, dy);
		});
		if (cancelled || (!external && position === active.from)) {
			settle(active, frozen, position);
			return;
		}
		// 等待保存期间被拖的行不在原位：原位的空格藏起来，落点的空隙由其余行钉住留出。
		active.source.classList.add('scribe-sort-waiting');
		let landed = false;
		const land = () => {
			if (landed) return;
			landed = true;
			watcher.disconnect();
			win.clearTimeout(timer);
			release = undefined;
			settle(active, frozen, position);
		};
		const watcher = new Observer(() => {
			// 与换位无关的重绘不动画面，只等顺序真正更新。
			const current = items();
			if (active.source.isConnected && (current.length !== intended.length || current.some((row, index) => row !== intended[index]))) return;
			land();
		});
		const timer = win.setTimeout(land, RELEASE_TIMEOUT);
		watcher.observe(list, { childList: true });
		release = land;
		// 落点那一行取拖动开始时的顺序：此刻列表已经让位，被拖的行正占着那个位置。
		if (active.inside && options.onInside) options.onInside(active.source, active.inside);
		else if (external) options.onOutside?.(active.source, { x: active.x, y: active.y });
		else options.onReorder(active.source, active.rows[position]!);
	}

	/** 其余行解冻归位，浮起的副本滑进落点；没有落位动画时立即收场。 */
	function settle(active: Drag, frozen: HTMLElement[], position: number) {
		for (const element of frozen) unhold(element);
		active.source.classList.remove('scribe-sort-waiting');
		const home = active.source.parentElement === list ? active.source : items()[position] ?? null;
		if (home && home !== active.source) {
			// 列表被整个重建：在新行上重新浮起一次，再落位。
			home.classList.add('scribe-sort-source');
			const again = lift(home);
			active.wrapper = again.wrapper;
			active.clone = again.clone;
			follow(active);
		}
		// 调用方已经把焦点安排好时不插手。
		if (active.focused && home && !list.contains(win.document.activeElement)) {
			Array.from(home.querySelectorAll<HTMLElement>(options.handle))
				.find((node) => !node.closest('.scribe-sort-overlay'))?.focus({ preventScroll: true });
		}
		let timer = 0;
		const done = () => {
			win.clearTimeout(timer);
			active.clone.removeEventListener('transitionend', onEnd);
			active.wrapper.remove();
			home?.classList.remove('scribe-sort-source');
			list.removeAttribute('data-sorting');
			if (landing === done) landing = undefined;
		};
		// 副本里按钮的过渡也会冒泡上来，只认副本自己的。
		const onEnd = (event: TransitionEvent) => {
			if (event.target === active.clone) done();
		};
		if (!home) {
			done();
			return;
		}
		const bounds = box(home), origin = box(active.wrapper);
		active.clone.addEventListener('transitionend', onEnd);
		active.wrapper.classList.add('scribe-sort-landing');
		active.clone.style.transform = `translate(${bounds.left - origin.left}px, ${bounds.top - origin.top}px)`;
		const duration = landingTime(win, active.clone);
		if (!duration) {
			done();
			return;
		}
		landing = done;
		timer = win.setTimeout(done, duration + 60);
	}

	function move(event: PointerEvent) {
		if (pending && event.pointerId === pending.id
			&& Math.hypot(event.clientX - pending.x, event.clientY - pending.y) >= DRAG_THRESHOLD) begin(event);
		const active = drag;
		if (!active || event.pointerId !== active.id) return;
		active.x = event.clientX;
		active.y = event.clientY;
		follow(active);
		update();
	}

	function up(event: PointerEvent) {
		if (pending && event.pointerId === pending.id) {
			pending = undefined;
			unlisten();
		}
		if (drag && event.pointerId === drag.id) finish(event.type === 'pointercancel');
	}

	function press(event: PointerEvent) {
		if (drag || pending || event.button !== 0) return;
		const target = event.target as Element | null;
		const handle = target?.closest?.(options.handle) as HTMLElement | null;
		if (!handle || !list.contains(handle) || handle.hasAttribute('disabled') || handle.getAttribute('aria-disabled') === 'true') return;
		const source = handle.closest<HTMLElement>(options.item);
		// 只认本列表的直接子项，嵌套的子列表由它自己的实例负责。
		if (!source || source.parentElement !== list) return;
		pending = { id: event.pointerId, source, x: event.clientX, y: event.clientY };
		win.addEventListener('pointermove', move);
		win.addEventListener('pointerup', up);
		win.addEventListener('pointercancel', up);
	}

	list.addEventListener('pointerdown', press);
	return () => {
		finish(true);
		pending = undefined;
		unlisten();
		forgetClick();
		release?.();
		landing?.();
		dropEscape();
		for (const node of Array.from(list.querySelectorAll('[data-drop-inside]'))) node.removeAttribute('data-drop-inside');
		list.removeEventListener('pointerdown', press);
		list.classList.remove('scribe-sortable');
		list.removeAttribute('data-sort-hole');
	};
}

type Bounds = Pick<DOMRectReadOnly, 'top' | 'right' | 'bottom' | 'left'>;

/** 指针是否落在两个浮层之间那道斜向的间隙里。 */
export function isInPopoverGap(trigger: Bounds, panel: Bounds, x: number, y: number): boolean {
	const [upper, lower] = trigger.bottom <= panel.top ? [trigger, panel] : [panel, trigger];
	const gap = lower.top - upper.bottom;
	if (gap <= 0 || y < upper.bottom || y > lower.top) return false;
	const progress = (y - upper.bottom) / gap;
	return x >= upper.left + (lower.left - upper.left) * progress
		&& x <= upper.right + (lower.right - upper.right) * progress;
}

/** 鼠标从触发元素穿过间隙移到弹层上不算离开；离开两者、指针离开窗口或窗口失焦时才收起。 */
export function watchHoverLeave(
	trigger: HTMLElement,
	panel: HTMLElement,
	leave: () => void,
	options?: { triggerHovered?: boolean },
): () => void {
	const doc = trigger.ownerDocument;
	const win = doc.defaultView;
	if (!win || panel.ownerDocument !== doc) return () => {};
	const surfaces = [trigger, panel];
	const inside = new Set<HTMLElement>();
	for (const surface of surfaces) {
		if (surface.matches(':hover')) inside.add(surface);
	}
	if (options?.triggerHovered) inside.add(trigger);
	const dismissHere = () => { if (trigger.ownerDocument === doc) leave(); };
	let timer: number | undefined;
	const cancel = () => {
		if (timer !== undefined) win.clearTimeout(timer);
		timer = undefined;
	};
	const dismissIfOutside = () => {
		if (inside.size > 0 || surfaces.some(surface => surface.matches(':hover'))) return;
		dismissHere();
	};
	const schedule = () => {
		if (timer !== undefined) return;
		// 留出穿过两者间隙的时间，也让停在间隙里的卡片自行关闭。
		timer = win.setTimeout(() => {
			timer = undefined;
			dismissIfOutside();
		}, 120);
	};
	const handlers = surfaces.map((surface) => {
		const enter = (event: PointerEvent) => {
			if (event.pointerType !== 'mouse') return;
			inside.add(surface);
			cancel();
		};
		const exit = (event: PointerEvent) => {
			if (event.pointerType !== 'mouse') return;
			inside.delete(surface);
			if (!inside.size) schedule();
		};
		surface.addEventListener('pointerenter', enter);
		surface.addEventListener('pointerleave', exit);
		return { surface, enter, exit };
	});
	const track = (event: PointerEvent) => {
		if (event.pointerType !== 'mouse') return;
		const path = event.composedPath();
		const target = event.target as Node | null;
		const onTrigger = path.includes(trigger) || Boolean(target && trigger.contains(target));
		const onPanel = path.includes(panel) || Boolean(target && panel.contains(target));
		if (onTrigger || onPanel) {
			if (onTrigger) inside.add(trigger);
			if (onPanel) inside.add(panel);
			cancel();
			return;
		}
		inside.clear();
		if (!isInPopoverGap(trigger.getBoundingClientRect(), panel.getBoundingClientRect(), event.clientX, event.clientY)) schedule();
	};
	if (!inside.size) schedule();
	doc.addEventListener('pointermove', track, true);
	doc.documentElement.addEventListener('pointerleave', dismissHere);
	win.addEventListener('blur', dismissHere);
	return () => {
		cancel();
		for (const { surface, enter, exit } of handlers) {
			surface.removeEventListener('pointerenter', enter);
			surface.removeEventListener('pointerleave', exit);
		}
		doc.removeEventListener('pointermove', track, true);
		doc.documentElement.removeEventListener('pointerleave', dismissHere);
		win.removeEventListener('blur', dismissHere);
	};
}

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
export function watchHoverLeave(trigger: HTMLElement, panel: HTMLElement, leave: () => void): () => void {
	const doc = trigger.ownerDocument;
	const win = doc.defaultView;
	if (!win || panel.ownerDocument !== doc) return () => {};
	const dismissHere = () => { if (trigger.ownerDocument === doc) leave(); };
	let timer: number | undefined;
	const cancel = () => win.clearTimeout(timer);
	const schedule = () => {
		cancel();
		// 留出穿过两者间隙的时间，也让停在间隙里的卡片自行关闭。
		timer = win.setTimeout(dismissHere, 120);
	};
	const enter = (event: PointerEvent) => { if (event.pointerType === 'mouse') cancel(); };
	const exit = (event: PointerEvent) => { if (event.pointerType === 'mouse') schedule(); };
	const surfaces = [trigger, panel];
	for (const surface of surfaces) {
		surface.addEventListener('pointerenter', enter);
		surface.addEventListener('pointerleave', exit);
	}
	if (!surfaces.some(surface => surface.matches(':hover'))) schedule();
	doc.documentElement.addEventListener('pointerleave', dismissHere);
	win.addEventListener('blur', dismissHere);
	return () => {
		cancel();
		for (const surface of surfaces) {
			surface.removeEventListener('pointerenter', enter);
			surface.removeEventListener('pointerleave', exit);
		}
		doc.documentElement.removeEventListener('pointerleave', dismissHere);
		win.removeEventListener('blur', dismissHere);
	};
}

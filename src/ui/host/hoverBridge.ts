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
	const track = (event: PointerEvent) => {
		if (event.pointerType !== 'mouse') return;
		const path = event.composedPath();
		if (path.includes(trigger) || path.includes(panel)) return;
		if (!isInPopoverGap(trigger.getBoundingClientRect(), panel.getBoundingClientRect(), event.clientX, event.clientY)) dismissHere();
	};
	doc.addEventListener('pointermove', track, true);
	doc.documentElement.addEventListener('pointerleave', dismissHere);
	win.addEventListener('blur', dismissHere);
	return () => {
		doc.removeEventListener('pointermove', track, true);
		doc.documentElement.removeEventListener('pointerleave', dismissHere);
		win.removeEventListener('blur', dismissHere);
	};
}

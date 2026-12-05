import { useCallback, useLayoutEffect, useRef } from 'react';
import type { PointerEvent as ReactPointerEvent, RefObject } from 'react';
import { isInPopoverGap } from '../../ui/host/hoverBridge';

export { isInPopoverGap } from '../../ui/host/hoverBridge';

export function usePopoverHover(trigger: RefObject<HTMLElement | null>, panel: HTMLElement | RefObject<HTMLElement | null> | null,
	enabled: boolean, previewing: boolean, show: () => void, dismiss: () => void) {
	const clearTimer = useRef<(() => void) | null>(null);
	const cancel = useCallback(() => {
		clearTimer.current?.();
		clearTimer.current = null;
	}, []);
	useLayoutEffect(() => cancel, [enabled, cancel]);

	useLayoutEffect(() => {
		if (!previewing) return;
		const button = trigger.current;
		const popup = panel && 'current' in panel ? panel.current : panel;
		const doc = button?.ownerDocument;
		const win = doc?.defaultView;
		if (!button || !popup || !doc || !win || popup.ownerDocument !== doc) return;

		const dismissHere = () => { if (button.ownerDocument === doc) dismiss(); };
		const track = (event: PointerEvent) => {
			if (event.pointerType !== 'mouse') return;
			const path = event.composedPath();
			if (path.includes(button) || path.includes(popup)) return;
			// 让鼠标在悬浮面板和按钮之间停留或斜着经过，避免慢速移动时收起。
			if (!isInPopoverGap(button.getBoundingClientRect(), popup.getBoundingClientRect(), event.clientX, event.clientY)) dismissHere();
		};

		doc.addEventListener('pointermove', track, true);
		doc.documentElement.addEventListener('pointerleave', dismissHere);
		win.addEventListener('blur', dismissHere);
		return () => {
			doc.removeEventListener('pointermove', track, true);
			doc.documentElement.removeEventListener('pointerleave', dismissHere);
			win.removeEventListener('blur', dismissHere);
		};
	}, [previewing, trigger, panel, dismiss]);

	function enter(event: ReactPointerEvent<HTMLElement>) {
		if (!enabled || previewing || event.pointerType !== 'mouse') return;
		const win = event.currentTarget.ownerDocument.defaultView;
		if (!win) return;
		cancel();
		const timer = win.setTimeout(() => {
			clearTimer.current = null;
			show();
		}, 150);
		clearTimer.current = () => win.clearTimeout(timer);
	}

	return { enter, cancel };
}

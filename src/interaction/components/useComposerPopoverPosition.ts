import { useLayoutEffect, useState } from 'react';
import { useHostDocument } from '../../ui/host/PortalProvider';

export function useComposerPopoverPosition(field: HTMLElement | null, visible: boolean) {
	const hostDocument = useHostDocument();
	const [placement, setPlacement] = useState<{ side: 'top' | 'bottom'; height?: number }>({ side: 'top' });
	useLayoutEffect(() => {
		if (!visible || !field || field.ownerDocument !== hostDocument) return;
		const win = field?.ownerDocument.defaultView;
		if (!win) return;
		const pane = field.closest('.scribe-app') ?? field.ownerDocument.documentElement;
		const measure = () => {
			const rect = field.getBoundingClientRect();
			const bounds = pane.getBoundingClientRect();
			const above = rect.top - Math.max(0, bounds.top) - 12;
			const below = Math.min(win.innerHeight, bounds.bottom) - rect.bottom - 12;
			const side = above >= 200 || above >= below ? 'top' : 'bottom';
			const height = Math.max(120, Math.floor(side === 'top' ? above : below));
			setPlacement(previous => previous.side === side && previous.height === height ? previous : { side, height });
		};
		measure();
		const observer = new win.ResizeObserver(measure);
		observer.observe(pane);
		observer.observe(field);
		win.addEventListener('resize', measure);
		return () => {
			observer.disconnect();
			win.removeEventListener('resize', measure);
		};
	}, [field, hostDocument, visible]);
	return placement;
}

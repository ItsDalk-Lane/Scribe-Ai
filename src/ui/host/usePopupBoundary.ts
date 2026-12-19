import { createContext, useContext, useLayoutEffect, useState, type RefObject } from 'react';
import { useOverlayHost } from './PortalProvider';

type ViewportRect = Pick<DOMRect, 'x' | 'y' | 'width' | 'height'>;

export interface PopupCollisionArea {
	root: HTMLElement;
	bottom?: HTMLElement | null;
	horizontalOnly?: boolean;
}

export const PopupBoundary = createContext<ViewportRect | undefined>(undefined);

/** Give the library the view's visible rectangle, including each ancestor's per-axis clipping. */
export function usePopupBoundary(open: boolean, source: HTMLElement | RefObject<HTMLElement | null> | null,
	onAnchorHidden?: () => void, collisionArea?: PopupCollisionArea) {
	const host = useOverlayHost();
	const inherited = useContext(PopupBoundary);
	const root = host?.root;
	const portal = host?.container;
	const [boundary, setBoundary] = useState<ViewportRect>();
	useLayoutEffect(() => {
		const anchor = source && 'current' in source ? source.current : source;
		const doc = root?.ownerDocument;
		const win = doc?.defaultView;
		if (!open || !anchor || !root || !win || anchor.ownerDocument !== doc || portal?.ownerDocument !== doc) {
			setBoundary(undefined);
			return;
		}
		// A portaled trigger inherits its parent's real pane bounds, outside the scrolling popup surface.
		if (portal.contains(anchor) && inherited) {
			setBoundary(inherited);
			return;
		}
		const ancestors = new Set([root]);
		for (const origin of root.contains(anchor) ? [anchor] : [anchor, root]) {
			for (let el = origin.parentElement; el; el = el.parentElement) ancestors.add(el);
		}
		const measure = () => {
			if (onAnchorHidden && anchor.isConnected && anchor.ownerDocument === portal.ownerDocument) {
				const { visibility } = win.getComputedStyle(anchor);
				if (!anchor.getClientRects().length || visibility === 'hidden' || visibility === 'collapse') {
					onAnchorHidden();
					return;
				}
			}
			let x = 0, y = 0, right = doc.documentElement.clientWidth, bottom = doc.documentElement.clientHeight;
			for (const panel of ancestors) {
				if (panel === doc.body || panel === doc.documentElement) continue;
				const insideCollisionRoot = collisionArea && panel !== collisionArea.root && collisionArea.root.contains(panel);
				if (insideCollisionRoot && !collisionArea.horizontalOnly) continue;
				const style = win.getComputedStyle(panel);
				const clipRoot = panel === root || panel === collisionArea?.root;
				const clipX = !insideCollisionRoot && (clipRoot || style.overflowX !== 'visible');
				const clipY = clipRoot || style.overflowY !== 'visible';
				if (!clipX && !clipY) continue;
				const rect = panel.getBoundingClientRect();
				if (clipX && panel.clientWidth) {
					const scale = rect.width / panel.offsetWidth;
					const left = rect.left + panel.clientLeft * scale;
					x = Math.max(x, left);
					right = Math.min(right, left + panel.clientWidth * scale);
				}
				if (clipY && panel.clientHeight) {
					const scale = rect.height / panel.offsetHeight;
					const top = rect.top + panel.clientTop * scale;
					y = Math.max(y, top);
					bottom = Math.min(bottom, top + panel.clientHeight * scale);
				}
			}
			if (collisionArea?.bottom) bottom = Math.min(bottom, collisionArea.bottom.getBoundingClientRect().top);
			const width = Math.max(0, right - x), height = Math.max(0, bottom - y);
			setBoundary(previous => previous?.x === x && previous.y === y && previous.width === width && previous.height === height
				? previous : { x, y, width, height });
		};
		measure();
		const sizes = new win.ResizeObserver(measure);
		const attributes = new win.MutationObserver(measure);
		if (onAnchorHidden) {
			sizes.observe(anchor, { box: 'border-box' });
			attributes.observe(anchor, { attributes: true });
		}
		for (const element of ancestors) {
			sizes.observe(element);
			attributes.observe(element, { attributes: true });
		}
		if (collisionArea?.bottom) sizes.observe(collisionArea.bottom);
		doc.addEventListener('scroll', measure, true);
		win.addEventListener('resize', measure);
		return () => {
			sizes.disconnect();
			attributes.disconnect();
			doc.removeEventListener('scroll', measure, true);
			win.removeEventListener('resize', measure);
		};
	}, [open, source, root, portal, inherited, onAnchorHidden, collisionArea]);
	return boundary;
}

/** Base UI's positioner publishes its measured space in pixels after choosing the popup's side. */
export function fitPopupToAvailableSpace(popup: HTMLElement | null, matchAnchorWidth?: boolean) {
	return fitPositionerToAvailableSpace(popup?.parentElement ?? null, popup, '--scribe-select-height-limit', matchAnchorWidth);
}

export function fitPositionerToAvailableSpace(positioner: HTMLElement | null, target = positioner, heightLimit?: string, matchAnchorWidth?: boolean) {
	const win = positioner?.ownerDocument.defaultView;
	if (!target || !positioner || !win) return;
	const fit = () => {
		if (target === positioner) {
			if (positioner.style.opacity === '0') positioner.setAttribute('data-unpositioned', '');
			else positioner.removeAttribute('data-unpositioned');
		}
		const style = win.getComputedStyle(positioner);
		if (matchAnchorWidth) {
			const width = style.getPropertyValue('--anchor-width').trim();
			if (width.endsWith('px') && target.style.width !== width) target.style.width = width;
		}
		for (const [property, variable] of [['maxWidth', '--available-width'], ['maxHeight', '--available-height']] as const) {
			const length = style.getPropertyValue(variable).trim();
			if (!length.endsWith('px')) continue;
			const pixels = Number(length.slice(0, -2));
			if (!Number.isFinite(pixels)) continue;
			const available = Math.max(0, pixels) + 'px';
			const fitted = property === 'maxHeight' && heightLimit
				? `min(${available}, var(${heightLimit}, ${available}))` : available;
			if (target.style[property] !== fitted) target.style[property] = fitted;
		}
	};
	fit();
	const observer = new win.MutationObserver(fit);
	observer.observe(positioner, { attributes: true, attributeFilter: ['style'] });
	return () => {
		observer.disconnect();
		if (target === positioner) positioner.removeAttribute('data-unpositioned');
	};
}

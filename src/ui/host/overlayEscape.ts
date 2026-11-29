import type { Keymap, Scope } from 'obsidian';
import { isImeComposing } from '../../interaction/composerKeyboard';

let openOrder = 0;
export function createEscapeLayer(close: () => void, passEscape?: (event: KeyboardEvent) => boolean) {
	return { order: ++openOrder, close, passEscape };
}
type EscapeLayer = ReturnType<typeof createEscapeLayer>;
const layersByPortal = new WeakMap<HTMLElement, Set<EscapeLayer>>();

export interface PopupChange {
	reason: string;
	cancel(): void;
	allowPropagation(): void;
}

// Owned Escapes are consumed by the host scope. A native Escape still reaching Base UI belongs elsewhere.
export function acceptOverlayChange(change: PopupChange): boolean {
	if (change.reason !== 'escape-key') return true;
	change.cancel();
	change.allowPropagation();
	return false;
}

// Obsidian pushes onto the focused window's stack. Other windows must wait for focus.
export function bindOverlayEscape(root: HTMLElement, portal: HTMLElement, keymap: Keymap, scope: Scope, layer: EscapeLayer) {
	const doc = portal.ownerDocument;
	const win = doc.defaultView;
	const layers = layersByPortal.get(portal) ?? new Set<EscapeLayer>();
	layersByPortal.set(portal, layers);
	layers.add(layer);
	let pushed = false, disposed = false;
	function ownsFocus() {
		const focused = doc.activeElement;
		return !disposed && root.ownerDocument === doc && doc.hasFocus() &&
			(focused === doc.body || root.contains(focused) || portal.contains(focused));
	}
	const handler = scope.register(null, null, event => {
		if (event.key !== 'Escape' || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || !ownsFocus()) {
			return undefined;
		}
		if (isImeComposing(event)) {
			if (!event.isComposing) event.stopPropagation();
			return true;
		}
		let top = layer;
		for (const candidate of layers) if (candidate.order > top.order) top = candidate;
		if (top.passEscape?.(event)) return true;
		event.preventDefault();
		event.stopPropagation();
		top.close();
		return false;
	});
	function release() {
		if (pushed) keymap.popScope(scope);
		pushed = false;
	}
	function sync() {
		if (!ownsFocus()) {
			release();
		} else if (!pushed) {
			keymap.pushScope(scope);
			pushed = true;
		}
	}
	win?.addEventListener('focus', sync);
	win?.addEventListener('blur', release);
	doc.addEventListener('focusin', sync);
	sync();
	return () => {
		if (disposed) return;
		disposed = true;
		layers.delete(layer);
		if (!layers.size) layersByPortal.delete(portal);
		win?.removeEventListener('focus', sync);
		win?.removeEventListener('blur', release);
		doc.removeEventListener('focusin', sync);
		release();
		scope.unregister(handler);
	};
}

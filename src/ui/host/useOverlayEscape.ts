import type { Popover } from '@base-ui/react/popover';
import { Scope } from 'obsidian';
import { useEffectEvent, useLayoutEffect, useRef } from 'react';
import { useOverlayHost } from './PortalProvider';
import { acceptOverlayChange, bindOverlayEscape, createEscapeLayer, type PopupChange } from './overlayEscape';

/** Pass actionsRef to the popup Root and check acceptChange before applying onOpenChange. */
export function useOverlayEscape(open: boolean, visible = open, passEscape?: (event: KeyboardEvent) => boolean) {
	const actionsRef = useRef<Popover.Root.Actions | null>(null);
	const layer = useRef<ReturnType<typeof createEscapeLayer> | null>(null);
	const passToChild = useEffectEvent((event: KeyboardEvent) => passEscape?.(event) ?? false);
	useLayoutEffect(() => {
		layer.current = open ? createEscapeLayer(() => actionsRef.current?.close(), event => passToChild(event)) : null;
	}, [open]);
	const host = useOverlayHost();
	const portal = host?.container ?? null;
	const root = host?.root;
	const keymap = host?.keyboard?.keymap;
	const parent = host?.keyboard?.parentScope;
	useLayoutEffect(() => {
		if (!visible || !layer.current || !root || !portal || !keymap || !parent) return undefined;
		return bindOverlayEscape(root, portal, keymap, new Scope(parent), layer.current);
	}, [open, visible, root, portal, keymap, parent]);
	return { actionsRef, acceptChange: (change: PopupChange) => !keymap || !parent || acceptOverlayChange(change) };
}

import { useLayoutEffect, useState } from 'react';
import { usePortalContainer } from './PortalProvider';
import type { PopupChange } from './overlayEscape';
import { useOverlayEscape } from './useOverlayEscape';
import { usePopupBoundary } from './usePopupBoundary';

type ChangeDetails = PopupChange & { isCanceled: boolean };

interface PopupState<Details> {
	open?: boolean;
	defaultOpen: boolean;
	disabled?: boolean;
	onOpenChange?: (open: boolean, detail: Details) => void;
}

export function usePopupHost<Details extends ChangeDetails>(
	{ open: controlled, defaultOpen, onOpenChange, disabled }: PopupState<Details>, externalAnchor?: HTMLElement | null
) {
	const [trigger, setTrigger] = useState<HTMLElement | null>(null);
	const [localOpen, setLocalOpen] = useState(defaultOpen && !disabled);
	useLayoutEffect(() => { if (disabled) setLocalOpen(false); }, [disabled]);
	const requested = !disabled && (controlled ?? localOpen);
	const container = usePortalContainer();
	const source = externalAnchor === undefined ? trigger : externalAnchor;
	const boundary = usePopupBoundary(requested, source);
	const open = requested && source !== null && container !== null && boundary !== undefined;
	const overlay = useOverlayEscape(requested, open);
	function change(next: boolean, detail: Details) {
		if (disabled) {
			detail.cancel();
			return;
		}
		if (!overlay.acceptChange(detail)) return;
		onOpenChange?.(next, detail);
		if (!detail.isCanceled && controlled === undefined) setLocalOpen(next);
	}
	return { setTrigger, container, boundary, root: { open, actionsRef: overlay.actionsRef, onOpenChange: change } };
}

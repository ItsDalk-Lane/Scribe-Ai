import { Popover as Parts } from '@base-ui/react/popover';
import { useId, useState, type ComponentPropsWithRef, type ReactElement } from 'react';
import { usePortalContainer } from './host/PortalProvider';
import { useOverlayEscape } from './host/useOverlayEscape';
import { fitPositionerToAvailableSpace, PopupBoundary, usePopupBoundary } from './host/usePopupBoundary';

type PopoverAnchor = HTMLElement | { contextElement: HTMLElement; getBoundingClientRect(): DOMRectReadOnly };

export interface PopoverProps extends ComponentPropsWithRef<'div'>,
	Pick<Parts.Root.Props, 'open' | 'defaultOpen' | 'onOpenChange'>,
	Pick<Parts.Popup.Props, 'initialFocus' | 'finalFocus'>,
	Pick<Parts.Trigger.Props, 'openOnHover' | 'delay' | 'closeDelay' | 'nativeButton'>,
	Pick<Parts.Positioner.Props, 'side' | 'align' | 'sideOffset' | 'alignOffset'> {
	trigger?: ReactElement<{ id?: string }>;
	/** Keep external elements in callback-ref state so replacement and removal reach the positioner. */
	anchor?: PopoverAnchor | null;
}

export function Popover({ trigger, anchor, open: controlled, defaultOpen = false, onOpenChange,
	openOnHover, delay, closeDelay, nativeButton, initialFocus, finalFocus, side, align, sideOffset, alignOffset,
	children, ref, className, ...surface }: PopoverProps) {
	const generatedId = useId();
	const triggerId = trigger?.props.id ?? generatedId;
	const [triggerElement, setTriggerElement] = useState<HTMLElement | null>(null);
	const [localOpen, setLocalOpen] = useState(defaultOpen);
	const open = controlled ?? localOpen;
	const container = usePortalContainer();
	const source = anchor === undefined ? triggerElement : anchor && 'contextElement' in anchor ? anchor.contextElement : anchor;
	const boundary = usePopupBoundary(open, source);
	const visible = open && source !== null && container !== null && boundary !== undefined;
	const overlay = useOverlayEscape(open, visible);
	return <Parts.Root modal={false} open={visible} triggerId={trigger ? triggerId : undefined} actionsRef={overlay.actionsRef}
		onOpenChange={(next, detail) => {
			if (!overlay.acceptChange(detail)) return;
			onOpenChange?.(next, detail);
			if (!detail.isCanceled && controlled === undefined) setLocalOpen(next);
		}}>
		{trigger && <Parts.Trigger render={trigger} ref={setTriggerElement} id={triggerId} nativeButton={nativeButton}
			openOnHover={openOnHover} delay={delay} closeDelay={closeDelay} />}
		<PopupBoundary.Provider value={boundary}>
			<Parts.Portal container={container}>
				<Parts.Positioner ref={fitPositionerToAvailableSpace} className="scribe-ui-popover-positioner" anchor={anchor} side={side} align={align}
					sideOffset={sideOffset} alignOffset={alignOffset} collisionBoundary={boundary} collisionPadding={0}>
					<Parts.Popup {...surface} ref={ref}
						aria-labelledby={surface['aria-labelledby'] ?? (trigger && !surface['aria-label'] ? triggerId : undefined)}
						initialFocus={initialFocus} finalFocus={finalFocus}
						className={className ? 'scribe-ui-popover ' + className : 'scribe-ui-popover'}>{children}</Parts.Popup>
				</Parts.Positioner>
			</Parts.Portal>
		</PopupBoundary.Provider>
	</Parts.Root>;
}

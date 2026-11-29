import { Popover as Parts } from '@base-ui/react/popover';
import { useId, type ComponentPropsWithRef, type Key, type ReactElement } from 'react';
import { usePopupHost } from './host/usePopupHost';
import { fitPositionerToAvailableSpace, PopupBoundary, type PopupCollisionArea } from './host/usePopupBoundary';

type PopoverAnchor = HTMLElement | { contextElement: HTMLElement; getBoundingClientRect(): DOMRectReadOnly };

export interface PopoverProps extends ComponentPropsWithRef<'div'>,
	Pick<Parts.Root.Props, 'open' | 'defaultOpen' | 'onOpenChange'>,
	Pick<Parts.Popup.Props, 'initialFocus' | 'finalFocus'>,
	Pick<Parts.Trigger.Props, 'openOnHover' | 'delay' | 'closeDelay' | 'nativeButton'>,
	Pick<Parts.Positioner.Props, 'side' | 'align' | 'sideOffset' | 'alignOffset' | 'collisionPadding' | 'collisionAvoidance'> {
	trigger?: ReactElement<{ id?: string }>;
	/** Keep external elements in callback-ref state so replacement and removal reach the positioner. */
	anchor?: PopoverAnchor | null;
	onAnchorHidden?: () => void;
	/** Leave focus in a separate editor or in controls coordinated with that editor. */
	manageFocus?: boolean;
	/** Recreate the popup surface while keeping the open overlay and its Escape scope. */
	surfaceKey?: Key;
	/** Clips to a containing view rather than to the anchor’s internal scroll containers. */
	collisionArea?: PopupCollisionArea;
	/** Lets a child handle Escape in the DOM without delegating to the parent keymap. */
	passEscape?: (event: KeyboardEvent) => boolean;
}

export function Popover({ trigger, anchor, open: controlled, defaultOpen = false, onOpenChange, onAnchorHidden, passEscape,
	openOnHover, delay, closeDelay, nativeButton, initialFocus, finalFocus, side, align, sideOffset, alignOffset, collisionPadding = 0, collisionAvoidance, collisionArea,
	children, ref, className, surfaceKey, manageFocus = true, ...surface }: PopoverProps) {
	const generatedId = useId();
	const triggerId = trigger?.props.id ?? generatedId;
	const source = anchor && 'contextElement' in anchor ? anchor.contextElement : anchor;
	const host = usePopupHost({ open: controlled, defaultOpen, onOpenChange, onAnchorHidden, passEscape, collisionArea }, source);
	const popupClass = className ? 'scribe-ui-popover ' + className : 'scribe-ui-popover';
	const labelledBy = surface['aria-labelledby'] ?? (trigger && !surface['aria-label'] ? triggerId : undefined);
	return <Parts.Root {...host.root} modal={false} triggerId={trigger ? triggerId : undefined}>
		{trigger && <Parts.Trigger render={trigger} ref={host.setTrigger} id={triggerId} nativeButton={nativeButton}
			openOnHover={openOnHover} delay={delay} closeDelay={closeDelay} />}
		<PopupBoundary.Provider value={host.boundary}>
			<Parts.Portal container={host.container}>
				<Parts.Positioner ref={fitPositionerToAvailableSpace} className="scribe-ui-popover-positioner" dir={surface.dir} anchor={anchor} side={side} align={align}
					sideOffset={sideOffset} alignOffset={alignOffset} collisionBoundary={host.boundary} collisionPadding={collisionPadding} collisionAvoidance={collisionAvoidance}>
					{!manageFocus
						? <div key={surfaceKey} {...surface} ref={ref} aria-labelledby={labelledBy} className={popupClass}>{children}</div>
						: <Parts.Popup key={surfaceKey} {...surface} ref={ref} aria-labelledby={labelledBy}
							initialFocus={initialFocus} finalFocus={finalFocus} className={popupClass}>{children}</Parts.Popup>}
				</Parts.Positioner>
			</Parts.Portal>
		</PopupBoundary.Provider>
	</Parts.Root>;
}

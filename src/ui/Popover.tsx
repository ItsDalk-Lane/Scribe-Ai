import { Popover as Parts } from '@base-ui/react/popover';
import { useId, useLayoutEffect, useMemo, useState, type ComponentPropsWithRef, type Key, type ReactElement } from 'react';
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
	/** Retain mounted content while the host supplies a portal in another window. */
	preserveOnWindowMigration?: boolean;
	/** Recreate the popup surface while keeping the open overlay and its Escape scope. */
	surfaceKey?: Key;
	/** Raise this floating surface above other content in its host. */
	raised?: boolean;
	/** Clips to a containing view rather than to the anchor’s internal scroll containers. */
	collisionArea?: PopupCollisionArea;
	/** Lets a child handle Escape in the DOM without delegating to the parent keymap. */
	passEscape?: (event: KeyboardEvent) => boolean;
}

export function Popover({ trigger, anchor, open: controlled, defaultOpen = false, onOpenChange, onAnchorHidden, passEscape,
	openOnHover, delay, closeDelay, nativeButton, initialFocus, finalFocus, side, align, sideOffset, alignOffset, collisionPadding = 0, collisionAvoidance, collisionArea,
	children, ref, className, surfaceKey, raised, manageFocus = true, preserveOnWindowMigration = false, ...surface }: PopoverProps) {
	const generatedId = useId();
	const triggerId = trigger?.props.id ?? generatedId;
	const source = anchor && 'contextElement' in anchor ? anchor.contextElement : anchor;
	const host = usePopupHost({ open: controlled, defaultOpen, onOpenChange, onAnchorHidden, passEscape, collisionArea }, source);
	const [stableContainer, setStableContainer] = useState<HTMLElement | null>(null);
	const [stablePositioner, setStablePositioner] = useState<HTMLDivElement | null>(null);
	useLayoutEffect(() => {
		const portal = host.container;
		if (!preserveOnWindowMigration || !portal) return undefined;
		const mount = stableContainer ?? portal.createDiv();
		if (stableContainer) portal.append(mount);
		else setStableContainer(mount);
		return () => mount.remove();
	}, [preserveOnWindowMigration, host.container, stableContainer]);
	useLayoutEffect(() => {
		return preserveOnWindowMigration && host.container ? fitPositionerToAvailableSpace(stablePositioner) : undefined;
	}, [preserveOnWindowMigration, host.container, stablePositioner]);
	const positionedAnchor = useMemo(() => {
		if (!preserveOnWindowMigration || !anchor || !source || source.ownerDocument !== host.container?.ownerDocument) return anchor;
		// A new virtual anchor rebinds the positioning observers to the destination document.
		return { contextElement: source, getBoundingClientRect: () => anchor.getBoundingClientRect() };
	}, [preserveOnWindowMigration, anchor, source, host.container]);
	const popupClass = className ? 'scribe-ui-popover ' + className : 'scribe-ui-popover';
	const labelledBy = surface['aria-labelledby'] ?? (trigger && !surface['aria-label'] ? triggerId : undefined);
	return <Parts.Root {...host.root} modal={false} triggerId={trigger ? triggerId : undefined}>
		{trigger && <Parts.Trigger render={trigger} ref={host.setTrigger} id={triggerId} nativeButton={nativeButton}
			openOnHover={openOnHover} delay={delay} closeDelay={closeDelay} />}
		<PopupBoundary.Provider value={host.boundary}>
			<Parts.Portal container={preserveOnWindowMigration ? stableContainer : host.container} keepMounted={preserveOnWindowMigration}>
				<Parts.Positioner ref={preserveOnWindowMigration ? setStablePositioner : fitPositionerToAvailableSpace} className="scribe-ui-popover-positioner"
					data-raised={raised ? '' : undefined} dir={surface.dir} anchor={positionedAnchor} side={side} align={align}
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

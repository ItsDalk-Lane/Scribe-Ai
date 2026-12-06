import { Menu as Parts } from '@base-ui/react/menu';
import { cloneElement, useId, type ComponentPropsWithRef, type ReactElement } from 'react';
import { keepComposition } from './host/popupKeyboard';
import { fitPositionerToAvailableSpace, PopupBoundary, type PopupCollisionArea } from './host/usePopupBoundary';
import { usePopupHost } from './host/usePopupHost';

export interface MenuProps extends ComponentPropsWithRef<'div'>,
	Pick<Parts.Root.Props, 'open' | 'defaultOpen' | 'onOpenChange' | 'disabled'>,
	Pick<Parts.Trigger.Props, 'openOnHover' | 'delay' | 'closeDelay'>,
	Pick<Parts.Popup.Props, 'finalFocus'>, Pick<Parts.Positioner.Props, 'side' | 'align' | 'sideOffset'> {
	trigger: ReactElement<{ id?: string; disabled?: boolean }>;
	nativeButton?: boolean;
	collisionArea?: PopupCollisionArea;
	onAnchorHidden?: () => void;
}

function MenuLayer({ nested = false, trigger, nativeButton, open, defaultOpen = false, onOpenChange, disabled,
	openOnHover, delay, closeDelay, collisionArea, onAnchorHidden, side, align, sideOffset, children,
	ref, className, onKeyDown, onKeyUp, ...surface }: MenuProps & { nested?: boolean }) {
	const generatedId = useId();
	const triggerId = trigger.props.id ?? generatedId;
	const inactive = disabled || trigger.props.disabled;
	// The rendered element takes precedence over Base UI's props, even for an explicit false.
	const renderedTrigger = disabled && trigger.props.disabled === false ? cloneElement(trigger, { disabled: true }) : trigger;
	const host = usePopupHost({ open, defaultOpen, onOpenChange, disabled: inactive, collisionArea, onAnchorHidden });
	const Trigger = nested ? Parts.SubmenuTrigger : Parts.Trigger;
	const content = <>
		<Trigger render={renderedTrigger} ref={host.setTrigger} id={triggerId} nativeButton={nativeButton} disabled={inactive}
			openOnHover={openOnHover} delay={delay} closeDelay={closeDelay}
			className={nested ? 'scribe-ui-popup-item' : undefined} onKeyDown={keepComposition} onKeyUp={keepComposition}/>
		{host.root.open && <PopupBoundary.Provider value={host.boundary}>
			<Parts.Portal container={host.container}>
				<Parts.Positioner ref={fitPositionerToAvailableSpace} className="scribe-ui-menu-positioner" side={side}
					align={align} sideOffset={sideOffset} collisionBoundary={host.boundary} collisionPadding={0}>
					<Parts.Popup {...surface} ref={ref} className={className ? 'scribe-ui-menu-popup ' + className : 'scribe-ui-menu-popup'}
						aria-labelledby={surface['aria-labelledby'] ?? (surface['aria-label'] ? undefined : triggerId)}
						onKeyDown={event => { onKeyDown?.(event); keepComposition(event); }}
						onKeyUp={event => { onKeyUp?.(event); keepComposition(event); }}>{children}</Parts.Popup>
				</Parts.Positioner>
			</Parts.Portal>
		</PopupBoundary.Provider>}
	</>;
	return nested ? <Parts.SubmenuRoot {...host.root} disabled={inactive}>{content}</Parts.SubmenuRoot>
		: <Parts.Root {...host.root} modal={false} triggerId={triggerId} disabled={inactive}>{content}</Parts.Root>;
}

export function Menu(props: MenuProps) {
	return <MenuLayer {...props}/>;
}

export function Submenu(props: MenuProps) {
	return <MenuLayer {...props} nested/>;
}

export interface MenuItemProps extends ComponentPropsWithRef<'div'>, Pick<Parts.Item.Props, 'disabled' | 'closeOnClick' | 'label'> {}

export function MenuItem({ className, onKeyDown, onKeyUp, ...item }: MenuItemProps) {
	return <Parts.Item {...item} className={className ? 'scribe-ui-popup-item ' + className : 'scribe-ui-popup-item'}
		onKeyDown={event => { onKeyDown?.(event); keepComposition(event); }}
		onKeyUp={event => { onKeyUp?.(event); keepComposition(event); }}/>;
}

import { Select as Parts } from '@base-ui/react/select';
import { Children, Fragment, isValidElement, useCallback, useId, useLayoutEffect, useRef, useState, type CSSProperties, type ReactElement, type ReactNode } from 'react';
import { keepComposition } from './host/popupKeyboard';
import { Button, type ButtonProps } from './Button';
import { Icon } from './Icon';
import { isImeComposing } from '../interaction/composerKeyboard';
import { usePortalContainer } from './host/PortalProvider';
import { fitPopupToAvailableSpace, usePopupBoundary } from './host/usePopupBoundary';
import type { PopupCollisionArea } from './host/usePopupBoundary';
import { useOverlayEscape } from './host/useOverlayEscape';

export interface SelectProps extends Omit<ButtonProps, 'children' | 'value' | 'defaultValue' | 'variant'>,
	Pick<Parts.Root.Props<string>, 'value' | 'defaultValue' | 'onValueChange' | 'readOnly' | 'required' | 'autoComplete'>,
	Pick<Parts.Positioner.Props, 'side' | 'sideOffset' | 'alignOffset'> {
	children: ReactNode;
	placeholder?: string;
	trigger?: ReactElement;
	popupLabel?: string;
	popupClassName?: string;
	matchAnchorWidth?: boolean;
	collisionArea?: PopupCollisionArea;
	loopFocus?: boolean;
	openOnArrowKeyDown?: boolean;
	onItemSelect?: (value: string) => void;
}

export interface SelectOptionProps extends Pick<Parts.Item.Props, 'onPointerDown' | 'onMouseUp'> {
	value: string;
	children: string;
	disabled?: boolean;
	icon?: string;
	description?: string;
	leadingIndicator?: boolean;
}

export function SelectOption({ value, children, disabled, icon, description, leadingIndicator, onPointerDown, onMouseUp }: SelectOptionProps) {
	const text = <Parts.ItemText>{children}</Parts.ItemText>;
	return <Parts.Item value={value} label={children} disabled={disabled} className="scribe-ui-popup-item scribe-ui-select-option"
		onKeyDown={keepComposition} onKeyUp={keepComposition} onPointerDown={onPointerDown} onMouseUp={onMouseUp}>
		{leadingIndicator && <Parts.ItemIndicator render={<Icon name="check" className="scribe-ui-select-option-indicator"/>}/>}
		{icon || description ?
			<span className="scribe-ui-select-option-detail">
				{icon && <Icon name={icon}/>}
				<span>{text}{description && <small>{description}</small>}</span>
				{!leadingIndicator && <Parts.ItemIndicator render={<Icon name="check"/>}/>}
			</span> : text}
	</Parts.Item>;
}

// The closed trigger needs a label even before its portaled options have mounted.
function optionLabels(children: ReactNode) {
	const items: { value: string; label: string }[] = [];
	Children.forEach(children, child => {
		if (!isValidElement<SelectOptionProps>(child)) return;
		if (child.type === Fragment) items.push(...optionLabels(child.props.children));
		if (child.type === SelectOption) items.push({ value: child.props.value, label: child.props.children });
	});
	return items;
}

export function Select({ children, value, defaultValue, onValueChange, onItemSelect, name, form, autoComplete, required, readOnly,
	id, size, disabled, className, onKeyDown, onKeyUp, onMouseDown, placeholder, trigger, popupLabel, popupClassName,
	side, sideOffset, alignOffset, matchAnchorWidth, collisionArea,
	loopFocus, openOnArrowKeyDown = true, ...triggerAttributes }: SelectProps) {
	const generatedId = useId();
	const triggerId = id ?? generatedId;
	const container = usePortalContainer();
	const [open, setOpen] = useState(false);
	const itemPress = useRef<{ value: string; event: Event } | undefined>(undefined);
	useLayoutEffect(() => {
		if (disabled) {
			itemPress.current = undefined;
			setOpen(false);
		}
	}, [disabled]);
	const anchor = useRef<HTMLButtonElement>(null);
	const { actionsRef, acceptChange } = useOverlayEscape(open);
	// In a detached settings window the main document can be fully occluded. Its
	// animation frames stop, including Base UI's deferred mouse press and exit.
	const wasOpen = useRef(false);
	useLayoutEffect(() => {
		if (wasOpen.current && !open && anchor.current?.ownerDocument.defaultView?.opener) actionsRef.current?.unmount();
		wasOpen.current = open;
	}, [open, actionsRef]);
	const closeWhenHidden = useCallback(() => {
		itemPress.current = undefined;
		setOpen(false);
		actionsRef.current?.unmount();
	}, [actionsRef]);
	const boundary = usePopupBoundary(open, anchor, closeWhenHidden, collisionArea);
	const fitPopup = useCallback((popup: HTMLElement | null) => fitPopupToAvailableSpace(popup, matchAnchorWidth), [matchAnchorWidth]);
	const items = optionLabels(children);
	return <Parts.Root<string> id={triggerId} items={items} value={value} defaultValue={defaultValue}
		onValueChange={(next, detail) => {
			onValueChange?.(next, detail);
			// A single explicit selection sends the value and the close with the same native event.
			itemPress.current = onItemSelect && open && !disabled && !detail.isCanceled && detail.reason === 'item-press' && next !== null
				? { value: next, event: detail.event } : undefined;
		}}
		name={name} form={form} autoComplete={autoComplete} required={required} readOnly={readOnly} disabled={disabled}
		modal={false} open={open && container !== null} actionsRef={actionsRef} onOpenChange={(next, detail) => {
			const selected = itemPress.current;
			itemPress.current = undefined;
			if (disabled) { detail.cancel(); return; }
			if (!acceptChange(detail)) return;
			setOpen(next);
			if (!next && detail.reason === 'item-press' && selected?.event === detail.event && anchor.current?.getClientRects().length) {
				onItemSelect?.(selected.value);
			}
		}}>
		<Parts.Trigger {...triggerAttributes} ref={anchor} form={form} render={trigger ?? <Button size={size}/>}
			className={trigger ? className : className ? 'scribe-ui-select-trigger ' + className : 'scribe-ui-select-trigger'}
			onMouseDown={event => {
				onMouseDown?.(event);
				if (disabled || event.button !== 0 || event.defaultPrevented || !event.currentTarget.ownerDocument.defaultView?.opener) return;
				event.preventBaseUIHandler();
				setOpen(value => !value);
			}}
			onKeyDown={event => {
				onKeyDown?.(event);
				keepComposition(event);
				if (!open && !openOnArrowKeyDown && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) event.preventBaseUIHandler();
			}}
			onKeyUp={event => { onKeyUp?.(event); keepComposition(event); }}>
			{!trigger && <><Parts.Value className="scribe-ui-select-value">{(selected: string | null) =>
				selected == null ? placeholder : items.find(item => item.value === selected)?.label ?? selected}</Parts.Value>
			<Parts.Icon/></>}
		</Parts.Trigger>
		<Parts.Portal container={container}>
			<Parts.Positioner alignItemWithTrigger={false} align="start" className="scribe-ui-select-positioner"
				side={side} sideOffset={sideOffset} alignOffset={alignOffset} collisionBoundary={boundary} collisionPadding={0}>
				<Parts.Popup className={popupClassName ? 'scribe-ui-select-popup ' + popupClassName : 'scribe-ui-select-popup'}
					ref={fitPopup} aria-label={popupLabel}
					style={boundary ? { '--scribe-select-boundary-width': `${boundary.width}px` } as CSSProperties : undefined}
					aria-labelledby={popupLabel ? undefined : triggerAttributes['aria-labelledby'] ?? triggerId}
					onKeyDown={event => {
						keepComposition(event);
						if (!loopFocus || isImeComposing(event.nativeEvent) || (event.key !== 'ArrowDown' && event.key !== 'ArrowUp')) return;
						const options = event.currentTarget.querySelectorAll<HTMLElement>('[role="option"]:not([aria-disabled="true"])');
						const first = options.item(0);
						const last = options.item(options.length - 1);
						const forward = event.key === 'ArrowDown';
						if (event.target === (forward ? last : first)) {
							event.preventDefault();
							event.preventBaseUIHandler();
							(forward ? first : last)?.focus({ preventScroll: true });
						}
					}} onKeyUp={keepComposition}>
					{children}
				</Parts.Popup>
			</Parts.Positioner>
		</Parts.Portal>
	</Parts.Root>;
}

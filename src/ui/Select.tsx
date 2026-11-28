import { Select as Parts } from '@base-ui/react/select';
import type { BaseUIEvent } from '@base-ui/react/types';
import { Children, Fragment, isValidElement, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { isImeComposing } from '../interaction/composerKeyboard';
import { Button, type ButtonProps } from './Button';
import { usePortalContainer } from './host/PortalProvider';
import { fitPopupToAvailableSpace, usePopupBoundary } from './host/usePopupBoundary';
import { useOverlayEscape } from './host/useOverlayEscape';

export interface SelectProps extends Omit<ButtonProps, 'children' | 'value' | 'defaultValue' | 'variant'>,
	Pick<Parts.Root.Props<string>, 'value' | 'defaultValue' | 'onValueChange' | 'readOnly' | 'required' | 'autoComplete'> {
	children: ReactNode;
	placeholder?: string;
}

function keepComposition(event: BaseUIEvent<KeyboardEvent>) {
	if (isImeComposing(event.nativeEvent)) event.preventBaseUIHandler();
}

export interface SelectOptionProps {
	value: string;
	children: string;
	disabled?: boolean;
}

export function SelectOption({ value, children, disabled }: SelectOptionProps) {
	return <Parts.Item value={value} label={children} disabled={disabled} className="scribe-ui-select-option"
		onKeyDown={keepComposition} onKeyUp={keepComposition}><Parts.ItemText>{children}</Parts.ItemText></Parts.Item>;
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

export function Select({ children, value, defaultValue, onValueChange, name, form, autoComplete, required, readOnly,
	id, size, disabled, className, onKeyDown, onKeyUp, placeholder, ...trigger }: SelectProps) {
	const generatedId = useId();
	const triggerId = id ?? generatedId;
	const container = usePortalContainer();
	const [open, setOpen] = useState(false);
	const anchor = useRef<HTMLButtonElement>(null);
	const boundary = usePopupBoundary(open, anchor);
	const overlay = useOverlayEscape(open);
	const items = optionLabels(children);
	return <Parts.Root<string> id={triggerId} items={items} value={value} defaultValue={defaultValue} onValueChange={onValueChange}
		name={name} form={form} autoComplete={autoComplete} required={required} readOnly={readOnly} disabled={disabled}
		modal={false} open={open && container !== null} actionsRef={overlay.actionsRef} onOpenChange={(next, detail) => {
			if (overlay.acceptChange(detail)) setOpen(next);
		}}>
		<Parts.Trigger {...trigger} form={form} render={<Button ref={anchor} size={size}/>}
			className={className ? 'scribe-ui-select-trigger ' + className : 'scribe-ui-select-trigger'}
			onKeyDown={event => { onKeyDown?.(event); keepComposition(event); }}
			onKeyUp={event => { onKeyUp?.(event); keepComposition(event); }}>
			<Parts.Value className="scribe-ui-select-value">{(selected: string | null) =>
				selected == null ? placeholder : items.find(item => item.value === selected)?.label ?? selected}</Parts.Value>
			<Parts.Icon/>
		</Parts.Trigger>
		<Parts.Portal container={container}>
			<Parts.Positioner alignItemWithTrigger={false} align="start" className="scribe-ui-select-positioner"
				collisionBoundary={boundary} collisionPadding={0}>
				<Parts.Popup className="scribe-ui-select-popup" ref={fitPopupToAvailableSpace}
					aria-labelledby={trigger['aria-labelledby'] ?? triggerId}
					onKeyDown={keepComposition} onKeyUp={keepComposition}>
					{children}
				</Parts.Popup>
			</Parts.Positioner>
		</Parts.Portal>
	</Parts.Root>;
}

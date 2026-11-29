import { useState, type ComponentPropsWithRef } from 'react';

export interface SwitchProps extends Omit<ComponentPropsWithRef<'button'>, 'role' | 'aria-checked' | 'children' | 'dangerouslySetInnerHTML'> {
	checked?: boolean;
	defaultChecked?: boolean;
	onCheckedChange?: (checked: boolean) => void;
}

export function Switch({ checked, defaultChecked = false, onCheckedChange, onClick, className, type = 'button', ...props }: SwitchProps) {
	const [local, setLocal] = useState(defaultChecked);
	const on = checked ?? local;
	return <button {...props} type={type} role="switch" aria-checked={on}
		className={className ? 'scribe-ui-switch ' + className : 'scribe-ui-switch'}
		onClick={event => {
			onClick?.(event);
			if (event.defaultPrevented) return;
			if (checked === undefined) setLocal(!on);
			onCheckedChange?.(!on);
		}}/>;
}

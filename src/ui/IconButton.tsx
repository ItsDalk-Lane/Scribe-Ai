import { useId, useImperativeHandle, useLayoutEffect, useRef } from 'react';
import { Button, type ButtonProps } from './Button';
import { Icon } from './Icon';
import { setTooltip } from './host/tooltip';
import { iconButtonClass } from './presentation';

export interface IconButtonProps extends Omit<ButtonProps, 'variant' | 'children' | 'dangerouslySetInnerHTML'> {
	icon: string;
	'aria-label': string;
	variant?: 'default' | 'ghost';
}

export function IconButton({ icon, className, size = 'md', ref, title, 'aria-label': label, ...props }: IconButtonProps) {
	const element = useRef<HTMLButtonElement>(null);
	const labelId = useId();
	const separateName = title !== undefined && title !== label && !props['aria-labelledby'];
	useLayoutEffect(() => {
		if (!element.current) return;
		if (title === undefined) element.current.setAttribute('aria-label', label);
		else setTooltip(element.current, title);
	}, [label, title]);
	useImperativeHandle(ref, () => element.current!, []);
	return <Button {...props} ref={element} size={size} aria-label={label}
		aria-labelledby={separateName ? labelId : props['aria-labelledby']}
		aria-description={props['aria-description'] ?? (props['aria-describedby'] === undefined ? title : undefined)}
		className={iconButtonClass(className)}>
		<Icon name={icon} size={size}/>
		{separateName && <span id={labelId} hidden children={label}/>}
	</Button>;
}

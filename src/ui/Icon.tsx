import { useImperativeHandle, useLayoutEffect, useRef, type ComponentPropsWithRef } from 'react';
import { drawIcon } from './host/drawIcon';

export interface IconProps extends Omit<ComponentPropsWithRef<'span'>, 'children' | 'dangerouslySetInnerHTML'> {
	name: string;
	size?: 'sm' | 'md';
}

export function Icon({ name, size = 'sm', className, ref, 'aria-hidden': hidden = true, ...props }: IconProps) {
	const element = useRef<HTMLSpanElement>(null);
	useLayoutEffect(() => {
		if (element.current) drawIcon(element.current, name);
	}, [name]);
	useImperativeHandle(ref, () => element.current!, []);
	return <span {...props} ref={element} aria-hidden={hidden} data-size={size}
		className={className ? 'scribe-ui-icon ' + className : 'scribe-ui-icon'}/>;
}

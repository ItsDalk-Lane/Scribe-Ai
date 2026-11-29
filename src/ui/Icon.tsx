import { useImperativeHandle, useLayoutEffect, useRef, type ComponentPropsWithRef } from 'react';
import { drawIcon } from './host/drawIcon';
import { iconAppearance, type ControlSize } from './presentation';

export interface IconProps extends Omit<ComponentPropsWithRef<'span'>, 'children' | 'dangerouslySetInnerHTML'> {
	name: string;
	size?: ControlSize;
}

export function Icon({ name, size = 'sm', className, ref, 'aria-hidden': hidden = true, ...props }: IconProps) {
	const element = useRef<HTMLSpanElement>(null);
	useLayoutEffect(() => {
		if (element.current) drawIcon(element.current, name);
	}, [name]);
	useImperativeHandle(ref, () => element.current!, []);
	return <span {...props} ref={element} aria-hidden={hidden} {...iconAppearance(size, className)}/>;
}

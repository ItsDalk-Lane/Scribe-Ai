import type { ComponentPropsWithRef } from 'react';
import { spinnerClass } from './presentation';

export function Spinner({ className, 'aria-hidden': hidden = true, ...props }: ComponentPropsWithRef<'span'>) {
	return <span {...props} aria-hidden={hidden} className={spinnerClass(className)}/>;
}

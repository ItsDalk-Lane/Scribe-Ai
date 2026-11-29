import type { ComponentPropsWithRef } from 'react';

export function Spinner({ className, 'aria-hidden': hidden = true, ...props }: ComponentPropsWithRef<'span'>) {
	return <span {...props} aria-hidden={hidden} className={className ? 'scribe-ui-spinner ' + className : 'scribe-ui-spinner'}/>;
}

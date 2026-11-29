import type { ComponentPropsWithRef } from 'react';

export interface BadgeProps extends ComponentPropsWithRef<'span'> {
	tone?: 'neutral' | 'active' | 'done' | 'stopped' | 'error';
}

export function Badge({ tone = 'neutral', className, ...props }: BadgeProps) {
	return <span {...props} data-tone={tone} className={className ? 'scribe-ui-badge ' + className : 'scribe-ui-badge'}/>;
}

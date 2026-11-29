import type { ComponentPropsWithRef } from 'react';

export type EmptyStateProps = ({ as?: 'p' } & ComponentPropsWithRef<'p'>)
	| ({ as: 'div' } & ComponentPropsWithRef<'div'>);

export function EmptyState({ as: Element = 'p', className, ...props }: EmptyStateProps) {
	return <Element {...props} className={className ? 'scribe-ui-empty-state ' + className : 'scribe-ui-empty-state'}/>;
}

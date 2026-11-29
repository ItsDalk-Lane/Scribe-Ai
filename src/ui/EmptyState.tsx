import type { ComponentPropsWithRef } from 'react';
import { emptyStateClass } from './presentation';

export type EmptyStateProps = ({ as?: 'p' } & ComponentPropsWithRef<'p'>)
	| ({ as: 'div' } & ComponentPropsWithRef<'div'>);

export function EmptyState({ as: Element = 'p', className, ...props }: EmptyStateProps) {
	return <Element {...props} className={emptyStateClass(className)}/>;
}

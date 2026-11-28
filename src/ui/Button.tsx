import type { ComponentPropsWithRef } from 'react';

export interface ButtonProps extends ComponentPropsWithRef<'button'> {
	variant?: 'default' | 'primary' | 'ghost' | 'danger';
	size?: 'sm' | 'md';
}

export function Button({ variant = 'default', size = 'md', className, type = 'button', ...props }: ButtonProps) {
	return <button {...props} type={type} data-variant={variant} data-size={size}
		className={className ? 'scribe-ui-button ' + className : 'scribe-ui-button'} />;
}

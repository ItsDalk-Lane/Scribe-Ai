import type { ComponentPropsWithRef } from 'react';

export interface InputProps extends Omit<ComponentPropsWithRef<'input'>, 'type' | 'size'> {
	type?: 'text' | 'search' | 'number' | 'url' | 'email' | 'password' | 'tel';
	variant?: 'default' | 'error';
	size?: 'sm' | 'md' | number;
	/** Native input width in characters, independent of the control height. */
	htmlSize?: number;
}

export function Input({ type = 'text', variant = 'default', size = 'md', htmlSize, className,
	'aria-invalid': invalid, ...props }: InputProps) {
	const nativeSize = typeof size === 'number' ? size : htmlSize;
	const controlSize = typeof size === 'number' ? 'md' : size;
	return <input {...props} type={type} size={nativeSize} data-size={controlSize} data-variant={variant}
		aria-invalid={invalid ?? (variant === 'error' || undefined)}
		className={className ? 'scribe-ui-input ' + className : 'scribe-ui-input'} />;
}

import type { ComponentPropsWithRef } from 'react';
import { inputAppearance } from './presentation';
import type { ControlSize, InputVariant } from './presentation';

export interface InputProps extends Omit<ComponentPropsWithRef<'input'>, 'type' | 'size'> {
	type?: 'text' | 'search' | 'number' | 'url' | 'email' | 'password' | 'tel' | 'time' | 'date';
	variant?: InputVariant;
	size?: ControlSize | number;
	/** Native input width in characters, independent of the control height. */
	htmlSize?: number;
}

export function Input({ type = 'text', variant = 'default', size = 'md', htmlSize, className,
	'aria-invalid': invalid, ...props }: InputProps) {
	const nativeSize = typeof size === 'number' ? size : htmlSize;
	const controlSize = typeof size === 'number' ? 'md' : size;
	return <input {...props} type={type} size={nativeSize} {...inputAppearance(variant, controlSize, className)}
		aria-invalid={invalid ?? (variant === 'error' || undefined)} />;
}

import type { ComponentPropsWithRef } from 'react';
import { buttonAppearance, type ButtonVariant, type ControlSize } from './presentation';

export interface ButtonProps extends ComponentPropsWithRef<'button'> {
	variant?: ButtonVariant;
	size?: ControlSize;
}

export function Button({ variant = 'default', size = 'md', className, type = 'button', ...props }: ButtonProps) {
	return <button {...props} type={type} {...buttonAppearance(variant, size, className)} />;
}

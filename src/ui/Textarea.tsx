import type { ComponentPropsWithRef } from 'react';
import { textareaAppearance, type InputVariant } from './presentation';

export interface TextareaProps extends ComponentPropsWithRef<'textarea'> {
	variant?: InputVariant;
}

export function Textarea({ variant = 'default', className, 'aria-invalid': invalid, ...props }: TextareaProps) {
	return <textarea {...props} {...textareaAppearance(variant, className)} aria-invalid={invalid ?? (variant === 'error' || undefined)}/>;
}

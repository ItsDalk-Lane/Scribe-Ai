import type { ComponentPropsWithRef } from 'react';

export interface TextareaProps extends ComponentPropsWithRef<'textarea'> {
	variant?: 'default' | 'error';
}

export function Textarea({ variant = 'default', className, 'aria-invalid': invalid, ...props }: TextareaProps) {
	return <textarea {...props} data-variant={variant} aria-invalid={invalid ?? (variant === 'error' || undefined)}
		className={'scribe-ui-input scribe-ui-textarea' + (className ? ' ' + className : '')}/>;
}

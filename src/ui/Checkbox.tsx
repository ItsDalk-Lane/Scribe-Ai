import type { ComponentPropsWithRef } from 'react';

export interface CheckboxProps extends Omit<ComponentPropsWithRef<'input'>, 'type'> {
	shape?: 'square' | 'round';
}

export function Checkbox({ shape = 'square', className, ...props }: CheckboxProps) {
	return <input {...props} type="checkbox" data-shape={shape}
		className={className ? 'scribe-ui-checkbox ' + className : 'scribe-ui-checkbox'}/>;
}

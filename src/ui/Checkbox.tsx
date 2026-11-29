import type { ComponentPropsWithRef } from 'react';
import { checkboxAppearance } from './presentation';
import type { CheckboxShape } from './presentation';

export interface CheckboxProps extends Omit<ComponentPropsWithRef<'input'>, 'type'> {
	shape?: CheckboxShape;
}

export function Checkbox({ shape, className, ...props }: CheckboxProps) {
	return <input {...props} type="checkbox" {...checkboxAppearance(shape, className)}/>;
}

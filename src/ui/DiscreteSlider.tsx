import type { ComponentPropsWithRef } from 'react';

export interface DiscreteSliderProps extends Omit<ComponentPropsWithRef<'input'>, 'type' | 'step' | 'min' | 'max'> {
	min?: number;
	max: number;
}

export function DiscreteSlider({ min = 1, max, disabled, className, ...props }: DiscreteSliderProps) {
	return <input {...props} type="range" min={min} max={max} step={1} disabled={disabled || min >= max}
		className={className ? 'scribe-ui-slider ' + className : 'scribe-ui-slider'}/>;
}

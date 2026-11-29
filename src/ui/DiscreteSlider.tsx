import type { ComponentPropsWithRef } from 'react';

export interface DiscreteSliderProps extends Omit<ComponentPropsWithRef<'input'>, 'type' | 'step' | 'min' | 'max'> {
	min?: number;
	max: number;
	ticks?: readonly string[];
}

export function DiscreteSlider({ min = 1, max, ticks, disabled, className, ...props }: DiscreteSliderProps) {
	const input = <input {...props} type="range" min={min} max={max} step={1} disabled={disabled || min >= max}
		className={className ? 'scribe-ui-slider ' + className : 'scribe-ui-slider'}/>;
	return ticks && ticks.length > 1 ? <span className="scribe-ui-slider-with-ticks">
		{input}
		<span className="scribe-ui-slider-ticks" aria-hidden="true">{ticks.map(tick => <span key={tick}/>)}</span>
	</span> : input;
}

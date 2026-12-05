import { useLayoutEffect, useRef, type CSSProperties } from 'react';
import { DiscreteSlider } from '../../ui/DiscreteSlider';
import { setTooltip } from '../../ui/host/tooltip';
import { isImeComposing } from '../composerKeyboard';
import { updateOverflowTitle } from '../overflowTitle';
import { thinkingLabel, uiText } from '../uiText';

export interface ThinkingSelection {
	levels: readonly string[];
	level?: string;
}

export default function ThinkingSlider({ levels, level, disabled, onChange }:
	ThinkingSelection & { disabled: boolean; onChange: (level: string) => void }) {
	const text = uiText();
	const index = Math.max(0, level ? levels.indexOf(level) : 0);
	const lastIndex = useRef(index);
	useLayoutEffect(() => { lastIndex.current = index; });
	const current = levels[index];
	if (!current) return null;
	const locked = disabled || levels.length === 1;
	const label = thinkingLabel(text, current);

	function select(next: number) {
		const value = levels[next];
		if (locked || !value || next === lastIndex.current) return;
		lastIndex.current = next;
		onChange(value);
	}

	return <section className="scribe-thinking-card-slider" aria-label={text.thinkingLevel}
		data-at-start={levels.length > 1 && index === 0 ? '' : undefined}
		style={{ '--scribe-level-progress': levels.length > 1 ? index / (levels.length - 1) : 0.5 } as CSSProperties}>
		<div className="scribe-thinking-caption"><span>{text.thinkingLevel}</span>
			<strong key={label} onPointerEnter={({ currentTarget }) => updateOverflowTitle(currentTarget, currentTarget, setTooltip)}>{label}</strong>
		</div>
		<DiscreteSlider dir="ltr" max={levels.length} value={index + 1} disabled={locked} ticks={levels}
			aria-label={text.thinkingLevel} aria-valuetext={label}
			onChange={({ currentTarget }) => select(currentTarget.valueAsNumber - 1)}
			onKeyDown={(event) => {
				// Enter on a native range can implicitly submit the chat form.
				if (['Enter', 'ArrowUp', 'ArrowDown', 'PageUp', 'PageDown'].includes(event.key)
					|| (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key) && isImeComposing(event.nativeEvent))) {
					event.preventDefault();
				}
			}} />
	</section>;
}

import { useId, type ComponentPropsWithRef } from 'react';
import { Button } from './Button';
import { IconButton } from './IconButton';

/** 已选的起止日期（YYYY-MM-DD）；两端相同表示单日。 */
export interface CalendarDayRange { start?: string; end?: string }

export interface CalendarProps extends Omit<ComponentPropsWithRef<'div'>, 'onChange' | 'onSelect'> {
	/** 正在显示的年月；month 从 0 开始。 */
	year: number;
	month: number;
	/** 月标题。 */
	label: string;
	/** 七个星期标签，周日在前。 */
	weekdays: readonly string[];
	previousLabel: string;
	nextLabel: string;
	/** 每个日期的完整读法，用作格子的无障碍名称。 */
	dayLabel: (day: string) => string;
	value?: CalendarDayRange;
	/** 可选日期的范围，两端都包含。 */
	min?: string;
	max?: string;
	onMonthChange?: (year: number, month: number) => void;
	onSelect?: (day: string) => void;
}

function dayKey(year: number, month: number, date: number): string {
	return `${year}-${String(month + 1).padStart(2, '0')}-${String(date).padStart(2, '0')}`;
}

/** 固定画六行，月份切换时高度不变。 */
function monthCells(year: number, month: number): Date[] {
	const offset = new Date(year, month, 1).getDay();
	return Array.from({ length: 42 }, (_, index) => new Date(year, month, index - offset + 1));
}

export function Calendar({ year, month, label, weekdays, previousLabel, nextLabel, dayLabel, value, min, max,
	onMonthChange, onSelect, className, ...props }: CalendarProps) {
	const titleId = useId();
	const move = (step: number) => {
		const next = new Date(year, month + step, 1);
		onMonthChange?.(next.getFullYear(), next.getMonth());
	};
	const selectable = (day: string) => (min === undefined || day >= min) && (max === undefined || day <= max);
	return <div {...props} className={className ? 'scribe-ui-calendar ' + className : 'scribe-ui-calendar'}>
		<div className="scribe-ui-calendar-header">
			<IconButton icon="chevron-left" aria-label={previousLabel} size="sm" disabled={min !== undefined && min >= dayKey(year, month, 1)}
				onClick={() => move(-1)} />
			<div id={titleId} className="scribe-ui-calendar-label" aria-live="polite">{label}</div>
			<IconButton icon="chevron-right" aria-label={nextLabel} size="sm" disabled={max !== undefined && max <= dayKey(year, month, new Date(year, month + 1, 0).getDate())}
				onClick={() => move(1)} />
		</div>
		<div className="scribe-ui-calendar-weekdays" aria-hidden="true">{weekdays.map((day, index) => <span key={index}>{day}</span>)}</div>
		<div className="scribe-ui-calendar-grid" role="group" aria-labelledby={titleId}>
			{monthCells(year, month).map((date) => {
				const day = dayKey(date.getFullYear(), date.getMonth(), date.getDate());
				const edge = value?.start === day || value?.end === day;
				const inside = value?.start !== undefined && value?.end !== undefined && day > value.start && day < value.end;
				return <Button key={day} size="md" variant="ghost" className="scribe-ui-calendar-day" aria-label={dayLabel(day)}
					data-outside={date.getMonth() !== month ? '' : undefined} data-inside={inside ? '' : undefined}
					aria-pressed={edge ? true : undefined} disabled={!selectable(day)} onClick={() => onSelect?.(day)}>{date.getDate()}</Button>;
			})}
		</div>
	</div>;
}

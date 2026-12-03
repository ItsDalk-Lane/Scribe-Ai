import { useState, type KeyboardEvent, type ReactNode } from 'react';
import { resolveUsageRange, type UsagePreset, type UsageRangeState } from '../../orchestration/usageRange';
import { usageDayKey, usageDayTime } from '../../orchestration/usageStats';
import { Button } from '../../ui/Button';
import { Calendar } from '../../ui/Calendar';
import { Checkbox } from '../../ui/Checkbox';
import { Icon } from '../../ui/Icon';
import { Input } from '../../ui/Input';
import { Popover } from '../../ui/Popover';
import { isImeComposing } from '../composerKeyboard';
import { isClock, localTime } from './usageFormat';
import { useUsageLocale } from './usageLocale';
import type { UsageText } from './usageSettingsText';

interface Draft {
	preset: UsagePreset;
	startDate: string;
	startTime: string;
	endDate: string;
	endTime: string;
	followNow: boolean;
	/** 月历正在编辑的一端。 */
	focus: 'start' | 'end';
	year: number;
	month: number;
	invalid: 'start' | 'end' | undefined;
}

type QuickPreset = Exclude<UsagePreset, 'custom'>;
const presetOrder: readonly QuickPreset[] = ['today', '24h', '7d', '14d', '30d', 'all'];

function presetLabels(text: UsageText): Record<QuickPreset, string> {
	return { today: text.today, '24h': text.last24h, '7d': text.last7d, '14d': text.last14d, '30d': text.last30d, all: text.all };
}

/** 失焦或回车时才提交的文本时刻输入框。 */
function TimeField({ value, label, disabled, invalid, onActivate, onCommit }: {
	value: string; label: string; disabled?: boolean; invalid?: boolean; onActivate: () => void; onCommit: (value: string) => void;
}) {
	const [text, setText] = useState(value);
	const [seen, setSeen] = useState(value);
	// 预设或“跟随当前时刻”改了已提交的值时跟着更新。
	if (seen !== value) {
		setSeen(value);
		setText(value);
	}
	const commit = () => { if (text.trim() !== value) onCommit(text.trim()); };
	return <Input className="scribe-usage-time" aria-label={label} aria-invalid={invalid || undefined} placeholder="HH:MM" value={text} disabled={disabled}
		onChange={(event) => setText(event.currentTarget.value)} onBlur={commit} onFocus={onActivate}
		onKeyDown={(event: KeyboardEvent<HTMLInputElement>) => {
			if (event.key !== 'Enter' || isImeComposing(event.nativeEvent)) return;
			event.preventDefault();
			commit();
		}} />;
}

function DateTimeBox({ title, dateLabel, timeLabel, day, time, field, draft, onActivate, onTime }: {
	title: ReactNode; dateLabel: string; timeLabel: string; day: string; time: string; field: 'start' | 'end'; draft: Draft;
	onActivate: () => void; onTime: (value: string) => void;
}) {
	const { text, f } = useUsageLocale();
	const disabled = field === 'end' && draft.followNow;
	const active = draft.focus === field && !disabled;
	return <>
		<div className="scribe-usage-datetime" data-active={active ? '' : undefined} data-disabled={disabled ? '' : undefined}>
			<div className="scribe-usage-datetime-title">{title}</div>
			<div className="scribe-usage-datetime-row">
				<Button variant="ghost" size="sm" className="scribe-usage-datetime-day" aria-label={dateLabel} aria-pressed={active}
					disabled={disabled} onClick={onActivate}>{f.date(usageDayTime(day))}</Button>
				<TimeField value={time} label={timeLabel} disabled={disabled} invalid={draft.invalid === field} onActivate={onActivate} onCommit={onTime} />
				<Icon name="clock" className="scribe-usage-clock" />
			</div>
		</div>
		{draft.invalid === field && <div className="scribe-usage-time-error" role="alert">{text.timeInvalid}</div>}
	</>;
}

/** 第一行的日期与时间筛选：快捷范围点选即生效，起止时刻和月历在确定后生效。 */
export function UsageDateFilter({ range, firstAt, now, onChange }: {
	range: UsageRangeState; firstAt: number | undefined; now: number; onChange: (next: UsageRangeState) => void;
}) {
	const { text, f } = useUsageLocale();
	const [open, setOpen] = useState(false);
	const [saved, setSaved] = useState<Draft>();
	const labels = presetLabels(text);
	const sameDay = usageDayKey(range.start) === usageDayKey(range.end);
	const label = range.preset !== 'custom' ? labels[range.preset]
		: sameDay ? f.date(range.start) : `${f.date(range.start)} – ${f.date(range.end)}`;
	const today = usageDayKey(now);
	const first = firstAt === undefined ? undefined : usageDayKey(firstAt);

	const draftFrom = (current: UsageRangeState): Draft => {
		const window = resolveUsageRange(current, now, firstAt);
		const start = new Date(window.start);
		return { preset: current.preset, startDate: usageDayKey(window.start), startTime: f.time(window.start),
			endDate: usageDayKey(window.end), endTime: f.time(window.end), followNow: current.followNow,
			focus: 'start', year: start.getFullYear(), month: start.getMonth(), invalid: undefined };
	};
	// 弹窗打开后才用到草稿；每次打开都从当前筛选重新开始。
	const draft = saved ?? draftFrom(range);
	const edit = (change: (draft: Draft) => Draft) => setSaved((current) => current && change(current));
	const choose = (preset: QuickPreset) => {
		const window = resolveUsageRange({ preset, start: 0, end: 0, followNow: false }, now, firstAt);
		onChange({ preset, start: window.start, end: window.end, followNow: false });
		setOpen(false);
	};
	const confirm = () => {
		const start = localTime(draft.startDate, draft.startTime);
		if (start === undefined) return;
		onChange({ preset: draft.preset, start, end: draft.followNow ? now : localTime(draft.endDate, draft.endTime) ?? now, followNow: draft.followNow });
		setOpen(false);
	};
	const pick = (day: string) => edit((current) => {
		const next = { ...current, preset: 'custom' as const };
		// 先选开始日期；开始晚于结束时把结束带过去，或者把点选的日期当作更早的开始。
		if (current.focus === 'start') {
			next.startDate = day;
			if (day > current.endDate) next.endDate = day;
			if (!current.followNow) next.focus = 'end';
		} else if (day < current.startDate) {
			next.endDate = current.startDate;
			next.startDate = day;
			next.focus = 'start';
		} else {
			next.endDate = day;
			next.focus = 'start';
		}
		return next;
	});
	const setTime = (field: 'start' | 'end', value: string) => edit((current) => {
		if (!isClock(value)) return { ...current, invalid: field };
		const clock = value.padStart(5, '0');
		return { ...current, preset: 'custom', invalid: undefined, ...(field === 'start' ? { startTime: clock } : { endTime: clock }) };
	});

	return <Popover trigger={<Button className="scribe-usage-filter" aria-label={`${text.dateTrigger}: ${label}`}>
			<Icon name="calendar" />
			<span className="scribe-usage-filter-label">{label}</span>
			<Icon name="chevron-down" className="scribe-usage-chevron" />
		</Button>}
		open={open} onOpenChange={(next) => { if (next) setSaved(draftFrom(range)); setOpen(next); }}
		side="bottom" align="start" sideOffset={6} className="scribe-usage-date-popover" aria-label={text.dateDialog}>
		<div className="scribe-usage-presets" role="group" aria-label={text.quickRanges}>
			{presetOrder.map((preset) => <Button key={preset} size="sm" className="scribe-usage-preset" aria-pressed={draft.preset === preset}
				onClick={() => choose(preset)}>{labels[preset]}</Button>)}
		</div>
		<div className="scribe-usage-date-body">
			<div className="scribe-usage-date-side">
				<div className="scribe-usage-date-hint">{text.datesAndTimes}</div>
				<DateTimeBox title={text.start} dateLabel={text.startDate} timeLabel={text.startTime} field="start" draft={draft}
					day={draft.startDate} time={draft.startTime} onActivate={() => edit((current) => ({ ...current, focus: 'start' }))}
					onTime={(value) => setTime('start', value)} />
				<DateTimeBox title={text.end} dateLabel={text.endDate} timeLabel={text.endTime} field="end" draft={draft}
					day={draft.endDate} time={draft.endTime} onActivate={() => edit((current) => ({ ...current, focus: 'end' }))}
					onTime={(value) => setTime('end', value)} />
				<label className="scribe-usage-follow">
					<Checkbox checked={draft.followNow} onChange={(event) => edit((current) => ({ ...current, preset: 'custom',
						followNow: event.currentTarget.checked,
						...(event.currentTarget.checked && { endDate: today, endTime: f.time(now), focus: 'start' }) }))} />
					{text.followNow}
				</label>
				<div className="scribe-usage-date-actions">
					<Button variant="ghost" className="scribe-usage-cancel" onClick={() => setOpen(false)}>{text.cancel}</Button>
					<Button variant="primary" className="scribe-usage-confirm" onClick={confirm}>{text.apply}</Button>
				</div>
			</div>
			<div className="scribe-usage-calendar">
				<Calendar year={draft.year} month={draft.month} label={f.month(new Date(draft.year, draft.month, 1).getTime())}
					weekdays={text.weekdayMarks} previousLabel={text.previousMonth} nextLabel={text.nextMonth}
					dayLabel={(day) => f.weekday(usageDayTime(day))} value={{ start: draft.startDate, end: draft.endDate }}
					min={first} max={today} onMonthChange={(year, month) => edit((current) => ({ ...current, year, month }))} onSelect={pick} />
			</div>
		</div>
	</Popover>;
}

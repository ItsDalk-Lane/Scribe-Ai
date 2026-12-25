import { useEffect, useId, useState, type ReactNode } from 'react';
import { Button } from '../../ui/Button';
import { Input } from '../../ui/Input';
import { Switch } from '../../ui/Switch';
import { ui } from './SettingsData';

export function SettingRow({ title, note, children }: { title: string; note?: ReactNode; children: ReactNode }) {
	return <div className="setting-item smv2-setting">
		<div className="setting-item-info">
			<div className="setting-item-name">{title}</div>
			{note && <div className="setting-item-description">{note}</div>}
		</div>
		<div className="setting-item-control">{children}</div>
	</div>;
}

export function SettingSwitch({ title, note, checked, disabled, onChange }: {
	title: string; note?: ReactNode; checked: boolean; disabled: boolean; onChange: (checked: boolean) => void;
}) {
	return <SettingRow title={title} note={note}>
		<Switch aria-label={title} checked={checked} disabled={disabled} onCheckedChange={onChange} />
	</SettingRow>;
}

export function Section({ title, summary, children, expanded }: {
	title: string; summary?: ReactNode; children: ReactNode; expanded?: boolean;
}) {
	const [open, setOpen] = useState(Boolean(expanded));
	return <details className="smv2-section" open={open} onToggle={event => setOpen(event.currentTarget.open)}>
		<summary><strong>{title}</strong>{summary && <span>{summary}</span>}</summary>
		<div className="smv2-section-body">{children}</div>
	</details>;
}

export function ConfirmAction({ label, question, disabled, onAccept, danger, primary }: {
	label: string; question: string; disabled: boolean; onAccept: () => void; danger?: boolean; primary?: boolean;
}) {
	const [armed, setArmed] = useState<{ question: string; label: string; accept: () => void }>();
	const id = useId();
	useEffect(() => {
		if (armed && (disabled || armed.question !== question || armed.label !== label)) setArmed(undefined);
	}, [disabled, armed, label, question]);
	if (!armed || armed.question !== question || armed.label !== label || disabled) {
		return <Button disabled={disabled} variant={primary ? 'primary' : 'default'}
			onClick={() => setArmed({ question, label, accept: onAccept })}>{label}</Button>;
	}
	return <div className="smv2-confirm" role="group" aria-labelledby={id} onKeyDown={event => {
		if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); setArmed(undefined); }
	}}>
		<p id={id} role="alert">{armed.question}</p>
		<div className="smv2-actions">
			<Button autoFocus onClick={() => setArmed(undefined)}>{ui('Cancel', '取消', '取消')}</Button>
			<Button variant={danger ? 'danger' : 'primary'} onClick={() => {
				setArmed(undefined);
				armed.accept();
			}}>{ui('Confirm', '确认', '確認')} · {label}</Button>
		</div>
	</div>;
}

export interface NumberRange {
	min: number;
	max: number;
}

export function integer(raw: string, range: NumberRange): number | undefined {
	if (!/^\d+$/u.test(raw)) return;
	const number = Number(raw);
	return Number.isSafeInteger(number) && number >= range.min && number <= range.max ? number : undefined;
}

export function IntegerInput({ label, range, raw, onEdit, disabled, unit }: {
	label: string; range: NumberRange; raw: string; onEdit: (text: string) => void; disabled: boolean; unit?: string;
}) {
	const hint = useId();
	const invalid = integer(raw, range) === undefined;
	const bounds = range.min.toLocaleString() + ' – ' + range.max.toLocaleString();
	return <label className="smv2-integer">
		<span>{label}</span>
		<div className="smv2-value">
			<Input type="text" inputMode="numeric" aria-label={label} aria-invalid={invalid} aria-describedby={hint}
				disabled={disabled} value={raw} onChange={event => onEdit(event.currentTarget.value)} />
			{unit && <span>{unit}</span>}
		</div>
		<small id={hint} role={invalid ? 'alert' : undefined}>
			{invalid ? ui('Enter an integer in this range', '请输入范围内整数', '請輸入範圍內整數') + ' · ' : ''}{bounds}
		</small>
	</label>;
}

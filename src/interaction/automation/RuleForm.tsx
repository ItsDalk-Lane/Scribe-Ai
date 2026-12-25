import { updateDisclosure } from '../../ui/Disclosure';
import { useEffect, useId, useState, type ReactNode } from 'react';
import type { AutomationRule, IdleRule, RuleIssue, Schedule } from '../../orchestration/automation/rules';
import { frequencies, newRule } from '../../orchestration/automation/rules';
import { hookActions, hookDefaults, hookHourlyLimit, hookTriggers, hookUsesPrompt, newHook, type LifecycleHook } from '../../orchestration/automation/hookRules';
import type { ConversationSummary } from '../../types';
import { Button } from '../../ui/Button';
import { FolderSuggest } from '../../ui/FolderSuggest';
import { Icon } from '../../ui/Icon';
import { Input } from '../../ui/Input';
import { Select, SelectOption } from '../../ui/Select';
import { Switch } from '../../ui/Switch';
import { Textarea } from '../../ui/Textarea';
import { tr } from '../locales/translate';
import { uiText } from '../uiText';
import { weekday, weekdays } from './presentation';
import { HookSkillPicker } from './HookSkillPicker';

type Option = { value: string; label: string; description?: string; icon?: string; disabled?: boolean };
export type ModelOption = Option & { model?: AutomationRule['model'] };
type Issue = RuleIssue | 'model' | 'title-required';
type FieldProps = { keyName: string; label: string; error?: Issue; onBlur?: () => void; wide?: boolean };

/** A settings row: label on the left, control on the right, errors and hints directly below. */
function Field({ keyName, label, error, onBlur, wide, children, hint, stacked }: FieldProps & {
	children: (attrs: { id: string; 'aria-invalid'?: true; 'aria-describedby'?: string }) => ReactNode; hint?: string; stacked?: boolean;
}) {
	const id = useId();
	const errorId = id + '-error';
	return <div className={stacked ? 'scribe-automation-setting is-stacked' : 'scribe-automation-setting'}
		{...(wide ? { 'data-wide-label': true } : {})} data-field={keyName} onBlur={event => {
			if (!event.currentTarget.contains(event.relatedTarget)) onBlur?.();
		}}>
		<label className="scribe-automation-setting-label" htmlFor={id}>{label}</label>
		<div className="scribe-automation-setting-value">
			{children({ id, 'aria-invalid': error ? true : undefined, 'aria-describedby': error ? errorId : undefined })}
		</div>
		{hint && <span className="scribe-automation-hint" data-hint>{hint}</span>}
		{error && <span id={errorId} className="scribe-automation-error" role="alert">
			<Icon name="circle-alert" /><span>{tr(error === 'title-required' ? 'automation-title-required' : `automation-${error}-error`)}</span>
		</span>}
	</div>;
}

function Choice({ options, value, onChange, placeholder, disabled, ...field }: FieldProps & {
	options: readonly Option[]; value: string | null; onChange: (value: string) => void; placeholder?: string; disabled?: boolean;
}) {
	return <Field {...field}>{attrs => <Select {...attrs} value={value} aria-label={field.label} placeholder={placeholder}
		className="scribe-ui-select-trigger scribe-automation-choice" popupClassName="scribe-automation-choice-popup"
		trigger={<Button variant="ghost" className="scribe-automation-choice-trigger">
			<span className="scribe-ui-select-value">{options.find(option => option.value === value)?.label ?? placeholder}</span>
			<Icon name="chevron-down" />
		</Button>} disabled={disabled} onValueChange={next => { if (next !== null) onChange(next); }}>
		{options.map(option => <SelectOption key={option.value} value={option.value} icon={option.icon}
			description={option.description} disabled={option.disabled}>{option.label}</SelectOption>)}
	</Select>}</Field>;
}

function StepperControl({ value, onChange, min, max, unit, disabled, label, input }: {
	value: number; onChange: (value: number) => void; min: number; max: number; unit?: string; disabled: boolean; label: string;
	input: { id: string; 'aria-invalid'?: true; 'aria-describedby'?: string };
}) {
	return <div className="scribe-automation-stepper">
		<Button size="sm" variant="ghost" className="scribe-ui-icon-button" aria-label={tr('automation-decrease', { label })}
			disabled={disabled || value <= min} onClick={() => onChange(Math.max(min, value - 1))}>−</Button>
		<Input {...input} size="sm" inputMode="numeric" value={value || ''} onChange={event => onChange(Number(event.target.value) || 0)} />
		<Button size="sm" variant="ghost" className="scribe-ui-icon-button" aria-label={tr('automation-increase', { label })}
			disabled={disabled || value >= max} onClick={() => onChange(Math.min(max, Math.max(min, value + 1)))}>+</Button>
		{unit && <span className="scribe-automation-unit">{unit}</span>}
	</div>;
}

function Stepper({ value, onChange, min, max, unit, disabled, ...field }: FieldProps & {
	value: number; onChange: (value: number) => void; min: number; max: number; unit?: string; disabled: boolean;
}) {
	return <Field {...field}>{attrs => <StepperControl value={value} onChange={onChange} min={min} max={max} unit={unit}
		disabled={disabled} label={field.label} input={attrs} />}</Field>;
}

function ScheduleFields({ schedule, update, fields, disabled }: {
	schedule: Schedule; update: (patch: Partial<Schedule>) => void; fields: (key: string, label: string) => FieldProps; disabled: boolean;
}) {
	const { frequency } = schedule;
	return <>
		<Choice {...fields('frequency', tr('automation-frequency'))} value={frequency} disabled={disabled}
			options={frequencies.map(value => ({ value, label: tr(`automation-frequency-${value}`) }))}
			onChange={value => { const frequency = frequencies.find(item => item === value); if (frequency) update({ frequency }); }} />
		{frequency === 'weekly' && <Field {...fields('weekdays', tr('automation-weekdays'))} stacked>{attrs =>
			<div className="scribe-automation-days" role="group" aria-label={tr('automation-weekdays')} aria-describedby={attrs['aria-describedby']}>
				{weekdays.map((day, index) => <Button key={day} id={index === 0 ? attrs.id : undefined} size="sm"
					variant="ghost" aria-invalid={index === 0 ? attrs['aria-invalid'] : undefined}
					aria-label={weekday(day, 'long')} aria-pressed={schedule.weekdays.includes(day)}
					onClick={() => update({ weekdays: weekdays.filter(value => value === day ? !schedule.weekdays.includes(value) : schedule.weekdays.includes(value)) })}>
					{weekday(day, 'narrow')}
				</Button>)}
			</div>}
		</Field>}
		{frequency === 'monthly' && <Stepper {...fields('monthDay', tr('automation-monthDay'))} min={1} max={31}
			value={schedule.monthDay} unit={tr('automation-day-unit')} disabled={disabled} onChange={monthDay => update({ monthDay })} />}
		{frequency === 'interval' && <Field {...fields('every', tr('automation-every'))}>{attrs =>
			<div className="scribe-automation-inline">
				<StepperControl value={schedule.every} min={schedule.unit === 'minute' ? 5 : 1} max={999}
					disabled={disabled} label={tr('automation-every')} input={attrs} onChange={every => update({ every })} />
				<Select value={schedule.unit} aria-label={tr('automation-unit')} disabled={disabled} sideOffset={4}
					className="scribe-ui-select-trigger scribe-automation-choice" trigger={<Button variant="ghost" className="scribe-automation-choice-trigger">
						<span className="scribe-ui-select-value">{tr(`automation-${schedule.unit}`)}</span><Icon name="chevron-down" />
					</Button>} onValueChange={value => update({ unit: value === 'minute' ? 'minute' : 'hour' })}>
					<SelectOption value="minute">{tr('automation-minute')}</SelectOption>
					<SelectOption value="hour">{tr('automation-hour')}</SelectOption>
				</Select>
			</div>}
		</Field>}
		{frequency === 'once' && <Field {...fields('date', tr('automation-date'))}>{attrs =>
			<Input {...attrs} type="date" value={schedule.date} onChange={event => update({ date: event.target.value })} />}
		</Field>}
		{frequency !== 'custom' && frequency !== 'interval' && <Field {...fields('time', tr('automation-time'))}>{attrs =>
			<Input {...attrs} type="time" value={schedule.time} onChange={event => update({ time: event.target.value })} />}
		</Field>}
		{frequency === 'custom' && <Field {...fields('expression', tr('automation-expression'))} stacked hint={tr('automation-expression-help')}>{attrs =>
			<Textarea {...attrs} rows={2} value={schedule.expression} onChange={event => update({ expression: event.target.value })} />}
		</Field>}
	</>;
}

function IdleFields({ idle, update, fields, disabled }: {
	idle: IdleRule; update: (patch: Partial<IdleRule>) => void; fields: (key: string, label: string) => FieldProps; disabled: boolean;
}) {
	return <>
		<Stepper {...fields('idleMinutes', tr('automation-idleMinutes'))} min={1} max={1440} unit={tr('automation-minute')}
			value={idle.minutes} disabled={disabled} onChange={minutes => update({ minutes })} />
		<Field {...fields('limit-window', tr('automation-limit-window'))} wide>{attrs =>
			<Switch {...attrs} aria-label={tr('automation-limit-window')} checked={idle.window} onCheckedChange={window => update({ window })} />}
		</Field>
		{idle.window && <Field {...fields('window', tr('automation-window'))} hint={tr('automation-window-help')}>{attrs =>
			<div className="scribe-automation-inline">
				<Input {...attrs} type="time" aria-label={tr('automation-window-start')} value={idle.start} onChange={event => update({ start: event.target.value })} />
				<span className="scribe-automation-unit">{tr('automation-window-to')}</span>
				<Input type="time" aria-label={tr('automation-window-end')} value={idle.end} onChange={event => update({ end: event.target.value })} />
			</div>}
		</Field>}
		<Choice {...fields('idle-repeat', tr('automation-idle-repeat'))} value={idle.repeat} disabled={disabled}
			options={[{ value: 'once', label: tr('automation-frequency-once') }, { value: 'daily', label: tr('automation-idle-daily') }]}
			onChange={repeat => update({ repeat: repeat === 'daily' ? 'daily' : 'once' })} />
		<p className="scribe-automation-group-note">{tr('automation-idle-rule-help')}</p>
	</>;
}

export function RuleForm({ rule, disabled, update, touch, issues, models, modelValue, conversations, folders = [], preview,
	commands = [], skills = [], filterText = '', onFilterChange, showHookAdvanced }: {
	rule: AutomationRule; disabled: boolean; update: (next: AutomationRule) => void;
	touch: (key: string) => void; issues: Partial<Record<string, Issue>>; models: ModelOption[]; modelValue: string;
	conversations: ConversationSummary[]; folders?: string[]; preview?: string;
	commands?: Option[]; skills?: Option[]; filterText?: string; onFilterChange?: (value: string) => void; showHookAdvanced?: number;
}) {
	const text = uiText();
	const isHook = rule.kind === 'note' || rule.kind === 'hook';
	const [advanced, setAdvanced] = useState(!isHook);
	useEffect(() => { if (showHookAdvanced) setAdvanced(true); }, [showHookAdvanced]);
	const hook = rule.kind === 'hook' ? rule.hook : rule.kind === 'note' ? { ...newHook(), folder: rule.folder } : undefined;
	const fileTrigger = hook && hook.trigger !== 'agent-turn-ended';
	function updateHook(next: Partial<LifecycleHook>) {
		if (rule.kind === 'hook') update({ ...rule, hook: { ...rule.hook, ...next } });
		if (rule.kind === 'note') update({ ...newRule('hook'), title: rule.title, prompt: rule.prompt, model: rule.model,
			hook: { ...newHook(), folder: rule.folder, ...next } });
	}
	const fields = (keyName: string, label: string): FieldProps => ({ keyName, label, error: issues[keyName], onBlur: () => touch(keyName) });
	const numericFields = [
		['debounceMs', 'hook-debounce', hookDefaults.debounceMs, 0], ['cooldownMs', 'hook-cooldown', hookDefaults.cooldownMs, 0],
		['maxRunsPerHour', 'hook-hourly', hook ? hookHourlyLimit(hook) : 0, 0],
		['maxIterations', 'hook-iterations', hookDefaults.maxIterations, 1],
	] as const;
	const conversationChoices: Option[] = conversations.map(row => ({ value: row.id, label: row.title }));
	if (rule.conversationId && !conversationChoices.some(item => item.value === rule.conversationId)) {
		conversationChoices.unshift({ value: rule.conversationId, label: tr('automation-conversation-unavailable'), disabled: true });
	}
	const promptField = <Field {...fields('prompt', tr('description'))} stacked
		hint={rule.kind === 'hook' ? `${tr('automation-hook-vars')} ${fileTrigger ? '{{filePath}}, {{fileName}}, {{oldPath}}, {{trigger}}'
			: '{{turnOutcome}}, {{turnCount}}, {{toolCallCount}}, {{sessionTitle}}, {{userMessage}}, {{trigger}}'}` : undefined}>{attrs =>
		<Textarea {...attrs} className="scribe-automation-editor-description" rows={5} value={rule.prompt}
			placeholder={tr('automation-prompt-placeholder')} onChange={event => update({ ...rule, prompt: event.target.value })} />}
	</Field>;
	const triggerChoices: Option[] = hookTriggers.map(value => ({ value, label: tr(`automation-hook-${value}`) }));
	if (rule.kind === 'note') triggerChoices.unshift({ value: 'legacy-summary', label: tr('automation-hook-legacy-trigger') });
	const timeTitle = tr(isHook ? 'automation-hook-trigger' : rule.kind === 'scheduled' ? 'automation-schedule' : 'automation-idle-rule');
	return <fieldset className="scribe-automation-form" disabled={disabled}>
		<Field {...fields('title', tr('name'))} stacked>{attrs =>
			<Input {...attrs} className="scribe-automation-editor-name" value={rule.title} placeholder={tr('automation-title-placeholder')}
				onChange={event => update({ ...rule, title: event.target.value })} />}
		</Field>
		{!isHook && promptField}
		<div className="scribe-automation-group" role="group" aria-label={timeTitle}>
			{rule.kind === 'scheduled'
				? <ScheduleFields schedule={rule.schedule} fields={fields} disabled={disabled}
					update={patch => update({ ...rule, schedule: { ...rule.schedule, ...patch } })} />
				: rule.kind === 'idle' ? <IdleFields idle={rule.idle} fields={fields} disabled={disabled}
					update={patch => update({ ...rule, idle: { ...rule.idle, ...patch } })} /> : hook && <>
					<Choice {...fields('hook-trigger', tr('automation-hook-trigger'))} value={rule.kind === 'note' ? 'legacy-summary' : hook.trigger}
						disabled={disabled} options={triggerChoices}
						onChange={value => {
							const trigger = hookTriggers.find(item => item === value);
							if (!trigger || rule.kind === 'hook' && trigger === hook.trigger) return;
							const patch = trigger === 'agent-turn-ended' && !['agent-task', 'command'].includes(hook.action) ? { action: 'agent-task' as const } : {};
							updateHook({ trigger, ...patch });
						}} />
					{rule.kind === 'note' && <p className="scribe-automation-group-note">{tr('automation-hook-legacy')}</p>}
					{fileTrigger && <Field {...fields('folder', tr('automation-folder'))} hint={rule.kind === 'hook' ? tr('automation-hook-folder-help') : undefined}>{attrs =>
						<FolderSuggest {...attrs} folders={folders} value={hook.folder ?? ''}
							onChange={folder => rule.kind === 'note' ? update({ ...rule, folder }) : updateHook({ folder: folder || undefined })} />}
					</Field>}
					<Choice {...fields('hook-action', tr('automation-hook-action'))} value={hook.action} disabled={disabled}
						options={hookActions.filter(value => fileTrigger || value === 'agent-task' || value === 'command')
							.map(value => ({ value, label: tr(`automation-hook-${value}`) }))}
						onChange={value => { const action = hookActions.find(item => item === value); if (action && action !== hook.action) updateHook({ action }); }} />
					{hook.action === 'command' && (commands.length ? <Choice {...fields('hook-command', tr('automation-hook-command-id'))}
						value={hook.commandId ?? null} placeholder={tr('automation-hook-command-placeholder')} disabled={disabled}
						options={commands.some(item => item.value === hook.commandId) || !hook.commandId ? commands
							: [{ value: hook.commandId, label: hook.commandId, disabled: true }, ...commands]}
						onChange={commandId => updateHook({ commandId })} /> : <Field {...fields('hook-command', tr('automation-hook-command-id'))}>{attrs =>
						<Input {...attrs} value={hook.commandId ?? ''} onChange={event => updateHook({ commandId: event.target.value.trim() })} />}
					</Field>)}
					{hook.action === 'command' && fileTrigger && <Field {...fields('focus-file', tr('automation-hook-focus'))} wide>{attrs =>
						<Switch {...attrs} checked={hook.focusFile ?? false} onCheckedChange={focusFile => updateHook({ focusFile })} />}
					</Field>}
				</>}
		</div>
		{hook && (rule.kind === 'note' || hookUsesPrompt(hook.action)) && promptField}
		{preview && <p className="scribe-automation-preview"><Icon name={rule.kind === 'scheduled' ? 'calendar' : 'coffee'} /><span>{preview}</span></p>}
		<section className="scribe-automation-advanced" aria-label={tr('automation-advanced')}>
			<Button variant="ghost" className="scribe-automation-advanced-toggle" aria-expanded={advanced}
				onClick={event => updateDisclosure(event.currentTarget, () => setAdvanced(value => !value))}>
				<span>{tr('automation-advanced')}</span><Icon name={advanced ? 'chevron-up' : 'chevron-down'} />
			</Button>
			{advanced && <div className="scribe-automation-group" role="group" aria-label={tr('automation-runtime')}>
				{rule.kind === 'hook' && <>
					{fileTrigger && <>
						<Field {...fields('hook-glob', tr('automation-hook-glob'))}>{attrs =>
							<Input {...attrs} value={rule.hook.pathGlob ?? ''} placeholder="Daily/**" onChange={event => updateHook({ pathGlob: event.target.value || undefined })} />}
						</Field>
						<Field {...fields('hook-filter', tr('automation-hook-filter'))} hint={tr('automation-hook-filter-help')} stacked>{attrs =>
							<Textarea {...attrs} rows={3} value={filterText} placeholder={'type: meeting'} onChange={event => onFilterChange?.(event.target.value)} />}
						</Field>
					</>}
					{numericFields.filter(([key]) => key !== 'maxIterations' || rule.hook.action === 'agent-task').map(([key, label, baseline, min]) =>
						<Field key={key} {...fields(label, tr(`automation-${label}`))}>{attrs =>
							<Input {...attrs} type="number" min={min} step={1} placeholder={String(baseline)} value={rule.hook[key] ?? ''}
								onChange={event => updateHook({ [key]: event.target.value === '' && !event.target.validity.badInput
									? undefined : event.target.valueAsNumber })} />}
						</Field>)}
					{rule.hook.action === 'agent-task' && <>
						<Field {...fields('hook-output', tr('automation-hook-output'))} stacked
							hint={tr('automation-hook-output-help') + (fileTrigger ? ' {slug}, {date}, {fileName}' : ' {slug}, {date}')}>{attrs =>
							<Input {...attrs} value={rule.hook.outputPath ?? ''} onChange={event => updateHook({ outputPath: event.target.value || undefined })} />}
						</Field>
						{skills.length > 0 && <Field {...fields('hook-skills', tr('automation-hook-skills'))} stacked>{attrs =>
							<HookSkillPicker id={attrs.id} options={skills} value={rule.hook.skillIds ?? []} disabled={disabled}
								onChange={skillIds => updateHook({ skillIds: skillIds.length ? skillIds : undefined })} />}
						</Field>}
					</>}
				</>}
				{rule.kind === 'scheduled' && <Choice {...fields('zone', tr('automation-zone'))} value={rule.schedule.zone} disabled={disabled}
					options={[{ value: 'system', label: tr('automation-system-zone', { zone: Intl.DateTimeFormat().resolvedOptions().timeZone }) },
						{ value: 'UTC', label: 'UTC' }]}
					onChange={zone => update({ ...rule, schedule: { ...rule.schedule, zone: zone === 'UTC' ? 'UTC' : 'system' } })} />}
				{!isHook && <Choice {...fields('target', tr('automation-target'))} value={rule.target} disabled={disabled}
					options={(['new', 'reuse', 'conversation'] as const).map(value => ({ value, label: tr(`automation-target-${value}`),
						description: tr(`automation-target-${value}-help`) }))}
					onChange={target => { if (target === 'new' || target === 'reuse' || target === 'conversation') update({ ...rule, target }); }} />}
				{!isHook && rule.target === 'conversation' && <Choice {...fields('conversation', tr('automation-conversation'))} value={rule.conversationId ?? null}
					placeholder={tr('automation-conversation-select')} disabled={disabled} options={conversationChoices}
					onChange={conversationId => update({ ...rule, conversationId })} />}
				{(!isHook || hook?.action === 'agent-task') && <Choice {...fields('mode', tr('automation-mode'))} value={rule.mode} disabled={disabled}
					options={[
						{ value: 'auto-review', label: text.chatModeAutoReview, description: text.chatModeAutoReviewDescription, icon: 'shield-check' },
						{ value: 'full-access', label: text.chatModeFullAccess, description: text.chatModeFullAccessDescription, icon: 'shield-alert' },
					]} onChange={mode => update({ ...rule, mode: mode === 'full-access' ? 'full-access' : 'auto-review' })} />}
				{hook?.action !== 'command' && <Choice {...fields('model', tr('model'))} value={modelValue} disabled={disabled} options={models}
					onChange={value => update({ ...rule, model: models.find(option => option.value === value)?.model })} />}
			</div>}
		</section>
	</fieldset>;
}

import { inIdleWindow, localDay, minute, newRule, type Schedule } from '../../orchestration/automation/rules';
import { automationRunning, idleWait, type AutomationRun, type AutomationService, type AutomationTask } from '../../orchestration/automation/service';
import { tr } from '../locales/translate';
import { uiLanguage } from '../uiLanguage';

export const kindIcon = { scheduled: 'alarm-clock', idle: 'coffee', note: 'webhook', hook: 'webhook' };
export const weekdays = [1, 2, 3, 4, 5, 6, 0];
export const weekday = (day: number, width: 'narrow' | 'long') =>
	new Intl.DateTimeFormat(uiLanguage(), { weekday: width, timeZone: 'UTC' }).format(Date.UTC(2026, 0, 4 + day));

export function dayLabel(at: number, now: number, zone: Schedule['zone'] = 'system') {
	const timeZone = zone === 'UTC' ? 'UTC' : undefined;
	const day = (value: number) => timeZone ? new Date(value).toISOString().slice(0, 10) : localDay(value);
	const shifted = (days: number) => {
		const date = new Date(now);
		if (timeZone) date.setUTCDate(date.getUTCDate() + days);
		else date.setDate(date.getDate() + days);
		return day(+date);
	};
	const key = day(at);
	let label: string;
	if (key === day(now)) label = tr('automation-today');
	else if (key === shifted(1)) label = tr('automation-tomorrow');
	else if (key === shifted(2)) label = tr('automation-next-day');
	else if (key === shifted(-1)) label = tr('automation-yesterday');
	else if (Math.abs(at - now) < 6 * 24 * 60 * minute) {
		label = new Intl.DateTimeFormat(uiLanguage(), { timeZone, weekday: 'short' }).format(at);
	} else {
		label = new Intl.DateTimeFormat(uiLanguage(), { timeZone, month: 'long', day: 'numeric',
			year: new Date(at).getFullYear() === new Date(now).getFullYear() ? undefined : 'numeric' }).format(at);
	}
	return label;
}

export function dateTime(at: number, now: number, zone: Schedule['zone'] = 'system') {
	return dayLabel(at, now, zone) + ' ' + timeOfDay(at, zone === 'UTC' ? 'UTC' : undefined);
}

export function timeUntil(at: number, now: number) {
	const minutes = Math.max(1, Math.round((at - now) / minute));
	if (at <= now) return tr('automation-due');
	if (minutes < 60) return tr('automation-until-minutes', { count: minutes });
	const hours = Math.round(minutes / 60);
	return hours < 48 ? tr('automation-until-hours', { count: hours }) : tr('automation-until-days', { count: Math.round(hours / 24) });
}

export const timeOfDay = (at: number, timeZone?: 'UTC') =>
	new Intl.DateTimeFormat(uiLanguage(), { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(at);

export function scheduleLabel(schedule: Schedule) {
	const { frequency, time } = schedule;
	switch (frequency) {
		case 'weekly': return tr('automation-rule-weekly', { days: schedule.weekdays.map(day => weekday(day, 'narrow')).join('、'), time });
		case 'monthly': return tr('automation-rule-monthly', { day: schedule.monthDay, time });
		case 'interval': return tr('automation-rule-interval', { count: schedule.every, unit: tr(`automation-${schedule.unit}`) });
		case 'once': return tr('automation-rule-once', { time: [schedule.date, time].filter(Boolean).join(' ') });
		case 'custom': return tr('automation-frequency-custom');
		default: return tr('automation-rule-at', { frequency: tr(`automation-frequency-${frequency}`), time });
	}
}

export function idleMessage(task: AutomationTask, state: ReturnType<AutomationService['snapshot']>) {
	if (task.rule.kind !== 'idle') return '';
	const { idle } = task.rule;
	switch (idleWait(task, state)) {
		case 'tomorrow': return tr('automation-idle-wait-tomorrow');
		case 'window': return tr('automation-idle-wait-window', { start: idle.start, end: idle.end });
		case 'input': return tr('automation-idle-wait-input', {
			elapsed: Math.max(0, Math.floor((state.now - state.lastInput) / minute)), required: idle.minutes,
		});
		case 'busy': return tr('automation-idle-wait-busy');
		default: return tr('automation-idle-wait-ready');
	}
}

export function runFailure(run: AutomationRun) {
	if (run.error) return run.error;
	if (run.failure === 'conversation') return tr('automation-conversation-unavailable');
	if (run.failure === 'interrupted') return tr('automation-run-interrupted');
	return tr('automation-run-failed');
}

export function taskSummary(task: AutomationTask, now: number, queue: AutomationTask[]) {
	const { rule, runs } = task;
	if (rule.kind === 'note') return [task.running ? tr('automation-running') : task.status === 'paused' ? tr('automation-paused') : tr('automation-note'), rule.folder].join(' · ');
	if (rule.kind === 'hook') return [automationRunning(task) ? tr('automation-running') : task.status === 'paused' ? tr('automation-paused') : undefined,
		tr(`automation-hook-${rule.hook.trigger}`), tr(`automation-hook-${rule.hook.action}`)].filter(Boolean).join(' · ');
	if (rule.kind === 'scheduled') {
		const label = rule.schedule.frequency === 'once' && task.nextAt !== undefined
			? tr('automation-rule-once', { time: dateTime(task.nextAt, now, rule.schedule.zone) }) : scheduleLabel(rule.schedule);
		if (task.running) return label + ' · ' + tr('automation-running');
		if (task.status === 'paused') return tr('automation-paused') + ' · ' + label;
		if (task.status === 'ended') return [tr('automation-ended'), runs[0] && tr('automation-last-run', {
			time: dateTime(runs[0].startedAt, now),
		})].filter(Boolean).join(' · ');
		return [label, task.nextAt !== undefined && tr('automation-next-short', { time: dateTime(task.nextAt, now, rule.schedule.zone) })]
			.filter(Boolean).join(' · ');
	}
	if (task.running) return tr('automation-running-time', { minutes: Math.max(1, Math.floor((now - task.running.startedAt) / minute)) });
	if (task.status === 'ended') return [
		task.cancelled ? tr('automation-queue-cancelled') : runs[0]?.ok ? tr('automation-run-completed') : tr('automation-run-failed'),
		task.endedAt !== undefined && dateTime(task.endedAt, now),
		!task.cancelled && runs[0] && !runs[0].ok && runFailure(runs[0]),
	].filter(Boolean).join(' · ');
	const ahead = queue.indexOf(task);
	const status = rule.idle.repeat === 'daily' ? runs[0] && runs[0].startedAt >= task.queuedAt && localDay(runs[0].startedAt) === localDay(now)
		? tr('automation-idle-wait-tomorrow') : tr('automation-idle-wait-today') : tr('automation-idle-queue');
	return status + ' · ' + (ahead > 0 ? tr('automation-idle-queue-ahead', { count: ahead }) : tr('automation-idle-queue-next'));
}

export function idleQueue(tasks: readonly AutomationTask[]) {
	return tasks.filter(task => task.rule.kind === 'idle' && task.status === 'active')
		.sort((a, b) => Number(!!b.running) - Number(!!a.running) || a.queuedAt - b.queuedAt);
}

export function nextIdleNotice(queue: AutomationTask[], now: number) {
	const waiting = queue.filter(task => !task.running);
	const eligible = waiting.filter(task => task.rule.kind === 'idle' && inIdleWindow(task.rule.idle, now)
		&& !(task.rule.idle.repeat === 'daily' && task.runs[0] && task.runs[0].startedAt >= task.queuedAt
			&& localDay(task.runs[0].startedAt) === localDay(now)));
	return eligible.reduce<AutomationTask | undefined>((soonest, task) => task.rule.kind === 'idle'
		&& (soonest?.rule.kind !== 'idle' || task.rule.idle.minutes < soonest.rule.idle.minutes) ? task : soonest, undefined) ?? waiting[0];
}

const templateKeys = ['daily', 'inbox', 'weekly', 'orphan', 'tag', 'todo'] as const;
const templateIcons = ['calendar-days', 'inbox', 'notebook-pen', 'link-2', 'hash', 'list-todo'];

export function templates() {
	return templateKeys.map((key, index) => {
		const rule = newRule(key === 'inbox' || key === 'tag' ? 'idle' : 'scheduled');
		rule.title = tr(`automation-template-${key}`);
		rule.prompt = tr(`automation-template-${key}-prompt`);
		if (rule.kind === 'idle' && key === 'inbox') rule.idle.repeat = 'daily';
		if (rule.kind === 'scheduled') {
			if (key === 'weekly') Object.assign(rule.schedule, { frequency: 'weekly', weekdays: [5], time: '17:00' });
			if (key === 'orphan') rule.schedule.frequency = 'monthly';
			if (key === 'todo') rule.schedule.time = '20:00';
		}
		const when = rule.kind === 'scheduled' ? scheduleLabel(rule.schedule) : tr('automation-idle') + ' · '
			+ tr(rule.idle.repeat === 'daily' ? 'automation-idle-daily' : 'automation-frequency-once');
		return { key, rule, when, icon: templateIcons[index]!, description: tr(`automation-template-${key}-desc`) };
	});
}

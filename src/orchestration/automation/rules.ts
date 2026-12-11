import { CronExpressionParser } from 'cron-parser';
import { RRule } from 'rrule';
import { isVisibleVaultRelativePath } from '../vaultPaths';
import type { ExecutionMode, RunContext } from '../../types';
import { hookRuleIssues, newHook, type LifecycleHook, type HookIssue } from './hookRules';

export const minute = 60_000;
export const frequencies = ['daily', 'workdays', 'weekly', 'monthly', 'interval', 'once', 'custom'] as const;

export interface Schedule {
	frequency: typeof frequencies[number];
	time: string;
	weekdays: number[];
	monthDay: number;
	every: number;
	unit: 'minute' | 'hour';
	date: string;
	expression: string;
	zone: 'system' | 'UTC';
}

export interface IdleRule {
	minutes: number;
	window: boolean;
	start: string;
	end: string;
	repeat: 'once' | 'daily';
}

export type AutomationRule = {
	title: string;
	prompt: string;
	target: 'new' | 'reuse' | 'conversation';
	conversationId?: string;
	mode: Exclude<ExecutionMode, 'ask'>;
	model?: RunContext['model'];
} & ({ kind: 'scheduled'; schedule: Schedule } | { kind: 'idle'; idle: IdleRule } | { kind: 'note'; folder: string } | { kind: 'hook'; hook: LifecycleHook });

export function newRule<K extends AutomationRule['kind']>(kind: K): Extract<AutomationRule, { kind: K }>;
export function newRule(kind: AutomationRule['kind']): AutomationRule {
	const common = { title: '', prompt: '', target: 'new', mode: 'auto-review' } as const;
	if (kind === 'note') return { ...common, kind, folder: '' };
	if (kind === 'hook') return { ...common, kind, hook: newHook() };
	return kind === 'scheduled'
		? { ...common, kind, schedule: { frequency: 'daily', time: '09:00', weekdays: [1, 2, 3, 4, 5], monthDay: 1,
			every: 2, unit: 'hour', date: '', expression: '', zone: 'system' } }
		: { ...common, kind, idle: { minutes: 10, window: false, start: '00:30', end: '08:30', repeat: 'once' } };
}

const validTime = (time: string) => /^(?:[01]\d|2[0-3]):[0-5]\d$/u.test(time);
const inRange = (value: number, min: number, max: number) => Number.isInteger(value) && value >= min && value <= max;

export function localDay(at: number): string {
	const date = new Date(at);
	return [date.getFullYear(), date.getMonth() + 1, date.getDate()].join('-');
}

export function inIdleWindow(rule: IdleRule, at: number): boolean {
	if (!rule.window) return true;
	const date = new Date(at);
	const minutes = date.getHours() * 60 + date.getMinutes();
	const from = Number(rule.start.slice(0, 2)) * 60 + Number(rule.start.slice(3));
	const to = Number(rule.end.slice(0, 2)) * 60 + Number(rule.end.slice(3));
	return from < to ? minutes >= from && minutes < to : minutes >= from || minutes < to;
}

function wallTime(date: Date, zone: Schedule['zone']): Date {
	return zone === 'UTC' ? date : new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate(), date.getHours(), date.getMinutes(), date.getSeconds()));
}

function fromWall(date: Date, zone: Schedule['zone']): number {
	return zone === 'UTC' ? +date : +new Date(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(),
		date.getUTCHours(), date.getUTCMinutes(), date.getUTCSeconds());
}

function onceTime(rule: Schedule): number | undefined {
	if (!/^\d{4}-\d{2}-\d{2}$/u.test(rule.date) || !validTime(rule.time)) return;
	const date = new Date(rule.date + 'T' + rule.time + ':00Z');
	if (!Number.isFinite(+date) || !date.toISOString().startsWith(rule.date + 'T')) return;
	const at = fromWall(date, rule.zone);
	return +wallTime(new Date(at), rule.zone) === +date ? at : undefined;
}

function cronExpression(rule: Schedule): string {
	if (rule.frequency === 'custom') {
		const expression = rule.expression.trim();
		if (expression.split(/\s+/u).length !== 5 || /\bH\b/iu.test(expression)) throw new Error('Expected a five-field cron expression');
		return expression;
	}
	if (!validTime(rule.time)) throw new Error('Invalid time');
	const [hour, min] = rule.time.split(':');
	const day = rule.frequency === 'monthly' ? rule.monthDay : '*';
	const weekday = rule.frequency === 'weekly' ? rule.weekdays.join(',') : rule.frequency === 'workdays' ? '1-5' : '*';
	return `${min} ${hour} ${day} * ${weekday}`;
}

function recurrence(rule: Schedule, anchor: number): RRule {
	if (!/^(?:RRULE:)?[^\r\n]{1,500}$/iu.test(rule.expression.trim())) throw new Error('Expected one RRULE');
	const expression = rule.expression.trim().toUpperCase().replace(/^RRULE:/u, '');
	if (!/(?:^|;)FREQ=/u.test(expression)) throw new Error('Missing FREQ');
	const options = RRule.parseString(expression);
	const seconds = Array.isArray(options.bysecond) ? options.bysecond : [options.bysecond ?? 0];
	if (options.freq === RRule.SECONDLY || seconds.some(second => second !== 0)
		|| (options.interval !== undefined && !inRange(options.interval, 1, 9999))
		|| (options.count != null && (!Number.isSafeInteger(options.count) || options.count < 1))) throw new Error('Invalid recurrence');
	const dtstart = wallTime(new Date((Math.floor(anchor / minute) + 1) * minute), rule.zone);
	const until = options.until && /(?:^|;)UNTIL=[^;]*Z(?:;|$)/u.test(expression) ? wallTime(options.until, rule.zone) : options.until;
	return new RRule({ ...options, dtstart, until });
}

/** The backwards lookup includes the current instant and is used only for a due task. */
export function occurrence(rule: Schedule, anchor: number, at: number, previous = false): number | undefined {
	if (rule.frequency === 'once') {
		const time = onceTime(rule);
		return time !== undefined && (previous ? time <= at : time > at) ? time : undefined;
	}
	if (rule.frequency === 'interval') {
		if (!inRange(rule.every, rule.unit === 'hour' ? 1 : 5, 999)) return;
		const period = rule.every * minute * (rule.unit === 'hour' ? 60 : 1);
		const step = Math.floor((at - anchor) / period) + (previous ? 0 : 1);
		return step >= 1 ? anchor + step * period : previous ? undefined : anchor + period;
	}
	const expression = rule.expression.trim();
	if (rule.frequency === 'custom' && /^(?:RRULE:|FREQ=)/iu.test(expression)) {
		const series = recurrence(rule, anchor);
		let date = wallTime(new Date(at), rule.zone);
		let inclusive = true;
		for (;;) {
			const point = previous ? series.before(date, inclusive) : series.after(date);
			if (!point) return;
			const time = fromWall(point, rule.zone);
			if (+wallTime(new Date(time), rule.zone) === +point && (previous ? time <= at : time > at)) return time;
			date = point;
			inclusive = false;
		}
	}
	const cron = CronExpressionParser.parse(cronExpression(rule), {
		currentDate: new Date(at + (previous ? 1 : 0)), tz: rule.zone === 'UTC' ? 'UTC' : Intl.DateTimeFormat().resolvedOptions().timeZone,
	});
	return (previous ? cron.hasPrev() : cron.hasNext()) ? +(previous ? cron.prev() : cron.next()).toDate() : undefined;
}

export type RuleIssue = 'title' | 'prompt' | 'time' | 'date' | 'past' | 'weekdays' | 'monthDay' | 'every' | 'expression'
	| 'idleMinutes' | 'window' | 'conversation' | 'folder' | HookIssue;

export function ruleIssues(rule: AutomationRule, now: number, checkSchedule = true): RuleIssue[] {
	const issues: RuleIssue[] = [];
	if (rule.kind === 'note' && !isVisibleVaultRelativePath(rule.folder)) issues.push('folder');
	if (!rule.title.trim() || [...rule.title.trim()].length > 120) issues.push('title');
	if (rule.kind === 'hook') return [...issues, ...hookRuleIssues(rule.hook, rule.prompt)];
	if (!rule.prompt.trim()) issues.push('prompt');
	if (rule.kind === 'scheduled' && checkSchedule) {
		const s = rule.schedule;
		if (s.frequency !== 'custom' && s.frequency !== 'interval' && !validTime(s.time)) issues.push('time');
		if (s.frequency === 'weekly' && (!s.weekdays.length || !s.weekdays.every(day => inRange(day, 0, 6)))) issues.push('weekdays');
		if (s.frequency === 'monthly' && !inRange(s.monthDay, 1, 31)) issues.push('monthDay');
		if (s.frequency === 'interval' && !inRange(s.every, s.unit === 'hour' ? 1 : 5, 999)) issues.push('every');
		if (s.frequency === 'once' && !issues.includes('time')) {
			const at = onceTime(s);
			if (at === undefined) issues.push('date');
			else if (at <= now) issues.push('past');
		}
		if (s.frequency === 'custom') {
			try { if (occurrence(s, now, now) === undefined) issues.push('expression'); }
			catch { issues.push('expression'); }
		}
	} else if (rule.kind === 'idle') {
		if (!inRange(rule.idle.minutes, 1, 1440)) issues.push('idleMinutes');
		if (rule.idle.window && (!validTime(rule.idle.start) || !validTime(rule.idle.end) || rule.idle.start === rule.idle.end)) issues.push('window');
	}
	if (rule.target === 'conversation' && !rule.conversationId) issues.push('conversation');
	return issues;
}

export function sameSchedule(previous: AutomationRule | undefined, next: AutomationRule): boolean {
	if (previous?.kind !== 'scheduled' || next.kind !== 'scheduled') return false;
	const a = previous.schedule, b = next.schedule;
	if (a.frequency !== b.frequency) return false;
	if (a.frequency === 'interval') return a.every === b.every && a.unit === b.unit;
	if (a.zone !== b.zone) return false;
	if (a.frequency === 'custom') return a.expression.trim() === b.expression.trim();
	return a.time === b.time
		&& (a.frequency !== 'once' || a.date === b.date)
		&& (a.frequency !== 'monthly' || a.monthDay === b.monthDay)
		&& (a.frequency !== 'weekly' || a.weekdays.join(',') === b.weekdays.join(','));
}

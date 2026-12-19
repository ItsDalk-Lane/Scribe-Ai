import { frequencies, newRule, ruleIssues, type AutomationRule } from '../orchestration/automation/rules';
import { hookActions, hookScalars, hookTriggers } from '../orchestration/automation/hookRules';
import type { SkillInfo, ToolContext, ToolModule } from '../types';
import { defineTool, omitUnsetOptions, textOutput, type InferSchema } from './defineTool';

const draftInput = {
	type: 'object',
	properties: {
		kind: { type: 'string', enum: ['scheduled', 'idle', 'hook'] },
		title: { type: 'string', maxLength: 120 }, prompt: { type: 'string' },
		folder: { type: 'string', description: 'Optional directory to watch, including subfolders.' },
		trigger: { type: 'string', enum: [...hookTriggers] },
		action: { type: 'string', enum: [...hookActions] },
		pathGlob: { type: 'string' },
		frontmatterFilter: { type: 'object', additionalProperties: { type: ['string', 'number', 'boolean', 'null'] } },
		commandId: { type: 'string' }, focusFile: { type: 'boolean' },
		debounceMs: { type: 'integer', minimum: 0 }, cooldownMs: { type: 'integer', minimum: 0 },
		maxRunsPerHour: { type: 'integer', minimum: 0 }, maxIterations: { type: 'integer', minimum: 1 },
		outputPath: { type: 'string' },
		skillNames: { type: 'array', items: { type: 'string' }, description: 'Skill names or full IDs explicitly chosen by the user for an agent task hook only.' },
		frequency: { type: 'string', enum: [...frequencies] },
		time: { type: 'string', description: '24-hour time (HH:mm).' },
		date: { type: 'string', description: 'Date for a one-time task (YYYY-MM-DD).' },
		weekdays: { type: 'array', items: { type: 'integer', minimum: 0, maximum: 6 }, description: 'Sunday is 0.' },
		monthDay: { type: 'integer', minimum: 1, maximum: 31 },
		every: { type: 'integer', minimum: 1, maximum: 999 },
		unit: { type: 'string', enum: ['minute', 'hour'] },
		expression: { type: 'string', description: 'One five-field cron expression or RRULE for a custom schedule.' },
		zone: { type: 'string', enum: ['system', 'UTC'] },
		idleMinutes: { type: 'integer', minimum: 1, maximum: 1440 },
		windowStart: { type: 'string', description: 'Optional start of the idle window (HH:mm).' },
		windowEnd: { type: 'string', description: 'Optional end of the idle window (HH:mm).' },
		repeat: { type: 'string', enum: ['once', 'daily'], description: 'Run once or at most once per day when idle.' },
	},
	required: ['kind', 'title'],
	additionalProperties: false,
} as const;

function canDraft(ctx: Pick<ToolContext, 'automationDraft' | 'sideChat' | 'subagentId'>): boolean {
	return ctx.automationDraft === true && !ctx.sideChat && !ctx.subagentId;
}

export function automationDraftTool(open: (rule: AutomationRule, signal: AbortSignal) => Promise<void>,
	listSkills: () => Promise<Pick<SkillInfo, 'id' | 'name' | 'displayName'>[]>): ToolModule {
	const tool = defineTool({
		name: 'DraftAutomation',
		description: 'Open an editable draft for a scheduled task, idle task or lifecycle hook only when the user explicitly requests automation. Confirm the trigger and action first. The user saves the draft and must enable saved hooks, which start paused.',
		inputSchema: draftInput,
		...textOutput,
		resultError: 'state',
		adaptLegacyInput(raw, fields) {
			const args = omitUnsetOptions(raw, fields);
			if (args.kind === 'note') args.kind = 'hook';
			return args;
		},
		isReadOnly: true,
		effects: ['user-interaction'],
		isVisible: canDraft,
		beforeValidate(ctx) {
			if (!canDraft(ctx)) throw new Error('Create automation drafts in a vault Agent chat.');
		},
		prepare(input, ctx) {
			const rule = parseDraft(input);
			return { async run() {
				ctx.signal.throwIfAborted();
				const names = input.skillNames;
				if (rule.kind === 'hook' && rule.hook.action === 'agent-task' && names?.length) {
					const skills = await listSkills();
					const ids = new Set<string>();
					for (const inputName of names) {
						if (!inputName.trim()) throw new Error('Specify the skill name.');
						const name = inputName.trim();
						const exact = skills.find(skill => skill.id === name);
						const matches = exact ? [exact] : skills.filter(skill => skill.name === name || skill.displayName === name);
						if (matches.length !== 1) throw new Error(matches.length ? `Multiple skills named "${name}" exist. Select a source in the form.` : `No skill named "${name}" is available for this hook.`);
						ids.add(matches[0]!.id);
					}
					rule.hook.skillIds = [...ids];
				}
				ctx.signal.throwIfAborted();
				await open(rule, ctx.signal);
				return rule.kind === 'hook' ? 'Lifecycle hook draft opened. The user can enable it after saving.' : 'Automation draft opened. It takes effect only after user review and saving.';
			} };
		},
	});
	return () => [{ ...tool }];
}

function parseDraft(value: InferSchema<typeof draftInput>): AutomationRule {
	const rule = newRule(value.kind);
	rule.title = value.title.trim();
	rule.prompt = value.prompt?.trim() ?? '';
	if (rule.kind === 'scheduled') {
		const s = rule.schedule;
		if (value.frequency) s.frequency = value.frequency;
		if (value.time !== undefined) s.time = value.time;
		if (value.date !== undefined) s.date = value.date;
		if (value.weekdays) s.weekdays = [...new Set(value.weekdays)].sort();
		if (value.monthDay !== undefined) s.monthDay = value.monthDay;
		if (value.every !== undefined) s.every = value.every;
		if (value.unit) s.unit = value.unit;
		if (value.expression !== undefined) s.expression = value.expression;
		if (value.zone === 'UTC') s.zone = 'UTC';
	} else if (rule.kind === 'hook') {
		const hook = rule.hook;
		if (value.trigger) hook.trigger = value.trigger;
		if (value.action) hook.action = value.action;
		for (const field of ['folder', 'pathGlob', 'commandId', 'outputPath'] as const) {
			if (value[field] !== undefined) hook[field] = value[field].trim() || undefined;
		}
		for (const field of ['debounceMs', 'cooldownMs', 'maxRunsPerHour', 'maxIterations'] as const) {
			if (value[field] !== undefined) hook[field] = value[field];
		}
		if (value.focusFile !== undefined) hook.focusFile = value.focusFile;
		if (hookScalars(value.frontmatterFilter)) hook.frontmatterFilter = value.frontmatterFilter;
	} else {
		const idle = rule.idle;
		if (value.idleMinutes !== undefined) idle.minutes = value.idleMinutes;
		if (value.repeat === 'daily') idle.repeat = 'daily';
		if (value.windowStart !== undefined || value.windowEnd !== undefined) {
			idle.window = true;
			idle.start = value.windowStart ?? '';
			idle.end = value.windowEnd ?? '';
		}
	}
	const issues = ruleIssues(rule, Date.now());
	if (issues.length) throw new Error('Correct these fields in the draft: ' + issues.join('、'));
	return rule;
}

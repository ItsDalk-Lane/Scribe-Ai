import { frequencies, newRule, ruleIssues, type AutomationRule } from '../orchestration/automation/rules';
import { hookActions, hookScalars, hookTriggers } from '../orchestration/automation/hookRules';
import type { SkillInfo, ToolContext, ToolModule } from '../types';

function canDraft(ctx: Pick<ToolContext, 'automationDraft' | 'sideChat' | 'subagentId'>): boolean {
	return ctx.automationDraft === true && !ctx.sideChat && !ctx.subagentId;
}

export function automationDraftTool(open: (rule: AutomationRule, signal: AbortSignal) => Promise<void>,
	listSkills: () => Promise<Pick<SkillInfo, 'id' | 'name' | 'displayName'>[]>): ToolModule {
	return () => [{
		name: 'DraftAutomation',
		description: '用户明确要求创建自动化时，打开可编辑的定时任务、闲时任务或生命周期钩子草稿。先确认触发条件和要做的动作。草稿由用户保存，生命周期钩子保存后默认暂停，由用户开启。',
		inputSchema: {
			type: 'object',
			properties: {
				kind: { type: 'string', enum: ['scheduled', 'idle', 'hook'] },
				title: { type: 'string', maxLength: 120 }, prompt: { type: 'string' },
				folder: { type: 'string', description: '可选的钩子监听目录，包括子文件夹。' },
				trigger: { type: 'string', enum: [...hookTriggers] },
				action: { type: 'string', enum: [...hookActions] },
				pathGlob: { type: 'string' },
				frontmatterFilter: { type: 'object', additionalProperties: { type: ['string', 'number', 'boolean', 'null'] } },
				commandId: { type: 'string' }, focusFile: { type: 'boolean' },
				debounceMs: { type: 'integer', minimum: 0 }, cooldownMs: { type: 'integer', minimum: 0 },
				maxRunsPerHour: { type: 'integer', minimum: 0 }, maxIterations: { type: 'integer', minimum: 1 },
				outputPath: { type: 'string' },
				skillNames: { type: 'array', items: { type: 'string' }, description: '仅在用户为 Agent 任务钩子指定技能时填写。使用技能名称或已有的完整标识。' },
				frequency: { type: 'string', enum: [...frequencies] },
				time: { type: 'string', description: 'HH:mm，使用 24 小时制。' },
				date: { type: 'string', description: '仅一次任务使用 YYYY-MM-DD。' },
				weekdays: { type: 'array', items: { type: 'integer', minimum: 0, maximum: 6 }, description: '星期日为 0。' },
				monthDay: { type: 'integer', minimum: 1, maximum: 31 },
				every: { type: 'integer', minimum: 1, maximum: 999 },
				unit: { type: 'string', enum: ['minute', 'hour'] },
				expression: { type: 'string', description: '自定义定时任务使用单条五段 Cron 或 RRULE。' },
				zone: { type: 'string', enum: ['system', 'UTC'] },
				idleMinutes: { type: 'integer', minimum: 1, maximum: 1440 },
				windowStart: { type: 'string', description: '可选闲时时段的起始 HH:mm。' },
				windowEnd: { type: 'string', description: '可选闲时时段的结束 HH:mm。' },
				repeat: { type: 'string', enum: ['once', 'daily'], description: '闲时任务仅一次或每天最多一次。' },
			},
			required: ['kind', 'title'],
			additionalProperties: false,
		},
		isReadOnly: true,
		isVisible: canDraft,
		prepare(input, ctx) {
			if (!canDraft(ctx)) throw new Error('请在笔记库的 Agent 聊天中创建自动化草稿。');
			const rule = parseDraft(input);
			return { async run() {
				ctx.signal.throwIfAborted();
				const names = (input as { skillNames?: unknown }).skillNames;
				if (rule.kind === 'hook' && rule.hook.action === 'agent-task' && Array.isArray(names) && names.length) {
					const skills = await listSkills();
					const ids = new Set<string>();
					for (const inputName of names) {
						if (typeof inputName !== 'string' || !inputName.trim()) throw new Error('请提供要使用的技能名称。');
						const name = inputName.trim();
						const exact = skills.find(skill => skill.id === name);
						const matches = exact ? [exact] : skills.filter(skill => skill.name === name || skill.displayName === name);
						if (matches.length !== 1) throw new Error(matches.length ? `存在多个名为「${name}」的技能，请在表单中选择来源。` : `找不到可用于此钩子的技能「${name}」。`);
						ids.add(matches[0]!.id);
					}
					rule.hook.skillIds = [...ids];
				}
				ctx.signal.throwIfAborted();
				await open(rule, ctx.signal);
				return rule.kind === 'hook' ? '已打开生命周期钩子草稿。保存后由用户启用。' : '已打开自动化规则草稿，等用户核对并保存后才会生效。';
			} };
		},
	}];
}

function parseDraft(input: unknown): AutomationRule {
	const value = input as Record<string, unknown> | null;
	if (!value || (value.kind !== 'scheduled' && value.kind !== 'idle' && value.kind !== 'note' && value.kind !== 'hook') || typeof value.title !== 'string') {
		throw new Error('请填写任务类型、名称和指令。');
	}
	const rule = newRule(value.kind === 'note' ? 'hook' : value.kind);
	rule.title = value.title.trim();
	rule.prompt = typeof value.prompt === 'string' ? value.prompt.trim() : '';
	if (rule.kind === 'scheduled') {
		const s = rule.schedule;
		const frequency = frequencies.find(item => item === value.frequency);
		if (frequency) s.frequency = frequency;
		if (typeof value.time === 'string') s.time = value.time;
		if (typeof value.date === 'string') s.date = value.date;
		if (Array.isArray(value.weekdays)) s.weekdays = [...new Set(value.weekdays.filter((day): day is number => typeof day === 'number'))].sort();
		if (typeof value.monthDay === 'number') s.monthDay = value.monthDay;
		if (typeof value.every === 'number') s.every = value.every;
		if (value.unit === 'minute' || value.unit === 'hour') s.unit = value.unit;
		if (typeof value.expression === 'string') s.expression = value.expression;
		if (value.zone === 'UTC') s.zone = 'UTC';
	} else if (rule.kind === 'hook') {
		const hook = rule.hook;
		const trigger = hookTriggers.find(item => item === value.trigger);
		const action = hookActions.find(item => item === value.action);
		if (trigger) hook.trigger = trigger;
		if (action) hook.action = action;
		for (const field of ['folder', 'pathGlob', 'commandId', 'outputPath'] as const) {
			if (typeof value[field] === 'string') hook[field] = value[field].trim() || undefined;
		}
		for (const field of ['debounceMs', 'cooldownMs', 'maxRunsPerHour', 'maxIterations'] as const) {
			if (typeof value[field] === 'number') hook[field] = value[field];
		}
		if (typeof value.focusFile === 'boolean') hook.focusFile = value.focusFile;
		if (hookScalars(value.frontmatterFilter)) hook.frontmatterFilter = value.frontmatterFilter;
	} else {
		const idle = rule.idle;
		if (typeof value.idleMinutes === 'number') idle.minutes = value.idleMinutes;
		if (value.repeat === 'daily') idle.repeat = 'daily';
		if (value.windowStart !== undefined || value.windowEnd !== undefined) {
			idle.window = true;
			idle.start = typeof value.windowStart === 'string' ? value.windowStart : '';
			idle.end = typeof value.windowEnd === 'string' ? value.windowEnd : '';
		}
	}
	const issues = ruleIssues(rule, Date.now());
	if (issues.length) throw new Error('请修正规则草稿中的字段：' + issues.join('、'));
	return rule;
}

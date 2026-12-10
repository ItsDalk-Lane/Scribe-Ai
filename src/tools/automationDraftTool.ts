import { frequencies, newRule, ruleIssues, type AutomationRule } from '../orchestration/automation/rules';
import type { ToolModule } from '../types';

export function automationDraftTool(allowed: (id: string) => boolean, open: (rule: AutomationRule) => Promise<void>): ToolModule {
	return () => [{
		name: 'DraftAutomation',
		description: '用户要求创建自动化任务时，打开可编辑的规则草稿。先问清任务指令与时间或闲时条件。草稿须由用户亲自保存，工具本身不会运行或启用任务。',
		inputSchema: {
			type: 'object',
			properties: {
				kind: { type: 'string', enum: ['scheduled', 'idle'] },
				title: { type: 'string', maxLength: 120 }, prompt: { type: 'string' },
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
			required: ['kind', 'title', 'prompt'],
			additionalProperties: false,
		},
		isReadOnly: true,
		isVisible: ctx => !ctx.sideChat && !ctx.subagentId && allowed(ctx.task.request.conversationId),
		prepare(input, ctx) {
			const id = ctx.task.request.conversationId;
			if (ctx.sideChat || ctx.subagentId || !allowed(id)) throw new Error('请通过自动化菜单的「在对话中描述」入口创建草稿。');
			const rule = parseDraft(input);
			return { async run() {
				ctx.signal.throwIfAborted();
				if (!allowed(id)) throw new Error('自动化草稿入口已关闭。');
				await open(rule);
				return '已打开自动化规则草稿，等用户核对并保存后才会生效。';
			} };
		},
	}];
}

function parseDraft(input: unknown): AutomationRule {
	const value = input as Record<string, unknown> | null;
	if (!value || (value.kind !== 'scheduled' && value.kind !== 'idle') || typeof value.title !== 'string' || typeof value.prompt !== 'string') {
		throw new Error('请填写任务类型、名称和指令。');
	}
	const rule = newRule(value.kind);
	rule.title = value.title.trim();
	rule.prompt = value.prompt.trim();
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

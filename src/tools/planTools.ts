import { registerModule } from './toolRegistry';
import type { ToolDefinition, ToolModule } from '../types';
import { defineTool, objectSchema, omitUnsetOptions, textOutput, type InferSchema } from './defineTool';
import { nonEmptyText } from './support/toolInput';
import { MAX_GOAL_CRITERIA, validGoalCriteria } from '../orchestration/chatGoal';
import { structuredPlanBody } from '../orchestration/chatPlan';

export const submitPlanToolName = 'SubmitPlan';

const planInput = objectSchema({
	title: { type: 'string', description: 'One-line title.' },
	body: { type: 'string', description: 'Markdown context and steps. Give title, criteria and decisions separately.' },
	criteria: { type: 'array', minItems: 1, maxItems: MAX_GOAL_CRITERIA, description: 'Verifiable criteria.', items: { type: 'string' } },
	decisions: { type: 'string', description: 'Decisions for the user.' },
}, ['title', 'body', 'criteria']);
// 旧模型的单字段计划在主对话与侧聊中仍可提交。仅展示结构化协议，两种格式不能混用。
const submittedPlan = {
	type: 'object', oneOf: [planInput, objectSchema({ markdown: { type: 'string' } }, ['markdown'])],
} as const;

function planMarkdown(args: InferSchema<typeof submittedPlan>): string {
	if ('markdown' in args) return nonEmptyText(args.markdown, 'markdown');
	const title = nonEmptyText(args.title, 'title').trim();
	const body = structuredPlanBody(nonEmptyText(args.body, 'body').trim());
	const decisions = args.decisions === undefined ? '' : structuredPlanBody(args.decisions.trim());
	const criteria = args.criteria.map(item => item.trim());
	if (/[\r\n]/u.test(title) || !validGoalCriteria(criteria) || criteria.some((item) => /[\r\n]/u.test(item))) {
		throw new Error('Provide a one-line title and individual acceptance criteria.');
	}
	if (!body) throw new Error('Include steps in the plan body.');
	return [`# ${title}`, body, ...(decisions ? [`## Decisions for you\n${decisions}`] : []),
		'## Acceptance criteria\n' + criteria.map((criterion) => '- ' + criterion).join('\n')].join('\n\n');
}

export interface RunPlanTools {
	path: string;
	canEnter(): boolean;
	enter(): Promise<string>;
	/** 供运行时把草案交给模型，不再是模型可调用的工具。 */
	read(): Promise<string | undefined>;
	submit(markdown: string): Promise<string>;
}

const noArguments = { type: 'object', properties: {}, additionalProperties: false } as const;
const definitions: ToolDefinition[] = [defineTool({
	name: 'EnterPlanMode', description: 'Switch this turn to read-only planning for investigation and user approval. You cannot switch back on your own.',
	isReadOnly: false, effects: ['task-write'], inputSchema: noArguments,
	...textOutput, resultError: 'state',
	prepare(_, { plan }) {
		if (!plan?.canEnter()) throw new Error('Cannot enter Plan mode in this task.');
		return { independent: true, run: () => plan.enter() };
	},
}), defineTool({
	name: submitPlanToolName, description: 'After research and tasks, submit the full plan, show its card and end the turn for approval or revision.',
	isReadOnly: false, effects: ['task-write'],
	inputSchema: submittedPlan, modelInputSchema: planInput,
	adaptLegacyInput: raw => raw.markdown === undefined ? omitUnsetOptions(raw, ['decisions', 'markdown']) : raw,
	...textOutput, resultError: 'state',
	beforeValidate({ task, plan }) {
		if (task.request.intent !== 'plan' || !plan) throw new Error('Submit plans only in Plan mode.');
	},
	prepare(input, { plan }) {
		const markdown = planMarkdown(input);
		return { independent: true, run: () => plan!.submit(markdown) };
	},
})];

export const planToolNames = new Set(definitions.map(({ name }) => name));
export const planDraftToolNames = new Set([...planToolNames].filter((name) => name !== 'EnterPlanMode'));
export const planTools: ToolModule = registerModule('plan', () => definitions);

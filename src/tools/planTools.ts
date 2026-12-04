import type { ToolDefinition, ToolModule } from '../types';
import { fileToolInput, requiredText } from './support/fileAccess';
import { MAX_GOAL_CRITERIA, validGoalCriteria } from '../interaction/chatGoal';
import { structuredPlanBody } from '../interaction/chatPlan';

export const submitPlanToolName = 'SubmitPlan';

function planMarkdown(input: unknown): string {
	const args = fileToolInput(input, ['markdown', 'title', 'body', 'criteria', 'decisions']);
	// 已保存的工具调用和旧客户端仍可提交原有格式。
	if (Object.keys(args).length === 1 && args.markdown !== undefined) return requiredText(args, 'markdown');
	const title = requiredText(args, 'title').trim();
	const body = structuredPlanBody(requiredText(args, 'body').trim());
	const decisions = args.decisions === undefined ? '' : structuredPlanBody(requiredText(args, 'decisions', true).trim());
	const criteria: unknown = Array.isArray(args.criteria) ? args.criteria.map((item: unknown) =>
		typeof item === 'string' ? item.trim() : item) : args.criteria;
	if (args.markdown !== undefined || /[\r\n]/u.test(title) || !validGoalCriteria(criteria) || criteria.some((item) => /[\r\n]/u.test(item))) {
		throw new Error('请提供单行标题和逐项列出的验收条件。');
	}
	if (!body) throw new Error('请在正文中填写方案步骤。');
	return [`# ${title}`, body, ...(decisions ? [`## 待你决定\n${decisions}`] : []),
		'## 验收条件\n' + criteria.map((criterion) => '- ' + criterion).join('\n')].join('\n\n');
}

export interface RunPlanTools {
	path: string;
	canEnter(): boolean;
	enter(): Promise<string>;
	/** 供运行时把草案交给模型，不再是模型可调用的工具。 */
	read(): Promise<string | undefined>;
	submit(markdown: string): Promise<string>;
}

const noArguments = { type: 'object', properties: {}, additionalProperties: false };
const definitions: ToolDefinition[] = [{
	name: 'EnterPlanMode', description: '将本轮收紧为只读计划模式。需要先调查和让用户确认方案时使用。切换后无法自行恢复执行。',
	isReadOnly: false, inputSchema: noArguments,
	prepare(input, { plan }) {
		fileToolInput(input, []);
		if (!plan?.canEnter()) throw new Error('当前任务无法进入计划模式。');
		return { independent: true, run: () => plan.enter() };
	},
}, {
	name: submitPlanToolName, description: '完成调查和待办后，提交标题、完整的方案正文、可核对的验收条件及需要用户决定的事项。提交成功就交付计划卡片并结束本轮，等待用户批准或修订。',
	isReadOnly: false,
	inputSchema: { type: 'object', properties: {
		title: { type: 'string', description: '单行计划标题。' },
		body: { type: 'string', description: '用 Markdown 写背景和执行步骤。标题、验收条件和待决定事项分别填入对应字段，由插件排版。' },
		criteria: { type: 'array', minItems: 1, maxItems: MAX_GOAL_CRITERIA, description: '直接填写各项验收条件的文字。', items: { type: 'string' } },
		decisions: { type: 'string', description: '有需要时说明待用户决定的事项。' },
	}, required: ['title', 'body', 'criteria'], additionalProperties: false },
	prepare(input, { task, plan }) {
		if (task.request.intent !== 'plan' || !plan) throw new Error('只能在计划模式下提交计划。');
		const markdown = planMarkdown(input);
		return { independent: true, run: () => plan.submit(markdown) };
	},
}];

export const planToolNames = new Set(definitions.map(({ name }) => name));
export const planDraftToolNames = new Set([...planToolNames].filter((name) => name !== 'EnterPlanMode'));
export const planTools: ToolModule = () => definitions;

export function isPlanMutation(tool: ToolDefinition) {
	return !tool.isReadOnly && definitions.includes(tool);
}

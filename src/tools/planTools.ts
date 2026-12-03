import type { ToolDefinition, ToolModule } from '../types';
import { fileToolInput, requiredText } from './support/fileAccess';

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
	name: 'SubmitPlan', description: '把完整的 Markdown 计划保存并交给用户确认，一步完成。正文包含一级标题和可核对的验收条件；修订时传入完整新版。提交后简短说明需要用户决定的事项，由用户选择继续执行或要求修改。',
	isReadOnly: false,
	inputSchema: { type: 'object', properties: { markdown: { type: 'string' } }, required: ['markdown'], additionalProperties: false },
	prepare(input, { task, plan }) {
		const markdown = requiredText(fileToolInput(input, ['markdown']), 'markdown');
		if (task.request.intent !== 'plan' || !plan) throw new Error('只能在计划模式下提交计划。');
		return { independent: true, run: () => plan.submit(markdown) };
	},
}];

export const planToolNames = new Set(definitions.map(({ name }) => name));
export const planDraftToolNames = new Set([...planToolNames].filter((name) => name !== 'EnterPlanMode'));
export const planTools: ToolModule = () => definitions;

export function isPlanMutation(tool: ToolDefinition) {
	return !tool.isReadOnly && definitions.includes(tool);
}

import type { ToolModule } from '../types';
import { fileToolInput, requiredText } from './support/fileAccess';

export const askUserQuestionName = 'AskUserQuestion';

export interface UserQuestion {
	header: string;
	question: string;
	options: { label: string; description: string }[];
}

export type QuestionDraft = { optionIndex: number } | { text: string };
export type QuestionResponse = { status: 'answered'; answers: readonly (QuestionDraft | undefined)[] } | { status: 'ignored' };

const text = { type: 'string', minLength: 1 };
const object = <T extends Record<string, unknown>>(properties: T) =>
	({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const array = (items: object) => ({ type: 'array', items, minItems: 1 });

export function parseUserQuestions(input: unknown): UserQuestion[] {
	const { questions } = fileToolInput(input, ['questions']);
	if (!Array.isArray(questions) || !questions.length) throw new Error('请至少提供一道问题。');
	return questions.map((value) => {
		const question = fileToolInput(value, ['header', 'question', 'options']);
		if (!Array.isArray(question.options) || !question.options.length) throw new Error('每道题至少需要一个选项。');
		return {
			header: requiredText(question, 'header').trim(),
			question: requiredText(question, 'question').trim(),
			options: question.options.map((value) => {
				const option = fileToolInput(value, ['label', 'description']);
				return { label: requiredText(option, 'label').trim(), description: requiredText(option, 'description').trim() };
			}),
		};
	});
}

export const askUserQuestion: ToolModule = () => [{
	name: askUserQuestionName,
	description: '仅在确实需要用户选择或补充信息才能继续时使用。可以一次提出多道单选题，为每题提供简短标签、完整问题和带说明的选项。用户可以自填、跳题或忽略。请先等待结果，再执行依赖答案的操作。它不能替代权限审批、发送授权或计划确认。',
	isReadOnly: true,
	inputSchema: object({ questions: array(object({
		header: text, question: text, options: array(object({ label: text, description: text })),
	})) }),
	prepare(input, { askUser }) {
		if (!askUser) throw new Error('当前对话没有可接收提问的输入区。');
		const questions = parseUserQuestions(input);
		return { async run() {
			const response = await askUser(questions);
			if (response.status === 'ignored') return JSON.stringify({ status: 'ignored', answers: [], message: '用户忽略本次提问。' });
			const answers = questions.flatMap(({ options }, index) => {
				const answer = response.answers[index];
				if (!answer) return [];
				const questionIndex = index + 1;
				if ('text' in answer) return answer.text.trim() ? [{ questionIndex, value: answer.text.trim() }] : [];
				const option = options[answer.optionIndex];
				return option ? [{ questionIndex, optionIndex: answer.optionIndex + 1, value: option.label }] : [];
			});
			return JSON.stringify({ status: 'answered', answers });
		} };
	},
}];

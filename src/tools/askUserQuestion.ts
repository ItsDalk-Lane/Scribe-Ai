import type { ToolModule } from '../types';
import { fileToolInput, requiredText } from './support/fileAccess';

export const askUserQuestionName = 'AskUserQuestion';

export interface UserQuestion {
	header: string;
	question: string;
	options: { label: string; description: string }[];
	multiSelect?: boolean;
}

export type QuestionDraft =
	| { optionIndex: number }
	| { text: string }
	| { optionIndices: readonly number[]; text?: string };
export type QuestionResponse = { status: 'answered'; answers: readonly (QuestionDraft | undefined)[] } | { status: 'ignored' };

const text = { type: 'string', minLength: 1 };
const object = <T extends Record<string, unknown>>(properties: T, required: readonly string[] = Object.keys(properties)) =>
	({ type: 'object', properties, required: [...required], additionalProperties: false });
const array = (items: object) => ({ type: 'array', items, minItems: 1 });

export function parseUserQuestions(input: unknown): UserQuestion[] {
	const { questions } = fileToolInput(input, ['questions']);
	if (!Array.isArray(questions) || !questions.length) throw new Error('请至少提供一道问题。');
	return questions.map((value) => {
		const question = fileToolInput(value, ['header', 'question', 'options', 'multiSelect']);
		if (!Array.isArray(question.options) || !question.options.length) throw new Error('每道题至少需要一个选项。');
		if (question.multiSelect !== undefined && typeof question.multiSelect !== 'boolean') {
			throw new Error('参数 multiSelect 必须是布尔值。');
		}
		return {
			header: requiredText(question, 'header').trim(),
			question: requiredText(question, 'question').trim(),
			options: question.options.map((value) => {
				const option = fileToolInput(value, ['label', 'description']);
				return { label: requiredText(option, 'label').trim(), description: requiredText(option, 'description').trim() };
			}),
			...(question.multiSelect ? { multiSelect: true } : {}),
		};
	});
}

export const askUserQuestion: ToolModule = () => [{
	name: askUserQuestionName,
	description: '仅在确实需要用户选择或补充信息才能继续时使用。可以一次提出多道单选或多选题，为每题提供简短标签、完整问题和带说明的选项；允许选择多项时将 multiSelect 设为 true。用户可以自填、跳题或忽略。请先等待结果，再执行依赖答案的操作。它不能替代权限审批、发送授权或计划确认。',
	isReadOnly: true,
	inputSchema: object({ questions: array(object({
		header: text,
		question: text,
		options: array(object({ label: text, description: text })),
		multiSelect: { type: 'boolean', description: '为 true 时允许用户在同一题中多选并附加补充回答。默认 false（单选）。' },
	}, ['header', 'question', 'options'])) }),
	prepare(input, { askUser }) {
		if (!askUser) throw new Error('当前对话没有可接收提问的输入区。');
		const questions = parseUserQuestions(input);
		return { async run() {
			const response = await askUser(questions);
			if (response.status === 'ignored') return JSON.stringify({ status: 'ignored', answers: [], message: '用户忽略本次提问。' });
			const answers = questions.flatMap(({ options, multiSelect }, index) => {
				const answer = response.answers[index];
				if (!answer) return [];
				const questionIndex = index + 1;
				if (multiSelect) {
					const rawIndices = 'optionIndices' in answer ? answer.optionIndices
						: 'optionIndex' in answer ? [answer.optionIndex] : [];
					const picked = [...new Set(rawIndices.filter((item) => Number.isInteger(item) && item >= 0 && item < options.length))]
						.sort((left, right) => left - right);
					const custom = 'text' in answer && typeof answer.text === 'string' ? answer.text.trim() : '';
					const values = [...picked.map((item) => options[item]!.label), ...(custom ? [custom] : [])];
					if (!values.length) return [];
					return [{
						questionIndex,
						...(picked.length ? { optionIndices: picked.map((item) => item + 1) } : {}),
						values,
						value: values.join(', '),
					}];
				}
				if ('optionIndex' in answer) {
					const option = options[answer.optionIndex];
					return option ? [{ questionIndex, optionIndex: answer.optionIndex + 1, value: option.label }] : [];
				}
				if ('optionIndices' in answer) {
					const first = answer.optionIndices.find((item) => Number.isInteger(item) && item >= 0 && item < options.length);
					if (first !== undefined) return [{ questionIndex, optionIndex: first + 1, value: options[first]!.label }];
				}
				const custom = typeof answer.text === 'string' ? answer.text.trim() : '';
				return custom ? [{ questionIndex, value: custom }] : [];
			});
			return JSON.stringify({ status: 'answered', answers });
		} };
	},
}];

import type { ToolModule } from '../types';
import { createInputParser, defineTool, objectSchema, omitUnsetItemOptions, type InferSchema } from './defineTool';
import { nonEmptyText } from './support/toolInput';

export const askUserQuestionName = 'AskUserQuestion';

export type QuestionDraft =
	| { optionIndex: number }
	| { text: string }
	| { optionIndices: readonly number[]; text?: string };
export type QuestionResponse = { status: 'answered'; answers: readonly (QuestionDraft | undefined)[] } | { status: 'ignored' };

const text = { type: 'string', minLength: 1 } as const;
const option = objectSchema({ label: text, description: text }, ['label', 'description']);
const questionSchema = objectSchema({
	header: text,
	question: text,
	options: { type: 'array', items: option, minItems: 1 },
	multiSelect: { type: 'boolean' },
}, ['header', 'question', 'options']);
const questionInput = objectSchema({ questions: { type: 'array', items: questionSchema, minItems: 1 } }, ['questions']);
export type UserQuestion = InferSchema<typeof questionSchema>;

const index = { type: 'integer', minimum: 1 } as const;
const answer = objectSchema({
	questionIndex: index, optionIndex: index, value: text,
	optionIndices: { type: 'array', items: index }, values: { type: 'array', items: text },
}, ['questionIndex', 'value']);
const questionOutput = {
	oneOf: [
		objectSchema({ status: { const: 'ignored' }, answers: { type: 'array', maxItems: 0 }, message: text }, ['status', 'answers', 'message']),
		objectSchema({ status: { const: 'answered' }, answers: { type: 'array', items: answer } }, ['status', 'answers']),
	],
} as const;

function normalizeQuestions(questions: UserQuestion[]): UserQuestion[] {
	return questions.map(({ header, question, options, multiSelect }) => ({
		header: nonEmptyText(header, 'header').trim(),
		question: nonEmptyText(question, 'question').trim(),
		options: options.map(({ label, description }) => ({
			label: nonEmptyText(label, 'label').trim(), description: nonEmptyText(description, 'description').trim(),
		})),
		...(multiSelect ? { multiSelect: true } : {}),
	}));
}

const adaptQuestions = (raw: Readonly<Record<string, unknown>>) => omitUnsetItemOptions(raw, 'questions', ['multiSelect']);
const parseInput = createInputParser(questionInput, adaptQuestions);
export function parseUserQuestions(input: unknown): UserQuestion[] {
	return normalizeQuestions(parseInput(input).questions);
}

const questionTool = defineTool({
	name: askUserQuestionName,
	description: 'Ask for required information with a short label and explained choices, then wait. Users may type or skip. Never request permissions, sending consent or plan approval here.',
	isReadOnly: true,
	effects: ['user-interaction'],
	inputSchema: questionInput,
	adaptLegacyInput: adaptQuestions,
	reportUnknownFields: true,
	fieldError(_field, _property, rules) {
		if (rules.some(path => path.endsWith('/multiSelect/type'))) return 'multiSelect must be a boolean.';
		if (rules.some(path => /\/options\/(?:type|minItems)$/u.test(path))) return 'Each question needs at least one option.';
		if (rules.some(path => path.includes('/questions/items/'))) return 'Check the questions, options and descriptions.';
		return 'Provide at least one question.';
	},
	outputSchema: questionOutput,
	resultError: 'state',
	render: value => JSON.stringify(value),
	beforeValidate({ askUser }) {
		if (!askUser) throw new Error('This conversation has no input area for questions.');
	},
	prepare(input, { askUser }) {
		const questions = normalizeQuestions(input.questions);
		return { async run() {
			const response = await askUser!(questions);
			if (response.status === 'ignored') return { status: 'ignored' as const, answers: [], message: 'The user dismissed the question.' };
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
			return { status: 'answered' as const, answers };
		} };
	},
});

export const askUserQuestion: ToolModule = () => [{ ...questionTool }];

import type { SubagentToolAccess, ToolCall, ToolModule, ToolSpec } from '../types';
import { receiptGroupsSchema } from '../orchestration/subagents/receiptAudit';
import { defineTool, objectSchema, textOutput } from './defineTool';
import { inputObject, nonEmptyText } from './support/toolInput';

const target = { type: 'string', description: 'Agent ID or thread path.' } as const;
const message = { type: 'string', description: 'Task, update or result.' } as const;
const questionId = { type: 'string', description: 'Question ID from the incoming message.' } as const;
export const contactSubagentTool = 'contact_subagent';
export const reportToParentTool = 'report_to_parent';
export const manageSubagentsTool = 'manage_subagents';

export function subagentSubmissionInstruction(textOnly: boolean): string {
	return textOnly
		? 'Submit the complete final draft between a standalone opening line [SCRIBE_SUBMISSION] and a standalone closing line [/SCRIBE_SUBMISSION].'
		: `Use the report action of ${reportToParentTool} to submit the complete final draft with conclusions and evidence; the application will end this turn and deliver it to the delegator.`;
}

type Action = {
	value: string;
	operation: string;
	description: string;
	fields: ('target' | 'message')[];
	optionalFields?: 'receipt_groups'[];
	childOnly?: true;
	answering?: true;
	freshOnly?: true;
};

const groups = new Map<string, { description: string; actions: Action[] }>([
	[reportToParentTool, { description: 'Contact your parent.', actions: [
		{ value: 'report', operation: 'report_result', fields: ['message'], optionalFields: ['receipt_groups'], childOnly: true,
			description: 'Submit full draft for review and end turn.' },
		{ value: 'ask', operation: 'ask_parent', fields: ['message'], childOnly: true,
			description: 'Ask for missing facts and wait.' },
		{ value: 'send', operation: 'send_message', fields: ['target', 'message'], childOnly: true,
			description: 'Update parent ID or root without starting a turn.' },
	] }],
	[manageSubagentsTool, { description: 'Check subagent status and manage existing assignments.', actions: [
		{ value: 'list', operation: 'list_agents', fields: [], answering: true, description: 'List this chat’s subagents, identities and status.' },
		{ value: 'interrupt', operation: 'interrupt_agent', fields: ['target'], description: 'Interrupt work and keep the record.' },
		{ value: 'close', operation: 'close_agent', fields: ['target'], description: 'Close the agent and release its slot, retaining history.' },
		{ value: 'reopen', operation: 'resume_agent', fields: ['target'], freshOnly: true, description: 'Reopen a closed subagent.' },
	] }],
]);
const actionFields = { target, message, receipt_groups: receiptGroupsSchema } as const;

function groupedSchema(actions: Action[], receiptAudit = false) {
	const fields = new Set(actions.flatMap(({ fields, optionalFields }) => [...fields, ...(receiptAudit ? optionalFields ?? [] : [])]));
	return {
		type: 'object',
		properties: {
			action: { type: 'string', enum: actions.map(({ value }) => value), description: actions.map(({ value, description, fields, optionalFields }) => {
				const required = receiptAudit && value === 'report' ? [...fields, ...(optionalFields ?? [])] : fields;
				return `${value}${required.length ? ` (requires ${required.join(', ')})` : ''} - ${description}`;
			}).join(' ') },
			...Object.fromEntries(Array.from(fields, (field) => [field, actionFields[field]])),
		},
		required: ['action', ...actions[0]!.fields.filter((field) => actions.every(({ fields }) => fields.includes(field)))],
		additionalProperties: false,
	} as const;
}

function groupedAction({ name, input }: Pick<ToolCall, 'name' | 'input'>) {
	const value = input && typeof input === 'object' && Object.prototype.hasOwnProperty.call(input, 'action')
		? (input as { action: unknown }).action : undefined;
	return groups.get(name)?.actions.find((action) => action.value === value);
}

function actionAllowed(action: Action, access: SubagentToolAccess) {
	return (!action.childOnly || access.canAskParent) && (!action.freshOnly || !access.resuming);
}

const specs = [{
	name: contactSubagentTool,
	description: 'Message a subagent you spawned. A running agent receives it this turn, an idle agent starts a turn, and a waiting agent treats it as an answer (include question_id). Use the same fields in all states.',
	inputSchema: objectSchema({ target, message, question_id: questionId }, ['target', 'message']),
}, {
	name: 'spawn_agent',
	description: 'Start a background subagent and return its ID. Assign distinct tasks so agents do not duplicate work on the same files or passages.',
	inputSchema: objectSchema({
		message: { type: 'string', description: 'Give a self-contained brief covering the goal, context, sources, scope and acceptance criteria. Preserve the user’s evidence scope. Name any requested section and the evidence needed from its body. Identify key sources even with inherited history.' },
		agent_type: { type: 'string', description: 'Choose an available role. Omit both role fields for the default.' },
		system_instructions: { type: 'string', description: 'For a temporary role, describe responsibilities, methods and limits. Omit agent_type and put the concrete task in message.' },
		nickname: { type: 'string', description: 'Short task label for this chat.' },
		model: { type: 'string', description: 'Role presets take precedence, then the parent model by default. Only on explicit user request, supply a model ID for the same provider or providerID/modelID to switch. A different provider or destination may require outbound approval.' },
		reasoning_effort: { type: 'string', description: 'Supported reasoning level explicitly requested by the user when the role has no preset model.' },
		receipt_audit: { type: 'boolean', description: 'Set true for an agent totaling actual quantities from original delivery receipts. Submit each receipt by batch so the app can check source lines and count receipts and units separately. Omit for other roles, including approval and review.' },
		fork_turns: { type: 'string', enum: ['all', 'none'], description: 'Default none starts with this brief and approved sources. Use all only when inherited history and references are essential. Read-only planning always starts with an independent brief.' },
		memory: { type: 'boolean', description: 'Set true only when the task needs the user’s saved memory, such as standing rules, preferences or project decisions. The subagent then loads the same memory as this task and may query it, read-only. Omit for self-contained work. Memory is used only when this task itself may use it.' },
	}, ['message']),
}, {
	name: 'review_subagent_result',
	description: 'Check the full submission against the task and evidence. For receipt totals, verify each source applies. After acceptance, compare actual and approved quantities and the review decision before release. Choose use to adopt accepted work immediately, defer for later, revise for corrections by the same agent with a reason, error key and full instructions, or blocked with a reason if review cannot proceed.',
	inputSchema: objectSchema({
		result_id: { type: 'string', description: 'Result ID under review, unique to each revision.' },
		decision: { type: 'string', enum: ['use', 'defer', 'revise', 'blocked'] },
		reason: { type: 'string', description: 'Specific reason for revision or blocked review.' },
		error_key: { type: 'string', description: 'For revise, reuse a stable key such as missing-source for the same error. Two consecutive rejections with the same key stop automatic revisions for that item.' },
		message: { type: 'string', description: 'For revise, give the original subagent complete revision instructions.' },
	}, ['result_id', 'decision']),
}, {
	name: 'read_subagent_result',
	description: 'Read a full submission in this chat by its result path to review a large result or retrieve deferred work.',
	inputSchema: objectSchema({ path: { type: 'string', description: 'Read path listed when the result arrived.' } }, ['path']),
}, {
	name: 'wait_agent',
	description: 'Wait for new subagent messages or results in this chat. User input ends the wait and joins this turn as a new instruction. Ongoing tasks continue after the wait.',
	inputSchema: objectSchema({
		targets: { type: 'array', minItems: 1, items: target, description: 'Subagent IDs to wait for. Defaults to the subagents in this chat.' },
		timeout_ms: { type: 'integer', minimum: 0, description: 'Milliseconds to wait (default 30000).' },
	}, []),
}] as const;

export const subagentToolNames = new Set([...groups.keys(), ...specs.map(({ name }) => name)]);
const historicalNames = new Set(Array.from(groups.values()).flatMap(({ actions }) => actions.map(({ operation }) => operation)));

export function isSubagentTool(name: string) {
	return subagentToolNames.has(name) || historicalNames.has(name);
}

export function subagentOperation(call: Pick<ToolCall, 'name' | 'input'>) {
	// 父对子由运行时按状态路由；界面只需区分答复与留言，这一项从参数就能判断。
	if (call.name === contactSubagentTool) {
		const input = call.input as { question_id?: unknown } | null;
		return input && typeof input.question_id === 'string' ? 'answer_subagent' : 'send_message';
	}
	return groups.has(call.name) ? groupedAction(call)?.operation : call.name;
}

export function subagentToolVisible(name: string, access: SubagentToolAccess | undefined): boolean {
	if (!subagentToolNames.has(name)) return true;
	if (!access) return false;
	if (name === 'spawn_agent') return Boolean(access.canSpawn);
	// 向派发方交付只属于子助手。
	if (name === reportToParentTool) return Boolean(access.canAskParent);
	// 没有自己派出的下级，联系和等待就没有对象；没有来稿，验收和读原稿同样没有对象。
	if (name === contactSubagentTool || name === 'wait_agent') return access.hasChildren?.() ?? true;
	if (name === 'review_subagent_result' || name === 'read_subagent_result') return access.hasResults?.() ?? true;
	return true;
}

export function subagentRequestTool(tool: ToolSpec, access: SubagentToolAccess | undefined, answering: boolean): ToolSpec {
	const group = groups.get(tool.name);
	return group && access ? { ...tool, inputSchema: groupedSchema(group.actions.filter((action) =>
		actionAllowed(action, access) && (!answering || action.answering)), access.receiptAudit) } : tool;
}

export function subagentActionWhileAnswering(tool: string | ToolCall): boolean {
	// 答复子助手提问就走这个工具，答复期间必须保留。
	if ((typeof tool === 'string' ? tool : tool.name) === contactSubagentTool) return true;
	return typeof tool === 'string'
		? groups.get(tool)?.actions.some(({ answering }) => answering) === true
		: groupedAction(tool)?.answering === true;
}

function fieldError(field: string): string {
	switch (field) {
		case 'receipt_audit': return 'receipt_audit must be a boolean.';
		case 'timeout_ms': return 'timeout_ms must be a nonnegative integer.';
		case 'targets': return 'targets must contain at least one valid subagent ID.';
		case 'fork_turns': return 'fork_turns must be all or none.';
		case 'decision': return 'Invalid review decision.';
		default: return `${field} must be nonempty text.`;
	}
}

const operations = specs.map(({ name, description, inputSchema }) => defineTool({
	name, description, inputSchema,
	isReadOnly: true,
	effects: name === 'read_subagent_result' ? [] : ['agent-control'],
	...textOutput, resultError: 'state',
	fieldError, reportUnknownFields: true,
	beforeValidate({ subagents }) {
		if (!subagents || !subagentToolVisible(name, subagents)) throw new Error('Subagent operation unavailable for this task.');
	},
	prepare(input, { subagents, signal }) {
		for (const [field, value] of Object.entries(input)) if (typeof value === 'string') nonEmptyText(value, field);
		if ('targets' in input && input.targets?.some(item => !item.trim())) throw new Error(fieldError('targets'));
		if ('timeout_ms' in input && !Number.isSafeInteger(input.timeout_ms)) throw new Error(fieldError('timeout_ms'));
		if ('agent_type' in input && input.agent_type && input.system_instructions) {
			throw new Error('Select an existing role or supply a temporary system prompt.');
		}
		if ('decision' in input) {
			if ((input.decision === 'revise' || input.decision === 'blocked') && input.reason === undefined) throw new Error(fieldError('reason'));
			if (input.decision === 'revise') {
				if (input.error_key === undefined) throw new Error(fieldError('error_key'));
				if (input.message === undefined) throw new Error(fieldError('message'));
			}
		}
		// 恢复中的标记由运行时带上，模型参数里没有这一项。
		const payload = name === contactSubagentTool ? { ...input, resuming: subagents!.resuming === true } : input;
		return { run: () => subagents!.execute(name, payload, signal) };
	},
}));

const groupedTools = Array.from(groups, ([name, { description, actions }]) => defineTool({
	name, description,
	isReadOnly: true,
	effects: ['agent-control'],
	...textOutput, resultError: 'state',
	classify(input) {
		const action = actions.find(({ value }) => value === input.action);
		return action && { parallel: false, effects: action.operation === 'list_agents' ? [] : ['agent-control'] };
	},
	// 声明覆盖运行时可能开放的字段。每次调用仍按具体操作及当前角色收窄允许的字段。
	inputSchema: objectSchema({ action: { type: 'string', enum: actions.map(action => action.value) }, ...actionFields }, ['action']),
	modelInputSchema: groupedSchema(actions),
	beforeValidate({ subagents }, input) {
		const action = groupedAction({ name, input });
		if (!action) throw new Error('Unknown subagent operation.');
		if (!subagents || !actionAllowed(action, subagents)) throw new Error('Subagent operation unavailable for this task.');
		const optional = subagents.receiptAudit ? action.optionalFields ?? [] : [];
		inputObject(input, ['action', ...action.fields, ...optional]);
	},
	prepare(input, { subagents, signal }) {
		const action = actions.find(({ value }) => value === input.action)!;
		const fields: Record<string, unknown> = Object.fromEntries(action.fields.map(field => [field, nonEmptyText(input[field], field)]));
		if (input.receipt_groups !== undefined) fields.receipt_groups = input.receipt_groups;
		return { run: () => subagents!.execute(action.operation, fields, signal) };
	},
}));

export const subagentTools: ToolModule = () => [...operations, ...groupedTools].map(tool => ({ ...tool }));

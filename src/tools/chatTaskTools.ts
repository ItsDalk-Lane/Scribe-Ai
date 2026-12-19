import { registerModule } from './toolRegistry';
import type { ChatTask, ChatTaskUpdate } from '../orchestration/storage/chatTasks';
import type { ToolContext, ToolDefinition, ToolModule } from '../types';
import { defineTool, isPlainObject, objectSchema, omitUnsetOptions } from './defineTool';
import { nonEmptyText } from './support/toolInput';

// TaskGet 已并入 TaskList，旧名保留供历史记录恢复。
export const chatTaskReadTools = new Set(['TaskList', 'TaskGet']);
export const chatTaskToolNames = new Set([...chatTaskReadTools, 'TaskCreate', 'TaskUpdate', 'BatchTasks']);

const taskId = { type: 'string', description: 'Task ID in the checklist.' } as const;
const details = {
	subject: { type: 'string', description: 'Short action title.' },
	description: { type: 'string', description: 'Scope and verifiable completion criteria.' },
	activeForm: { type: 'string', description: 'Short progress label, such as “Checking citations”.' },
} as const;
const blockedBy = { type: 'array', items: taskId, description: 'IDs of tasks that must finish first.' } as const;
const blocks = { type: 'array', items: taskId, description: 'IDs of tasks that must wait for this task.' } as const;
const statuses = ['pending', 'in_progress', 'completed', 'deleted'] as const;
const planStatuses = ['pending', 'deleted'];
const createFields = { ...details, blockedBy, blocks } as const;
const updateFields = { taskId, ...details, status: { type: 'string', enum: statuses }, addBlockedBy: blockedBy, addBlocks: blocks } as const;

const taskSummarySchema = objectSchema({
	id: taskId, subject: details.subject, status: { type: 'string', enum: ['pending', 'in_progress', 'completed', 'stopped'] },
	owner: { type: 'string' }, blockedBy, blocks, awaitingPlanApproval: { const: true },
}, ['id', 'subject', 'status', 'blockedBy', 'blocks']);

const taskDetailSchema = objectSchema({ ...taskSummarySchema.properties, ...details }, [...taskSummarySchema.required, 'description']);
const taskDeletedSchema = objectSchema({ id: taskId, deleted: { const: true } }, ['id', 'deleted']);
const taskListOutputSchema = {
	oneOf: [
		taskDetailSchema,
		objectSchema({ batch: { type: 'integer' }, tasks: { type: 'array', items: taskSummarySchema } }, ['tasks']),
	],
} as const;
const taskUpdateOutputSchema = {
	oneOf: [taskDetailSchema, taskDeletedSchema],
} as const;

function access(ctx: ToolContext) {
	if (!ctx.chatTasks || ctx.task.request.intent === 'review') throw new Error('Chat task list unavailable.');
	return ctx.chatTasks;
}

function taskFieldError(field: string): string {
	if (field === 'status') return 'Invalid task status.';
	if (field === 'blockedBy' || field === 'blocks' || field === 'addBlockedBy' || field === 'addBlocks') {
		return `${field} must be a list of task IDs.`;
	}
	return `${field} must be nonempty text.`;
}

function optionalIds(ids: string[] | undefined, field: string): string[] | undefined {
	if (ids === undefined) return;
	if (!ids.every((id) => Boolean(id.trim()))) {
		throw new Error(`${field} must be a list of task IDs.`);
	}
	return ids;
}

function taskSummary(task: ChatTask) {
	const { id, subject, status, owner, blockedBy, blocks, planRunId } = task;
	return { id, subject, status, ...(owner !== undefined && { owner }), blockedBy, blocks,
		...(planRunId && { awaitingPlanApproval: true as const }) };
}

function taskDetail(task: ChatTask) {
	return { ...taskSummary(task), description: task.description,
		...(task.activeForm !== undefined && { activeForm: task.activeForm }) };
}

export async function latestTaskList(store: NonNullable<ToolContext['chatTasks']>) {
	const batch = (await store.list()).at(-1);
	return { ...(batch && { batch: batch.id }), tasks: batch?.tasks.map(taskSummary) ?? [] };
}

const definitions: ToolDefinition[] = [defineTool({
	name: 'TaskList',
	concurrentSafe: true,
	description: 'The context includes the current batch status and changes. Pass taskId for full requirements, or omit it to list the batch when the checklist shows remaining.',
	isReadOnly: true,
	effects: ['history-read'],
	inputSchema: objectSchema({ taskId }, []),
	outputSchema: taskListOutputSchema,
	prepare(input, ctx) {
		const store = access(ctx);
		if (input.taskId !== undefined) {
			const id = nonEmptyText(input.taskId, 'taskId');
			return { run: async () => taskDetail(await store.get(id)) };
		}
		return { run: () => latestTaskList(store) };
	},
	render: (output) => JSON.stringify(output),
}), defineTool({
	name: 'TaskCreate',
	description: 'Add a task to this chat’s checklist. Use existing task IDs to set dependencies.',
	isReadOnly: false,
	effects: ['task-write'],
	inputSchema: objectSchema(createFields, ['subject', 'description']),
	outputSchema: taskDetailSchema,
	adaptLegacyInput: omitUnsetOptions,
	fieldError: taskFieldError,
	reportUnknownFields: true,
	resultError: 'task',
	prepare(input, ctx) {
		const store = access(ctx);
		const task = {
			subject: nonEmptyText(input.subject, 'subject'),
			description: nonEmptyText(input.description, 'description'),
			...(input.activeForm !== undefined && { activeForm: nonEmptyText(input.activeForm, 'activeForm') }),
			blockedBy: optionalIds(input.blockedBy, 'blockedBy'),
			blocks: optionalIds(input.blocks, 'blocks'),
		};
		return { independent: true, run: async () => taskDetail(await store.create(task)) };
	},
	render: (output) => JSON.stringify(output),
}), defineTool({
	name: 'TaskUpdate',
	description: 'Update requirements or dependencies. Use in_progress to claim a task, completed after verification, pending to return it to the queue, or deleted to remove it.',
	isReadOnly: false,
	effects: ['task-write'],
	inputSchema: objectSchema(updateFields, ['taskId']),
	outputSchema: taskUpdateOutputSchema,
	// 老客户端有时显式传入 undefined，须先按原始键数检查删除和空更新。
	beforeValidate(ctx, raw) {
		access(ctx);
		if (!isPlainObject(raw)) return;
		const keys = Object.keys(raw);
		if (!keys.includes('taskId')) return;
		if (keys.length === 1) throw new Error('Specify fields to change.');
		if (raw.status === 'deleted' && keys.length !== 2 && keys.every(key => Object.prototype.hasOwnProperty.call(updateFields, key))) {
			throw new Error('Specify only ID and status to delete a task.');
		}
	},
	adaptLegacyInput: omitUnsetOptions,
	fieldError: taskFieldError,
	reportUnknownFields: true,
	resultError: 'task',
	prepare(input, ctx) {
		const store = ctx.chatTasks!;
		const change: ChatTaskUpdate = { id: nonEmptyText(input.taskId, 'taskId') };
		if (input.subject !== undefined) change.subject = nonEmptyText(input.subject, 'subject');
		if (input.description !== undefined) change.description = nonEmptyText(input.description, 'description');
		if (input.activeForm !== undefined) change.activeForm = nonEmptyText(input.activeForm, 'activeForm');
		if (input.addBlockedBy !== undefined) change.addBlockedBy = optionalIds(input.addBlockedBy, 'addBlockedBy');
		if (input.addBlocks !== undefined) change.addBlocks = optionalIds(input.addBlocks, 'addBlocks');
		if (input.status !== undefined) {
			if (ctx.task.request.intent === 'plan' && !planStatuses.includes(input.status)) {
				throw new Error('The plan requires user confirmation before execution.');
			}
			change.status = input.status;
		}
		return {
			independent: true,
			run: async () => {
				const task = await store.update(change);
				return change.status === 'deleted' ? { id: task.id, deleted: true as const } : taskDetail(task);
			},
		};
	},
	render: (output) => JSON.stringify(output),
})];

export const chatTaskTools: ToolModule = registerModule('task', () => definitions);

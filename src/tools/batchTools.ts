import type { ToolCall, ToolContext, ToolExecutor, ToolModule, ToolRegistry } from '../types';
import { bindToolCall, defineTool, isPlainObject, objectSchema } from './defineTool';
import { registerModule } from './toolRegistry';
import { toolFailure } from './toolErrors';

export const fileOperations = ['Write', 'Edit', 'NotebookEdit', 'BackupFile', 'RestoreFile', 'DeleteFile'] as const;
export const taskOperations = ['TaskCreate', 'TaskUpdate'] as const;
const groups = [
	['BatchFiles', fileOperations, 'One operation in order. Use file_path (NotebookEdit: notebook_path), content for Write, old_string and new_string for Edit, backup_path for RestoreFile. Read or ReadFiles first where required. Backup/restore/delete require full access. Each item retains its own approvals and backups. For Write and Edit, verified=true means the host read back the approved final texts; no repeat read needed.'],
	['BatchTasks', taskOperations, 'Create (subject, description) or update (taskId and changed fields) checklist entries in order. Use existing task IDs for dependencies. Plan and ownership rules still apply.'],
] as const;
const args = { type: 'object', additionalProperties: true } as const;
const count = { type: 'integer', minimum: 0 } as const;
const outputSchema = objectSchema({
	operation: { type: 'string' }, completed: count, total: count, stoppedAt: count, verified: { type: 'boolean' },
	reason: { type: 'string' }, receipts: { type: 'array', items: { type: 'string' } },
}, ['operation', 'completed', 'total', 'receipts']);

// 此入口本身不操作磁盘或任务板。一次模型调用中每个子项仍有唯一编号、独立授权和审计。
export function batchTools(executor: () => ToolExecutor, find: ToolRegistry['find']): ToolModule {
	const definitions = groups.map(([name, operations, description]) => defineTool({
		name, isReadOnly: false, destructive: name === 'BatchFiles', effects: ['tool-call'],
		description: description + ' Use the named tool’s arguments without intent in items. Shared fields go in common once. Stops at first failure. Never replay completed items.',
		inputSchema: objectSchema({
			operation: { type: 'string', enum: operations },
			common: args,
			items: { type: 'array', items: args, minItems: 1, maxItems: 100 },
		}, ['operation', 'items']),
		outputSchema, resultError: name === 'BatchFiles' ? 'file' : 'task',
		prepare({ operation, items, common = {} }, ctx) {
			const target = find(operation);
			if (!target || target.mcp || !ctx.permissions.canCallTool(target) || target.isVisible?.(ctx) === false) {
				throw new Error('Batch operation unavailable in this context.');
			}
			if (name === 'BatchTasks' && !ctx.chatTasks) throw new Error('Chat task list unavailable.');
			const checkAccess = () => {
				ctx.checkAccess?.();
				if (ctx.batchSteering?.aborted) throw new Error('New user instruction. Review the remaining items.');
			};
			const child: ToolContext = { ...ctx, callOrigin: 'internal', checkAccess, completion: undefined };
			const calls = items.map((item, index): ToolCall => {
				if (!isPlainObject(item) || Object.keys(item).some(key => Object.prototype.hasOwnProperty.call(common, key))) {
					throw new Error('Item fields must not override common fields.');
				}
				const input = { ...common, ...item };
				// 预先校验所有子项的结构。涉及当前状态的检查留到该项执行前。
				bindToolCall(target, input, child, false);
				return { name: operation, id: `${ctx.toolCallId}/${index + 1}`, input };
			});
			return { independent: true, run: async () => {
				const receipts: string[] = [];
				const verifyText = operation === 'Write' || operation === 'Edit';
				const progress = { kind: 'batch' as const, operation, completed: 0, total: calls.length };
				if (ctx.completion) ctx.completion.progress = progress;
				const stop = (reason: string) => ({ operation, receipts, completed: progress.completed,
					total: calls.length, stoppedAt: progress.completed + 1, reason });
				for (const call of calls) {
					try {
						checkAccess();
						const blocked = await ctx.batchAdmission?.(call);
						if (blocked) return stop(blocked);
						checkAccess();
						const batchEntry: NonNullable<ToolContext['batchEntry']> = {};
						const result = await executor().execute(call, { ...child, batchEntry });
						if (ctx.completion && result.execution?.fileCommitted) ctx.completion.fileCommitted = true;
						for (const issue of result.execution?.completionIssues ?? []) ctx.completion?.issues.add(issue);
						if (result.isError) return stop(result.content);
						progress.completed++;
						if (name === 'BatchFiles') receipts.push(result.content);
						else if (name === 'BatchTasks') {
							const row = JSON.parse(result.content) as { id: string };
							receipts.push(row.id);
						}
						if (verifyText && !batchEntry.textVerified) return { operation, receipts, completed: progress.completed,
							total: calls.length, verified: false, reason: 'Last change was submitted but readback was not confirmed. Check this file before continuing. Do not replay completed changes.' };
						if (result.execution?.completionIssues?.length) return { operation, receipts, completed: progress.completed,
							total: calls.length, reason: 'Recording incomplete. Verify the last operation before continuing.' };
					} catch (error) {
						return stop(toolFailure(error).message);
					}
				}
				return { operation, receipts, completed: progress.completed, total: calls.length, ...(verifyText && { verified: true }) };
			} };
		},
		render(result) {
			const content = JSON.stringify(result);
			return result.reason === undefined ? content : Promise.resolve({ content, isError: true });
		},
	}));
	return registerModule('batch', () => definitions);
}

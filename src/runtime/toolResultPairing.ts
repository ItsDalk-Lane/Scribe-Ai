import type { Message, ToolCall, ToolProgress } from '../types';
import { toolExecutionInput } from '../tools/support/toolInput';

export const pendingResume = 'Not executed before exit. Complete this step when resuming; file modifications still require fresh confirmation.';
const pendingTexts = new Set([
	pendingResume,
	'退出前未执行。继续任务时需要重新请求确认。',
	'退出前未执行。继续任务时请补做此步骤，修改文件仍需重新请求确认。',
]);

/** 仅在已配对的跳过回执上兼容旧文字。已提交、拒绝、未知原因均不授予覆盖资格。 */
export function isPendingResumeResult(message: Message): boolean {
	if (message.role !== 'tool' || !message.skipped || message.isError === false || message.approvalReview
		|| message.execution?.fileCommitted || message.execution?.progress || message.execution?.externalRequest
		|| message.noteChange || message.changedPaths?.length) return false;
	return message.skipReason === undefined ? pendingTexts.has(message.content) : message.skipReason === 'not-executed-before-exit';
}

/** 调用编号仅在当前完整回复内唯一。匹配一条回执就从这批待办中移除，保留其余调用的顺序。 */
export function advanceToolBatch(pending: ToolCall[], message: Message): { pending: ToolCall[]; call?: ToolCall; conflict?: ToolCall } {
	if (message.role === 'assistant' && !message.incomplete && !message.local) return { pending: message.toolCalls ?? [] };
	if (message.role !== 'tool' || !message.toolCallId) return { pending };
	const call = pending.find(item => item.id === message.toolCallId);
	if (!call) return { pending };
	const remaining = pending.filter(item => item !== call);
	// 有同号回执就不能再补一条“未执行”。旧记录的名称若冲突，也不能把它作为成功或重试的证据。
	return message.toolName !== undefined && message.toolName !== call.name
		? { pending: remaining, conflict: call } : { pending: remaining, call };
}

export function* pairedMessages(messages: readonly Message[]) {
	let pending: ToolCall[] = [];
	for (const message of messages) {
		const next = advanceToolBatch(pending, message);
		pending = next.pending;
		yield { message, call: next.call, conflict: next.conflict };
	}
}

export function unresolvedCalls(messages: readonly Message[]): ToolCall[] {
	return messages.reduce<ToolCall[]>((pending, message) => advanceToolBatch(pending, message).pending, []);
}

/** 批量工具按顺序执行，首次失败即停。仅复用有进度证据的前几项。 */
export function completedBatchItems(call: ToolCall, progress: Extract<ToolProgress, { kind: 'batch' }>): ToolCall[] {
	const args = toolExecutionInput(call.input) as { operation?: string; common?: object; items?: object[] } | undefined;
	if (call.name !== 'BatchFiles' || args?.operation !== progress.operation || !Array.isArray(args.items)
		|| args.items.length !== progress.total || !Number.isInteger(progress.completed)
		|| progress.completed <= 0 || progress.completed > progress.total) return [];
	return args.items.slice(0, progress.completed).map((item, index) => ({
		name: progress.operation, id: `${call.id}/${index + 1}`, input: { ...args.common, ...item },
	}));
}

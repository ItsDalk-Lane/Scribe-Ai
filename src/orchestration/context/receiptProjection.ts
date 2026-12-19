import { unwrapToolCall } from '../../tools/deferredTools';
import { promptMessage } from './promptXml';
import type { Message } from '../../types';

/** 仅对需要重新核验的回执启动异步工作。结果按原位置放回，不能改写历史，不能按完成顺序重排。 */
export async function projectReceipts(messages: Message[], replay: (message: Message) => Message | Promise<Message> | undefined): Promise<Message[]> {
	const result = messages.slice();
	const pending: Promise<Message>[] = [];
	const positions: number[] = [];
	for (let index = 0; index < result.length; index++) {
		let reading;
		try { reading = replay(result[index]!); }
		catch (error) {
			// 与逐条异步派发一致，同步报错当场转为拒绝，继续分派后续读取，并保留原有的失败顺序。
			reading = new Promise<never>(() => { throw error; });
		}
		if (!reading) continue;
		if ('role' in reading) result[index] = reading;
		else {
			pending.push(reading);
			positions.push(index);
		}
	}
	if (pending.length) {
		const restored = await Promise.all(pending);
		for (let i = 0; i < restored.length; i++) result[positions[i]!] = restored[i]!;
	}
	return result;
}

// 仅折叠完结任务里连续、完整的调用与回执。文件原文、审批、失败及外部操作沿用逐条回放。
const compactable = new Set(['search_tools', 'ListConversations', 'UpdateConversation', 'TaskCreate', 'TaskUpdate', 'TaskList',
	'Glob', 'Grep', 'ObsidianSearch', 'Write', 'Edit', 'NotebookEdit']);

export function completedReceiptGroups(messages: readonly Message[]) {
	const groups = new Map<number, { end: number; summary: Message }>();
	if (messages.length < 13) return groups;
	for (let start = 0; start < messages.length;) {
		let end = start;
		let count = 0;
		const counts = new Map<string, number>();
		while (end < messages.length) {
			const item = messages[end]!;
			const calls = item.toolCalls;
			if (item.role !== 'assistant' || item.content || item.local || item.subagentActivity || !calls?.length) break;
			const names: string[] = [];
			for (const [i, raw] of calls.entries()) {
				const receipt = messages[end + 1 + i];
				const call = unwrapToolCall(raw);
				if (!compactable.has(call.name) || receipt?.role !== 'tool' || receipt.toolCallId !== raw.id
					|| receipt.isError !== false || receipt.skipped || receipt.approvalId || receipt.approvalReview
					|| receipt.noteChange || receipt.fileRead || receipt.fileReads || receipt.imageRefs?.length || receipt.generatedMedia?.length
					|| receipt.execution?.completionIssues?.length || receipt.execution?.truncated
					|| receipt.execution?.externalRequest || receipt.execution?.destructive) break;
				const input = call.input as { archived?: boolean; title?: string } | undefined;
				names.push(call.name === 'UpdateConversation' && !input?.title && typeof input?.archived === 'boolean'
					? input.archived ? 'archived' : 'unarchived' : call.name);
			}
			if (names.length !== calls.length) break;
			for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
			end += 1 + calls.length;
			count += calls.length;
		}
		if (count >= 12) {
			const actions = [...counts].map(([name, amount]) => name + ' ' + amount).join(', ');
			groups.set(start, { end, summary: promptMessage({ tag: 'reference-material',
				text: `Earlier completed tool calls (counts only): ${actions}. Original receipts remain in local history. Recheck current state before relying on details.` }) });
		}
		start = Math.max(end, start + 1);
	}
	return groups;
}

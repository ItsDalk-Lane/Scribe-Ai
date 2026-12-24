import { unwrapToolCall } from '../../tools/deferredTools';
import { promptMessage } from './promptXml';
import type { CompactionSource, Message, ToolCall } from '../../types';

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

/** 一次调用在计数摘要里的名字；归档与取消归档分开计。 */
const labelOf = (call: ToolCall): string => {
	const input = call.input as { archived?: boolean; title?: string } | undefined;
	return call.name === 'UpdateConversation' && !input?.title && typeof input?.archived === 'boolean'
		? input.archived ? 'archived' : 'unarchived' : call.name;
};

const countSummary = (counts: ReadonlyMap<string, number>) => promptMessage({ tag: 'reference-material',
	text: `Earlier completed tool calls (counts only): ${[...counts].map(([name, amount]) => name + ' ' + amount).join(', ')}. Original receipts remain in local history. Recheck current state before relying on details.` });

const countsOf = (messages: readonly Message[]) => {
	const counts = new Map<string, number>();
	for (const message of messages) for (const raw of message.toolCalls ?? []) {
		const name = labelOf(unwrapToolCall(raw));
		counts.set(name, (counts.get(name) ?? 0) + 1);
	}
	return counts;
};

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
				names.push(labelOf(call));
			}
			if (names.length !== calls.length) break;
			for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
			end += 1 + calls.length;
			count += calls.length;
		}
		if (count >= 12) groups.set(start, { end, summary: countSummary(counts) });
		start = Math.max(end, start + 1);
	}
	return groups;
}

/** 已结束任务里连续、完整的调用与回执。正常预算下原样回放，只在确实需要压缩时才折成计数摘要。 */
export interface CompletedReceiptGroup {
	messages: Message[];
	/** 每个成员在它所属那一轮历史里的派生序号，折叠后的摘要据此留出处。 */
	derived: number[];
	/** 折叠前的原始记录；摘要再被压缩或需要追溯时按它们取材。 */
	originals: Message[];
	summary: Message;
	source: CompactionSource;
}

interface ReceiptFold {
	at: number;
	count: number;
	summary: Message;
	source: CompactionSource;
	originals: Message[];
}

// shortcut: 只按序列化后的长度粗略比较摘要与被替换消息的大小，需要精确到发送格式时再改用组装器的计量。
const sizeOf = (message: Message) => JSON.stringify(message).length;

/** 跨任务、重启沿用折叠状态的稳定组标识：按原任务与它在历史中的派生位置范围。 */
export function receiptGroupKey(group: CompletedReceiptGroup): string {
	return JSON.stringify([group.source.taskId, group.source.derivedIndex, group.derived.length, group.derived.at(-1)]);
}

/**
 * 把仍连续留在请求里的可折叠回执换成计数摘要。
 * 段里夹着共享待办的增量等消息时按连续的部分分开折叠，每条摘要留在它覆盖的那几批的原位，增量仍跟在它依据的那一批之后；
 * 某一条已被改写或撤出请求（撤权、改写、截断、仅缩短回执）时，从它所在的那一批起不再并入同一段，前后仍连续的部分照常。
 * 每一段都按完整的工具批次折叠：不从孤立的回执开始，段尾那一批不完整时把这一批留在原位，不留下没有对应调用的回执。
 * 摘要不比被替换的消息短时不折叠。没有可折叠的段时返回 undefined，调用方沿用原历史。
 */
export function foldCompletedReceipts(history: readonly Message[], groups: readonly CompletedReceiptGroup[],
	only?: ReadonlySet<string>): { history: Message[]; sources: Map<Message, { source: CompactionSource; originals: Message[] }>; folded: Set<string> } | undefined {
	const at = new Map<Message, number>();
	for (const [index, message] of history.entries()) if (!at.has(message)) at.set(message, index);
	const folds: ReceiptFold[] = [];
	const folded = new Set<string>();
	for (const group of groups) {
		const key = receiptGroupKey(group);
		if (only && !only.has(key)) continue;
		let run: { at: number; offset: number; count: number } | undefined;
		const flush = () => {
			if (!run) return;
			// 段尾那一批不完整（它的助手消息或后面的回执已被改写、撤出）时，把这一批留在原位，只折前面完整的批次：
			// 段的最后一条必须是回执，且它在段里的下一条是助手消息（或已是段的最后一条）。
			for (let last = group.messages[run.offset + run.count - 1], next = group.messages[run.offset + run.count]; run.count > 0 && next;
				last = group.messages[run.offset + run.count - 1], next = group.messages[run.offset + run.count]) {
				if (last!.role === 'tool' && next.role === 'assistant') break;
				run.count--;
			}
			if (run.count === 0) {
				run = undefined;
				return;
			}
			const messages = group.messages.slice(run.offset, run.offset + run.count);
			const whole = run.offset === 0 && run.count === group.messages.length;
			const summary = whole ? group.summary : countSummary(countsOf(messages));
			if (summary === group.summary || sizeOf(summary) < messages.reduce((total, message) => total + sizeOf(message), 0)) {
				folds.push({ at: run.at, count: run.count, summary, source: { taskId: group.source.taskId, derivedIndex: group.derived[run.offset]! },
					originals: group.originals.slice(run.offset, run.offset + run.count) });
				folded.add(key);
			}
			run = undefined;
		};
		group.messages.forEach((message, offset) => {
			const index = at.get(message);
			if (index === undefined) {
				flush();
				return;
			}
			if (run && index === run.at + run.count) run.count++;
			else {
				flush();
				// 新的一段只能从一条助手消息开始：它所属批次已被改写的孤立回执留在原位。
				if (message.role === 'assistant') run = { at: index, offset, count: 1 };
			}
		});
		flush();
	}
	if (!folds.length) return undefined;
	const result: Message[] = [];
	const sources = new Map<Message, { source: CompactionSource; originals: Message[] }>();
	let cursor = 0;
	for (const fold of folds.sort((a, b) => a.at - b.at)) {
		result.push(...history.slice(cursor, fold.at), fold.summary);
		sources.set(fold.summary, { source: fold.source, originals: fold.originals });
		cursor = fold.at + fold.count;
	}
	result.push(...history.slice(cursor));
	return { history: result, sources, folded };
}

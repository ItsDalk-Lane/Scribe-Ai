import type { Message, ToolCall } from '../types';
import { repeatedOperation } from '../tools/toolCatalog';
import { unwrapToolCall } from '../tools/deferredTools';

// 只读本轮连续的实际回执。提示后续决策，不擅自合并模型已经发出的写入。
export function nextToolAdvice(messages: readonly Message[]) {
	const results = new Map<string, Message>();
	const recent: ToolCall[] = [];
	for (let i = messages.length - 1; i >= 0 && recent.length < 3; i--) {
		const item = messages[i]!;
		if (item.role === 'user') break;
		if (item.role === 'tool' && item.toolCallId) results.set(item.toolCallId, item);
		if (item.role !== 'assistant' || !item.toolCalls?.length) continue;
		for (let j = item.toolCalls.length - 1; j >= 0 && recent.length < 3; j--) {
			const raw = item.toolCalls[j]!;
			const call = unwrapToolCall(raw);
			const result = results.get(call.id);
			if (!result || result.skipped || result.execution?.completionIssues?.length) return;
			if (result.isError) {
				if (!recent.length && raw.name === 'call_tool' && repeatedOperation(call.name)
					&& result.content.startsWith('Call ' + call.name + ' directly by name,')) {
					return { name: call.name, text: 'Use the direct tool definition. The previous forwarding attempt did not execute.' };
				}
				return;
			}
			recent.push(call);
		}
	}
	if (recent.length < 3) return;
	const first = recent[0]!;
	if (first.name === 'search_tools' && recent.every(call => call.name === first.name)) {
		return { name: 'search_tools', text: 'Review available tools and prior matches. Use the exact name for a missing tool. Avoid repeated synonym searches.' };
	}
	const name = repeatedOperation(first.name);
	if (!name || name === 'native' || name === 'single' || !recent.every(call => repeatedOperation(call.name) === name)) return;
	if (name !== 'run_code' && !recent.every(call => call.name === first.name)) return;
	if (name === 'ArchiveConversations') {
		const state = (first.input as { archived?: unknown } | undefined)?.archived;
		if (typeof state !== 'boolean' || !recent.every(call => {
			const input = call.input as { archived?: unknown; title?: unknown } | undefined;
			return input?.archived === state && input.title === undefined;
		})) return;
	}
	return { name, text: name === 'run_code'
		? 'For remaining read-only collection or aggregation consider run_code. Reuse evidence. Use Read or ReadFiles to deliver originals before file changes.'
		: `For remaining same-operation targets use ${name} within the requested scope. Do not replay completed items.` };
}

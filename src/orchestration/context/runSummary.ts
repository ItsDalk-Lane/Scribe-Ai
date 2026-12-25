import { historicalMemoryReceipt, withoutAutomaticMemory } from './memoryHistory';
import { boundedHandoff, excerpt } from './historySummary';
import { readEvidence } from './toolResultBudget';
import { isSkillReadResult } from '../../tools/skillTools';
import { isMemoryToolCall } from '../memoryV2/sanitize';
import type { Message, RunContext, RunSummary, ToolCall } from '../../types';

const opaque = new Set(['MemorySave', 'MemoryRead', 'MemorySearch', 'HistorySearch', 'SearchChatHistory', 'SearchLocal', 'SearchMemory', 'WriteMemory', 'search_tools', 'search_mcp_tools']);
const writes = new Set(['Write', 'Edit', 'NotebookEdit', 'Delete', 'DeleteFile', 'Bash', 'PowerShell', 'TaskCreate', 'TaskUpdate']);

function materialLine(message: Message, call?: ToolCall): string {
	if (isSkillReadResult(message.toolName) || opaque.has(message.toolName ?? '')
		|| (message.toolName && isMemoryToolCall({ name: message.toolName }))
		|| (call && isMemoryToolCall(call)) || message.subagentActivity
		|| message.incomplete || message.progressUpdate || message.local || message.role === 'system'
		|| historicalMemoryReceipt(message) || !withoutAutomaticMemory(message)) return '';
	if (message.role !== 'tool') return message.content.trim()
		? (message.role === 'user' ? 'User message: ' : 'Assistant record: ') + excerpt(message.content, 280) : '';
	const outcome = message.skipped ? 'not executed' : message.isError ? 'failed' : message.isError === false ? 'completed' : 'unverified';
	const args = call?.input as Record<string, unknown> | undefined;
	const target = args?.file_path ?? args?.notebook_path ?? args?.command ?? args?.taskId;
	const receipt = message.content;
	const detail = receipt.length > 360 ? excerpt(receipt, 270) + '\nTail: ' + receipt.slice(-90).replace(/^[\uDC00-\uDFFF]/u, '') : receipt;
	return `${message.toolName ?? 'Tool'} ${outcome}${typeof target === 'string' ? ' ' + JSON.stringify(excerpt(target, 180)) : ''}: ${detail}`;
}

export function createRunSummarizer(ctx: RunContext, save: (summary: RunSummary) => Promise<void>,
	restored?: RunSummary): NonNullable<RunContext['runCompaction']> {
	const compact: NonNullable<RunContext['runCompaction']> = {
		summary: restored,
		async summarize(messages, throughMessage, room) {
			const previous = compact.summary;
			if (throughMessage <= (previous?.throughMessage ?? 1)) return 'none';
			ctx.signal.throwIfAborted();
			const users: string[] = [];
			const effects: string[] = [];
			const requested: string[] = [];
			const reads: string[] = [];
			const evidence: string[] = [];
			const replies: string[] = [];
			const calls = new Map<string, ToolCall>();
			for (const message of messages.slice(1, throughMessage)) {
				for (const call of message.toolCalls ?? []) calls.set(call.id, call);
				const call = message.toolCallId ? calls.get(message.toolCallId) : undefined;
				const line = materialLine(message, call);
				if (!line) continue;
				const read = message.role === 'tool' ? readEvidence(message, ctx.task.request.instruction) : undefined;
				if (read) {
					const receipt = `Read completed: ${read.header}`;
					if (read.requested && read.lines.length) requested.push([receipt, ...read.lines].join('\n'));
					else {
						reads.push([receipt, ...read.lines].join('\n'));
						if (!read.lines.length) evidence.push(line);
					}
					continue;
				}
				if (message.role === 'user') users.push(line);
				else if (message.role === 'tool' && (message.isError || message.skipped || message.noteChange || message.changedPaths?.length
					|| writes.has(message.toolName ?? ''))) effects.push(line);
				else if (message.role === 'tool') evidence.push(line);
				else replies.push(line);
			}
			const text = boundedHandoff([...users.reverse(), ...requested.reverse(), ...effects.reverse(),
				...reads.reverse(), ...evidence.reverse(), ...replies.reverse()], room);
			if (!text || text === previous?.text) return 'none';
			const next = { throughMessage, text };
			if (!await save(next).then(() => true, () => false)) return 'failed';
			ctx.signal.throwIfAborted();
			compact.summary = next;
			return 'saved';
		},
	};
	return compact;
}

import { isAbsolute, resolve } from 'node:path';
import { isFileBackupPath } from '../orchestration/storage/paths';
import { userPromptParts } from '../orchestration/context/contextBuilder';
import { backupToolName, deleteToolName, restoreToolName } from '../tools/backupTools';
import type { Message, RunState, RunStep, SavedRetry, SavedRun, SubagentView, ToolCall } from '../types';
import { isSteeringMessage } from '../runtime/continuationText';
import { blockId, retryNotice, timelineRows } from './chatTimeline';
import type { SteerRow, TimelineItem, ToolRow } from './chatTimeline';
import type { ChatExecution } from './context';
import { displayToolCall } from './toolPresentation';
import { actionTarget, toolKind } from './toolCardDetails';

export function toolRowId(messageId: string, callId: string): string {
	return `tool:${messageId}:${callId}`;
}

/** 用户在本轮插入的消息；跨对话投递另有来源标签，不在此列。 */
export function steerRow(message: Message): SteerRow | undefined {
	if (message.role !== 'user' || !message.id?.startsWith('steer:') || message.conversationSource) return undefined;
	const { instruction, refs, quotes } = userPromptParts(message);
	// 旧记录只记了技能输入的长度。
	const legacy = !message.taskPrompt && message.skillInputLength !== undefined;
	return { kind: 'steer', id: message.id, instruction: legacy ? message.content.slice(0, message.skillInputLength) : instruction, quotes,
		refs: [...refs, ...(message.imageRefs ?? []).flatMap((image) => image.kind === 'pasted' ? [{ path: image.path, pastedImage: true as const }] : [])],
		skillMentions: message.skillMentions, skillScope: message.skillScope,
		...(message.steerAt === undefined ? {} : { timestamp: message.steerAt }) };
}

function finalAnswerStart(state: RunState): number | undefined {
	if (state.status !== 'done' && state.status !== 'file-changes-done' && !(state.status === 'partial' && state.error)) return;
	const last = state.messages.at(-1);
	if (last?.role !== 'assistant' || last.incomplete || last.truncated || last.progressUpdate || last.toolCalls?.length
		|| last.rawAssistant?.stopReason === 'limit' || last.rawAssistant?.stopReason === 'tool-calls') return;
	let start = state.messages.length - 1;
	while (start > 0) {
		const previous = state.messages[start - 1];
		if (isSteeringMessage(previous)) {
			start--;
			continue;
		}
		if (previous?.role !== 'assistant' || previous.progressUpdate || previous.toolCalls?.length) break;
		// 旧版续写保留空的工具列表，但去掉原始响应。补做提示则没有工具列表。
		const legacyTruncation = !previous.metrics && !previous.rawAssistant && previous.toolCalls?.length === 0;
		if (!previous.truncated && !previous.incomplete && !legacyTruncation) break;
		start--;
	}
	return start;
}

export function recordedTimeline(state: RunState, step?: RunStep, retries?: SavedRun['retries']) {
	const items: TimelineItem[] = [];
	const occurrences = new Map<string, number>();
	const finished = new Set<string>();
	const answerStart = finalAnswerStart(state);
	const retriesAt = new Map<number, SavedRetry[]>();
	const noticePositions = new Map<string, number>();
	for (const retry of retries ?? []) {
		const position = Math.min(retry.beforeMessage, state.messages.length);
		const notices = retriesAt.get(position);
		if (notices) notices.push(retry);
		else retriesAt.set(position, [retry]);
	}
	function putRetries(index: number) {
		for (const { event, draft, blocks } of retriesAt.get(index) ?? []) {
			const { messageId } = event;
			const ordered = blocks ?? [
				...(draft?.content ? [{ type: 'text' as const, contentIndex: draft.textIndex ?? 0, text: draft.content }] : []),
				...(draft?.thinkingBlocks ?? []),
			].sort((a, b) => a.contentIndex - b.contentIndex);
			for (const block of ordered) {
				const id = blockId(messageId, block.type, block.contentIndex);
				if (block.type === 'text') {
					items.push({ kind: 'text', id, messageId, content: block.text, abandoned: true });
				} else if (!block.redacted) {
					items.push({ kind: 'thinking', id, messageId, content: block.thinking, durationMs: block.durationMs });
				}
			}
			const notice = retryNotice(event);
			const position = noticePositions.get(notice.id);
			if (position === undefined) {
				noticePositions.set(notice.id, items.length);
				items.push(notice);
			} else items[position] = notice;
		}
	}
	let assistant: Message | undefined;
	let assistantIndex = 0;
	let messageId: string | undefined;
	let results = new Map<string, Message>();
	const lastWithStep = step?.call && [...state.messages].reverse().find((message) => message.role === 'assistant'
		&& message.toolCalls?.some((call) => call.id === step.call?.id && call.name === step.call?.name));

	const flush = () => {
		if (!assistant || !messageId) return;
		const id = messageId;
		const raw = assistant.rawAssistant?.content ?? [];
		const calls = assistant.toolCalls ?? [];
		const rawCalls = raw.filter((block) => block.type === 'toolCall');
		const matchingText = raw.filter((block) => block.type === 'text').map((block) => block.text).join('') === assistant.content;
		const legacyOrder = !assistant.id && matchingText && rawCalls.length === calls.length
			&& rawCalls.every((block, index) => block.id === calls[index]?.id);
		const putTool = (call: ToolCall) => {
			const result = results.get(call.id);
			if (!result && (lastWithStep !== assistant || step?.call?.id !== call.id
				|| (step.phase !== 'tool' && step.phase !== 'approval'))) return;
			const item: ToolRow = { kind: 'tool', id: toolRowId(id, call.id), call };
			if (result) {
				item.result = {
					callId: call.id, content: result.content, isError: result.isError ?? false,
					...(result.execution && { execution: result.execution }),
					...(result.fileRead && { fileRead: result.fileRead }),
					...(result.approvalId && { approvalId: result.approvalId }),
					...(result.shellStatus && { shellStatus: result.shellStatus }),
					...(result.approvalReview && { approvalReview: result.approvalReview }),
					...(result.changedPaths?.length && { changedPaths: result.changedPaths }),
					...(result.generatedMedia?.length && { generatedMedia: result.generatedMedia }),
					...(result.generatedVideoJobId && { generatedVideoJobId: result.generatedVideoJobId }),
				};
				if (result.skipped) item.skipped = true;
			}
			items.push(item);
		};
			let attachedSummary = false;
			const putText = (content: string, index: number) => {
				if (!content) return;
				const segmentSummary = !attachedSummary ? assistant?.segmentSummary : undefined;
				if (segmentSummary) attachedSummary = true;
				items.push({
					kind: 'text', id: blockId(id, 'text', index), messageId: id, content,
					...(segmentSummary && { segmentSummary }),
					...(assistant?.progressUpdate && { progressUpdate: true }),
					...(answerStart !== undefined && assistantIndex >= answerStart ? { final: true } : {}),
				});
			};
		raw.forEach((block, index) => {
			if (block.type === 'text' && matchingText) putText(block.text, index);
			if (block.type === 'thinking' && !block.redacted && block.thinking.trim()) {
				items.push({ kind: 'thinking', id: blockId(id, 'thinking', index), messageId: id, content: block.thinking, durationMs: block.durationMs });
			}
			if (block.type === 'toolCall' && legacyOrder) {
				const call = calls.find(({ id }) => id === block.id);
				if (call) putTool(call);
			}
		});
		const fallbackThinking = assistant.thinkingBlocks ?? [];
		const textIndex = assistant.textIndex ?? Math.max(0, raw.findIndex((block) => block.type === 'text'));
		let putFallbackText = !matchingText;
		for (const block of fallbackThinking) {
			if (putFallbackText && textIndex < block.contentIndex) {
				putText(assistant.content, textIndex);
				putFallbackText = false;
			}
			if (block.thinking.trim()) {
				items.push({
					kind: 'thinking', id: blockId(id, 'thinking', block.contentIndex), messageId: id,
					content: block.thinking, durationMs: block.durationMs,
				});
			}
		}
		if (putFallbackText) putText(assistant.content, textIndex);
		if (!legacyOrder) calls.forEach(putTool);
		if (!assistant.incomplete) finished.add(id);
		assistant = undefined;
	};

	for (const [index, message] of state.messages.entries()) {
		if (retriesAt.has(index)) {
			flush();
			putRetries(index);
		}
		const steer = steerRow(message);
		if (message.subagentActivity) {
			flush();
			items.push({ kind: 'subagent', id: `subagent:${message.subagentActivity.id}`, activity: message.subagentActivity, content: message.content });
		} else if (message.role === 'user' && message.id?.startsWith('steer:') && message.conversationSource) {
			flush();
			items.push({ kind: 'conversation-delivery', id: message.id, source: message.conversationSource, content: message.content });
		} else if (steer) {
			flush();
			items.push(steer);
		} else if (message.role === 'assistant') {
			flush();
			assistant = message;
			assistantIndex = index;
			results = new Map();
			if (message.id) {
				messageId = message.id;
			} else {
				// 旧记录没有消息 id，内容指纹与同内容出现次数在追加记录时保持稳定。
				const content = JSON.stringify([message.rawAssistant?.timestamp, message.content, message.toolCalls?.map(({ id }) => id)]);
				let hash = 0;
				for (let i = 0; i < content.length; i++) hash = (Math.imul(31, hash) + content.charCodeAt(i)) | 0;
				const fingerprint = (hash >>> 0).toString(36);
				const occurrence = (occurrences.get(fingerprint) ?? 0) + 1;
				occurrences.set(fingerprint, occurrence);
				messageId = `legacy:${state.taskId}:${fingerprint}:${occurrence}`;
			}
		} else if (message.role === 'tool' && message.toolCallId) {
			results.set(message.toolCallId, message);
		}
	}
	flush();
	putRetries(state.messages.length);
	const answerMessage = answerStart === undefined ? undefined : state.messages.at(-1);
	return { items, messageId, finished, answerMessage };
}

function finalReply(items: readonly TimelineItem[]): string {
	let answer = '';
	for (const item of items) {
		if (item.kind === 'text' && item.final) answer += item.content;
	}
	return answer;
}

type FileBackupEntry = [backup: string, source: string];

function fileBackups(messages: readonly Message[]): FileBackupEntry[] {
	const backups = new Map<string, string>();
	for (const message of messages) {
		if (message.role !== 'tool' || message.isError !== false || message.skipped) continue;
		if (message.toolName === 'Write' || message.toolName === 'Edit' || message.toolName === 'NotebookEdit'
			|| message.toolName === deleteToolName) {
			// 自动备份的结果已随旧对话保存。直接读取内置文件工具的完成回执即可恢复。
			const receipt = /^(?:Updated|Deleted) ([^\r\n]+)\.\n(?:[^\r\n]+\n)*Backed up the original before (?:modification|deletion) to ([^\r\n]+)\.$/u.exec(message.content)
				?? /^已(?:更新|删除) ([^\r\n]+)。\n(?:[^\r\n]+\n)*(?:改动|删除)前的版本已备份到 ([^\r\n]+)。$/u.exec(message.content);
			const [, source, backup] = receipt ?? [];
			if (source && backup && isFileBackupPath(backup)) backups.set(backup, source);
			continue;
		}
		if (message.toolName !== backupToolName) continue;
		try {
			const record = JSON.parse(message.content) as { source?: unknown; backup?: unknown };
			if (typeof record?.source === 'string' && typeof record.backup === 'string'
				&& isFileBackupPath(record.backup)) {
				backups.set(record.backup, record.source);
			}
		} catch { /* A missing or incomplete tool result has no backup receipt. */ }
	}
	return Array.from(backups);
}

function fileBackupsByTurn(agents: readonly SubagentView[]) {
	const children = new Map(agents.flatMap((agent) => agent.runs.map((run) => [run.state.taskId, {
		state: run.state, caller: run.request.subagentCallerTaskId ?? agent.parentTaskId ?? agent.rootTaskId,
	}] as const)));
	const backupsByTurn = new Map<string, FileBackupEntry[]>();
	for (const [id, { state, caller }] of children) {
		const backups = fileBackups(state.messages);
		if (!backups.length) continue;
		let turn = caller;
		const visited = new Set([id]);
		while (!visited.has(turn)) {
			const ancestor = children.get(turn);
			if (!ancestor) {
				const prior = backupsByTurn.get(turn) ?? [];
				backupsByTurn.set(turn, [...prior, ...backups]);
				break;
			}
			visited.add(turn);
			turn = ancestor.caller;
		}
	}
	return backupsByTurn;
}

export function conversationFileBackups(history: readonly Pick<SavedRun, 'state'>[], current?: RunState | null,
	agents: readonly SubagentView[] = []) {
	const states = new Map(history.map(({ state }) => [state.taskId, state]));
	if (current) states.set(current.taskId, current);
	const children = fileBackupsByTurn(agents);
	const backups = new Map<string, string>();
	for (const state of states.values()) {
		if (state.status === 'running' || state.status === 'awaiting-approval' || state.status === 'idle') continue;
		for (const [backup, source] of [...fileBackups(state.messages), ...(children.get(state.taskId) ?? [])]) {
			backups.set(backup, source);
		}
	}
	return backups;
}

/** 本轮实际改动的文件：成功的文件工具按目标路径计，命令按观测到的改动路径计，按绝对位置去重。 */
export function turnChangedFiles(items: readonly TimelineItem[], vaultBase: string): number {
	const paths = new Set<string>();
	const add = (path: string) => paths.add(isAbsolute(path) ? path : resolve(vaultBase, path));
	for (const item of items) {
		if (item.kind !== 'tool' || !item.result || item.skipped) continue;
		const call = displayToolCall(item.call);
		const kind = toolKind(call.name);
		const fileTool = kind === 'write' || kind === 'edit' || kind === 'notebook'
			|| call.name === deleteToolName || call.name === restoreToolName;
		if (fileTool && !item.result.isError) {
			const path = actionTarget(call);
			if (path) add(path);
		}
		for (const path of item.result.changedPaths ?? []) add(path);
	}
	return paths.size;
}

export function chatTurnContent(execution: ChatExecution) {
	const messages = execution.state?.messages ?? [];
	// 插话各有自己的气泡，不再并入本轮开头的用户消息。
	const userMessages = messages.filter(({ role, subagentActivity, id }) => role === 'user' && !subagentActivity && !id?.startsWith('steer:'));
	const user = userMessages.map(({ content }) => content).join('\n\n');
	const userSource = userMessages[0]?.conversationSource;
	const rows = timelineRows(execution.items.filter(item => (item.kind !== 'text' || !item.final)
		&& (item.kind !== 'tool' || item.call.name !== 'SearchLocal')))
		.filter((row) => row.kind !== 'text' || row.content.trim());
	const answer = finalReply(execution.items);
	const hasReply = Boolean(answer.trim());
	const copyText = hasReply ? answer : rows.flatMap((row) => row.kind === 'text' && !row.progressUpdate ? [row.content] : []).join('');
	return { user, userSource, rows, answer, copyText, hasProcess: rows.length > 0, answerMessage: execution.answerMessage };
}

function latestReply(items: readonly TimelineItem[]): string {
	for (let i = items.length - 1; i >= 0; i--) {
		const item = items[i];
		if (item?.kind === 'text' && !item.abandoned && !item.progressUpdate && item.content.trim()) return item.content;
	}
	return '';
}

export function chatTurnPreview(execution: ChatExecution, instruction?: string, report?: SavedRun['subagentReport']) {
	const snippet = (value = '') => {
		const text = value.trimStart().slice(0, 321);
		const end = (text.codePointAt(319) ?? 0) > 0xffff ? 319 : 320;
		return text.slice(0, end).replace(/\s+/gu, ' ').trimEnd() + (end < text.length ? '…' : '');
	};
	const prompt = instruction || execution.state?.messages.find(({ role, subagentActivity }) => role === 'user' && !subagentActivity)?.content;
	const reply = report?.content || finalReply(execution.items) || latestReply(execution.items);
	return { prompt: snippet(prompt), reply: snippet(reply) };
}

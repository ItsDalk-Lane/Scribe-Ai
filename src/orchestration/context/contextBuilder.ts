import { createHash } from 'node:crypto';
import { approvedPlanContent } from '../../interaction/chatPlan';
import { goalCommandCallPrefix } from '../../interaction/chatGoal';
import { chatAcknowledgement, wantsOnlyTable } from '../../runtime/explicitReply';
import { nextToolAdvice } from '../../runtime/toolEfficiency';
import { deliveryProgress } from '../../runtime/deliveryCheck';
import { Buffer } from 'node:buffer';
import { setImmediate } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { submitPlanToolName } from '../../tools/planTools';
import { requestedHistoricalLine } from '../../tools/noteSources';
import { noteEvidence } from '../../tools/noteEvidence';
import { obsidianSearchToolName } from '../../tools/workspaceTools';
import type { App } from 'obsidian';
import { SkillAccessChangedError } from '../../skills/mentions';
import { readOnlySkillTools } from '../../tools/skillTools';
import { subagentActionWhileAnswering, subagentRequestTool } from '../../tools/subagentTools';
import { nextResponseSchema } from '../../tools/structuredOutputTool';
import { chatTaskReadTools } from '../../tools/chatTaskTools';
import { boundedTaskList, fullTaskList, placeTaskList } from './taskListContext';
import { dialogAttachmentLabel, dialogAttachmentList } from './dialogAttachments';
import { buildWorkspaceSystemPrompt, workspaceWording } from './workspacePrompt';
import { activeMode, buildSystemPrompt } from './systemPrompt';
import { withToolIntent } from '../../tools/support/toolInput';
import { canReplayActiveNote, checkpointAnchor, contextDate, contextProgress, environmentSnapshot, isPromptVisible, localCalendar, omitProgressUpdate } from './promptContext';
import { matchedMemoryPrefix, promptExpansion, promptMessage, promptText } from './promptXml';
import type { PromptCheckpoint } from './promptContext';
import { resolveToolPath, toolAbsolutePath } from '../../tools/support/pathUtils';
import { explicitWritingTargets } from '../../runtime/noteTargets';
import type { PromptSection } from './promptXml';
import { projectReceipts } from './receiptProjection';
import { manualSummaryContext } from './conversationHistory';
import { constraintReminder } from './chatConstraints';
import { shrinkToolResults, toolDirectoryPreview, toolResultPreview } from './toolResultBudget';
import { videoAttachments } from './videoAttachments';
import { createImageAttachments, userImageReferences } from './imageAttachments';
import { WRITING_RULE_FILENAME } from './writingRules';
import { ensureConversationViewDirectory } from '../storage/interactiveViews';
import { conversationIdPattern, SCRIBE_DATA_DIRECTORY, SKILL_LIBRARY } from '../storage/paths';
import { deferredSearchName, discoveredTools, replayDeferredSearch } from '../../tools/deferredTools';
import { aggregateFiles } from '../../tools/toolCatalog';
import { calculationContract, calculationPurpose, evidenceGuidance, independentCheck } from '../../runtime/calculationReply';
import { calculationGuide } from '../../tools/support/calculationCapabilities';
import { programRequestTool } from '../../tools/programmaticRead';
import { browserRequest, browserTaskTools, defaultToolLimit, excludesProgram, focusedToolNames, routingText, taskToolNames } from '../../tools/toolDiscovery';
import { conversationSearch } from '../../tools/conversationTools';
import { viewerEnabled } from '../../tools/external/browserHost';
import { sceneTools } from '../../tools/toolVisibility';
import { webFetchToolName, webSearchToolName } from '../../tools/external/webTools';
import { maxSelectedNoteBytes, selectedDataShapes, selectedFolder, selectedNotes, type SelectedNote } from './selectedNotes';
import { analysisReportSections, attachmentResults } from './analysisReports';
import type { ContextBuilder, ContextCompaction, Message, ModelRequest, NoteRef, RunContext, RunSummary, TaskRequest, ToolCall, ToolRegistry } from '../../types';

const referencePrefix = '\n\nReferences for this task: ';
const legacyReferencePrefix = '\n\n本次任务的资料引用：';
const quotePrefix = '\n\nQuoted conversation excerpts (reference only)\n';
const legacyQuotePrefix = '\n\n聊天中选中的引文（仅供参考）\n';
export const collaborationUpdatePrefix = 'Collaboration update\n';

function hasWebSearchResults(message: Message | undefined): boolean {
	if (!message || message.isError || message.truncated) return false;
	try {
		const result = JSON.parse(message.content) as { results?: unknown } | null;
		return Array.isArray(result?.results) && result.results.length > 0;
	} catch {
		return false;
	}
}

function applicationGoalMessage(message: Message): Message | null | undefined {
	if (message.toolCalls?.length === 1 && message.toolCalls[0]?.id.startsWith(goalCommandCallPrefix)) return null;
	if (message.toolCallId?.startsWith(goalCommandCallPrefix)) {
		const exit = message.execution?.exitCode;
		return promptMessage({ tag: 'reference-material', text: 'Application receipt for running the user-specified command\n'
			+ (typeof exit === 'number' ? `Actual exit code ${exit}\n` : 'No verifiable exit code\n') + message.content });
	}
	return undefined;
}

function noticeSection(notice: NonNullable<TaskRequest['subagentNotice']>): PromptSection {
	return { tag: 'collaboration-update', text: collaborationUpdatePrefix + JSON.stringify([{
		id: notice.id, from: notice.agentId, kind: notice.kind,
		...(notice.name && { agentName: notice.name }),
		...(notice.path && { path: notice.path }),
		...(notice.status && { status: notice.status }),
	}]) };
}

export function taskMessage(request: TaskRequest): Message {
	const { instruction, refs, chatQuotes, skillMentions, skillScope, skillNotePaths, intent, goalContext } = request;
	if (intent === 'review') return { role: 'user', content: instruction, taskPrompt: { instruction: instruction.length, references: 0, quotes: 0 } };
	const plan = approvedPlanContent(request);
	const imageRefs = request.conversationSource ? [] : userImageReferences(request);
	const visibleRefs = request.subagentCallerTaskId ? refs : refs.filter(({ pastedImage }) => !pastedImage);
	const references = visibleRefs.length ? `${referencePrefix}${JSON.stringify(visibleRefs)}` : '';
	const quotes = chatQuotes?.length ? `${quotePrefix}${JSON.stringify(chatQuotes)}` : '';
	const notice = request.subagentNotice;
	return {
		role: 'user',
		...(request.memoryGrant && { memoryGrant: request.memoryGrant }),
		...(request.conversationSource && { conversationSource: request.conversationSource }),
		...(imageRefs.length && { imageRefs }),
		...(skillMentions?.length && { skillMentions }),
		...(skillScope && { skillScope }),
		...(skillNotePaths && { skillNotePaths }),
		...(!request.conversationSource && instruction.includes('$') && { skillInputLength: instruction.length }),
		taskPrompt: { instruction: instruction.length, references: references.length, quotes: quotes.length,
			...(request.subagentCallerTaskId && { assignment: true }),
			...(notice && { notice: true }),
			...(plan?.markdown && { approvedPlan: [plan.instruction.length, instruction.length - plan.markdown.length] }) },
		// 来稿的编号和读取路径要随本轮一起交给模型，否则它无法核对或读取完整原文。
		...(notice && { promptSections: [noticeSection(notice)] }),
		content: instruction + references + quotes + (goalContext ? `\n\n${goalContext}` : ''),
	};
}

/** 界面据此还原用户消息的原文、资料和引文，各段长度由写入时的 taskPrompt 记录。 */
export function userPromptParts(message: Message): { instruction: string; refs: NoteRef[]; quotes: string[] } {
	const prompt = message.taskPrompt;
	if (!prompt) return { instruction: message.content, refs: [], quotes: [] };
	const parse = (text: string): unknown[] => {
		try {
			const value: unknown = JSON.parse(text);
			return Array.isArray(value) ? value : [];
		} catch {
			return [];
		}
	};
	const at = prompt.instruction;
	const refStart = message.content.startsWith(referencePrefix, at) ? referencePrefix.length
		: message.content.startsWith(legacyReferencePrefix, at) ? legacyReferencePrefix.length : referencePrefix.length;
	const quoteAt = at + prompt.references;
	const quoteStart = message.content.startsWith(quotePrefix, quoteAt) ? quotePrefix.length
		: message.content.startsWith(legacyQuotePrefix, quoteAt) ? legacyQuotePrefix.length : quotePrefix.length;
	return {
		instruction: message.content.slice(0, at),
		refs: parse(message.content.slice(at + refStart, quoteAt)) as NoteRef[],
		quotes: parse(message.content.slice(quoteAt + quoteStart, quoteAt + prompt.quotes)) as string[],
	};
}

const replyPreview = '… (only the tail of the previous reply is provided for continuation)\n';

export class ContextBudgetError extends Error {
	readonly minimumBytes?: number;
	readonly budgetBytes?: number;
	constructor(message: string, details?: { minimumBytes?: number; budgetBytes?: number }) {
		super(message);
		this.minimumBytes = details?.minimumBytes;
		this.budgetBytes = details?.budgetBytes;
	}
}

function bytes(value: unknown): number {
	return Buffer.byteLength(JSON.stringify(value));
}

const messageOverhead = 32;

function messageBytes(message: Message): number {
	const { role, toolCalls, toolCallId, toolName, isError, rawAssistant, toolsAdded, toolsRemoved } = message;
	const blocks = rawAssistant?.content.map((block) => {
		if (block.type !== 'thinking' || block.durationMs === undefined) return block;
		const { durationMs: _duration, ...sent } = block;
		return sent;
	});
	if (blocks) return messageOverhead + bytes(blocks);
	const extra = promptExpansion(message);
	const content = extra === undefined ? promptText(message) : message.content;
	return messageOverhead + (extra ?? 0) + bytes({ role, content, toolCalls, toolCallId, toolName, isError,
		...(toolsAdded?.length && { toolsAdded }), ...(toolsRemoved?.length && { toolsRemoved }) });
}

function insertToolEvents(messages: Message[], events: readonly ToolWindowEvent[]): { messages: Message[]; missing: boolean } {
	if (!events.length) return { messages, missing: false };
	const groups = new Map<number, { removed: string[]; tools: ToolSpec[] }>();
	for (const event of events) {
		const at = anchorBoundary(messages, event.anchor);
		if (at === undefined) return { messages, missing: true };
		const group = groups.get(at) ?? { removed: [], tools: [] };
		if (event.removed?.length) group.removed.push(...event.removed);
		if (event.tools?.length) group.tools.push(...event.tools);
		groups.set(at, group);
	}
	const result: Message[] = [];
	let cursor = 0;
	for (const index of [...groups.keys()].sort((a, b) => a - b)) {
		while (cursor < index) result.push(messages[cursor++]!);
		const group = groups.get(index)!;
		const removed = [...new Set(group.removed)];
		if (!group.tools.length && !removed.length) continue;
		result.push({ role: 'system', content: '',
			...(group.tools.length && { toolsAdded: group.tools }),
			...(removed.length && { toolsRemoved: removed }) });
	}
	while (cursor < messages.length) result.push(messages[cursor++]!);
	return { messages: result, missing: false };
}

function currentTailReserve(messages: readonly Message[], instruction: string): number {
	let total = 0;
	for (let index = 1; index < messages.length; index++) {
		const message = messages[index]!;
		if (message.role === 'tool') {
			const directory = toolDirectoryPreview(message);
			total += directory
				? messageBytes({ ...message, content: directory.render(1) })
				: messageBytes({ ...message, content: toolResultPreview(message, instruction, true).render(0) });
		} else total += messageBytes(message);
	}
	return total;
}

function toolEventReserve(events: readonly ToolWindowEvent[]): number {
	let total = 0;
	for (const event of events) {
		total += messageOverhead + bytes({ role: 'system', content: '',
			...(event.tools?.length && { toolsAdded: event.tools }),
			...(event.removed?.length && { toolsRemoved: event.removed }) });
	}
	return total;
}

function parseToolSearchMessages(messages: readonly Message[], fromIndex: number,
	keys: readonly (string | undefined)[]): { anchor: string; entries: Record<string, unknown>[] }[] {
	const batches = new Map<string, Record<string, unknown>[]>();
	for (let index = Math.max(0, fromIndex); index < messages.length; index++) {
		const message = messages[index]!;
		if (message.role !== 'tool' || message.skipped || message.isError) continue;
		if (message.toolName !== deferredSearchName && message.toolName !== 'search_mcp_tools') continue;
		if (!message.content.startsWith('{')) continue;
		let page: unknown;
		try { page = JSON.parse(message.content); } catch { continue; }
		const tools = page && typeof page === 'object' && Array.isArray((page as { tools?: unknown }).tools)
			? (page as { tools: unknown[] }).tools : undefined;
		if (!tools) continue;
		let end = index;
		while (end + 1 < messages.length && messages[end + 1]?.role === 'tool') end++;
		const anchor = keys[end] ?? keys[index];
		if (!anchor) continue;
		const entries = tools.filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === 'object'
			&& !Array.isArray(entry) && typeof (entry as { name?: unknown }).name === 'string');
		if (!entries.length) continue;
		batches.set(anchor, [...batches.get(anchor) ?? [], ...entries]);
	}
	return [...batches.entries()].map(([anchor, entries]) => ({ anchor, entries }));
}

function historyBytes(messages: Message[]): number {
	return messages.reduce((total, message) => total + messageBytes(message), 0);
}

function budgetMessages(history: Message[], current: Message[], budget: number, latest: number, instruction: string) {
	let otherBytes = 0;
	let toolBytes = 0;
	let minimumToolBytes = 0;
	for (const messages of [history, current]) {
		for (const message of messages) {
			// 一旦已知超额，缩短流程就必须逐条计量工具回执。沿用它的原始总量，避免继续重复序列化。
			if (message.role !== 'tool') otherBytes += messageBytes(message);
			else {
				minimumToolBytes += messageOverhead;
				if (otherBytes + toolBytes <= budget) toolBytes += messageBytes(message);
			}
		}
	}
	if (otherBytes + toolBytes <= budget) return { history, current, originalBytes: otherBytes + toolBytes };
	const result = shrinkToolResults(history, current, Math.floor(budget / 2), latest, messageBytes, instruction, minimumToolBytes);
	return { history: result.history, current: result.current, originalBytes: otherBytes + result.originalToolBytes };
}

function skillDirectoryEntry(line: string): string {
	try {
		const row: unknown = JSON.parse(line);
		if (Array.isArray(row) && row.length === 2) return JSON.stringify(row[0]);
	} catch { /* Legacy directory lines are matched verbatim. */ }
	return line;
}

export function inputBytes({ messages, system, tools, responseSchema }: ModelRequest): number {
	return 128 + bytes(responseSchema ? [system, tools, responseSchema] : [system, tools]) + historyBytes(messages);
}

function startsGroup(message: Message, history: boolean): boolean {
	return history ? message.role === 'user' && Boolean(message.content) : message.role !== 'tool' && !message.promptSections?.length;
}

/** 从最近消息往前保留，历史按用户问答分组，当前任务按完整工具批次分组。 */
function keepRecent(messages: Message[], budget: number, history: boolean): Message[] {
	let start = messages.length;
	for (let index = start - 1; index >= 0; index--) {
		const message = messages[index]!;
		budget -= messageBytes(message);
		if (budget < 0) break;
		if (startsGroup(message, history)) start = index;
	}
	return messages.slice(start);
}

function omitEmptyReplies(messages: Message[]): Message[] {
	return messages.every(isPromptVisible) ? messages : messages.filter(isPromptVisible);
}

// 缩短回执会生成新消息。各保留段都是原区间的连续后缀，只需核对最终送出的部分。
function countShortened(kept: Message[], original: Message[], start: number): number {
	let count = 0;
	for (let i = 0; i < kept.length; i++) {
		const message = kept[i]!;
		if (message.role === 'tool' && message !== original[start + i]) count++;
	}
	return count;
}

const questionTools = new Set([...readOnlySkillTools, 'Read', 'Glob', 'Grep', obsidianSearchToolName, 'read_subagent_result']);

export function canUseToolWhileAnswering(tool: string | ToolCall): boolean {
	const name = typeof tool === 'string' ? tool : tool.name;
	return questionTools.has(name) || chatTaskReadTools.has(name) || subagentActionWhileAnswering(tool);
}

function retainedAgreements(agreements: string[], budget: number): Message | undefined {
	const intro = 'The following are explicit agreements stated earlier by the user in this conversation, in chronological order. Follow them only when still applicable to this turn; newer user instructions win on conflict. Do not redo old tasks.';
	const allowance = Math.min(2_048, budget);
	let notes = '';
	for (let index = agreements.length - 1; index >= 0; index--) {
		const next = `\n- ${agreements[index]}${notes}`;
		if (messageBytes({ role: 'user', content: intro + next }) > allowance) break;
		notes = next;
	}
	return notes ? { role: 'user', content: intro + notes } : undefined;
}

function finalEvidencePage(message: Message): boolean {
	if (message.role !== 'tool' || message.toolName !== obsidianSearchToolName || message.isError !== false || message.truncated || message.skipped) return false;
	try {
		const page: unknown = JSON.parse(message.content);
		return !!page && typeof page === 'object' && 'complete' in page && page.complete === true && !('nextOffset' in page)
			&& 'notes' in page && Array.isArray(page.notes) && page.notes.length > 0;
	} catch { return false; }
}

function completeReadSearch(instruction: string, result: Message): PromptSection[] | undefined {
	const page = result.fileRead;
	if (result.role !== 'tool' || result.toolName !== 'Read' || result.isError !== false || result.truncated || result.incomplete
		|| !page || page.start !== 0 || page.end !== page.lineCount || page.lineCount === 0
		|| /(?:正则|通配|模糊匹配|忽略大小写|regex|regular expression|case.insensitive)/iu.test(instruction)) return;
	if (!/(?:原句|原文|行号|匹配|检索|搜索|含有?\s*[“「『"]|line numbers?|verbatim)/iu.test(instruction)) return;
	const terms = [...new Set(Array.from(instruction.matchAll(/(?:“([^”\r\n]{1,48})”|「([^」\r\n]{1,48})」|『([^』\r\n]{1,48})』|"([^"\r\n]{1,48})")/gu),
		match => (match[1] ?? match[2] ?? match[3] ?? match[4])!.trim()))]
		.filter(term => term && !/[/.]/u.test(term));
	if (!terms.length || terms.length > 8) return;
	const rows = result.content.split('\n').slice(1);
	if (rows.length !== page.lineCount || rows.some((line, index) => !line.startsWith(`${index + 1}\t`))) return;
	const body = rows.map(line => line.slice(line.indexOf('\t') + 1));
	const sections = noteEvidence(body.join('\n'), [], terms);
	const index = sections.map(({ name, matches }) => ({ term: name, hits: rows.filter((_line, i) => body[i]!.includes(name)), sections: matches }));
	const text = JSON.stringify({ totalLines: page.lineCount, index });
	if (Buffer.byteLength(text) > 2_400) return;
	return [
		{ tag: 'reference-material', text: 'All literal matching lines and matching sections from the full read\n' + text },
		{ tag: 'system-reminder', text: 'The application has already checked the listed literal terms across this full text; do not re-search those terms. When the task refers to a matching section, cite actual body line numbers. Semantic judgments still rely on the source text; continue querying for other scopes or conditions.' },
	];
}

const noteSourceHint = 'If this turn asks to verify an earlier note version, even when the summary omits the filename, use Read on note-source:list and then retrieve and verify the version by source ID and original line number.';

function oldLineOnly(instruction: string): boolean {
	return /(?:以当时读到的版本为准|仅核对(?:该|这|旧版第).{0,10}行)/u.test(instruction)
		&& !/(?:留存|工作记录|样本|聊天记录|整理|总结|汇总|归纳|结合|其他文件|所有文件|对照全部|逐段|还要|另外|顺便|同时)/u.test(instruction);
}

function shortenAcknowledgedRecords(history: Message[]): Message[] {
	return history.map((message, index) => {
		if (message.role !== 'user' || message.taskPrompt?.notice || message.taskPrompt?.assignment
			|| message.id || message.conversationSource || message.imageRefs?.length || message.skillMentions?.length) return message;
		const { instruction, refs, quotes } = userPromptParts(message);
		const boundary = instruction.indexOf('\n');
		if (boundary < 0 || instruction.length - boundary <= 512 || quotes.length || message.taskPrompt?.references || message.taskPrompt?.quotes) return message;
		const acknowledgement = chatAcknowledgement({ instruction, refs, conversationId: '' });
		const reply = history[index + 1];
		if (!acknowledgement || reply?.role !== 'assistant' || reply.content !== acknowledgement || reply.rawAssistant
			|| reply.toolCalls?.length || reply.reportedUsage || reply.incomplete) return message;
		const content = instruction.slice(0, boundary).trimEnd() + '\n(This batch of records is already saved in chat.)';
		return { ...message, content, taskPrompt: { instruction: content.length, references: 0, quotes: 0 } };
	});
}

function runSummaryMessage(summary: RunSummary): Message {
	return promptMessage({ tag: 'reference-material', text: `Current task handoff summary (reference only)\nVerified tool receipts saved by the app. Reuse completed reads/writes, finish remaining steps, and verify unknown outcomes first.\n\n${summary.text}` });
}

/** 摘要按原始记录取材。限定出处表的作用域，让等待发送的请求可以释放已裁掉的历史副本。 */
function summarizeOriginals(ctx: RunContext, originals: ReadonlyMap<Message, Message>): RunContext['summarizeHistory'] {
	const summarize = ctx.summarizeHistory;
	if (!summarize) return;
	return (dropped, room, budget, proactive) => {
		const selected = new Set<Message>();
		for (const message of dropped) {
			const stored = originals.get(message) ?? message;
			const source = ctx.historySources?.get(stored);
			if (source?.originals) for (const item of source.originals) selected.add(item);
			else selected.add(source?.original ?? stored);
		}
		return summarize(selected, room, budget, proactive);
	};
}

async function fitMessages(ctx: RunContext, rawCurrent: Message[], budget: number, maxBytes: number,
	reason: ContextCompaction['reason'], canonical: Message[], originals: ReadonlyMap<Message, Message>,
): Promise<{ messages: Message[]; compacted: boolean; compactionId?: string; windowKey?: string }> {
	const originalHistory = omitEmptyReplies(ctx.history ?? []);
	const originalCurrent = omitEmptyReplies(rawCurrent);
	const first = originalCurrent.slice(0, 1);
	let latest = originalCurrent.length - 1;
	const continuing = originalCurrent.length > 1 && originalCurrent[latest]?.role === 'user';
	// 插话和续写提示与前一条回复或工具批次一并保留。
	while (latest > first.length && originalCurrent[latest]?.role === 'user') latest--;
	while (originalCurrent[latest]?.role === 'tool') latest--;
	latest = Math.max(latest, first.length);

	const summary = ctx.runCompaction?.summary;
	const instruction = ctx.task.request.instruction;
	const { history, current, originalBytes } = budgetMessages(originalHistory, originalCurrent, budget, latest, instruction);
	const soft = ctx.softContextBytes;
	const mayPrepare = soft !== undefined && ctx.preparedHistory && originalHistory.length > 1
		&& maxBytes - budget + originalBytes > soft;
	// 全部可见消息都能原样发出时，无需反向重算每个分组。已有摘要、预整理及不完整的组仍走完整流程。
	const fits = originalBytes <= budget && reason !== 'overflow' && !summary && !mayPrepare
		&& (!originalHistory.length || startsGroup(originalHistory[0]!, true))
		&& (latest === first.length || startsGroup(originalCurrent[first.length]!, false));
	const ready = fits ? ctx.preparedHistory?.() : undefined;
	if (fits && !ready) {
		return { messages: [...originalHistory, ...originalCurrent], compacted: false };
	}
	const middleEnd = latest < originalCurrent.length ? rawCurrent.indexOf(originalCurrent[latest]!) : rawCurrent.length;
	const previous = summary && summary.throughMessage <= middleEnd ? summary : undefined;
	const existing = previous ? runSummaryMessage(previous) : undefined;
	const existingBytes = existing ? messageBytes(existing) : 0;
	const covered = previous ? omitEmptyReplies(rawCurrent.slice(0, previous.throughMessage)).length : first.length;

	let tail = current.slice(latest);
	const tailBudget = budget - historyBytes(first);
	const tailBytes = historyBytes(tail);
	const compactCurrent = ctx.runCompaction && (latest > covered || previous) && historyBytes(current.slice(covered, latest)) + tailBytes + existingBytes > tailBudget;
	let summaryReserve = 0;
	if (compactCurrent || tailBytes > tailBudget) {
		const reply = tail[0];
		const partial = continuing && reply?.role === 'assistant' && !reply.rawAssistant && !reply.toolCalls?.length ? reply : undefined;
		const directories = tail.map(toolDirectoryPreview);
		const previews = tail.map((message, index) => message.role === 'tool' && message.content && !directories[index]
			? toolResultPreview(message, instruction, true) : undefined);
		const limitMessage = (message: Message, index: number, keep: number): Message => {
			if (message === partial && message.content.length > keep) {
				const end = keep ? message.content.slice(-keep).replace(/^[\uDC00-\uDFFF]/u, '') : '';
				return { ...message, content: replyPreview + end };
			}
			const content = directories[index]?.render(0) ?? previews[index]?.render(keep);
			return content !== undefined && content !== message.content ? { ...message, content } : message;
		};
		const minimum = tail.map((message, index) => limitMessage(message, index, 0));
		const room = tailBudget - historyBytes(minimum);
		const expandable = previews.filter((preview) => preview && preview.length > 0).length + Number(Boolean(partial?.content));
		const canShorten = expandable > 0 || directories.some(Boolean);
		if (room < 0 || (!canShorten && tailBytes > tailBudget)) {
			const overheadBytes = maxBytes - budget;
			const minimumBytes = overheadBytes + historyBytes(first) + (canShorten ? historyBytes(minimum) : tailBytes);
			const message = budget < 0
				? '系统提示、工具定义或工作区规则已超出当前模型窗口预算，请检查模型上下文窗口设置或减少已启用的工具/规则。'
				: '本次指令、写作规则或工具请求超出当前模型上下文预算，请缩小范围或调大模型上下文窗口后重试。';
			throw new ContextBudgetError(message, { minimumBytes, budgetBytes: maxBytes });
		}
		// 在展开最新结果的普通正文之前，为较早的已读证据和已完成回执留空间。
		if (compactCurrent) summaryReserve = Math.max(0, Math.min(4_600, Math.max(existingBytes, Math.floor(tailBudget / 2)),
			canShorten ? room : tailBudget - tailBytes));
		let spare = room - summaryReserve;
		if (tailBytes > tailBudget - summaryReserve) {
			// 先给最近一批搜索结果留完整参数，再分配普通工具输出的预览空间。
			for (const [index, directory] of directories.entries()) {
				if (!directory) continue;
				const baseSize = messageBytes(minimum[index]!);
				for (let count = directory.length; count > 0; count--) {
					const complete = { ...tail[index]!, content: directory.render(count) };
					const cost = messageBytes(complete) - baseSize;
					if (cost > spare) continue;
					minimum[index] = complete;
					spare -= cost;
					break;
				}
			}
			// 以实际序列化字节均分，短结果用不完的额度留给后面的长结果。结构化回执只展开完整条目。
			let remaining = expandable;
			const order = tail.map((message, index) => ({ index, cost: messageBytes(message) - messageBytes(minimum[index]!) }))
				.filter(({ index }) => (previews[index]?.length ?? 0) > 0 || tail[index] === partial).sort((a, b) => a.cost - b.cost);
			for (const { index, cost } of order) {
				const original = tail[index]!;
				const share = Math.floor(spare / remaining--);
				if (cost <= share) {
					minimum[index] = original;
					spare -= cost;
					continue;
				}
				const base = messageBytes(minimum[index]!);
				let low = 1, high = previews[index]?.length ?? original.content.length;
				while (low <= high) {
					const keep = Math.floor((low + high) / 2);
					const result = limitMessage(original, index, keep);
					if (messageBytes(result) - base > share) high = keep - 1;
					else { minimum[index] = result; low = keep + 1; }
				}
				spare -= messageBytes(minimum[index]!) - base;
			}
			tail = minimum;
		}
	}

	const spare = tailBudget - (compactCurrent || tailBytes > tailBudget ? historyBytes(tail) : tailBytes);
	let runNote = existingBytes <= spare ? existing : undefined;
	let throughMessage = runNote ? previous?.throughMessage : undefined;
	let middle = current.slice(runNote ? covered : first.length, latest);
	let runStatus: ContextCompaction['summary'] = runNote ? 'reused' : 'none';
	const available = spare - (runNote ? existingBytes : 0);
	const agreements = ctx.constraintLedger ? [] : ctx.agreements ?? [];
	const reservedAgreement = agreements.length && historyBytes(history) > available - historyBytes(keepRecent(middle, available, false))
		? retainedAgreements(agreements, available) : undefined;
	const agreementBytes = reservedAgreement ? messageBytes(reservedAgreement) : 0;
	const summaryRoom = Math.min(4_600, spare - agreementBytes,
		Math.max(summaryReserve, Math.min(Math.floor(budget / 4), Math.floor((spare - agreementBytes) / 2))));
	if (ctx.runCompaction && summaryRoom > 320 && (Boolean(compactCurrent) || historyBytes(middle) > available - agreementBytes)) {
		const keep = keepRecent(middle, spare - agreementBytes - Math.max(summaryRoom, runNote ? existingBytes : 0), false);
		const removed = originalCurrent[latest - keep.length - 1]!;
		const through = Math.min(rawCurrent.indexOf(removed) + 1, canonical.length);
		const status = await ctx.runCompaction.summarize(canonical, through, summaryRoom);
		if (status === 'saved' && ctx.runCompaction.summary) {
			const saved = ctx.runCompaction.summary;
			runNote = runSummaryMessage(saved);
			throughMessage = saved.throughMessage;
			middle = current.slice(omitEmptyReplies(rawCurrent.slice(0, saved.throughMessage)).length, latest);
			runStatus = 'saved';
		} else if (status === 'failed') runStatus = 'failed';
	}

	const chatRoom = spare - (runNote ? messageBytes(runNote) : 0);
	const kept = (room: number) => {
		const recent = keepRecent(middle, room, false);
		return { earlier: keepRecent(history, room - historyBytes(recent), true), recent };
	};
	const { earlier, recent } = kept(chatRoom);
	const prepared = ready ?? ctx.preparedHistory?.();
	// 摘要边界和审计均按模型可见消息回溯到同一条历史记录，无需提前复制全部出处。
	const sourceOf = (message: Message) => ctx.historySources?.get(originals.get(message) ?? message);
	const through = prepared ? originalHistory.findLastIndex(message => sourceOf(message)?.source.taskId === prepared.throughTaskId) : -1;
	const preparedNote = through >= 0 && prepared?.text ? promptMessage({ tag: 'reference-material',
		text: `Earlier conversation summary (reference only)\nNewer user decisions take precedence. Determine command success solely from exit codes; use SearchChatHistory by keyword when detailed records are needed.\n\n${prepared.text}` }) : undefined;
	const retained = earlier.length < history.length && agreements.length ? retainedAgreements(agreements, chatRoom) : undefined;
	const room = chatRoom - (retained ? messageBytes(retained) : 0);
	const fitted = retained ? kept(room) : { earlier, recent };
	const historyRoom = room - historyBytes(fitted.recent);
	const historySummaryRoom = Math.min(
		4_600,
		historyRoom,
		fitted.earlier.length === 0 ? historyRoom : Math.max(Math.floor(budget / 4), Math.floor(historyRoom / 2)),
	);
	const dropped = history.length - fitted.earlier.length;
	const applyPrepared = Boolean(preparedNote && messageBytes(preparedNote) <= historySummaryRoom && through + 1 >= dropped);
	const historical = !applyPrepared && dropped > 0 && historySummaryRoom >= 448
		? await ctx.summarizeHistory?.(new Set(originalHistory.slice(0, dropped)), historySummaryRoom, maxBytes) : undefined;
	const candidate = historical?.text ? promptMessage({ tag: 'reference-material',
		text: `Earlier conversation summary (reference only)\nNewer user decisions take precedence. Tasks and paths in the summary are only for understanding progress, citing, or verifying under the current task.\n\n${historical.text}`,
	}) : undefined;
	const historyNote = applyPrepared ? preparedNote : candidate && messageBytes(candidate) <= historySummaryRoom ? candidate : undefined;
	const keptHistory = applyPrepared ? keepRecent(history.slice(through + 1), historyRoom - messageBytes(preparedNote!), true)
		: historyNote ? keepRecent(history, historyRoom - messageBytes(historyNote), true) : fitted.earlier;
	if (soft !== undefined && ctx.preparedHistory && history.length > 1 &&
		maxBytes - budget + (applyPrepared ? historyBytes(keptHistory) + historyBytes(originalCurrent) : originalBytes)
			+ (historyNote ? messageBytes(historyNote) : 0) > soft) {
		const retained = keepRecent(history, Math.floor(historyBytes(history) / 3), true);
		const prepareThrough = Math.min(history.length - 1, history.length - retained.length);
		if (prepareThrough > through + 1 && historySummaryRoom >= 768) {
			const dropped = new Set(originalHistory.slice(0, prepareThrough));
			void setImmediate(undefined, { signal: ctx.signal }).then(() => ctx.summarizeHistory?.(dropped, historySummaryRoom, maxBytes, true)).catch(() => undefined);
		}
	}
	const messages = [
		...(historyNote ? [historyNote] : []), ...(retained ? [retained] : []), ...keptHistory,
		...first, ...(runNote ? [runNote] : []), ...fitted.recent, ...tail,
	];
	const historyCut = history.length - keptHistory.length;
	const currentCut = latest - fitted.recent.length;
	const shortenedToolResults = countShortened(keptHistory, originalHistory, historyCut)
		+ countShortened(fitted.recent, originalCurrent, currentCut) + countShortened(tail, originalCurrent, latest);
	const compacted = Boolean(historyCut || currentCut > first.length || shortenedToolResults || reason === 'overflow');
	if (!compacted) return { messages, compacted };

	const references = (messages: Message[], from: number, to: number) => messages.slice(from, to)
		.map((message, index) => {
			const history = messages === originalHistory;
			const known = history ? sourceOf(message) : undefined;
			let source = known?.source;
			if (!source) {
				const position = history ? ctx.history?.indexOf(message) ?? -1 : rawCurrent.indexOf(message);
				source = { taskId: ctx.task.id, ...(history || position >= canonical.length
					? { derivedIndex: position } : { messageIndex: position }) };
			}
			return { index: from + index, role: message.role, source,
				id: known?.original?.id ?? message.id ?? message.toolCallId ?? undefined };
		});
	const runRequestId = runNote ? ctx.runCompaction?.summary?.requestId : undefined;
	const summaryRequestIds = [...new Set([applyPrepared ? prepared?.requestId : historical?.requestId, runRequestId].filter((id): id is string => Boolean(id)))];
	const id = randomUUID();
	const compaction: ContextCompaction = {
		id, reason, tokenMethod: 'utf8-bytes-divided-by-four', summaryRequestIds,
		removed: { history: references(originalHistory, 0, historyCut),
			current: references(originalCurrent, first.length, currentCut) },
		retained: { history: references(originalHistory, historyCut, history.length),
			current: [...references(originalCurrent, 0, first.length), ...references(originalCurrent, currentCut, originalCurrent.length)] },
		summaryText: [historyNote?.promptSections?.[0]?.text, runNote?.promptSections?.[0]?.text].filter((text): text is string => Boolean(text)),
		summaryRequestId: runRequestId,
		summary: runStatus === 'none' ? applyPrepared ? 'reused' : historical?.status ?? 'none' : runStatus,
		droppedHistory: history.length - keptHistory.length,
		droppedCurrent: latest - first.length - fitted.recent.length,
		shortenedToolResults,
		...(throughMessage !== undefined && { throughMessage }),
		// 压缩只改模型可见上下文，原文仍在记录里；这里留下前后规模与被丢弃的区间。
		beforeTokens: Math.ceil(originalBytes / 4),
		afterTokens: Math.ceil(historyBytes(messages) / 4),
		...(history.length > keptHistory.length && { droppedHistoryRange: { from: 0, to: history.length - keptHistory.length } }),
		...(latest - first.length > fitted.recent.length && {
			droppedCurrentRange: { from: first.length, to: first.length + (latest - first.length - fitted.recent.length) } }),
	};
	await ctx.record?.({ type: 'context-compaction', compaction });
	const windowKey = JSON.stringify([
		historyCut ? compaction.retained?.history[0]?.source ?? compaction.removed?.history.at(-1)?.source : null,
		currentCut > first.length ? [ctx.task.id, throughMessage ?? currentCut] : null,
		reason,
	]);
	return { messages, compacted, compactionId: id, windowKey };
}

export function createContextBuilder(registry: ToolRegistry, app?: App): ContextBuilder {
	const imagesFor = createImageAttachments(app);
	const taskDeliveries = new WeakMap<RunContext['task'], ReturnType<typeof placeTaskList>>();
	return {
		build: async (ctx, savedCurrent, maxBytes, reason = 'budget') => {
			if (!ctx.permissions.canSendOutbound()) throw new Error('本次任务未授权使用模型服务。');
			const resumed = ctx.resumeEvidence;
			const versions = await resumed?.versions();
			const current = resumed && versions ? savedCurrent.map((message) => resumed.project(message, versions)) : savedCurrent;
			if (versions && ctx.runCompaction && [...versions.values()].includes(false)) ctx.runCompaction.summary = undefined;
			const notes = ctx.inbox?.() ?? [];
			const answering = notes.some(({ kind }) => kind === 'question');
			const read = registry.find('read_skill');
			const autoAllowed = Boolean(read && ctx.permissions.canCallTool(read));
			const skills = await ctx.skillRun?.project(current, autoAllowed);
			const responseSchema = nextResponseSchema(current);
			const { intent, reviewMaterial } = ctx.task.request;
			const review = intent === 'review';
			const generic = ctx.task.request.workspace?.mode === 'directory';
			const dialog = ctx.task.request.conversationKind === 'dialog';
			const writingRules = ctx.writingRules && (!ctx.writingRulesCurrent || await ctx.writingRulesCurrent())
				? ctx.writingRules : undefined;
			const describe = (tool: Parameters<RunContext['permissions']['canCallTool']>[0]) =>
				(ctx.canDescribeTool ? ctx.canDescribeTool(tool) : ctx.permissions.canCallTool(tool));
			if (ctx.task.request.target?.kind === 'mcp' && !ctx.mcpRun) throw new Error('当前聊天无法调用 MCP 工具。');
			const original = ctx.task.request;
			const directRequest = !intent && !answering && !original.target && !original.goalRound
				&& !original.approvedPlanTaskId && !original.conversationSource && !original.subagentNotice && !ctx.subagentId
				&& !original.skillMentions?.length && !original.instruction.includes('$') && current.every(({ id }) => !id?.startsWith('steer:'));
			const focused = directRequest && !notes.length;
			const instructionText = original.instruction;
			const purpose = routingText(instructionText);
			const onlyTable = directRequest && !notes.some(({ from }) => from === 'user') && wantsOnlyTable(instructionText);
			const noTools = focused && /(?:^|[。，；,\n])\s*(?:(?:请)?(?:不要|无需|禁止|不得|不用)(?:调用|使用|用)?(?:任何)?工具|(?:please )?(?:do not|don't|never) (?:call|use) (?:any )?tools)(?=[。，；、,.！!\s]|$)/iu.test(instructionText);
			const attachedOnly = !generic && focused && original.refs.length > 0 && /(?:^|[。\n])\s*只(?:根据|依据|基于)本轮/u.test(instructionText)
				&& /只在聊天中交付/u.test(instructionText);
			const explicitWrite = !generic && focused && /(?:正文仅写|正文写「|正文写“)/u.test(instructionText)
				&& (explicitWritingTargets(instructionText, ctx.cwd).files.size > 0
					|| /按这个顺序实际用工具执行[^。]*Write[^。]*Read[^。]*Write/u.test(instructionText) && /终端不用/u.test(instructionText));
			const advice = nextToolAdvice(current);
			const expanded = current.some(({ role, toolName, isError, skipped }) => role === 'tool' && toolName === deferredSearchName && !isError && !skipped);
			const explicitProgram = /(?:程序化(?:只读(?:沙盒|工具)|工具调用|取证)|\b(?:PTC|run_code)\b)/iu.test(purpose);
			// A literal tag and a request for cited fields can be answered in one native query.
			// Restore the general catalogue after a gap, a failed search, or an explicit tool request.
			const tagEvidence = focused && !generic && !dialog && !ctx.sideChat && !ctx.delegatedRun && !original.refs.length
				&& /#[\p{L}\p{N}_/-]+/u.test(instructionText) && /(?:行号|出处|line numbers?|citations?)/iu.test(instructionText)
				&& /(?:属性|小节|字段|propert(?:y|ies)|sections?|fields?)/iu.test(instructionText)
				&& /(?:不改笔记|只读|只交付表格|read.only|table only)/iu.test(instructionText)
				&& !/(?:全文|通读|子助手|分工|并行|命令|工具|技能|MCP|\b(?:Grep|Glob|agents?|shell|tools?)\b)/iu.test(purpose)
				&& !current.some(message => message.role === 'tool' && !finalEvidencePage(message));
			const search = tagEvidence ? registry.find(obsidianSearchToolName) : undefined;
			const webSearch = dialog && !original.target ? registry.find(webSearchToolName) : undefined;
			const primarySearchAvailable = Boolean(webSearch && describe(webSearch) && ctx.permissions.canCallTool(webSearch));
			const lastWebSearch = primarySearchAvailable
				? [...current].reverse().find(message => message.role === 'tool' && message.toolName === webSearchToolName && !message.skipped) : undefined;
			const gotWebResults = hasWebSearchResults(lastWebSearch);
			const hideBackupSearch = primarySearchAvailable && (!lastWebSearch || gotWebResults);
			const webFollowUp = gotWebResults && focused && !original.refs.length && !ctx.dialogAttachments?.entries.size;
			const canOffer = (name: string) => {
				const tool = registry.find(name);
				return Boolean(tool && describe(tool) && ctx.permissions.canCallTool(tool) && (tool.isVisible?.(ctx) ?? true));
			};
			const browser = !generic && !dialog && !intent && !ctx.sideChat && !ctx.subagentId && !original.target && app
				&& (isBrowserEnabled ? isBrowserEnabled() : browserAvailable(app))
				? browserRequest(instructionText) : undefined;
			const focusBrowser = browser === 'focus' && focused && !original.refs.length && !ctx.delegatedRun
				&& canOffer(deferredSearchName) && canOffer('BrowserRead') && canOffer('BrowserAct') && canOffer('BrowserExtract');
			const raw = [instructionText, ...current.filter(m => m.role === 'user' && m.id?.startsWith('steer:')).map(m => m.content)].join('\n');
			const text = routingText(raw);
			const selectedData = original.refs.some(ref => !ref.lines && !ref.addedExternal
				&& (ref.kind === 'folder' || /\.(?:csv|tsv|jsonl?|ndjson|txt|log)\b$/iu.test(ref.path)));
			const aggregate = !excludesProgram(raw) && aggregateFiles(text, selectedData) && canOffer('Glob') && canOffer('Read');
			const dataFocus = focused && !generic && !dialog && !ctx.sideChat && !ctx.delegatedRun && !ctx.subagents?.hasChildren?.()
				&& aggregate && /只读|仅(?:可|允许)?读取|\bread[- ]only\b/iu.test(purpose)
				&& !/(?:联网|网页|子助手|分工|外部服务|记录对话|聊天记录|任务清单|待办清单|\b(?:MCP|Bash|PowerShell|web|browser)\b|(?:调用|启用|创建|分派|委托|交给)\s*agents?\b|\b(?:spawn|invoke|delegate|ask|use)\s+(?:(?:an?|the)\s+)?agents?\b)/iu.test(purpose)
				&& canOffer(deferredSearchName) && canOffer('run_code');
			// 计算失败后的首次修正沿用同一套输入和数据接口。读取失败或用户改变范围时不要锁定该入口。
			// 列举和读取不改变计算接口。以实际脚本回执计次，避免模型读过文件后切换到手动解析。
			const attempts = current.filter(m => m.role === 'tool' && !m.skipped && m.toolName === 'run_code');
			const failed = attempts.length === 1 && attempts[0]?.isError && current.at(-1) === attempts[0]
				? attempts[0] : undefined;
			const retryCalculation = Boolean(failed?.toolCallId
				&& /reversed file order|execution limit|Compilation failed|Programmatic collection:|Use \{path,pattern\?/u.test(failed.content)
				&& current.some(m => m.role === 'assistant' && m.toolCalls?.some(call => call.id === failed.toolCallId
					&& call.name === 'run_code' && call.input && typeof call.input === 'object' && 'source' in call.input)));
			const structured = dataFocus && !explicitProgram && !attachedOnly
				&& (selectedData || /数据文件|数据集|表格|\b(?:csv|tsv|jsonl?|ndjson|datasets?|tables?|data files?)\b/iu.test(purpose))
				&& !/原文|行号|引用|出处|自定义|逐字|\b(?:citations?|quotes?|raw|verbatim)\b/iu.test(purpose);
			const calculation = structured && (!attempts.length || retryCalculation);
			const objective = aggregate ? calculationPurpose(raw) : '';
			const guide = aggregate ? calculationGuide(routingText(objective)) : undefined;
			const checking = aggregate && independentCheck(objective);
			const contract = calculation && !attempts.length && !current.some(m => m.role === 'tool')
				&& !ctx.promptResuming && !ctx.submission && !original.approvedPlanTaskId && !ctx.hookToolBudget
				&& !original.refs.some(ref => ref.addedExternal || ref.lines || ref.pastedImage)
				&& calculationContract(instructionText);
			const calculationDelivery = Boolean(contract);
			const folderPath = structured && raw === instructionText ? selectedFolder(original) : undefined;
			const folderTask = Boolean(folderPath);
			const wholeFolder = folderTask && calculation;
			// 收尾仍保留重算和工具发现。失败、插入指令、手动读取或范围不明确时维持原工具集。
			const latest = attempts.at(-1);
			const calculationCall = folderTask && latest?.toolCallId && !latest.isError && latest === current.at(-1)
				? current.flatMap(m => m.role === 'assistant' ? m.toolCalls ?? [] : []).find(call => call.id === latest.toolCallId
					&& call.name === 'run_code' && call.input && typeof call.input === 'object' && 'source' in call.input) : undefined;
			const summarizing = Boolean(calculationCall);
			const primaryTools = explicitProgram ? undefined : attachedOnly ? ['Read', deferredSearchName]
				: webFollowUp ? [webSearchToolName, webFetchToolName]
				: search && describe(search) && ctx.permissions.canCallTool(search) ? [obsidianSearchToolName, 'Read', deferredSearchName]
				: explicitWrite ? ['Read', 'Write', 'Edit', 'Glob', 'Grep', deferredSearchName]
				: focusBrowser ? browserTaskTools(instructionText)
				: summarizing || wholeFolder ? ['run_code', deferredSearchName]
				: dataFocus ? ['run_code', 'Read', 'ReadFiles', 'Grep', 'Glob', obsidianSearchToolName, deferredSearchName] : undefined;
			const used = new Set([...current].reverse().flatMap(m => m.role === 'tool' && !m.skipped && !m.isError && m.toolName ? [m.toolName] : []));
			// 已实际执行的命令即使以非零状态退出，下一步仍可检查参数。审批拒绝没有退出码。
			const last = current.at(-1);
			if (last?.role === 'tool' && last.isError && !last.skipped && typeof last.execution?.exitCode === 'number'
				&& (last.toolName === 'Bash' || last.toolName === 'PowerShell')) used.add(last.toolName);
			// 只有显式禁用、只读等隔离模式使用独立窗口；任务聚焦只作为推荐，不重置或收缩已有会话窗口。
			const toolMode: ToolTransport = ctx.toolTransport ?? 'flat';
			const eventTransport = toolMode === 'native-changes' || toolMode === 'native-additions';
			const surface = `${dialog ? 'dialog:' : ''}${noTools ? 'none' : ctx.goalCommand ? 'command' : responseSchema ? 'schema'
				: ctx.subagents?.inspecting ? 'inspect' : answering ? 'answering' : 'default'}`;
			// 会话记录里的窗口只在主场景沿用；候选集要按旧窗口里的名称生成，还原定义要等候选集生成之后。
			const restored = surface === 'default' ? ctx.toolWindow?.restored : undefined;
			const readWindowState = (): ToolWindowState | undefined => {
				if (ctx.toolWindow) return surface === 'default'
					? ctx.toolWindow.state ?? (restored && restoredToolWindow(restored)) : ctx.toolWindow.isolated?.[surface];
				return localWindows.get(ctx)?.get(surface);
			};
			const previousState = readWindowState();
			const sameLayout = Boolean(previousState && previousState.mode === toolMode && previousState.surface === surface);
			const reuseWindow = Boolean(previousState && sameLayout);
			const historyLength = ctx.history?.length ?? 0;
			const combinedMessages = [...(ctx.history ?? []), ...current];
			const combinedAnchorKeys = messageAnchorKeys(combinedMessages);
			const validAnchors = new Set(combinedAnchorKeys.filter((key): key is string => Boolean(key)));
			const recentUsed = new Set<string>(used);
			let recentToolCount = 0;
			for (let index = combinedMessages.length - 1; index >= 0 && recentToolCount < 12; index--) {
				const message = combinedMessages[index]!;
				if (message.role !== 'tool' || message.skipped || message.isError || !message.toolName) continue;
				recentUsed.add(message.toolName);
				recentToolCount++;
			}
			// 已处理的回执含两层：随窗口保存的，和只在本轮记为已见的（重复搜索没有新增）；预筛时一并跳过，旧回执不会再经推荐路径加回。
			const priorProcessed = new Set([...(previousState?.processed ?? []), ...(previousState?.redundant ?? [])]);
			const lastAssistantIndex = current.findLastIndex((message) => message.role === 'assistant');
			const recentStart = lastAssistantIndex >= 0 ? lastAssistantIndex + 1 : 0;
			const recentMessages = current.slice(recentStart);
			const currentDiscoveryEntries = parseToolSearchMessages(combinedMessages, historyLength + recentStart, combinedAnchorKeys);
			const recentSearch = recentMessages.some((message) => message.role === 'tool' && !message.skipped && !message.isError
				&& (message.toolName === deferredSearchName || message.toolName === 'search_mcp_tools'));
			const currentDirectNames = new Set<string>();
			let currentUsesChannel = false;
			for (const { anchor, entries } of currentDiscoveryEntries) {
				if (priorProcessed.has(anchor)) continue;
				for (const entry of entries) {
					const name = entry.name as string;
					if (entry.direct === true) {
						const registered = registry.find(name);
						if (!name.startsWith('mcp__') && !registered?.mcp) currentDirectNames.add(name);
					} else currentUsesChannel = true;
				}
			}
			const discovered = recentSearch || currentUsesChannel ? new Set<string>(currentDirectNames) : undefined;
			if (discovered && currentUsesChannel) discovered.add(deferredInvokeName);
			const suggested = new Set(discovered ?? []);
			if (advice) suggested.add(advice.name);
			const localTools = focusedToolNames(primaryTools, expanded || Boolean(advice), advice ? suggested : discovered, used);
			// 重启后续聊：已加载过的 MCP 服务可能仍在重连。按身份/重要程度与历史耗时动态有界等待，超时后只发可用项，不覆盖已保存的身份与顺序。
			// 等待与恢复只通过本地运行事件给用户看，不把服务身份或状态写进模型提示/临时尾部。
			if (ctx.delivered && ctx.mcpRun && !responseSchema && !ctx.goalCommand && !noTools && !ctx.subagents?.inspecting
				&& !ctx.sideChat && !ctx.subagentId && !ctx.delegatedRun && !ctx.isolatedAgent && ctx.permissions.canSendOutbound()) {
				const identities: { server: string; connection: string; name?: string; important?: boolean; fingerprint?: string }[] = [];
				const savedFingerprints = new Map<string, string>();
				for (const declaration of [...(restored?.initial ?? []), ...(restored?.events.flatMap((event) => event.tools ?? []) ?? [])]) {
					savedFingerprints.set(declaration.name, declaration.fingerprint);
				}
				for (const [name, identity] of Object.entries(restored?.mcp ?? {})) {
					identities.push({ server: identity.server, connection: identity.connection, name: identity.tool, important: true,
						...(savedFingerprints.get(name) && { fingerprint: savedFingerprints.get(name)! }) });
				}
				for (const spec of [...(previousState?.initial ?? []), ...(previousState?.events.flatMap((event) => event.tools ?? []) ?? [])]) {
					if (spec.pending) identities.push({ ...spec.pending.identity, name: spec.pending.identity.tool, important: true,
						fingerprint: spec.pending.fingerprint });
				}
				for (const records of ctx.delivered.saved.values()) for (const delivery of records) {
					if (delivery.kind !== 'mcp') continue;
					for (const entry of delivery.entries) identities.push({ server: entry.server, connection: entry.connection, ...(entry.kind === 'tool' && { name: entry.name }) });
				}
				if (identities.length) {
					const statuses = await ctx.mcpRun.waitForRestore(identities, ctx.signal, ctx.mcpRestoreWaitMs, (remote) => {
						ctx.signal.throwIfAborted();
						if (remote && !ctx.permissions.canSendOutbound()) throw new Error('未授权连接远程 MCP 服务。');
					}, () => ctx.observer.onEvent?.({ type: 'mcp-restore', phase: 'waiting' }));
					// 按服务归并状态，避免同一服务的多个工具重复计数，也保留混合结果的每一种原因。
					const reasonServers = new Map<McpRestoreReason, Set<string>>();
					const noteReason = (reason: McpRestoreReason, server: string) => {
						const servers = reasonServers.get(reason) ?? new Set<string>();
						servers.add(server);
						reasonServers.set(reason, servers);
					};
					for (const { server, state } of statuses) {
						if (state === 'disabled') noteReason('disabled', server);
						else if (state === 'revoked') noteReason('revoked', server);
						else if (state === 'auth') noteReason('auth', server);
						else if (state === 'failed') noteReason('failed', server);
						else if (state === 'definition-changed') noteReason('definition-changed', server);
						else if (state === 'timed-out' || state === 'reconnecting') noteReason('timed-out', server);
						else if (state === 'recovered') noteReason('recovered', server);
					}
					const reasonOrder: McpRestoreReason[] = ['disabled', 'revoked', 'auth', 'failed', 'definition-changed', 'timed-out', 'recovered'];
					const failureReasons: McpRestoreReason[] = ['disabled', 'revoked', 'auth', 'failed', 'definition-changed', 'timed-out'];
					const countReason = (reason: McpRestoreReason) => reasonServers.get(reason)?.size ?? 0;
					const reasons = reasonOrder.filter((reason) => countReason(reason) > 0);
					const counts = Object.fromEntries(reasonOrder.filter((reason) => countReason(reason) > 0)
						.map((reason) => [reason, countReason(reason)])) as Partial<Record<McpRestoreReason, number>>;
					const recovered = countReason('recovered');
					const unavailable = new Set(failureReasons.flatMap((reason) => [...reasonServers.get(reason) ?? []])).size;
					const timedOut = countReason('timed-out') > 0;
					const status = { reasons, counts, ...(recovered && { recovered }), ...(unavailable && { unavailable }) };
					if (timedOut) ctx.observer.onEvent?.({ type: 'mcp-restore', phase: 'timed-out', ...status });
					else if (unavailable) ctx.observer.onEvent?.({ type: 'mcp-restore', phase: 'unavailable', ...status });
					else if (recovered) ctx.observer.onEvent?.({ type: 'mcp-restore', phase: 'recovered', ...status });
				}
			}
			if (!ctx.goalCommand && !noTools && !localTools && !ctx.subagents?.inspecting) {
				await ctx.mcpRun?.ready((tool) => ctx.permissions.canCallTool(tool), ctx.signal, remote => {
					ctx.signal.throwIfAborted();
					if (remote && !ctx.permissions.canSendOutbound()) throw new Error('未授权连接远程 MCP 服务。');
				});
			}
			const discoveryBatches: ToolWindowDiscovery[] = [];
			const discoveredDirectNames = new Set<string>();
			for (const { anchor, entries } of currentDiscoveryEntries) {
				if (priorProcessed.has(anchor)) continue;
				const names: string[] = [];
				for (const entry of entries) {
					if (entry.direct !== true) continue;
					const name = entry.name as string;
					const registered = registry.find(name);
					if (name.startsWith('mcp__') || registered?.mcp) {
						if (!ctx.mcpRun || !ctx.mcpRun.canReplay(JSON.stringify({ tools: [entry] }), allowed)) continue;
						if (!ctx.mcpRun.admit?.(name, allowed)) continue;
						names.push(name);
					} else {
						if (Object.keys(entry).length !== 2 || !registered || !allowed(registered) || !describe(registered)) continue;
						names.push(name);
					}
				}
				const unique = [...new Set(names)];
				if (!unique.length) continue;
				discoveryBatches.push({ anchor, names: unique });
				for (const name of unique) discoveredDirectNames.add(name);
			}
			const freshDiscoveredNames = discoveryBatches.flatMap((batch) => batch.names);
			const scene = responseSchema || ctx.goalCommand || noTools ? [] : sceneTools(registry.all(), ctx);
			const visibleTools = scene
				.filter(({ name }) => (!answering || canUseToolWhileAnswering(name)) && (!localTools || reuseWindow || localTools.includes(name))
					&& (!ctx.subagents?.inspecting || answering || name === 'read_subagent_result'));
			const projectMcpSurface = !ctx.goalCommand && !noTools && !ctx.subagents?.inspecting && !responseSchema && !answering;
			const projectMcp = projectMcpSurface && (!localTools || reuseWindow);
			const native = visibleTools.filter(tool => !tool.mcp);
			const names = native.map(({ name }) => name);
			const listTool = native.find(({ name }) => name === 'TaskList');
			const taskList = ctx.chatTasks && listTool && ctx.permissions.canCallTool(listTool) ? await boundedTaskList(ctx.chatTasks) : undefined;
			const conversations = conversationSearch(text.toLowerCase());
			for (const name of discoveredDirectNames) suggested.add(name);
			const selected = localTools ? new Set(names.filter((name) => localTools.includes(name)))
				: answering ? new Set(names)
				: taskToolNames(names, {
					text, analyzeData: aggregate, browser: Boolean(browser), discovered: suggested,
					used,
					searchedWeb: current.some(m => m.role === 'tool' && m.toolName === webSearchToolName && !m.isError && !m.skipped),
					conversations: conversations && conversations.size < 5 ? conversations : undefined,
					hasSkills: Boolean(skills?.guidance || original.skillMentions?.length), hasChildren: Boolean(ctx.subagents?.hasChildren?.()),
					hasTasks: Boolean(taskList?.tasks.length || taskList?.remaining), sideChat: Boolean(ctx.sideChat), generic, hasMcp: ctx.mcpRun?.hasServers() ?? false,
				});
			// 工具声明窗口：按最终模型能力选择原生事件或扁平追加，跨轮复用并在真实压缩换窗时同步重整。
			// 远端工具的身份与声明都取自本次组装已按权限过滤的场景：每次组装只建一次表，不按名称重建远端目录。
			let remoteTools: Map<string, ToolDefinition & { mcp: McpToolMetadata }> | undefined;
			const remotes = () => remoteTools ??= new Map(scene.filter((tool): tool is ToolDefinition & { mcp: McpToolMetadata } => Boolean(tool.mcp))
				.map((tool) => [tool.name, tool]));
			const previousActiveSpecs = previousState && sameLayout ? replayToolSpecs(previousState.initial, previousState.events).filter((tool) => !tool.pending) : [];
			const mcpInclude = new Map<string, string>();
			// 会话记录不带连接代号：只预校验旧清单里带稳定身份的远端工具，身份与定义指纹都未变才改绑到当前连接。
			const rebound = new Map<string, string>();
			for (const name of Object.keys(restored?.mcp ?? {})) {
				const live = remotes().get(name);
				if (!live) continue;
				const binding = reboundMcpBinding(restored!, name, live.mcp, mcpDeclaration(live));
				if (binding) rebound.set(name, binding);
			}
			if (previousState && sameLayout) {
				for (const spec of previousActiveSpecs) {
					const binding = restored ? rebound.get(spec.name) : previousState.mcpBindings?.[spec.name];
					if (binding && (spec.name.startsWith('mcp__') || registry.find(spec.name)?.mcp)) mcpInclude.set(spec.name, binding);
				}
				if (!restored) for (const spec of replayToolSpecs(previousState.initial, previousState.events)) {
					if (!spec.pending || mcpInclude.has(spec.name)) continue;
					const live = remotes().get(spec.name);
					if (!live) continue;
					const binding = pendingMcpBinding(spec.pending.identity, spec.pending.fingerprint, live.mcp, mcpDeclaration(live));
					if (binding) mcpInclude.set(spec.name, binding);
				}
			}
			// 重启后沿用已保存的 MCP 目录字节上限，避免因预算口径波动在重启时重算目录名单。
			ctx.mcpRun?.restoreCatalogRoom?.(restored?.mcpCatalogRoom);
			const mcpSlots = selected.has(deferredSearchName) ? Math.max(0, defaultToolLimit - selected.size) : undefined;
			const hasMcpActive = previousActiveSpecs.some(({ name }) => name.startsWith('mcp__') || Boolean(registry.find(name)?.mcp));
			const hasMcpDiscovery = [...discoveredDirectNames].some((name) => name.startsWith('mcp__') || Boolean(registry.find(name)?.mcp));
			const mcpDefinitions = scene.filter(({ name }) => (!answering || canUseToolWhileAnswering(name))
				&& (!ctx.subagents?.inspecting || answering || name === 'read_subagent_result'));
			const mcpEnabled = projectMcpSurface && (projectMcp || hasMcpActive || hasMcpDiscovery);
			const mcpTools = ctx.mcpRun?.project(mcpDefinitions, maxBytes / 4, mcpEnabled && ctx.mcpRun.canProject(describe), hideBackupSearch,
				projectMcp && !localTools ? mcpSlots : 0, mcpInclude.size ? mcpInclude : undefined) ?? [];
			const nativeByName = new Map(native.map((tool) => [tool.name, tool]));
			const mcpByName = new Map(mcpTools.map((spec) => [spec.name, spec]));
			const prepareNative = (tool: ToolDefinition): ToolSpec => {
				const grouped = subagentRequestTool(tool, ctx.subagents, answering);
				const read = ctx.subagentId && grouped.name === 'Read'
					? { ...grouped, description: grouped.description + ' Read known paths directly. Verify quotes in context, then report.' }
					: grouped;
				return withToolIntent(read);
			};
			// 保留原本按任务、名称和阶段选择工具的目的；已声明的工具只追加新需要的能力，不轮换移除。
			const requiredNames = new Set<string>();
			const recommendation = localTools ?? selected;
			for (const name of recommendation) if (nativeByName.has(name) || mcpByName.has(name)) requiredNames.add(name);
			// 原生延迟搜索：已有窗口只追加明确要求、流程必需或真实搜索到的工具；效率建议与任务推断只在本轮尾部提示去搜索，
			// 不擅自改动常驻声明，也不伪造搜索回执。非原生通道保持只追加到压缩换窗。
			const deferredToolHints = new Set<string>();
			const searchAvailable = nativeByName.has(deferredSearchName) && canOffer(deferredSearchName);
			if (toolMode === 'native-deferred' && reuseWindow && searchAvailable) {
				const explicitTokens = new Set(text.toLowerCase().match(/[a-z_]\w*/gu) ?? []);
				const activeNames = new Set(previousActiveSpecs.map(({ name }) => name));
				const hardRequired = (name: string) => controlToolNames.has(name)
					|| name === deferredSearchName
					|| (name === deferredInvokeName && (ctx.mcpRun?.hasServers() ?? false))
					|| discoveredDirectNames.has(name) || freshDiscoveredNames.includes(name)
					|| explicitTokens.has(name.toLowerCase());
				for (const name of [...requiredNames]) {
					if (activeNames.has(name) || hardRequired(name)) continue;
					requiredNames.delete(name);
					deferredToolHints.add(name);
				}
			}
			const candidateNames = new Set<string>([
				...selected, ...requiredNames, ...discoveredDirectNames,
				...(conversations ?? []),
				...previousActiveSpecs.map(({ name }) => name),
				...mcpTools.map(({ name }) => name),
			]);
			const candidates = new Map<string, ToolWindowCandidate>();
			for (const name of candidateNames) {
				const mcp = mcpByName.get(name);
				if (mcp) {
					const binding = registry.find(name)?.mcp?.binding;
					candidates.set(name, { spec: mcp, ...(binding && { mcpBinding: binding }) });
					continue;
				}
				const tool = nativeByName.get(name);
				if (tool) candidates.set(name, { spec: prepareNative(tool) });
			}
			let anchorTail = combinedMessages.length - 1;
			while (anchorTail >= historyLength) {
				const message = combinedMessages[anchorTail]!;
				if (message.role === 'user' && message.taskPrompt && !message.id?.startsWith('steer:')) { anchorTail--; continue; }
				break;
			}
			let turnAnchor = 'start';
			for (let index = anchorTail; index >= 0; index--) {
				const key = combinedAnchorKeys[index];
				if (key) { turnAnchor = key; break; }
			}
			// 普通会话固定使用通用模板，计算/分析等任务专用指导只进本轮尾部提醒，避免跨任务切换模板破坏前缀。
			const promptKind: SystemPromptKind = dialog ? 'dialog' : ctx.isolatedAgent || ctx.subagentId ? 'child' : 'chat';
			const initialNames = [...selected, ...mcpTools.map(({ name }) => name)];
			const keepNames = [...requiredNames, ...used,
				...(sameLayout ? previousActiveSpecs.map(({ name }) => name) : [])];
			// 残留的占位只在服务仍重连且身份有效、或当前候选已出现时保留；否则撤下，不借旧缓存恢复权限。
			const pendingStillValid = (spec: ToolSpec): boolean => {
				if (!spec.pending) return true;
				if (candidates.has(spec.name)) return true;
				return ctx.mcpRun?.serverState?.(spec.pending.identity.server) === 'connecting'
					&& ctx.mcpRun?.savedDefinitionAllowed?.({ ...spec.pending.identity, name: spec.name }) === true;
			};
			const prunePending = (state: ToolWindowState | undefined): ToolWindowState | undefined => {
				if (!state) return state;
				if (![...state.initial, ...state.events.flatMap((event) => event.tools ?? [])].some((tool) => tool.pending)) return state;
				return { ...state,
					initial: state.initial.filter(pendingStillValid),
					events: state.events.flatMap((event) => {
						const tools = event.tools?.filter(pendingStillValid);
						if (event.tools && !tools?.length && !event.removed?.length) return [];
						return [{ ...event, ...(tools?.length ? { tools } : { tools: undefined }), ...(event.removed?.length && { removed: [...event.removed] }) }];
					}),
				};
			};
			// 候选集生成后，再把会话记录里的声明换成当前有效定义；找不到或定义、身份已变的工具不进入窗口。
			// 仍在重连的已保存远端工具保留原位置占位，连上且定义一致后原位恢复，不需要重新搜索。
			const recovered = restored ? restoredToolWindow(restored, candidates, rebound, {
				pending: (_name, identity) => ctx.mcpRun?.canRestorePending?.({ ...identity, name: identity.tool }) ?? false,
			}) : prunePending(previousState);
			let toolPlan = planToolWindow({
				previous: recovered, mode: toolMode, surface, reset: !sameLayout,
				initialNames, keepNames, alwaysNames: [...requiredNames], requiredNames: [...requiredNames],
				turnAnchor, discoveries: discoveryBatches, candidates, validAnchors,
			});
			let tools: ToolSpec[] = toolPlan.active;
			let finalPlan = toolPlan;
			const replayToolSearch = (message: Message): Message => {
				if (message.role !== 'tool' || message.isError) return message;
				let content = message.content;
				if (message.toolName === deferredSearchName) {
					// 暂时不发声明与权限撤回分开判断，避免每换一批工具就改写历史中的有效发现回执。
					content = replayDeferredSearch(content, scene, ctx.mcpRun, allowed);
				} else if (message.toolName === 'search_mcp_tools' && !ctx.mcpRun?.canReplay(content, allowed)) {
					content = 'MCP tool definitions have changed or are no longer authorized; please search again.';
				}
				return content === message.content ? message : { ...message, content };
			};
			const mcpTarget = ctx.mcpRun?.targetName();
			const journal = ctx.promptContext;
			const after = Math.min(current.length, ctx.promptMessageCount ?? current.length);
			const now = new Date();
			const modeAtAssembly = ctx.permissions.executionMode;
			const mcpChanges = ctx.mcpRun?.changes() ?? [];
			const planAvailable = tools.some(({ name }) => name === 'SubmitPlan');
			const modeText = dialog ? 'Current mode: Dialog. Vault queries are restricted to materials authorized in this turn; you may use currently provided web search and read-only MCP services as needed.' : activeMode(intent, modeAtAssembly, ctx.sideChat, ctx.task.request.goalRound,
				{ plan: planAvailable, goalReport: tools.some(({ name }) => name === 'ReportGoal'), mechanicalGoal: ctx.mechanicalGoal, goalCommand: Boolean(ctx.goalCommand) })
				+ (intent === 'plan' && planAvailable && ctx.plan?.path ? ` Plan file: ${ctx.plan.path}.` : '');
			const mode = generic ? workspaceWording(modeText) : modeText;
			const detached = !journal || review || (ctx.sideChat && ctx.sideReferenceCount === undefined);
			const prior = journal?.past ?? [];
			const saved = journal?.committed ?? [];
			const recorded = [...prior, ...saved];
			const latestRecorded = new Map(recorded.map((checkpoint) => [checkpoint.key, checkpoint]));
			const session = recorded.find(({ key }) => key === 'session');
			const initial = !session;
			const mainVault = !generic && !dialog && !detached && !ctx.sideChat && !ctx.delegatedRun && !ctx.subagentId && !ctx.isolatedAgent && ctx.task.request.target?.kind !== 'agent';
			const openedNote = mainVault ? app?.workspace?.getActiveFile?.()?.path : undefined;
			const activeNote = openedNote && await canReplayActiveNote(ctx, openedNote) ? openedNote : undefined;
			const activePaths = new Set<string>();
			if (activeNote) activePaths.add(activeNote);
			if (mainVault) for (const path of new Set(recorded.flatMap(({ section: { scopePath } }) => scopePath ? [scopePath] : []))) {
				if (path !== activeNote && await canReplayActiveNote(ctx, path)) activePaths.add(path);
			}
			const mcpCatalog = ctx.mcpRun?.directory?.();
			const mcpInstructions = [...ctx.mcpRun?.instructions?.() ?? [],
				...(mcpCatalog ? [{ server: 'Tool catalog', instructions: mcpCatalog }] : [])];
			const sourceOf = (kind: 'file' | 'skill' | 'mcp', path: string, text: string) =>
				({ kind, path, fingerprint: createHash('sha256').update(text).digest('hex') });
			// 用户点选的技能正文独立交付。聚焦任务没有相应入口时，不发送无关的自动目录。
			const limitedCatalog = Boolean(noTools || localTools);
			const skillList = limitedCatalog && !selected.has('read_skill') ? undefined : skills?.guidance;
			const agentList = limitedCatalog && !selected.has('spawn_agent') ? undefined : ctx.subagentCatalog;
			// 只在当前请求中省略的目录仍然可用。不要写入撤销事件，也不要回放旧版本。
			const hiddenDirectory = (key: string) => key === 'skills' && !skillList && Boolean(skills?.guidance)
				|| key === 'agents' && !agentList && Boolean(ctx.subagentCatalog)
				|| key === 'mcp' && !projectMcp && Boolean(ctx.mcpRun?.hasServers());
			const projects: (Omit<PromptSection, 'text'> & { key: string; text?: string })[] = [
				{ key: 'rules', tag: 'project-rules', text: writingRules,
					source: writingRules ? sourceOf('file', WRITING_RULE_FILENAME, writingRules) : undefined },
				{ key: 'skills', tag: 'available-skills', text: skillList,
					source: skillList ? sourceOf('skill', SKILL_LIBRARY, skillList) : undefined },
				{ key: 'agents', tag: 'available-subagents', text: agentList, source: undefined },
				{ key: 'mcp', tag: 'mcp-context', text: mcpInstructions?.map(({ server, instructions }) =>
					`Reference instructions from MCP server ${server}:\n${instructions}`).join('\n\n'),
					sources: mcpInstructions?.map(({ server, instructions }) => sourceOf('mcp', server, instructions)) },
			];
			const values: PromptCheckpoint[] = [];
			for (const project of projects) {
				const { key, text, ...metadata } = project;
				if (hiddenDirectory(key)) continue;
				if (text) values.push({ key, after: initial ? 0 : after, section: { ...metadata, text } });
				else if (recorded.some((item) => item.key === key)) values.push({ key, after, section: {
					tag: 'system-reminder', text: `Previously delivered ${key === 'rules' ? 'project rules have' : key === 'skills' ? 'skill catalog has' : key === 'agents' ? 'subagent catalog has' : 'MCP instructions have'} been revoked.`,
				} });
			}
			if (initial) values.push({ key: 'session', after: 0, section: { tag: 'session-snapshot', text: environmentSnapshot(now, mainVault ? app : undefined, ctx) } });
			if (session?.section.tag === 'session-context' && !generic && !latestRecorded.has('session-supplement')) {
				values.push({ key: 'session-supplement', after, section: { tag: 'system-reminder', text: environmentSnapshot(now, mainVault ? app : undefined, ctx, true) } });
			}
			const lastDate = latestRecorded.get('date') ?? session;
			if (lastDate && !lastDate.section.text.includes(`Date ${contextDate(now)}`) && !lastDate.section.text.includes(`日期 ${contextDate(now)}`)) {
				values.push({ key: 'date', after, section: { tag: 'system-reminder', text: `Current date ${localCalendar(now)}.` } });
			}
			if (!generic && (activeNote || recorded.some(({ key }) => key === 'active-note'))) values.push({ key: 'active-note', after: initial ? 0 : after,
				section: { tag: 'system-reminder', ...(activeNote && { scopePath: activeNote }), text: activeNote
					? `Currently open note: ${JSON.stringify(activeNote)}.` : 'No authorized open note is currently available.' },
			});
			const conversationId = ctx.task.request.conversationId;
			const canRenderViews = (mainVault || generic && !ctx.sideChat && !ctx.subagentId) && !intent
				&& tools.some(({ name }) => name === 'Write')
				&& Boolean(skills?.authorizedNames?.includes('visualize'))
				&& Boolean(conversationId && conversationIdPattern.test(conversationId));
			const viewsDir = canRenderViews && conversationId
				? await ensureConversationViewDirectory(ctx.vaultRoot ?? ctx.cwd, conversationId).catch(() => undefined)
				: undefined;
			const viewsReminder = viewsDir
				? generic ? `Interactive views are supported inline. Write views under ${toolAbsolutePath(ctx.vaultRoot ?? ctx.cwd, viewsDir)}. Use the visualize skill and the view reference returned in its guidance.` : `Interactive views are supported inline. Visualization directory for this session: ${viewsDir} (pass this vault-relative path directly to Write and ::visualize{"path":"${viewsDir}/<title>.html"}; no need to resolve an absolute path). Load the visualize skill first.`
				: undefined;
			const viewsRevoked = 'The interactive views output directory for this session is no longer available.';
			if (viewsReminder || recorded.some(({ key }) => key === 'interactive-views')) {
				values.push({
					key: 'interactive-views',
					after: initial ? 0 : after,
					section: { tag: 'system-reminder', text: viewsReminder ?? viewsRevoked },
				});
			}
			if (ctx.subagentInstructions) values.push({ key: 'subagent-instructions', after: initial ? 0 : after,
				section: { tag: 'subagent-assignment', text: ctx.subagentInstructions } });
			if (ctx.subagentPrompt || recorded.some(({ key }) => key === 'subagent-state')) values.push({ key: 'subagent-state', after,
				section: { tag: 'subagent-state', text: ctx.subagentPrompt ?? 'No additional collaboration state for this task.' } });
			const peers = notes.filter(({ from }) => from !== 'user');
			for (const peer of peers) values.push({ key: `collaboration:${peer.id}`, after,
				section: { tag: 'collaboration-update', text: collaborationUpdatePrefix + JSON.stringify([peer]) } });
			values.push({ key: 'mode', after, section: { tag: 'system-reminder', text: mode } });
			// 草案与上一版由运行时按当前位置交付，模型不再单独读取。
			const submittedThisRun = current.some(({ toolName, isError, skipped }) => toolName === submitPlanToolName && isError === false && !skipped);
			const priorDraft = intent === 'plan' && !submittedThisRun ? await ctx.plan?.read() : undefined;
			const planDraftPrefix = 'Existing plan draft for this turn; provide a complete revised version based on it:\n';
			if (priorDraft) {
				values.push({ key: 'plan-draft', after, section: { tag: 'system-reminder',
					text: `${planDraftPrefix}${priorDraft}` } });
			}
			if (mcpTarget) values.push({ key: 'mcp-target', after, section: { tag: 'system-reminder',
				text: `The user selected MCP server ${JSON.stringify(mcpTarget)} for this turn. Restrict MCP actions to tools available on this server.` } });
			if (mcpChanges.length) values.push({ key: 'mcp-activity', after, section: { tag: 'system-reminder', text: mcpChanges.join('\n') } });
			const changedDirectories: Array<{ path: string; text: string; mtimeMs?: number }> = [];
			const outputRulePaths = new Set<string>();
			const newOutputs: string[] = [];
			if (journal && ctx.directoryRules?.trusted()) {
				const checked = new Map<string, { path: string; text: string; mtimeMs?: number }>();
				const request = ctx.task.request;
				if (!intent && !request.conversationSource && !request.subagentNotice && tools.some(({ name }) => name === 'Write' || name === 'Edit')) {
					const instruction = approvedPlanContent(request)?.instruction ?? request.instruction;
					const { files, folders } = explicitWritingTargets(instruction, ctx.cwd);
					for (const input of [...files, ...folders]) {
						const target = await resolveToolPath(ctx, input, 'read', { allowMissing: !folders.has(input) }).catch(() => undefined);
						ctx.signal.throwIfAborted();
						if (!target?.vaultPath || target.requestedVaultPath !== target.vaultPath
							|| !ctx.permissions.canWrite(target.absolutePath) || (folders.has(input) && !target.stat?.isDirectory())) continue;
						const outputRules = await ctx.directoryRules.forPath(target.vaultPath, folders.has(input));
						if (outputRules.length && !target.stat) newOutputs.push(target.vaultPath);
						for (const rule of outputRules) {
							checked.set(rule.path, rule);
							outputRulePaths.add(`directory:${rule.path}`);
						}
					}
				}
				for (const path of [...journal.directories, ...journal.known]) {
					if (!ctx.permissions.canRead(toolAbsolutePath(ctx.cwd, path))) continue;
					for (const rule of await ctx.directoryRules.forPath(path)) checked.set(rule.path, rule);
				}
				for (const [path, rule] of checked) {
					changedDirectories.push(rule);
					// 注入的规则要能追回到具体文件的具体版本。
					values.push({ key: `directory:${path}`, after, section: { tag: 'project-rules', text: `${path}\n${rule.text}`,
						source: { kind: 'file', path, fingerprint: createHash('sha256').update(rule.text).digest('hex'), ...(rule.mtimeMs !== undefined && { mtimeMs: rule.mtimeMs }) } } });
				}
			}
			const updates = detached ? [] : journal.updates(values);
			const latestCollaboration = new Map([...prior, ...saved, ...updates].filter(({ key }) => key.startsWith('collaboration:'))
				.map(({ key, section }) => [key, section]));
			const allowCheckpoint = ({ key, section }: PromptCheckpoint): boolean => {
				if (hiddenDirectory(key)) return false;
				if (section.scopePath && !activePaths.has(section.scopePath)) return false;
				if (key.startsWith('collaboration:')) {
					const review = ctx.collaboration?.resultStatus?.(key.slice('collaboration:'.length));
					return latestCollaboration.get(key) === section && (!review || section.text.includes(`"review":{"status":"${review.status}"`));
				}
				if (key === 'date' && session?.section.tag === 'session-context'
					&& ((section.text.startsWith('当前日期 ') && session.section.text.includes(section.text.slice(2)))
						|| (section.text.startsWith('Current date ') && session.section.text.includes(section.text.slice('Current '.length))))) return false;
				if (key === 'subagent-instructions') return ctx.subagentInstructions === section.text;
				if (key === 'subagent-state' && section.text.includes('contact_subagent 的 report')) return false;
				if (key.startsWith('directory:')) return changedDirectories.some(({ path, text }) =>
					key === `directory:${path}` && section.text === `${path}\n${text}`);
				if (key === 'interactive-views') return viewsReminder ? section.text === viewsReminder : section.text === viewsRevoked;
				if (key === 'mcp-target') return Boolean(mcpTarget) && section.text.includes(JSON.stringify(mcpTarget));
				if (key === 'plan-draft') return Boolean(priorDraft) && section.text === `${planDraftPrefix}${priorDraft}`;
				const description = projects.find((item) => item.key === key);
				if (!description || section.tag === 'system-reminder') return true;
				if (!description.text) return false;
				if (key === 'rules' || description.text === section.text) return true;
				if (key !== 'skills' || section.tag !== 'available-skills') return false;
				const currentLines = new Set(description.text.split('\n').map(skillDirectoryEntry));
				return section.text.split('\n').every((line) => currentLines.has(skillDirectoryEntry(line)));
			};
			const baseline = [...prior, ...saved, ...updates].filter((item) => item.after === 0 && allowCheckpoint(item));
			const openedAtStart = baseline.find(({ key }) => key === 'active-note')?.section.text;
			const start: PromptSection[] = detached
				? values.filter(({ key }) => !review && projects.some((project) => project.key === key)).map(({ section }) => section)
				: baseline.flatMap(({ key, section }) => key === 'active-note' || (generic && (key === 'session' || key === 'session-supplement' || key === 'rules' || key.startsWith('directory:'))) ? [] : [{ ...section,
					tag: key === 'session' ? 'session-snapshot' : section.tag,
					text: key === 'session' ? [section.text.replace(/需要当前 Git 状态时按任务权限查询。$/u, ''), openedAtStart].filter(Boolean).join('\n') : section.text,
				}]);
			const statusLanguage = ctx.uiLanguage ?? 'en';
			const workspaceToolNames = generic ? [...tools, ...mcpTools].map(({ name }) => name) : [];
			const workspaceEnvironment = !ctx.previousWorkspace || ctx.previousWorkspace.path === ctx.cwd
				? session?.section.text : undefined;
			const workspaceSystem = generic ? [buildWorkspaceSystemPrompt(statusLanguage),
				workspaceEnvironment?.startsWith(`Workspace ${JSON.stringify(ctx.cwd)}.`) || workspaceEnvironment?.startsWith(`工作区 ${JSON.stringify(ctx.cwd)}。`)
					? workspaceEnvironment : environmentSnapshot(now, undefined, ctx),
				'Available tools in this turn: ' + (workspaceToolNames.length ? workspaceToolNames.join(', ') : 'None.')].join('\n') : undefined;
			if (generic) {
				if (ctx.previousWorkspace && ctx.previousWorkspace.path !== ctx.cwd) start.push({ tag: 'system-reminder',
					text: `Workspace changed from ${JSON.stringify(ctx.previousWorkspace.path)} to ${JSON.stringify(ctx.cwd)}. Relative paths from earlier turns still refer to their previous directory.` });
				await ctx.projectRules?.include(ctx.cwd, true);
				for (const ref of ctx.task.request.refs.slice(0, 100)) {
					if (ref.pastedImage) continue;
					const path = await resolveToolPath(ctx, ref.path, 'read').catch(() => undefined);
					if (path) await ctx.projectRules?.include(path.absolutePath, path.stat?.isDirectory());
				}
				const rules = ctx.projectRules?.context();
				if (rules) start.push({ tag: 'project-rules', text: rules });
				if (ctx.projectRules?.incomplete()) start.push({ tag: 'system-reminder', text: 'Applicable project rules were not read completely; some rules exceeded the read budget or could not be accessed.' });
			}
			const memoryVersion = ctx.memory?.version();
			const memoryIndex = !review && (!ctx.sideChat || ctx.sideReferenceCount !== undefined) ? await ctx.memory?.index() : undefined;
			if (memoryIndex) start.push({ tag: 'memory-index', text: memoryIndex, source: {
				kind: 'memory', path: generic ? toolAbsolutePath(ctx.vaultRoot ?? ctx.cwd, `${SCRIBE_DATA_DIRECTORY}/memory`) : `${SCRIBE_DATA_DIRECTORY}/memory`, fingerprint: createHash('sha256').update(memoryIndex).digest('hex'),
				...(memoryVersion !== undefined && { version: String(memoryVersion) }) } });
			if (!taskList) taskDeliveries.delete(ctx.task);
			const prefix = start.length ? [promptMessage(...start)] : [];
			const outputRules = !detached && current[0]?.role === 'user'
				? values.filter(({ key }) => outputRulePaths.has(key)).map(({ section }) => section) : [];
			const currentUpdates = [...saved, ...updates].filter((item) => item.after > 0 && allowCheckpoint(item)
				&& (!outputRules.length || !outputRulePaths.has(item.key)));
			const tail: PromptSection[] = [];
			if (advice && tools.some(tool => tool.name === advice.name)) tail.push({ tag: 'system-reminder', text: advice.text });
			const constraints = constraintReminder(ctx.constraintLedger?.() ?? []);
			if (constraints) tail.push({ tag: 'system-reminder', text: constraints });
			const firstAnalysis = aggregate && tools.some(tool => tool.name === 'run_code')
				&& !current.some(m => m.role === 'tool' && !m.skipped);
			if (firstAnalysis) {
				tail.push({ tag: 'system-reminder', text: calculation
					? (checking ? 'Follow the requested verification procedure with run_code. If separate calls are required, use separate calls.' : 'Compute once in run_code.')
						+ ' Write short exact JS using parsed fields directly. No probes or samples. Use loaded sizes, never assert preview counts. Minimize work after filtering/grouping. Reuse the same state for related outputs. Sort only for ordered state/output. Check essentials inline. Return only requested answers. No diagnostics, speculative fallbacks or Intl.'
						+ (wholeFolder ? ' Supply source.path only for the directory. No listing needed.' : '')
						+ (contract ? ' Use source.path and deliver=true. Return only these requested keys ' + JSON.stringify([...contract.fields.keys()]) : '')
					: 'Prefer a specialized query when sufficient. Otherwise use a single run_code to read, validate and compute the answer. Use source with data for structured inputs, or omit source for manual I/O. Resolve dependencies before processing rows. Avoid exploratory calls.' });
			}
			if ((calculationDelivery || wholeFolder || summarizing) && tools.some(t => t.name === 'run_code')) {
				tail.push({ tag: 'system-reminder', text: 'The host records files, coverage and validation separately. Use the computed results to answer in the requested format. Return only the exact JSON answer the user requested. Never invent missing inputs or silently guess ambiguous results.' });
			}
			if (calculation && guide?.guidance && tools.some(t => t.name === 'run_code')) {
				tail.push({ tag: 'system-reminder', text: guide.guidance });
			}
			if (aggregate && guide?.examples && !attempts.length && tools.some(t => t.name === 'run_code')) {
				tail.push({ tag: 'system-reminder', text: 'Suggested run_code patterns: ' + guide.examples });
			}
			if (!explicitProgram && tools.some(t => t.name === 'run_code')
				&& current.some(m => m.role === 'tool' && m.toolName === 'run_code' && !m.isError && !m.skipped && /"evidence":"PTC-\d+"/u.test(m.content))) {
				tail.push({ tag: 'system-reminder', text: 'To re-verify cited lines from an earlier receipt, call run_code with verify set to its evidence ID and omit code. Otherwise run code normally.' });
			}
			if (calculation && retryCalculation && tools.some(tool => tool.name === 'run_code')) {
				tail.push({ tag: 'system-reminder', text: 'No valid answer yet. Correct the script directly using run_code with source and data. The inputs are already parsed. Resolve dependencies and any required ordering BEFORE consuming records. Do not guess results from a failed run or switch to manual file APIs for a calculation error.' });
			}
			if (aggregate && last?.role === 'tool' && last.toolName === 'run_code' && !last.isError && !last.skipped) {
				tail.push({ tag: 'system-reminder', text: folderPath && calculationCall
					? evidenceGuidance(instructionText, folderPath, calculationCall, last)
					: 'Consider the requested scope, coverage and ordering. Answer when supported. Follow up only for a specific gap, error or requested check.' });
			}
			if (explicitProgram && tools.some(({ name }) => name === 'run_code')) tail.push({ tag: 'system-reminder',
				text: 'Run PTC scripts inside the sandbox to search, batch-read, and filter. Put only summaries and key figures in result, and required source paths and body line numbers in citations (the host attaches verbatim lines). Answer directly once you have conclusions and citations. If you only need to re-verify citations, pass verify with this turn’s evidence ID. Avoid launching a new script just to re-list the same sources or quotes.' });
			// 只投影本轮工具事实，和收尾补查分开，不改变模型的输出模式，也不进历史。
			const progress = focused && !ctx.sideChat && !ctx.submission && !ctx.delegatedRun && !ctx.goalCommand
				&& ctx.hookToolBudget === undefined && !dialog && !onlyTable && !responseSchema && !ctx.promptResuming
				&& !ctx.promptDeliveryCheck && tools.length ? deliveryProgress(instructionText, current, ctx.cwd) : undefined;
			if (progress) tail.push({ tag: 'system-reminder', text: progress });
			if (browser && tools.some(({ name }) => name === 'BrowserExtract')) tail.push({ tag: 'system-reminder',
				text: 'Verify a sample page first after approval. A landing page or frame does not prove blockage. Stop on login walls, paywalls, or verification gates without bypassing them, and distinguish your own limits from observed facts. With a catalogId, use BrowserAct(tab, url=firstUrl, summaryOnly=true) to inspect selectorHints. The catalog already carries titles—select body content only. When only TXT is needed, stage and merge with expectedCount. Confirm batch by batch when approval or scope is not settled. Use afterBatch=true to inherit the catalog for continuation batches and merges, and set verifyLast=true on the final batch when verifying the last page. Check verifiedLast, verifiedOutput, and anomalies.' });
			if (ctx.promptDeliveryCheck) tail.push({ tag: 'system-reminder', text: ctx.promptDeliveryCheck });
			if (onlyTable) tail.push({ tag: 'system-reminder',
				text: 'Output only a Markdown table in the reply body. Follow the user-specified format for every column, and add no notes in status-only columns. Cite the exact source line for each quote; cite only the single line number for a single body line, counting section headings separately.' });
			if (localTools && tools.some(({ name }) => name === deferredSearchName)) tail.push({ tag: 'system-reminder',
				text: (tagEvidence ? 'When cross-checking notes by tag, use one ObsidianSearch call with tag:#tag, path for the folder, and both properties and sections for the requested fields. ' : '')
					+ 'The application provides the tools directly needed for the current task first. If another clearly needed capability is unlisted, use search_tools to discover and expand available tools for the next step.' });
			if (ctx.dialogAttachments && tools.some(({ name }) => name === 'Read')) {
				const entries = [...ctx.dialogAttachments.entries];
				const recent = entries.slice(-6).map(([id, ref]) => ({ id, file: dialogAttachmentLabel(ref).slice(-200), ...(ref.lines && { lines: ref.lines }) }));
				tail.push({ tag: 'reference-material',
					text: `${entries.length} material(s) were attached earlier in this conversation. Recent attachment IDs and names: ${JSON.stringify(recent)}. To find other attachments, use Read on ${dialogAttachmentList} (paginated). Pass the attachment ID to Read to verify original text, images, or re-parse documents. Documents and videos are analyzed for the current turn’s question. Answer directly if existing evidence is sufficient.` });
			}
			if (review || ctx.sideChat || (!journal && Boolean(intent || ctx.permissions.executionMode || ctx.task.request.goalRound))) {
				tail.push({ tag: 'system-reminder', text: mode });
			}
			if (detached) tail.push(...values.filter(({ key }) => key === 'mcp-target' || key === 'mcp-activity'
				|| key === 'subagent-state' || key === 'subagent-instructions' || key.startsWith('collaboration:')).map(({ section }) => section));
			if (ctx.promptResuming) tail.push({ tag: 'system-reminder', text: 'Resumed from local records. ' + mode });
			const resumeProgress = resumed?.progress(savedCurrent);
			if (resumeProgress) tail.push({ tag: 'system-reminder', text: resumeProgress });
				if (answering) tail.push({ tag: 'system-reminder',
					text: 'Answer the subagent’s pending question first. Read any needed materials, contact the asking subagent with its question_id, and then continue the original task.' });
				const notice = original.subagentNotice;
				const noticeStatus = notice?.kind === 'result' && ctx.collaboration?.resultStatus?.(notice.id)?.status;
				const pendingReview = noticeStatus === 'pending' || notes.some(({ kind, review }) => kind === 'result' && review?.status === 'pending');
				if (pendingReview && !answering && tools.some(({ name }) => name === 'review_subagent_result')) {
					tail.push({ tag: 'system-reminder',
						text: 'A subagent submission is awaiting review. Emit tool calls only in this turn. Verify against the delivered quotes, paths, and line numbers; accept directly when evidence is sufficient without re-reading notes. Check within scope if evidence is contradictory or missing, and read the full submission if the preview is insufficient. Submit decision: use when passing for immediate use, and deliver after receiving the receipt.' });
				} else if (!ctx.subagents?.inspecting && (noticeStatus === 'passed'
					|| notes.some(({ kind, review, inline }) => kind === 'result' && review?.status === 'passed' && inline))) {
					tail.push({ tag: 'system-reminder',
						text: 'The subagent submission has been accepted. Deliver according to the user’s requested scope. If the user asked for only the conclusion, return only the conclusion and omit derivation, delegation, and review commentary; if the conclusion is a single number, output only that number with no formula, punctuation, or Markdown.' });
				}
				if (ctx.promptProgressUpdate && !responseSchema && !review && !answering && (tools.length > 0 || mcpTools.length > 0)) {
					tail.push({ tag: 'system-reminder',
						text: "More than 2 minutes have elapsed since the last progress update to the user. If executable steps remain, write [SCRIBE_PROGRESS] on a standalone first line, briefly state what you will do next in the user's language, and call tools in the same turn without stopping at the progress update. If you are done, blocked, or need a user decision, give the final reply directly without the progress marker. Neither this reminder nor interim progress updates are retained in later context." });
				}
				if (review && reviewMaterial) tail.push({ tag: 'selected-material', text: 'Selected note change records for this turn\n' + reviewMaterial });
			const skilled = skills?.messages ?? current;
			const additions: PromptSection[] = [];
			if (outputRuleAdditions.length) additions.push(...outputRuleAdditions);
			const plan = !current[0]?.taskPrompt?.approvedPlan && approvedPlanContent(ctx.task.request);
			if (plan) additions.push({ tag: 'approved-plan', text: plan.markdown });
			const supplied = skilled;
				const outgoing = supplied.flatMap((rawMessage, index) => {
					const command = applicationGoalMessage(rawMessage);
					if (command !== undefined) return command ? [command] : [];
					if (rawMessage.role === 'tool' && (rawMessage.toolName?.startsWith('Memory') || rawMessage.toolName === 'HistorySearch'
						|| (!isKnowledgeLookupContent(rawMessage.content) && rawMessage.toolName !== knowledgeLookupToolName
							&& rawMessage.content.includes('<!--scribe-recall:') && (!ctx.recall || rawMessage.toolName !== 'SearchLocal')))) return { ...rawMessage, content: 'Historical reference unavailable.' };
					const message = replayToolSearch(omitProgressUpdate(rawMessage));
					const explicit = skills?.instructionsByMessage?.get(index === 0 ? '' : message.id ?? '-');
					const notice = index === 0 ? ctx.task.request.subagentNotice : undefined;
					// Keep result identity in the same position before and after review; current status goes near the tool receipt.
					const sections: PromptSection[] = (message.promptSections ?? []).map(section =>
						notice && section.tag === 'collaboration-update' ? noticeSection(notice) : section);
					if (explicit?.length) {
						// 拼接顺序与分隔符保持不变，只额外带上逐条来源。
						const sources = explicit.flatMap((item) => item.source ? [item.source] : []);
						sections.push({ tag: 'skill-instructions', text: explicit.map((item) => item.text).join('\n\n'),
							...(sources.length && { sources }) });
					}
					if (index === 0 && message.role === 'user') sections.push(...additions);
					if (!sections.length) return message.promptSections?.length ? { ...message, promptSections: undefined } : message;
					const content = index === 0 && plan && message.content.startsWith(ctx.task.request.instruction)
						? plan.instruction + message.content.slice(ctx.task.request.instruction.length) : message.content;
					return { ...message, content, promptSections: sections };
				});
			const directed = notes.filter(({ from }) => from === 'user').map(({ text }): Message => ({ role: 'user', content: text,
				taskPrompt: { instruction: text.length, references: 0, quotes: 0 } }));
			const historyOriginal = ctx.history ?? [];
			const sideSkills = new Map<Message, string>();
			const historyInput = ctx.sideReferenceCount === undefined ? historyOriginal : await projectReceipts(
				historyOriginal, (message) => ctx.replaySideSkill?.(message)?.then((recovered) => {
					if (recovered === undefined) return message;
					sideSkills.set(message, recovered);
					return { ...message, content: recovered };
				}));
			const historySources = new Map<Message, Message>();
			const replacedPlan = ctx.task.request.approvedPlanTaskId ?? (priorDraft ? ctx.task.request.revisesPlanTaskId : undefined);
			const replacedPlanCalls = new Map<string, boolean>();
			const projectHistory = (rawMessage: Message, index: number): Message | undefined => {
				const command = applicationGoalMessage(rawMessage);
				if (command !== undefined) return command ?? undefined;
				const message = replayToolSearch(omitProgressUpdate(rawMessage));
				if (replacedPlan && ctx.historySources?.get(historyOriginal[index]!)?.source.taskId === replacedPlan) {
					if (message.toolCalls?.some(({ name }) => name === submitPlanToolName)) {
						// 签名的调用批次不能改其中一个参数。保留其余调用与结果作为背景资料。
						for (const { name, id } of message.toolCalls) replacedPlanCalls.set(id, name === submitPlanToolName);
						const other = message.toolCalls.filter(({ name }) => name !== submitPlanToolName);
						const content = [message.content, other.length ? `Earlier plan investigation actions\n${JSON.stringify(other)}` : ''].filter(Boolean).join('\n');
						return content ? promptMessage({ tag: 'reference-material', text: content }) : undefined;
					}
					if (message.toolCallId && replacedPlanCalls.has(message.toolCallId)) {
						return replacedPlanCalls.get(message.toolCallId) ? undefined
							: promptMessage({ tag: 'reference-material', text: `Earlier plan investigation result\n${message.content}` });
					}
				}
				if (index < (ctx.sideReferenceCount ?? 0)) {
					const safeSections = message.promptSections?.filter((section) => !section.scopePath || activePaths.has(section.scopePath));
					const calls = message.toolCalls?.map(({ name, id, input }) => !name.startsWith('Memory') && name !== 'WriteMemory'
						? { name, id, input } : { name, id });
					const data = JSON.stringify({ role: message.role, content: promptText(safeSections ? { ...message, promptSections: safeSections } : message),
						...(calls?.length && { calls }),
						...(message.toolCallId && { toolCallId: message.toolCallId, toolName: message.toolName, isError: message.isError }),
						...(message.imageRefs?.length && { imageRefs: message.imageRefs }), ...(message.generatedMedia?.length && { generatedMedia: message.generatedMedia }),
						...(message.generatedVideoJobId && { generatedVideoJobId: message.generatedVideoJobId }) });
					return { role: 'user', content: 'Main chat record from before the side chat opened', promptSections: [{ tag: 'reference-material', text: data }] };
				}
				if (message.role === 'system') return promptMessage({ tag: 'reference-material', text: message.content });
				if (message.promptSections?.length && !message.content) {
					const sections = message.promptSections.filter((section) => {
						if (section.scopePath && !activePaths.has(section.scopePath)) return false;
						const checkpoint = prior.find((item) => item.section === section);
						return !checkpoint || allowCheckpoint(checkpoint);
					});
					return sections.length ? promptMessage(...sections) : undefined;
				}
				if (message.role === 'tool' && ctx.sideReferenceCount === undefined && ['MemoryRead', 'MemorySearch', 'HistorySearch', 'SearchChatHistory'].includes(message.toolName ?? '')) {
					return { ...message, content: 'Historical materials must be re-queried under current authorization.' };
				}
				return message;
			};
			// 保持原顺序且未替换任何内容时，直接使用原消息序列。第一次出现变化才复制前缀。
			let modified: Message[] | undefined;
			for (let index = 0; index < historyInput.length; index++) {
				const projected = projectHistory(historyInput[index]!, index);
				if (!modified && projected !== historyInput[index]) modified = historyInput.slice(0, index);
				if (!projected) continue;
				const original = historyOriginal[index]!;
				// 未改写的消息本身就是出处。文件回执还需区分历史和本轮阅读，重复对象保留最后一次映射。
				if (projected !== original || projected.fileRead || historySources.has(projected)) {
					historySources.set(projected, original);
				}
				modified?.push(projected);
			}
			const replayHistory = modified ?? historyInput;
			const attachedNotes: SelectedNote[] = [];
			let checkHistoricalLine: (() => Promise<void>) | undefined;
			let memoryValidation: {
				refs: MemoryEntryRef[];
				modelKey: string;
				workspacePath: string;
				recipientKey: string;
				destination?: QueuedModelDestination;
			} | undefined;
			const verifyAccess = async (address?: string, _destinationFingerprint?: string) => {
				if (!ctx.permissions.canSendOutbound()) {
					throw new SkillAccessChangedError('发送前外发授权已撤销。');
				}
				await ctx.checkWorkspace?.();
				if (ctx.task.request.intent !== intent || ctx.permissions.executionMode !== modeAtAssembly) {
					throw new SkillAccessChangedError('发送前执行模式已变化。');
				}
				if (resumed && versions) {
					const currentVersions = await resumed.versions();
					if ([...versions].some(([id, valid]) => currentVersions.get(id) !== valid)) {
						throw new SkillAccessChangedError('发送前续做资料的版本或授权已变化。');
					}
				}
				if (taskList && listTool && !allowed(listTool)) throw new SkillAccessChangedError('发送前任务清单的读取权限已变化。');
				if (autoAllowed && read && !ctx.permissions.canCallTool(read)) throw new SkillAccessChangedError('发送前技能工具已停用。');
				if (tools.length) {
					const liveTools = new Map(sceneTools(registry.all(), ctx).map((tool) => [tool.name, tool]));
					for (const { name } of tools) {
						const live = liveTools.get(name);
						if (!live || !allowed(live) || (ctx.canDescribeTool && !ctx.canDescribeTool(live))) {
							throw new SkillAccessChangedError('发送前工具权限已变化。');
						}
						if (live.mcp && !ctx.mcpRun?.canInvoke(live)) {
							throw new SkillAccessChangedError('发送前 MCP 工具授权或定义已变化。');
						}
					}
				}
				await skills?.beforeSend?.();
				if (checkHistoricalLine) {
					const readNote = registry.find('Read');
					if (!readNote || !allowed(readNote)) throw new SkillAccessChangedError('笔记读取权限已变化。');
					await checkHistoricalLine();
				}
				for (const note of attachedNotes) await note.beforeSend();
				for (const check of replayChecks) await check();
				for (const check of ctx.attachmentReportChecks ?? []) await check();
				for (const [message, original] of sideSkills) {
					if (await ctx.replaySideSkill?.(message) !== original) throw new SkillAccessChangedError('发送前历史技能授权已变化。');
				}
				ctx.mcpRun?.beforeSend();
				if (writingRules && ctx.writingRulesCurrent && !await ctx.writingRulesCurrent()) {
					throw new SkillAccessChangedError('发送前写作规则已变化。');
				}
				if (recall && (recall.hasEvidence || recallReplayChecks.length) && !await recall.valid(address)) {
					throw new SkillAccessChangedError('发送前检索资料或授权已变化。');
				}
				if (knowledgeProjection?.hasEvidence && !knowledgeProjection.valid()) throw new SkillAccessChangedError('发送前知识库检索资料或授权已变化。');
				if (memoryValidation) {
					const modelKey = JSON.stringify([ctx.model.providerId, ctx.model.model, ctx.model.reasoning ?? null]);
					const currentWorkspace = memoryWorkspacePath(ctx);
					const currentRecipientKey = memoryRecipientBinding({
						providerId: ctx.model.providerId, model: ctx.model.model, destination: ctx.modelDestination,
					});
					const currentGrant = !memoryGrantRequired || (
						ctx.task.request.memoryGrant?.allowed === true && ctx.task.request.memoryGrant.recipient === currentRecipientKey
					);
					const addressAllowed = memoryAddressAllowed(address, memoryValidation.destination);
					const allowed = memoryEligible && Boolean(ctx.memory?.enabled()) && ctx.permissions.canSendOutbound()
						&& modelKey === memoryValidation.modelKey && currentWorkspace === memoryValidation.workspacePath
						&& currentRecipientKey === memoryValidation.recipientKey && addressAllowed && currentGrant
						&& !ctx.subagentId && !ctx.sideChat && !ctx.delegatedRun && !ctx.isolatedAgent && ctx.task.request.intent !== 'review'
						&& !ctx.task.request.automation
						&& await ctx.memory!.validate(memoryValidation.refs, { workspacePath: currentWorkspace }).catch(() => false);
					if (!allowed) {
						throw new SkillAccessChangedError(addressAllowed
							? '发送前长期记忆的作用域、权限、模型或版本已变化。'
							: '发送前模型接收地址与已授权接收方不一致。');
					}
				}
				for (const { path, text } of changedDirectories) {
					if (!(await ctx.directoryRules?.forPath(path) ?? []).some((rule) => rule.path === path && rule.text === text)) {
						throw new SkillAccessChangedError('发送前目录规则或信任已变化。');
					}
				}
				for (const check of workspaceRuleChecks.values()) {
					if (!ctx.permissions.canRead(check.path)) throw new SkillAccessChangedError('发送前项目规则或权限已变化。');
					const currentText = await ctx.projectRules?.inspectFolder?.(check.folder).catch((error: unknown) => {
						ctx.signal.throwIfAborted();
						return undefined;
					});
					if (currentText !== check.text) throw new SkillAccessChangedError('发送前项目规则或权限已变化。');
				}
				if (outputRuleItems.length) {
					if (!ctx.directoryRules?.trusted()) throw new SkillAccessChangedError('发送前目录规则信任已变化。');
					for (const item of outputRuleItems) {
						if (!ctx.permissions.canWrite(toolAbsolutePath(ctx.cwd, item.target)) || !ctx.permissions.canRead(toolAbsolutePath(ctx.cwd, item.path))) {
							throw new SkillAccessChangedError('发送前输出路径权限已变化。');
						}
						const rules = await ctx.directoryRules.forPath(item.target, item.directory);
						if (!rules.some((rule) => rule.path === item.path && directoryRuleFingerprint(rule.text) === item.fingerprint)) {
							throw new SkillAccessChangedError('发送前输出路径规则或版本已变化。');
						}
					}
				}
				for (const path of activePaths) if (!await canReplayActiveNote(ctx, path)) {
					throw new SkillAccessChangedError('发送前打开笔记的授权或位置已变化。');
				}
				if (revalidateImages && !await revalidateImages()) {
					throw new SkillAccessChangedError('发送前历史图片的来源、权限或接收方已变化。');
				}
			};
			const request: ModelRequest = {
				...ctx.model,
				...((noTools || localTools) && { focusedTools: true as const }),
				...(calculationDelivery && { calculationDelivery: true as const }),
				system: workspaceSystem ?? buildSystemPrompt(promptKind, statusLanguage),
				messages: [],
				tools: finalPlan.requestTools,
				...(responseSchema && { responseSchema }),
				signal: ctx.signal,
				sessionId: review ? ctx.task.id : ctx.subagentId ?? ctx.task.request.conversationId,
				async revalidateForWarming(address: string) {
					await verifyAccess(address);
					return true;
				},
				async beforeSend(address?: string, destinationFingerprint?: string) {
					await verifyAccess(address, destinationFingerprint);
					await journal?.record(updates);
					if (mcpUpdateValue) await journal?.repeat(mcpUpdateValue);
					if (journal && changedDirectories.length) {
						const sentRules = new Set(request.messages.flatMap(({ promptSections }) => promptSections ?? [])
							.filter(({ tag }) => tag === 'project-rules').map(({ text }) => text));
						for (const { path, text } of changedDirectories) {
							if (sentRules.has(`${path}\n${text}`)) journal.deliveredRules.set(path, text);
						}
					}
				},
			};
			const rules = new Map<string, string>();
			for (const { key, section } of [...recorded, ...values]) {
				if (section.tag !== 'project-rules') continue;
				if (key === 'rules') rules.set(section.text, WRITING_RULE_FILENAME);
				if (key.startsWith('directory:')) rules.set(section.text, key.slice('directory:'.length));
			}
			const mcpLabels = new Map(mcpTools.flatMap(({ name }) => {
				const label = ctx.mcpRun?.label(name);
				return name.startsWith('mcp__') && label ? [[name, label] as const] : [];
			}));
			if (rules.size || mcpLabels.size) request.contextSources = { rules, mcpTools: mcpLabels };
			const tailNote = tail.length ? promptMessage(...tail) : undefined;
			const checkpoints = new Map<number, PromptSection[]>();
			for (const { after: position, section } of currentUpdates) {
				const anchor = checkpointAnchor(outgoing, position);
				const sections = checkpoints.get(anchor) ?? [];
				sections.push(section);
				checkpoints.set(anchor, sections);
			}
			const checkpointMessages = new Map([...checkpoints].map(([position, sections]) => [outgoing[position - 1], promptMessage(...sections)]));
			const recovery: PromptSection | undefined = journal && !review
				? { tag: 'system-reminder', text: [mode, contextProgress(ctx)].filter(Boolean).join('\n') }
				: undefined;
			const modeInProtectedMessages = currentUpdates.some((item) => item.key === 'mode'
				&& (item.after === 1 || item.after === outgoing.length));
			const recoveryBytes = recovery && !modeInProtectedMessages ? messageBytes(promptMessage(recovery)) : 0;
			let eventReserve = eventTransport ? toolEventReserve(finalPlan.state.events) : 0;
			const fixedBudgetBytes = () => inputBytes(request) + historyBytes(prefix) + historyBytes([...checkpointMessages.values()])
				+ (residentMemoryNote ? messageBytes(residentMemoryNote) : 0)
				+ (tailNote ? messageBytes(tailNote) : 0) + recoveryBytes
				+ (taskList ? messageBytes(promptMessage(fullTaskList(taskList))) : 0) + eventReserve;
			let available = maxBytes - fixedBudgetBytes();
			const firstBytes = messageBytes(outgoing[0] ?? promptMessage());
			// 摘要放不下时与旧行为一致地省略固定摘要，不因它挤掉本轮提问或历史。
			if (manualSummaryIncluded && available < firstBytes) {
				prefix = openingPrefix;
				manualSummaryIncluded = false;
				available = maxBytes - fixedBudgetBytes();
			}
			const tailReserve = currentTailReserve([...outgoing, ...directed], instructionText);
			let retainedDiscoveredNames = freshDiscoveredNames;
			if (available < firstBytes) {
				// 声明挤占硬预算时先同步重整窗口，保留当前任务、刚发现和活跃工具，避免直接撑爆请求；
				// 若硬容量仍不够，按发现顺序保留放得下的新工具，而不是让整个请求失败。
				for (let take = freshDiscoveredNames.length; take >= 0; take--) {
					retainedDiscoveredNames = freshDiscoveredNames.slice(0, take);
					finalPlan = planToolWindow({
						previous: finalPlan.state, mode: toolMode, surface, reset: true,
						initialNames: [], keepNames: [...requiredNames, ...recentUsed],
						alwaysNames: [...new Set([...requiredNames, ...retainedDiscoveredNames])],
						turnAnchor, discoveries: [], candidates, validAnchors,
					});
					tools = finalPlan.active;
					request.tools = finalPlan.requestTools;
					eventReserve = eventTransport ? toolEventReserve(finalPlan.state.events) : 0;
					available = maxBytes - fixedBudgetBytes();
					if (available >= firstBytes + tailReserve) break;
				}
			}
			const overheadBytes = maxBytes - available;
			if (reviewMaterial && available < firstBytes) {
				throw new ContextBudgetError('选中的笔记改动超出模型容量，请减少检查内容或更换模型。', { minimumBytes: overheadBytes + firstBytes, budgetBytes: maxBytes });
			}
			if (skills?.instructionsByMessage?.size && available < firstBytes) {
				throw new ContextBudgetError('选中的技能说明超出模型容量，请减少同时选用的技能或更换模型。', { minimumBytes: overheadBytes + firstBytes, budgetBytes: maxBytes });
			}
			const instruction = outgoing[0];
			let attachmentRoom = Math.min(maxSelectedNoteBytes, Math.floor(available / 4), available - historyBytes([...outgoing, ...directed]));
			if (!intent && instruction?.role === 'user' && ctx.attachmentReports) {
				const budget = Math.min(18_000, Math.floor(available / 3), available - messageBytes(instruction));
				if (budget < 320) {
					throw new ContextBudgetError('当前请求留给附件报告的空间不足，请缩小范围或选择上下文更大的模型。',
						{ minimumBytes: overheadBytes + messageBytes(instruction) + 320, budgetBytes: maxBytes });
				}
				const files = ctx.task.request.refs.filter(({ kind, lines }) => kind !== 'folder' && !lines).length;
				const previewBytes = Math.max(160, Math.floor(budget / Math.max(1, files)));
				const [videoReports, pdfReports, fileReports] = await attachmentResults([
					ctx.videoAnalysis?.read(previewBytes), ctx.pdfAnalysis?.(previewBytes), ctx.fileAnalysis?.(previewBytes),
				]);
				const reports = analysisReportSections([
					['Timestamped video analysis report', videoReports],
					['PDF analysis report', pdfReports],
					['File analysis report', fileReports],
					], budget, ctx.task.request.refs.map(({ path }) => path),
					tools.some(({ name }) => name === 'Read') ? ctx.attachmentReports : undefined, ctx.previousAttachmentVersions);
				if (reports.length) {
					const updated = { ...instruction, promptSections: [...instruction.promptSections ?? [], ...reports] };
					attachmentRoom -= messageBytes(updated) - messageBytes(instruction);
					outgoing[0] = updated;
				}
			}
			if (!generic && app && instruction?.role === 'user' && attachmentRoom > 0) {
				if (firstAnalysis && directRequest && mainVault && canOffer('run_code') && ctx.permissions.canSendOutbound()) {
					for await (const sample of selectedDataShapes(ctx, app)) {
						const first = outgoing[0]!;
						const updated = { ...first, promptSections: [...first.promptSections ?? [], sample.section] };
						const cost = messageBytes(updated) - messageBytes(first);
						if (cost > attachmentRoom) continue;
						attachmentRoom -= cost;
						attachedNotes.push({ ...sample, async beforeSend() {
							if (!['Glob', 'Read', 'run_code'].every(canOffer)) throw new SkillAccessChangedError('发送前数据分析工具权限已变化。');
							await sample.beforeSend();
						} });
						outgoing[0] = updated;
					}
				}
				for await (const note of selectedNotes(ctx, app)) {
					const first = outgoing[0]!;
					// 批注段落紧接在这篇笔记的原文之后，作为独立的一段。
					let delivered = note;
					let updated = { ...first, promptSections: [...first.promptSections ?? [], note.section, ...note.annotations ? [note.annotations] : []] };
					let cost = messageBytes(updated) - messageBytes(first);
					if (cost > attachmentRoom && note.annotationCount) {
						const hint = tools.some(tool => tool.name === 'Read') ? ' Use Read with this path and annotations_only=true, paginating with offset and limit.' : ' Narrow the reference scope to verify.';
						const summary: PromptSection = { tag: 'selected-material', text: `${JSON.stringify(note.path)} has ${note.annotationCount} annotation(s) exceeding this turn’s inline budget.${hint}` };
						updated = { ...first, promptSections: [...first.promptSections ?? [], summary] };
						cost = messageBytes(updated) - messageBytes(first);
						delivered = { path: note.path, section: summary, beforeSend: note.beforeSend };
					}
					if (cost > attachmentRoom) continue;
					attachmentRoom -= cost;
					attachedNotes.push(delivered);
					outgoing[0] = updated;
				}
			}
			// A turn's quoted evidence belongs with its question, including after a subsequent tool result.
			const canReadSource = ctx.noteSourceMessages && tools.some(tool => tool.name === 'Read');
			const sourceQuestion = outgoing[0];
			if (canReadSource && focused && app && sourceQuestion?.role === 'user' && (ctx.manualSummary || ctx.preparedHistory?.() || reason === 'overflow'
				|| historyBytes(replayHistory) + historyBytes([...outgoing, ...directed]) > available)) {
				const historical = await requestedHistoricalLine({ ...ctx, app });
				if (historical) {
					const proof: Message = { ...sourceQuestion, promptSections: [...sourceQuestion.promptSections ?? [],
						{ tag: 'reference-material', text: 'Pre-compaction delivered original line and current file version verification\n' + historical.text },
						{ tag: 'system-reminder', text: 'Cite the earlier line from original in this receipt. sourceKind=read means that range was read at the time, attached means the text was attached, and search means it came from search. Use changed to check version drift. Describe the earlier read strictly from this receipt.' }] };
					if (messageBytes(proof) <= available && messageBytes(proof) - messageBytes(sourceQuestion) <= available / 4) {
						outgoing[0] = proof;
						checkHistoricalLine = historical.beforeSend;
					}
				}
			}
			const firstCheckpoint = checkpointMessages.get(instruction);
			if (firstCheckpoint) checkpointMessages.set(outgoing[0], firstCheckpoint);
			const fitted = await fitMessages({ ...ctx, history: replayHistory,
				summarizeHistory: summarizeOriginals(ctx, historySources) }, [...outgoing, ...directed], available, maxBytes, reason, current, historySources);
			request.contextCompactionId = fitted.compactionId;
			if (fitted.windowKey && ctx.mcpRun) {
				const windowKey = fitted.windowKey;
				request.onDispatch = async () => { ctx.mcpRun?.advanceWindow(windowKey); };
			}
			// A checkpoint after a tool result goes after the entire result batch, without changing the recorded tool message.
			const currentStart = outgoing[0] ? fitted.messages.indexOf(outgoing[0]) : -1;
			const fitOutput = fitted.compacted && checkHistoricalLine && currentStart > 0 && oldLineOnly(instructionText)
				? [...shortenAcknowledgedRecords(fitted.messages.slice(0, currentStart)), ...fitted.messages.slice(currentStart)]
				: fitted.messages;
			const placed = fitOutput.flatMap((message, index, messages) => {
				const checkpoint = checkpointMessages.get(message) ?? (message.toolCallId
					? [...checkpointMessages].find(([source]) => source?.toolCallId === message.toolCallId)?.[1] : undefined);
				if (!checkpoint || messages[index + 1]?.role === 'tool') return [message];
				return [message, checkpoint];
			});
			let baseMessages = [...prefix, ...placed, ...(tailNote ? [tailNote] : [])];
			const retainedAnchors = new Set(messageAnchorKeys(baseMessages).filter((key): key is string => Boolean(key)));
			let finalEvents: ToolWindowEvent[] = eventTransport ? visibleToolEvents(finalPlan.state.events) : [];
			const anchorsMissing = eventTransport && finalEvents.some((event) => anchorBoundary(baseMessages, event.anchor) === undefined);
			const manualWindowKey = ctx.manualSummary
				? JSON.stringify([
					ctx.manualSummaryBoundary ?? (ctx.history?.[0] ? ctx.historySources?.get(ctx.history[0])?.source.taskId ?? null : null),
					createHash('sha256').update(ctx.manualSummary).digest('hex'),
				])
				: undefined;
			const previousWindowKey = previousState?.windowKey;
			let previousHadManual = false;
			let previousManualFit: string | null = null;
			let sameManual = false;
			if (previousWindowKey) {
				try {
					const parsed: unknown = JSON.parse(previousWindowKey);
					if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && 'manual' in parsed) {
						const record = parsed as { manual?: unknown; fit?: unknown };
						previousHadManual = true;
						if (record.manual === manualWindowKey) {
							sameManual = true;
							previousManualFit = typeof record.fit === 'string' ? record.fit : null;
						}
					}
				} catch { /* 旧格式窗口标识按新窗口处理。 */ }
			}
			const nextManualWindowKey = manualWindowKey !== undefined
				? JSON.stringify({ manual: manualWindowKey, fit: fitted.windowKey ?? (sameManual ? previousManualFit : null) })
				: undefined;
			const windowKeyChanged = manualWindowKey !== undefined
				? nextManualWindowKey !== previousWindowKey
				: (fitted.windowSwitched && fitted.windowKey !== undefined && fitted.windowKey !== previousWindowKey) || previousHadManual;
			if (windowKeyChanged || anchorsMissing) {
				// 真实压缩/摘要换窗，或锚点随历史改写消失：在本次请求同步重整为稳定首批；
				// 优先当前任务、刚发现和近期使用的工具，不无限沿用旧的过期发现。
				finalPlan = planToolWindow({
					previous: toolPlan.state, mode: toolMode, surface, reset: true,
					initialNames: [], keepNames: [...requiredNames, ...recentUsed],
					alwaysNames: [...new Set([...requiredNames, ...retainedDiscoveredNames])],
					turnAnchor, discoveries: discoveryBatches, candidates, validAnchors: retainedAnchors,
				});
				tools = finalPlan.active;
				request.tools = finalPlan.requestTools;
				finalEvents = eventTransport ? visibleToolEvents(finalPlan.state.events) : [];
			}
			if (manualWindowKey !== undefined) finalPlan.state.windowKey = nextManualWindowKey;
			else if (fitted.windowKey !== undefined) finalPlan.state.windowKey = fitted.windowKey;
			else if (previousHadManual) delete finalPlan.state.windowKey;
			if (eventTransport && finalEvents.length) {
				const inserted = insertToolEvents(baseMessages, finalEvents);
				if (inserted.missing) {
					// 极少数锚点仍不可用时，直接按当前有效工具同步重整，不保留悬空事件。
					finalPlan = planToolWindow({
						previous: finalPlan.state, mode: toolMode, surface, reset: true,
						initialNames: [], keepNames: [...requiredNames, ...recentUsed],
						alwaysNames: [...requiredNames],
						turnAnchor, discoveries: [], candidates, validAnchors: retainedAnchors,
					});
					tools = finalPlan.active;
					request.tools = finalPlan.requestTools;
					finalEvents = [];
					baseMessages = [...prefix, ...placed, ...(tailNote ? [tailNote] : [])];
				} else baseMessages = inserted.messages;
			}
			request.messages = baseMessages;
			if (residentMemoryNote) {
				// 紧跟全部保留历史（含摘要）之后、本轮第一条任务消息之前；没有内容或被禁用时完全省略。
				let at = outgoing[0] ? request.messages.indexOf(outgoing[0]) : -1;
				if (at < 0) at = tailNote && request.messages.at(-1) === tailNote ? request.messages.length - 1 : request.messages.length;
				request.messages = [...request.messages.slice(0, at), residentMemoryNote, ...request.messages.slice(at)];
			}
			let toolsCommitted = false;
			let windowRecord: Promise<void> | undefined;
			// 内存窗口同步更新；会话记录随提交返回给派发路径等待，内容不变或没有记录入口时没有写入。
			const commitTools = (): void | Promise<void> => {
				if (toolsCommitted) return;
				const room = ctx.mcpRun?.catalogRoom?.();
				if (room === undefined) delete finalPlan.state.mcpCatalogRoom;
				else finalPlan.state.mcpCatalogRoom = room;
				if (ctx.toolWindow) {
					if (surface === 'default') {
						ctx.toolWindow.state = finalPlan.state;
						ctx.toolWindow.restored = undefined;
						windowRecord = persistToolWindow(ctx.toolWindow, finalPlan.state, after, (name) => remotes().get(name)?.mcp);
					} else (ctx.toolWindow.isolated ??= {})[surface] = finalPlan.state;
				} else {
					let states = localWindows.get(ctx);
					if (!states) localWindows.set(ctx, states = new Map<string, ToolWindowState>());
					states.set(surface, finalPlan.state);
				}
				ctx.mcpRun?.commitDiscovery?.();
				commitImageDelivery?.();
				toolsCommitted = true;
				for (const effect of dispatchEffects) effect();
				const delivered = commitDeliveries(ctx.delivered, pending);
				return delivered && windowRecord ? Promise.all([windowRecord, delivered]).then(() => undefined) : windowRecord ?? delivered;
			};
			request.commitTools = commitTools;
			const advanceWindowKey = fitted.windowKey ?? (manualWindowKey !== undefined ? nextManualWindowKey : undefined);
			request.onDispatch = async () => {
				if (advanceWindowKey && ctx.mcpRun) ctx.mcpRun.advanceWindow(advanceWindowKey);
				await commitTools();
			};
			if (taskList && outgoing[0]?.role === 'user') {
				// 仅缩短回执不算换窗：本轮的增量链照旧，只看锚点是否仍在请求里、余量是否放得下。
				// 真实压缩换窗或溢出重建优先于同一轮内存里的旧状态：一律按当前有界清单重新开始，不带入可能已不在上下文里的旧清单。
				const previous = fitted.windowSwitched || reason === 'overflow' ? undefined : taskDeliveries.get(ctx.task) ?? savedTasks(ctx);
				const delivery = placeTaskList(previous, taskList, outgoing, request.messages, after,
					() => maxBytes - inputBytes(request), messageBytes);
				if (hosted) dispatchEffects.push(() => taskDeliveries.set(ctx.task, delivery));
				else taskDeliveries.set(ctx.task, delivery);
				if (delivery.appended || delivery.restarted) {
					pending.push({ kind: 'tasks', after, latest: delivery.latest,
						...(delivery.restarted && { reset: true as const, ...(delivery.base && { base: delivery.base }) }),
						...(delivery.appended && { update: delivery.appended }) });
				}
			}
			if (fitted.compacted && !review) {
				const latestStates = new Map([...recorded, ...values].filter(({ after }) => after > 0).map((item) => [item.key, item]));
				const restore = [
					...(recovery ? [recovery] : []),
					...['date', 'active-note', 'subagent-state'].flatMap((state) => {
						const latest = latestStates.get(state);
						return latest && allowCheckpoint(latest) ? [latest.section] : [];
					}),
					...projects.flatMap(({ key: _key, text, ...metadata }) => text ? [{ ...metadata, text }] : []),
					...values.filter(({ key }) => key.startsWith('directory:')).map(({ section }) => section),
					...supplied.filter((message) => message.toolCallId && !placed.some(({ toolCallId }) => toolCallId === message.toolCallId))
						.flatMap((message) => message.promptSections?.filter(({ tag }) => tag === 'skill-instructions') ?? []),
				];
				const included = new Set(request.messages.flatMap(({ promptSections }) => promptSections?.map(({ text }) => text) ?? []));
				let room = maxBytes - inputBytes(request);
				for (const section of restore) {
					if (included.has(section.text)) continue;
					const message = promptMessage(section);
					const size = messageBytes(message);
					if (size <= room) { request.messages.push(message); room -= size; included.add(section.text); }
				}
			}
			const first = outgoing[0];
			const userIndex = first?.role === 'user' ? request.messages.indexOf(first) : -1;
			if (userIndex >= 0 && first && (ctx.manualSummary || fitted.compacted)) {
				const sections: PromptSection[] = ctx.manualSummary ? [{ tag: 'reference-material', text: manualSummaryContext(ctx.manualSummary) }] : [];
				const room = maxBytes - inputBytes(request) + messageBytes(first);
				const place = (extra: PromptSection[]) => {
					const message = { ...first, promptSections: [...first.promptSections ?? [], ...sections, ...extra] };
					if (messageBytes(message) > room) return false;
					request.messages[userIndex] = message;
					return true;
				};
				if (checkHistoricalLine || !canReadSource || !place([{ tag: 'system-reminder', text: noteSourceHint }])) {
					if (sections.length) place([]);
				}
			}
			if (userIndex >= 0) for (const { page } of attachedNotes) {
				if (page) ctx.readDelivery.remember(request.messages[userIndex]!, page);
			}
			if (userIndex >= 0 && mainVault && !intent) journal?.offerNotes(request.messages[userIndex]!,
				attachedNotes.flatMap(({ page, section }) => page && section.source ? [section] : []));
			if (!ctx.sideChat && !ctx.subagentId && !ctx.delegatedRun && !intent) for (const message of request.messages) {
				const { fileRead } = message;
				if (fileRead && historySources.has(message) && /\.md$/iu.test(fileRead.path)
					&& ctx.permissions.canRead(fileRead.path) && !ctx.permissions.readLines?.(fileRead.path)) {
					ctx.readDelivery.remember(message, fileRead);
				}
			}
			const lastResult = current.at(-1);
			if (ctx.subagentId && !notes.length && lastResult && !lastResult.skipped
				&& !current.some(({ id }) => id?.startsWith('steer:'))
				&& request.messages.some(message => message.role === 'tool' && message.toolCallId === lastResult.toolCallId
					&& message.content === lastResult.content)) {
				const literalEvidence = completeReadSearch(instructionText, lastResult);
				if (literalEvidence) {
					const hint = promptMessage(...literalEvidence);
					if (inputBytes(request) + messageBytes(hint) <= maxBytes) request.messages.push(hint);
				}
			}
			if (lastResult && finalEvidencePage(lastResult) && request.messages.some(message =>
				message.role === 'tool' && message.toolCallId === lastResult.toolCallId && message.content === lastResult.content)) {
				const hint = promptMessage({ tag: 'system-reminder', text: 'The structured query above already verified the listed properties, sections, and matching body mentions. quote corresponds line by line starting at firstLine; section body starts at bodyFirstLine. Cite only the exact single line for a single-line quote. Deliver directly if the evidence already covers the requested notes and fields.' });
				if (inputBytes(request) + messageBytes(hint) <= maxBytes) request.messages.push(hint);
			}
			const video = videoAttachments(ctx, userIndex);
			if (video) request.video = video;
			const parsedImages = ctx.fileAnalysisImages;
			const nativeMessages = parsedImages?.size
				? request.messages.map((message) => message.imageRefs
					? { ...message, imageRefs: message.imageRefs.filter(({ path }) => !parsedImages.has(path)) }
					: message)
				: request.messages;
			const images = imagesFor(ctx, nativeMessages, outgoing);
			if (images) request.images = images;
			return request;
		},
	};
}

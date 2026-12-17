import { createHash } from 'node:crypto';
import { approvedPlanContent } from '../../interaction/chatPlan';
import { goalCommandCallPrefix } from '../../interaction/chatGoal';
import { chatAcknowledgement, wantsOnlyTable } from '../../runtime/explicitReply';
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
import { workspaceSystemPrompt, workspaceWording } from './workspacePrompt';
import { activeMode, chatSystemPrompt, childSystemPrompt, dialogSystemPrompt, focusedChatSystemPrompt } from './systemPrompt';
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
import { browserRequest, browserTaskTools, defaultToolLimit, focusedToolNames, routingText, taskToolNames } from '../../tools/toolDiscovery';
import { conversationSearch } from '../../tools/conversationTools';
import { viewerEnabled } from '../../tools/external/browserHost';
import { sceneTools } from '../../tools/toolVisibility';
import { webFetchToolName, webSearchToolName } from '../../tools/external/webTools';
import { maxSelectedNoteBytes, selectedNotes, type SelectedNote } from './selectedNotes';
import { analysisReportSections, attachmentResults } from './analysisReports';
import type { ContextBuilder, ContextCompaction, Message, ModelRequest, NoteRef, RunContext, RunSummary, TaskRequest, ToolCall, ToolRegistry } from '../../types';

const referencePrefix = '\n\n本次任务的资料引用：';
const quotePrefix = '\n\n聊天中选中的引文（仅供参考）\n';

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
		return promptMessage({ tag: 'reference-material', text: '应用执行用户指定命令的回执\n'
			+ (typeof exit === 'number' ? `实际退出码 ${exit}\n` : '没有可验收的退出码\n') + message.content });
	}
	return undefined;
}

function noticeSection(notice: NonNullable<TaskRequest['subagentNotice']>): PromptSection {
	return { tag: 'collaboration-update', text: '协作资料\n' + JSON.stringify([{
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
	return {
		instruction: message.content.slice(0, at),
		refs: parse(message.content.slice(at + referencePrefix.length, at + prompt.references)) as NoteRef[],
		quotes: parse(message.content.slice(at + prompt.references + quotePrefix.length, at + prompt.references + prompt.quotes)) as string[],
	};
}

const replyPreview = '…（为续写，仅提供上一段回答的末尾）\n';

export class ContextBudgetError extends Error {}

function bytes(value: unknown): number {
	return Buffer.byteLength(JSON.stringify(value));
}

const messageOverhead = 32;

function messageBytes(message: Message): number {
	const { role, toolCalls, toolCallId, toolName, isError, rawAssistant } = message;
	const blocks = rawAssistant?.content.map((block) => {
		if (block.type !== 'thinking' || block.durationMs === undefined) return block;
		const { durationMs: _duration, ...sent } = block;
		return sent;
	});
	if (blocks) return messageOverhead + bytes(blocks);
	const extra = promptExpansion(message);
	const content = extra === undefined ? promptText(message) : message.content;
	return messageOverhead + (extra ?? 0) + bytes({ role, content, toolCalls, toolCallId, toolName, isError });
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
	const intro = '以下是本对话中用户先前明确提出的约定，按时间从早到晚排列。只在本次任务仍适用时遵守，有冲突时以较新的用户指令为准。不要重复执行旧任务。';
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
		{ tag: 'reference-material', text: '完整读取的全部字面匹配行与同名小节\n' + text },
		{ tag: 'system-reminder', text: '应用已经在这份完整原文中核对列出的字面词，无需复搜这些词。任务若指同名小节，按正文实际行号引用。语义判断仍依据原文，其他范围或其他匹配条件可继续查询。' },
	];
}

const noteSourceHint = '如本轮要求核对旧版笔记，即使摘要中没有文件名，也可用 Read 打开 note-source:list，再按出处编号、原行号取回并核对版本。';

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
		const content = instruction.slice(0, boundary).trimEnd() + '\n（这批记录已在聊天中留存。）';
		return { ...message, content, taskPrompt: { instruction: content.length, references: 0, quotes: 0 } };
	});
}

function runSummaryMessage(summary: RunSummary): Message {
	return promptMessage({ tag: 'reference-material', text: `当前任务交接摘要（仅供参考）\n以下是应用保存的实际工具回执。已完成的读取和写入按回执复用。对照原要求继续未完成的步骤，未知结果先核对。\n\n${summary.text}` });
}

/** 摘要按原始记录取材。限定出处表的作用域，让等待发送的请求可以释放已裁掉的历史副本。 */
function summarizeOriginals(ctx: RunContext, originals: ReadonlyMap<Message, Message>): RunContext['summarizeHistory'] {
	const summarize = ctx.summarizeHistory;
	if (!summarize) return;
	return (dropped, room, budget, proactive) => {
		const selected = new Set<Message>();
		for (const message of dropped) {
			const stored = originals.get(message) ?? message;
			selected.add(ctx.historySources?.get(stored)?.original ?? stored);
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
			throw new ContextBudgetError('本次指令、写作规则或工具请求过长，请缩小范围后重试。');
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
		text: `较早对话摘要（仅供参考）\n较新的用户决定优先。命令是否成功须依据退出码，必要时以 SearchChatHistory 按关键词取回记录。\n\n${prepared.text}` }) : undefined;
	const retained = earlier.length < history.length && agreements.length ? retainedAgreements(agreements, chatRoom) : undefined;
	const room = chatRoom - (retained ? messageBytes(retained) : 0);
	const fitted = retained ? kept(room) : { earlier, recent };
	const historyRoom = room - historyBytes(fitted.recent);
	const historySummaryRoom = Math.min(4_600, Math.floor(budget / 4), historyRoom);
	const dropped = history.length - fitted.earlier.length;
	const applyPrepared = Boolean(preparedNote && messageBytes(preparedNote) <= historySummaryRoom && through + 1 >= dropped);
	const historical = !applyPrepared && dropped > 0 && historySummaryRoom >= 768
		? await ctx.summarizeHistory?.(new Set(originalHistory.slice(0, dropped)), historySummaryRoom, maxBytes) : undefined;
	const candidate = historical?.text ? promptMessage({ tag: 'reference-material',
		text: `较早对话摘要（仅供参考）\n较新的用户决定优先。摘要中的待办和路径仅供理解进度、引用或按当前任务核对。\n\n${historical.text}`,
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
			const discovered = discoveredTools(current);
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
			const browser = !generic && !dialog && !intent && !ctx.sideChat && !ctx.subagentId && !original.target && app && viewerEnabled(app)
				? browserRequest(instructionText) : undefined;
			const focusBrowser = browser === 'focus' && focused && !original.refs.length && !ctx.delegatedRun
				&& canOffer(deferredSearchName) && canOffer('BrowserRead') && canOffer('BrowserAct') && canOffer('BrowserExtract');
			const primaryTools = explicitProgram ? undefined : attachedOnly ? ['Read', deferredSearchName]
				: webFollowUp ? [webSearchToolName, webFetchToolName]
				: search && describe(search) && ctx.permissions.canCallTool(search) ? [obsidianSearchToolName, 'Read', deferredSearchName]
				: explicitWrite ? ['Read', 'Write', 'Edit', 'Glob', 'Grep', deferredSearchName]
				: focusBrowser ? browserTaskTools(instructionText) : undefined;
			const used = new Set([...current].reverse().flatMap(m => m.role === 'tool' && !m.skipped && !m.isError && m.toolName ? [m.toolName] : []));
			// 已实际执行的命令即使以非零状态退出，下一步仍可检查参数。审批拒绝没有退出码。
			const last = current.at(-1);
			if (last?.role === 'tool' && last.isError && !last.skipped && typeof last.execution?.exitCode === 'number'
				&& (last.toolName === 'Bash' || last.toolName === 'PowerShell')) used.add(last.toolName);
			const localTools = focusedToolNames(primaryTools, expanded, discovered, used);
			if (!ctx.goalCommand && !noTools && !localTools && !ctx.subagents?.inspecting) {
				await ctx.mcpRun?.ready((tool) => ctx.permissions.canCallTool(tool), ctx.signal);
			}
			const scene = responseSchema || ctx.goalCommand || noTools ? [] : sceneTools(registry.all(), ctx);
			const visibleTools = scene
				.filter(({ name }) => (!answering || canUseToolWhileAnswering(name)) && (!localTools || localTools.includes(name))
					&& (!ctx.subagents?.inspecting || answering || name === 'read_subagent_result'));
			const projectMcp = !ctx.goalCommand && !noTools && !localTools && !ctx.subagents?.inspecting && !responseSchema && !answering;
			const native = visibleTools.filter(tool => !tool.mcp);
			const names = native.map(({ name }) => name);
			const listTool = native.find(({ name }) => name === 'TaskList');
			const taskList = ctx.chatTasks && listTool && ctx.permissions.canCallTool(listTool) ? await boundedTaskList(ctx.chatTasks) : undefined;
			const text = routingText([instructionText, ...current.filter(m => m.role === 'user' && m.id?.startsWith('steer:')).map(m => m.content)].join('\n'));
			const conversations = conversationSearch(text.toLowerCase());
			const selected = localTools || answering ? new Set(names) : taskToolNames(names, {
				text, browser: Boolean(browser), discovered: discovered ?? new Set(),
				used,
				searchedWeb: current.some(m => m.role === 'tool' && m.toolName === webSearchToolName && !m.isError && !m.skipped),
				conversations: conversations && conversations.size < 5 ? conversations : undefined,
				hasSkills: Boolean(skills?.guidance || original.skillMentions?.length), hasChildren: Boolean(ctx.subagents?.hasChildren?.()),
				hasTasks: Boolean(taskList?.tasks.length || taskList?.remaining), sideChat: Boolean(ctx.sideChat), generic, hasMcp: ctx.mcpRun?.hasServers() ?? false,
			});
			const mcpSlots = selected.has(deferredSearchName) ? Math.max(0, defaultToolLimit - selected.size) : undefined;
			const mcpTools = ctx.mcpRun?.project(visibleTools, maxBytes / 4, projectMcp && ctx.mcpRun.canProject(describe), hideBackupSearch, mcpSlots) ?? [];
			const tools = native.filter(tool => selected.has(tool.name))
				.map((tool) => subagentRequestTool(tool, ctx.subagents, answering))
				.map(tool => ctx.subagentId && tool.name === 'Read' ? { ...tool,
					description: tool.description + ' 已知笔记路径时直接读取。只找某个小节或原句时，优先按行读开头或定位标题后按范围读；证据齐全即交稿。' } : tool)
				.map(withToolIntent);
			const allowed = (tool: Parameters<typeof describe>[0]) => ctx.permissions.canCallTool(tool);
			const replayToolSearch = (message: Message): Message => {
				if (message.role !== 'tool' || message.isError) return message;
				let content = message.content;
				if (message.toolName === deferredSearchName) {
					// 暂时不发声明与权限撤回分开判断，避免每换一批工具就改写历史中的有效发现回执。
					content = replayDeferredSearch(content, scene, ctx.mcpRun, allowed);
				} else if (message.toolName === 'search_mcp_tools' && !ctx.mcpRun?.canReplay(content, allowed)) {
					content = 'MCP 工具定义已变化或不再获准，请重新搜索。';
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
			const modeText = dialog ? '当前为对话模式。库内查询仅限本轮授予的资料，可按需使用当前提供的网页查询和只读 MCP 服务。' : activeMode(intent, modeAtAssembly, ctx.sideChat, ctx.task.request.goalRound,
				{ plan: planAvailable, goalReport: tools.some(({ name }) => name === 'ReportGoal'), mechanicalGoal: ctx.mechanicalGoal, goalCommand: Boolean(ctx.goalCommand) })
				+ (intent === 'plan' && planAvailable && ctx.plan?.path ? ` 计划文件：${ctx.plan.path}。` : '');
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
				...(mcpCatalog ? [{ server: '工具目录', instructions: mcpCatalog }] : [])];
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
					`MCP 服务器 ${server} 的参考说明：\n${instructions}`).join('\n\n'),
					sources: mcpInstructions?.map(({ server, instructions }) => sourceOf('mcp', server, instructions)) },
			];
			const values: PromptCheckpoint[] = [];
			for (const project of projects) {
				const { key, text, ...metadata } = project;
				if (hiddenDirectory(key)) continue;
				if (text) values.push({ key, after: initial ? 0 : after, section: { ...metadata, text } });
				else if (recorded.some((item) => item.key === key)) values.push({ key, after, section: {
					tag: 'system-reminder', text: `先前交付的${key === 'rules' ? '项目规则' : key === 'skills' ? '技能目录' : key === 'agents' ? '子助手目录' : 'MCP 说明'}已撤销。`,
				} });
			}
			if (initial) values.push({ key: 'session', after: 0, section: { tag: 'session-snapshot', text: environmentSnapshot(now, mainVault ? app : undefined, ctx) } });
			if (session?.section.tag === 'session-context' && !generic && !latestRecorded.has('session-supplement')) {
				values.push({ key: 'session-supplement', after, section: { tag: 'system-reminder', text: environmentSnapshot(now, mainVault ? app : undefined, ctx, true) } });
			}
			const lastDate = latestRecorded.get('date') ?? session;
			if (lastDate && !lastDate.section.text.includes(`日期 ${contextDate(now)}`)) {
				values.push({ key: 'date', after, section: { tag: 'system-reminder', text: `当前日期 ${localCalendar(now)}。` } });
			}
			if (!generic && (activeNote || recorded.some(({ key }) => key === 'active-note'))) values.push({ key: 'active-note', after: initial ? 0 : after,
				section: { tag: 'system-reminder', ...(activeNote && { scopePath: activeNote }), text: activeNote
					? `当前打开的笔记 ${JSON.stringify(activeNote)}。` : '当前没有获准交付的打开笔记。' },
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
			const viewsRevoked = '当前会话的交互视图输出目录已不可用。';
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
				section: { tag: 'subagent-state', text: ctx.subagentPrompt ?? '当前任务没有额外协作状态。' } });
			const peers = notes.filter(({ from }) => from !== 'user');
			for (const peer of peers) values.push({ key: `collaboration:${peer.id}`, after,
				section: { tag: 'collaboration-update', text: '协作资料\n' + JSON.stringify([peer]) } });
			values.push({ key: 'mode', after, section: { tag: 'system-reminder', text: mode } });
			// 草案与上一版由运行时按当前位置交付，模型不再单独读取。
			const submittedThisRun = current.some(({ toolName, isError, skipped }) => toolName === submitPlanToolName && isError === false && !skipped);
			const priorDraft = intent === 'plan' && !submittedThisRun ? await ctx.plan?.read() : undefined;
			if (priorDraft) {
				values.push({ key: 'plan-draft', after, section: { tag: 'system-reminder',
					text: `本轮已有的计划草案，修订时在此基础上给出完整新版：\n${priorDraft}` } });
			}
			if (mcpTarget) values.push({ key: 'mcp-target', after, section: { tag: 'system-reminder',
				text: `用户本次点选的 MCP 服务器是 ${JSON.stringify(mcpTarget)}。MCP 操作限于这台服务器可用的工具。` } });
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
				if (key === 'date' && session?.section.tag === 'session-context' && section.text.startsWith('当前日期 ')
					&& session.section.text.includes(section.text.slice(2))) return false;
				if (key === 'subagent-instructions') return ctx.subagentInstructions === section.text;
				if (key === 'subagent-state' && section.text.includes('contact_subagent 的 report')) return false;
				if (key.startsWith('directory:')) return changedDirectories.some(({ path, text }) =>
					key === `directory:${path}` && section.text === `${path}\n${text}`);
				if (key === 'interactive-views') return viewsReminder ? section.text === viewsReminder : section.text === viewsRevoked;
				if (key === 'mcp-target') return Boolean(mcpTarget) && section.text.includes(JSON.stringify(mcpTarget));
				if (key === 'plan-draft') return Boolean(priorDraft) && section.text === `本轮已有的计划草案，修订时在此基础上给出完整新版：\n${priorDraft}`;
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
			const workspaceToolNames = generic ? [...tools, ...mcpTools].map(({ name }) => name) : [];
			const workspaceEnvironment = !ctx.previousWorkspace || ctx.previousWorkspace.path === ctx.cwd
				? session?.section.text : undefined;
			const workspaceSystem = generic ? [workspaceSystemPrompt, workspaceEnvironment?.startsWith(`工作区 ${JSON.stringify(ctx.cwd)}。`)
				? workspaceEnvironment : environmentSnapshot(now, undefined, ctx),
				'本轮可用工具范围：' + (workspaceToolNames.length ? workspaceToolNames.join('、') : '无工具。')].join('\n') : undefined;
			if (generic) {
				if (ctx.previousWorkspace && ctx.previousWorkspace.path !== ctx.cwd) start.push({ tag: 'system-reminder',
					text: `工作区已由 ${JSON.stringify(ctx.previousWorkspace.path)} 变更为 ${JSON.stringify(ctx.cwd)}。变更前的相对路径仍指向当时的目录。` });
				await ctx.projectRules?.include(ctx.cwd, true);
				for (const ref of ctx.task.request.refs.slice(0, 100)) {
					if (ref.pastedImage) continue;
					const path = await resolveToolPath(ctx, ref.path, 'read').catch(() => undefined);
					if (path) await ctx.projectRules?.include(path.absolutePath, path.stat?.isDirectory());
				}
				const rules = ctx.projectRules?.context();
				if (rules) start.push({ tag: 'project-rules', text: rules });
				if (ctx.projectRules?.incomplete()) start.push({ tag: 'system-reminder', text: '适用项目规则未完整读取，部分规则超过读取范围或无法访问。' });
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
			const constraints = constraintReminder(ctx.constraintLedger?.() ?? []);
			if (constraints) tail.push({ tag: 'system-reminder', text: constraints });
			if (explicitProgram && tools.some(({ name }) => name === 'run_code')) tail.push({ tag: 'system-reminder',
				text: 'PTC 脚本在沙盒内搜索、批量读和筛选。result 只放汇总和关键数值，citations 放必要的原文件 path 和正文 line，宿主附原句。已有结论和出处时直接作答。若仅需复核出处，传 verify: 本轮 evidence 编号。避免用新脚本重新列出同一批来源或原句。' });
			// 只投影本轮工具事实，和收尾补查分开，不改变模型的输出模式，也不进历史。
			const progress = focused && !ctx.sideChat && !ctx.submission && !ctx.delegatedRun && !ctx.goalCommand
				&& ctx.hookToolBudget === undefined && !dialog && !onlyTable && !responseSchema && !ctx.promptResuming
				&& !ctx.promptDeliveryCheck && tools.length ? deliveryProgress(instructionText, current, ctx.cwd) : undefined;
			if (progress) tail.push({ tag: 'system-reminder', text: progress });
			if (browser && tools.some(({ name }) => name === 'BrowserExtract')) tail.push({ tag: 'system-reminder',
				text: '获准后先核实样页。入口或框架不能证明受阻。遇登录墙、付费或验证就停，不绕过，区分自身限制和实测。已有 catalogId 用 BrowserAct(tab,url=firstUrl,summaryOnly=true) 看 selectorHints。目录自带标题，只选正文。只要 TXT 就暂存后合并，传 expectedCount。审批或范围未定须逐批确认。同轮续批及合并用 afterBatch=true 继承目录，需复核末页在末批设 verifyLast=true。核对 verifiedLast、verifiedOutput 和异常项。' });
			if (ctx.promptDeliveryCheck) tail.push({ tag: 'system-reminder', text: ctx.promptDeliveryCheck });
			if (onlyTable) tail.push({ tag: 'system-reminder',
				text: '正文只输出 Markdown 表格。各列遵照用户指定的格式，要求只填状态的列不附备注。每段引文标明原句所在行；引用单行正文时只写该行号，小节标题的行号另算。' });
			if (localTools && tools.some(({ name }) => name === deferredSearchName)) tail.push({ tag: 'system-reminder',
				text: (tagEvidence ? '按标签跨笔记核对时，在同一条 ObsidianSearch 调用中用 tag:#标签 指定标签、path 指定目录，properties 和 sections 同时索取所问项目。' : '')
					+ '应用先提供当前任务直接需要的工具。若还有明确需要的能力未列出，可用 search_tools 查询并展开下一步的工具范围。' });
			if (ctx.dialogAttachments && tools.some(({ name }) => name === 'Read')) {
				const entries = [...ctx.dialogAttachments.entries];
				const recent = entries.slice(-6).map(([id, ref]) => ({ id, file: dialogAttachmentLabel(ref).slice(-200), ...(ref.lines && { lines: ref.lines }) }));
				tail.push({ tag: 'reference-material',
					text: `本对话早先已附加 ${entries.length} 份资料。最近的附件编号与名称：${JSON.stringify(recent)}。查找其他附件时用 Read 读取 ${dialogAttachmentList}（可分页）。需要核对旧附件原文、图片或重新解析文档时，把附件编号交给 Read。文档和视频按本轮问题解析。已有充分证据时直接回答。` });
			}
			if (review || ctx.sideChat || (!journal && Boolean(intent || ctx.permissions.executionMode || ctx.task.request.goalRound))) {
				tail.push({ tag: 'system-reminder', text: mode });
			}
			if (detached) tail.push(...values.filter(({ key }) => key === 'mcp-target' || key === 'mcp-activity'
				|| key === 'subagent-state' || key === 'subagent-instructions' || key.startsWith('collaboration:')).map(({ section }) => section));
			if (ctx.promptResuming) tail.push({ tag: 'system-reminder', text: '已从本地记录恢复。' + mode });
			const resumeProgress = resumed?.progress(savedCurrent);
			if (resumeProgress) tail.push({ tag: 'system-reminder', text: resumeProgress });
				if (answering) tail.push({ tag: 'system-reminder',
					text: '先回答子 Agent 等待中的提问。可读取回答所需资料，联系提问的子助手并带上问题编号，然后继续原任务。' });
				const notice = original.subagentNotice;
				const noticeStatus = notice?.kind === 'result' && ctx.collaboration?.resultStatus?.(notice.id)?.status;
				const pendingReview = noticeStatus === 'pending' || notes.some(({ kind, review }) => kind === 'result' && review?.status === 'pending');
				if (pendingReview && !answering && tools.some(({ name }) => name === 'review_subagent_result')) {
					tail.push({ tag: 'system-reminder',
						text: '当前来稿待验收。本次只发工具调用。依据已交付的原句、路径和行号核对，证据足够时直接验收，无需重读笔记。若证据有矛盾或缺失，按范围核对；来稿预览不足时读取完整来稿。通过且立即使用时提交 decision: use，收到回执再交付。' });
				} else if (!ctx.subagents?.inspecting && (noticeStatus === 'passed'
					|| notes.some(({ kind, review, inline }) => kind === 'result' && review?.status === 'passed' && inline))) {
					tail.push({ tag: 'system-reminder',
						text: '来稿已经验收。按用户要求的范围交付。若用户只要结论，正文只给结论，省略计算过程、分工和验收说明；结论是单个数值时，正文只输出该数值，不加算式、标点或 Markdown。' });
				}
				if (ctx.promptProgressUpdate && !responseSchema && !review && !answering && (tools.length > 0 || mcpTools.length > 0)) {
					tail.push({ tag: 'system-reminder',
						text: '距离上次向用户说明进展已超过 2 分钟。若还有可执行的步骤，正文开头单独一行写 [SCRIBE_PROGRESS]，再用简短中文说明接下来准备做什么，同一轮直接调用工具，不要停在进度说明。若已完成、受阻或需用户决定，直接给出正式答复，不加进度标记。本提醒和中途进展说明不会保留在后续上下文中。' });
				}
				if (review && reviewMaterial) tail.push({ tag: 'selected-material', text: '本次选中的笔记改动记录\n' + reviewMaterial });
			const matches = memoryIndex ? await ctx.memory?.search(ctx.task.request.instruction) : undefined;
			const additions: PromptSection[] = [];
			if (outputRules.length) additions.push({ tag: 'system-reminder',
				text: '应用已按本次明确指定的输出位置核对适用规则，完整正文见同条消息的 <project-rules>。直接按这些规则处理指定路径，无需搜索目录或重读规则文件。'
					+ (newOutputs.length ? ` 已核对尚未创建的输出文件 ${JSON.stringify(newOutputs)}，可按规则直接提交写入。` : '') }, ...outputRules);
			if (matches?.length) additions.push({ tag: 'reference-material', text: matchedMemoryPrefix + JSON.stringify(matches) });
			const plan = !current[0]?.taskPrompt?.approvedPlan && approvedPlanContent(ctx.task.request);
			if (plan) additions.push({ tag: 'approved-plan', text: plan.markdown });
			const skilled = skills?.messages ?? current;
			const supplied = await ctx.memory?.project(skilled) ?? skilled;
				const outgoing = supplied.flatMap((rawMessage, index) => {
					const command = applicationGoalMessage(rawMessage);
					if (command !== undefined) return command ? [command] : [];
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
				await ctx.memory?.project(historyOriginal) ?? historyOriginal, (message) => ctx.replaySideSkill?.(message)?.then((recovered) => {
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
						const content = [message.content, other.length ? `先前的计划调查操作\n${JSON.stringify(other)}` : ''].filter(Boolean).join('\n');
						return content ? promptMessage({ tag: 'reference-material', text: content }) : undefined;
					}
					if (message.toolCallId && replacedPlanCalls.has(message.toolCallId)) {
						return replacedPlanCalls.get(message.toolCallId) ? undefined
							: promptMessage({ tag: 'reference-material', text: `先前的计划调查结果\n${message.content}` });
					}
				}
				if (index < (ctx.sideReferenceCount ?? 0)) {
					const safeSections = message.promptSections?.filter((section) => !section.scopePath || activePaths.has(section.scopePath));
					const calls = message.toolCalls?.map(({ name, id, input }) => ctx.memory?.enabled() || !name.startsWith('Memory')
						? { name, id, input } : { name, id });
					const data = JSON.stringify({ role: message.role, content: promptText(safeSections ? { ...message, promptSections: safeSections } : message),
						...(calls?.length && { calls }),
						...(message.toolCallId && { toolCallId: message.toolCallId, toolName: message.toolName, isError: message.isError }),
						...(message.imageRefs?.length && { imageRefs: message.imageRefs }), ...(message.generatedMedia?.length && { generatedMedia: message.generatedMedia }),
						...(message.generatedVideoJobId && { generatedVideoJobId: message.generatedVideoJobId }) });
					return { role: 'user', content: '打开侧聊前的主聊记录', promptSections: [{ tag: 'reference-material', text: data }] };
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
					return { ...message, content: '历史资料需要按当前授权重新查询。' };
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
			const request: ModelRequest = {
				...ctx.model,
				...((noTools || localTools) && { focusedTools: true as const }),
				system: workspaceSystem ?? (dialog ? dialogSystemPrompt : ctx.isolatedAgent || ctx.subagentId ? childSystemPrompt
					: noTools || localTools ? focusedChatSystemPrompt : chatSystemPrompt),
				messages: [],
				tools: [...tools, ...mcpTools],
				...(responseSchema && { responseSchema }),
				signal: ctx.signal,
				sessionId: review ? ctx.task.id : ctx.subagentId ?? ctx.task.request.conversationId,
				async beforeSend() {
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
						const liveTools = new Set(sceneTools(registry.all(), ctx).map(({ name }) => name));
						if (tools.some(({ name }) => !liveTools.has(name))) throw new SkillAccessChangedError('发送前工具权限已变化。');
					}
					await skills?.beforeSend?.();
					if (checkHistoricalLine) {
						const readNote = registry.find('Read');
						if (!readNote || !allowed(readNote)) throw new SkillAccessChangedError('笔记读取权限已变化。');
						await checkHistoricalLine();
					}
					for (const note of attachedNotes) await note.beforeSend();
					for (const check of ctx.attachmentReportChecks ?? []) await check();
					for (const [message, original] of sideSkills) {
						if (await ctx.replaySideSkill?.(message) !== original) throw new SkillAccessChangedError('发送前历史技能授权已变化。');
					}
					ctx.mcpRun?.beforeSend();
					if (writingRules && ctx.writingRulesCurrent && !await ctx.writingRulesCurrent()) {
						throw new SkillAccessChangedError('发送前写作规则已变化。');
					}
					if (memoryVersion !== ctx.memory?.version()) throw new SkillAccessChangedError('发送前记忆设置或内容已变化。');
					for (const { path, text } of changedDirectories) {
						if (!(await ctx.directoryRules?.forPath(path) ?? []).some((rule) => rule.path === path && rule.text === text)) {
							throw new SkillAccessChangedError('发送前目录规则或信任已变化。');
						}
					}
					for (const path of activePaths) if (!await canReplayActiveNote(ctx, path)) {
						throw new SkillAccessChangedError('发送前打开笔记的授权或位置已变化。');
					}
					await journal?.record(updates);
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
			const available = maxBytes - inputBytes(request) - historyBytes(prefix) - historyBytes([...checkpointMessages.values()])
				- (tailNote ? messageBytes(tailNote) : 0) - recoveryBytes
				- (taskList ? messageBytes(promptMessage(fullTaskList(taskList))) : 0);
			if (reviewMaterial && available < messageBytes(outgoing[0] ?? promptMessage())) throw new ContextBudgetError('选中的笔记改动超出模型容量，请减少检查内容或更换模型。');
			if (skills?.instructionsByMessage?.size && available < messageBytes(outgoing[0] ?? promptMessage())) throw new ContextBudgetError('选中的技能说明超出模型容量，请减少同时选用的技能或更换模型。');
			const instruction = outgoing[0];
			let attachmentRoom = Math.min(maxSelectedNoteBytes, Math.floor(available / 4), available - historyBytes([...outgoing, ...directed]));
			if (!intent && instruction?.role === 'user' && ctx.attachmentReports) {
				const budget = Math.min(18_000, Math.floor(available / 3), available - messageBytes(instruction));
				if (budget < 320) throw new ContextBudgetError('当前请求留给附件报告的空间不足，请缩小范围或选择上下文更大的模型。');
				const files = ctx.task.request.refs.filter(({ kind, lines }) => kind !== 'folder' && !lines).length;
				const previewBytes = Math.max(160, Math.floor(budget / Math.max(1, files)));
				const [videoReports, pdfReports, fileReports] = await attachmentResults([
					ctx.videoAnalysis?.read(previewBytes), ctx.pdfAnalysis?.(previewBytes), ctx.fileAnalysis?.(previewBytes),
				]);
				const reports = analysisReportSections([
					['视频模型的带时间戳解析', videoReports],
					['PDF 解析模型的资料报告', pdfReports],
					['文件解析模型的资料报告', fileReports],
					], budget, ctx.task.request.refs.map(({ path }) => path),
					tools.some(({ name }) => name === 'Read') ? ctx.attachmentReports : undefined, ctx.previousAttachmentVersions);
				if (reports.length) {
					const updated = { ...instruction, promptSections: [...instruction.promptSections ?? [], ...reports] };
					attachmentRoom -= messageBytes(updated) - messageBytes(instruction);
					outgoing[0] = updated;
				}
			}
			if (!generic && app && instruction?.role === 'user' && attachmentRoom > 0) {
				for await (const note of selectedNotes(ctx, app)) {
					const first = outgoing[0]!;
					// 批注段落紧接在这篇笔记的原文之后，作为独立的一段。
					let delivered = note;
					let updated = { ...first, promptSections: [...first.promptSections ?? [], note.section, ...note.annotations ? [note.annotations] : []] };
					let cost = messageBytes(updated) - messageBytes(first);
					if (cost > attachmentRoom && note.annotationCount) {
						const hint = tools.some(tool => tool.name === 'Read') ? '用 Read 指定此路径和 annotations_only=true，按 offset、limit 分页取回。' : '请缩小引用范围后核对。';
						const summary: PromptSection = { tag: 'selected-material', text: JSON.stringify(note.path) + ' 有 ' + note.annotationCount + ' 条批注超出本轮内联预算。' + hint };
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
						{ tag: 'reference-material', text: '压缩前已交付的原行与本轮文件版本核对结果\n' + historical.text },
						{ tag: 'system-reminder', text: '按回执的 original 引用旧行。sourceKind 为 read 表示当时确实读取了所标范围，attached 表示当时附带原文，search 表示当时查得原文。按 changed 判断换版。仅依据此回执说明早先的读取。' }] };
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
			request.messages = [...prefix, ...placed, ...(tailNote ? [tailNote] : [])];
			if (taskList && outgoing[0]?.role === 'user') {
				const previous = fitted.compacted || ctx.promptResuming ? undefined : taskDeliveries.get(ctx.task);
				const delivery = placeTaskList(previous, taskList, outgoing, request.messages, after,
					() => maxBytes - inputBytes(request), messageBytes);
				taskDeliveries.set(ctx.task, delivery);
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
				const hint = promptMessage({ tag: 'system-reminder', text: '刚才的结构查询已核验所列属性、小节及正文同名提及。quote 从 firstLine 起逐行对应；小节正文从 bodyFirstLine 开始。引用单行正文时只标实际那一行。证据已覆盖所问笔记与字段时直接交付。' });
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

import { fitResident } from '../memoryV2/resident';
import { pageMarker } from '../memoryV2/residentPages';
import { createHash } from 'node:crypto';
import { approvedPlanContent } from '../../interaction/chatPlan';
import { goalCommandCallPrefix } from '../../interaction/chatGoal';
import { chatAcknowledgement, wantsOnlyTable } from '../../runtime/explicitReply';
import { nextToolAdvice } from '../../runtime/toolEfficiency';
import { deliveryProgress } from '../../runtime/deliveryCheck';
import { Buffer } from 'node:buffer';
import { dirname } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { submitPlanToolName } from '../../tools/planTools';
import { requestedHistoricalLine } from '../../tools/noteSources';
import { noteEvidence } from '../../tools/noteEvidence';
import { obsidianSearchToolName } from '../../tools/workspaceTools';
import type { App } from 'obsidian';
import { SkillAccessChangedError } from '../../skills/mentions';
import { isSkillReadResult, readOnlySkillTools } from '../../tools/skillTools';
import { subagentActionWhileAnswering, subagentRequestTool } from '../../tools/subagentTools';
import { nextResponseSchema } from '../../tools/structuredOutputTool';
import { chatTaskReadTools } from '../../tools/chatTaskTools';
import { boundedTaskList, fullTaskList, placeTaskList } from './taskListContext';
import { boundedReadableReports, commitDeliveries, contextDeliveryKey, latestDelivery, recordDeliveryAttempt, savedTaskChain, savedTaskState,
	type SavedContextDelivery, type SavedDirectoryRulesDelivery, type SavedImageCredential, type SavedImagesDelivery, type SavedKnowledgeDelivery, type SavedMaterial, type SavedMaterialsDelivery, type SavedMcpDelivery, type SavedRecallDelivery, type SavedRecallLine, type SavedReceiptFoldDelivery, type SavedSkillsDelivery, type TaskDelivery } from './contextDelivery';
import { attachmentVersion, materialReplayPreserved, replayableMaterials, restoreReadableReports, type MaterialReplay } from './deliveredMaterials';
import { mcpAnchor, mcpEntryValid, mcpItems as currentMcp, mcpKey, mcpSaved, mcpSection, mcpUpdate, replayMcp, type McpItem, type OwnedMcpDelivery } from './deliveredMcp';
import { dialogAttachmentLabel, dialogAttachmentList } from './dialogAttachments';
import { buildWorkspaceSystemPrompt, workspaceWording } from './workspacePrompt';
import { activeMode, buildSystemPrompt, type SystemPromptKind } from './systemPrompt';
import { withToolIntent } from '../../tools/support/toolInput';
import { canReplayActiveNote, checkpointAnchor, contextDate, contextProgress, environmentSnapshot, isPromptCheckpoint, isPromptVisible, localCalendar, omitProgressUpdate } from './promptContext';
import { promptExpansion, promptMessage, promptText } from './promptXml';
import { estimateTokens, recallPayload, recallSectionText, residentPayload, residentSectionText } from '../memoryV2/budget';
import { recipientFromDestination } from '../memoryV2/capture';
import { appendMainRule, mainRuleFor, memoryQueryGuide } from '../memoryV2/prompt';
import { normalizeBaseUrl } from '../memoryV2/grants';
import { describeDispatch } from '../memoryV2/dispatchAudit';
import { collectMemoryV2Selection, serializeMemoryV2DeliveryParts, type SavedMemoryV2Attempt } from '../memoryV2/quickDelivery';
import { allMemoryV2ReceiptsAt, parseMemoryV2ReceiptMarker, serializeMemoryV2ReceiptParts, type SavedMemoryV2Receipt } from '../memoryV2/toolReceipts';
import { searchResult } from '../memoryV2/searchOps';
import type { MemoryV2SearchResult, MemoryV2WriteResult } from '../memoryV2/toolTypes';
import { automaticMemorySection, memoryReceiptPairs, memoryRetryHint, withoutAutomaticMemory } from './memoryHistory';
import { sanitizeMessageMemoryArgs } from '../memoryV2/sanitize';
import { validateSearchResultShape, validateWriteResultShape } from '../memoryV2/toolContract';
import type { MemoryV2QuickCache, MemoryV2QuickCard, MemoryV2QuickResult, MemoryV2QuickSelection, MemoryV2QuickValidateResult } from '../memoryV2/quickTypes';
import type { MemoryV2Context } from '../memoryV2/types';
import { isKnowledgeLookupContent, knowledgeLookupToolName } from '../knowledge/chatRun';
import type { PromptCheckpoint } from './promptContext';
import { skillCatalogBatches, type SkillPage } from './skillRun';
import { resolveToolPath, toolAbsolutePath } from '../../tools/support/pathUtils';
import { explicitWritingTargets } from '../../runtime/noteTargets';
import type { PromptSection } from './promptXml';
import { foldCompletedReceipts, projectReceipts, receiptGroupKey } from './receiptProjection';
import { manualSummaryContext } from './conversationHistory';
import { agentLines, agentsUpdateLines, filterAgentsSection } from './deliveredAgents';
import { planSkillCatalogReplay, skillCatalogInfo, skillCatalogNewEntries, type SkillCatalogEntry } from './deliveredSkills';
import { directoryRuleFingerprint, directoryRulesPreserved, outputRulesNote, replayDirectoryRules } from './deliveredRules';
import { constraintReminder } from './chatConstraints';
import { shrinkToolResults, toolDirectoryPreview, toolResultPreview } from './toolResultBudget';
import { videoAttachments } from './videoAttachments';
import { createImageAttachments, userImageReferences, type ImageMessageBinding, type ImageReplaySelections } from './imageAttachments';
import { WRITING_RULE_FILENAME } from './writingRules';
import { ensureConversationViewDirectory } from '../storage/interactiveViews';
import { conversationIdPattern, SKILL_LIBRARY } from '../storage/paths';
import { deferredInvokeName, deferredSearchName, replayDeferredSearch } from '../../tools/deferredTools';
import { mcpDeclaration } from '../../tools/external/mcpTools';
import { aggregateFiles, controlToolNames } from '../../tools/toolCatalog';
import { calculationContract, calculationPurpose, evidenceGuidance, independentCheck } from '../../runtime/calculationReply';
import { calculationGuide } from '../../tools/support/calculationCapabilities';
import { browserRequest, browserTaskTools, defaultToolLimit, excludesProgram, focusedToolNames, routingText, taskToolNames } from '../../tools/toolDiscovery';
import { conversationSearch } from '../../tools/conversationTools';
import { browserAvailable } from '../../tools/external/browserHeadless';
import { sceneTools } from '../../tools/toolVisibility';
import { skillToolNames } from '../../tools/skillTools';
import { webFetchToolName, webSearchToolName } from '../../tools/external/webTools';
import { maxSelectedNoteBytes, selectedDataShapes, selectedFolder, selectedNotes, type SelectedNote } from './selectedNotes';
import { analysisReportSections, attachmentReportRows, attachmentResults, type AnalysisReport } from './analysisReports';
import type { CompactionSource, ContextBuilder, ContextCompaction, McpRestoreReason, McpToolMetadata, Message, ModelRequest, NoteRef, QueuedModelDestination, RunContext, RunSummary, TaskRequest, ToolCall, ToolDefinition, ToolRegistry, ToolSpec } from '../../types';
import {
	anchorBoundary, messageAnchorKeys, pendingMcpBinding, persistToolWindow, planToolWindow, replayToolSpecs, restoredToolWindow, reboundMcpBinding, toolDeclarationHardLimit, toolWindowRoute,
	visibleToolEvents, type ToolWindowCandidate, type ToolWindowDiscovery, type ToolWindowEvent, type ToolWindowState, type ToolTransport,
} from '../../tools/toolWindow';

/** 记忆最终传输核对与受控查询参数白名单由通信层按协议维护。 */
import { memoryV2ProtocolFixedQuery, memoryV2ProtocolSupported } from '../../communication/memoryWire';

/**
 * 记忆发送前复核实际接收地址：必须与获授权快照的供应商、模型、协议、规范化地址及连接指纹一致，
 * 只允许协议固定查询参数；传入的实际地址摘要只核对自身一致性，不能以实际地址自身摘要证明已授权。
 */
function memoryV2AddressAllowed(
	address: string | undefined,
	destination: QueuedModelDestination | undefined,
	expectedRecipient: { providerId: string; model: string; protocol: string; baseUrl: string; fingerprint: string } | undefined,
	proofs?: { destinationFingerprint?: string; routeFingerprint?: string; search?: string },
): boolean {
	if (!destination || !address || !expectedRecipient) return false;
	if (destination.providerId !== expectedRecipient.providerId || destination.model !== expectedRecipient.model) return false;
	if (String(destination.api ?? '').toLowerCase() !== String(expectedRecipient.protocol ?? '').toLowerCase()) return false;
	if (normalizeBaseUrl(destination.baseUrl) !== normalizeBaseUrl(expectedRecipient.baseUrl)) return false;
	if (!destination.fingerprint || destination.fingerprint !== expectedRecipient.fingerprint) return false;
	const actual = URL.parse(address);
	const base = URL.parse(normalizeBaseUrl(destination.baseUrl));
	if (!actual || !base || actual.origin !== base.origin) return false;
	const path = base.pathname.replace(/\/+$/u, '');
	if (path && actual.pathname !== path && !actual.pathname.startsWith(path + '/')) return false;
	const search = proofs?.search ?? '';
	for (const [key, value] of new URLSearchParams(search)) {
		if (!memoryV2ProtocolFixedQuery(destination.api, key, value)) return false;
	}
	// 调用方传入的地址摘要必须与真实地址一致；授权依据是与已授权快照的连接指纹对比，而非实际地址自身摘要。
	if (proofs?.destinationFingerprint !== undefined) {
		const actualFull = createHash('sha256').update(address + search).digest('hex');
		if (proofs.destinationFingerprint !== actualFull) return false;
	}
	if (proofs?.routeFingerprint !== undefined) {
		const actualRoute = createHash('sha256').update(address).digest('hex');
		if (proofs.routeFingerprint !== actualRoute) return false;
	}
	return true;
}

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
		...(request.memoryV2Disabled && { memoryV2Disabled: true as const }),
		...(request.memoryV2Grant && { memoryV2Grant: request.memoryV2Grant }),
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

const workspaceRuleKey = (path: string) => 'workspace-rule:' + createHash('sha256').update(path).digest('hex').slice(0, 32);

/** 解析旧版/新版通用工作区规则文本里的逐条来源块（只认本项目写入的格式）。 */
function parseDirectoryRuleEntries(text: string): { folder: string; path: string; text: string }[] {
	const result: { folder: string; path: string; text: string }[] = [];
	for (const block of text.split(/\n\n(?=Applicable directory )/u)) {
		const lines = block.split('\n');
		if (!lines[0]?.startsWith('Applicable directory ') || !lines[1]?.startsWith('Rule file ')) continue;
		const folder = lines[0].slice('Applicable directory '.length);
		const path = lines[1].slice('Rule file '.length);
		const content = lines.slice(2).join('\n');
		if (folder && path && content) result.push({ folder, path, text: block });
	}
	return result;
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
	reason: ContextCompaction['reason'], canonical: Message[], originals: ReadonlyMap<Message, Message>, keepFolded = false,
	sealedGroups?: ReadonlySet<string>, reserveSearchItem=false,
): Promise<{ messages: Message[]; compacted: boolean; compactionId?: string; windowKey?: string; windowSwitched: boolean; receiptsFolded?: true; foldedGroups?: string[] }> {
	const eager = omitEmptyReplies(ctx.history ?? []);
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
	// 通用回执压缩最多使用剩余空间的一半。在裁剪前为最新查询预留首条证据。
	if (reserveSearchItem) {
		let needed=0;
		for (const message of originalCurrent.slice(latest)) {
			if(message.role!=='tool'||message.toolName!=='SearchMemory'||!message.memoryV2Receipt) continue;
			const preview=toolResultPreview(message,instruction,true);
			if(preview.length) needed+=messageBytes({...message,content:preview.render(1)});
		}
		if (needed && budget<2*needed) throw new ContextBudgetError('需要为查询证据缩减常驻内容。',{
			minimumBytes:maxBytes-budget+2*needed,budgetBytes:maxBytes,
		});
	}
	let measured = budgetMessages(eager, originalCurrent, budget, latest, instruction);
	let originalHistory = eager;
	let receiptsFolded: true | undefined;
	let foldedGroups: string[] | undefined;
	// 统计折叠只为节省 token：请求放得下就原样发送；此前真实发送过折叠摘要的组跨任务/重启保持折叠，确实放不下时才折更多。
	// 真实压缩换窗后组标识会变化，天然允许按新窗口重新计算。
	const forced = sealedGroups?.size ? new Set([...(sealedGroups ?? [])].filter((key) => ctx.receiptGroups?.some((group) => receiptGroupKey(group) === key))) : new Set<string>();
	const budgetTight = measured.originalBytes > budget;
	if (ctx.receiptGroups?.length && (keepFolded || budgetTight || forced.size)) {
		const folded = foldCompletedReceipts(eager, ctx.receiptGroups, keepFolded || budgetTight ? undefined : forced);
		if (folded) {
			receiptsFolded = true;
			foldedGroups = [...folded.folded].sort();
			originalHistory = folded.history;
			const sources = new Map<Message, { source: CompactionSource; original?: Message; originals?: Message[] }>(ctx.historySources);
			for (const [message, entry] of folded.sources) sources.set(message, entry);
			ctx = { ...ctx, historySources: sources };
			measured = budgetMessages(originalHistory, originalCurrent, budget, latest, instruction);
		}
	}
	// 摘要按原始记录取材：被折叠的摘要回溯到它覆盖的调用与回执。
	const summarize = ctx.summarizeHistory;
	ctx = { ...ctx, summarizeHistory: summarize ? summarizeOriginals(ctx, originals) : undefined };
	const { history, current, originalBytes } = measured;
	const soft = ctx.softContextBytes;
	const mayPrepare = soft !== undefined && ctx.preparedHistory && originalHistory.length > 1
		&& maxBytes - budget + originalBytes > soft;
	// 全部可见消息都能原样发出时，无需反向重算每个分组。已有摘要、预整理及不完整的组仍走完整流程。
	const fits = originalBytes <= budget && reason !== 'overflow' && !summary && !mayPrepare
		&& (!originalHistory.length || startsGroup(originalHistory[0]!, true))
		&& (latest === first.length || startsGroup(originalCurrent[first.length]!, false));
	const ready = fits ? ctx.preparedHistory?.() : undefined;
	if (fits && !ready) {
		return { messages: [...originalHistory, ...originalCurrent], compacted: false, windowSwitched: false, ...(receiptsFolded && { receiptsFolded }), ...(foldedGroups && { foldedGroups }) };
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
	if (!compacted) return { messages, compacted, windowSwitched: false, ...(receiptsFolded && { receiptsFolded }), ...(foldedGroups && { foldedGroups }) };
	const windowSwitched = Boolean(historyCut || currentCut > first.length || applyPrepared || historyNote);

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
	const windowKey = windowSwitched ? JSON.stringify([
		historyCut ? compaction.retained?.history[0]?.source ?? compaction.removed?.history.at(-1)?.source : null,
		currentCut > first.length ? [ctx.task.id, throughMessage ?? currentCut] : null,
		reason,
	]) : undefined;
	return { messages, compacted, compactionId: id, windowKey, windowSwitched, ...(receiptsFolded && { receiptsFolded }), ...(foldedGroups && { foldedGroups }) };
}

/** 续做沿用被续做那一轮自己的完整增量链；普通续聊只接历史里最近一次交付的清单状态，增量从本轮接着算。 */
function savedTasks(ctx: RunContext): TaskDelivery | undefined {
	const own = savedTaskChain(ctx.delivered?.saved.get(ctx.task.id));
	if (own) return own;
	if (ctx.promptResuming) return undefined;
	const latest = savedTaskState(ctx.delivered?.saved.values() ?? []);
	return latest && { updates: [], latest };
}

interface MemoryV2TaskState {
	cache: MemoryV2QuickCache;
	selection?: MemoryV2QuickSelection;
	steeringTexts?: string[];
	targetVersion?: string;
	/** 同任务已交付过的并行深度卡片文本：下一次普通往返不再重复注入。 */
	deliveredParallelTexts?: string[];
}

function memoryV2SteeringTexts(current: readonly Message[]): string[] {
	return current.filter(message => message.role === 'user' && message.id?.startsWith('steer:')
		&& !message.subagentActivity && !message.conversationSource
		&& !message.taskPrompt?.notice && !message.taskPrompt?.assignment
		&& !message.promptSections?.length)
		.map(message => message.content.trim()).filter(Boolean);
}

function memoryV2ResidentNote(cards: readonly MemoryV2QuickCard[]): Message | undefined {
	return cards.length ? { ...promptMessage({ tag: 'resident_memory', text: residentSectionText(cards) }), residentMemory: true as const } : undefined;
}

function memoryV2RecallNote(cards: readonly MemoryV2QuickCard[]): Message | undefined {
	return cards.length ? { ...promptMessage({ tag: 'recalled_memory', text: recallSectionText(cards) }), transient: true as const } : undefined;
}

function memoryV2SelectionWithCards(
	selection: MemoryV2QuickSelection, residentCards: readonly MemoryV2QuickCard[], recallCards: readonly MemoryV2QuickCard[],
): MemoryV2QuickSelection {
	const itemsOf = (cards: readonly MemoryV2QuickCard[]) => cards.map((card, index) => ({
		recordId: card.recordId, alias: card.id, version: card.version, scope: card.scope,
		sourceFingerprints: [...card.sourceFingerprints], order: index,
	}));
	const residentItems = itemsOf(residentCards);
	const recallItems = itemsOf(recallCards);
	return {
		...selection,
		resident: {
			...selection.resident, items: residentItems,
			tokens: residentCards.length ? estimateTokens(residentPayload(residentCards)) : 0,
		},
		recall: {
			...selection.recall, items: recallItems,
			tokens: recallCards.length ? estimateTokens(recallPayload(recallCards)) : 0,
		},
		residentCount: residentItems.length, recallCount: recallItems.length,
	};
}

export function createContextBuilder(registry: ToolRegistry, app?: App, isBrowserEnabled?: () => boolean): ContextBuilder {
	const imagesFor = createImageAttachments(app);
	const taskDeliveries = new WeakMap<RunContext['task'], ReturnType<typeof placeTaskList>>();
	/** 主聊天本轮真正发出的附带材料：后续步骤只沿用这一份原版本，不重新读取当前内容。 */
	const taskMaterials = new WeakMap<RunContext['task'], SavedMaterialsDelivery>();
	const localWindows = new WeakMap<RunContext, Map<string, ToolWindowState>>();
	/** 本轮已实际发出过折叠回执的请求：之后的请求保持折叠。 */
	const foldedRuns = new WeakSet<RunContext['task']>();
	/** 主聊天本轮真正发出的技能正文记录：后续步骤与续做只沿用这一份版本，文件后来改了也不拿新版顶替。 */
	const taskSkills = new WeakMap<RunContext['task'], SavedSkillsDelivery>();
	/** 主聊天本轮真正发出的 MCP 参考块（每条是独立的增量）：之后的步骤据此只追加新内容。 */
	const taskMcp = new WeakMap<RunContext['task'], SavedMcpDelivery[]>();
	/** 主聊天本轮真正发出的显式输出路径目录规则：后续步骤沿用同一版本，文件后来存在或规则变化不拿新版顶替。 */
	const taskDirectoryRules = new WeakMap<RunContext['task'], SavedDirectoryRulesDelivery>();
	/** 主聊天本轮真正发出的本地自动检索与 SearchLocal 回执引用：后续步骤与续做沿用，不为旧问题重新检索。 */
	const taskRecall = new WeakMap<RunContext['task'], SavedRecallDelivery>();
	/** 本轮实际展开并交付的知识库回执范围：后续步骤与续做只在同一接收方/工作区内按原范围复核。 */
	const taskKnowledge = new WeakMap<RunContext['task'], SavedKnowledgeDelivery>();
	/** 本轮请求期间已确认的回执折叠组集合：同步内存状态，避免同一任务后续步骤重复写入。 */
	const taskFoldGroups = new WeakMap<RunContext['task'], string[]>();
	/** 主聊天本轮实际交付的本地图片引用与指纹：跨轮只按指纹复核本地图片，不保存字节、不重抓远程。 */
	const taskImages = new WeakMap<RunContext['task'], SavedImagesDelivery>();
	/** V2 双块快照与查询向量缓存：同任务工具往返、重试与局部刷新共用。 */
	const taskMemoryV2 = new WeakMap<RunContext['task'], MemoryV2TaskState>();
	return {
		build: async (ctx, savedCurrent, maxBytes, reason = 'budget') => {
			if (!ctx.permissions.canSendOutbound()) throw new Error('本次任务未授权使用模型服务。');
			const resumed = ctx.resumeEvidence;
			const versions = await resumed?.versions();
			const rawCurrent = resumed && versions ? savedCurrent.map((message) => resumed.project(message, versions)) : savedCurrent;
			// 助手调用记忆工具时带入的查询与原话不随历史/当前消息再次外发。
			const current = rawCurrent.flatMap(message => {
				const visible = withoutAutomaticMemory(message);
				return visible ? [sanitizeMessageMemoryArgs(visible)] : [];
			});
			if (versions && ctx.runCompaction && [...versions.values()].includes(false)) ctx.runCompaction.summary = undefined;
			const notes = ctx.inbox?.() ?? [];
			const answering = notes.some(({ kind }) => kind === 'question');
			const read = registry.find('read_skill');
			const autoAllowed = Boolean(read && ctx.permissions.canCallTool(read));
			// 模型接收方与工作区的指纹：技能正文只回放给当初交付的同一个接收方。
			const recipientRoute = toolWindowRoute({ providerId: ctx.model.providerId, model: ctx.model.model }, ctx.modelDestination, ctx.cwd, undefined);
			// 本任务此前真正发出过的那份记录（后续步骤与续做）：换了接收方时其中已交付的旧位置安全失效，新指令照常交付。
			const earlierSkills = taskSkills.get(ctx.task) ?? latestDelivery(ctx.delivered?.saved.get(ctx.task.id), 'skills');
			const skills = await ctx.skillRun?.project(current, autoAllowed, earlierSkills, recipientRoute);
			const responseSchema = nextResponseSchema(current);
			const { intent, reviewMaterial } = ctx.task.request;
			const review = intent === 'review';
			const generic = ctx.task.request.workspace?.mode === 'directory';
			const dialog = ctx.task.request.conversationKind === 'dialog';
			// 侧聊与子代理只有在运行入口取得各自授权后才带有记忆服务；双块与主模型规则绝不进入隔离/委派、审查、选区、自动化、目标续轮或转发通知。
			// 无法按真实协议结构复核最终载荷的聊天协议安全省略记忆，普通聊天照常继续。
			const memoryV2Protocol = ctx.modelDestination?.api ?? ctx.memoryV2?.context.recipient?.protocol;
			const memoryV2 = ctx.memoryV2 && !ctx.delegatedRun
				&& intent !== 'review' && !ctx.task.request.goalRound && !ctx.task.request.conversationSource
				&& !ctx.task.request.subagentNotice && !ctx.task.request.selection && !ctx.task.request.automation
				&& memoryV2ProtocolSupported(memoryV2Protocol)
				? ctx.memoryV2 : undefined;
			const memoryV2Steering = memoryV2SteeringTexts(current);
			const memoryV2LiveContext = (): MemoryV2Context | undefined => {
				const base = memoryV2?.context;
				if (!base) return undefined;
				if (!ctx.modelDestination) return base;
				const live = recipientFromDestination({ providerId: ctx.model.providerId, model: ctx.model.model }, ctx.modelDestination);
				return live ? { ...base, recipient: live } : base;
			};
		// 固定工具声明与执行许可：入口、授权、开关和请求拒绝标记实时取交集；不依赖命中、深度或网络结果。
			let memoryV2Access: RunContext['memoryV2Access'];
			let queryGuide: string | undefined;
			if (memoryV2) {
				const liveContext = memoryV2LiveContext() ?? memoryV2.context;
				const deepReceiver = memoryV2.service.deepReceiver();
				const evaluation = await memoryV2.service.evaluateTaskGrant(liveContext, {
					grant: ctx.task.request.memoryV2Grant,
					current: { recipient: liveContext.recipient, ...(deepReceiver ? { deepRecipient: deepReceiver } : {}) },
				}).catch(() => undefined);
				const settingsView = await memoryV2.service.getSettings(liveContext).catch(() => undefined);
			const requestDisabled = ctx.task.request.memoryV2Disabled === true;
				const initialText = ctx.task.request.instruction.trim();
				const userTexts = [...new Set([...(initialText ? [initialText] : []), ...memoryV2Steering.map(text => text.trim()).filter(Boolean)])];
				const entry = liveContext.entry ?? (liveContext.conversationKind === 'dialog' ? 'dialog' : 'agent');
				const master = settingsView?.effective.masterEnabled === true;
				memoryV2Access = {
				query: !requestDisabled && master && evaluation?.tools.query === true,
				write: !requestDisabled && master && evaluation?.tools.write === true,
				deep: !requestDisabled && master && evaluation?.deep === true && Boolean(deepReceiver)
						&& settingsView?.effective.deepEnabled === true && settingsView?.effective.deepAuthorized === true,
					entry, userTexts, steeringTexts: memoryV2Steering,
					resultBudgetTokens: Math.max(200, Math.min(8_000, Math.floor(maxBytes / 8))),
				};
				if (memoryV2Access.query) {
					queryGuide = memoryQueryGuide(evaluation?.historyAvailable === true, memoryV2Access.deep, evaluation?.deepOriginal === true);
				}
			}
			ctx.memoryV2Access = memoryV2Access;
			ctx.memoryAuthorized = false;
			const writingRules = ctx.writingRules && (!ctx.writingRulesCurrent || await ctx.writingRulesCurrent())
				? ctx.writingRules : undefined;
			const describe = (tool: Parameters<RunContext['permissions']['canCallTool']>[0]) =>
				(ctx.canDescribeTool ? ctx.canDescribeTool(tool) : ctx.permissions.canCallTool(tool));
			const allowed = (tool: Parameters<typeof describe>[0]) => ctx.permissions.canCallTool(tool);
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
			const baseSurface = `${dialog ? 'dialog:' : ''}${noTools ? 'none' : ctx.goalCommand ? 'command' : responseSchema ? 'schema'
				: ctx.subagents?.inspecting ? 'inspect' : answering ? 'answering' : 'default'}`;
			const memoryV2FixedAccess = ctx.memoryV2Access
				? [...(ctx.memoryV2Access.query ? ['SearchMemory'] : []), ...(ctx.memoryV2Access.write ? ['WriteMemory'] : [])]
				: [];
			// 权限或契约变化使工具窗口重建；固定工具不因命中、窗口已满或重启被降级为待发现。
			const memoryV2Surface = memoryV2FixedAccess.length
				? ':mv2-' + createHash('sha256').update(JSON.stringify([...memoryV2FixedAccess].sort().map(name => {
					const tool = registry.find(name);
					return tool ? [name, tool.description, tool.inputSchema] : [name, null];
				}))).digest('hex').slice(0, 12)
				: '';
			const mainSurface = baseSurface === 'default';
			const surface = baseSurface + memoryV2Surface;
			// 会话记录里的窗口只在主场景沿用；候选集要按旧窗口里的名称生成，还原定义要等候选集生成之后。
			const restored = mainSurface ? ctx.toolWindow?.restored : undefined;
			const readWindowState = (): ToolWindowState | undefined => {
				if (ctx.toolWindow) return mainSurface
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
			// 同一批调用里进入计划模式后立即提交计划时，SubmitPlan 需随 EnterPlanMode 一并声明。
			if (/(?:规划|计划|\bplan\b)/iu.test(text) && scene.some(tool => tool.name === 'EnterPlanMode') && !scene.some(tool => tool.name === 'SubmitPlan')) {
				const submitPlan = registry.find('SubmitPlan');
				if (submitPlan && describe(submitPlan) && ctx.permissions.canCallTool(submitPlan)) scene.push(submitPlan);
			}
			// 固定声明：允许入口的两项记忆工具从首轮就进入推荐、首配与保留集合，不受聚焦清单或延迟搜索影响。
			const memoryV2FixedCandidates = new Set<string>(ctx.memoryV2Access
				? [...(ctx.memoryV2Access.query ? ['SearchMemory'] : []), ...(ctx.memoryV2Access.write ? ['WriteMemory'] : [])]
				: []);
			const fixedVisibleNames = scene
				.filter(tool => memoryV2FixedCandidates.has(tool.name)
					&& (!answering || canUseToolWhileAnswering(tool.name))
					&& (!ctx.subagents?.inspecting || answering || tool.name === 'read_subagent_result'))
				.map(tool => tool.name);
			const protectedToolNames = [...new Set([...controlToolNames, ...fixedVisibleNames])];
			const visibleTools = scene
				.filter(({ name }) => (!answering || canUseToolWhileAnswering(name)) && (!localTools || reuseWindow || localTools.includes(name) || fixedVisibleNames.includes(name))
					&& (!ctx.subagents?.inspecting || answering || name === 'read_subagent_result'));
			const projectMcpSurface = !ctx.goalCommand && !noTools && !ctx.subagents?.inspecting && !responseSchema && !answering;
			const projectMcp = projectMcpSurface && (!localTools || reuseWindow);
			const native = visibleTools.filter(tool => !tool.mcp);
			const names = native.map(({ name }) => name);
			const listTool = native.find(({ name }) => name === 'TaskList');
			const taskList = ctx.chatTasks && listTool && ctx.permissions.canCallTool(listTool) ? await boundedTaskList(ctx.chatTasks) : undefined;
			const conversations = conversationSearch(text.toLowerCase());
			for (const name of discoveredDirectNames) suggested.add(name);
			const selected = new Set<string>(localTools ? names.filter((name) => localTools.includes(name))
				: answering ? names
				: taskToolNames(names, {
					text, analyzeData: aggregate, browser: Boolean(browser), discovered: suggested,
					used,
					searchedWeb: current.some(m => m.role === 'tool' && m.toolName === webSearchToolName && !m.isError && !m.skipped),
					conversations: conversations && conversations.size ? conversations : undefined,
					hasSkills: Boolean(skills?.guidance || original.skillMentions?.length), hasChildren: Boolean(ctx.subagents?.hasChildren?.()),
					hasTasks: Boolean(taskList?.tasks.length || taskList?.remaining), sideChat: Boolean(ctx.sideChat), generic, hasMcp: ctx.mcpRun?.hasServers() ?? false,
				}));
			for (const name of fixedVisibleNames) selected.add(name);
			for (const commandName of ['Bash', 'PowerShell']) {
				if (!selected.has(commandName)) continue;
				for (const companion of ['ShellJobOutput', 'ShellJobStop']) {
					if (visibleTools.some(tool => tool.name === companion)) selected.add(companion);
				}
			}
			const skillIntentText = Boolean(original.skillMentions?.length) || /技能|skill/iu.test(text);
			for (const name of names) {
				if (skillToolNames.has(name) && skillIntentText && !ctx.sideChat && !ctx.subagentId) selected.add(name);
			}
			if (ctx.conversationTools?.allows('SendConversationMessage') && /(?:发送|投递|转发|回复给|send|forward)/iu.test(text)
				&& visibleTools.some(tool => tool.name === 'SendConversationMessage')) {
				selected.add('SendConversationMessage');
			}
			// 目标验收轮需要本机命令回执时声明当前可见的命令工具。
			if (ctx.task.request.goalRound && !ctx.sideChat && !ctx.subagentId) {
				for (const name of names) {
					if (registry.lookup?.(name)?.category === 'shell') selected.add(name);
				}
			}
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
			for (const name of fixedVisibleNames) if (nativeByName.has(name) || mcpByName.has(name)) requiredNames.add(name);
			// 原生延迟搜索：已有窗口只追加明确要求、流程必需或真实搜索到的工具；效率建议与任务推断只在本轮尾部提示去搜索，
			// 不擅自改动常驻声明，也不伪造搜索回执。非原生通道保持只追加到压缩换窗。
			const deferredToolHints = new Set<string>();
			const searchAvailable = nativeByName.has(deferredSearchName) && canOffer(deferredSearchName);
			if (toolMode === 'native-deferred' && reuseWindow && searchAvailable) {
				const explicitTokens = new Set(text.toLowerCase().match(/[a-z_]\w*/gu) ?? []);
				const activeNames = new Set(previousActiveSpecs.map(({ name }) => name));
				const hardRequired = (name: string) => controlToolNames.has(name)
					|| name === deferredSearchName
					|| (name === deferredInvokeName && ((ctx.mcpRun?.hasServers() ?? false) || currentUsesChannel))
					|| discoveredDirectNames.has(name) || freshDiscoveredNames.includes(name)
					|| fixedVisibleNames.includes(name) || explicitTokens.has(name.toLowerCase());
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
			const initialNames = [...new Set([...fixedVisibleNames, ...selected, ...mcpTools.map(({ name }) => name)])];
			const keepNames = [...new Set([...fixedVisibleNames, ...requiredNames, ...used,
				...(sameLayout ? previousActiveSpecs.map(({ name }) => name) : [])])];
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
				protectedNames: protectedToolNames, hardLimit: toolDeclarationHardLimit,
				turnAnchor, discoveries: discoveryBatches, candidates, validAnchors,
			});
			let tools: ToolSpec[] = toolPlan.active;
			let finalPlan = toolPlan;
			let toolsUnavailable = toolPlan.unavailable === true;
			const blockedToolNames = new Set<string>(toolPlan.trimmed ?? []);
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
			// 本轮请求实际依据的消息数：不含临时提醒和尚未落盘的插话；工具声明窗口与已交付上下文的保存点沿用它，改写时丢弃其后的记录。
			const after = Math.min(current.length, ctx.promptMessageCount ?? current.length);
			// 这次请求交付的上下文：主聊天带记录宿主时，会话记录和本轮内存里的交付状态（待办增量链、记忆锚点）
			// 都等请求真正发出才推进，试组装或发送前失败不会改变之后真正发出那次的内容与锚点。
			// 没有宿主的独立组装（侧聊、子助手、直接调用）沿用组装即记的原有语义。
			const pending: SavedContextDelivery[] = [];
			const dispatchEffects: (() => void)[] = [];
			let commitImageDelivery: (() => void) | undefined;
			// 本次请求实际选入的历史图片：只在真正派发前按当下权限与来源重新复核，重试/重建各用各的登记表。
			const imageReplaySelections: ImageReplaySelections = { entries: [] };
			let revalidateImages: (() => Promise<boolean>) | undefined;
			const hosted = Boolean(ctx.delivered);
			// 这次请求实际交付的技能正文（用户点选的与通过核对的 read_skill 回执）：只记位置、接收方、范围与版本指纹，不保存正文；请求真正发出后才写入会话记录。
			const skillTexts = hosted && skills?.delivered;
			const skillDelivery = skillTexts && (skillTexts.selected.length || skillTexts.receipts.some(({ index }) => index < after)
				|| skillTexts.listings.some(({ index }) => index < after))
				? { kind: 'skills' as const, after, scope: skillTexts.scope, paths: skillTexts.paths,
						selected: skillTexts.selected, receipts: skillTexts.receipts.filter(({ index }) => index < after),
						listings: skillTexts.listings.filter(({ index }) => index < after) } : undefined;
			if (skillDelivery) {
				pending.push(skillDelivery);
				dispatchEffects.push(() => taskSkills.set(ctx.task, skillDelivery));
			}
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
			// 消息里的 MCP 参考块（服务说明与可发现工具目录，不是 API 工具声明）：本次请求不带 MCP 时为 undefined。
			const mcpReference = ctx.mcpRun?.reference?.();
			const mcpFull = mcpReference ? mcpSection(currentMcp(mcpReference)) : undefined;
			// 主聊天把首次实际交付的参考块作为快照存入会话记录：之后仍授权且未变的条目在原位置回放，变化只在后面追加增量，
			// 工具从待发现变为已加载、重连或目录顺序波动都不改写已发送的前缀。
			// 每条记录带上它所属的原任务：检查点只按「原任务 + 位置」认自己的那条，不按文字指纹——同样的文字可能来自换了连接地址的服务。
			const mcpDelivered: OwnedMcpDelivery[] = [];
			for (const [taskId, records] of ctx.delivered?.saved ?? []) for (const delivery of records) {
				if (delivery.kind === 'mcp') mcpDelivered.push({ task: taskId, delivery });
			}
			for (const delivery of taskMcp.get(ctx.task) ?? []) mcpDelivered.push({ task: ctx.task.id, delivery });
			const mcpRecheck = (reference: NonNullable<typeof mcpReference>) => replayMcp(mcpDelivered, reference, (entry) => ctx.mcpRun!.authorized(entry));
			const mcpState = hosted && !detached && mcpReference ? mcpRecheck(mcpReference) : undefined;
			// 这条检查点对应的记录逐项复核后仍有效的内容：没有记录（旧会话）为 undefined，整条失效为 null。
			// 只认「原任务 + 位置」相同的那一条；旧会话升级时补写的记录不在旧检查点的位置上，
			// 所以内容一字不差的记录只有一条时也认它——同文的记录不止一条（比如同一服务换过连接地址）就不按文字认。
			const mcpReplayOf = (item: PromptCheckpoint): PromptSection | null | undefined => {
				if (!mcpState) return undefined;
				const own = mcpState.sections.get(mcpAnchor(journal?.ownerOf?.(item) ?? ctx.task.id, item.after));
				if (own !== undefined) return own;
				const same = mcpDelivered.filter(({ delivery }) => delivery.key === mcpKey(item.section));
				return same.length === 1 ? mcpState.sections.get(mcpAnchor(same[0]!.task, same[0]!.delivery.after)) : undefined;
			};
			const sourceOf = (kind: 'file' | 'skill' | 'mcp', path: string, text: string) =>
				({ kind, path, fingerprint: createHash('sha256').update(text).digest('hex') });
			const skillCatalogSection = (entries: readonly SkillCatalogEntry[], metadata: boolean): PromptSection => {
				const text = entries.map((entry) => entry.line).join('\n');
				return { tag: 'available-skills', text, source: sourceOf('skill', SKILL_LIBRARY, text),
					...(metadata && { catalog: entries.map(({ id, version, projectScoped }) =>
						({ id, version, ...(projectScoped && { projectScoped: true as const }) })) }) };
			};
			const deliveredSkillIds = new Set<string>();
			const skippedSkillIds = new Set<string>();
			const skillCatalogCheckpoints = (entries: readonly SkillCatalogEntry[], afterPosition: number, metadata: boolean) => {
				const { batches } = skillCatalogBatches(entries);
				const placed = new Set(batches.flat().map((entry) => entry.id));
				for (const id of placed) deliveredSkillIds.add(id);
				for (const entry of entries) if (!placed.has(entry.id)) skippedSkillIds.add(entry.id);
				return batches.map((batch): PromptCheckpoint => ({
					key: 'skills', after: afterPosition, section: skillCatalogSection(batch, metadata),
				}));
			};
			// 用户点选的技能正文独立交付。只有尚未交付过目录且本轮确实没有对应入口时才临时省略；
			// 已交付过的目录保持在原前缀位置，工具新增或任务聚焦不能改写已发送的消息前缀。
			const deliveredDirectory = (key: string) => recorded.some((item) => item.key === key && Boolean(item.section.text));
			const limitedCatalog = Boolean(noTools || localTools);
			const skillList = limitedCatalog && !selected.has('read_skill') && !deliveredDirectory('skills') ? undefined : skills?.guidance;
			const skillCatalog = skillCatalogInfo(skills);
			const skillReplay = planSkillCatalogReplay(recorded, skillCatalog);
			const newSkillEntries = skillCatalogNewEntries(skillCatalog, skillReplay);
			for (const id of skillReplay.deliveredIds) deliveredSkillIds.add(id);
			for (const entry of skillCatalog.listed) if (skillReplay.deliveredLines.has(entry.line)) deliveredSkillIds.add(entry.id);
			const listedSkillIds = new Set(skillCatalog.listed.map((entry) => entry.id));
			const skillCatalogRecorded = recorded.some((item) => item.key === 'skills' && item.section.tag === 'available-skills');
			const agentList = limitedCatalog && !selected.has('spawn_agent') && !deliveredDirectory('agents') ? undefined : ctx.subagentCatalog;
			// 只在当前请求中省略的目录仍然可用。不要写入撤销事件，也不要回放旧版本。
			const hiddenDirectory = (key: string) => key === 'skills' && !skillList && Boolean(skills?.guidance) && !deliveredDirectory('skills')
				|| key === 'agents' && !agentList && Boolean(ctx.subagentCatalog) && !deliveredDirectory('agents')
				|| key === 'mcp' && !projectMcp && Boolean(ctx.mcpRun?.hasServers()) && !deliveredDirectory('mcp');
			// 独立目录工作区：根规则固定在开场；子目录规则按来源、适用范围与指纹绑定首次关联任务。
			let genericRootRule: string | undefined;
			let workspaceSubRules: { folder: string; path: string; text: string }[] = [];
			if (generic) {
				await ctx.projectRules?.include(ctx.cwd, true);
				for (const ref of ctx.task.request.refs.slice(0, 100)) {
					if (ref.pastedImage) continue;
					const path = await resolveToolPath(ctx, ref.path, 'read').catch(() => undefined);
					if (path) await ctx.projectRules?.include(path.absolutePath, path.stat?.isDirectory());
				}
				const entries = ctx.projectRules?.entries?.();
				const contextText = ctx.projectRules?.context();
				if (entries) {
					genericRootRule = entries.find((entry) => entry.folder === ctx.cwd)?.text;
					workspaceSubRules = entries.filter((entry) => entry.folder !== ctx.cwd);
				} else {
					genericRootRule = contextText;
				}
			}
			const ruleText = generic ? genericRootRule : writingRules;
			// 旧混合规则（开场/历史里把根与子目录合在一起的块）只保留根部分；真实失效的子目录规则逐项撤下。
			const genericRuleReplay = new Map<PromptCheckpoint, PromptSection | null>();
			const workspaceRuleReplay = new Map<PromptCheckpoint, PromptSection | null>();
			const workspaceRuleChecks = new Map<string, { folder: string; path: string; text: string }>();
			let effectiveRootRule: string | undefined;
			const freshWorkspaceRules: { key: string; section: PromptSection }[] = [];
			if (generic) {
				for (const item of recorded) {
					if (item.key !== 'rules' || item.section.tag !== 'project-rules' || item.section.source?.kind === 'file') continue;
					const entries = parseDirectoryRuleEntries(item.section.text);
					const root = entries.find((entry) => entry.folder === ctx.cwd);
					if (root) {
						effectiveRootRule = root.text;
						genericRuleReplay.set(item, { ...item.section, text: root.text });
					} else genericRuleReplay.set(item, null);
				}
				for (const item of recorded) {
					if (!item.key.startsWith('workspace-rule:')) continue;
					const section = item.section;
					const path = section.source?.path;
					const fingerprint = section.source?.fingerprint;
					const folder = path ? dirname(path) : undefined;
					if (section.tag !== 'project-rules' || !path || !fingerprint || !folder || !ctx.projectRules?.inspectFolder) {
						workspaceRuleReplay.set(item, null);
						continue;
					}
					const currentText = await ctx.projectRules.inspectFolder(folder).catch((error: unknown) => {
						ctx.signal.throwIfAborted();
						return undefined;
					});
					const valid = currentText !== undefined && currentText === section.text
						&& createHash('sha256').update(currentText).digest('hex') === fingerprint
						&& ctx.permissions.canRead(path);
					if (valid) {
						workspaceRuleReplay.set(item, section);
						workspaceRuleChecks.set(path, { folder, path, text: section.text });
					} else workspaceRuleReplay.set(item, null);
				}
				for (const rule of workspaceSubRules) {
					const fingerprint = createHash('sha256').update(rule.text).digest('hex');
					const key = workspaceRuleKey(rule.path);
					const existing = recorded.some((item) => item.key === key && item.section.tag === 'project-rules'
						&& item.section.source?.path === rule.path && item.section.source?.fingerprint === fingerprint
						&& item.section.text === rule.text && workspaceRuleReplay.get(item) !== null);
					if (!existing) {
						freshWorkspaceRules.push({ key, section: { tag: 'project-rules', text: rule.text,
							source: { kind: 'file', path: rule.path, fingerprint } } });
					}
					workspaceRuleChecks.set(rule.path, { folder: rule.folder, path: rule.path, text: rule.text });
				}
			}
			const projects: (Omit<PromptSection, 'text'> & { key: string; text?: string })[] = [
				{ key: 'rules', tag: 'project-rules', text: ruleText,
					source: !generic && writingRules ? sourceOf('file', WRITING_RULE_FILENAME, writingRules) : undefined },
				{ key: 'skills', tag: 'available-skills', text: skillList,
					source: skillList ? sourceOf('skill', SKILL_LIBRARY, skillList) : undefined },
				{ key: 'agents', tag: 'available-subagents', text: agentList, source: undefined },
				{ key: 'mcp', tag: 'mcp-context', text: mcpFull?.text, sources: mcpFull?.sources },
			];
			// 这次请求真正交付的 MCP 参考块：首次是完整快照；之后只追加新增或有更新的条目，不重复注入，也不因目录波动改写已发送的前缀。
			let mcpDelivery: SavedMcpDelivery | undefined;
			const mcpCommit = (position: number, items: readonly McpItem[], section: PromptSection) => {
				if (!hosted || detached) return;
				// 检查点本身存不进会话记录（过大）时不留交付记录，回放退回按当前内容逐字比对的旧办法。
				if (isPromptCheckpoint({ after: position, key: 'mcp', section })) mcpDelivery = { kind: 'mcp', after: position, key: mcpKey(section), entries: mcpSaved(items) };
			};
			// 本轮已经落盘的 MCP 增量（续做或后续步骤）与这次的新增量，按复核后的内容放在本轮它该在的位置。
			let mcpCurrent: PromptCheckpoint[] | undefined;
			/** 这次新交付的 MCP 条目（首次完整交付或增量）：发送前与已回放的记录一起复核。 */
			let mcpFresh: readonly McpItem[] = [];
			let mcpUpdateValue: PromptCheckpoint | undefined;
			if (mcpState && mcpReference && mcpDelivered.length) {
				// 增量直接按本次组装的结果放置，不经日志去重：没发出去的那次不算已交付，下一次照常补上。
				const items = mcpUpdate(mcpState, mcpReference);
				const section = items.length ? mcpSection(items) : undefined;
				if (section) {
					mcpUpdateValue = { key: 'mcp', after, section };
					mcpFresh = items;
					mcpCommit(after, items, section);
				}
				// 续做或同任务后续步骤：本轮已落盘的增量按复核后的内容放回原位，部分条目失效时发的是撤下之后的那一份，不是当初的旧版。
				mcpCurrent = [...saved.flatMap((item) => {
					if (item.key !== 'mcp' || item.after <= 0) return [];
					const replay = mcpReplayOf(item);
					return replay ? [{ ...item, section: replay }] : [];
				}), ...(section ? [{ key: 'mcp', after, section }] : [])];
			}
			const agentLineSet = new Set(agentLines(agentList));
			const agentCheckpoints: PromptCheckpoint[] = [];
			const activeAgentCheckpoints = new Set<PromptCheckpoint>();
			for (const item of recorded) if (item.key === 'agents') {
				if (item.section.tag === 'system-reminder') {
					activeAgentCheckpoints.clear();
					agentCheckpoints.length = 0;
				} else { activeAgentCheckpoints.add(item); agentCheckpoints.push(item); }
			}
			const values: PromptCheckpoint[] = [];
			for (const project of projects) {
				const { key, text, ...metadata } = project;
				if (hiddenDirectory(key)) continue;
				// 已有快照之后的增量在上面单独放置，这里不再整份重发。
				if (key === 'mcp' && mcpCurrent) continue;
				// 子 Agent 目录与技能目录按条目快照与增量交付，单独处理；独立目录规则只在开场/逐条交付。
				if (key === 'agents' || key === 'skills' || (key === 'rules' && generic)) continue;
				if (text) {
					values.push({ key, after: initial ? 0 : after, section: { ...metadata, text } });
					if (key === 'mcp' && mcpReference) {
						mcpFresh = currentMcp(mcpReference);
						mcpCommit(initial ? 0 : after, mcpFresh, { ...metadata, text });
					}
				}
				else if (recorded.some((item) => item.key === key)) values.push({ key, after, section: {
					tag: 'system-reminder', text: `Previously delivered ${key === 'rules' ? 'project rules have' : key === 'skills' ? 'skill catalog has' : key === 'agents' ? 'subagent catalog has' : 'MCP instructions have'} been revoked.`,
				} });
			}
			if (!hiddenDirectory('skills')) {
				if (newSkillEntries.length) {
					// 稳定技能在开场固定；随本轮活动笔记/路径适用的局部技能放到本轮任务之后，作用域切换不改写首条。
					const stableEntries = newSkillEntries.filter((entry) => !entry.projectScoped);
					const localEntries = newSkillEntries.filter((entry) => entry.projectScoped);
					const stableAnchor = skillReplay.hadStable || !initial ? after : 0;
					values.push(...skillCatalogCheckpoints(stableEntries, stableAnchor, skillCatalog.hasMetadata));
					values.push(...skillCatalogCheckpoints(localEntries, after, skillCatalog.hasMetadata));
				} else if (skillCatalog.items.size === 0 && skillCatalogRecorded && skillReplay.hadStable) {
					values.push({ key: 'skills', after, section: { tag: 'system-reminder', text: 'Previously delivered skill catalog has been revoked.' } });
				}
			}
			if (!hiddenDirectory('agents')) {
				if (agentList) {
					const lines = agentCheckpoints.length
						? agentsUpdateLines(agentList, agentCheckpoints.map((item) => item.section))
						: agentLines(agentList);
					if (lines.length) values.push({ key: 'agents', after: agentCheckpoints.length ? after : initial ? 0 : after,
						section: { tag: 'available-subagents', text: lines.join('\n') } });
				} else if (recorded.some((item) => item.key === 'agents')) {
					values.push({ key: 'agents', after, section: { tag: 'system-reminder', text: 'Previously delivered subagent catalog has been revoked.' } });
				}
			}
			// 随请求发出的检查点里记下这次的新增量；放置时用 mcpCurrent，不经日志去重。
			if (mcpUpdateValue) values.push(mcpUpdateValue);
			if (mcpDelivery) {
				pending.push(mcpDelivery);
				dispatchEffects.push(() => taskMcp.set(ctx.task, [...(taskMcp.get(ctx.task) ?? []), mcpDelivery!]));
			}
			if (initial) values.push({ key: 'session', after: 0, section: { tag: 'session-snapshot', text: environmentSnapshot(now, mainVault ? app : undefined, ctx) } });
			if (generic) {
				for (const rule of freshWorkspaceRules) values.push({ key: rule.key, after, section: rule.section });
				if (genericRootRule && (effectiveRootRule === undefined || effectiveRootRule !== genericRootRule)) {
					values.push({ key: 'rules', after: initial && effectiveRootRule === undefined ? 0 : after, section: { tag: 'project-rules', text: genericRootRule,
						source: { kind: 'runtime', path: ctx.cwd, fingerprint: createHash('sha256').update(genericRootRule).digest('hex') } } });
				}
			}
			if (session?.section.tag === 'session-context' && !generic && !latestRecorded.has('session-supplement')) {
				values.push({ key: 'session-supplement', after, section: { tag: 'system-reminder', text: environmentSnapshot(now, mainVault ? app : undefined, ctx, true) } });
			}
			const lastDate = latestRecorded.get('date') ?? session;
			if (lastDate && !lastDate.section.text.includes(`Date ${contextDate(now)}`) && !lastDate.section.text.includes(`日期 ${contextDate(now)}`)
				&& !lastDate.section.text.includes(`Date and timezone ${contextDate(now)}`)) {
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
			let outputRuleAdditions: PromptSection[] = [];
			let outputRuleItems: SavedDirectoryRulesDelivery['items'] = [];
			let outputRuleUncreated: string[] = [];
			let outputRuleDelivery: SavedDirectoryRulesDelivery | undefined;
			if (journal && ctx.directoryRules?.trusted()) {
				const checked = new Map<string, { path: string; text: string; mtimeMs?: number }>();
				const request = ctx.task.request;
				const explicit = new Map<string, { target: string; directory: boolean; rule: { path: string; text: string; mtimeMs?: number } }>();
				const explicitUncreated: string[] = [];
				if (!intent && !request.conversationSource && !request.subagentNotice && tools.some(({ name }) => name === 'Write' || name === 'Edit')) {
					const instruction = approvedPlanContent(request)?.instruction ?? request.instruction;
					const { files, folders } = explicitWritingTargets(instruction, ctx.cwd);
					for (const input of [...files, ...folders]) {
						const target = await resolveToolPath(ctx, input, 'read', { allowMissing: !folders.has(input) }).catch(() => undefined);
						ctx.signal.throwIfAborted();
						if (!target?.vaultPath || target.requestedVaultPath !== target.vaultPath
							|| !ctx.permissions.canWrite(target.absolutePath) || (folders.has(input) && !target.stat?.isDirectory())) continue;
						const outputRules = await ctx.directoryRules.forPath(target.vaultPath, folders.has(input));
						const directory = folders.has(input);
						if (outputRules.length && !target.stat && !explicitUncreated.includes(target.vaultPath)) explicitUncreated.push(target.vaultPath);
						for (const rule of outputRules) {
							if (!explicit.has(rule.path)) explicit.set(rule.path, { target: target.vaultPath, directory, rule });
						}
					}
				}
				// 同一任务后续步骤与重启续做：沿用已交付的那份规则与当时核验说明；全部失效时才按当前规则重新交付。
				const earlier = hosted && !detached && explicit.size
					? taskDirectoryRules.get(ctx.task) ?? latestDelivery(ctx.delivered?.saved.get(ctx.task.id), 'directory-rules') : undefined;
				const replayed = earlier ? await replayDirectoryRules(ctx, earlier) : undefined;
				if (replayed) {
					outputRuleAdditions = replayed.additions;
					outputRuleItems = [...replayed.kept];
					outputRuleUncreated = [...replayed.uncreated];
					for (const item of outputRuleItems) {
						const rule = explicit.get(item.path)?.rule;
						if (rule) changedDirectories.push({ path: item.path, text: rule.text, ...(rule.mtimeMs !== undefined && { mtimeMs: rule.mtimeMs }) });
					}
				} else if (explicit.size) {
					outputRuleItems = [...explicit.values()].map(({ target, directory, rule }) => ({
						target, directory, path: rule.path, fingerprint: directoryRuleFingerprint(rule.text),
						...(rule.mtimeMs !== undefined && { mtimeMs: rule.mtimeMs }),
					}));
					outputRuleUncreated = explicitUncreated;
					const sections: PromptSection[] = [...explicit.values()].map(({ rule }) => ({
						tag: 'project-rules', text: `${rule.path}\n${rule.text}`,
						source: { kind: 'file', path: rule.path, fingerprint: directoryRuleFingerprint(rule.text), ...(rule.mtimeMs !== undefined && { mtimeMs: rule.mtimeMs }) },
					}));
					outputRuleAdditions = [{ tag: 'system-reminder', text: outputRulesNote(outputRuleUncreated) }, ...sections];
					for (const { rule } of explicit.values()) changedDirectories.push(rule);
					if (hosted && !detached) outputRuleDelivery = { kind: 'directory-rules', after, items: outputRuleItems, uncreated: outputRuleUncreated };
				}
				const deliveredSignatures = new Set<string>();
				for (const records of ctx.delivered?.saved.values() ?? []) for (const delivery of records) {
					if (delivery.kind !== 'directory-rules') continue;
					for (const item of delivery.items) deliveredSignatures.add(`${item.path}\0${item.fingerprint}`);
				}
				for (const path of [...journal.directories, ...journal.known]) {
					if (!ctx.permissions.canRead(toolAbsolutePath(ctx.cwd, path))) continue;
					for (const rule of await ctx.directoryRules.forPath(path)) checked.set(rule.path, rule);
				}
				for (const [path, rule] of checked) {
					const fingerprint = directoryRuleFingerprint(rule.text);
					// 已由输出路径规则交付过的同一版本不再作为普通目录检查点重复注入。
					if (outputRuleItems.some((item) => item.path === path && item.fingerprint === fingerprint)
						|| deliveredSignatures.has(`${path}\0${fingerprint}`)) continue;
					changedDirectories.push(rule);
					// 注入的规则要能追回到具体文件的具体版本。
					values.push({ key: `directory:${path}`, after, section: { tag: 'project-rules', text: `${path}\n${rule.text}`,
						source: { kind: 'file', path, fingerprint: createHash('sha256').update(rule.text).digest('hex'), ...(rule.mtimeMs !== undefined && { mtimeMs: rule.mtimeMs }) } } });
				}
			}
			if (outputRuleDelivery) {
				const delivery = outputRuleDelivery;
				pending.push(delivery);
				dispatchEffects.push(() => taskDirectoryRules.set(ctx.task, delivery));
			}
			let residentMemoryNote: Message | undefined;
			const updates = detached ? [] : journal.updates(values);
			const latestCollaboration = new Map([...prior, ...saved, ...updates].filter(({ key }) => key.startsWith('collaboration:'))
				.map(({ key, section }) => [key, section]));
			const allowCheckpoint = (item: PromptCheckpoint): boolean => {
				const { key, section } = item;
				if (key === 'memory-index' || automaticMemorySection(section)) return false;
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
				if (key === 'agents') {
					if (section.tag !== 'available-subagents') {
						return section.text.includes('subagent catalog has been revoked') ? !agentList : true;
					}
					if (!agentList) return false;
					if (recorded.includes(item) && !activeAgentCheckpoints.has(item)) return false;
					return agentLines(section.text).some((line) => agentLineSet.has(line));
				}
				if (key === 'rules' && generic) {
					if (genericRuleReplay.has(item)) return genericRuleReplay.get(item) !== null;
					return parseDirectoryRuleEntries(section.text).some((entry) => entry.folder === ctx.cwd);
				}
				if (key.startsWith('workspace-rule:')) {
					if (workspaceRuleReplay.has(item)) return workspaceRuleReplay.get(item) !== null;
					return section.tag === 'project-rules' && section.source?.kind === 'file'
						&& typeof section.source.path === 'string' && typeof section.source.fingerprint === 'string';
				}
				if (key === 'skills') {
					if (section.tag !== 'available-skills') return section.tag === 'system-reminder' && skillCatalog.items.size === 0;
					if (skillReplay.sections.has(item)) return skillReplay.sections.get(item) !== null;
					return section.text.trim().length > 0;
				}
				const description = projects.find((item) => item.key === key);
				if (!description || section.tag === 'system-reminder') return true;
				if (key === 'mcp') {
					// 本次请求不带 MCP：已交付的参考块一并撤下。有交付记录的按逐项复核的结果；旧会话没有记录，与当前内容完全一致才回放。
					if (!mcpReference) return false;
					const replay = mcpReplayOf(item);
					return replay !== undefined ? replay !== null : description.text === section.text;
				}
				if (!description.text) return false;
				if (key === 'rules' || description.text === section.text) return true;
				return false;
			};
			// 检查点段落真正放进请求时的样子：MCP 参考块换成逐项复核后仍有效的内容，子 Agent 目录按当前条目过滤。
			const settled = (item: PromptCheckpoint): PromptSection => {
				if (item.key === 'mcp') return mcpReplayOf(item) ?? item.section;
				if (item.key === 'agents') return filterAgentsSection(item.section, agentLineSet) ?? item.section;
				if (item.key === 'rules' && generic && genericRuleReplay.has(item)) return genericRuleReplay.get(item) ?? item.section;
				if (item.key.startsWith('workspace-rule:')) {
					const replay = workspaceRuleReplay.get(item);
					if (replay) return replay;
				}
				if (item.key === 'skills') {
					const replay = skillReplay.sections.get(item);
					if (replay) return replay;
				}
				return item.section;
			};
			const baseline = [...prior, ...saved, ...updates].filter((item) => item.after === 0 && allowCheckpoint(item));
			const openedAtStart = baseline.find(({ key }) => key === 'active-note')?.section.text;
			const start: PromptSection[] = detached
				? values.filter(({ key }) => !review && projects.some((project) => project.key === key)).map(({ section }) => section)
				: baseline.flatMap((item) => {
					const { key } = item;
					const section = settled(item);
					return key === 'active-note' || (generic && key.startsWith('directory:')) ? [] : [{ ...section,
						tag: key === 'session' ? 'session-snapshot' : section.tag,
						text: key === 'session' ? [section.text.replace(/需要当前 Git 状态时按任务权限查询。$/u, ''), openedAtStart].filter(Boolean).join('\n') : section.text,
					}];
				});
			const statusLanguage = ctx.uiLanguage ?? 'en';
			// 前缀缓存合同：系统提示词只放跨轮稳定的规则。环境快照改走会话检查点消息段（与笔记库模式一致），
			// 工具声明走原生工具字段；日期等易变内容一律不进系统块，避免每轮打碎系统前缀缓存。
			const workspaceSystem = generic ? buildWorkspaceSystemPrompt(statusLanguage) : undefined;
			let recall: Awaited<ReturnType<NonNullable<RunContext['recall']>['project']>> | undefined;
			let knowledgeProjection: ReturnType<NonNullable<RunContext['knowledge']>['project']> | undefined;
			if (!taskList) {
				if (hosted) dispatchEffects.push(() => taskDeliveries.delete(ctx.task));
				else taskDeliveries.delete(ctx.task);
			}
			// 手动压缩摘要独立固定在开场之后、保留历史之前：前后多轮与重启只呈现一份，不随每轮提问移动。
			const openingPrefix = start.length ? [promptMessage(...start)] : [];
			const summarySections: PromptSection[] = [];
			if (ctx.manualSummary) summarySections.push({ tag: 'reference-material', text: manualSummaryContext(ctx.manualSummary) });
			if (ctx.manualSummary && ctx.noteSourceMessages && tools.some((tool) => tool.name === 'Read')) {
				summarySections.push({ tag: 'system-reminder', text: noteSourceHint });
			}
			let manualSummaryIncluded = summarySections.length > 0;
			let prefix = [...openingPrefix, ...(manualSummaryIncluded ? [promptMessage(...summarySections)] : [])];
			const currentUpdates = [...saved, ...updates].filter((item) => item.after > 0 && !(item.key === 'mcp' && mcpCurrent) && allowCheckpoint(item))
				.map((item) => ({ ...item, section: settled(item) })).concat(mcpCurrent ?? []);
			const tail: PromptSection[] = [];
			// 临时读取警告与工作区切换提示跟着本轮任务走，不固定进开场，避免临时状态改写已发送的首条消息。
			if (generic) {
				if (ctx.previousWorkspace && ctx.previousWorkspace.path !== ctx.cwd) tail.push({ tag: 'system-reminder',
					text: `Workspace changed from ${JSON.stringify(ctx.previousWorkspace.path)} to ${JSON.stringify(ctx.cwd)}. Relative paths from earlier turns still refer to their previous directory.` });
				if (ctx.projectRules?.incomplete()) tail.push({ tag: 'system-reminder', text: 'Applicable project rules were not read completely; some rules exceeded the read budget or could not be accessed.' });
			}
			// 只统计当前授权、当前版本且这次既未合法回放也未能放进新增批次的技能；旧版或撤销的行不算已交付，也不重复计数。
			// 没有身份信息的旧兼容/模拟目录（只给了 omitted 数字而身份全在 listed）保留原省略数字。
			const unlistedSkillIds = skillCatalog.hasMetadata
				? [...skillCatalog.items.keys()].filter((id) => !listedSkillIds.has(id)) : [];
			const undeliveredSkills = [...skillCatalog.items.keys()].filter((id) => !deliveredSkillIds.has(id)).length;
			const omittedSkills = unlistedSkillIds.length || skippedSkillIds.size
				? undeliveredSkills : Math.max(undeliveredSkills, skillCatalog.omitted);
			const listSkillsAvailable = tools.some(({ name }) => name === 'list_skills') && canOffer('list_skills');
			const listSkillsSearchable = !listSkillsAvailable && searchAvailable
				&& tools.some(({ name }) => name === deferredSearchName) && canOffer(deferredSearchName)
				&& canOffer('list_skills') && (typeof ctx.skillRun?.canUse === 'function' ? ctx.skillRun.canUse('list_skills') : true);
			const omittedHint = listSkillsAvailable ? ' Use list_skills to see all authorized skills.'
				: listSkillsSearchable ? ' If you need to see all authorized skills, use search_tools first to load list_skills.' : '';
			if (!hiddenDirectory('skills') && omittedSkills > 0) tail.push({ tag: 'system-reminder',
				text: `Skill catalog omitted ${omittedSkills} skill(s) because the catalog budget or entry size limit was exceeded.${omittedHint}` });
			if (advice && tools.some(tool => tool.name === advice.name)) tail.push({ tag: 'system-reminder', text: advice.text });
			if (deferredToolHints.size && searchAvailable && tools.some(({ name }) => name === deferredSearchName)) tail.push({ tag: 'system-reminder',
				text: `The current tool list stays unchanged for prefix reuse. If this task needs ${[...deferredToolHints].sort().join(', ')}, use search_tools first to load the matching tool; do not assume it is already available.` });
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
			// 记忆工具回执：当前请求只发送紧凑 JSON，会话与交付记录只保留引用；失效时保留无正文的失效回执。
			const paired = new Map([...memoryReceiptPairs(historyInput), ...memoryReceiptPairs(current), ...memoryReceiptPairs(outgoing)]);
			const pages=new Map<string,{marker:string;content:string}>();
			const projectPage=async (marker:string)=>{
				const live=memoryV2LiveContext();
				if(!memoryV2||!live||!memoryV2Access?.query||ctx.task.request.memoryV2Disabled) return undefined;
				return memoryV2.service.residentPage(live,{marker,instruction:ctx.task.request.instruction,steeringTexts:memoryV2Steering,
					grant:ctx.task.request.memoryV2Grant}).catch(()=>undefined);
			};
			const v2ReceiptProjections = new Map<string, { content: string; descriptor?: SavedMemoryV2Receipt; tool: 'SearchMemory' | 'WriteMemory'; saved?: SavedMemoryV2Receipt; callId?: string }>();
			const newV2Receipts: SavedMemoryV2Receipt[] = [];
			if (memoryV2) {
				const liveContext = memoryV2LiveContext();
				const savedReceipts = new Map<string, SavedMemoryV2Receipt>();
				for (const records of ctx.delivered?.saved.values() ?? []) {
					for (const [token, receipt] of allMemoryV2ReceiptsAt(records)) savedReceipts.set(token, receipt);
				}
				const tokens = new Map<string, { tool: 'SearchMemory' | 'WriteMemory'; inCurrent: boolean; callId?: string }>();
				const collectToken = (message: Message, inCurrent: boolean) => {
					if (message.role !== 'tool' || !paired.get(message)?.direct) return;
					let info: { tool: 'SearchMemory' | 'WriteMemory'; token: string } | undefined = message.memoryV2Receipt;
					if (!info) {
						const parsed = parseMemoryV2ReceiptMarker(message.content);
						if (parsed) info = { tool: parsed.tool, token: parsed.token };
					}
					if (!info || typeof info.token !== 'string' || (info.tool !== 'SearchMemory' && info.tool !== 'WriteMemory')) return;
					// 调用工具名、令牌前缀与引用标记必须一致，混用其他工具令牌不参与恢复。
					if (message.toolName && message.toolName !== info.tool) return;
					if (info.tool === 'SearchMemory' && !info.token.startsWith('r_')) return;
					if (info.tool === 'WriteMemory' && !info.token.startsWith('w_')) return;
					const currentToken = tokens.get(info.token);
					tokens.set(info.token, {
						tool: info.tool, inCurrent: inCurrent || currentToken?.inCurrent === true,
						...(message.toolCallId ?? currentToken?.callId ? { callId: message.toolCallId ?? currentToken?.callId } : {}),
					});
				};
				for (const message of historyInput) collectToken(message, false);
				for (const message of current) collectToken(message, true);
				for (const message of outgoing) collectToken(message, true);
				if (liveContext) {
					const staleSearch = JSON.stringify({ status: 'stale', items: [], analysis: null, excerpt: null, job: null, gaps: ['结果已失效'], truncated: false, detail: null });
					const staleWrite = JSON.stringify({ status: 'stale', id: null, v: null, undo: null, reason: 'stale' });
					for (const [token, info] of tokens) {
						const saved = savedReceipts.get(token);
						let projected: { content: string; descriptor?: SavedMemoryV2Receipt; stale: boolean } | undefined;
						try {
							projected = await memoryV2.service.projectToolReceipt(liveContext, {
								token, tool: info.tool, saved, grant: ctx.task.request.memoryV2Grant,
								instruction: ctx.task.request.instruction, steeringTexts: memoryV2Steering,
								...(info.callId ? { callId: info.callId } : {}),
							});
						} catch { projected = undefined; }
						const content = projected?.content ?? (info.tool === 'SearchMemory' ? staleSearch : staleWrite);
						const descriptor = projected?.descriptor ?? saved;
						v2ReceiptProjections.set(token, { content, ...(descriptor ? { descriptor } : {}), tool: info.tool, ...(saved ? { saved } : {}), ...(info.callId ? { callId: info.callId } : {}) });
						if (info.inCurrent && !saved && descriptor && !newV2Receipts.some(item => item.token === token)) {
							newV2Receipts.push(descriptor);
						}
					}
				}
			}
			const unverifiedSearch = JSON.stringify(searchResult('stale', {
				gaps: ['使用最新的有效回执，勿复制已隐藏的参数。快速搜索必须重新传 query，写明要查的完整问题。续读需传上一段的 id。'],
			}));
			const projectedV2Message = (message: Message): Message | undefined => {
				const pair = paired.get(message);
				if (!pair) return undefined;
				const marker = parseMemoryV2ReceiptMarker(message.content);
				const info = message.memoryV2Receipt ?? marker;
				const projection = info && v2ReceiptProjections.get(info.token);
				if (pair.direct && projection && info?.tool === pair.tool && projection.tool === pair.tool &&
					(!marker || marker.token === info.token) && projection.callId === message.toolCallId &&
					!ctx.task.request.memoryV2Disabled) return { ...message, content: projection.content };
				// 无可验证回执时不回显错误参数。模型看到的历史调用已脱敏，不能照抄为下一次请求。
				const content = pair.tool === 'SearchMemory' ? unverifiedSearch :
					JSON.stringify({ status: 'stale', id: null, v: null, undo: null, reason: 'stale' });
				return { role: 'tool', toolCallId: message.toolCallId, toolName: pair.name, content, isError: true };
			};
			for (let index = 0; index < outgoing.length; index++) {
				const projected = projectedV2Message(outgoing[index]!);
				if (projected) outgoing[index] = projected;
			}
			const historySources = new Map<Message, Message>();
			const replacedPlan = ctx.task.request.approvedPlanTaskId ?? (priorDraft ? ctx.task.request.revisesPlanTaskId : undefined);
			const replacedPlanCalls = new Map<string, boolean>();
			// 附带材料只沿同一模型、目的地与工作区回放；换路由后不把旧材料发给另一个接收方。
			// 推理档位与权限模式的变化不改写旧位置：能否发送由各项来源按当前权限逐条复核。
			const toolContext = app ? { ...ctx, app } : undefined;
			const materialsRoute = toolWindowRoute({ providerId: ctx.model.providerId, model: ctx.model.model }, ctx.modelDestination, ctx.cwd, undefined);
			const workspaceAtAssembly = ctx.cwd;
			// 历史图片只沿同一模型接收方与工作区回放；按实际派发凭据绑定原始任务、消息位置与图片序号。
			const imageCredentialsByMessage = new Map<string, Map<number, SavedImageCredential>>();
			if (!intent) for (const [taskId, records] of ctx.delivered?.saved ?? []) {
				for (const delivery of records) {
					if (delivery.kind !== 'images' || delivery.route !== materialsRoute) continue;
					for (const credential of delivery.credentials) {
						const key = `${taskId}:${credential.messageIndex}`;
						let credentials = imageCredentialsByMessage.get(key);
						if (!credentials) imageCredentialsByMessage.set(key, credentials = new Map<number, SavedImageCredential>());
						credentials.set(credential.imageIndex, credential);
					}
				}
			}
			// 历史各轮首条用户消息上已交付的附带材料：来源授权与内容版本仍有效时，按原顺序原样回放。
			const replayedMaterials = new Map<Message, MaterialReplay>();
			const replayChecks: (() => Promise<void>)[] = [];
			if (toolContext && !intent) {
				const firsts = new Map<string, Message>();
				for (const message of historyOriginal) {
					const source = ctx.historySources?.get(message)?.source;
					if (source?.messageIndex === 0 && message.role === 'user' && !firsts.has(source.taskId)) firsts.set(source.taskId, message);
				}
				for (const [taskId, records] of ctx.delivered?.saved ?? []) {
					const delivery = latestDelivery(records, 'materials');
					const first = firsts.get(taskId);
					if (!delivery || delivery.route !== materialsRoute || !first) continue;
					const replay = await replayableMaterials(toolContext, delivery.items);
					if (!replay.sections.length) continue;
					replayedMaterials.set(first, replay);
					replayChecks.push(async () => {
						// 发送前按此刻的授权重新核对，不用组装时的权限快照。
						const live = app ? { ...ctx, app } : undefined;
						if (!live || !materialReplayPreserved(replay, await replayableMaterials(live, delivery.items))) {
							throw new SkillAccessChangedError('发送前历史附带材料的授权或内容已变化。');
						}
					});
				}
			}
			// 历史各轮显式输出路径的目录规则与当时核验说明：权限、信任与规则版本仍成立时按原顺序回到原位置。
			const replayedOutputRules = new Map<string, PromptSection[]>();
			if (hosted && !intent && ctx.directoryRules?.trusted()) {
				for (const [taskId, records] of ctx.delivered?.saved ?? []) {
					if (taskId === ctx.task.id) continue;
					const delivery = latestDelivery(records, 'directory-rules');
					if (!delivery) continue;
					const replay = await replayDirectoryRules(ctx, delivery);
					if (!replay) continue;
					replayedOutputRules.set(taskId, replay.additions);
					replayChecks.push(async () => {
						const live = await replayDirectoryRules(ctx, delivery);
						if (!directoryRulesPreserved(replay, live)) throw new SkillAccessChangedError('发送前输出路径规则或权限已变化。');
					});
				}
			}
			// 历史各轮自动本地检索与主动检索回执：按原位置、次序、版本与范围重新核对授权，旧问题不再重新检索。
			const replayedRecall = new Map<string, PromptSection>();
			type RecallSavedBinding = { reading: SavedRecallDelivery['reading']; recipient: string; workspace: string };
			const recallSavedTools = new Map<string, { binding: RecallSavedBinding; lines: SavedRecallLine[] }>();
			const recallReplayChecks: { binding: RecallSavedBinding; lines: SavedRecallLine[]; expected: string; limit?: number }[] = [];
			if (hosted && !intent && ctx.recall) {
				for (const [taskId, records] of ctx.delivered?.saved ?? []) {
					const delivery = latestDelivery(records, 'recall');
					if (!delivery) continue;
					const binding = { reading: delivery.reading, recipient: delivery.recipient, workspace: delivery.workspace };
					for (const tool of delivery.tools ?? []) if (!recallSavedTools.has(tool.token)) recallSavedTools.set(tool.token, { binding, lines: tool.lines });
					if (taskId === ctx.task.id) continue;
					for (const anchor of delivery.anchors) {
						const replay = await ctx.recall.replayLines(binding, anchor.lines);
						if (!replay.text) continue;
						replayedRecall.set(`${taskId}:${anchor.anchor}`, { tag: 'reference-material', text: replay.text });
						recallReplayChecks.push({ binding, lines: anchor.lines, expected: replay.text });
					}
				}
			}
			// 历史各轮实际交付过的技能正文：按交付时的范围重新授权、重新读取并核对版本，接收方未变且仍有效时回到原位置。
			// read_skill 回执恢复当初交付的内容；点选的正文挂回当轮首条请求或插话，失效的在那里留一句说明，不补发新版。
			// 带 id 的 list_skills 列出的配套文件清单同样回到自己的位置。
			const replaySkills = async () => {
				const skillPages = new Map<string, SkillPage>();
				const skillSections = new Map<string, PromptSection>();
				const skillListings = new Map<string, string>();
				for (const [taskId, records] of ctx.delivered?.saved ?? []) {
					if (taskId === ctx.task.id) continue;
					const delivery = latestDelivery(records, 'skills');
					if (!delivery) continue;
					const replay = await ctx.skillRun!.replay(delivery, autoAllowed, recipientRoute);
					for (const [index, page] of replay.receipts) skillPages.set(`${taskId}:${index}`, page);
					for (const [anchor, section] of replay.selected) skillSections.set(`${taskId}:${anchor}`, section);
					for (const [index, files] of replay.listings) skillListings.set(`${taskId}:${index}`, files);
				}
				return { skillPages, skillSections, skillListings, key: JSON.stringify([[...skillPages], [...skillSections], [...skillListings]]) };
			};
			const replayedSkills = hosted && !intent && ctx.skillRun ? await replaySkills() : undefined;
			if (replayedSkills) replayChecks.push(async () => {
				// 发送前按此刻的授权重新核对历史技能正文，不用组装时的权限快照。
				if ((await replaySkills()).key !== replayedSkills.key) throw new SkillAccessChangedError('发送前历史技能正文的授权或内容已变化。');
			});
			if (mcpState) replayChecks.push(async () => {
				// 发送前按此刻的授权重新核对已回放的 MCP 参考块：有条目失效就阻止发送，不把已撤权的说明或目录发给模型。
				const live = ctx.mcpRun?.reference?.();
				// 这次新交付的条目同样逐项复核：组装后、发送前有条目失效时重建请求，不带失效的那一行发出去。
				if (mcpFresh.some((entry) => !mcpEntryValid(entry, live, (item) => ctx.mcpRun!.authorized(item)))) {
					throw new SkillAccessChangedError('发送前 MCP 服务说明或工具目录的授权已变化。');
				}
				if (!live || JSON.stringify([...mcpRecheck(live).sections]) !== JSON.stringify([...mcpState.sections])) {
					throw new SkillAccessChangedError('发送前 MCP 服务说明或工具目录的授权已变化。');
				}
			});
			const projectHistory = (rawMessage: Message, index: number): Message | undefined => {
				// 记忆工具回执按当前引用、版本与授权投影；旧格式回执继续按安全省略处理。
				const v2Projected = projectedV2Message(rawMessage);
				if (v2Projected) return v2Projected;
				// 已交付的点选技能正文与附带材料回到当轮首条用户消息或插话上：技能正文在前、材料在后，都排在共享待办的完整清单之前，与当初发送的顺序一致。
				const withReplayed = (message: Message): Message => {
					const original = historyOriginal[index]!;
					const source = ctx.historySources?.get(original)?.source;
					const anchor = message.role === 'user' && source ? (source.messageIndex === 0 ? '' : message.id?.startsWith('steer:') ? message.id : undefined) : undefined;
					const skill = anchor !== undefined && source ? replayedSkills?.skillSections.get(`${source.taskId}:${anchor}`) : undefined;
					const outputRules = anchor === '' && source ? replayedOutputRules.get(source.taskId) : undefined;
					const recall = anchor !== undefined && source ? replayedRecall.get(`${source.taskId}:${anchor}`) : undefined;
					const sections = [...(skill ? [skill] : []), ...outputRules ?? [], ...replayedMaterials.get(original)?.sections ?? []];
					if (!sections.length && !recall) return message;
					const own = message.promptSections ?? [];
					const base = ctx.historySources?.get(original)?.taskList;
					const at = base ? own.indexOf(base) : own.length;
					const promptSections = [...own.slice(0, at), ...sections, ...own.slice(at), ...(recall ? [recall] : [])];
					return { ...message, promptSections };
				};
				const replayed = ctx.historySources?.get(historyOriginal[index]!)?.taskList;
				// 任务清单工具不可用时，历史里回放的共享待办也不再发送。
				if (replayed && !taskList) {
					if (!rawMessage.taskPrompt) return undefined;
					const sections = rawMessage.promptSections?.filter((section) => section !== replayed);
					return withReplayed({ ...rawMessage, promptSections: sections?.length ? sections : undefined });
				}
				const command = applicationGoalMessage(rawMessage);
				if (command !== undefined) return command ?? undefined;
				if (rawMessage.role === 'tool' && (rawMessage.toolName?.startsWith('Memory') || rawMessage.toolName === 'WriteMemory' || rawMessage.toolName === 'HistorySearch'
						|| (!isKnowledgeLookupContent(rawMessage.content) && rawMessage.toolName !== knowledgeLookupToolName
							&& ((rawMessage.content.includes('<!--scribe-recall:') && rawMessage.toolName !== 'SearchLocal')
								|| (rawMessage.content.includes('<!--scribe-memory-recall:') && rawMessage.toolName !== 'SearchMemory'))))) {
					return { ...rawMessage, content: 'Historical special tool receipt omitted: it cannot be verified under current authorization. Re-run the tool if the result is needed.' };
				}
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
					const calls = message.toolCalls?.map(({ name, id, input }) => !name.startsWith('Memory') && name !== 'WriteMemory' && name !== 'SearchMemory'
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
					const sections = message.promptSections.flatMap((section) => {
						if (section.scopePath && !activePaths.has(section.scopePath)) return [];
						const checkpoint = prior.find((item) => item.section === section);
						return checkpoint ? (allowCheckpoint(checkpoint) ? [settled(checkpoint)] : []) : [section];
					});
					return sections.length ? promptMessage(...sections) : undefined;
				}
				if (message.role === 'tool' && (['MemoryRead', 'MemorySearch', 'HistorySearch', 'SearchChatHistory', 'WriteMemory'].includes(message.toolName ?? '')
					|| (!ctx.knowledge && (message.toolName === knowledgeLookupToolName || isKnowledgeLookupContent(message.content)))
					|| (!ctx.recall && (message.toolName === 'SearchLocal' || message.content.startsWith('<!--scribe-recall:')))
					|| message.toolName === 'SearchMemory' || message.content.startsWith('<!--scribe-memory-recall:'))) {
					return { ...message, content: 'Historical special tool receipt omitted: it cannot be verified under current authorization. Re-run the tool if the result is needed.' };
				}
				// 通过核对的 read_skill 回执恢复当初交付的技能正文，带 id 的 list_skills 回执恢复交付时的配套文件清单；
				// 没有交付记录或已失效的沿用进入历史时的省略说明，不补发新版。
				const source = rawMessage.role === 'tool' && isSkillReadResult(rawMessage.toolName)
					? ctx.historySources?.get(historyOriginal[index]!)?.source : undefined;
				const placed = `${source?.taskId}:${source?.messageIndex}`;
				const skillPage = rawMessage.toolName === 'read_skill' && source?.messageIndex !== undefined
					? replayedSkills?.skillPages.get(placed) : undefined;
				if (skillPage) return 'section' in skillPage ? { ...message, content: '', promptSections: [skillPage.section] } : { ...message, content: skillPage.content };
				const listing = rawMessage.toolName !== 'read_skill' && source?.messageIndex !== undefined ? replayedSkills?.skillListings.get(placed) : undefined;
				if (listing !== undefined) return { ...message, content: listing };
				return withReplayed(message);
			};
			// 历史图片只认实际派发时选入并记录的凭据：绑定原任务位置、用户锚点或工具回执调用、图片序号与原始引用；
			// 实际加载前还会逐张重新核对当前接收方、权限、原文件路径/范围/内容指纹或缓存副本。
			const enrichHistoricalImages = (message: Message, index: number): Message => {
				if (!message.imageRefs?.length || (message.role !== 'user' && message.role !== 'tool')) return message;
				const original = historyOriginal[index]!;
				const source = ctx.historySources?.get(original)?.source;
				if (!source || source.messageIndex === undefined) return message;
				const credentials = imageCredentialsByMessage.get(`${source.taskId}:${source.messageIndex}`);
				if (!credentials?.size) return message;
				const anchor = message.role === 'user'
					? (source.messageIndex === 0 ? '' : message.id?.startsWith('steer:') ? message.id : undefined) : undefined;
				const imageRefs = message.imageRefs.map((ref, refIndex) => {
					const credential = credentials.get(refIndex);
					if (!credential || credential.role !== message.role) return ref;
					if (message.role === 'user' && credential.anchor !== anchor) return ref;
					if (message.role === 'tool' && (credential.toolCallId !== message.toolCallId
						|| (credential.toolName !== undefined && credential.toolName !== message.toolName))) return ref;
					if (credential.kind !== ref.kind || credential.path !== ref.path
						|| credential.sourcePath !== ('sourcePath' in ref ? ref.sourcePath : undefined)) return ref;
					if (credential.source.kind === 'url') return ref;
					return { ...ref, replayCredential: credential };
				});
				return imageRefs.every((ref, refIndex) => ref === message.imageRefs![refIndex]) ? message : { ...message, imageRefs };
			};
			// 保持原顺序且未替换任何内容时，直接使用原消息序列。第一次出现变化才复制前缀。
			let modified: Message[] | undefined;
			for (let index = 0; index < historyInput.length; index++) {
				const rawProjected = projectHistory(historyInput[index]!, index);
				const projected = rawProjected ? enrichHistoricalImages(rawProjected, index) : rawProjected;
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
			let memoryV2Validation: {
				selection: MemoryV2QuickSelection;
				residentText?: string;
				recallText?: string;
				taskMessage?: Message;
			} | undefined;
			const checkMemoryAccess = async (address?: string, destinationFingerprint?: string, routeFingerprint?: string, search?: string) => {
				if (memoryV2Validation) {
					// V2 绑定接收方供应商、模型、协议、规范化服务地址与连接指纹：必须按实际发送地址的路径前缀及传入连接指纹核对。
					const expectedRecipient = memoryV2Validation.selection.binding.recipient;
					const addressAllowed = memoryV2AddressAllowed(
						address,
						ctx.modelDestination,
						expectedRecipient,
						{ destinationFingerprint, routeFingerprint, search },
					);
					const liveCtx = memoryV2LiveContext();
					const validated: MemoryV2QuickValidateResult = memoryV2 && liveCtx
						? await memoryV2.service.quickValidate(liveCtx, {
							selection: memoryV2Validation.selection,
							instruction: ctx.task.request.instruction,
							steeringTexts: memoryV2Steering,
							grant: ctx.task.request.memoryV2Grant,
						}).catch(() => ({ valid: false }))
						: { valid: false };
					// 复核组装后的实际消息内容、位置、引用与版本，不能只核对条目编号。
					const verifyBlocks = (): boolean => {
						const residentMessages = request.messages.flatMap((message, index) => (message.promptSections ?? [])
							.filter(section => section.tag === 'resident_memory').map(section => ({ index, message, section })));
						const recallMessages = request.messages.flatMap((message, index) => (message.promptSections ?? [])
							.filter(section => section.tag === 'recalled_memory').map(section => ({ index, message, section })));
						const expectResident = memoryV2Validation!.residentText !== undefined;
						const expectRecall = memoryV2Validation!.recallText !== undefined;
						if (residentMessages.length !== (expectResident ? 1 : 0) || recallMessages.length !== (expectRecall ? 1 : 0)) return false;
						if (!expectResident && request.messages.some(message => message.residentMemory === true)) return false;
						let taskIndex = memoryV2Validation!.taskMessage ? request.messages.indexOf(memoryV2Validation!.taskMessage) : -1;
						if (taskIndex < 0) {
							for (let index = request.messages.length - 1; index >= 0; index--) {
								const message = request.messages[index]!;
								if (message.role === 'user' && message.taskPrompt && !message.taskPrompt.notice && !message.taskPrompt.assignment) {
									taskIndex = index;
									break;
								}
							}
						}
						if (expectResident) {
							const entry = residentMessages[0]!;
							if (entry.message.role !== 'user' || entry.message.residentMemory !== true || (entry.message.promptSections?.length ?? 0) !== 1) return false;
							if (entry.section.text !== memoryV2Validation!.residentText) return false;
							const cards = validated.residentCards ?? [];
							if (!cards.length || residentSectionText(cards) !== memoryV2Validation!.residentText) return false;
							if (taskIndex >= 0 && entry.index >= taskIndex) return false;
							if (recallMessages[0] && entry.index >= recallMessages[0].index) return false;
						}
						if (expectRecall) {
							const entry = recallMessages[0]!;
							if (entry.message.role !== 'user' || entry.message.transient !== true || (entry.message.promptSections?.length ?? 0) !== 1) return false;
							if (entry.section.text !== memoryV2Validation!.recallText || entry.index !== request.messages.length - 1) return false;
							const cards = validated.recallCards ?? [];
							if (!cards.length || recallSectionText(cards) !== memoryV2Validation!.recallText) return false;
						}
						return true;
					};
					const contentAllowed = validated.valid && verifyBlocks();
					const allowed = contentAllowed && addressAllowed && ctx.permissions.canSendOutbound()
						&& !ctx.delegatedRun
						&& ctx.task.request.intent !== 'review' && !ctx.task.request.automation
						&& (!memoryV2 || memoryV2LiveContext() !== undefined);
					if (!allowed) {
						throw new SkillAccessChangedError(!addressAllowed
							? '发送前模型接收地址与已授权接收方不一致。'
							: '发送前记忆的内容、位置、引用、版本或权限已变化。');
					}
				}
				for(const [callId,page] of pages) {
					if(!request.messages.some(m=>m.toolCallId===callId&&m.role==='tool'&&m.toolName==='Read'&&m.content===page.content)
						||await projectPage(page.marker)!==page.content) throw new SkillAccessChangedError('发送前记忆页内容、版本或权限已变化。');
				}
				if (memoryV2 && v2ReceiptProjections.size) {
					const liveCtx = memoryV2LiveContext();
					if (!liveCtx) throw new SkillAccessChangedError('发送前记忆工具回执的授权或上下文已变化。');
					for (const [token, entry] of v2ReceiptProjections) {
						const currentProjection = await memoryV2.service.projectToolReceipt(liveCtx, {
							token, tool: entry.tool, saved: entry.saved ?? entry.descriptor, grant: ctx.task.request.memoryV2Grant,
							instruction: ctx.task.request.instruction, steeringTexts: memoryV2Steering,
							...(entry.callId ? { callId: entry.callId } : {}),
						}).catch(() => undefined);
						if (!currentProjection || currentProjection.content !== entry.content) {
							throw new SkillAccessChangedError('发送前记忆工具回执的授权、版本或来源已变化。');
						}
					}
				}
			};
			const verifyAccess = async (address?: string, destinationFingerprint?: string, routeFingerprint?: string, search?: string) => {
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
					if (/(?:规划|计划|\bplan\b)/iu.test(ctx.task.request.instruction) && liveTools.has('EnterPlanMode') && !liveTools.has('SubmitPlan')) {
						const submitPlan = registry.find('SubmitPlan');
						if (submitPlan && allowed(submitPlan)) liveTools.set('SubmitPlan', submitPlan);
					}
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
				await checkMemoryAccess(address,destinationFingerprint,routeFingerprint,search);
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
			// V2 快速路径：在派发前再核验前完成双块选择、主模型固定规则与快照缓存；读取失败不阻断聊天。
			let v2Prepared: { result: MemoryV2QuickResult; residentCards: MemoryV2QuickCard[]; recallCards: MemoryV2QuickCard[] } | undefined;
			let v2ResidentCards: MemoryV2QuickCard[] = [];
			let v2RecallCards: MemoryV2QuickCard[] = [];
			const parallelCardKey = (card: MemoryV2QuickCard) => `${card.recordId}:${card.version}`;
			const parallelCardKeys = new Set<string>();
			const parallelJobs: { id: string; keys: string[] }[] = [];
			let v2ResidentMessage: Message | undefined;
			let v2RecallMessage: Message | undefined;
			if (memoryV2) {
				const state = taskMemoryV2.get(ctx.task) ?? { cache: {} };
				taskMemoryV2.set(ctx.task, state);
				const context = memoryV2LiveContext();
				const instruction = ctx.task.request.instruction;
				const presentTexts: string[] = [...(state.deliveredParallelTexts ?? [])];
				for (const message of replayHistory ?? []) {
					if (message.content) presentTexts.push(message.content);
					for (const section of message.promptSections ?? []) if (section.text) presentTexts.push(section.text);
				}
				for (const message of current) if (message.role === 'tool' && message.content) {
					let info: { token: string } | undefined = message.memoryV2Receipt;
					if (!info) { const parsed = parseMemoryV2ReceiptMarker(message.content); if (parsed) info = parsed; }
					const projected = info ? v2ReceiptProjections.get(info.token)?.content : undefined;
					presentTexts.push(projected ?? message.content);
				}
				if (ctx.manualSummary) presentTexts.push(ctx.manualSummary);
				const savedForTask = ctx.delivered?.saved.get(ctx.task.id);
				// 同任务恢复即使找不到原交付记录，也不能改用重新检索的新证据。
				const restoring = Boolean(ctx.promptResuming) && !state.selection;
				const recentTexts = [...(replayHistory ?? []), ...current]
					.filter(message => (message.role === 'user' || message.role === 'assistant') && message.content.trim()
						&& !message.subagentActivity && !message.local && !message.incomplete
						&& !(message.promptSections ?? []).some(section => section.tag === 'resident_memory' || section.tag === 'recalled_memory'))
					.map(message => message.content.trim())
					.filter((text, index, all) => all.lastIndexOf(text) === index)
					.slice(-6);
				const activeSubject = activeNote ? activeNote.split(/[\\/]/u).pop()?.replace(/\.[^.]+$/u, '') || undefined : undefined;
				try {
					if (context) {
						let quick: MemoryV2QuickResult;
						if (restoring) {
							const collected = collectMemoryV2Selection(savedForTask ?? []);
							quick = await memoryV2.service.quickRestore(context, {
								selection: collected.found && collected.complete ? collected.selection : undefined,
								instruction, steeringTexts: memoryV2Steering, recentTexts, activeSubject, presentTexts, grant: ctx.task.request.memoryV2Grant,
							});
						} else {
							const previous = state.selection ? {
								selection: state.selection,
								deltaTexts: memoryV2Steering.filter(text => !state.steeringTexts?.includes(text)),
								targetChanged: state.targetVersion !== undefined && state.targetVersion !== context.targetVersion,
							} : null;
							quick = await memoryV2.service.quickPrepare(context, {
								readAvailable:tools.some(t=>t.name==='Read')&&memoryV2Access?.query===true,
								queryAvailable:memoryV2Access?.query,
								instruction, steeringTexts: memoryV2Steering, recentTexts, activeSubject, presentTexts,
								grant: ctx.task.request.memoryV2Grant, previous, cache: state.cache, signal: ctx.signal,
							});
						}
						v2Prepared = { result: quick, residentCards: [...quick.residentCards], recallCards: [...quick.recallCards] };
						v2ResidentCards = [...quick.residentCards];
						v2RecallCards = [...quick.recallCards];
						if (quick.selection) {
							state.selection = quick.selection;
							state.steeringTexts = [...memoryV2Steering];
							state.targetVersion = context.targetVersion;
						}
					}
				} catch { v2Prepared = undefined; }
				if (v2Prepared?.result.allowed && context) {
					// 并行深度结果只投影为下一已有请求的动态块卡片，共用动态条数与容量，不额外唤醒模型。
					const collected = await memoryV2.service.collectDeepDelivery(context, { grant: ctx.task.request.memoryV2Grant }).catch(() => ({ jobs: [] }));
					if (collected.jobs.length) {
						const limit = v2Prepared.result.effective?.recallLimit ?? 3;
						const budget = v2Prepared.result.effective?.recallBudgetTokens ?? 800;
						const present = new Set(presentTexts);
						for (const card of v2ResidentCards) present.add(card.text);
						for (const card of v2RecallCards) present.add(card.text);
						let cards = [...v2RecallCards];
						for (const job of collected.jobs) {
							const allKeys = job.cards.map(parallelCardKey);
							const fresh = job.cards.filter(card => !present.has(card.text)
								&& !cards.some(existing => existing.recordId === card.recordId && existing.version === card.version));
							if (!fresh.length) {
								// 卡片已在常驻/回执/现有选择中完整给出；不重复进入尾块，仅按最终实际发出确认。
								if (job.cards.every(card => cards.some(existing => parallelCardKey(existing) === parallelCardKey(card))
									|| present.has(card.text))) parallelJobs.push({ id: job.id, keys: [] });
								continue;
							}
							if (cards.length + fresh.length > limit) continue;
							const candidate = [...cards, ...fresh];
							if (estimateTokens(recallPayload(candidate)) > budget) continue;
							cards = candidate;
							for (const card of fresh) present.add(card.text);
							for (const key of allKeys) parallelCardKeys.add(key);
							parallelJobs.push({ id: job.id, keys: fresh.map(parallelCardKey) });
						}
						if (cards.length > v2RecallCards.length) {
							v2RecallCards = cards;
							v2Prepared.recallCards = cards;
							v2Prepared.result = { ...v2Prepared.result, recallCards: cards };
						}
					}
				}
				if (v2Prepared) {
					v2ResidentMessage = memoryV2ResidentNote(v2Prepared.residentCards);
					v2RecallMessage = memoryV2RecallNote(v2Prepared.recallCards);
					residentMemoryNote = v2ResidentMessage;
				}
			}
			let approvedWire: string | undefined;
			const request: ModelRequest = {
				...ctx.model,
				...((noTools || localTools) && { focusedTools: true as const }),
				...(calculationDelivery && { calculationDelivery: true as const }),
				system: appendMainRule(workspaceSystem ?? buildSystemPrompt(promptKind, statusLanguage),
					mainRuleFor(memoryV2?.context.entry, v2Prepared?.result.allowed === true),
					finalPlan.requestTools.some(tool => tool.name === 'SearchMemory') ? queryGuide : undefined),
				messages: [],
				tools: finalPlan.requestTools,
				...(responseSchema && { responseSchema }),
				signal: ctx.signal,
				sessionId: review ? ctx.task.id : ctx.subagentId ?? ctx.task.request.conversationId,
				async revalidateForWarming(address: string, search?: string) {
					await verifyAccess(address, undefined, undefined, search);
					return true;
				},
				async beforeSend(address?: string, destinationFingerprint?: string, routeFingerprint?: string, search?: string) {
					approvedWire = undefined;
					await verifyAccess(address, destinationFingerprint, routeFingerprint, search);
					approvedWire = address && address + (search ?? '');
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
				if (key.startsWith('workspace-rule:') && section.source?.path) rules.set(section.text, section.source.path);
			}
			const mcpLabels = new Map(tools.flatMap(({ name }) => {
				const label = ctx.mcpRun?.label(name);
				return name.startsWith('mcp__') && label ? [[name, label] as const] : [];
			}));
			if (rules.size || mcpLabels.size) request.contextSources = { rules, mcpTools: mcpLabels };
			const tailNote = tail.length ? { ...promptMessage(...tail), transient: true as const } : undefined;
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
			const reduceResident=(cards:MemoryV2QuickCard[],excess:number)=>{
				const sheet=v2Prepared?.result.residentSheet,settings=v2Prepared?.result.effective;
				if(!sheet||!settings) return [];
				return fitResident(sheet,{...settings,readAvailable:tools.some(t=>t.name==='Read')&&memoryV2Access?.query===true,
					queryAvailable:memoryV2Access?.query},Buffer.byteLength(residentPayload(cards))-Math.max(1,excess));
			};
			const fixedBudgetBytes = () => inputBytes(request) + historyBytes(prefix) + historyBytes([...checkpointMessages.values()])
				+ (residentMemoryNote ? messageBytes(residentMemoryNote) : 0)
				+ (tailNote ? messageBytes(tailNote) : 0) + recoveryBytes
				+ (taskList ? messageBytes(promptMessage(fullTaskList(taskList))) : 0) + eventReserve;
			let available = maxBytes - fixedBudgetBytes();
			const firstBytes = messageBytes(outgoing[0] ?? promptMessage());
			// 硬预算不足时先整条撤下动态块（最低优先级），再按低优先级整条撤销常驻，保障任务消息能装入。
			if (v2Prepared && available < firstBytes) {
				v2RecallCards = [];
				v2RecallMessage = undefined;
				while (v2ResidentCards.length && maxBytes - fixedBudgetBytes() < firstBytes) {
					v2ResidentCards = reduceResident(v2ResidentCards,firstBytes+fixedBudgetBytes()-maxBytes);
					const next = memoryV2ResidentNote(v2ResidentCards);
					v2ResidentMessage = next;
					residentMemoryNote = next;
				}
				available = maxBytes - fixedBudgetBytes();
			}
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
						protectedNames: protectedToolNames, hardLimit: toolDeclarationHardLimit,
						turnAnchor, discoveries: [], candidates, validAnchors,
					});
					toolsUnavailable = finalPlan.unavailable === true;
					for (const name of finalPlan.trimmed ?? []) blockedToolNames.add(name);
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
			// 这次请求实际交付的附带材料，按原始顺序；请求真正发出后才写入会话记录。
			const materialItems: SavedMaterial[] = [];
			// 本轮后续步骤与续做：同一接收方此前真正发出的附带材料只按原样恢复，完全不再走首次注入。
			// 全部失效、放不进当前余量或换了路由时安全跳过，绝不把变化后的当前内容顶替到旧位置。
			const deliveredMaterials = hosted && toolContext && !intent && instruction?.role === 'user'
				? taskMaterials.get(ctx.task) ?? latestDelivery(ctx.delivered?.saved.get(ctx.task.id), 'materials') : undefined;
			let attachmentRoom = Math.min(maxSelectedNoteBytes, Math.floor(available / 4), available - historyBytes([...outgoing, ...directed]));
			const fresh = !deliveredMaterials;
			if (deliveredMaterials && toolContext && instruction?.role === 'user' && deliveredMaterials.route === materialsRoute) {
				const restored = await replayableMaterials(toolContext, deliveredMaterials.items);
				// 同一任务的后续步骤与续做：恢复已交付报告的完整正文读取，只沿用这份记录里复核仍通过的报告，不重新解析。
				restoreReadableReports(ctx, deliveredMaterials.items, restored.passed);
				if (restored.sections.length) {
					const updated = { ...instruction, promptSections: [...instruction.promptSections ?? [], ...restored.sections] };
					if (messageBytes(updated) - messageBytes(instruction) <= available - historyBytes([...outgoing, ...directed])) {
						outgoing[0] = updated;
						replayChecks.push(async () => {
							const live = app ? { ...ctx, app } : undefined;
							if (!live || !materialReplayPreserved(restored, await replayableMaterials(live, deliveredMaterials.items))) {
								throw new SkillAccessChangedError('发送前附带材料的授权或内容已变化。');
							}
						});
					}
				}
			}
			if (fresh && !intent && instruction?.role === 'user' && ctx.attachmentReports) {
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
				const groups: [string, AnalysisReport[] | undefined][] = [
					['Timestamped video analysis report', videoReports],
					['PDF analysis report', pdfReports],
					['File analysis report', fileReports],
				];
				const paths = ctx.task.request.refs.map(({ path }) => path);
				// 本次登记为可读的完整报告先收在本地：除照常交给 Read 工具外，还随交付记录保存，供同一任务续做时恢复读取。
				const indexed = new Map<string, string>();
				const reports = analysisReportSections(groups, budget, paths,
					tools.some(({ name }) => name === 'Read') ? indexed : undefined, ctx.previousAttachmentVersions);
				for (const [reference, content] of indexed) ctx.attachmentReports.set(reference, content);
				if (reports.length) {
					const updated = { ...instruction, promptSections: [...instruction.promptSections ?? [], ...reports] };
					attachmentRoom -= messageBytes(updated) - messageBytes(instruction);
					outgoing[0] = updated;
					const sources = (await Promise.all([...videoReports ?? [], ...pdfReports ?? [], ...fileReports ?? []].map(async ({ source }) => {
						if (!source) return undefined;
						return { ...source, ...(toolContext && { version: await attachmentVersion(toolContext, source.path) }) };
					}))).filter((source): source is NonNullable<typeof source> => Boolean(source));
					const readable = boundedReadableReports(attachmentReportRows(groups, paths).flatMap(({ source }, index) => {
						const reference = `attachment-report:${index + 1}`;
						const content = indexed.get(reference);
						return content === undefined ? [] : [{ reference,
							...(source && { source: { path: source.path, fingerprint: source.fingerprint } }), content }];
					}));
					materialItems.push({ kind: 'report', sources, sections: reports, ...(readable.length && { readable }) });
				}
			}
			if (fresh && !generic && app && instruction?.role === 'user' && attachmentRoom > 0) {
				if (firstAnalysis && directRequest && mainVault && canOffer('run_code') && ctx.permissions.canSendOutbound()) {
					for await (const sample of selectedDataShapes(ctx, app)) {
						const first = outgoing[0]!;
						const updated = { ...first, promptSections: [...first.promptSections ?? [], sample.section] };
						const cost = messageBytes(updated) - messageBytes(first);
						if (cost > attachmentRoom) continue;
						attachmentRoom -= cost;
						materialItems.push({ kind: 'sample', sources: sample.sources ?? [], sections: [sample.section] });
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
					// 记下交付的版本：整份笔记的内容指纹、行选区与批注原文；笔记与批注分别复核。
					if (note.version) {
						const whole = delivered.section === note.section;
						materialItems.push({ kind: 'note', path: note.path, ...note.version, ...(whole ? {} : { annotationCount: note.annotationCount }),
							sections: [delivered.section] });
						if (whole && note.annotations) {
							materialItems.push({ kind: 'note', path: note.path, ...note.version, annotations: note.annotations.text, sections: [note.annotations] });
						}
					}
				}
			}
			if (materialItems.length) {
				const delivery: SavedMaterialsDelivery = { kind: 'materials', after, route: materialsRoute, items: materialItems };
				pending.push(delivery);
				// 本轮后续步骤沿用这次真正发出的原版本；没有宿主的独立组装保持原有的每次重新组装语义。
				if (hosted) dispatchEffects.push(() => taskMaterials.set(ctx.task, delivery));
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
			let latestFoldRecord: SavedReceiptFoldDelivery | undefined;
			for (const records of ctx.delivered?.saved.values() ?? []) for (const delivery of records) {
				if (delivery.kind === 'receipt-fold') latestFoldRecord = delivery;
			}
			const previousFoldGroups = taskFoldGroups.get(ctx.task) ?? latestFoldRecord?.groups ?? [];
			const sealedGroups = new Set(previousFoldGroups);
			const fitCurrent = () => fitMessages({ ...ctx, history: replayHistory }, [...outgoing, ...directed], available, maxBytes, reason, current,
				historySources, foldedRuns.has(ctx.task), sealedGroups,!!v2ResidentCards.length);
			let fitted;
			for (;;) {
				try {
					fitted=await fitCurrent();
					break;
				} catch (error) {
					// 工具组的最小回执也必须完整保留。此时只按实际差额继续收缩开场。
					if (!(error instanceof ContextBudgetError) || !v2ResidentCards.length || !v2ResidentMessage) throw error;
					const before=messageBytes(v2ResidentMessage);
					v2ResidentCards=reduceResident(v2ResidentCards,(error.minimumBytes??maxBytes+before)-maxBytes);
					v2ResidentMessage=memoryV2ResidentNote(v2ResidentCards);
					residentMemoryNote=v2ResidentMessage;
					const freed=before-(v2ResidentMessage?messageBytes(v2ResidentMessage):0);
					if(freed<=0) throw error;
					available+=freed;
				}
			}
			// 本轮折叠过就保持折叠：之后的步骤不会在预算回落时又展开，压缩后的前缀保持稳定。随请求发出才记下。
			if (fitted.receiptsFolded) dispatchEffects.push(() => foldedRuns.add(ctx.task));
			const nextFoldGroups = [...(fitted.foldedGroups ?? [])].sort();
			const foldChanged = JSON.stringify(nextFoldGroups) !== JSON.stringify([...previousFoldGroups].sort());
			if (foldChanged && (nextFoldGroups.length || previousFoldGroups.length) && (hosted || nextFoldGroups.length)) {
				if (hosted) {
					const groups = nextFoldGroups;
					pending.push({ kind: 'receipt-fold', after, groups });
					dispatchEffects.push(() => taskFoldGroups.set(ctx.task, groups));
				}
			} else if (foldChanged && nextFoldGroups.length && !hosted) {
				taskFoldGroups.set(ctx.task, nextFoldGroups);
			}
			request.contextCompactionId = fitted.compactionId;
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
					protectedNames: protectedToolNames, hardLimit: toolDeclarationHardLimit,
					turnAnchor, discoveries: discoveryBatches, candidates, validAnchors: retainedAnchors,
				});
				toolsUnavailable = finalPlan.unavailable === true;
				for (const name of finalPlan.trimmed ?? []) blockedToolNames.add(name);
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
						protectedNames: protectedToolNames, hardLimit: toolDeclarationHardLimit,
						turnAnchor, discoveries: [], candidates, validAnchors: retainedAnchors,
					});
					toolsUnavailable = finalPlan.unavailable === true;
					for (const name of finalPlan.trimmed ?? []) blockedToolNames.add(name);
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
					if (mainSurface) {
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
					// MCP：只补上这次压缩挤掉的已交付参考块，不整份重发。
					...projects.flatMap(({ key, text, ...metadata }) => key === 'mcp' && mcpCurrent
						? [...mcpState!.sections.values(), ...mcpCurrent.map(({ section }) => section)].filter((section): section is PromptSection => section !== null)
						: key === 'skills' ? [] : text ? [{ ...metadata, text }] : []),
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
				// 技能目录被压缩挤出时只补回仍有效的缺失行，不整份重发已存在的旧目录。
				if (!hiddenDirectory('skills') && skillCatalog.listed.length) {
					const presentIds = new Set<string>();
					const presentLines = new Set<string>();
					for (const message of request.messages) for (const section of message.promptSections ?? []) {
						if (section.tag !== 'available-skills') continue;
						const lines = section.text.split('\n').filter((line) => line.length > 0);
						if (section.catalog?.length === lines.length) section.catalog.forEach((meta, index) => {
							presentIds.add(meta.id);
							presentLines.add(lines[index]!);
						});
						else for (const line of lines) presentLines.add(line);
					}
					const missing = skillCatalog.listed.filter((entry) => !presentLines.has(entry.line)
						&& !(skillCatalog.hasMetadata && presentIds.has(entry.id)));
					const fit = (entries: readonly SkillCatalogEntry[]): void => {
						if (!entries.length || room <= 0) return;
						const message = promptMessage(skillCatalogSection(entries, skillCatalog.hasMetadata));
						const size = messageBytes(message);
						if (size <= room) { request.messages.push(message); room -= size; return; }
						if (entries.length === 1) return;
						const middle = Math.ceil(entries.length / 2);
						fit(entries.slice(0, middle));
						fit(entries.slice(middle));
					};
					for (const batch of skillCatalogBatches(missing).batches) fit(batch);
				}
			}
			const first = outgoing[0];
			const userIndex = first?.role === 'user' ? request.messages.indexOf(first) : -1;
			// 手动摘要及其引用核验提示固定在开场之后；这里只保留自动压缩后贴在本轮提问上的旧提示。
			if (userIndex >= 0 && first && !ctx.manualSummary && fitted.compacted && canReadSource && !checkHistoricalLine) {
				const room = maxBytes - inputBytes(request) + messageBytes(first);
				const message = { ...first, promptSections: [...first.promptSections ?? [], { tag: 'system-reminder' as const, text: noteSourceHint }] };
				if (messageBytes(message) <= room) request.messages[userIndex] = message;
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
			if (queryGuide && lastResult?.role === 'tool' && request.tools.some(tool => tool.name === 'SearchMemory')) {
				const reminder = memoryRetryHint(current, request.messages, unverifiedSearch);
				if (reminder) {
					const hint = promptMessage({ tag: 'system-reminder', text: reminder });
					if (inputBytes(request) + messageBytes(hint) <= maxBytes) request.messages.push(hint);
				}
			}
			if (lastResult && finalEvidencePage(lastResult) && request.messages.some(message =>
				message.role === 'tool' && message.toolCallId === lastResult.toolCallId && message.content === lastResult.content)) {
				const hint = promptMessage({ tag: 'system-reminder', text: 'The structured query above already verified the listed properties, sections, and matching body mentions. quote corresponds line by line starting at firstLine; section body starts at bodyFirstLine. Cite only the exact single line for a single-line quote. Deliver directly if the evidence already covers the requested notes and fields.' });
				if (inputBytes(request) + messageBytes(hint) <= maxBytes) request.messages.push(hint);
			}
			// Only unused space after the existing compaction, explicit references and output budget.
			// Receipts are transient projections and never become part of a compaction checkpoint.
			if (ctx.recall && !review && !attachedOnly) {
				const available = Math.max(0, maxBytes - inputBytes(request));
				const plain = request.messages;
				const earlierRecall = hosted && !detached
					? taskRecall.get(ctx.task) ?? latestDelivery(ctx.delivered?.saved.get(ctx.task.id), 'recall') : undefined;
				const earlierBinding = earlierRecall
					? { reading: earlierRecall.reading, recipient: earlierRecall.recipient, workspace: earlierRecall.workspace } : undefined;
				const skipAnchors = new Set<string>();
				for (const message of historyOriginal) if (message.role === 'user' && message.id?.startsWith('steer:')) skipAnchors.add(message.id);
				const earlierSections = new Map<string, PromptSection>();
				if (earlierRecall && earlierBinding) {
					for (const anchor of earlierRecall.anchors) {
						skipAnchors.add(anchor.anchor);
						const replay = await ctx.recall.replayLines(earlierBinding, anchor.lines);
						if (!replay.text) continue;
						earlierSections.set(anchor.anchor, { tag: 'reference-material', text: replay.text });
						recallReplayChecks.push({ binding: earlierBinding, lines: anchor.lines, expected: replay.text });
					}
					for (const tool of earlierRecall.tools ?? []) {
						if (!recallSavedTools.has(tool.token)) recallSavedTools.set(tool.token, { binding: earlierBinding, lines: tool.lines });
					}
				}
				const attachRecall = (anchor: string, text: string) => {
					if (!text) return;
					const target = anchor === '' ? userIndex
						: request.messages.findIndex((message) => message.role === 'user' && message.id === anchor);
					if (target < 0) return;
					const message = request.messages[target]!;
					request.messages[target] = { ...message, promptSections: [...message.promptSections ?? [],
						{ tag: 'reference-material', text }] };
				};
				const project = async (room: number) => {
					const projection = await ctx.recall!.project(plain, maxBytes, userIndex >= 0, room, {
						skipAnchors, savedTools: recallSavedTools,
					});
					request.messages = projection.messages;
					for (const [anchor, section] of earlierSections) attachRecall(anchor, section.text);
					if (projection.retrieval?.anchors.length) {
						for (const anchor of projection.retrieval.anchors) if (anchor.text) attachRecall(anchor.anchor, anchor.text);
					} else if (projection.context && userIndex >= 0 && !earlierSections.size) {
						const message = request.messages[userIndex]!;
						request.messages[userIndex] = { ...message, promptSections: [...message.promptSections ?? [],
							{ tag: 'reference-material', text: projection.context }] };
					}
					return projection;
				};
				recall = await project(available);
				if (recall.hasEvidence && inputBytes(request) > maxBytes) recall = await project(0);
				for (const replayed of recall.replayedTools ?? []) {
					recallReplayChecks.push({ binding: replayed.binding, lines: replayed.lines, expected: replayed.text, limit: replayed.limit });
				}
				if (recall.trace.length) request.retrievalTrace = recall.trace;
				if (recall.memoryWrite) request.memoryWrite = true;
				const hasReplayed = earlierSections.size > 0 || replayedRecall.size > 0
					|| (recall.retrieval?.anchors.length ?? 0) > 0 || (recall.replayedTools?.length ?? 0) > 0;
				if (recall.hasEvidence || hasReplayed) request.containsLocalEvidence = true;
				if (recall.hasEvidence) {
					const dispatch = request.onDispatch;
					request.onDispatch = async (address, send) => {
						await dispatch?.(address, send);
						recall?.dispatched();
					};
				}
				// 本轮自动检索与 SearchLocal 回执的引用记录：请求实际发出后才写入会话记录。
				if (hosted && !detached && ctx.task.request.reading && (recall.retrieval?.anchors.length || recall.retrieval?.tools.length || earlierRecall)) {
					const binding = ctx.recall.binding();
					const reading = ('reading' in binding ? binding.reading : undefined) ?? ctx.task.request.reading;
					if (reading) {
						const anchors = (earlierRecall?.anchors ?? []).map(({ anchor, lines }) => ({ anchor, lines: [...lines] }));
						const tools = (earlierRecall?.tools ?? []).map(({ token, lines }) => ({ token, lines: [...lines] }));
						for (const anchor of recall.retrieval?.anchors ?? []) {
							if (anchor.lines.length && !anchors.some((item) => item.anchor === anchor.anchor)) {
								anchors.push({ anchor: anchor.anchor, lines: [...anchor.lines] });
							}
						}
						for (const tool of recall.retrieval?.tools ?? []) {
							if (tool.lines.length && !tools.some((item) => item.token === tool.token)) {
								tools.push({ token: tool.token, lines: [...tool.lines] });
							}
						}
						if (anchors.length || tools.length) {
							const delivery: SavedRecallDelivery = { kind: 'recall', after, recipient: binding.recipient, workspace: binding.workspace,
								reading, anchors, ...(tools.length && { tools }) };
							if (!earlierRecall || contextDeliveryKey(delivery) !== contextDeliveryKey(earlierRecall)) {
								pending.push(delivery);
								dispatchEffects.push(() => taskRecall.set(ctx.task, delivery));
							}
						}
					}
				}
			}
			// 历史自动检索段落可能在仅附加材料等路径中直接挂回消息；无论是否进入本轮检索投影，都要标记本地证据并在发送前复核。
			if (replayedRecall.size) request.containsLocalEvidence = true;
			if (ctx.recall && recallReplayChecks.length) {
				replayChecks.push(async () => {
					for (const check of recallReplayChecks) {
						const live = await ctx.recall!.replayLines(check.binding, check.lines, check.limit);
						if ((live.text ?? '') !== check.expected) throw new SkillAccessChangedError('发送前本地检索资料或授权已变化。');
					}
				});
			}
			if (ctx.knowledge && !review) {
				const plain = request.messages;
				const room = Math.max(0, maxBytes - inputBytes(request));
				const knowledgeSaved = new Map<string, { route: string; workspace: string; item: SavedKnowledgeDelivery['items'][number] }>();
				for (const [taskId, records] of ctx.delivered?.saved ?? []) {
					for (const delivery of records) {
						if (delivery.kind !== 'knowledge') continue;
						for (const item of delivery.items) {
							knowledgeSaved.set(`${taskId}:${item.messageIndex}`, { route: delivery.route, workspace: delivery.workspace, item });
						}
					}
				}
				const earlierKnowledge = taskKnowledge.get(ctx.task) ?? latestDelivery(ctx.delivered?.saved.get(ctx.task.id), 'knowledge');
				if (earlierKnowledge) {
					for (const item of earlierKnowledge.items) {
						knowledgeSaved.set(`${ctx.task.id}:${item.messageIndex}`, {
							route: earlierKnowledge.route, workspace: earlierKnowledge.workspace, item,
						});
					}
				}
				const locateKnowledgeMessage = (message: Message) => {
					const original = historySources.get(message) ?? message;
					const source = ctx.historySources?.get(original)?.source;
					if (source?.messageIndex !== undefined) return { taskId: source.taskId, messageIndex: source.messageIndex, current: false };
					const index = current.indexOf(message);
					if (index >= 0) return { taskId: ctx.task.id, messageIndex: index, current: true };
					if (message.role === 'tool' && message.toolCallId) {
						const fallback = current.findIndex((item) => item.role === 'tool' && item.toolCallId === message.toolCallId && item.toolName === message.toolName);
						if (fallback >= 0) return { taskId: ctx.task.id, messageIndex: fallback, current: true };
					}
					return undefined;
				};
				const knowledgeContext = {
					route: materialsRoute, workspace: ctx.cwd,
					allowNew: !ctx.resumeEvidence && !ctx.promptResuming,
					locate: locateKnowledgeMessage, saved: knowledgeSaved,
				};
				let projection = ctx.knowledge.project(plain, room, knowledgeContext);
				if (projection.hasEvidence && inputBytes({ ...request, messages: projection.messages }) > maxBytes) {
					projection = ctx.knowledge.project(plain, 0, knowledgeContext);
				}
				if (inputBytes({ ...request, messages: projection.messages }) <= maxBytes) {
					request.messages = projection.messages;
					knowledgeProjection = projection;
					if (projection.hasEvidence) request.containsLocalEvidence = true;
					if (projection.deliveries.length && hosted && !detached) {
						const base = earlierKnowledge?.route === materialsRoute && earlierKnowledge.workspace === ctx.cwd ? earlierKnowledge.items : [];
						const merged = new Map(base.map((item) => [`${item.messageIndex}:${item.toolCallId}`, item]));
						for (const item of projection.deliveries) merged.set(`${item.messageIndex}:${item.toolCallId}`, item);
						const delivery: SavedKnowledgeDelivery = { kind: 'knowledge', after, route: materialsRoute, workspace: ctx.cwd,
							items: [...merged.values()].slice(-64) };
						if (!earlierKnowledge || contextDeliveryKey(delivery) !== contextDeliveryKey(earlierKnowledge)) {
							pending.push(delivery);
							dispatchEffects.push(() => taskKnowledge.set(ctx.task, delivery));
						}
					}
				}
			}
			// 未能在当前授权或交付记录下复核的特殊回执统一用安全省略说明，不把旧原文或内部标记继续发给模型。
			request.messages = request.messages.map((message) => {
				if (message.role !== 'tool') return message;
				if (message.content.startsWith('<!--scribe-recall:')) {
					return { ...message, content: 'Historical local search results omitted: they cannot be verified under current authorization. Search again if needed.' };
				}
				if (message.content.startsWith('<!--scribe-memory-recall:') || message.content.startsWith('<!--scribe-memory-v2:')) {
					return { ...message, content: 'Historical memory search results omitted: they cannot be verified under current authorization or changed. Search again if needed.' };
				}
				return message;
			});
			if (paired.size && memoryReceiptPairs(request.messages).size) {
				request.containsLocalEvidence = true;
				request.containsMemoryEvidence = true;
			}
			const video = videoAttachments(ctx, userIndex);
			if (video) request.video = video;
			const parsedImages = ctx.fileAnalysisImages;
			const nativeMessages = parsedImages?.size
				? request.messages.map((message) => message.imageRefs
					? { ...message, imageRefs: message.imageRefs.filter(({ path }) => !parsedImages.has(path)) }
					: message)
				: request.messages;
			if (toolMode === 'native-deferred') {
				const initialNames = new Set(finalPlan.state.initial.map(({ name }) => name));
				const activeNames = new Set(finalPlan.active.map(({ name }) => name));
				request.toolSearchDeferred = [...new Set(finalPlan.state.events.flatMap((event) => event.tools?.map(({ name }) => name) ?? []))]
					.filter((name) => !initialNames.has(name) && activeNames.has(name));
			}
			// 只有本轮实际加载并选入请求的本地图片才产生交付凭据；不靠组装时二次读取或遍历引用猜测。
			const currentImageBindings = new Map<import('../../types').ImageReference[], ImageMessageBinding>();
			if (hosted && !detached) {
				for (let index = 0; index < current.length; index++) {
					const message = current[index]!;
					if (!message.imageRefs?.length || (message.role !== 'user' && message.role !== 'tool')) continue;
					const anchor = message.role === 'user'
						? (message.id?.startsWith('steer:') ? message.id : index === 0 ? '' : undefined) : undefined;
					currentImageBindings.set(message.imageRefs, {
						messageIndex: index, role: message.role,
						...(anchor !== undefined && { anchor }),
						...(message.role === 'tool' && message.toolCallId && { toolCallId: message.toolCallId }),
						...(message.role === 'tool' && message.toolName && { toolName: message.toolName }),
					});
				}
			}
			const toolAllowed = (name: string) => {
				const tool = registry.find(name);
				return Boolean(tool && ctx.permissions.canCallTool(tool));
			};
			revalidateImages = async () => {
				if (!imageReplaySelections.entries.length) return true;
				const currentRoute = toolWindowRoute({ providerId: ctx.model.providerId, model: ctx.model.model }, ctx.modelDestination, ctx.cwd, undefined);
				if (currentRoute !== materialsRoute || ctx.cwd !== workspaceAtAssembly) return false;
				return imagesFor.revalidateSelected(ctx, imageReplaySelections.entries, toolAllowed);
			};
			const trackImages = hosted && !detached && ctx.permissions.canSendOutbound();
			let imageDispatched = false;
			let imageWrittenKey: string | undefined;
			const earlierImages = taskImages.get(ctx.task) ?? latestDelivery(ctx.delivered?.saved.get(ctx.task.id), 'images');
			const previousImages = earlierImages?.route === materialsRoute ? earlierImages : undefined;
			imageWrittenKey = previousImages ? contextDeliveryKey(previousImages) : undefined;
			const imageCredentials = new Map<string, SavedImageCredential>();
			const imageCredentialKey = (credential: Pick<SavedImageCredential, 'messageIndex' | 'role' | 'anchor' | 'toolCallId' | 'imageIndex'>) =>
				`${credential.messageIndex}:${credential.role}:${credential.toolCallId ?? credential.anchor ?? ''}:${credential.imageIndex}`;
			for (const credential of previousImages?.credentials ?? []) imageCredentials.set(imageCredentialKey(credential), credential);
			const changedImageDelivery = (): SavedImagesDelivery | undefined => {
				if (!imageCredentials.size) return undefined;
				const delivery: SavedImagesDelivery = { kind: 'images', after, route: materialsRoute,
					credentials: [...imageCredentials.values()].slice(-128) };
				const key = contextDeliveryKey(delivery);
				if (key === imageWrittenKey) return undefined;
				imageWrittenKey = key;
				return delivery;
			};
			commitImageDelivery = () => {
				imageDispatched = true;
				if (!trackImages) return;
				const delivery = changedImageDelivery();
				if (!delivery) return;
				pending.push(delivery);
				dispatchEffects.push(() => taskImages.set(ctx.task, delivery));
			};
			const images = imagesFor(ctx, nativeMessages, outgoing, {
				bindings: currentImageBindings, toolAllowed, replaySelections: imageReplaySelections,
				onDelivered: trackImages ? ({ binding, imageIndex, ref, fingerprint, source }) => {
					if (ref.kind === 'url' || source.kind === 'url' || (source.kind === 'file' && !source.resolved)) return;
					const credential: SavedImageCredential = {
						messageIndex: binding.messageIndex, role: binding.role,
						...(binding.anchor !== undefined && { anchor: binding.anchor }),
						...(binding.toolCallId && { toolCallId: binding.toolCallId }),
						...(binding.toolName && { toolName: binding.toolName }),
						imageIndex, kind: ref.kind,
						path: ref.path,
						...('sourcePath' in ref && ref.sourcePath && { sourcePath: ref.sourcePath }),
						fingerprint, source,
					};
					imageCredentials.set(imageCredentialKey(credential), credential);
				} : undefined,
				onLoadFinished: async () => {
					if (!imageDispatched || !trackImages || !ctx.delivered) return;
					const delivery = changedImageDelivery();
					if (!delivery) return;
					taskImages.set(ctx.task, delivery);
					try {
						await ctx.delivered.record([delivery]);
						ctx.delivered.committed ??= {};
						ctx.delivered.committed.images = contextDeliveryKey(delivery);
					} catch {
						ctx.delivered.unsaved = [...(ctx.delivered.unsaved ?? []), delivery];
					}
				},
			});
			if (images) request.images = images;
			if (memoryV2 && v2Prepared && v2Prepared.result.selection) {
				let residentCards = [...v2ResidentCards];
				let recallCards = [...v2RecallCards];
				const updateResident = () => {
					const next = memoryV2ResidentNote(residentCards);
					let at = v2ResidentMessage ? request.messages.indexOf(v2ResidentMessage) : request.messages.findIndex(message => message.residentMemory === true);
					if (!next) {
						if (at >= 0) request.messages.splice(at, 1);
						v2ResidentMessage = undefined;
						return;
					}
					v2ResidentMessage = next;
					if (at >= 0) {
						request.messages[at] = next;
						return;
					}
					at = outgoing[0] ? request.messages.indexOf(outgoing[0]) : -1;
					if (at < 0) at = tailNote && request.messages.at(-1) === tailNote ? request.messages.length - 1 : request.messages.length;
					request.messages.splice(at, 0, next);
				};
				const updateRecall = () => {
					const next = memoryV2RecallNote(recallCards);
					const at = v2RecallMessage ? request.messages.indexOf(v2RecallMessage) : -1;
					if (!next) {
						if (at >= 0) request.messages.splice(at, 1);
						v2RecallMessage = undefined;
						return;
					}
					v2RecallMessage = next;
					if (at >= 0) request.messages[at] = next;
					else request.messages.push(next);
				};
				// 已有收尾提醒之后追加唯一动态块；无内容时完全不生成消息。
				if (v2RecallMessage) request.messages.push(v2RecallMessage);
				// 整包空间不足时先整条移除动态块，再移除低优先级常驻整条；保留用户消息与必要回执。
				while (recallCards.length && inputBytes(request) > maxBytes) {
					recallCards = recallCards.slice(0, -1);
					updateRecall();
				}
				while (residentCards.length && inputBytes(request) > maxBytes) {
					residentCards = reduceResident(residentCards,inputBytes(request)-maxBytes);
					updateResident();
				}
				// 两轮容量裁剪都从准备完毕的原始选择核算，包含给任务首条腾出空间时已经撤下的内容。
				const droppedRecall = v2Prepared.recallCards.filter(card => !recallCards.some(kept => kept.recordId === card.recordId && kept.version === card.version));
				const droppedResident = v2Prepared.residentCards.filter(card => !residentCards.some(kept => kept.recordId === card.recordId && kept.version === card.version));
				const finalSelection = memoryV2SelectionWithCards(v2Prepared.result.selection, residentCards, recallCards);
				if (droppedRecall.length) finalSelection.recall.overflow = [
					...finalSelection.recall.overflow,
					...droppedRecall.map(card => ({ id: card.id, recordId:card.recordId, version:card.version, title: card.title, reason: '上下文容量不足' })),
				];
				if (droppedResident.length) finalSelection.resident.overflow = [
					...finalSelection.resident.overflow,
					...droppedResident.map(card => ({ id: card.id, recordId:card.recordId, version:card.version, title: card.title, reason: '上下文容量不足' })),
				];
				const state = taskMemoryV2.get(ctx.task);
				const deliveryContext = memoryV2LiveContext();
				// 任务选择只保存普通快速召回；并行深度卡片只在本次实际发出后一次性确认，不随下一普通往返继承。
				const persistentRecall = recallCards.filter(card => !parallelCardKeys.has(parallelCardKey(card)));
				const persistentSelection = memoryV2SelectionWithCards(v2Prepared.result.selection, residentCards, persistentRecall);
				if (state) state.selection = persistentSelection;
				const deliverableParallel: string[] = [];
				for (const job of parallelJobs) {
					if (job.keys.every(key => recallCards.some(card => parallelCardKey(card) === key))) deliverableParallel.push(job.id);
				}
				const sentParallelCards = recallCards.filter(card => parallelCardKeys.has(parallelCardKey(card)));
				if (deliverableParallel.length && state && deliveryContext) {
					dispatchEffects.push(() => {
						void memoryV2.service.markDeepDelivered(deliveryContext, deliverableParallel).catch(() => undefined);
						if (sentParallelCards.length) {
							const texts = sentParallelCards.map(card => card.text);
							state.deliveredParallelTexts = [...new Set([...(state.deliveredParallelTexts ?? []), ...texts])];
						}
					});
				}
				const dispatchSheet=v2Prepared.result.residentSheet;
				const priorDispatch=request.onDispatch;
				request.onDispatch=async (address,send,meta)=>{
					await priorDispatch?.(address,send,meta);
					const ids=request.messages.flatMap(message=>{
						if(message.role!=='tool'||message.toolName!=='SearchMemory'||!message.memoryV2Receipt) return [];
						const entry=v2ReceiptProjections.get(message.memoryV2Receipt.token);
						const receipt=entry?.descriptor??entry?.saved;
						return receipt?.tool==='SearchMemory'&&receipt.status==='ok'&&message.content===entry?.content?
							receipt.topicId?[receipt.topicId]:receipt.items.map(item=>item.recordId):[];
					});
					await memoryV2.service.dispatched(finalSelection,dispatchSheet,ids,Array.from(pages.values(),page=>page.marker)).catch(()=>undefined);
				};
				const included = residentCards.length > 0 || recallCards.length > 0;
				if (included) {
					request.containsLocalEvidence = true;
					request.containsMemoryEvidence = true;
				}
				if (v2Prepared.result.allowed || included) {
					memoryV2Validation = {
						selection: finalSelection,
						...(outgoing[0] ? { taskMessage: outgoing[0] } : {}),
						...(residentCards.length && { residentText: residentSectionText(residentCards) }),
						...(recallCards.length && { recallText: recallSectionText(recallCards) }),
					};
					// 实际传输核对快照：适配器转换后的最终载荷必须与获授权正文、位置和引用一致。
					let taskForWire: Message | undefined = outgoing[0] && request.messages.includes(outgoing[0]) ? outgoing[0] : undefined;
					if (!taskForWire) {
						taskForWire = [...request.messages].reverse().find(message => message.role === 'user'
							&& message.taskPrompt && !message.taskPrompt.notice && !message.taskPrompt.assignment);
					}
					const residentPrompt = residentCards.length ? promptText(memoryV2ResidentNote(residentCards)!) : undefined;
					const recallPrompt = recallCards.length ? promptText(memoryV2RecallNote(recallCards)!) : undefined;
					if (taskForWire || residentPrompt || recallPrompt) {
						request.memoryV2Wire = {
							...(residentPrompt ? { residentPrompt } : {}),
							...(recallPrompt ? { recallPrompt } : {}),
							...(taskForWire ? { taskPrompt: promptText(taskForWire) } : {}),
						};
					}
				}
				try {
					const parts = serializeMemoryV2DeliveryParts(finalSelection, after);
					pending.push(...parts);
					const group = parts[0]?.group;
					if (group && ctx.delivered) {
						const readAllowed = v2Prepared.result.allowed;
						const parallelOrders = recallCards.flatMap((card,index) => parallelCardKeys.has(parallelCardKey(card)) ? [index] : []);
						const previousDispatch = request.onDispatch;
						let localAttempt = 0;
						request.onDispatch = async (address, send, meta) => {
							await previousDispatch?.(address, send, meta);
							const attempt: SavedMemoryV2Attempt = {
								kind: 'memory-v2-attempt', after, group,
								requestId: meta?.requestId || `local:${ctx.task.id}:${after}`,
								attempt: meta?.attempt ?? localAttempt,
								send: Number.isSafeInteger(send) ? send : localAttempt,
							};
							// 使用这一份最终请求的回执和裁减结果，绝不从别的轮次或试组装补齐。
							try {
								attempt.audit = describeDispatch(finalSelection, readAllowed, memoryV2Steering.length, parallelOrders, request.messages, token => {
									const projection = v2ReceiptProjections.get(token);
									return newV2Receipts.find(item => item.token === token) ?? projection?.descriptor ?? projection?.saved;
								});
							} catch { /* 附加计数失败仍记录实际发送尝试。 */ }
							localAttempt += 1;
							// 写盘失败只标记无法确认，不抛错也不补发模型请求。
							await recordDeliveryAttempt(ctx.delivered, attempt);
						};
					}
				} catch { /* 交付缓存写入失败不阻断派发 */ }
			}
			if (memoryV2) {
				// 最终请求里的记忆工具回执必须是合法 JSON；按实际发出的卡片保存引用，不保存被裁掉的条目。
				const updatedReceipts = new Map<string, SavedMemoryV2Receipt>();
				const savedReceiptUpdates: SavedMemoryV2Receipt[] = [];
				for (const message of request.messages) {
					if (message.role !== 'tool' || (message.toolName !== 'SearchMemory' && message.toolName !== 'WriteMemory')) continue;
					const token = message.memoryV2Receipt?.token;
					if (!token) continue;
					const projection = v2ReceiptProjections.get(token);
					let parsed: unknown;
					try { parsed = JSON.parse(message.content); } catch { parsed = undefined; }
					if (message.toolName === 'SearchMemory') {
						if (!validateSearchResultShape(parsed)) {
							const safe = JSON.stringify(searchResult('stale', { gaps: ['结果已失效'] }));
							message.content = safe;
							if (projection) projection.content = safe;
							const index = newV2Receipts.findIndex(item => item.token === token);
							if (index >= 0) {
								const old = newV2Receipts[index]!;
								const descriptor: SavedMemoryV2Receipt = old.tool === 'SearchMemory'
									? { ...old, status: 'stale', items: [] } : old;
								newV2Receipts[index] = descriptor;
								updatedReceipts.set(token, descriptor);
								memoryV2.service.recordDeliveredReceipt(token, descriptor, safe);
							}
							continue;
						}
						const result = parsed as MemoryV2SearchResult;
						const index = newV2Receipts.findIndex(item => item.token === token);
						const descriptor = index >= 0 ? newV2Receipts[index]! : projection?.descriptor ?? projection?.saved;
						if (descriptor?.tool === 'SearchMemory') {
							const aliasOrder = result.status === 'ok' ? result.items.map(item => item.id) : [];
							const items = aliasOrder.map(alias => descriptor.items.find(item => item.alias === alias)).filter((item): item is NonNullable<typeof item> => Boolean(item));
							const changed = items.length !== descriptor.items.length || descriptor.status !== result.status || result.truncated;
							if (changed) {
								const truncated = Boolean(result.truncated || items.length !== descriptor.items.length);
								const next: SavedMemoryV2Receipt = {
									...descriptor, status: result.status, items,
									...(truncated ? { truncated: true } : {}),
								};
								updatedReceipts.set(token, next);
								if (index >= 0) newV2Receipts[index] = next;
								else savedReceiptUpdates.push(next);
								if (projection) {
									projection.content = message.content;
									projection.descriptor = next;
									projection.saved = next;
								}
								memoryV2.service.recordDeliveredReceipt(token, next, message.content);
							}
						}
					} else if (!validateWriteResultShape(parsed)) {
						message.content = JSON.stringify({ status: 'stale', id: null, v: null, undo: null, reason: 'stale' });
						if (projection) projection.content = message.content;
						const index = newV2Receipts.findIndex(item => item.token === token);
						if (index >= 0 && newV2Receipts[index]!.tool === 'WriteMemory') {
							const old = newV2Receipts[index]!;
							const descriptor: SavedMemoryV2Receipt = { ...old, status: 'stale', id: null, v: null, undo: null, reason: 'stale' };
							newV2Receipts[index] = descriptor;
							updatedReceipts.set(token, descriptor);
							memoryV2.service.recordDeliveredReceipt(token, descriptor, message.content);
						}
					} else {
						// 预览经本地确认后下一次请求实际发送 applied：把投影后的真实状态写回新的交付记录，原预览记录保持不动。
						const result = parsed as MemoryV2WriteResult;
						const projection = v2ReceiptProjections.get(token);
						const index = newV2Receipts.findIndex(item => item.token === token);
						const base = index >= 0 ? newV2Receipts[index] : projection?.saved?.tool === 'WriteMemory' ? projection.saved : projection?.descriptor?.tool === 'WriteMemory' ? projection.descriptor : undefined;
						if (base && base.tool === 'WriteMemory' && result.status === 'applied'
							&& (base.status !== result.status || base.id !== result.id || base.v !== result.v || base.undo !== result.undo || base.reason !== result.reason)) {
							const next: SavedMemoryV2Receipt = {
								...base, status: 'applied', id: result.id, v: result.v, undo: result.undo, reason: result.reason,
							};
							if (index >= 0) newV2Receipts[index] = next;
							else savedReceiptUpdates.push(next);
							updatedReceipts.set(token, next);
							if (projection) {
								projection.content = message.content;
								projection.descriptor = next;
								projection.saved = next;
							}
							memoryV2.service.recordDeliveredReceipt(token, next, message.content);
						} else if (projection?.saved && !projection.descriptor) {
							// 保持首次投影内容与快照一致。
							projection.descriptor = projection.saved;
						}
					}
				}
				for (const [token, descriptor] of updatedReceipts) {
					const projection = v2ReceiptProjections.get(token);
					if (projection) v2ReceiptProjections.set(token, { ...projection, descriptor });
				}
				const deliveredReceipts = [...newV2Receipts, ...savedReceiptUpdates.filter(item => !newV2Receipts.some(existing => existing.token === item.token))];
				if (deliveredReceipts.length && hosted && !detached) {
					try { pending.push(...serializeMemoryV2ReceiptParts(deliveredReceipts, after)); }
					catch { /* 引用记录失败按无缓存处理 */ }
				}
			}
			if (memoryV2Validation || v2ReceiptProjections.size || pages.size) {
				// 在连接确认、协议组装和请求记录完成后，传输器仍需对实际目的地和记忆引用做最后一次检查。
				const excerpts = request.messages.flatMap((message,index) => message.role==='tool'
					&& (message.memoryV2Receipt || message.toolName==='SearchMemory' || message.toolName==='WriteMemory'
						|| (message.toolCallId && pages.has(message.toolCallId)))
					? [{index, content:message.content, call:message.toolCallId, name:message.toolName}] : []);
				request.authorizeWire = async address => {
					const actual = URL.parse(address);
					if (!actual || actual.username || actual.password || actual.hash || address!==approvedWire || !ctx.permissions.canSendOutbound()) {
						throw new SkillAccessChangedError('传输前记忆接收方或外发权限已变化。');
					}
					await checkMemoryAccess(actual.origin+actual.pathname,undefined,undefined,actual.search);
					for (const {index,content,call,name} of excerpts) {
						const item = request.messages[index];
						if (item?.role!=='tool' || item.content!==content || item.toolCallId!==call || item.toolName!==name) {
							throw new SkillAccessChangedError('传输前记忆工具回执或调用配对已变化。');
						}
					}
				};
			}
			// 只执行实际清单及按顺序生效的原生增删事件中仍然声明的工具。
			const offered = new Set(request.tools.map(tool => tool.name));
			for (const message of request.messages) {
				for (const name of message.toolsRemoved ?? []) offered.delete(name);
				for (const tool of message.toolsAdded ?? []) offered.add(tool.name);
			}
			const executionAllowList = toolsUnavailable ? [] : [...offered].filter(name => !blockedToolNames.has(name));
			// 必须使用压缩、裁减和权限过滤后的回执。旧定义即使和新工具同名也不能沿用发现资格。
			const channelTargetAllowList = new Set<string>();
			if (executionAllowList.includes(deferredInvokeName)) {
				const discoveries = parseToolSearchMessages(request.messages, 0, messageAnchorKeys(request.messages));
				for (const { entries } of discoveries) {
					for (const entry of entries) {
						const name = entry.name as string;
						if (entry.direct === true || blockedToolNames.has(name)) continue;
						const page = JSON.stringify({ tools: [entry] });
						if (replayDeferredSearch(page, scene, ctx.mcpRun, allowed) === page) channelTargetAllowList.add(name);
					}
				}
			}
			request.toolExecutionAllowList = executionAllowList;
			ctx.toolAllowList = new Set(executionAllowList);
			ctx.channelTargetAllowList = channelTargetAllowList;
			if (toolsUnavailable) {
				request.tools = [];
				request.messages = request.messages.map(message => {
					if (!message.toolsAdded && !message.toolsRemoved) return message;
					const { toolsAdded: _added, toolsRemoved: _removed, ...rest } = message;
					return rest;
				});
				request.messages.push(promptMessage({ tag: 'reference-material',
					text: '本轮工具不可用：必要控制工具数量超过当前模型的工具声明上限。不要调用任何工具；请直接回答或说明限制。' }));
			}
			// 最终模型请求再兜底脱敏一次助手记忆调用参数与协议原始块。
			request.messages = request.messages.map(sanitizeMessageMemoryArgs);
			for(const [index,m] of request.messages.entries()) {
				if(m.role!=='tool'||m.toolName!=='Read'||!m.toolCallId||!pageMarker.test(m.content)) continue;
				const content=executionAllowList.includes('Read')?await projectPage(m.content):undefined;
				request.messages[index]={...m,content:content??'记忆页已失效，请重新读取。'};
				if(content&&inputBytes(request)<=maxBytes) {
					request.containsLocalEvidence=true;
					request.containsMemoryEvidence=true;
					pages.set(m.toolCallId,{marker:m.content,content});
				} else if(content) request.messages[index]={...m,content:'空间不足，请缩小 limit 后重读。'};
			}
			return request;
		},
	};
}

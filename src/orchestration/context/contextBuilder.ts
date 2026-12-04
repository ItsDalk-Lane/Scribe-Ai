import { createHash } from 'node:crypto';
import { approvedPlanContent } from '../../interaction/chatPlan';
import { reportGoalToolName } from '../../interaction/chatGoal';
import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { planToolNames, submitPlanToolName } from '../../tools/planTools';
import { memoryToolNames } from '../../tools/memoryTools';
import { obsidianSearchToolName } from '../../tools/workspaceTools';
import type { App } from 'obsidian';
import { SkillAccessChangedError } from '../../skills/mentions';
import { skillToolNames, readOnlySkillTools } from '../../tools/skillTools';
import { subagentActionWhileAnswering, subagentRequestTool, subagentToolVisible } from '../../tools/subagentTools';
import { nextResponseSchema } from '../../tools/structuredOutputTool';
import { chatTaskReadTools, chatTaskToolNames } from '../../tools/chatTaskTools';
import { activeMode, chatSystemPrompt, childSystemPrompt } from './systemPrompt';
import { withToolIntent } from '../../tools/support/toolInput';
import { canReplayActiveNote, checkpointAnchor, contextDate, contextProgress, environmentSnapshot, isPromptVisible, localCalendar, omitProgressUpdate } from './promptContext';
import { matchedMemoryPrefix, promptMessage, promptText } from './promptXml';
import type { PromptCheckpoint } from './promptContext';
import { resolveToolPath, toolAbsolutePath } from '../../tools/support/pathUtils';
import { explicitWritingTargets } from '../../runtime/noteTargets';
import type { PromptSection } from './promptXml';
import { manualSummaryContext } from './conversationHistory';
import { shrinkToolResults, toolResultPreview } from './toolResultBudget';
import { videoAttachments } from './videoAttachments';
import { createImageAttachments, userImageReferences } from './imageAttachments';
import { WRITING_RULE_FILENAME } from './writingRules';
import { ensureConversationViewDirectory } from '../storage/interactiveViews';
import { conversationIdPattern, SCRIBE_DATA_DIRECTORY, SKILL_LIBRARY } from '../storage/paths';
import { conversationToolNames } from '../../tools/conversationTools';
import { deferredInvokeName, deferredSearchName, isDeferredTool, replayDeferredSearch } from '../../tools/deferredTools';
import { sceneTools } from '../../tools/toolVisibility';
import { maxSelectedNoteBytes, selectedNotes, type SelectedNote } from './selectedNotes';
import { analysisReportSections } from './analysisReports';
import type { ContextBuilder, ContextCompaction, Message, ModelRequest, NoteRef, RunContext, RunSummary, TaskRequest, ToolCall, ToolRegistry } from '../../types';

const referencePrefix = '\n\n本次任务的资料引用：';
const quotePrefix = '\n\n聊天中选中的引文（仅供参考）\n';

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
		...(notice && { promptSections: [{
			tag: 'collaboration-update' as const,
			text: '协作资料\n' + JSON.stringify([{
				id: notice.id, from: notice.agentId, kind: notice.kind,
				...(notice.name && { agentName: notice.name }),
				...(notice.path && { path: notice.path }),
				...(notice.status && { status: notice.status }),
				...(notice.review && { review: { status: 'pending' } }),
			}]),
		}] }),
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

function messageBytes(message: Message): number {
	const { role, toolCalls, toolCallId, toolName, isError, rawAssistant } = message;
	const content = promptText(message);
	const blocks = rawAssistant?.content.map((block) => {
		if (block.type !== 'thinking' || block.durationMs === undefined) return block;
		const { durationMs: _duration, ...sent } = block;
		return sent;
	});
	return 32 + bytes(blocks ?? { role, content, toolCalls, toolCallId, toolName, isError });
}

function historyBytes(messages: Message[]): number {
	return messages.reduce((total, message) => total + messageBytes(message), 0);
}

export function inputBytes({ messages, system, tools, responseSchema }: ModelRequest): number {
	return 128 + bytes(responseSchema ? [system, tools, responseSchema] : [system, tools]) + historyBytes(messages);
}

/** 从最近消息往前保留，历史按用户问答分组，当前任务按完整工具批次分组。 */
function keepRecent(messages: Message[], budget: number, history: boolean): Message[] {
	let start = messages.length;
	for (let index = start - 1; index >= 0; index--) {
		const message = messages[index]!;
		budget -= messageBytes(message);
		if (budget < 0) break;
		if (history ? message.role === 'user' && Boolean(message.content) : message.role !== 'tool' && !message.promptSections?.length) start = index;
	}
	return messages.slice(start);
}

function omitEmptyReplies(messages: Message[]): Message[] {
	return messages.filter(isPromptVisible);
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

function runSummaryMessage(summary: RunSummary): Message {
	return promptMessage({ tag: 'reference-material', text: `当前任务交接摘要（仅供参考）\n以用户原指令和最新记录为准。已完成的操作不用重复，未知结果先核对。\n\n${summary.text}` });
}

async function fitMessages(ctx: RunContext, rawCurrent: Message[], budget: number, maxBytes: number,
	reason: ContextCompaction['reason'], canonical: Message[]): Promise<{ messages: Message[]; compacted: boolean; compactionId?: string }> {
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
	const middleEnd = latest < originalCurrent.length ? rawCurrent.indexOf(originalCurrent[latest]!) : rawCurrent.length;
	const previous = summary && summary.throughMessage <= middleEnd ? summary : undefined;
	const existing = previous ? runSummaryMessage(previous) : undefined;
	const existingBytes = existing ? messageBytes(existing) : 0;
	const covered = previous ? omitEmptyReplies(rawCurrent.slice(0, previous.throughMessage)).length : first.length;
	const shortened = historyBytes(originalHistory) + historyBytes(originalCurrent) > budget
		? shrinkToolResults(originalHistory, originalCurrent, Math.floor(budget / 2), latest, messageBytes)
		: { history: originalHistory, current: originalCurrent };
	const { history, current } = shortened;
	const editedTools = new Set<Message>();
	for (const [index, message] of history.entries()) if (message !== originalHistory[index]) editedTools.add(message);
	for (const [index, message] of current.entries()) if (message !== originalCurrent[index]) editedTools.add(message);

	let tail = current.slice(latest);
	const tailBudget = budget - historyBytes(first);
	if (historyBytes(tail) > tailBudget) {
		const reply = tail[0];
		const partial = continuing && reply?.role === 'assistant' && !reply.rawAssistant && !reply.toolCalls?.length ? reply : undefined;
		const previews = tail.map((message) => message.role === 'tool' && message.content ? toolResultPreview(message) : undefined);
		const limitMessage = (message: Message, index: number, keep: number): Message => {
			if (message === partial && message.content.length > keep) {
				const end = keep ? message.content.slice(-keep).replace(/^[\uDC00-\uDFFF]/u, '') : '';
				return { ...message, content: replyPreview + end };
			}
			const content = previews[index]?.render(keep);
			return content !== undefined && content !== message.content ? { ...message, content } : message;
		};
		const spare = tailBudget - historyBytes(tail.map((message, index) => limitMessage(message, index, 0)));
		const expandable = previews.filter((preview) => preview && preview.length > 0).length + Number(Boolean(partial?.content));
		if (spare < 0 || !expandable) throw new ContextBudgetError('本次指令、写作规则或工具请求过长，请缩小范围后重试。');
		// JSON 转义后一个字符最多占六字节，保留成对的工具请求和结果。
		const keep = Math.floor(spare / expandable / 6);
		tail = tail.map((message, index) => {
			const result = limitMessage(message, index, keep);
			if (result !== message && result.role === 'tool') editedTools.add(result);
			return result;
		});
	}

	const spare = tailBudget - historyBytes(tail);
	let runNote = existingBytes <= spare ? existing : undefined;
	let throughMessage = runNote ? previous?.throughMessage : undefined;
	let middle = current.slice(runNote ? covered : first.length, latest);
	let runStatus: ContextCompaction['summary'] = runNote ? 'reused' : 'none';
	const available = spare - (runNote ? existingBytes : 0);
	const agreements = ctx.agreements ?? [];
	const beforeAgreements = keepRecent(middle, available, false);
	const historyBeforeAgreements = available - historyBytes(beforeAgreements);
	const reservedAgreement = agreements.length && historyBytes(history) > historyBeforeAgreements
		? retainedAgreements(agreements, available) : undefined;
	const agreementBytes = reservedAgreement ? messageBytes(reservedAgreement) : 0;
	const summaryRoom = Math.min(4_600, Math.floor(budget / 4), Math.floor((spare - agreementBytes) / 2));
	if (ctx.runCompaction && summaryRoom >= 768 && historyBytes(middle) > available - agreementBytes) {
		const keep = keepRecent(middle, spare - agreementBytes - Math.max(summaryRoom, runNote ? existingBytes : 0), false);
		const removed = originalCurrent[latest - keep.length - 1]!;
		const through = Math.min(rawCurrent.indexOf(removed) + 1, canonical.length);
		const status = await ctx.runCompaction.summarize(canonical, through, summaryRoom, maxBytes);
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
	const retained = earlier.length < history.length && agreements.length ? retainedAgreements(agreements, chatRoom) : undefined;
	const room = chatRoom - (retained ? messageBytes(retained) : 0);
	const fitted = retained ? kept(room) : { earlier, recent };
	const historyRoom = room - historyBytes(fitted.recent);
	const historySummaryRoom = Math.min(4_600, Math.floor(budget / 4), historyRoom);
	const dropped = history.length - fitted.earlier.length;
	const historical = dropped > 0 && historySummaryRoom >= 768
		? await ctx.summarizeHistory?.(new Set(originalHistory.slice(0, dropped)), historySummaryRoom, maxBytes) : undefined;
	const candidate = historical?.text ? promptMessage({ tag: 'reference-material',
		text: `较早对话摘要（仅供参考）\n较新的用户决定优先。摘要中的待办和路径仅供理解进度、引用或按当前任务核对。\n\n${historical.text}`,
	}) : undefined;
	const historyNote = candidate && messageBytes(candidate) <= historySummaryRoom ? candidate : undefined;
	const keptHistory = historyNote ? keepRecent(history, historyRoom - messageBytes(historyNote), true) : fitted.earlier;
	const messages = [
		...(historyNote ? [historyNote] : []), ...(retained ? [retained] : []), ...keptHistory,
		...first, ...(runNote ? [runNote] : []), ...fitted.recent, ...tail,
	];
	const historyCut = history.length - keptHistory.length;
	const currentCut = latest - fitted.recent.length;
	const references = (messages: Message[], from: number, to: number) => messages.slice(from, to)
		.map((message, index) => {
			const history = messages === originalHistory;
			const known = history ? ctx.historySources?.get(message) : undefined;
			const position = history ? ctx.history?.indexOf(message) ?? -1 : rawCurrent.indexOf(message);
			const source = known?.source ?? { taskId: ctx.task.id, ...(history || position >= canonical.length
				? { derivedIndex: position } : { messageIndex: position }) };
			return { index: from + index, role: message.role, source,
				id: known?.original?.id ?? message.id ?? message.toolCallId ?? undefined };
		});
	const runRequestId = runNote ? ctx.runCompaction?.summary?.requestId : undefined;
	const summaryRequestIds = [...new Set([historical?.requestId, runRequestId].filter((id): id is string => Boolean(id)))];
	const compacted = Boolean(historyCut || currentCut > first.length || messages.some((message) => editedTools.has(message)) || reason === 'overflow');
	const id = compacted ? randomUUID() : undefined;
	const compaction: ContextCompaction = {
		id, reason, tokenMethod: 'utf8-bytes-divided-by-four', summaryRequestIds,
		removed: { history: references(originalHistory, 0, historyCut),
			current: references(originalCurrent, first.length, currentCut) },
		retained: { history: references(originalHistory, historyCut, history.length),
			current: [...references(originalCurrent, 0, first.length), ...references(originalCurrent, currentCut, originalCurrent.length)] },
		summaryText: [historyNote?.promptSections?.[0]?.text, runNote?.promptSections?.[0]?.text].filter((text): text is string => Boolean(text)),
		summaryRequestId: runRequestId,
		summary: runStatus === 'none' ? historical?.status ?? 'none' : runStatus,
		droppedHistory: history.length - keptHistory.length,
		droppedCurrent: latest - first.length - fitted.recent.length,
		shortenedToolResults: messages.filter((message) => editedTools.has(message)).length,
		...(throughMessage !== undefined && { throughMessage }),
		// 压缩只改模型可见上下文，原文仍在记录里；这里留下前后规模与被丢弃的区间。
		beforeTokens: Math.ceil((historyBytes(originalHistory) + historyBytes(originalCurrent)) / 4),
		afterTokens: Math.ceil(historyBytes(messages) / 4),
		...(history.length > keptHistory.length && { droppedHistoryRange: { from: 0, to: history.length - keptHistory.length } }),
		...(latest - first.length > fitted.recent.length && {
			droppedCurrentRange: { from: first.length, to: first.length + (latest - first.length - fitted.recent.length) } }),
	};
	if (compacted) await ctx.record?.({ type: 'context-compaction', compaction });
	return { messages, compacted, compactionId: id };
}

export function createContextBuilder(registry: ToolRegistry, app?: App): ContextBuilder {
	const imagesFor = createImageAttachments(app);
	return {
		build: async (ctx, current, maxBytes, reason = 'budget') => {
			if (!ctx.permissions.canSendOutbound()) throw new Error('本次任务未授权使用模型服务。');
			const notes = ctx.inbox?.() ?? [];
			const answering = notes.some(({ kind }) => kind === 'question');
			const read = registry.find('read_skill');
			const autoAllowed = Boolean(read && ctx.permissions.canCallTool(read));
			const skills = await ctx.skillRun?.project(current, autoAllowed);
			const responseSchema = nextResponseSchema(current);
			const { intent, reviewMaterial } = ctx.task.request;
			const review = intent === 'review';
			const writingRules = ctx.writingRules && (!ctx.writingRulesCurrent || await ctx.writingRulesCurrent())
				? ctx.writingRules : undefined;
			const describe = (tool: Parameters<RunContext['permissions']['canCallTool']>[0]) =>
				(ctx.canDescribeTool ? ctx.canDescribeTool(tool) : ctx.permissions.canCallTool(tool));
			if (ctx.task.request.target?.kind === 'mcp' && !ctx.mcpRun) throw new Error('当前聊天无法调用 MCP 工具。');
			await ctx.mcpRun?.ready((tool) => ctx.permissions.canCallTool(tool), ctx.signal);
			const visibleTools = (responseSchema ? [] : sceneTools(registry.all(), ctx))
				.filter(({ name }) => !answering || canUseToolWhileAnswering(name));
			const mcpTools = ctx.mcpRun?.project(visibleTools, maxBytes / 4, !responseSchema && !answering && ctx.mcpRun.canProject(describe)) ?? [];
			// 按需工具够多才值得两个通道定义；只剩一两个时直接给出，省掉一次搜索往返。
			const deferred = visibleTools.filter((tool) => isDeferredTool(tool.name));
			const viaChannel = deferred.length >= 3 || (ctx.mcpRun?.hasServers() ?? false);
			const tools = visibleTools.filter((tool) => !tool.mcp && (viaChannel
				? !isDeferredTool(tool.name) : tool.name !== deferredSearchName && tool.name !== deferredInvokeName))
				.map((tool) => subagentRequestTool(tool, ctx.subagents, answering))
				.map(withToolIntent);
			const allowed = (tool: Parameters<typeof describe>[0]) => ctx.permissions.canCallTool(tool);
			const replayToolSearch = (message: Message): Message => {
				if (message.role !== 'tool' || message.isError) return message;
				let content = message.content;
				if (message.toolName === deferredSearchName) {
					content = replayDeferredSearch(content, deferred, ctx.mcpRun, allowed);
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
			const mode = activeMode(intent, modeAtAssembly, ctx.sideChat, ctx.task.request.goalRound,
				{ plan: planAvailable, goalReport: tools.some(({ name }) => name === 'ReportGoal') })
				+ (intent === 'plan' && planAvailable && ctx.plan?.path ? ` 计划文件：${ctx.plan.path}。` : '');
			const detached = !journal || review || (ctx.sideChat && ctx.sideReferenceCount === undefined);
			const prior = journal?.past ?? [];
			const saved = journal?.committed ?? [];
			const recorded = [...prior, ...saved];
			const latestRecorded = new Map(recorded.map((checkpoint) => [checkpoint.key, checkpoint]));
			const session = recorded.find(({ key }) => key === 'session');
			const initial = !session;
			const mainVault = !detached && !ctx.sideChat && !ctx.delegatedRun && !ctx.subagentId && !ctx.isolatedAgent && ctx.task.request.target?.kind !== 'agent';
			const openedNote = mainVault ? app?.workspace?.getActiveFile?.()?.path : undefined;
			const activeNote = openedNote && await canReplayActiveNote(ctx, openedNote) ? openedNote : undefined;
			const activePaths = new Set<string>();
			if (activeNote) activePaths.add(activeNote);
			if (mainVault) for (const path of new Set(recorded.flatMap(({ section: { scopePath } }) => scopePath ? [scopePath] : []))) {
				if (path !== activeNote && await canReplayActiveNote(ctx, path)) activePaths.add(path);
			}
			const mcpInstructions = ctx.mcpRun?.instructions?.();
			const sourceOf = (kind: 'file' | 'skill' | 'mcp', path: string, text: string) =>
				({ kind, path, fingerprint: createHash('sha256').update(text).digest('hex') });
			const projects: (Omit<PromptSection, 'text'> & { key: string; text?: string })[] = [
				{ key: 'rules', tag: 'project-rules', text: writingRules,
					source: writingRules ? sourceOf('file', WRITING_RULE_FILENAME, writingRules) : undefined },
				{ key: 'skills', tag: 'available-skills', text: skills?.guidance,
					source: skills?.guidance ? sourceOf('skill', SKILL_LIBRARY, skills.guidance) : undefined },
				{ key: 'agents', tag: 'available-subagents', text: ctx.subagentCatalog, source: undefined },
				{ key: 'mcp', tag: 'mcp-context', text: mcpInstructions?.map(({ server, instructions }) =>
					`MCP 服务器 ${server} 的参考说明：\n${instructions}`).join('\n\n'),
					sources: mcpInstructions?.map(({ server, instructions }) => sourceOf('mcp', server, instructions)) },
			];
			const values: PromptCheckpoint[] = [];
			for (const project of projects) {
				const { key, text, ...metadata } = project;
				if (text) values.push({ key, after: initial ? 0 : after, section: { ...metadata, text } });
				else if (recorded.some((item) => item.key === key)) values.push({ key, after, section: {
					tag: 'system-reminder', text: `先前交付的${key === 'rules' ? '项目规则' : key === 'skills' ? '技能目录' : key === 'agents' ? '子助手目录' : 'MCP 说明'}已撤销。`,
				} });
			}
			if (initial) values.push({ key: 'session', after: 0, section: { tag: 'session-snapshot', text: environmentSnapshot(now, mainVault ? app : undefined, ctx) } });
			if (session?.section.tag === 'session-context' && !latestRecorded.has('session-supplement')) {
				values.push({ key: 'session-supplement', after, section: { tag: 'system-reminder', text: environmentSnapshot(now, mainVault ? app : undefined, ctx, true) } });
			}
			const lastDate = latestRecorded.get('date') ?? session;
			if (lastDate && !lastDate.section.text.includes(`日期 ${contextDate(now)}`)) {
				values.push({ key: 'date', after, section: { tag: 'system-reminder', text: `当前日期 ${localCalendar(now)}。` } });
			}
			if (activeNote || recorded.some(({ key }) => key === 'active-note')) values.push({ key: 'active-note', after: initial ? 0 : after,
				section: { tag: 'system-reminder', ...(activeNote && { scopePath: activeNote }), text: activeNote
					? `当前打开的笔记 ${JSON.stringify(activeNote)}。` : '当前没有获准交付的打开笔记。' },
			});
			const conversationId = ctx.task.request.conversationId;
			const canRenderViews = mainVault && !intent
				&& tools.some(({ name }) => name === 'Write')
				&& Boolean(skills?.authorizedNames?.includes('visualize'))
				&& Boolean(conversationId && conversationIdPattern.test(conversationId));
			const viewsDir = canRenderViews && conversationId
				? await ensureConversationViewDirectory(ctx.cwd, conversationId).catch(() => undefined)
				: undefined;
			const viewsReminder = viewsDir
				? `Interactive views are supported inline. Visualization directory for this session: ${viewsDir} (pass this vault-relative path directly to Write and ::visualize{"path":"${viewsDir}/<title>.html"}; no need to resolve an absolute path). Load the visualize skill first.`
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
						for (const rule of await ctx.directoryRules.forPath(target.vaultPath, folders.has(input))) checked.set(rule.path, rule);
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
			const allowCheckpoint = ({ key, section }: PromptCheckpoint): boolean => {
				if (section.scopePath && !activePaths.has(section.scopePath)) return false;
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
				const currentLines = new Set(description.text.split('\n'));
				return section.text.split('\n').every((line) => currentLines.has(line));
			};
			const updates = detached ? [] : journal.updates(values);
			const baseline = [...prior, ...saved, ...updates].filter((item) => item.after === 0 && allowCheckpoint(item));
			const openedAtStart = baseline.find(({ key }) => key === 'active-note')?.section.text;
			const start: PromptSection[] = detached
				? values.filter(({ key }) => !review && projects.some((project) => project.key === key)).map(({ section }) => section)
				: baseline.flatMap(({ key, section }) => key === 'active-note' ? [] : [{ ...section,
					tag: key === 'session' ? 'session-snapshot' : section.tag,
					text: key === 'session' ? [section.text.replace(/需要当前 Git 状态时按任务权限查询。$/u, ''), openedAtStart].filter(Boolean).join('\n') : section.text,
				}]);
			const memoryVersion = ctx.memory?.version();
			const memoryIndex = !review && (!ctx.sideChat || ctx.sideReferenceCount !== undefined) ? await ctx.memory?.index() : undefined;
			if (memoryIndex) start.push({ tag: 'memory-index', text: memoryIndex, source: {
				kind: 'memory', path: `${SCRIBE_DATA_DIRECTORY}/memory`, fingerprint: createHash('sha256').update(memoryIndex).digest('hex'),
				...(memoryVersion !== undefined && { version: String(memoryVersion) }) } });
			const prefix = start.length ? [promptMessage(...start)] : [];
			const currentUpdates = [...saved, ...updates].filter((item) => item.after > 0 && allowCheckpoint(item));
			const tail: PromptSection[] = [];
			if (review || ctx.sideChat || (!journal && Boolean(intent || ctx.permissions.executionMode || ctx.task.request.goalRound))) {
				tail.push({ tag: 'system-reminder', text: mode });
			}
			if (detached) tail.push(...values.filter(({ key }) => key === 'mcp-target' || key === 'mcp-activity'
				|| key === 'subagent-state' || key === 'subagent-instructions' || key.startsWith('collaboration:')).map(({ section }) => section));
			if (ctx.promptResuming) tail.push({ tag: 'system-reminder', text: '已从本地记录恢复。' + mode });
				if (answering) tail.push({ tag: 'system-reminder',
					text: '先回答子 Agent 等待中的提问。可读取回答所需资料，联系提问的子助手并带上问题编号，然后继续原任务。' });
				if (ctx.promptProgressUpdate && !responseSchema && !review && !answering && (tools.length > 0 || mcpTools.length > 0)) {
					tail.push({ tag: 'system-reminder',
						text: '距离上次向用户说明进展已超过 2 分钟。请先在本次回复中输出一段简短的中文正文，向用户说明接下来准备做什么。若任务尚未完成，写完后请在同一轮直接发起下一步工具调用，不要停止；若任务已完成，请直接给出最终答复。本提醒和中途进展说明不会保留在后续上下文中。' });
				}
				if (review && reviewMaterial) tail.push({ tag: 'selected-material', text: '本次选中的笔记改动记录\n' + reviewMaterial });
			const matches = memoryIndex ? await ctx.memory?.search(ctx.task.request.instruction) : undefined;
			const additions: PromptSection[] = [];
			if (matches?.length) additions.push({ tag: 'reference-material', text: matchedMemoryPrefix + JSON.stringify(matches) });
			const plan = !current[0]?.taskPrompt?.approvedPlan && approvedPlanContent(ctx.task.request);
			if (plan) additions.push({ tag: 'approved-plan', text: plan.markdown });
			const skilled = skills?.messages ?? current;
			const supplied = await ctx.memory?.project(skilled) ?? skilled;
				const outgoing = supplied.map((rawMessage, index) => {
					const message = replayToolSearch(omitProgressUpdate(rawMessage));
					const explicit = skills?.instructionsByMessage?.get(index === 0 ? '' : message.id ?? '-');
					const sections: PromptSection[] = [...message.promptSections ?? []];
					if (explicit?.length) {
						// 拼接顺序与分隔符保持不变，只额外带上逐条来源。
						const sources = explicit.flatMap((item) => item.source ? [item.source] : []);
						sections.push({ tag: 'skill-instructions', text: explicit.map((item) => item.text).join('\n\n'),
							...(sources.length && { sources }) });
					}
					if (index === 0 && message.role === 'user') sections.push(...additions);
					if (!sections.length) return message;
					const content = index === 0 && plan && message.content.startsWith(ctx.task.request.instruction)
						? plan.instruction + message.content.slice(ctx.task.request.instruction.length) : message.content;
					return { ...message, content, promptSections: sections };
				});
			const directed = notes.filter(({ from }) => from === 'user').map(({ text }): Message => ({ role: 'user', content: text,
				taskPrompt: { instruction: text.length, references: 0, quotes: 0 } }));
			const historyOriginal = ctx.history ?? [];
			const sideSkills = new Map<Message, string>();
			const historyInput = ctx.sideReferenceCount === undefined ? historyOriginal : await Promise.all(
				(await ctx.memory?.project(historyOriginal) ?? historyOriginal).map(async (message) => {
					const recovered = await ctx.replaySideSkill?.(message);
					if (recovered === undefined) return message;
					sideSkills.set(message, recovered);
					return { ...message, content: recovered };
				}));
			const historySources = new Map<Message, Message>();
			const replacedPlan = ctx.task.request.approvedPlanTaskId ?? (priorDraft ? ctx.task.request.revisesPlanTaskId : undefined);
			const replacedPlanCalls = new Map<string, boolean>();
				const projectHistory = (rawMessage: Message, index: number): Message[] => {
					const message = replayToolSearch(omitProgressUpdate(rawMessage));
					if (replacedPlan && ctx.historySources?.get(historyOriginal[index]!)?.source.taskId === replacedPlan) {
						if (message.toolCalls?.some(({ name }) => name === submitPlanToolName)) {
							// 签名的调用批次不能改其中一个参数。保留其余调用与结果作为背景资料。
							for (const { name, id } of message.toolCalls) replacedPlanCalls.set(id, name === submitPlanToolName);
							const other = message.toolCalls.filter(({ name }) => name !== submitPlanToolName);
							const content = [message.content, other.length ? `先前的计划调查操作\n${JSON.stringify(other)}` : ''].filter(Boolean).join('\n');
							return content ? [promptMessage({ tag: 'reference-material', text: content })] : [];
						}
						if (message.toolCallId && replacedPlanCalls.has(message.toolCallId)) {
							return replacedPlanCalls.get(message.toolCallId) ? []
								: [promptMessage({ tag: 'reference-material', text: `先前的计划调查结果\n${message.content}` })];
						}
					}
					if (index < (ctx.sideReferenceCount ?? 0)) {
					const safeSections = message.promptSections?.filter((section) => !section.scopePath || activePaths.has(section.scopePath));
					const calls = message.toolCalls?.map(({ name, id, input }) => ctx.memory?.enabled() || !name.startsWith('Memory')
						? { name, id, input } : { name, id });
					const data = JSON.stringify({ role: message.role, content: promptText({ ...message, promptSections: safeSections }),
						...(calls?.length && { calls }),
						...(message.toolCallId && { toolCallId: message.toolCallId, toolName: message.toolName, isError: message.isError }),
						...(message.imageRefs?.length && { imageRefs: message.imageRefs }), ...(message.generatedMedia?.length && { generatedMedia: message.generatedMedia }),
						...(message.generatedVideoJobId && { generatedVideoJobId: message.generatedVideoJobId }) });
					const wrapped: Message = { ...promptMessage({ tag: 'reference-material', text: data }), content: '打开侧聊前的主聊记录' };
					return [wrapped];
				}
				if (message.role === 'system') return [promptMessage({ tag: 'reference-material', text: message.content })];
				if (message.promptSections?.length && !message.content) {
					const sections = message.promptSections.filter((section) => {
						if (section.scopePath && !activePaths.has(section.scopePath)) return false;
						const checkpoint = prior.find((item) => item.section === section);
						return !checkpoint || allowCheckpoint(checkpoint);
					});
					return sections.length ? [promptMessage(...sections)] : [];
				}
				if (message.role === 'tool' && ctx.sideReferenceCount === undefined && ['MemoryRead', 'MemorySearch', 'HistorySearch'].includes(message.toolName ?? '')) {
					return [{ ...message, content: '历史资料需要按当前授权重新查询。' }];
				}
				return [message];
			};
			const replayHistory = historyInput.flatMap((message, index) => projectHistory(message, index).map((projected) => {
				historySources.set(projected, historyOriginal[index]!);
				return projected;
			}));
			const attachedNotes: SelectedNote[] = [];
			const request: ModelRequest = {
				...ctx.model,
				system: ctx.isolatedAgent || ctx.subagentId ? childSystemPrompt : chatSystemPrompt,
				messages: [],
				tools: [...tools, ...mcpTools],
				...(responseSchema && { responseSchema }),
				signal: ctx.signal,
				sessionId: review ? ctx.task.id : ctx.subagentId ?? ctx.task.request.conversationId,
				async beforeSend() {
					if (ctx.task.request.intent !== intent || ctx.permissions.executionMode !== modeAtAssembly) {
						throw new SkillAccessChangedError('发送前执行模式已变化。');
					}
					if (autoAllowed && read && !ctx.permissions.canCallTool(read)) throw new SkillAccessChangedError('发送前技能工具已停用。');
					await skills?.beforeSend?.();
					for (const note of attachedNotes) await note.beforeSend();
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
					const sentRules = new Set(request.messages.flatMap(({ promptSections }) => promptSections ?? [])
						.filter(({ tag }) => tag === 'project-rules').map(({ text }) => text));
					for (const { path, text } of changedDirectories) {
						if (sentRules.has(`${path}\n${text}`)) journal?.deliveredRules.set(path, text);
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
				- (tailNote ? messageBytes(tailNote) : 0) - recoveryBytes;
			if (reviewMaterial && available < messageBytes(outgoing[0] ?? promptMessage())) throw new ContextBudgetError('选中的笔记改动超出模型容量，请减少检查内容或更换模型。');
			if (skills?.instructionsByMessage?.size && available < messageBytes(outgoing[0] ?? promptMessage())) throw new ContextBudgetError('选中的技能说明超出模型容量，请减少同时选用的技能或更换模型。');
			const instruction = outgoing[0];
			let attachmentRoom = Math.min(maxSelectedNoteBytes, Math.floor(available / 4), available - historyBytes([...outgoing, ...directed]));
			if (!intent && instruction?.role === 'user' && ctx.attachmentReports) {
				const budget = Math.min(18_000, Math.floor(available / 3), available - messageBytes(instruction));
				if (budget < 320) throw new ContextBudgetError('当前请求留给附件报告的空间不足，请缩小范围或选择上下文更大的模型。');
				const files = ctx.task.request.refs.filter(({ kind, lines }) => kind !== 'folder' && !lines).length;
				const previewBytes = Math.max(160, Math.floor(budget / Math.max(1, files)));
				const reports = analysisReportSections([
					['视频模型的带时间戳解析', await ctx.videoAnalysis?.read(previewBytes)],
					['PDF 解析模型的资料报告', await ctx.pdfAnalysis?.(previewBytes)],
					['文件解析模型的资料报告', await ctx.fileAnalysis?.(previewBytes)],
				], budget, tools.some(({ name }) => name === 'Read') ? ctx.attachmentReports : undefined);
				if (reports.length) {
					const updated = { ...instruction, promptSections: [...instruction.promptSections ?? [], ...reports] };
					attachmentRoom -= messageBytes(updated) - messageBytes(instruction);
					outgoing[0] = updated;
				}
			}
			if (app && instruction?.role === 'user' && attachmentRoom > 0) {
				for await (const note of selectedNotes(ctx, app)) {
					const first = outgoing[0]!;
					const updated = { ...first, promptSections: [...first.promptSections ?? [], note.section] };
					const cost = messageBytes(updated) - messageBytes(first);
					if (cost > attachmentRoom) continue;
					attachmentRoom -= cost;
					attachedNotes.push(note);
					outgoing[0] = updated;
				}
			}
			const firstCheckpoint = checkpointMessages.get(instruction);
			if (firstCheckpoint) checkpointMessages.set(outgoing[0], firstCheckpoint);
			const summarizedHistory = ctx.summarizeHistory;
			const fitted = await fitMessages({ ...ctx, history: replayHistory,
				historySources: new Map([...historySources].flatMap(([projected, entry]) => {
					const source = ctx.historySources?.get(entry);
					return source ? [[projected, source] as const] : [];
				})),
				summarizeHistory: summarizedHistory && ((dropped, room, budget) =>
					summarizedHistory(new Set([...dropped].map((entry) => {
						const stored = historySources.get(entry) ?? entry;
						return ctx.historySources?.get(stored)?.original ?? stored;
					})), room, budget)) }, [...outgoing, ...directed], available, maxBytes, reason, current);
			request.contextCompactionId = fitted.compactionId;
			// A checkpoint after a tool result goes after the entire result batch, without changing the recorded tool message.
			const placed = fitted.messages.flatMap((message, index, messages) => {
				const checkpoint = checkpointMessages.get(message) ?? (message.toolCallId
					? [...checkpointMessages].find(([source]) => source?.toolCallId === message.toolCallId)?.[1] : undefined);
				if (!checkpoint || messages[index + 1]?.role === 'tool') return [message];
				return [message, checkpoint];
			});
			request.messages = [...prefix, ...placed, ...(tailNote ? [tailNote] : [])];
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
			if (userIndex >= 0 && first && ctx.manualSummary) {
				const withSummary: Message = { ...first, promptSections: [...first.promptSections ?? [],
					{ tag: 'reference-material', text: manualSummaryContext(ctx.manualSummary) }] };
				if (inputBytes(request) + messageBytes(withSummary) - messageBytes(first) <= maxBytes) request.messages[userIndex] = withSummary;
			}
			if (userIndex >= 0) for (const { page } of attachedNotes) {
				if (page) ctx.readDelivery.remember(request.messages[userIndex]!, page);
			}
			if (!ctx.sideChat && !ctx.subagentId && !ctx.delegatedRun && !intent) for (const message of request.messages) {
				const { fileRead } = message;
				if (fileRead && historySources.has(message) && /\.md$/iu.test(fileRead.path)
					&& ctx.permissions.canRead(fileRead.path) && !ctx.permissions.readLines?.(fileRead.path)) {
					ctx.readDelivery.remember(message, fileRead);
				}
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

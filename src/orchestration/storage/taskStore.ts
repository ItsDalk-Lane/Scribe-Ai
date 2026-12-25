import { removeLegacyProjectDefaults } from './legacyProjectDefaults';
import { upgradeLegacyPiReply } from '../../communication/piConversation';
import { rememberAudit, restoreInterruptedDraft } from './interruptedAudit';
import { isPromptCheckpoint } from '../context/promptContext';
import { isSavedToolWindow } from '../../tools/toolWindow';
import { isSavedContextDelivery } from '../context/contextDelivery';
import { isSavedPrefixDiagnostic, type SavedPrefixBaseline } from '../../communication/prefixStability';
import { isSavedCacheWarmingEvent, type SavedCacheWarmingEvent } from '../../communication/cacheWarmer';
import { isContextBreakdown } from '../../contextMetrics';
import { Buffer } from 'node:buffer';
import { MAX_REVIEW_MATERIAL_BYTES } from '../../constants';
import type { ConversationEntry, ConversationSnapshot, MainConversationEntry, Message, ModelRequestSnapshot, QueuedMessage, RecordVisibility, SavedRun, SavedSubagentEntry, SessionHeader, TaskRequest } from '../../types';
import { SAVED_SHELL_JOB_LIMIT } from '../../tools/external/shellJobs';
import type { SavedShellJob } from '../../tools/external/shellJobs';
import { assistantMessageId } from '../../runtime/runState';
import { isThinkingLevel } from '../settings/thinking';
import { createSubagentRecordIndex } from './subagentRecords';
import { validNoteChange } from '../../tools/support/noteChange';
import { changesForMessages, validFileDiff } from '../../fileDiff';
import { validCommandScope } from '../../tools/support/commandApproval';
import { toolCompletionIssues, toolImpacts } from '../../types';
import { validWorkspace } from '../workspace';
import { isCachedImagePath, isFileBackupPath, isGeneratedMediaRef, isGeneratedVideoJobId } from './paths';
import { isChatTaskEvent } from './chatTasks';

function record(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function text(value: unknown): value is string {
	return typeof value === 'string';
}

function count(value: unknown): value is number {
	return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function reportKeys(value: unknown): boolean {
	return value === undefined || (Array.isArray(value) && value.length > 0
		&& value.every((key: unknown) => text(key) && /^[a-f0-9]{64}$/u.test(key)));
}

function duration(value: unknown): value is number {
	return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function modelMetrics(value: unknown): boolean {
	return record(value) && count(value.endedAt) && duration(value.modelMs)
		&& (value.firstDeltaMs === undefined || duration(value.firstDeltaMs))
		&& (value.decodeMs === undefined || duration(value.decodeMs))
		&& (value.contextWindow === undefined || count(value.contextWindow))
		&& (value.contextBreakdown === undefined || isContextBreakdown(value.contextBreakdown));
}

function call(value: unknown): boolean {
	return record(value) && text(value.id) && text(value.name);
}

function thinkingBlock(block: Record<string, unknown>): boolean {
	return block.type === 'thinking' && text(block.thinking) && (block.durationMs === undefined || count(block.durationMs));
}

function retryBlock(value: unknown): boolean {
	return record(value) && count(value.contentIndex)
		&& (value.type === 'text' ? text(value.text) : thinkingBlock(value));
}

function reportedUsage(value: unknown): boolean {
	return record(value) && ['prompt', 'input', 'cacheRead', 'cacheWrite', 'output', 'total', 'videoInput']
		.every((key) => value[key] === undefined || count(value[key]));
}
function estimatedUsage(value: unknown): boolean {
	return record(value) && ['prompt', 'output', 'total'].every((key) => value[key] === undefined || count(value[key]));
}

const replyStopReasons = new Set<unknown>(['end', 'limit', 'tool-calls', 'pending', 'aborted', 'error', 'deferred']);

function rawAssistant(value: unknown): boolean {
	return record(value) && value.version === 1 && text(value.protocol) && text(value.provider) && text(value.model)
		&& replyStopReasons.has(value.stopReason) && count(value.timestamp) && record(value.usage) && Array.isArray(value.content)
		&& value.content.every((block: unknown) => record(block) && (
			(block.type === 'text' && text(block.text))
			|| thinkingBlock(block)
			|| (block.type === 'toolCall' && call(block) && record(block.input))
		));
}

const roles = new Set<unknown>(['system', 'user', 'assistant', 'tool']);
const shellStatuses = new Set<unknown>(['success', 'failed', 'timed-out', 'stopped', 'start-failed']);
const approvalReviewStatuses = new Set<unknown>(['approved', 'denied', 'incomplete']);
const shellJobId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const shellJobContentLimit = 30_000;
export const SAVED_SHELL_JOBS_FILE_LIMIT = SAVED_SHELL_JOB_LIMIT * (shellJobContentLimit * 7 + 512) + 256;

export function isSavedShellJob(value: unknown): value is SavedShellJob {
	return record(value) && text(value.id) && shellJobId.test(value.id)
		&& (value.subagentId === undefined || identifier(value.subagentId))
		&& (value.name === 'Bash' || value.name === 'PowerShell') && shellStatuses.has(value.status)
		&& (value.unread === undefined || value.unread === true)
		&& text(value.content) && value.content.length <= shellJobContentLimit
		&& (value.command === undefined || (text(value.command) && value.command.length <= shellJobContentLimit))
		&& (value.startedAt === undefined || count(value.startedAt))
		&& (value.finishedAt === undefined || count(value.finishedAt))
		&& (value.exitCode === undefined || value.exitCode === null
			|| (typeof value.exitCode === 'number' && Number.isSafeInteger(value.exitCode)))
		&& (value.execution === undefined || executionFacts(value.execution));
}

export function parseSavedShellJobs(content: string, conversationId: string): SavedShellJob[] {
	try {
		const value: unknown = JSON.parse(content);
		if (!record(value) || value.conversationId !== conversationId || !Array.isArray(value.jobs)
			|| value.jobs.length > SAVED_SHELL_JOB_LIMIT || !value.jobs.every(isSavedShellJob)
			|| new Set(value.jobs.map(({ id }) => id)).size !== value.jobs.length) throw new Error('后台任务记录格式无效。');
		return value.jobs;
	} catch (cause) {
		throw Object.assign(new Error('无法读取已保存的后台任务。'), { cause });
	}
}
const terminalStates = new Set<unknown>(['done', 'file-changes-done', 'partial', 'failed', 'cancelled', 'limit', 'interrupted']);
const runStates = new Set<unknown>([...terminalStates, 'idle', 'running', 'awaiting-approval']);
const phases = new Set<unknown>(['starting', 'model', 'tool', 'approval', 'tool-result', 'mailbox']);

function subagentActivity(value: unknown): boolean {
	return record(value) && identifier(value.id) && identifier(value.agentId) && identifier(value.agentName)
		&& (value.kind === 'result' || value.kind === 'instruction' || value.kind === 'question')
		&& (value.review === undefined || value.review === 'pending');
}

function validSkillMentions(value: unknown): boolean {
	return value === undefined || (Array.isArray(value) && value.every((item: unknown) => record(item)
		&& text(item.id) && text(item.name) && (item.sourceLabel === undefined || text(item.sourceLabel)) && count(item.start) && count(item.end) && Number(item.end) > Number(item.start)));
}

function validSkillScope(value: unknown): boolean {
	return value === undefined || (Array.isArray(value) && value.every(text));
}

function validReadPage(page: unknown): boolean {
	return record(page) && text(page.path) && text(page.fingerprint) && /^[a-f0-9]{64}$/u.test(page.fingerprint)
		&& count(page.start) && count(page.end) && count(page.lineCount)
		&& page.start <= page.end && page.end <= page.lineCount;
}

function message(value: unknown): boolean {
	return record(value) && roles.has(value.role) && text(value.content) && validSkillMentions(value.skillMentions) && validSkillScope(value.skillScope)
		&& validSkillScope(value.skillNotePaths)
		&& (value.taskPrompt === undefined || (value.role === 'user' && record(value.taskPrompt)
			&& count(value.taskPrompt.instruction) && count(value.taskPrompt.references) && count(value.taskPrompt.quotes)
			&& Number(value.taskPrompt.instruction) + Number(value.taskPrompt.references) + Number(value.taskPrompt.quotes) <= value.content.length
			&& (value.taskPrompt.approvedPlan === undefined || (Array.isArray(value.taskPrompt.approvedPlan) && value.taskPrompt.approvedPlan.length === 2
				&& value.taskPrompt.approvedPlan.every(count) && Number(value.taskPrompt.approvedPlan[0]) < Number(value.taskPrompt.approvedPlan[1])
				&& Number(value.taskPrompt.approvedPlan[1]) < Number(value.taskPrompt.instruction)))
			&& (value.taskPrompt.assignment === undefined || value.taskPrompt.assignment === true)
			&& (value.taskPrompt.notice === undefined || value.taskPrompt.notice === true)))
		&& (value.skillInputLength === undefined || (count(value.skillInputLength) && Number(value.skillInputLength) <= value.content.length))
		&& (value.subagentActivity === undefined || (value.local === true && (value.role === 'assistant' || value.role === 'user')
			&& subagentActivity(value.subagentActivity)))
		&& (value.local === undefined || ((value.role === 'assistant' || value.subagentActivity !== undefined) && value.local === true
			&& value.toolCalls === undefined && value.rawAssistant === undefined && value.thinkingBlocks === undefined
			&& value.metrics === undefined && value.usage === undefined && value.reportedUsage === undefined
			&& value.estimatedUsage === undefined && value.usageStatus === undefined
			&& value.incomplete === undefined && value.truncated === undefined))
		&& (value.deliveryAgents === undefined || (value.local === true && value.subagentActivity === undefined && deliveryAgentIds(value.deliveryAgents)))
		&& (value.id === undefined || (text(value.id) && (value.role === 'assistant'
			|| (value.role === 'user' && (value.id.startsWith('steer:') || value.subagentActivity !== undefined)))))
		&& (value.textIndex === undefined || (value.role === 'assistant' && count(value.textIndex)))
		&& (value.steerAt === undefined || (count(value.steerAt) && value.role === 'user' && text(value.id) && value.id.startsWith('steer:')))
		&& (value.thinkingBlocks === undefined || (value.role === 'assistant' && Array.isArray(value.thinkingBlocks)
			&& value.thinkingBlocks.every((block: unknown) => record(block) && thinkingBlock(block) && count(block.contentIndex))))
		&& validConversationSource(value.conversationSource)
		&& (value.conversationSource === undefined || value.role === 'user')
		&& (value.role !== 'tool' || text(value.toolCallId))
		&& (value.toolName === undefined || text(value.toolName))
		&& (value.isError === undefined || typeof value.isError === 'boolean')
		&& (value.imageRefs === undefined || (Array.isArray(value.imageRefs) && value.imageRefs.every((ref: unknown) =>
			record(ref) && text(ref.path) && (value.role === 'tool' ? ref.kind === 'tool' && isCachedImagePath(ref.path)
				: value.role === 'user' && (ref.kind === 'file' || ref.kind === 'url'
					|| (ref.kind === 'pasted' && isCachedImagePath(ref.path))
					|| (ref.kind === 'vault-link' && (ref.sourcePath === undefined || text(ref.sourcePath))))))))
		&& (value.generatedMedia === undefined || (value.role === 'tool' && value.isError !== true && value.skipped === undefined
			&& Array.isArray(value.generatedMedia) && value.generatedMedia.every(isGeneratedMediaRef)))
		&& (value.generatedVideoJobId === undefined || (value.role === 'tool' && value.skipped === undefined
			&& isGeneratedVideoJobId(value.generatedVideoJobId)))
		&& (value.skipped === undefined || (value.role === 'tool' && value.skipped === true))
		&& (value.truncated === undefined || (value.role === 'assistant' && value.truncated === true))
		&& (value.metrics === undefined || (value.role === 'assistant' && modelMetrics(value.metrics)))
		&& (value.usage === undefined || (value.role === 'assistant' && record(value.usage)))
		&& (value.reportedUsage === undefined || (value.role === 'assistant' && reportedUsage(value.reportedUsage)))
		&& (value.estimatedUsage === undefined || (value.role === 'assistant' && estimatedUsage(value.estimatedUsage)))
		&& (value.usageStatus === undefined || (value.role === 'assistant' && (value.usageStatus === 'provisional' || value.usageStatus === 'final')))
		&& (value.toolDurationMs === undefined || (value.role === 'tool' && duration(value.toolDurationMs)))
		&& (value.toolActiveMs === undefined || (value.role === 'tool' && duration(value.toolActiveMs)
			&& duration(value.toolDurationMs) && value.toolActiveMs <= value.toolDurationMs))
		&& (value.approvalId === undefined || (value.role === 'tool' && identifier(value.approvalId)))
		&& (value.execution === undefined || (value.role === 'tool' && executionFacts(value.execution)))
		&& (value.shellStatus === undefined || (value.role === 'tool' && shellStatuses.has(value.shellStatus)))
		&& (value.approvalReview === undefined || (value.role === 'tool' && approvalReviewStatuses.has(value.approvalReview)))
		&& (value.noteChange === undefined || (value.role === 'tool' && value.isError === false && value.skipped === undefined
			&& (value.toolName === 'Write' || value.toolName === 'Edit') && validNoteChange(value.noteChange)))
		&& (value.fileRead === undefined || (value.role === 'tool' && value.toolName === 'Read' && value.isError === false
			&& value.skipped === undefined && validReadPage(value.fileRead)))
		&& (value.fileReads === undefined || (value.role === 'tool' && value.toolName === 'ReadFiles' && value.isError === false
			&& value.skipped === undefined && Array.isArray(value.fileReads) && value.fileReads.length > 0
			&& value.fileReads.length <= 16 && value.fileReads.every(validReadPage)))
		&& (value.changedPaths === undefined || (value.role === 'tool' && value.skipped === undefined
			&& (value.toolName === 'Bash' || value.toolName === 'PowerShell')
			&& Array.isArray(value.changedPaths) && value.changedPaths.every(text)))
		&& (value.incomplete === undefined || (value.role === 'assistant' && value.incomplete === true
			&& value.toolCalls === undefined && value.rawAssistant === undefined))
		&& (value.toolCalls === undefined || (Array.isArray(value.toolCalls) && value.toolCalls.every(call)))
		&& (value.goalReportRequired === undefined || (value.role === 'assistant' && value.goalReportRequired === true && !value.local && !value.incomplete))
		&& (value.progressUpdate === undefined || (value.role === 'assistant' && value.progressUpdate === true && !value.local && !value.incomplete))
		&& (value.segmentSummary === undefined || (value.role === 'assistant' && text(value.segmentSummary) && Boolean(value.segmentSummary.trim())
			&& Array.from(value.segmentSummary).length <= 20 && !/[<>]/u.test(value.segmentSummary) && !value.local && !value.incomplete))
		&& (value.rawAssistant === undefined || (value.role === 'assistant' && rawAssistant(value.rawAssistant)))
		&& (value.signedMemoryBatch === undefined || (value.role === 'assistant' && value.signedMemoryBatch === true));
}

function validConversationSource(value: unknown): boolean {
	return value === undefined || (record(value) && identifier(value.conversationId)
		&& text(value.title) && value.title.length <= 120 && (value.sideChat === undefined || value.sideChat === true)
		&& (value.sideChatId === undefined || value.sideChat === true && identifier(value.sideChatId)));
}

function request(value: unknown): value is TaskRequest {
	return record(value) && text(value.conversationId) && text(value.instruction) && Array.isArray(value.refs)
		&& (value.conversationKind === undefined || (value.conversationKind === 'dialog'
			&& value.intent === undefined && !value.goalRound && !value.approvedPlanTaskId && !value.subagentNotice
			&& (!record(value.target) || value.target.kind === 'mcp')))
		&& (value.workspace === undefined || validWorkspace(value.workspace))
		&& (value.imageSourcePath === undefined || text(value.imageSourcePath))
		&& (value.imageLinkEnd === undefined || (count(value.imageLinkEnd) && Number(value.imageLinkEnd) <= value.instruction.length))
		&& (value.intent === undefined || value.intent === 'plan' || value.intent === 'review')
		&& (value.approvedPlanTaskId === undefined || (value.intent === undefined && text(value.approvedPlanTaskId)
			&& value.approvedPlanTaskId.length > 0 && value.approvedPlanTaskId.length <= 128))
		&& (value.approvedPlanMode === undefined || (value.approvedPlanTaskId !== undefined
			&& (value.approvedPlanMode === 'continue' || value.approvedPlanMode === 'fresh')))
		&& (value.approvedPlanRevision === undefined || (value.approvedPlanTaskId !== undefined
			&& text(value.approvedPlanRevision) && /^[a-f0-9]{64}$/u.test(value.approvedPlanRevision)))
		&& (value.revisesPlanTaskId === undefined || (value.intent === 'plan' && text(value.revisesPlanTaskId)
			&& value.revisesPlanTaskId.length > 0 && value.revisesPlanTaskId.length <= 128))
		&& (value.target === undefined || (value.intent === undefined && record(value.target)
			&& (value.target.kind === 'mcp' || value.target.kind === 'agent')
			&& text(value.target.id) && Boolean(value.target.id.trim()) && text(value.target.label) && Boolean(value.target.label.trim())))
		&& (value.goalRound === undefined || (value.goalRound === true && value.intent === undefined))
		&& (value.goalContext === undefined || (value.goalRound === true && text(value.goalContext) && value.goalContext.length <= 128_000))
		&& (value.subagentNotice === undefined || (record(value.subagentNotice) && identifier(value.subagentNotice.id)
			&& text(value.subagentNotice.agentId) && (value.subagentNotice.name === undefined || text(value.subagentNotice.name))
			&& ['result', 'question', 'exception', 'message', 'answer'].includes(String(value.subagentNotice.kind))
			&& (value.subagentNotice.review === undefined || value.subagentNotice.review === 'pending')
			&& (value.subagentNotice.path === undefined || text(value.subagentNotice.path))
			&& (value.subagentNotice.status === undefined || runStates.has(value.subagentNotice.status))))
		&& (value.reviewMaterial === undefined || (value.intent === 'review' && text(value.reviewMaterial)
			&& Buffer.byteLength(value.reviewMaterial) <= MAX_REVIEW_MATERIAL_BYTES))
		&& validSkillMentions(value.skillMentions) && validSkillScope(value.skillScope) && validSkillScope(value.skillNotePaths) && validSkillScope(value.inheritedSkillIds)
		&& (value.inheritedSkills === undefined || (Array.isArray(value.inheritedSkills)
			&& value.inheritedSkills.every((skill: unknown) => record(skill) && text(skill.name) && text(skill.id))))
		&& value.refs.every((ref: unknown) => record(ref) && text(ref.path)
			&& (ref.kind === undefined || ref.kind === 'file' || ref.kind === 'folder')
			&& (ref.editorText === undefined || ref.editorText === true)
			&& (ref.addedExternal === undefined || ref.addedExternal === true)
			&& (ref.pastedImage === undefined || (ref.pastedImage === true && isCachedImagePath(ref.path)))
			&& (ref.lines === undefined || (Array.isArray(ref.lines) && ref.lines.length === 2 && ref.lines.every(count))))
		&& validConversationSource(value.conversationSource)
		&& (value.approvalSource === undefined || text(value.approvalSource))
		&& (value.subagentCallerTaskId === undefined || identifier(value.subagentCallerTaskId))
		&& (value.inheritedConstraints === undefined || (Array.isArray(value.inheritedConstraints) && value.inheritedConstraints.length <= 32
			&& value.inheritedConstraints.every((item: unknown) => record(item) && text(item.key) && text(item.text)
				&& Buffer.byteLength(item.text) <= 340 && identifier(item.taskId) && (item.kind === 'rule' || item.kind === 'pending'))))
		&& (value.selection === undefined || validSelection(value.selection))
		&& (value.chatQuotes === undefined || (Array.isArray(value.chatQuotes) && value.chatQuotes.every(text)))
		&& (value.knowledgeLookup === undefined || (record(value.knowledgeLookup)
			&& text(value.knowledgeLookup.query) && value.knowledgeLookup.query.length <= 4_000
			&& value.knowledgeLookup.query.trim() === value.instruction.trim()
			&& (value.knowledgeLookup.mode === undefined || value.knowledgeLookup.mode === 'fast' || value.knowledgeLookup.mode === 'deep')
			&& (value.knowledgeLookup.limit === undefined || (count(value.knowledgeLookup.limit)
				&& Number(value.knowledgeLookup.limit) >= 1 && Number(value.knowledgeLookup.limit) <= 20))
			&& value.intent === undefined && !value.goalRound && !value.automation && !value.subagentNotice
			&& (!record(value.target) || value.target.kind !== 'agent')));
}

function validSelection(value: unknown): boolean {
	if (!record(value) || !text(value.path) || !text(value.title) || !text(value.text) || !value.text.trim()
		|| !Array.isArray(value.lines) || value.lines.length !== 2) return false;
	const [first, last] = value.lines as unknown[];
	return count(first) && count(last) && first > 0 && last >= first;
}

function step(value: unknown): boolean {
	return record(value) && phases.has(value.phase) && count(value.turn)
		&& (value.call === undefined || call(value.call));
}

function model(value: unknown): boolean {
	return record(value) && text(value.providerId) && text(value.model)
		&& (value.reasoning == null || isThinkingLevel(value.reasoning));
}

function queueDestination(value: unknown): boolean {
	return value === undefined || (record(value) && model(value) && text(value.baseUrl) && Boolean(value.baseUrl)
		&& text(value.api) && Boolean(value.api) && text(value.fingerprint) && /^[a-f0-9]{64}$/u.test(value.fingerprint));
}

function range(value: unknown): boolean {
	return record(value) && count(value.from) && count(value.to) && value.from <= value.to;
}

function validProgress(value: unknown): boolean {
	if (!record(value)) return false;
	switch (value.kind) {
		case 'archive': return typeof value.archived === 'boolean' && count(value.total) && value.total > 0
			&& Array.isArray(value.ids) && value.ids.every(identifier) && Array.isArray(value.failed) && value.failed.every(identifier)
			&& value.ids.length + value.failed.length <= value.total;
		case 'batch': return text(value.operation) && count(value.completed) && count(value.total)
			&& value.total > 0 && value.total <= 100 && value.completed <= value.total;
		case 'backup': return text(value.backup) && isFileBackupPath(value.backup);
		case 'publication': return identifier(value.id) && (value.operation === 'create' || value.operation === 'fork')
			&& (value.status === 'present' || value.status === 'unknown');
		case 'deleted': return Array.isArray(value.ids) && value.ids.length > 0 && value.ids.every(identifier);
		case 'delivery': return identifier(value.id) && (value.status === 'created' || value.status === 'started' || value.status === 'accepted');
		case 'memory': return value.action === 'saved' || value.action === 'removed';
		case 'browser': return count(value.completed) && count(value.total) && value.total > 0
			&& value.total <= 8 && value.completed <= value.total
			&& (value.stop === undefined ? value.completed === value.total
				: value.completed < value.total && (value.stop === 'denied' || value.stop === 'stopped' || value.stop === 'uncertain'));
		case 'conversation': return identifier(value.id)
			&& (value.archived === undefined || typeof value.archived === 'boolean')
			&& (value.renamed === undefined || value.renamed === true)
			&& (value.forked === undefined || value.forked === true)
			&& (value.pending === undefined || (value.forked === true ? value.pending === 'mode' || value.pending === 'workspace'
				: value.pending === 'rename' && value.archived !== undefined && value.renamed === undefined))
			&& (value.forked === true ? value.archived === undefined && value.renamed === undefined
				: value.archived !== undefined || value.renamed === true);
		default: return false;
	}
}

function validCompletion(value: Record<string, unknown>) {
	const request = value.externalRequest;
	return (value.progress === undefined || validProgress(value.progress))
		&& (value.operation === undefined || identifier(value.operation))
		&& (value.impacts === undefined || (Array.isArray(value.impacts)
			&& value.impacts.every((effect: unknown) => toolImpacts.some(name => name === effect))))
		&& (request === undefined || (record(request) && (request.kind === 'media' || request.kind === 'mcp')
			&& (request.state === 'not-sent' || request.state === 'uncertain' || request.state === 'responded')
			&& (request.deliveryFailed === undefined || (request.deliveryFailed === true && request.state === 'responded'))
			&& (request.saved === undefined || (request.kind === 'media' && request.state === 'responded'
				&& value.fileCommitted === true && isGeneratedMediaRef(request.saved)))
			&& (request.videoJobId === undefined || (request.kind === 'media' && isGeneratedVideoJobId(request.videoJobId)))))
		&& (value.fileCommitted === undefined || value.fileCommitted === true)
		&& (value.completionIssues === undefined || (Array.isArray(value.completionIssues)
			&& value.completionIssues.every((issue: unknown) => toolCompletionIssues.some(name => name === issue))));
}

function executionFacts(value: unknown): boolean {
	return record(value)
		&& validCompletion(value)
		&& (value.searchPage === undefined || (record(value.searchPage) && typeof value.searchPage.complete === 'boolean'
			&& (value.searchPage.nextOffset === undefined || count(value.searchPage.nextOffset))
			&& (value.searchPage.partial === undefined || value.searchPage.partial === true)))
		&& (value.exitCode === undefined || value.exitCode === null || count(value.exitCode))
		&& (value.stdoutBytes === undefined || count(value.stdoutBytes))
		&& (value.stderrBytes === undefined || count(value.stderrBytes))
		&& (value.truncated === undefined || typeof value.truncated === 'boolean')
		&& (value.spillPath === undefined || text(value.spillPath))
		&& (value.spillBytes === undefined || count(value.spillBytes))
		&& (value.outputPaths === undefined || (record(value.outputPaths) && Object.values(value.outputPaths).every(text)))
		&& (value.spillFailed === undefined || typeof value.spillFailed === 'boolean')
		&& (value.cwd === undefined || text(value.cwd))
		&& (value.sandbox === undefined || text(value.sandbox))
		&& (value.readOnly === undefined || typeof value.readOnly === 'boolean')
		&& (value.destructive === undefined || typeof value.destructive === 'boolean')
		&& (value.lostOutput === undefined || (Array.isArray(value.lostOutput) && value.lostOutput.every((item: unknown) =>
			record(item) && text(item.channel) && count(item.bytes))));
}

function requestSnapshot(value: unknown): value is ModelRequestSnapshot {
	return record(value) && identifier(value.taskId) && identifier(value.requestId)
		&& count(value.attempt) && count(value.send) && count(value.at)
		&& text(value.providerId) && text(value.model) && text(value.api) && text(value.baseUrl)
		&& text(value.address) && value.address.length <= 4096 && text(value.method)
		&& (value.source === 'wire' || value.source === 'payload')
		&& (value.delivery === undefined || value.delivery === 'prepared')
		&& record(value.headers) && Object.values(value.headers).every(text) && count(value.bodyBytes)
		&& (value.bodyText === undefined || text(value.bodyText))
		&& (value.bodyBase64 === undefined || text(value.bodyBase64))
		&& (value.approvalId === undefined || identifier(value.approvalId))
		&& (value.contextCompactionId === undefined || identifier(value.contextCompactionId))
		&& (value.media === undefined || (record(value.media)
			&& (value.media.toolCallId === undefined || identifier(value.media.toolCallId))
			&& (value.media.jobId === undefined || identifier(value.media.jobId))
			&& (value.media.frame === undefined || Number.isSafeInteger(value.media.frame))))
		&& (value.inputs === undefined || (Array.isArray(value.inputs) && value.inputs.every((source: unknown) =>
			record(source) && ['image', 'video', 'pdf', 'document', 'audio'].some((kind) => kind === source.kind) && text(source.path)
			&& (source.messageIndex === undefined || count(source.messageIndex))
			&& (source.fingerprint === undefined || (text(source.fingerprint) && /^[0-9a-f]{64}$/u.test(source.fingerprint))))))
		&& (value.status === undefined || count(value.status))
		&& (value.providerRequestId === undefined || text(value.providerRequestId))
		&& (value.stopReason === undefined || text(value.stopReason))
		&& (value.endedAt === undefined || count(value.endedAt));
}

function auditEntry(value: unknown): boolean {
	if (!record(value) || !count(value.at)) return false;
	switch (value.kind) {
		case 'manual-compaction':
			return identifier(value.throughTaskId) && Array.isArray(value.taskIds) && value.taskIds.every(identifier)
				&& text(value.summary) && count(value.beforeTokens) && count(value.afterTokens)
				&& Array.isArray(value.requestIds) && value.requestIds.every(identifier);
		case 'manual-compaction-applied':
			return identifier(value.throughTaskId) && text(value.summary) && (value.requestId === undefined || identifier(value.requestId));
		case 'run':
			return identifier(value.id) && (value.phase === 'start' || value.phase === 'end')
				&& (value.resumeFrom === undefined || count(value.resumeFrom)) && (value.status === undefined || terminalStates.has(value.status));
		case 'transmission':
			return identifier(value.requestId) && count(value.attempt) && count(value.send)
				&& ['dispatched', 'response', 'model-output', 'ended', 'error', 'cancelled'].some((phase) => phase === value.phase);
		case 'sdk-retry-scheduled':
			return identifier(value.requestId) && count(value.attempt) && count(value.retryIndex) && count(value.limit)
				&& duration(value.plannedMs) && text(value.reason) && (value.previousSend === undefined || count(value.previousSend));
		case 'sdk-retry':
			return identifier(value.requestId) && count(value.attempt) && count(value.previousSend) && count(value.send)
				&& value.send > value.previousSend && duration(value.elapsedMs) && text(value.reason)
				&& (value.policy === 'provider-sdk' || value.policy === 'bedrock-sdk');
		case 'retry':
			return identifier(value.previousRequestId) && identifier(value.requestId) && count(value.attempt) && duration(value.waitMs)
				&& ['reconnect', 'context', 'skill-access', 'confirmed'].some((policy) => policy === value.policy);
		case 'error':
			return identifier(value.id) && text(value.phase) && text(value.code) && text(value.message) && typeof value.retryable === 'boolean';
		case 'auxiliary-stream':
			return isMainEntry({ type: 'stream', taskId: 'audit', batch: value.batch });
		case 'model-usage-checkpoint':
			return identifier(value.requestId) && count(value.send) && count(value.attempt) && record(value.receipt)
				&& (value.receipt.usageStatus === 'provisional' || value.receipt.usageStatus === 'final')
				&& (value.receipt.reportStatus === 'reported' || value.receipt.reportStatus === 'not-reported')
				&& (value.receipt.reportedUsage === undefined || reportedUsage(value.receipt.reportedUsage))
				&& (value.receipt.estimatedUsage === undefined || estimatedUsage(value.receipt.estimatedUsage))
				&& (value.receipt.cost === undefined || duration(value.receipt.cost));
		case 'media-usage':
			return identifier(value.requestId) && count(value.send) && record(value.receipt)
				&& (value.receipt.reportStatus === 'reported' || value.receipt.reportStatus === 'not-reported')
				&& (value.receipt.reportedUsage === undefined || reportedUsage(value.receipt.reportedUsage));
		case 'auxiliary-output':
			return identifier(value.requestId) && 'raw' in value;
		case 'prompt-sources':
			return identifier(value.requestId) && Array.isArray(value.sections)
				&& value.sections.every((item: unknown) => record(item) && text(item.tag) && text(item.text));
		case 'prefix-break':
			return identifier(value.requestId) && identifier(value.sessionId)
				&& ['static', 'system', 'tools', 'history', 'shrink'].some((reason) => reason === value.reason)
				&& (value.atMessage === undefined || count(value.atMessage));
		case 'command':
			return identifier(value.callId) && text(value.tool) && text(value.command) && count(value.startedAt) && text(value.status)
				&& executionFacts(value.facts) && Array.isArray(value.changedPaths) && value.changedPaths.every(text)
				&& ['compared', 'incomplete', 'read-only'].some((status) => status === value.observation);
		case 'side-queue':
			return identifier(value.messageId) && (value.sideId === undefined || identifier(value.sideId))
				&& ['transferred', 'accepted', 'consumed', 'failed'].some((phase) => phase === value.phase);
		case 'tool':
			return validCompletion(value) && identifier(value.callId) && identifier(value.tool) && typeof value.readOnly === 'boolean'
				&& typeof value.destructive === 'boolean' && (value.approvalId === undefined || identifier(value.approvalId))
				&& (value.phase === 'start' || (value.phase === 'end' && (typeof value.ok === 'boolean' || value.outcome === 'interrupted')));
		case 'checkpoint':
			return identifier(value.id) && (value.callId === undefined || identifier(value.callId))
				&& text(value.path) && text(value.backup) && isFileBackupPath(value.backup);
		default:
			return false;
	}
}

export function isMainEntry(value: unknown): value is MainConversationEntry {
	if (!record(value)) return false;
	switch (value.type) {
		case 'audit':
			return identifier(value.taskId) && auditEntry(value.audit);
		case 'side-file': {
			const receipt = value.receipt;
			return identifier(value.recordId) && record(receipt) && text(receipt.path) && Boolean(receipt.path)
				&& receipt.path.length <= 4096 && !receipt.path.includes('\0')
				&& (value.workspace === undefined || validWorkspace(value.workspace))
				&& (receipt.operation === 'created' || receipt.operation === 'modified' || receipt.operation === 'deleted')
				&& (receipt.change === undefined || validNoteChange(receipt.change))
				&& (receipt.diff === undefined || validFileDiff(receipt.diff))
				&& (receipt.backup === undefined || (text(receipt.backup) && isFileBackupPath(receipt.backup)));
		}
		case 'side-usage':
			return identifier(value.recordId) && Array.isArray(value.messages) && value.messages.length <= 10000
				&& value.messages.every((entry: unknown) => record(entry) && message(entry) && entry.role === 'assistant' && entry.content === '' && !entry.toolCalls && !entry.rawAssistant)
				&& (value.auxiliaryUsage === undefined || (Array.isArray(value.auxiliaryUsage) && value.auxiliaryUsage.length <= 10000
					&& value.auxiliaryUsage.every((usage: unknown) => isMainEntry({ type: 'auxiliary-usage', taskId: value.recordId, usage }))));
		case 'segment':
			return count(value.segment) && value.segment > 1 && count(value.firstSeq);
		case 'request':
			return requestSnapshot(value.snapshot) && value.snapshot.taskId === value.taskId;
		case 'file-summary': {
			const item = value.summary;
			return record(item) && count(item.files) && count(item.addedLines) && count(item.removedLines) && count(item.uncounted)
				&& (item.restoredFiles === undefined || count(item.restoredFiles))
				&& Array.isArray(item.tools) && item.tools.every(text);
		}
		case 'rollback': {
			const item = value.rollback;
			return record(item) && (item.callId === undefined || identifier(item.callId))
				&& identifier(item.checkpoint) && text(item.path) && text(item.target) && count(item.at)
				&& (item.result === 'restored' || item.result === 'unchanged' || item.result === 'failed')
				&& (item.bytes === undefined || count(item.bytes))
				&& (item.undo === undefined || text(item.undo))
				&& (item.error === undefined || text(item.error));
		}
		case 'file-change': {
			const receipt = value.receipt;
			return record(receipt) && text(receipt.path) && Boolean(receipt.path) && receipt.path.length <= 4096
				&& (receipt.callId === undefined || identifier(receipt.callId))
				&& (receipt.operation === 'created' || receipt.operation === 'modified' || receipt.operation === 'deleted')
				&& (receipt.change === undefined || validNoteChange(receipt.change))
				&& (receipt.diff === undefined || validFileDiff(receipt.diff))
				&& (receipt.absolutePath === undefined || text(receipt.absolutePath))
				&& (receipt.messageId === undefined || identifier(receipt.messageId))
				&& (receipt.omittedReason === undefined || text(receipt.omittedReason))
				&& (receipt.tool === undefined || text(receipt.tool))
				&& (receipt.bytes === undefined || (record(receipt.bytes)
					&& (receipt.bytes.before === undefined || count(receipt.bytes.before))
					&& (receipt.bytes.after === undefined || count(receipt.bytes.after))));
		}
		case 'approval': {
			const item = value.approval;
			const outcomes = ['allow-once', 'always-allow', 'allow-switch-mode', 'deny', 'aborted',
				'pre-approved', 'auto-approved', 'auto-denied', 'auto-timeout', 'auto-incomplete'];
			return (value.sideChatId === undefined || identifier(value.sideChatId))
				&& record(item) && identifier(item.approvalId) && identifier(item.callId) && identifier(item.toolName)
				&& (item.retryOf === undefined || (identifier(item.retryOf) && item.retryOf !== item.approvalId))
				&& (item.phase === 'request' || item.phase === 'decision') && count(item.at)
				&& (item.target === undefined || text(item.target)) && (item.reason === undefined || text(item.reason))
				&& (item.effects === undefined || (Array.isArray(item.effects) && item.effects.every((effect: unknown) =>
					effect === 'network' || effect === 'outside-vault' || effect === 'subprocess' || effect === 'vault-write')))
				&& (item.intent === undefined || text(item.intent))
				&& (item.fileCreate === undefined || item.fileCreate === true)
				&& (item.outcome === undefined || (typeof item.outcome === 'string' && outcomes.includes(item.outcome)))
				&& (item.decidedBy === undefined || item.decidedBy === 'user' || item.decidedBy === 'auto-review' || item.decidedBy === 'rule' || item.decidedBy === 'runtime')
				&& (item.instruction === undefined || text(item.instruction))
				&& (item.durationMs === undefined || duration(item.durationMs))
				&& (item.rule === undefined || (record(item.rule) && text(item.rule.cwd) && text(item.rule.command)
					&& (item.rule.workspace === undefined || text(item.rule.workspace))
					&& (item.rule.scope === undefined || validCommandScope(item.rule.scope))));
		}
		case 'boundary': {
			const item = value.boundary;
			return record(item) && count(item.turn) && count(item.at)
				&& (item.kind === 'turn-start' || item.kind === 'turn-end' || item.kind === 'step-start' || item.kind === 'step-end')
				&& (item.step === undefined || count(item.step))
				&& (item.phase === undefined || step({ phase: item.phase, turn: item.turn }))
				&& (item.call === undefined || call(item.call))
				&& (item.outcome === undefined || item.outcome === 'ok' || item.outcome === 'error'
					|| item.outcome === 'skipped' || item.outcome === 'interrupted');
		}
		case 'stream': {
			const batch = value.batch;
			return record(batch) && (batch.channel === undefined || batch.channel === 'auxiliary') && identifier(batch.requestId) && count(batch.attempt) && count(batch.at) && (batch.send === undefined || count(batch.send))
				&& Array.isArray(batch.deltas) && batch.deltas.length <= 100_000
				&& batch.deltas.every((item: unknown) => record(item) && text(item.text) && count(item.dt) && count(item.contentIndex)
					&& (item.kind === 'text' || item.kind === 'thinking' || item.kind === 'tool-input'))
				&& (batch.end === undefined || (record(batch.end) && count(batch.end.at)
					&& (batch.end.outcome === 'ok' || batch.end.outcome === 'error' || batch.end.outcome === 'aborted')
					&& (batch.end.stopReason === undefined || text(batch.end.stopReason))
					&& (batch.end.rawStopReason === undefined || text(batch.end.rawStopReason))
					&& (batch.end.firstDeltaMs === undefined || duration(batch.end.firstDeltaMs))));
		}
		case 'failure': {
			const item = value.failure;
			return record(item) && identifier(item.requestId) && count(item.attempt) && count(item.at)
				&& (item.phase === 'model' || item.phase === 'context' || item.phase === 'skill-access')
				&& text(item.message) && typeof item.retryable === 'boolean'
				&& (item.code === undefined || text(item.code))
				&& (item.httpStatus === undefined || count(item.httpStatus))
				&& (item.providerRequestId === undefined || text(item.providerRequestId))
				&& (item.retryDelayMs === undefined || duration(item.retryDelayMs))
				&& (item.retryLimit === undefined || count(item.retryLimit));
		}
		case 'queue-add':
			return record(value.message) && text(value.message.id) && value.message.id.length > 0
				&& queueDestination(value.message.destination)
				&& queueDestination(value.message.pdfDestination)
				&& queueDestination(value.message.fileDestination)
				&& request(value.message.request) && Boolean(value.message.request.instruction.trim());
		case 'queue-edit':
			return text(value.messageId) && text(value.instruction) && Boolean(value.instruction.trim()) && validSkillMentions(value.skillMentions);
		case 'queue-delete':
			return text(value.messageId);
		case 'queue-reorder':
			return Array.isArray(value.messageIds) && value.messageIds.length <= 10000 && value.messageIds.every(text);
		case 'queue-reject':
			return text(value.messageId) && Boolean(value.messageId) && text(value.reason)
				&& (value.discarded === undefined || value.discarded === true);
		case 'delivery':
			return text(value.source) && text(value.target) && text(value.targetTaskId) && text(value.deliveryId)
				&& (value.status === 'accepted' || value.status === 'started');
	}
	const consumed = value.consumedQueueIds;
	if (consumed !== undefined && (!Array.isArray(consumed) || !consumed.every(text)
		|| (value.type !== 'start' && value.type !== 'messages'))) return false;
	if ((value.consumedAt !== undefined || value.consumedVia !== undefined) && consumed === undefined) return false;
	if (value.consumedAt !== undefined && !count(value.consumedAt)) return false;
	if (value.consumedVia !== undefined && value.consumedVia !== 'task' && value.consumedVia !== 'steer') return false;
	if (value.type === 'start') {
		return record(value.task) && text(value.task.id) && request(value.task.request) && model(value.model)
			&& (value.resumed === undefined || typeof value.resumed === 'boolean')
			&& (value.resumeFrom === undefined || count(value.resumeFrom));
	}
	if (!text(value.taskId)) return false;
	switch (value.type) {
		case 'messages':
			return Array.isArray(value.messages) && value.messages.every(message)
				&& (value.step === undefined || step(value.step));
		case 'step':
			return step(value.step);
		case 'truncate-from':
			return value.messageId === undefined || text(value.messageId);
		case 'subagent-result':
			return record(value.result);
		case 'destination':
			return text(value.address) && value.address.length <= 4096 && queueDestination(value.route)
				&& (value.fingerprint === undefined || (text(value.fingerprint) && /^[a-f0-9]{64}$/u.test(value.fingerprint)));
		case 'plan-enter':
			return true;
		case 'history-summary':
			return record(value.summary) && text(value.summary.throughTaskId) && value.summary.throughTaskId.length > 0
				&& text(value.summary.text) && Buffer.byteLength(value.summary.text) <= 4_096;
		case 'prompt-context':
			return isPromptCheckpoint(value.checkpoint);
		case 'tool-window':
			// 只校验信封；窗口内容是可重建的缓存，无效时由回放忽略，不让对话本身读不出来。
			return record(value.window);
		case 'context-delivery':
			// 同上：已交付的记忆提醒、共享待办、附带材料、技能正文与 MCP 参考块只是可重建的缓存。
			return record(value.delivery);
		case 'prefix-diagnostic':
			// 只校验信封；前缀诊断与不可逆分段指纹是可重建的诊断记录，无效时由回放安全忽略。
			return record(value.diagnostic);
		case 'cache-warming':
			// 只校验信封；缓存保温生命周期状态不含正文或凭据，无效时安全忽略。
			return record(value.event);
		case 'run-summary':
			return record(value.summary) && count(value.summary.throughMessage) && value.summary.throughMessage > 1
				&& text(value.summary.text) && Boolean(value.summary.text.trim()) && Buffer.byteLength(value.summary.text) <= 4_096;
		case 'video-item':
		case 'pdf-item':
		case 'file-item':
			return record(value.item) && text(value.item.key) && /^[a-f0-9]{64}$/u.test(value.item.key)
				&& (value.item.evidenceScopeKey === undefined || (text(value.item.evidenceScopeKey) && /^[a-f0-9]{64}$/u.test(value.item.evidenceScopeKey)))
				&& (value.item.label === undefined || (text(value.item.label) && value.item.label.length <= 4_096))
				&& (value.item.source === undefined || (record(value.item.source) && text(value.item.source.path)
					&& value.item.source.path.length <= 4_096 && text(value.item.source.fingerprint) && /^[a-f0-9]{64}$/u.test(value.item.source.fingerprint)))
				&& text(value.item.content) && Boolean(value.item.content.trim()) && Buffer.byteLength(value.item.content) <= 16_384;
		case 'file-analysis':
			return text(value.content) && Boolean(value.content.trim()) && Buffer.byteLength(value.content) <= 16_384
				&& reportKeys(value.keys)
				&& (value.includesPdf === undefined || typeof value.includesPdf === 'boolean')
				&& (value.includesImages === undefined || typeof value.includesImages === 'boolean');
		case 'video-analysis':
			return text(value.content) && Boolean(value.content.trim()) && Buffer.byteLength(value.content) <= 16_384
				&& reportKeys(value.keys)
				&& (value.sources === undefined || (Array.isArray(value.sources) && value.sources.length > 0 && value.sources.length <= 2
					&& value.sources.every((item) => item === 'file' || item === 'link') && new Set(value.sources).size === value.sources.length));
		case 'context-compaction': {
			const item = value.compaction;
			return record(item) && (item.reason === 'budget' || item.reason === 'overflow')
				&& (item.summary === 'none' || item.summary === 'saved' || item.summary === 'reused' || item.summary === 'failed')
				&& count(item.droppedHistory) && count(item.droppedCurrent) && count(item.shortenedToolResults)
				&& (item.throughMessage === undefined || (count(item.throughMessage) && item.throughMessage > 1))
				&& (item.id === undefined || identifier(item.id))
				&& (item.tokenMethod === undefined || item.tokenMethod === 'utf8-bytes-divided-by-four')
				&& (item.summaryRequestIds === undefined || (Array.isArray(item.summaryRequestIds) && item.summaryRequestIds.every(identifier)))
				&& (item.beforeTokens === undefined || count(item.beforeTokens))
				&& (item.afterTokens === undefined || count(item.afterTokens))
				&& (item.droppedHistoryRange === undefined || range(item.droppedHistoryRange))
				&& (item.droppedCurrentRange === undefined || range(item.droppedCurrentRange));
		}
		case 'auxiliary-usage':
			return record(value.usage) && (value.usage.kind === 'review' || value.usage.kind === 'goal-review' || value.usage.kind === 'summary'
				|| value.usage.kind === 'video' || value.usage.kind === 'pdf' || value.usage.kind === 'document' || value.usage.kind === 'main-attempt')
				&& (value.usage.id === undefined || identifier(value.usage.id))
				&& (value.usage.usageStatus === undefined || value.usage.usageStatus === 'provisional' || value.usage.usageStatus === 'final')
				&& (value.usage.reportedUsage === undefined || reportedUsage(value.usage.reportedUsage))
				&& (value.usage.estimatedUsage === undefined || estimatedUsage(value.usage.estimatedUsage))
				&& (value.usage.cost === undefined || duration(value.usage.cost));
		case 'retry': {
			const retry = value.retry;
			return record(retry) && count(retry.beforeMessage) && record(retry.event)
				&& retry.event.type === 'model-retry' && text(retry.event.messageId) && typeof retry.event.waiting === 'boolean'
				&& (retry.event.reason === undefined || retry.event.reason === 'context')
				&& (retry.blocks === undefined || (Array.isArray(retry.blocks) && retry.blocks.every(retryBlock)))
				&& (retry.draft === undefined || (record(retry.draft) && message({ ...retry.draft, role: 'assistant' })));
		}
		case 'finish':
			return terminalStates.has(value.status) && count(value.turn)
				&& (value.finishedAt === undefined || count(value.finishedAt))
				&& (value.resumed === undefined || typeof value.resumed === 'boolean')
				&& (value.deliveryUnconfirmed === undefined || value.deliveryUnconfirmed === true)
				&& (value.error === undefined || text(value.error)) && (value.partial === undefined || text(value.partial));
		default:
			return false;
	}
}

function identifier(value: unknown): value is string {
	return text(value) && value.length > 0;
}

function deliveryAgentIds(value: unknown): boolean {
	return Array.isArray(value) && value.length > 0
		&& value.every((id: unknown) => text(id) && Boolean(id.trim()))
		&& new Set(value).size === value.length;
}

export function isSubagentReportEntry(value: unknown): value is Extract<ConversationEntry, { type: 'subagent-report' }> {
	return record(value) && value.type === 'subagent-report' && identifier(value.taskId) && record(value.report)
		&& text(value.report.content) && Boolean(value.report.content.trim())
		&& count(value.report.sentAt) && value.report.sentAt > 0;
}

export function isSubagentEntry(value: unknown): value is Extract<ConversationEntry, { type: 'subagent' }> {
	if (!record(value) || value.type !== 'subagent' || !identifier(value.agentId) || !record(value.record)
		|| (value.threadAfter !== undefined && !count(value.threadAfter))) return false;
	const item = value.record;
	switch (item.kind) {
		case 'create': {
			const agent = item.agent;
			return record(agent) && agent.id === value.agentId && identifier(agent.rootTaskId)
				&& (agent.parentId === undefined || identifier(agent.parentId)) && text(agent.name) && text(agent.role) && model(agent.model)
				&& (agent.fallbackModel === undefined || model(agent.fallbackModel))
				&& (agent.agentPath === undefined || (text(agent.agentPath) && /^\/root(?:\/[a-z0-9_]+)+$/u.test(agent.agentPath)))
				&& (item.thread === undefined || item.thread === true)
				&& (agent.parentTaskId === undefined || identifier(agent.parentTaskId))
				&& (item.history === undefined || (Array.isArray(item.history) && item.history.every(message)))
				&& (item.instructions === undefined || text(item.instructions))
				&& (item.readOnly === undefined || typeof item.readOnly === 'boolean')
				&& (item.planning === undefined || (item.planning === true && item.readOnly === true && item.history === undefined))
				&& (item.receiptAudit === undefined || item.receiptAudit === true)
				&& (item.receiptBatches === undefined || (item.receiptAudit === true && Array.isArray(item.receiptBatches)
					&& item.receiptBatches.length > 0 && item.receiptBatches.every(identifier)))
				&& (item.allowProvider === undefined || typeof item.allowProvider === 'boolean')
				&& (item.modelOrigin === undefined || identifier(item.modelOrigin)) && queueDestination(item.reportDestination);
		}
		case 'run':
			return isMainEntry(item.entry) && !isQueueEntry(item.entry) && item.entry.type !== 'side-file' && item.entry.type !== 'side-usage'
				&& (!('consumedQueueIds' in item.entry) || item.entry.consumedQueueIds === undefined)
				&& (item.entry.type !== 'messages' || !item.entry.messages.some(({ deliveryAgents }) => deliveryAgents !== undefined));
		case 'visibility':
			return typeof item.closed === 'boolean' && (item.notification === undefined || (item.closed === true
				&& record(item.notification) && item.notification.kind === 'exception'
				&& isSubagentEntry({ ...value, record: { kind: 'note', note: item.notification } })));
		case 'schedule':
			return record(item.task) && identifier(item.task.id) && request(item.task.request) && count(item.task.createdAt)
				&& (item.model === undefined || model(item.model))
				&& (item.mode === undefined || item.mode === 'ask' || item.mode === 'auto-review' || item.mode === 'full-access')
				&& (item.restored === undefined || item.restored === true)
				&& (item.review === undefined || (record(item.review) && item.review.kind === 'review'
					&& item.review.disposition === 'revise' && isSubagentEntry({ ...value, record: item.review })));
		case 'run-link':
			return identifier(item.taskId) && (item.planning === undefined || item.planning === true)
				&& (item.finished === undefined || item.finished === true);
		case 'unschedule':
			return identifier(item.taskId);
		case 'submission':
			return identifier(item.taskId) && text(item.text) && Boolean(item.text.trim())
				&& (item.receiptGroups === undefined || (Array.isArray(item.receiptGroups)
					&& item.receiptGroups.length > 0 && item.receiptGroups.length <= 64 && item.receiptGroups.every((group: unknown) =>
						record(group) && identifier(group.group) && identifier(group.unit) && Array.isArray(group.receipts)
						&& group.receipts.length <= 120 && group.receipts.every((row: unknown) => record(row)
							&& identifier(row.id) && identifier(row.path) && count(row.line) && row.line > 0
							&& count(row.quantity) && text(row.original)))));
		case 'request': {
			const request = item.request;
			return record(request) && identifier(request.id) && request.agentId === value.agentId && count(request.createdAt)
				&& (request.kind === 'approval' || request.kind === 'retry' || request.kind === 'send')
				&& (request.kind !== 'approval' || (record(request.approval) && text(request.approval.title) && text(request.approval.target)));
		}
		case 'request-answer':
			return identifier(item.requestId) && count(item.at) && typeof item.allowed === 'boolean'
				&& (item.aborted === undefined || typeof item.aborted === 'boolean')
				&& (item.instruction === undefined || text(item.instruction));
		case 'note': {
			const note = item.note;
			return record(note) && identifier(note.id) && identifier(note.from) && identifier(note.to) && text(note.text)
				&& (note.kind === 'message' || note.kind === 'result' || note.kind === 'question' || note.kind === 'answer' || note.kind === 'exception')
				&& (note.status === undefined || runStates.has(note.status))
				&& (note.agentName === undefined || identifier(note.agentName))
				&& (note.questionId === undefined || identifier(note.questionId))
				&& (note.path === undefined || identifier(note.path))
				&& (note.review === undefined || (note.kind === 'result' && identifier(note.path) && record(note.review)
					&& note.review.status === 'pending' && note.review.reason === undefined))
				&& (note.inline === undefined || typeof note.inline === 'boolean');
		}
		case 'review':
			return identifier(item.noteId)
				&& (item.disposition === 'use' || item.disposition === 'defer' || item.disposition === 'revise' || item.disposition === 'blocked')
				&& (item.reason === undefined || text(item.reason)) && (item.errorKey === undefined || identifier(item.errorKey));
		case 'delivered':
			return Array.isArray(item.ids) && item.ids.length > 0 && item.ids.every(identifier);
		default:
			return false;
	}
}

/** 记录结构版本。与插件 data.json 里的存储布局版本（STORAGE_VERSION）无关。 */
export const RECORD_VERSION = 1;

/** 本版本认识的记录类型。不在其中的类型才允许按 sk 标记跳过。 */
const knownRecordTypes = new Set([
	'session', 'audit', 'side-file', 'side-usage', 'queue-add', 'queue-edit', 'queue-delete', 'queue-reorder',
	'start', 'messages', 'step', 'plan-enter', 'destination', 'retry', 'history-summary', 'run-summary',
	'prompt-context', 'tool-window', 'context-delivery', 'prefix-diagnostic', 'cache-warming', 'video-item', 'pdf-item', 'file-item', 'video-analysis', 'file-analysis', 'context-compaction', 'auxiliary-usage',
	'subagent-result', 'finish', 'chat-tasks', 'subagent', 'subagent-report', 'truncate-from', 'segment', 'request', 'failure', 'stream', 'boundary', 'approval', 'file-change', 'file-summary', 'rollback', 'delivery', 'queue-reject',
]);

export function isSessionHeader(value: unknown): value is SessionHeader {
	if (!record(value) || value.type !== 'session') return false;
	const list = (item: unknown) => Array.isArray(item) && item.length <= 10_000 && item.every(text);
	return identifier(value.conversationId) && value.conversationId.length <= 96 && count(value.createdAt)
		&& (value.forkedFrom === undefined || identifier(value.forkedFrom) && value.forkedFrom.length <= 96)
		&& (value.forkRoot === undefined || identifier(value.forkRoot) && value.forkRoot.length <= 96)
		&& (value.vaultId === undefined || text(value.vaultId))
		&& (value.vaultRoot === undefined || text(value.vaultRoot))
		&& (value.pluginVersion === undefined || text(value.pluginVersion))
		&& (value.appVersion === undefined || text(value.appVersion))
		&& (value.platform === undefined || text(value.platform))
		&& (value.timeZone === undefined || text(value.timeZone))
		&& (value.executionMode === undefined || text(value.executionMode))
		&& (value.permissionMode === undefined || text(value.permissionMode))
		&& (value.tools === undefined || list(value.tools))
		&& (value.skills === undefined || list(value.skills))
		&& (value.mcpServers === undefined || list(value.mcpServers))
		&& (value.model === undefined || model(value.model));
}

/**
 * 本版本不认识、且写入方声明可安全跳过的记录。
 * 已知类型结构损坏不在此列，仍由严格校验报错——数据损坏不能被跳过掩盖。
 */
function skippableRecord(value: unknown, line: string): boolean {
	if (!record(value) || value.sk !== true || knownRecordTypes.has(String(value.type))) return false;
	// 兼容旧版对重名字段或嵌套类型的保守处理。已出现已知类型时仍须通过严格校验。
	const declared = /"type":"([a-z0-9_-]+)"/u.exec(line);
	return !declared || !knownRecordTypes.has(declared[1]!);
}

/**
 * 写入方声明的可见性：model=载荷会进入模型上下文，ui=只驱动界面与恢复，audit=内部记账。
 * 注意不要用 Message.local 推导——它只表示不计用量，local 消息照样进提示词。
 */
const uiVisible = new Set([
	'start', 'messages', 'step', 'finish', 'retry', 'queue-add', 'queue-edit', 'queue-delete', 'queue-reorder',
	'chat-tasks', 'side-file', 'side-usage', 'subagent-report', 'truncate-from',
]);

export function visibilityOf(type: string): RecordVisibility {
	return uiVisible.has(type) ? 'ui' : 'audit';
}

/** 丢失后不影响对话本身重建的记录，才允许未知版本安全跳过。 */
const skippable = new Set(['session', 'audit', 'segment', 'request', 'failure', 'stream', 'boundary', 'approval', 'file-change', 'destination', 'auxiliary-usage', 'context-compaction', 'tool-window', 'context-delivery', 'prefix-diagnostic', 'cache-warming']);

export function isSkippableType(type: string): boolean {
	return skippable.has(type);
}

/** 只在读取旧日志时升级助手回复。工具参数、请求快照和工具输出中的同名字段属于用户数据。 */
function upgradeSavedReplies(entry: unknown): void {
	if (!record(entry)) return;
	let messages: unknown;
	if (entry.type === 'messages') messages = entry.messages;
	if (entry.type === 'subagent' && record(entry.record)) {
		const item = entry.record;
		if (item.kind === 'create') messages = item.history;
		if (item.kind === 'run' && record(item.entry) && item.entry.type === 'messages') messages = item.entry.messages;
	}
	if (!Array.isArray(messages)) return;
	for (const message of messages) {
		if (!record(message) || message.role !== 'assistant' || !record(message.rawAssistant)) continue;
		message.rawAssistant = upgradeLegacyPiReply(message.rawAssistant);
	}
}

export function parseConversationEntry(line: string, number: number): ConversationEntry;
export function parseConversationEntry(line: string, number: number, skipUnknown: true): ConversationEntry | undefined;
export function parseConversationEntry(line: string, number: number, skipUnknown = false): ConversationEntry | undefined {
	try {
		const value: unknown = JSON.parse(line);
		if (skipUnknown && skippableRecord(value, line)) return;
		upgradeSavedReplies(value);
		if (isMainEntry(value)) {
			if (value.type === 'subagent-result') throw new Error('结构校验记录必须属于子任务。');
		} else if (!isSessionHeader(value) && !isSubagentEntry(value) && !isSubagentReportEntry(value) && !isChatTaskEvent(value)) throw new Error('对话记录格式无效。');
		const entry = value.type === 'subagent' && value.record.kind === 'run' ? value.record.entry : value;
		if (entry.type === 'start') removeLegacyProjectDefaults(entry.task.request);
		if (entry.type === 'queue-add') removeLegacyProjectDefaults(entry.message.request);
		return value;
	} catch (error) {
		throw Object.assign(new ConversationRecordError(`无法读取对话记录的第 ${number} 行。`), { cause: error });
	}
}

export class ConversationRecordError extends Error {}

export function isQueueEntry(item: ConversationEntry): item is Extract<ConversationEntry, { type: 'queue-add' | 'queue-edit' | 'queue-delete' | 'queue-reorder' | 'queue-reject' }> {
	return item.type === 'queue-add' || item.type === 'queue-edit' || item.type === 'queue-delete' || item.type === 'queue-reorder' || item.type === 'queue-reject';
}

export function replayQueueEntry(id: string, queue: Map<string, QueuedMessage>, item: ConversationEntry): void {
	if (item.type === 'start' && item.task.request.conversationId !== id) throw new ConversationRecordError('任务不属于此对话。');
	switch (item.type) {
		case 'audit':
			if (item.audit.kind === 'side-queue' && item.audit.phase === 'consumed') queue.delete(item.audit.messageId);
			break;
		case 'queue-add':
			if (item.message.request.conversationId !== id || queue.has(item.message.id)) {
				throw new ConversationRecordError('排队消息不属于此对话或编号重复。');
			}
			queue.set(item.message.id, item.message);
			break;
		case 'queue-edit': {
			const previous = queue.get(item.messageId);
			if (!previous) throw new ConversationRecordError('找不到要编辑的排队消息。');
			queue.set(item.messageId, { ...previous, request: { ...previous.request, instruction: item.instruction,
				...(previous.request.knowledgeLookup ? { knowledgeLookup: { ...previous.request.knowledgeLookup, query: item.instruction.trim() } } : {}),
				...(item.skillMentions ? { skillMentions: item.skillMentions } : previous.request.skillMentions ? { skillMentions: [] } : {}) } });
			break;
		}
		case 'queue-delete':
			if (!queue.delete(item.messageId)) throw new ConversationRecordError('找不到要删除的排队消息。');
			break;
		case 'queue-reject':
			if (item.discarded) queue.delete(item.messageId);
			break;
		case 'queue-reorder': {
			if (item.messageIds.length !== queue.size || new Set(item.messageIds).size !== item.messageIds.length) {
				throw new ConversationRecordError('排队消息的顺序记录无效。');
			}
			const ordered = item.messageIds.map((messageId) => {
				const message = queue.get(messageId);
				if (!message) throw new ConversationRecordError('找不到要调整顺序的排队消息。');
				return message;
			});
			queue.clear();
			for (const message of ordered) queue.set(message.id, message);
			break;
		}
		case 'start':
		case 'messages':
			for (const messageId of item.consumedQueueIds ?? []) {
				if (!queue.delete(messageId)) throw new ConversationRecordError('找不到已发送的排队消息。');
			}
	}
}

/** 从一轮中间改写：这一轮保留到该消息之前，并按中断收尾，后面的内容不再属于它。 */
function cutRunMessages(run: SavedRun, messageId: string) {
	const { state } = run;
	const at = state.messages.findIndex(({ id }) => id === messageId);
	if (at < 0) throw new ConversationRecordError('找不到要改写的消息。');
	state.messages.length = at;
	if (run.fileChanges) run.fileChanges = changesForMessages(run.fileChanges, state.messages);
	// 未完成的工具请求以截断后最后一条完整回复为准。
	let last: Message | undefined;
	for (const message of state.messages) if (message.role === 'assistant' && !message.incomplete && !message.local) last = message;
	const resolved = new Set(state.messages.flatMap((message) => message.role === 'tool' ? [message.toolCallId] : []));
	state.pendingCalls = (last?.toolCalls ?? []).filter(({ id }) => !resolved.has(id));
	if (run.retries) run.retries = run.retries.filter(({ beforeMessage }) => beforeMessage <= at);
	if (run.promptCheckpoints) run.promptCheckpoints = run.promptCheckpoints.filter(({ after }) => after <= at);
	// 改写点之后才提交的工具声明窗口属于已删去的未来状态，一并丢弃。
	if (run.toolWindows) run.toolWindows = run.toolWindows.filter(({ after }) => after <= at);
	// 已交付的记忆提醒、共享待办、附带材料、技能正文与 MCP 参考块同理：改写点之后的记录属于已删去的未来状态。
	if (run.deliveries) run.deliveries = run.deliveries.filter(({ after }) => after <= at);
	if (run.runSummary && run.runSummary.throughMessage > at) run.runSummary = undefined;
	if (state.contextCompaction?.throughMessage !== undefined && state.contextCompaction.throughMessage > at) state.contextCompaction = undefined;
	state.status = 'interrupted';
	state.error = '已从这里改写。';
	run.partial = undefined;
	run.finalized = true;
}

/** 恢复历史和停留位置。未写入结束状态的任务显示为中断。 */
export async function replayConversation(id: string, entries: AsyncIterable<ConversationEntry> | Iterable<ConversationEntry>): Promise<ConversationSnapshot> {
	const replay = createConversationReplay(id);
	for await (const item of entries) replay.observe(item);
	return replay.finish();
}

/** 磁盘分块与内存回放共用同一份状态转换，读完全部记录才处理未结束的任务。 */
export function createConversationReplay(id: string) {
	const runs = new Map<string, SavedRun>();
	const queue = new Map<string, QueuedMessage>();
	const finished = new Set<string>();
	const subagents: SavedSubagentEntry[] = [];
	const sideRecords = new Map<string, import('../../types').SideRecord>();
	let manualCompaction: ConversationSnapshot['manualCompaction'];
	const index = createSubagentRecordIndex(id);
	// 编辑改为追加截断，物理记录不删；这里按记录位置算出逻辑上保留的部分。
	const startIndex = new Map<string, number>();
	const sideIndex = new Map<string, number>();
	const subagentPositions: number[] = [];
	let position = 0;
	let header = false;
	let kind: ConversationSnapshot['kind'];
	let forkedFrom: string | undefined;
	let forkRoot: string | undefined;
	let prefixBaseline: SavedPrefixBaseline | undefined;
	let hadInvalidPrefixBaseline = false;
	let hasPriorMainRequest = false;
	let lastCacheWarming: SavedCacheWarmingEvent | undefined;
	let lastWarmedAt: number | undefined;
	let lastPrefixDiagnosticAt: number | undefined;
	/** 最近一次有成功响应（或旧记录未标明结果）的主会话派发时刻，用于恢复候选基准时刻。 */
	let lastPrefixConfirmedAt: number | undefined;
	/** 最近一次已确认实际派发的主会话请求时刻（含进程中断还没来得及写最终诊断的请求）。 */
	let lastMainDispatchedAt: number | undefined;
	const observe = (item: ConversationEntry) => {
		const at = position++;
		if (item.type === 'start' && item.task.request.conversationKind === 'dialog'
			|| item.type === 'queue-add' && item.message.request.conversationKind === 'dialog') kind = 'dialog';
		index.observe(item);
		if (item.type === 'truncate-from') {
			const cut = startIndex.get(item.taskId);
			if (cut === undefined) throw new ConversationRecordError('找不到要改写的任务。');
			if (item.messageId !== undefined) {
				cutRunMessages(runs.get(item.taskId)!, item.messageId);
				finished.add(item.taskId);
			}
			// 从一轮中间改写时保留所在轮次，它之后的记录照常移除。
			const later = item.messageId === undefined ? cut : Math.min(...[...startIndex.values()].filter((start) => start > cut), Infinity);
			for (const [taskId, start] of startIndex) if (start >= later) {
				runs.delete(taskId);
				finished.delete(taskId);
				startIndex.delete(taskId);
			}
			for (const [recordId, pos] of sideIndex) if (pos >= later) { sideRecords.delete(recordId); sideIndex.delete(recordId); }
			for (let i = subagents.length - 1; i >= 0; i--) if (subagentPositions[i]! >= later) {
				subagents.splice(i, 1);
				subagentPositions.splice(i, 1);
			}
			if (manualCompaction && (!runs.has(manualCompaction.throughTaskId)
				|| (item.messageId !== undefined && item.taskId === manualCompaction.throughTaskId))) manualCompaction = undefined;
			// 队列属于整段对话，消费不因改写而撤销：与改写前保持一致。
			return;
		}
		if (item.type === 'session') {
			if (header || item.conversationId !== id || runs.size || queue.size || subagents.length || sideRecords.size) {
				throw new ConversationRecordError('会话头必须是首条记录，且只有一条。');
			}
			header = true;
			if (typeof item.forkedFrom === 'string') forkedFrom = item.forkedFrom;
			if (typeof item.forkRoot === 'string') forkRoot = item.forkRoot;
			return;
		}
		if (item.type === 'segment') return;
		if (item.type === 'side-file' || item.type === 'side-usage') {
			sideRecords.set(item.recordId, item);
			sideIndex.set(item.recordId, at);
			return;
		}
		if (item.type === 'subagent') {
			subagents.push({ agentId: item.agentId, record: item.record, threadAfter: item.threadAfter ?? item.seq });
			subagentPositions.push(at);
			return;
		}
		replayQueueEntry(id, queue, item);
		if (item.type === 'audit') {
			const run = runs.get(item.taskId);
			if (run) rememberAudit(run, item);
			const audit = item.audit;
			if (audit.kind === 'manual-compaction-applied' && runs.has(audit.throughTaskId)) {
				manualCompaction = { throughTaskId: audit.throughTaskId, text: audit.summary, ...(audit.requestId && { requestId: audit.requestId }) };
			}
			if (audit.kind === 'transmission' && audit.phase === 'dispatched'
				&& !/^(?:aux|media|knowledge):/u.test(audit.requestId)) {
				lastMainDispatchedAt = Math.max(lastMainDispatchedAt ?? 0, audit.at);
				if (!prefixBaseline) hasPriorMainRequest = true;
			}
			return;
		}
		if (item.type === 'prefix-diagnostic') {
			if (isSavedPrefixDiagnostic(item.diagnostic)) {
				if (item.diagnostic.sessionId === id) {
					// 完全相同输入的去重请求不再写基准；分别恢复最近实际派发和最近确认成功时刻。
					lastPrefixDiagnosticAt = Math.max(lastPrefixDiagnosticAt ?? 0, item.diagnostic.at);
					const confirmed = item.diagnostic.outcome === undefined || item.diagnostic.outcome === 'confirmed';
					if (confirmed) {
						lastPrefixConfirmedAt = Math.max(lastPrefixConfirmedAt ?? 0, item.diagnostic.at);
						// 失败/取消/空结果即使附带基准也不当作成功候选。
						if (item.diagnostic.baseline) {
							prefixBaseline = item.diagnostic.baseline;
							hadInvalidPrefixBaseline = false;
						}
					}
					if (item.diagnostic.lastWarmedAt !== undefined) {
						lastWarmedAt = Math.max(lastWarmedAt ?? 0, item.diagnostic.lastWarmedAt);
					}
					// 新一次有效主会话诊断已衔接之前的保温事实，不再把旧保温事件沿用到更晚请求。
					lastCacheWarming = undefined;
				}
			} else {
				const raw = item.diagnostic && typeof item.diagnostic === 'object' && !Array.isArray(item.diagnostic)
					? item.diagnostic as Record<string, unknown>
					: undefined;
				if (!raw ? !forkedFrom : (raw.sessionId === id || (raw.sessionId === undefined && !forkedFrom))) {
					// 最新前缀记录损坏时清空旧基准并标记 invalid，绝不拿陈旧指纹冒充上一次发送。
					prefixBaseline = undefined;
					hadInvalidPrefixBaseline = true;
					lastCacheWarming = undefined;
				}
			}
			return;
		}
		if (item.type === 'cache-warming') {
			if (isSavedCacheWarmingEvent(item.event) && item.event.sessionId === id) {
				lastCacheWarming = item.event;
				if (item.event.state === 'warmed') lastWarmedAt = Math.max(lastWarmedAt ?? 0, item.event.at);
			}
			return;
		}
		if (isQueueEntry(item) || item.type === 'chat-tasks' || item.type === 'delivery') return;
		if (item.type === 'approval' && item.sideChatId) return;
		if (item.type === 'request' && item.snapshot.media) return;
		if (item.type === 'file-change') {
			// 后台命令可以在本轮结束之后提交变更。只归入原任务，不改变其运行状态。
			const owner = runs.get(item.taskId);
			if (!owner) throw new Error('对话中的任务记录顺序无效。');
			(owner.fileChanges ??= []).push(item.receipt);
			return;
		}
		if ((item.type === 'request' || item.type === 'file-summary' || item.type === 'rollback')
			&& finished.has(item.taskId)) return;
		if (item.type === 'start') {
			const { task, model } = item;
			if (runs.has(task.id)) throw new Error('对话中的任务编号无效或重复。');
			startIndex.set(task.id, at);
			runs.set(task.id, {
				request: task.request,
				model,
				state: { taskId: task.id, turn: 0, messages: [], pendingCalls: [], status: 'interrupted',
					...(count(task.createdAt) && task.createdAt > 0 ? { createdAt: task.createdAt } : {}) },
				step: { phase: 'starting', turn: 0 },
			});
			return;
		}
		const run = runs.get(item.taskId);
		if (!run) throw new Error('对话中的任务记录顺序无效。');
		rememberAudit(run, item);
		if (item.type === 'subagent-report') {
			run.subagentReport = item.report;
			return;
		}
		// 用户可以在任务结束后手动整理聊天，摘要用量仍归入这段记录。
		if (finished.has(item.taskId) && !(item.type === 'auxiliary-usage' && item.usage.kind === 'summary')) {
			throw new Error('对话中的任务记录顺序无效。');
		}
		const { state } = run;
		switch (item.type) {
			case 'messages': {
				const last = state.messages.at(-1);
				const currentReplyId = assistantMessageId(state);
				// 流式思考可能先于插话写入。同轮的回复仍需排在插话之后。
				const draft = last?.incomplete && item.messages.some(({ role, id }) => role === 'user' && id?.startsWith('steer:'))
					&& (last.id === currentReplyId || last.id?.startsWith(`${currentReplyId}:retry:`))
					? state.messages.pop() : undefined;
				for (const message of item.messages) {
					const previous = state.messages.at(-1);
					if (message.id && previous?.id === message.id && previous.incomplete) state.messages[state.messages.length - 1] = message;
					else state.messages.push(message);
					if (message.role === 'assistant' && !message.incomplete && !message.local) {
						state.pendingCalls = message.toolCalls ?? [];
						if (!prefixBaseline) hasPriorMainRequest = true;
					}
					if (message.role === 'tool') {
						state.pendingCalls = state.pendingCalls.filter((tool) => tool.id !== message.toolCallId);
					}
				}
				if (draft) state.messages.push(draft);
				if (item.step) {
					run.step = item.step;
					state.turn = item.step.turn;
				}
				break;
			}
			case 'subagent-result':
				// 旧版校验检查点只用于保证会话可读，正文和收件回执由各自的记录恢复。
				break;
			case 'approval': {
				const { callId, phase, outcome, target, fileCreate } = item.approval;
				if (!item.sideChatId) run.lastApproval = { callId, phase, outcome, target, fileCreate };
				break;
			}
			case 'request':
				// 旧报告没有来源版本。只取本轮明确选中的本地文档解析快照作为回放补充。
				if (/^aux:(?:pdf|document):/u.test(item.snapshot.requestId)) {
					for (const { path, fingerprint } of item.snapshot.inputs ?? []) {
						if (fingerprint && run.request.refs.some((ref) => ref.path === path && ref.kind !== 'folder' && !ref.lines)) {
							(run.legacyAttachmentVersions ??= new Map()).set(path, fingerprint);
						}
					}
				}
				break;
			case 'failure':
			case 'stream':
			case 'boundary':
			case 'file-summary':
			case 'rollback':
				// 请求快照与失败事实只作审计，不改变恢复出来的对话状态。
				break;
			case 'step':
				run.step = item.step;
				state.turn = item.step.turn;
				break;
			case 'destination':
				run.destination = { address: item.address, fingerprint: item.fingerprint, route: item.route };
				break;
			case 'plan-enter':
				if (run.request.intent || run.request.approvedPlanTaskId || run.request.goalRound || run.request.target) {
					throw new ConversationRecordError('无效的计划模式切换。');
				}
				run.request = { ...run.request, intent: 'plan' };
				break;
			case 'history-summary': {
				const taskIds = [...runs.keys()];
				const through = taskIds.indexOf(item.summary.throughTaskId);
				if (through === -1 || through >= taskIds.indexOf(item.taskId)) throw new ConversationRecordError('聊天摘要超出原对话范围。');
				run.historySummary = item.summary;
				break;
			}
			case 'prompt-context':
				if (item.checkpoint.after > state.messages.length) throw new ConversationRecordError('上下文检查点超出已保存的消息范围。');
				(run.promptCheckpoints ??= []).push(item.checkpoint);
				break;
			case 'tool-window':
				if (isSavedToolWindow(item.window) && item.window.after <= state.messages.length) (run.toolWindows ??= []).push(item.window);
				break;
			case 'context-delivery':
				if (isSavedContextDelivery(item.delivery) && item.delivery.after <= state.messages.length) (run.deliveries ??= []).push(item.delivery);
				break;
			case 'run-summary':
				if (item.summary.throughMessage > state.messages.length || item.summary.throughMessage <= (run.runSummary?.throughMessage ?? 1)) {
					throw new ConversationRecordError('任务交接摘要超出已保存的进度范围。');
				}
				run.runSummary = item.summary;
				break;
			case 'context-compaction':
				if (item.compaction.throughMessage !== undefined && item.compaction.throughMessage !== run.runSummary?.throughMessage) {
					throw new ConversationRecordError('压缩记录与任务交接摘要的范围不符。');
				}
				state.contextCompaction = item.compaction;
				break;
			case 'video-item':
				(run.videoItems ??= []).push(item.item);
				break;
			case 'pdf-item':
				(run.pdfItems ??= []).push(item.item);
				break;
			case 'file-item':
				(run.fileItems ??= []).push(item.item);
				break;
			case 'video-analysis':
				run.videoAnalysis = item.content;
				run.videoAnalysisKeys = item.keys;
				run.videoAnalysisSources = item.sources;
				break;
			case 'file-analysis':
				run.fileAnalysis = item.content;
				run.fileAnalysisKeys = item.keys;
				run.fileAnalysisIncludesPdf = item.includesPdf;
				run.fileAnalysisIncludesImages = item.includesImages;
				break;
			case 'auxiliary-usage':
				(state.auxiliaryUsage ??= []).push(item.usage);
				break;
			case 'retry': {
				const retry = { ...item.retry };
				const checkpoint = state.messages.at(-1);
				if (checkpoint?.incomplete && checkpoint.id === retry.event.messageId && !checkpoint.content) {
					state.messages.pop();
					if (!retry.blocks && checkpoint.thinkingBlocks?.length) {
						// 旧记录把已完成的思考和重试前的正文分开保存。
						const draft = retry.draft ?? { content: '' };
						retry.draft = { ...draft, thinkingBlocks: [...checkpoint.thinkingBlocks, ...(draft.thinkingBlocks ?? [])] };
					}
				}
				(run.retries ??= []).push({ ...retry, beforeMessage: state.messages.length });
				break;
			}
			case 'finish': {
				state.status = item.status;
				state.turn = item.turn;
				state.error = item.error;
				if (item.finishedAt !== undefined) state.finishedAt = item.finishedAt;
				if (item.resumed) state.resumed = true;
				if (item.deliveryUnconfirmed) state.deliveryUnconfirmed = true;
				run.partial = item.partial;
				run.finalized = true;
				finished.add(item.taskId);
				const plan = run.request.approvedPlanTaskId ? runs.get(run.request.approvedPlanTaskId) : undefined;
				if (plan?.request.intent === 'plan' && (item.status === 'done' || item.status === 'file-changes-done')) plan.planArchived = true;
				break;
			}
			// fork 与 replaceFrom 直接喂内存数组，绕过磁盘校验；这里保持与磁盘一致的拒绝行为。
			default:
				throw new ConversationRecordError('对话记录格式无效。');
		}
	};
	const finish = (): ConversationSnapshot => {
		for (const run of runs.values()) restoreInterruptedDraft(run);
		// 失败/取消/空结果不推进候选基准：候选时刻只取最近确认成功（或旧记录未标明结果）的诊断，
		// 最近实际派发时刻另取诊断与已派发审计事实的较大值（覆盖进程在最终诊断前中断的情况）。
		const restoredBaseline = prefixBaseline && lastPrefixConfirmedAt !== undefined && lastPrefixConfirmedAt > prefixBaseline.at
			? { ...prefixBaseline, at: lastPrefixConfirmedAt } : prefixBaseline;
		const prefixDispatchAt = Math.max(lastPrefixDiagnosticAt ?? 0, lastMainDispatchedAt ?? 0) || undefined;
		return { id, ...(kind && { kind }), ...(forkedFrom ? { forkedFrom } : {}), ...(forkRoot ? { forkRoot } : {}),
			runs: [...runs.values()], ...(manualCompaction && { manualCompaction }), ...(queue.size ? { queue: [...queue.values()] } : {}),
			...(subagents.length ? { subagents } : {}), ...(sideRecords.size ? { sideRecords: [...sideRecords.values()] } : {}),
			...(restoredBaseline && { prefixBaseline: restoredBaseline }),
			...(prefixDispatchAt !== undefined && { prefixDispatchAt }),
			...(!prefixBaseline && hadInvalidPrefixBaseline && { hadInvalidPrefixBaseline: true as const }),
			...(!prefixBaseline && !forkedFrom && hasPriorMainRequest && { hasPriorMainRequest: true as const }),
			...(lastCacheWarming && { lastCacheWarming }),
			...(lastWarmedAt !== undefined && { lastWarmedAt }) };
	};
	return { observe, finish };
}

import type { ExternalRequestFacts, GeneratedMediaRef, ToolCompletionIssue, ToolContext, ToolImpact, ToolProgress, ToolResult } from '../../types';
import { receiptError, toolFailure } from '../toolErrors';

/** 每次调用独立持有。发送、收到响应和完成发布分开记，交付失败不能抹掉已经发生的操作。 */
export function trackExternal(ctx: Pick<ToolContext, 'completion'>, kind: ExternalRequestFacts['kind'], verify: () => void) {
	const facts: ExternalRequestFacts = { kind, state: 'not-sent' };
	const completion = ctx.completion;
	if (completion) {
		completion.externalRequest = facts;
		completion.verifyDelivery = verify;
	}
	return {
		facts,
		sent: () => { facts.state = 'uncertain'; },
		responded: () => { facts.state = 'responded'; },
		saved(media: GeneratedMediaRef) {
			facts.saved = { ...media };
			if (completion) completion.fileCommitted = true;
		},
	};
}

export function externalFailure(request: ExternalRequestFacts) {
	if (request.state === 'not-sent') return;
	const media = request.kind === 'media';
	const label = media ? 'Media request' : 'MCP call';
	if (request.state === 'uncertain') {
		return { code: request.kind + '-outcome-unknown',
			message: `${label} may have been sent, and the outcome is not yet confirmed. Check server records first and do not resubmit.` };
	}
	request.deliveryFailed = true;
	return { code: request.kind + '-result-processing-failed',
		message: request.saved ? 'Media file was saved, but receipt delivery failed. Check the original save location and records; do not resubmit.'
			: `${label} received a server response, but result processing or delivery failed. Check the original task and server records first; do not resubmit.` };
}

function browserFailureCode(progress: Extract<ToolProgress, { kind: 'browser' }>) {
	if (progress.stop === 'uncertain') return 'browser-outcome-unknown';
	if (progress.completed === progress.total) return 'browser-result-processing-failed';
	if (progress.completed) return 'browser-partial';
	return progress.stop === 'denied' ? 'tool-not-authorized' : 'browser-stopped';
}

export function progressFailure(progress: ToolProgress, error: unknown) {
	if (progress.kind === 'archive' || progress.kind === 'batch') {
		const done = progress.kind === 'archive' ? progress.ids.length : progress.completed;
		return { code: 'batch-partial', message: `Confirmed ${done}/${progress.total} operations. Check the recorded changes before continuing. Do not replay the entire batch.` };
	}
	if (progress.kind === 'backup') {
		const { code, message } = toolFailure(error);
		return { code, message: message.slice(0, 1000) + ' File change not confirmed. Check the file. Backup saved to: ' + progress.backup };
	}
	if (progress.kind === 'browser') return {
		code: browserFailureCode(progress),
		message: `Browser actions confirmed ${progress.completed}/${progress.total} step(s). Check the current page and do not replay the entire batch.`,
	};
	if (progress.kind === 'memory') return { code: 'memory-result-processing-failed',
		message: `Long-term memory was ${progress.action === 'saved' ? 'saved' : 'removed'}, but receipt processing failed. Check current memory and do not repeat the operation.` };
	if (progress.kind === 'deleted') return { code: 'conversation-partial',
		message: `Deleted conversation(s) ${progress.ids.join(', ')}, but follow-up processing did not finish. Check the conversation list first.` };
	const target = `Conversation ${progress.id}`;
	if (progress.kind === 'publication') {
		const label = progress.operation === 'fork' ? 'Fork ' : 'Conversation ';
		return { code: progress.status === 'present' ? 'conversation-partial' : 'conversation-outcome-unknown',
			message: label + progress.id + (progress.status === 'present'
				? ' was written but follow-up did not finish.' : ' may have been written. The outcome is unknown.')
				+ ' Check the existing record and do not repeat creation or delivery.' };
	}
	if (progress.kind === 'delivery') return { code: 'conversation-partial', message: target
		+ (progress.status === 'created' ? ' was created but has not started.' : progress.status === 'started' ? ' started, but the receipt did not complete.' : ' received the message, but the receipt did not complete.')
		+ ' Check existing conversations and do not redeliver.' };
	const code = 'conversation-partial';
	switch (progress.pending) {
		case 'rename': return { code, message: target + (progress.archived ? ' was archived' : ' was unarchived')
			+ ', but the title update did not complete. Check the current title first and retry only the rename.' };
		case 'workspace': return { code, message: `Forked ${target}, but workspace inheritance did not finish and execution mode was not saved. Check the existing fork and do not fork again.` };
		case 'mode': return { code, message: `Forked ${target}, but saving execution mode was not confirmed. Check the existing fork and do not fork again.` };
		default: return { code: 'state-result-processing-failed', message: `${target} was updated, but receipt processing failed. Check existing records and do not repeat.` };
	}
}

/** 独立保存每一条记录，写入失败只留下固定分类，不再抛出原始异常。 */
export async function recordCompletion(issues: Set<ToolCompletionIssue>, issue: ToolCompletionIssue, record: () => Promise<void> | undefined) {
	try { await record(); }
	catch { issues.add(issue); }
}

/** 只包围已经完成操作后的附属步骤。审批、开始审计与实际写入失败必须原样阻止操作。 */
export async function recordAfterCommit(ctx: Pick<ToolContext, 'completion'>, issue: ToolCompletionIssue, record: () => Promise<void> | undefined) {
	if (ctx.completion) return recordCompletion(ctx.completion.issues, issue, record);
	// 直接准备的调用没有执行器可交付结构化警告，使用固定、安全的回执异常。
	try { await record(); }
	catch { throw receiptError('file'); }
}

/** 以已经生成的结果确定结束状态。记录端可能已经写入才拒绝，禁止补发冲突的结束事件。 */
export async function completeToolResult(ctx: Pick<ToolContext, 'recordAudit' | 'batchEntry'>, result: ToolResult, options: {
	started?: { tool: string; readOnly: boolean; destructive: boolean; operation?: string; impacts?: ToolImpact[] };
	completion?: ToolContext['completion'];
	code?: string;
	failureMessage?: string;
}): Promise<ToolResult> {
	const { started, completion, failureMessage } = options;
	const progress = completion?.progress;
	const code = progress?.kind === 'browser' && progress.stop ? browserFailureCode(progress) : options.code;
	const issues = new Set(completion?.issues);
	for (const issue of result.execution?.completionIssues ?? []) issues.add(issue);
	const details = () => ({
		...(completion?.progress && { progress: { ...completion.progress } }),
		...(completion?.externalRequest && { externalRequest: { ...completion.externalRequest } }),
		...(completion?.fileCommitted && (ctx.batchEntry || completion.externalRequest || result.isError || issues.size > 0) && { fileCommitted: true as const }),
		...(issues.size > 0 && { completionIssues: [...issues] }),
	});
	const { callId, approvalId } = result;
	if (started) await recordCompletion(issues, 'tool-audit-end', () => ctx.recordAudit?.({
		kind: 'tool', phase: 'end', at: Date.now(), callId, approvalId, ok: !result.isError, code, ...started, ...details(),
	}));
	if (failureMessage !== undefined || issues.size) {
		await recordCompletion(issues, 'error-audit', () => ctx.recordAudit?.({
			kind: 'error', at: Date.now(), phase: 'tool', id: callId, retryable: false,
			code: failureMessage !== undefined && code ? code : 'tool-completion-incomplete',
			message: failureMessage ?? 'Post-execution recording or processing was incomplete. Verify the result first to avoid repeating the operation.',
		}));
	}
	if (!started && !issues.size && !completion?.externalRequest) return result;
	// 权限事实以开始时核定的保护范围为准，工具自己的结果不能覆盖它。
	const execution = { ...result.execution, ...details() };
	if (!completion?.progress) delete execution.progress;
	if (started) {
		if (started.operation) execution.operation = started.operation;
		if (started.impacts) execution.impacts = started.impacts;
		execution.readOnly = started.readOnly;
		if (started.destructive || execution.destructive !== undefined) execution.destructive = started.destructive;
	}
	return { ...result, execution };
}

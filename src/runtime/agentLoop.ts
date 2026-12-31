import { residentPath } from '../orchestration/memoryV2/resident';
import { memoryV2ReceiptMarker } from '../orchestration/memoryV2/receiptMarker';
import { askUserQuestionName } from '../tools/askUserQuestion';
import { flushToolWindow, restoreToolWindowHost, type ToolWindowHost } from '../tools/toolWindow';
import { flushDeliveries } from '../orchestration/context/contextDelivery';
import { realpath } from 'node:fs/promises';
import { clearProgramEvidence } from '../tools/programmaticRead';
import { clearNoteEvidence } from '../tools/noteEvidence';
import { obsidianSearchToolName } from '../tools/workspaceTools';
import { deferredInvokeName, isDeferredTool } from '../tools/deferredTools';
import { relative, resolve } from 'node:path';
import { taskMessage } from '../orchestration/context/contextBuilder';
import { directoryWriteGuard } from '../orchestration/context/promptContext';
import { pauseRun } from '../orchestration/runResume';
import { knowledgeLookupToolName } from '../orchestration/knowledge/chatRun';
import { SkillSteeringError } from '../skills/mentions';
import type { McpManager } from '../tools/external/mcp';
import { createMcpRun, type McpPromptWindow } from '../tools/external/mcpTools';
import { checkCitedAmounts } from './citedAmounts';
import { webFetchToolName, webSearchToolName } from '../tools/external/webTools';
import { readOnlySkillTools } from '../tools/skillTools';
import { backupToolName, deleteToolName } from '../tools/backupTools';
import { chatTaskToolNames } from '../tools/chatTaskTools';
import { planDraftToolNames, submitPlanToolName } from '../tools/planTools';
import { contactSubagentTool, manageSubagentsTool, reportToParentTool, subagentOperation, subagentSubmissionInstruction } from '../tools/subagentTools';
import { isWithinPath, resolveToolPath, toolAbsolutePath } from '../tools/support/pathUtils';
import { toolSignature } from '../tools/support/toolSignature';
import type { AgentLoop, Message, ModelCoordinator, RunContext, RunEvent, RunState, SubagentNote, ToolCall, ToolContext, ToolCoordinator, ToolResult } from '../types';
import { calculationReply } from './calculationReply';
import { batchAdmission, hasNewInboxMessage, readSteering, waitForTurnInput } from './toolAdmission';
import { isSteeringMessage, latestIncompleteReply, mayHaveStoppedEarly, newContinuationText } from './continuationText';
import { chatAcknowledgement, tableOnlyReply, wantsOnlyTable } from './explicitReply';
import { InitialContextBudgetError } from './modelCoordinator';
import { explicitNoteTargets } from './noteTargets';
import { assistantMessageId } from './runState';
import { heldReply, nextTurnAction } from './turnDecision';
import { declinedQuestion, deliveryGap, deliveryReminder, type DeliveryGap } from './deliveryCheck';

const MAX_UNCHANGED_RESULTS = 3;
/** 连续超过两分钟未输出正文时，在下一次模型调用附加临时阶段性说明提醒。 */
export const PROGRESS_UPDATE_INTERVAL_MS = 2 * 60 * 1000;
const fileChangeTools = new Set(['Write', 'Edit', 'NotebookEdit', deleteToolName]);
const resumeTools = new Set([askUserQuestionName, 'Read', 'Glob', 'Grep', obsidianSearchToolName, webSearchToolName, webFetchToolName, ...readOnlySkillTools, ...fileChangeTools,
	contactSubagentTool, manageSubagentsTool, reportToParentTool, 'wait_agent', 'review_subagent_result', 'read_subagent_result', backupToolName, ...chatTaskToolNames, ...planDraftToolNames]);
const repeatedToolsError = 'Tools repeatedly returned the same result; stopped repeating operations.';
const pendingResume = 'Not executed before exit. Complete this step when resuming; file modifications still require fresh confirmation.';
const legacyPendingResume = '退出前未执行。继续任务时需要重新请求确认。';
const legacyPendingResumeV2 = '退出前未执行。继续任务时请补做此步骤，修改文件仍需重新请求确认。';
const outputContinuation: Message = {
	role: 'user',
	content: 'The previous reply was truncated. Continue the original task from where it stopped, preserve the formatting, and avoid repeating written text or completed actions. If a tool is needed, emit a complete tool call.',
};
const earlyEndReminder: Message = {
	role: 'user',
	content: 'The previous turn ended with neither reply text nor tool calls. If the previous reply was unfinished, continue from where it stopped. If executable steps remain, continue the original task without repeating already output text or succeeded operations. If everything is complete or user input is needed, conclude directly.',
};

function skippedResults(calls: ToolCall[], content: string): Message[] {
	return calls.map((call) => ({ role: 'tool', toolCallId: call.id, toolName: call.name, isError: true, skipped: true, content }));
}

// 暂停时只让尚未提交的失败调用保留在待办中，防止恢复后再次执行。
function canPauseBeforeReceipt(result: ToolResult) {
	const request = result.execution?.externalRequest;
	return result.isError && !result.execution?.progress && !result.execution?.fileCommitted && (!request || request.state === 'not-sent');
}

function toolResultMessage(call: ToolCall, result: ToolResult, skipped?: boolean, activeMs?: number): Message {
	// 运行中会话也仅保留引用。只有当前请求核对版本、接收方和授权后才投影正文。
	const ref = result.memoryV2Receipt;
	return {
		role: 'tool', content: ref ? memoryV2ReceiptMarker(ref.tool, ref.token) : result.content, toolCallId: call.id,
		toolName: call.name, isError: result.isError, skipped: skipped || undefined,
		toolDurationMs: result.durationMs,
		...(activeMs !== undefined && { toolActiveMs: activeMs }),
		...(result.approvalId && { approvalId: result.approvalId }),
		...(result.execution && { execution: result.execution }),
		...(result.shellStatus && { shellStatus: result.shellStatus }),
		...(result.approvalReview && { approvalReview: result.approvalReview }),
		...(result.noteChange && !skipped && !result.isError && { noteChange: result.noteChange }),
		...(result.fileReads && !skipped && !result.isError && { fileReads: result.fileReads }),
		...(result.fileRead && !skipped && !result.isError && { fileRead: result.fileRead }),
		// 命令失败也可能已经改了文件，观测到的改动照常记录。
		...(result.changedPaths?.length && !skipped && { changedPaths: result.changedPaths }),
		...(result.imageRefs?.length && !skipped && !result.isError && { imageRefs: result.imageRefs }),
		...(result.generatedMedia?.length && !skipped && !result.isError && { generatedMedia: result.generatedMedia }),
		...(result.generatedVideoJobId && !skipped && { generatedVideoJobId: result.generatedVideoJobId }),
		...(result.memoryV2Receipt && { memoryV2Receipt: result.memoryV2Receipt }),
	};
}

const submissionReminderId = 'scribe-submission-reminder';

function collaborationMessages(notes: readonly SubagentNote[], existing: readonly Message[], child?: string): Message[] {
	const seen = new Set(existing.flatMap(({ subagentActivity }) => subagentActivity ? [subagentActivity.id] : []));
	return notes.flatMap(({ id, from, agentName, kind, text, review }): Message[] => {
		if (seen.has(id) || (kind === 'result' && review && review.status !== 'pending')) return [];
		const activity = kind === 'result' || kind === 'question' ? kind
			: kind === 'exception' || kind === 'message' && from !== 'user' ? 'instruction'
				: child && kind === 'answer' ? 'instruction' : undefined;
		if (!activity) return [];
		seen.add(id);
		return [{
			id: `subagent:${id}`, role: activity === 'instruction' ? 'user' : 'assistant', content: text, local: true,
			subagentActivity: { id, agentId: from, agentName: agentName ?? (from === 'root' ? '主聊天' : from), kind: activity,
				...(kind === 'result' && review?.status === 'pending' && { review: 'pending' as const }) },
		}];
	});
}

function activeElapsedSinceText(messages: readonly Message[]): number {
	let elapsed = 0;
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index]!;
		if (isSteeringMessage(message) || (message.role === 'user' && !message.subagentActivity)) break;
		if (message.role === 'assistant' && !message.incomplete && !message.local && message.content.trim()) break;
		if (message.role === 'assistant' && message.metrics?.modelMs) elapsed += Math.max(0, message.metrics.modelMs);
		if (message.role === 'tool') elapsed += Math.max(0, message.toolActiveMs ?? message.toolDurationMs ?? 0);
	}
	return elapsed;
}

function assistantReply(state: RunState, response: Awaited<ReturnType<ModelCoordinator['nextTurn']>>, content: string, raw: boolean, toolCalls?: ToolCall[],
	extra?: { progressUpdate?: true; segmentSummary?: string }): Message {
	const message: Message = {
		role: 'assistant', id: response.id ?? assistantMessageId(state), content, toolCalls,
		truncated: response.stopReason === 'limit' ? true : undefined,
		metrics: response.metrics,
		reportedUsage: response.reportedUsage, requestAttempt: response.attempt, requestSend: response.send,
		usageReportStatus: Object.keys(response.reportedUsage ?? {}).length ? 'reported' : 'not-reported',
		...(response.goalReportRequired && { goalReportRequired: true }),
		...(extra?.progressUpdate && { progressUpdate: true as const }),
		...(extra?.segmentSummary && { segmentSummary: extra.segmentSummary }),
		...(response.estimatedUsage && { estimatedUsage: response.estimatedUsage }),
		...(response.usageStatus === 'provisional' && { usageStatus: response.usageStatus }),
	};
	if (raw) return { ...message, rawAssistant: response.raw };
	if (response.raw.responseId) message.providerResponseId = response.raw.responseId;
	message.usage = response.usage ?? response.raw.usage;
	const thinkingBlocks = response.raw.content.flatMap((block, contentIndex) =>
		block.type === 'thinking' && !block.redacted && block.thinking ? [{
			type: block.type, thinking: block.thinking, durationMs: block.durationMs, contentIndex,
		}] : []);
	const textIndex = response.raw.content.findIndex((block) => block.type === 'text');
	return { ...message, thinkingBlocks: thinkingBlocks.length ? thinkingBlocks : undefined, textIndex: textIndex > 0 ? textIndex : undefined };
}

function* savedResults(messages: Message[]) {
	let calls = new Map<string, ToolCall>();
	for (const message of messages) {
		if (message.role === 'user' && message.id?.startsWith('steer:')) yield { steering: true as const };
		if (message.role === 'assistant' && !message.incomplete) calls = new Map(message.toolCalls?.map((call) => [call.id, call]));
		if (message.role !== 'tool' || !message.toolCallId) continue;
		const call = calls.get(message.toolCallId);
		const pending = message.skipped && (message.content === pendingResume || message.content === legacyPendingResume || message.content === legacyPendingResumeV2);
		if (call && (!message.skipped || pending)) {
			yield { call, pending, result: { callId: call.id, content: message.content, isError: message.isError ?? false } };
		}
	}
}

function fileChangePathKey(call: ToolCall): string {
	return call.name === 'NotebookEdit' ? 'notebook_path' : 'file_path';
}

function fileChangeSignature(call: ToolCall, path: string): string {
	const input = { ...(call.input as Record<string, unknown>), [fileChangePathKey(call)]: path };
	if (call.name === 'Edit' && input.replace_all === undefined) input.replace_all = false;
	if (call.name === 'NotebookEdit') {
		if (input.edit_mode === undefined) input.edit_mode = 'replace';
		if (input.edit_mode === 'delete' && input.new_source === undefined) input.new_source = '';
	}
	return toolSignature({ ...call, input });
}

export function createAgentLoop(models: ModelCoordinator, tools: ToolCoordinator, mcp?: McpManager): AgentLoop {
	const windows = new Map<string, McpPromptWindow>();
	return {
		async run(context, initialState) {
			const { target } = context.task.request;
			const shared = Boolean(!target && !context.sideChat && !context.subagentId && !context.delegatedRun && !context.isolatedAgent
				&& !context.task.request.intent && context.task.request.conversationKind !== 'dialog');
			const key = JSON.stringify([context.task.request.conversationId, context.model, context.cwd, context.permissions.executionMode]);
			const window = shared && mcp ? windows.get(key) ?? {} : undefined;
			if (window) {
				windows.delete(key);
				windows.set(key, window);
				if (windows.size > 128) windows.delete(windows.keys().next().value!);
			}
			// 跨轮窗口只认会话记录：改写、替换或分叉后不会留下内存里已被删去的未来状态，重启与淘汰后也能复原。
			const toolWindow: ToolWindowHost = shared ? restoreToolWindowHost(context) : {};
			const base = { ...context, toolWindow: context.toolWindow ?? toolWindow };
			const ctx = mcp ? { ...base, mcpRun: createMcpRun(mcp, target?.kind === 'mcp' ? target.id : undefined,
				context.task.request.conversationKind === 'dialog', window) } : base;
			let state = initialState;
			const { signal, observer, task, collaboration } = ctx;
			const resuming = initialState.status === 'interrupted';
			let outputSoFar: string | undefined;
			let progressVersion = 0;
			const toolOutcomes = new Map<string, { content: string; isError: boolean; unchanged: number; progressVersion: number }>();
			const priorWrittenPaths = new Set<string>();
			const completedChanges = new Set<string>();
			const pendingOverwrites = new Set<string>();
			const pendingNotePaths = new Set<string>();
			let failedResumeCreation: string | undefined;
			let resumePrompt: Message | undefined;
			const update = async (patch: Partial<RunState>) => {
				state = { ...state, ...patch };
				const event = { type: 'state' as const, state };
				try {
					await ctx.record?.(event);
				} finally {
					observer.onEvent?.(event);
				}
			};
				let mailboxWaitDuringCall = 0;
				let autoReviewMsDuringCall = 0;
				const waitInMailbox: NonNullable<RunContext['waitInMailbox']> = async (wait) => {
					const startedAt = Date.now();
					await update({ waitingForMailbox: true, mailboxWaitStartedAt: startedAt });
					observer.onWork?.(task.id, false);
					try { return await waitForTurnInput(ctx, wait); }
					finally {
						const waited = Math.max(0, Date.now() - startedAt);
						mailboxWaitDuringCall += waited;
						if (!signal.aborted) {
							await update({ waitingForMailbox: false, mailboxWaitStartedAt: undefined,
								mailboxWaitMs: (state.mailboxWaitMs ?? 0) + waited });
						}
					}
				};
				context.waitInMailbox = waitInMailbox;

				const stopAtLimit = (error: string) => update({
					status: 'limit', error, pendingCalls: [],
					messages: [...state.messages, ...skippedResults(state.pendingCalls, error)],
				});

				const approve: NonNullable<ToolContext['approve']> = async (approval, _identity, approvalId) => {
					signal.throwIfAborted();
					const decide = ctx.permissions.executionMode === 'auto-review' && !approval.humanRequired ? ctx.reviewTool : observer.approve;
					if (!decide) return false;
					const userDecides = decide === observer.approve;
					const startedAt = userDecides ? 0 : performance.now();
					if (userDecides) observer.onWork?.(task.id, false);
					await update({ status: 'awaiting-approval' });
					let stop: () => void = () => {};
					const cancelled = new Promise<false>((resolve) => {
						stop = () => resolve(false);
						signal.addEventListener('abort', stop, { once: true });
					});
					try {
						return !signal.aborted && await Promise.race([decide(approval, signal, approvalId), cancelled]);
					} finally {
						signal.removeEventListener('abort', stop);
						if (!userDecides) autoReviewMsDuringCall += Math.max(0, performance.now() - startedAt);
						if (!signal.aborted) {
							await update({ status: 'running' });
							if (userDecides) observer.onWork?.(task.id, true);
						}
					}
				};

			try {
				signal.throwIfAborted();
				const explicit = resuming && !ctx.sideChat ? explicitNoteTargets(task.request.instruction, ctx.cwd) : undefined;
				const vaultRoot = resuming ? await realpath(ctx.cwd) : ctx.cwd;
				const notePath = (name: string) => {
					const path = resolve(ctx.cwd, name);
					return isWithinPath(ctx.cwd, path) ? resolve(vaultRoot, relative(ctx.cwd, path)) : path;
				};
				const resumeTargets = new Set(Array.from(explicit?.keys() ?? [], notePath));
				const mayWrite = (path: string) => !resumeTargets.size || resumeTargets.has(notePath(path));
				const fileTarget = (call: ToolCall) => {
					const value = (call.input as Record<string, unknown> | undefined)?.[fileChangePathKey(call)];
					return typeof value === 'string' && value.trim() ? value : undefined;
				};
				const canonicalNote = async (target: string) => {
					let requested: string;
					try {
						requested = toolAbsolutePath(ctx.cwd, target);
					} catch {
						return notePath(target);
					}
					if (!ctx.permissions.canWrite(requested)) return notePath(target);
					const direct = await realpath(requested).catch(() => undefined);
					return direct && ctx.permissions.canWrite(direct) ? direct : notePath(target);
				};
				const { canRequestPath } = ctx.permissions;
				const requestContext = resuming ? {
					...ctx,
					subagents: ctx.subagents && { ...ctx.subagents, resuming: true },
					canDescribeTool: (tool: Parameters<typeof ctx.permissions.canCallTool>[0]) =>
						ctx.permissions.canCallTool(tool) && (resumeTools.has(tool.name) || Boolean(tool.mcp)),
					permissions: {
						...ctx.permissions,
						get executionMode() { return ctx.permissions.executionMode; },
						canWrite: (path: string) => ctx.permissions.canWrite(path) && mayWrite(path),
						canRequestPath: canRequestPath && ((path: string, operation: 'read' | 'write') =>
							(operation === 'read' || mayWrite(path)) && canRequestPath(path, operation)),
						canCallTool: (tool: Parameters<typeof ctx.permissions.canCallTool>[0]) =>
							ctx.permissions.canCallTool(tool) && (resumeTools.has(tool.name) || Boolean(tool.mcp)),
					},
				} : ctx;
				const skipContinuation = async (call: ToolCall) => {
					if (call.name === 'Read') {
						const file = fileTarget(call);
						if (file && ctx.resumeEvidence && !pendingNotePaths.has(await canonicalNote(file))) return ctx.resumeEvidence.skipRead(call);
						return;
					}
					if (!fileChangeTools.has(call.name)) return;
					const target = fileTarget(call);
					if (!target) return;
					if (!mayWrite(target)) return 'This file is outside the target scope of this resumed task.';
					const path = await canonicalNote(target);
					const key = fileChangeSignature(call, path);
					if (key === failedResumeCreation) return 'This resumed file creation did not succeed. Continue from the saved result rather than resubmitting the same operation.';
					if (completedChanges.has(key)) return 'This edit already completed; skipped duplicate operation.';
					if (call.name === 'Write' && priorWrittenPaths.has(path) && !pendingOverwrites.has(key)) {
						return 'This file already has saved edits; continue with targeted Edit calls to avoid overwriting prior work.';
					}
					return undefined;
				};
				const remember = (call: ToolCall, { content, isError }: ToolResult) => {
					const signature = toolSignature(call);
					const previous = toolOutcomes.get(signature);
					const sameResult = previous?.content === content && previous.isError === isError;
					// 有新结果后重新累计，避免把后续核对当成旧操作的空转。
					if (!sameResult) progressVersion++;
					const unchanged = sameResult && previous.progressVersion === progressVersion ? previous.unchanged + 1 : 1;
					toolOutcomes.set(signature, { content, isError, unchanged, progressVersion });
				};
				const rememberResumeChange = async (call: ToolCall, kind: 'restored' | 'pending' | 'current') => {
						if (!fileChangeTools.has(call.name) && !(kind === 'pending' && call.name === 'Read')) return;
					const target = fileTarget(call);
					if (!target) return;
					const path = await canonicalNote(target);
					const key = fileChangeSignature(call, path);
					if (kind === 'pending') {
						pendingNotePaths.add(path);
						if (call.name === 'Write' && !completedChanges.has(key)) pendingOverwrites.add(key);
						return;
					}
					completedChanges.add(key);
					if (kind === 'restored') priorWrittenPaths.add(path);
				};
				if (resuming) {
					for (const saved of savedResults(state.messages)) {
						if (saved.steering) {
							progressVersion++;
							continue;
						}
						const { call, pending, result } = saved;
						if (pending) await rememberResumeChange(call, 'pending');
						else {
							// 退出后认领会释放，协作者也能变更清单。续做时重新观察当前结果。
							if (!chatTaskToolNames.has(call.name)) remember(call, result);
							if (!result.isError) await rememberResumeChange(call, 'restored');
						}
					}
					for (const call of state.pendingCalls) await rememberResumeChange(call, 'pending');
					resumePrompt = { role: 'user', content: 'Continue from the saved, verified progress. Reuse valid reads, evidence, and write receipts. Complete only remaining steps; unexecuted writes still need fresh approval.' };
					outputSoFar = latestIncompleteReply(state.messages);
					if (outputSoFar) resumePrompt.content += ' The previous reply was unfinished; continue from the end of the saved text without repeating it.';
				}
				const previous = state.messages.length && resuming ? state.messages : [...state.messages, taskMessage(task.request)];
				const savedCreation = ctx.resumeCreate && !await directoryWriteGuard(requestContext, ctx.resumeCreate.call)
					? ctx.resumeCreate.call : undefined;
				if (savedCreation) await ctx.resumeCreate!.commit();
				await update({ status: 'running', resumed: resuming || undefined, pendingCalls: savedCreation ? [savedCreation] : [], messages: [...previous,
					...skippedResults(state.pendingCalls.filter(({ id }) => id !== savedCreation?.id), pendingResume),
				] });
				const runLocalCall = async (call: ToolCall, saved = false) => {
					if (!saved) await update({ pendingCalls: [call], messages: [...state.messages,
						{ role: 'assistant', id: assistantMessageId(state), content: '', toolCalls: [call] }] });
					// 显式 /knowledge 由应用执行，不受模型工具能力开关或自动检索偏好影响，但仍由工具自身核对授权与权限。
					const command = !saved && ctx.knowledgeCommand?.id === call.id && ctx.knowledge !== undefined;
					const basePermissions = requestContext.permissions;
					const permissions = command ? {
						...basePermissions,
						get executionMode() { return basePermissions.executionMode; },
						canCallTool: (tool: Parameters<typeof basePermissions.canCallTool>[0]) =>
							tool.name === knowledgeLookupToolName || basePermissions.canCallTool(tool),
					} : basePermissions;
					for await (const { result, skipped } of tools.runCalls(state, { ...requestContext, permissions,
						callOrigin: saved ? 'history' : 'internal', resumeCreate: saved ? ctx.resumeCreate : undefined }, approve,
						saved ? skipContinuation : undefined)) {
						if (signal.reason === pauseRun && canPauseBeforeReceipt(result)) signal.throwIfAborted();
						await update({ pendingCalls: [], messages: [...state.messages, toolResultMessage(call, result, skipped)] });
						observer.onEvent?.({ type: 'tool-end', call, result, skipped });
						signal.throwIfAborted();
						return result;
					}
					return undefined;
				};
				if (savedCreation) {
					const result = await runLocalCall(savedCreation, true);
					if (result && !result.isError) await rememberResumeChange(savedCreation, 'current');
					else {
						const target = fileTarget(savedCreation);
						if (target) failedResumeCreation = fileChangeSignature(savedCreation, await canonicalNote(target));
					}
				}
				const finishLocal = async (content: string) => {
					signal.throwIfAborted();
					const next = { ...state, turn: state.turn + 1 };
					await update({ turn: next.turn, status: 'done', messages: [...state.messages,
						{ role: 'assistant', id: assistantMessageId(next), content }] });
				};
				const knowledgeCall = ctx.knowledgeCommand;
				const knowledgeDone = knowledgeCall && state.messages.some((message) =>
					message.toolCallId === knowledgeCall.id || message.toolCalls?.some((item) => item.id === knowledgeCall.id));
				if (knowledgeCall && !knowledgeDone) {
					await runLocalCall(knowledgeCall);
					signal.throwIfAborted();
				}
				const acknowledgement = !resuming && !ctx.subagentId && !ctx.submission && !ctx.delegatedRun
					&& !ctx.goalCommand && !ctx.knowledgeCommand && !ctx.testCleanup && chatAcknowledgement(task.request);
				if (acknowledgement && !ctx.inbox?.().length && !collaboration?.pending().blocking && !(await readSteering(ctx)).length) {
					await finishLocal(acknowledgement);
					return state;
				}
				if (ctx.goalCommand && !resuming) {
					const result = await runLocalCall(ctx.goalCommand);
					const exitCode = result?.execution?.exitCode;
					await finishLocal(typeof exitCode === 'number'
						? `前台命令已结束，退出码为 ${exitCode}。`
						: '没有取得前台命令的退出码。实际结果见工具回执。');
					return state;
				}
				if (ctx.testCleanup && !resuming) {
					const { targets, unmarked } = await ctx.testCleanup();
					let deleted = 0;
					if (targets.length) {
						await update({ turn: state.turn + 1 });
						const result = await runLocalCall({ id: `test-cleanup:${task.id}`, name: 'DeleteConversation',
							input: { conversation_ids: targets.map(({ id }) => id) } });
						if (result && !result.isError) deleted = targets.length;
						else if (result?.content.startsWith('{')) {
							try { deleted = (JSON.parse(result.content) as { deletedIds?: string[] }).deletedIds?.length ?? 0; }
							catch { /* 未收到完整的删除回执。 */ }
						}
					}
					await finishLocal(`找到 ${targets.length} 个明确标记的测试对话，已删除 ${deleted} 个。`
						+ (deleted < targets.length ? ' 遇到拒绝或执行失败，已停止，剩余候选未处理。具体结果见操作记录。' : '')
						+ (unmarked ? ` 另有 ${unmarked} 个未标记对话。若其中有测试对话，可以先在标题加「[测试]」再清理。` : ''));
					return state;
				}
					if (resuming && !ctx.resumeReview && ctx.submission?.staged() && !collaboration?.pending().blocking && !(await readSteering(ctx)).length) {
						await update({ status: 'done', waitingForMailbox: false });
						return state;
					}
					let lateSteering: Awaited<ReturnType<typeof readSteering>> | undefined;
					let earlyEndCheck: 'pending' | 'used' | undefined = state.messages.some(m => m.progressUpdate && !m.toolCalls?.length) ? 'used' : undefined;
					let pendingCheck: DeliveryGap | undefined;
					const ordinaryTask = !task.request.intent && !task.request.goalRound && !task.request.target
						&& !task.request.conversationKind && !task.request.subagentNotice && !task.request.conversationSource
						&& !ctx.submission && !ctx.subagentId && !ctx.sideChat && !ctx.delegatedRun && !ctx.goalCommand
						&& ctx.hookToolBudget === undefined;
					let awaitingCollaboration = false;
					let hookToolBatches = 0;
					let emptyHookReply = false;
					let activeMsSinceText = resuming ? activeElapsedSinceText(state.messages) : 0;
					turns: while (true) {
					signal.throwIfAborted();
					await update({ turn: state.turn + 1 });
					const start = { type: 'turn-start' as const, turn: state.turn };
					await ctx.record?.(start);
					observer.onEvent?.(start);
					const nudge = earlyEndCheck === 'pending';
					const finishing = lateSteering !== undefined || nudge;
					const steering = lateSteering ?? await readSteering(ctx);
					lateSteering = undefined;
					const check = steering.length ? undefined : pendingCheck;
					pendingCheck = undefined;
					if (nudge) earlyEndCheck = 'used';
					const restoring = Boolean(resumePrompt);
					const reminder = resumePrompt ?? (outputSoFar === undefined ? undefined : outputContinuation)
						?? (nudge && !check && !steering.length ? earlyEndReminder : undefined);
					resumePrompt = undefined;
					// 空回复和未验收答复留在时间线里，补查直接接在上次已配对的工具结果之后。
					const messages = reminder === earlyEndReminder || check ? state.messages.slice(0, -1) : state.messages;
					const baseRequest = reminder ? { ...state, messages: [...messages, reminder] } : check ? { ...state, messages } : state;
					const inbox = ctx.inbox?.();
					const received = collaborationMessages(inbox ?? [], state.messages, ctx.subagentId);
					const userNotes: Message[] = (inbox ?? []).flatMap((note) => note.from === 'user'
						? [{ role: 'user', id: `steer:${note.id}`, content: note.text, steerAt: Date.now(),
							taskPrompt: { instruction: note.text.length, references: 0, quotes: 0 } }] : []);
					const answering = inbox?.some(({ kind }) => kind === 'question');
					const turnContext = inbox ? {
						...requestContext,
						inbox: () => inbox,
						subagentPrompt: awaitingCollaboration
							? [requestContext.subagentPrompt, 'Your turn is still in progress. Delegated work was still pending when you tried to finish. Process new messages, verify results, and wait until delegated work settles before delivering the final reply.'].filter(Boolean).join('\n')
							: requestContext.subagentPrompt,
					} : requestContext;
				const deliveredResults = new Set((inbox ?? []).filter(({ kind, review }) =>
					kind === 'result' && review?.status === 'passed').map(({ id }) => id));
				const tableOnly = !ctx.submission && !ctx.subagentId && !ctx.delegatedRun && !task.request.intent
					&& !task.request.goalRound && !task.request.approvedPlanTaskId && !task.request.target
					&& !ctx.goalCommand && !task.request.subagentNotice
					&& !inbox?.some(({ from, kind }) => from === 'user' || kind === 'question')
					&& !steering.length && !state.messages.some(isSteeringMessage)
					&& wantsOnlyTable(task.request.instruction);
				const modelContext = tableOnly || heldReply(collaboration?.pending()) ? {
						...turnContext,
						// 有待处理的分工时，先核对本次模型响应的用途，再显示正文。
						observer: { ...observer, onEvent: (event: RunEvent) => {
							if (event.type !== 'text-delta') observer.onEvent?.(event);
						} },
					} : turnContext;
						// 插话在模型请求成功后才写入记录；先让界面把它排在本次新输出之前。
						for (const message of steering) observer.onEvent?.({ type: 'steer', message });
						const canPromptProgress = activeMsSinceText >= PROGRESS_UPDATE_INTERVAL_MS
							&& !tableOnly
							&& state.turn > 1
							&& !heldReply(collaboration?.pending())
							&& outputSoFar === undefined
							&& !nudge
							&& !restoring
							&& !answering
							&& !steering.length
							&& !userNotes.length;
						let response: Awaited<ReturnType<ModelCoordinator['nextTurn']>>;
						ctx.skillRun?.rememberCommitted(state.messages);
						for (;;) {
							const requestState = steering.length ? { ...baseRequest, messages: [...baseRequest.messages, ...steering] } : baseRequest;
							try {
								const turnRequestContext = { ...modelContext, promptMessageCount: messages.length,
									promptResuming: restoring, ...(check && !inbox?.length && { promptDeliveryCheck: deliveryReminder(check) }),
									...(canPromptProgress && { promptProgressUpdate: true }) };
								response = await models.nextTurn(requestState, turnRequestContext);
								// 上下文组装按实时授权计算结果；工具执行沿用同一份结果，避免复制请求上下文后丢失。
								requestContext.memoryAuthorized = turnRequestContext.memoryAuthorized;
								ctx.memoryAuthorized = turnRequestContext.memoryAuthorized;
								requestContext.memoryV2Access = turnRequestContext.memoryV2Access;
								ctx.memoryV2Access = turnRequestContext.memoryV2Access;
								// 工具执行与本次最终声明/合法发现共用同一允许集合，禁止在复制后的上下文里丢失。
								requestContext.toolAllowList = turnRequestContext.toolAllowList;
								ctx.toolAllowList = turnRequestContext.toolAllowList;
								requestContext.channelTargetAllowList = turnRequestContext.channelTargetAllowList;
								ctx.channelTargetAllowList = turnRequestContext.channelTargetAllowList;
								break;
							} catch (error) {
							// 只在模型请求尚未发出时移除插话并继续原任务。
				if (error instanceof SkillSteeringError) {
					const index = steering.findIndex((message) => message.id === error.messageId);
					if (index < 0) throw error;
					const [dropped] = steering.splice(index, 1);
					ctx.rejectSteering?.([error.messageId.slice('steer:'.length)], error.message);
					if (dropped) observer.onEvent?.({ type: 'steer', message: dropped, dropped: true });
					if (steering.length) continue;
				} else if (error instanceof InitialContextBudgetError && (steering.length || finishing)) {
					ctx.rejectSteering?.(steering.map(({ id }) => id.slice('steer:'.length)));
					for (const message of steering) observer.onEvent?.({ type: 'steer', message, dropped: true });
					steering.length = 0;
				} else { throw error; }
							if (finishing && !collaboration?.pending().blocking) {
								await update(check ? { status: 'partial', error: check.detail } : { status: 'done' });
								break turns;
							}
							if (requestState === baseRequest) throw error;
						}
					}
					signal.throwIfAborted();
					if (steering.length) {
						// 只有模型请求成功后才把插话写入本轮记录，并在同一次写入中移出队列。
						const checkpoint = { type: 'state' as const, state: { ...state, messages: [...state.messages, ...steering] } };
						await ctx.record?.(checkpoint);
						state = checkpoint.state;
						observer.onEvent?.(checkpoint);
						signal.throwIfAborted();
					}
					const truncated = response.stopReason === 'limit';
					const calls = truncated ? [] : response.toolCalls.map((call) => {
						const label = ctx.mcpRun?.label(call.name, call.input);
						return label ? { ...call, label } : call;
					});
					if (ctx.goalCommand && calls.length) throw new Error('本轮命令由应用执行，答复阶段不能调用工具。');
					const finished = response.stopReason === 'end' && calls.length === 0;
					if (finished && ctx.takeSteering) {
						const pending = await readSteering(ctx);
						if (pending.length) lateSteering = pending;
					}
				const progress = finished ? collaboration?.pending(response.deliveredResults) : undefined;
					const held = heldReply(progress);
					awaitingCollaboration = held;
					const segment = outputSoFar === undefined ? response.content : newContinuationText(outputSoFar, response.content);
					const formatted = tableOnly && finished && outputSoFar === undefined ? tableOnlyReply(segment, state.messages) : segment;
					const content = held ? '' : finished && outputSoFar === undefined
						? checkCitedAmounts(task.request.instruction, formatted, state.messages) : formatted;
					// 工具请求保留原始签名，修正后的纯文字用已拼接的正文回放。
					const keepRaw = !held && !truncated && (content === response.content || calls.length > 0);
					if (calls.some((call) => !call.id) || new Set(calls.map((call) => call.id)).size !== calls.length) {
						throw new Error('模型返回了无法配对的工具请求。');
					}
						const next = nextTurnAction(response, content, {
							newInput: finished && (Boolean(lateSteering) || hasNewInboxMessage(ctx, inbox)),
							collaboration: progress,
							checkEmptyReply: ctx.hookToolBudget === undefined && finished && !held && !earlyEndCheck && outputSoFar === undefined
								&& !response.content.trim() && !response.structuredOutput && mayHaveStoppedEarly(state.messages)
								&& !state.messages.some(m => m.role === 'tool' && (m.skipped || m.isError || declinedQuestion(m))),
						});
						// 进度与交付共用一次补查。只在模型自行收尾时判断，插话、截断与协作优先。
						const progressTurn = response.progressOnly ? 'marked' : canPromptProgress || check?.progressOnly ? 'reminded' : undefined;
						const gap = next === 'finish' && (ordinaryTask || progressTurn) && !tableOnly && !inbox?.length
							&& !response.structuredOutput && response.toolsAvailable && outputSoFar === undefined
							? deliveryGap(task.request.instruction, content, state.messages, ctx.cwd, progressTurn, !ordinaryTask) : undefined;
						const recheck = gap && !gap.stop && !earlyEndCheck;
						const progressUpdate = recheck || gap?.progressOnly || (!held && !truncated && content.trim()
							&& (response.progressOnly || (canPromptProgress && calls.length > 0)))
							? true as const : undefined;
						const segmentSummary = !held && response.segmentSummary ? response.segmentSummary : undefined;
						if (content.trim() || canPromptProgress || steering.length || userNotes.length) {
							activeMsSinceText = 0;
						} else {
							activeMsSinceText += Math.max(0, response.metrics?.modelMs ?? 0);
						}
						await update({
							messages: [...state.messages, ...received, ...userNotes, assistantReply(state, response, content, keepRaw, calls, { progressUpdate, segmentSummary })],
							pendingCalls: calls,
						});
						if (inbox?.length) await ctx.acceptInbox?.(inbox.filter(({ id }) => !deliveredResults.has(id)
							|| !response.deliveredResults || response.deliveredResults.has(id)).map(({ id }) => id));
					if (steering.length || userNotes.length) progressVersion++;

					if (next === 'continue-text') {
						outputSoFar = (outputSoFar ?? '') + content;
						continue;
					}
					if (next === 'stop-at-limit') {
						await stopAtLimit('模型的回答被截断，已保留收到的内容。');
						break;
					}
					const hasFinalText = Boolean((outputSoFar ?? '').trim() || content.trim());
					outputSoFar = undefined;
					if (next === 'finish') {
						if (ctx.hookToolBudget !== undefined && !hasFinalText && !emptyHookReply) {
							emptyHookReply = true;
							resumePrompt = { role: 'user', content: 'Please provide the final reply for this task.' };
							continue;
						}
						const latest = collaboration?.pending();
						if (latest?.blocking || hasNewInboxMessage(ctx, inbox)) {
							awaitingCollaboration = true;
							continue;
						}
						const submission = ctx.submission;
						if (submission && !submission.staged()) {
							const explicit = submission.textOnly && /^\[SCRIBE_SUBMISSION\]\r?\n([\s\S]+)\r?\n\[\/SCRIBE_SUBMISSION\]$/u.exec(content.trim())?.[1]?.trim();
							if (explicit) await submission.save(explicit);
							else if (!state.messages.some(({ id }) => id === submissionReminderId)) {
								const text = 'The final draft is still only in this thread. ' + subagentSubmissionInstruction(submission.textOnly);
								await update({ messages: [...state.messages, { id: submissionReminderId, role: 'assistant', local: true, content: text }] });
								continue;
							}
						}
						if (recheck) {
							earlyEndCheck = 'pending';
							pendingCheck = gap;
							continue;
						}
						const remaining = gap ?? (!hasFinalText ? check : undefined);
						await update({ status: remaining ? 'partial' : 'done', waitingForMailbox: false, error: remaining?.detail });
						break;
					}
					if (next === 'incomplete-calls') throw new Error('模型结束了本轮，却没有给出完整的工具请求。');
					if (next !== 'run-tools') {
						if (next === 'check-empty-reply') earlyEndCheck = 'pending';
						continue;
					}
					if (ctx.hookToolBudget !== undefined) {
						const budget = ctx.hookToolBudget;
						if (hookToolBatches >= budget + Math.ceil(budget / 2)) {
							throw new Error(`钩子已执行 ${hookToolBatches} 批工具调用，达到本次运行上限。`);
						}
						hookToolBatches++;
						if (hookToolBatches === budget) {
							resumePrompt = { role: 'user', content: `Initial tool budget exhausted. ${Math.ceil(budget / 2)} tool batch(es) remain; wrap up promptly.` };
						} else if (hookToolBatches === Math.max(1, budget - 2)) {
							resumePrompt = { role: 'user', content: 'This turn is nearing its tool call budget. Finish only necessary operations and prepare the final reply.' };
						}
					}
					const firstWebSearch = task.request.conversationKind === 'dialog' && calls.length > 1
						&& (!response.offeredTools || response.offeredTools.has(webSearchToolName))
						&& !state.messages.some(message => message.role === 'tool' && message.toolName === webSearchToolName && !message.skipped)
						? calls.find(call => call.name === webSearchToolName) : undefined;
						const admission = batchAdmission(ctx, inbox, answering === true, async (call) => {
							if (response.offeredTools && !response.offeredTools.has(call.name)) {
								if (task.request.workspace?.mode === 'directory' && call.name === obsidianSearchToolName) {
									return 'This capability is unavailable in directory workspace mode.';
								}
								if (call.name === deferredInvokeName && call.input && typeof call.input === 'object' && !Array.isArray(call.input)) {
									const targetName = (call.input as { name?: unknown }).name;
									if (typeof targetName === 'string' && !isDeferredTool(targetName) && !targetName.startsWith('mcp__')
										&& response.offeredTools.has(targetName)) {
										return `Tool not authorized: call_tool was not offered in the current request and was not executed. Call ${targetName} directly by name, without call_tool. No further search needed.`;
									}
								}
								return 'Tool not authorized: this tool is unavailable or was not offered in the current request and was not executed. Deliver within the current scope, or use the provided tool-search entry if another capability is genuinely needed.';
							}
							if (firstWebSearch && call.id !== firstWebSearch.id) {
								return 'Dialog mode executes only one web_search in the first batch. Review its result first and answer directly if evidence is sufficient.';
							}
							return resuming ? skipContinuation(call) : undefined;
						});
					const signatures = new Map(calls.map((call) => [call.id, toolSignature(call)]));
					const allStalled = (pending: ToolCall[]) => pending.length > 0 && pending.every((call) => {
						const outcome = toolOutcomes.get(signatures.get(call.id)!);
						return outcome?.progressVersion === progressVersion && outcome.unchanged >= MAX_UNCHANGED_RESULTS;
					});
					if (allStalled(calls) && !await admission.userHasSteered()) {
						await stopAtLimit(repeatedToolsError);
						break;
					}

						mailboxWaitDuringCall = 0;
						autoReviewMsDuringCall = 0;
						let submitted: 'plan' | 'subagent' | undefined;
						for await (const { call, result, skipped, activeMs } of tools.runCalls(state, requestContext, approve,
							(call) => submitted ? Promise.resolve((submitted === 'plan' ? 'Plan' : 'Final draft') + ' already submitted; remaining calls in this batch were not executed.') : admission.skip(call))) {
							if (signal.reason === pauseRun && canPauseBeforeReceipt(result)) signal.throwIfAborted();
							activeMsSinceText += activeMs ?? (Math.max(0, (result.durationMs ?? 0) - mailboxWaitDuringCall) + autoReviewMsDuringCall);
							mailboxWaitDuringCall = 0;
							autoReviewMsDuringCall = 0;
							if (!skipped || !await admission.userHasSteered()) remember(call, result);
							if (!skipped && !result.isError) {
								if (call.name === submitPlanToolName && ctx.plan && task.request.intent === 'plan') submitted = 'plan';
								if (subagentOperation(call) === 'report_result' && ctx.submission?.staged()) submitted = 'subagent';
							}
						if (resuming && !skipped && !result.isError) await rememberResumeChange(call, 'current');
						const message = toolResultMessage(call, result, skipped, activeMs);
						if (result.fileRead) ctx.readDelivery.remember(message, result.fileRead);
						if (message.fileReads) {
							for (const page of message.fileReads) ctx.readDelivery.remember(message, page, ctx.readFiles);
						}
						if ((call.name === 'Read' || call.name === 'ReadFiles') && !result.isError && ctx.promptContext && ctx.directoryRules?.trusted()) {
							const input = call.input as { file_path?: unknown; paths?: unknown } | null;
							const paths = call.name === 'ReadFiles' && Array.isArray(input?.paths) ? input.paths as unknown[] : [input?.file_path];
							for (const path of paths) if (typeof path === 'string' && path !== residentPath && !/^https?:/iu.test(path)) {
								const location = await resolveToolPath(ctx, path, 'read').catch(() => undefined);
								if (location?.vaultPath) ctx.promptContext.directories.add(location.vaultPath);
							}
						}
						await update({
							messages: [...state.messages, message],
							pendingCalls: state.pendingCalls.slice(1),
						});
						observer.onEvent?.({ type: 'tool-end', call, result, skipped });
						signal.throwIfAborted();
							if (allStalled(state.pendingCalls) && !await admission.userHasSteered()) {
								await stopAtLimit(repeatedToolsError);
								break;
							}
						}
						if (state.status === 'limit') break;
						if (response.calculationDelivery && ordinaryTask && !resuming && state.turn === 1 && !content.trim()
							&& calls.length === 1 && !state.pendingCalls.length && !inbox?.length && !steering.length
							&& !collaboration?.pending().blocking && !ctx.subagents?.hasChildren?.()) {
							const answer = calculationReply(task.request.instruction, calls[0]!, state.messages.at(-1)!);
							if (answer && !deliveryGap(task.request.instruction, answer, state.messages, ctx.cwd, undefined, false)
								&& !await admission.userHasSteered() && !hasNewInboxMessage(ctx, inbox)) {
								await finishLocal(answer);
								break;
							}
						}
						if (submitted && !await admission.userHasSteered() && !hasNewInboxMessage(ctx, inbox) && !collaboration?.pending().blocking) {
							await update({ status: 'done', waitingForMailbox: false });
							break;
						}
				}
			} catch (error) {
				if (signal.reason === pauseRun) return { ...state, status: 'interrupted', waitingForMailbox: false, mailboxWaitStartedAt: undefined };
				const interrupted = skippedResults(state.pendingCalls, signal.aborted ? 'Task stopped.' : 'Task interrupted.');
				// 持久化失败时仍将当前内存状态报告给界面。
				await update({
					status: signal.aborted ? 'cancelled' : 'failed', waitingForMailbox: false, mailboxWaitStartedAt: undefined,
					messages: [...state.messages, ...interrupted],
					pendingCalls: [],
					error: signal.aborted ? undefined : error instanceof Error ? error.message : String(error),
				}).catch(() => {});
			} finally {
				clearProgramEvidence(ctx.readFiles);
				clearNoteEvidence(task);
				// 最后一拍没写成的窗口与已交付上下文在这里补写，必须早于本轮的结束记录。
				await flushToolWindow(toolWindow);
				await flushDeliveries(ctx.delivered);
				if (ctx.delivered?.unconfirmed && state.deliveryUnconfirmed !== true) {
					try {
						await update({ deliveryUnconfirmed: true });
					} catch {
						state = { ...state, deliveryUnconfirmed: true };
					}
				}
			}
			return state;
		},
	};
}

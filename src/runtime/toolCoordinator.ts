import type { App } from 'obsidian';
import { subagentOperation } from '../tools/subagentTools';
import { isDirectMcpToolName } from '../tools/support/toolInput';
import { fallbackToolIntent, normalizeModelIntent } from './responseIntent';
import { unwrapToolCall } from '../tools/deferredTools';
import { completeToolResult } from '../tools/support/completion';
import { approvalAllowed } from '../tools/support/approvalDecision';
import { rejectedToolCall, snapshotToolCall } from '../tools/support/toolSnapshot';
import { ToolError, toolFailure } from '../tools/toolErrors';
import { directoryWriteGuard } from '../orchestration/context/promptContext';
import { ToolReviewDeniedError } from '../types';
import type { ToolContext, ToolCoordinator, ToolExecutor, ToolCall, ToolResult, ToolReviewStatus } from '../types';

/** 并发上限只来自插件设置；库内内容、项目配置和模型参数都影响不到它。 */
const DEFAULT_CONCURRENCY = 4;
const MAX_CONCURRENCY = 8;
const UNEXPECTED_TOOL_ERROR = 'Tool execution failed.';

type Yielded = { call: ToolCall; result: ToolResult; skipped?: boolean };

function checkedResult(call: ToolCall, result: ToolResult) {
	if (!result || result.callId !== call.id || typeof result.content !== 'string' || typeof result.isError !== 'boolean') {
		throw new Error('Cannot pair tool receipt.');
	}
	return result;
}

/** 兜底转换脱离执行器的意外异常；除受控业务错误外均返回固定文案，避免泄漏调用参数。 */
function unexpectedFailure(error: unknown): { code: string; message: string } {
	try {
		if (error instanceof ToolError) return { code: error.code, message: error.message };
	} catch { /* 异常对象自身可能无法读取。 */ }
	return { code: 'tool-execution-failed', message: UNEXPECTED_TOOL_ERROR };
}

export function createToolCoordinator(app: App, executor: ToolExecutor, concurrency?: () => number): ToolCoordinator {
	return {
		async *runCalls(state, ctx, approve, skip) {
			const { task, signal, permissions, readFiles, readDelivery, cwd, observer } = ctx;
			// 调用编号仅在同一条助手消息内唯一。后台命令结束时也应归入当初发起它的消息。
			const saveChange = ctx.recordFileChange;
			const messageId = saveChange && [...state.messages].reverse().find(m => m.role === 'assistant' && m.toolCalls?.length)?.id;
			const recordFileChange: ToolContext['recordFileChange'] = messageId && saveChange
				? receipt => saveChange({ ...receipt, messageId }) : saveChange;
			// 在首次等待之前固定整批。后续排队、并发回退、审批和人工重试都使用同一份参数。
			const invalid = new Map<number, ReturnType<typeof toolFailure>>();
			const pending = state.pendingCalls.map((call, index) => {
				try { return snapshotToolCall(call); }
				catch (error) {
					invalid.set(index, toolFailure(error));
					return rejectedToolCall(call);
				}
			});
			// 同一文件的多次读取仍串行逐项核权，只在本批内按实际内容指纹复用行位置。
			const readCursor = pending.length > 1 ? {} : undefined;
			const commitApprovalMode = ctx.commitApprovalMode;
			const noteSourceMessages = ctx.noteSourceMessages && function* () {
				yield* ctx.noteSourceMessages!();
				yield* state.messages;
			};
			const concurrencyLimit = () => {
				const raw = concurrency?.();
				if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_CONCURRENCY;
				return Math.max(1, Math.min(MAX_CONCURRENCY, Math.floor(raw)));
			};
			const allowEvidenceConfirmation = !state.messages.some(message => message.steerAt !== undefined || message.id?.startsWith('steer:'));
			// 并发只读路径与串行路径共用必要运行上下文；审批、写盘与提问入口仅保留在串行屏障。
			const toolContext: ToolContext = {
				callOrigin: ctx.callOrigin ?? 'model',
				callerModel: { providerId: ctx.model.providerId, model: ctx.model.model },
				sideChat: ctx.sideChat, allowEvidenceConfirmation, noteSourceMessages, app, task, diagnosticOwner: ctx.diagnosticOwner, toolAllowList: ctx.toolAllowList, channelTargetAllowList: ctx.channelTargetAllowList,
				signal, permissions, readFiles, readDelivery, cwd, vaultRoot: ctx.vaultRoot, checkWorkspace: ctx.checkWorkspace,
				projectRules: ctx.projectRules, conversationTools: ctx.conversationTools, recordAudit: ctx.recordAudit,
				readNoteAnnotations: ctx.readNoteAnnotations, recall: ctx.recall, knowledge: ctx.knowledge, memory: ctx.memory, memoryAuthorized: ctx.memoryAuthorized,
				memoryV2: ctx.memoryV2, memoryV2Access: ctx.memoryV2Access, openMemoryWritePreview: ctx.openMemoryWritePreview, historySearch: ctx.historySearch,
				skillRun: ctx.skillRun, mcpRun: ctx.mcpRun, subagents: ctx.subagents, subagentId: ctx.subagentId,
				chatTasks: ctx.chatTasks, plan: ctx.plan, goalReport: ctx.goalReport,
				attachmentReports: ctx.attachmentReports, dialogAttachments: ctx.dialogAttachments,
				automationDraft: ctx.automationDraft,
			};
			const failedResult = (call: ToolCall, failure: { code: string; message: string }) =>
				completeToolResult(ctx, { callId: call.id, isError: true, content: failure.message },
					{ code: failure.code, failureMessage: failure.message });
			const busy = () => ctx.collaboration?.pending().blocking;
			let staged: NonNullable<ToolContext['browserBatch']>['completed'];
			let askedUser = false;
			const input = ctx.subagentId ? undefined : observer.askUser;
			// 同一批并发查询各自留存续页事实。只保留范围，不把路径或匹配文本再复制一份。
			const pages = new Map<ToolCall, { page: NonNullable<ToolResult['execution']>['searchPage']; onDelivered?: () => void }>();
			const observePage = (call: ToolCall): ToolContext['programmaticSearchPage'] => ({ complete, nextOffset, partial }, onDelivered) => {
				pages.set(call, { page: { complete, nextOffset, partial }, onDelivered });
			};
			const withPage = (call: ToolCall, result: ToolResult) => {
				const staged = pages.get(call);
				if (!staged) return result;
				pages.delete(call);
				if (result.isError || signal.aborted) return result;
				if (!result.execution?.truncated) staged.onDelivered?.();
				return { ...result, execution: { ...result.execution, searchPage: staged.page } };
			};

			// 独占屏障：审批、模式切换、自动审核重试、提问、计时扣除全部沿用原有串行路径。
			const barrier = async function* (call: ToolCall): AsyncGenerator<Yielded> {
				signal.throwIfAborted();
				// 依赖仅限本轮紧邻的真实回执。跳过、失败、插话或其他工具都会切断链条。
				const previous = staged;
				staged = undefined;
				const { name: toolName, input: toolInput } = unwrapToolCall(call);
				const programmaticSteering = toolName === 'run_code' ? ctx.nextSteeringSignal?.() : undefined;
				const batchSteering = ['ReadFiles', 'BatchFiles', 'BatchTasks', 'ArchiveConversations'].includes(toolName) ? ctx.nextSteeringSignal?.() : undefined;
				const browserBatch: ToolContext['browserBatch'] = pending.length > 1 && !state.resumed && !ctx.resumeReview
					&& (toolName === 'BrowserExtract' || toolName === 'BrowserMerge')
					? { previous, steering: ctx.nextSteeringSignal?.() } : undefined;
				const start = { type: 'tool-start' as const, call };
				const blocked = browserBatch && !previous && (toolInput as { afterBatch?: unknown } | null)?.afterBatch === true;
				const reason = askedUser ? 'This batch already waited for user input. Decide whether to call again based on the answer.'
					: await skip?.(call) ?? (blocked ? 'Previous batch lacks a successful receipt. Not executed.' : undefined);
				signal.throwIfAborted();
				if (reason) {
					ctx.observer.onEvent?.(start);
					yield { call, result: { callId: call.id, isError: true, content: reason }, skipped: true };
					return;
				}
				await ctx.record?.(start);
				signal.throwIfAborted();
				ctx.observer.onEvent?.(start);
				const started = performance.now();
				let waiting = 0;
				let approvalReview: ToolReviewStatus | undefined;
				let applyMode: (() => void) | undefined;
				let denied: ToolContext['retryApproval'];
				// 只有原拒绝决定确实记录成功，才向用户提供与它关联的重试入口。
				let denialRecorded = false;
				const recordApproval: NonNullable<ToolContext['recordApproval']> = async row => {
					await ctx.recordApproval?.(row);
					if (row.phase === 'decision' && row.outcome === 'auto-denied' && row.approvalId === denied?.approvalId) {
						denialRecorded = true;
					}
				};
				const operation = subagentOperation(call);
				const createOnlyPath = ctx.resumeCreate?.call.id === call.id ? ctx.resumeCreate.path : undefined;
				const work = operation === 'wait_agent' || operation === 'ask_parent' ? undefined : observer.onWork;
				let working = false;
				const setWork = (active: boolean) => {
					if (!work || working === active) return;
					working = active;
					work(task.id, active);
				};
				setWork(true);
				let result: ToolResult;
				try {
					const raw = await executor.execute(call, {
						...toolContext,
						recordFileChange, recordRequest: ctx.recordRequest, recordApproval, recordRollback: ctx.recordRollback,
						browserBatch, readCursor, programmaticSearchPage: observePage(call),
						programmaticSteering, batchSteering,
						// 模型选的是批量入口。子项仍逐一检查插话、任务状态、目录规则以及执行器中的实际权限。
						batchAdmission: async item => await skip?.(call) ?? await directoryWriteGuard(ctx, item),
						programmaticConcurrency: state.resumed || ctx.resumeReview || busy() ? 1 : concurrencyLimit(),
						createOnlyPath, prepareAnnotationEdit: ctx.prepareAnnotationEdit,
						checkUnboundAnnotationEdit: ctx.checkUnboundAnnotationEdit,
						beforeFileCommit: createOnlyPath ? async () => {
							if (ctx.writingRulesCurrent && await ctx.writingRulesCurrent() !== ctx.writingRules) {
								throw new Error('Project rules changed during approval. Recheck before creation.');
							}
							const blocked = await directoryWriteGuard(ctx, call);
							if (blocked) throw new Error(blocked);
						} : undefined,
						saveApprovalMode: commitApprovalMode && (async (mode) => { applyMode = await commitApprovalMode(mode); }),
						askUser: input && (async (questions) => {
							signal.throwIfAborted();
							if (!input.available()) throw new Error('This conversation has no input area for questions.');
							askedUser = true;
							const requested = performance.now();
							setWork(false);
							try {
								const answer = await input.request(questions, signal);
								signal.throwIfAborted();
								return answer;
							} finally {
								waiting += performance.now() - requested;
								if (!signal.aborted) setWork(true);
							}
						}),
						onShellOutput: observer.onEvent && ((output) => {
							if (!signal.aborted) observer.onEvent?.({ type: 'tool-output', callId: call.id, output });
						}),
						approve: approve && (async (approval, identity, approvalId) => {
							const requested = performance.now();
							const trackReview = permissions.executionMode === 'auto-review' && !approval.humanRequired;
							const intent = !trackReview && !isDirectMcpToolName(call.name)
								? normalizeModelIntent((call.input as { intent?: unknown } | null)?.intent, ctx.uiLanguage) ?? fallbackToolIntent(unwrapToolCall(call), ctx.uiLanguage) : undefined;
							try {
								const decision = await approve(intent ? { ...approval, intent } : approval, identity, approvalId);
								if (trackReview) approvalReview = approvalAllowed(decision) ? 'approved' : 'incomplete';
								return decision;
							} catch (error) {
								if (trackReview) approvalReview = error instanceof ToolReviewDeniedError ? 'denied' : 'incomplete';
								if (approval.kind === 'shell' && approvalReview === 'denied' && identity && approvalId) {
									denied = { approval, identity, approvalId };
								}
								throw error;
							} finally {
								waiting += performance.now() - requested;
							}
						}),
					});
					result = checkedResult(call, raw);
				} catch (error) {
					signal.throwIfAborted();
					result = await failedResult(call, unexpectedFailure(error));
					signal.throwIfAborted();
				} finally {
					// 这项工具继续执行已获批的预览，后续调用才读取新模式。
					applyMode?.();
					setWork(false);
				}
				if (askedUser) signal.throwIfAborted();
				if (denied && denialRecorded && observer.onAutoReviewDenied && !ctx.subagentId && !signal.aborted) {
					const retryApproval = denied;
					let spent = false;
					observer.onAutoReviewDenied({
						id: `${task.id}/${call.id}`,
						approval: structuredClone(retryApproval.approval),
						async retry(retrySignal) {
							if (spent) throw new Error('Operation already attempted.');
							retrySignal.throwIfAborted();
							spent = true;
							ctx.checkModel?.();
							return executor.execute(call, { app, task, callOrigin: toolContext.callOrigin, signal: retrySignal, cwd, vaultRoot: ctx.vaultRoot, checkWorkspace: ctx.checkWorkspace, projectRules: ctx.projectRules, permissions, retryApproval, toolAllowList: ctx.toolAllowList, channelTargetAllowList: ctx.channelTargetAllowList, memory: ctx.memory,
								memoryAuthorized: ctx.memoryAuthorized, memoryV2: ctx.memoryV2, memoryV2Access: ctx.memoryV2Access, openMemoryWritePreview: ctx.openMemoryWritePreview,
								readFiles: new Map(), readDelivery, approve: async () => true, recordAudit: ctx.recordAudit,
								recordApproval: ctx.recordApproval, recordFileChange, recordRollback: ctx.recordRollback });
						},
					});
				}
				if (!result.isError && !browserBatch?.steering?.aborted) staged = browserBatch?.completed;
				yield { call, result: {
					...withPage(call, result), ...(approvalReview && { approvalReview }),
					durationMs: Math.max(0, performance.now() - started - waiting),
				} };
			};

			// 续做与协作阻塞时全部退串行，保持既有恢复语义。
			const groupable = !state.resumed && !ctx.resumeReview && typeof executor.prepareConcurrentGroup === 'function';
			const canRunConcurrently = (call: ToolCall) => {
				try {
					return executor.concurrentCall?.(call, toolContext) === true;
				} catch {
					if (signal.aborted) signal.throwIfAborted();
					return false;
				}
			};
			let index = 0;
			let groupId = 0;
			while (index < pending.length) {
				const error = invalid.get(index);
				if (error) {
					signal.throwIfAborted();
					staged = undefined;
					const call = pending[index++]!;
					const result = await failedResult(call, error);
					signal.throwIfAborted();
					yield { call, result };
					continue;
				}
				signal.throwIfAborted();
				// 每组开始时读一次上限，改动对下一组生效，不影响已在飞的组；单槽直接走串行屏障。
				const limit = groupable && !askedUser && !busy() ? concurrencyLimit() : 1;
				const run: ToolCall[] = [];
				if (limit > 1) {
					// 按原始顺序扫描，遇到第一个不合格调用即切组，不跨过屏障重排。
					while (index + run.length < pending.length && !invalid.has(index + run.length)
						&& canRunConcurrently(pending[index + run.length]!)) {
						run.push(pending[index + run.length]!);
					}
				}
				let reads: Array<() => Promise<ToolResult>> | undefined;
				if (run.length > 1) {
					observer.onWork?.(task.id, true);
					try {
						let allowed = true;
						for (const call of run) {
							signal.throwIfAborted();
							if (await skip?.(call)) { allowed = false; break; }
						}
						signal.throwIfAborted();
						if (allowed && !busy()) {
							try {
								const prepared = await executor.prepareConcurrentGroup!(run, toolContext,
									run.map(call => ({ ...toolContext, programmaticSearchPage: observePage(call) })));
								signal.throwIfAborted();
								if (Array.isArray(prepared) && prepared.length === run.length && run.every((_, i) => typeof prepared[i] === 'function')) {
									reads = prepared;
								}
							} catch {
								if (signal.aborted) signal.throwIfAborted();
								reads = undefined;
							}
						}
					}
					finally { observer.onWork?.(task.id, false); }
				}
				if (!reads) {
					for (const call of run) pages.delete(call);
					// 整组退串行，不再对剩余项重新分组。
					const span = Math.max(1, run.length);
					for (let i = 0; i < span; i++) yield* barrier(pending[index + i]!);
					index += span;
					continue;
				}
				staged = undefined;
				const group = ++groupId;
				const done = new Map<number, { result: ToolResult; start: number; end: number }>();
				const inflight = new Map<number, Promise<void>>();
				let next = 0;
				let deliver = 0;
				let launching = true;
				let coveredUntil = 0;
				const startNext = async (): Promise<boolean> => {
					if (!launching || next >= run.length) return false;
					const call = run[next]!;
					signal.throwIfAborted();
					if (await skip?.(call) || busy()) { launching = false; return false; }
					signal.throwIfAborted();
					// 模型请求已入盘，并发组只写审计边界，不推进恢复步骤。
					ctx.recordParallelStart?.(call);
					observer.onEvent?.({ type: 'tool-start', call });
					const at = next++;
					if (!inflight.size) observer.onWork?.(task.id, true);
					const start = performance.now();
					// 先占用槽位再执行。同步抛错和异步拒绝均只填入本调用的一个结果。
					const running = Promise.resolve().then(async () => {
						let result: ToolResult;
						try {
							if (signal.aborted) return;
							result = checkedResult(call, await reads[at]!());
						} catch (error) {
							if (signal.aborted) return;
							result = await failedResult(call, unexpectedFailure(error));
						}
						done.set(at, { result, start, end: performance.now() });
					}).finally(() => {
						inflight.delete(at);
						if (!inflight.size) observer.onWork?.(task.id, false);
					});
					inflight.set(at, running);
					return true;
				};
				try {
					for (;;) {
						signal.throwIfAborted();
						// 任一完成即补位，不必整组等最慢的一项。
						while (inflight.size < limit && await startNext()) { /* 填满在飞名额 */ }
						signal.throwIfAborted();
						if (deliver >= next) break;
						if (!done.has(deliver)) {
							if (!inflight.size) {
								signal.throwIfAborted();
								throw new Error('Missing concurrent result for delivery.');
							}
							await Promise.race(inflight.values());
							continue;
						}
						const call = run[deliver]!;
						const { result, start, end } = done.get(deliver)!;
						done.delete(deliver++);
						// 按启动顺序交付，后续调用只计尚未覆盖的区间。多次补位、乱序结束及空闲间隔均适用。
						const durationMs = Math.max(0, end - start);
						const activeMs = Math.max(0, end - Math.max(start, coveredUntil));
						coveredUntil = Math.max(coveredUntil, end);
						yield { call, group, activeMs, result: { ...withPage(call, result), durationMs } };
					}
				} finally {
					await Promise.allSettled(inflight.values());
				}
				// 组内未启动的调用逐个按屏障配对，同样不重新分组。
				for (let i = next; i < run.length; i++) {
					pages.delete(run[i]!);
					yield* barrier(run[i]!);
				}
				index += run.length;
			}
		},
	};
}

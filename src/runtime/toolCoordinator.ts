import type { App } from 'obsidian';
import { subagentOperation } from '../tools/subagentTools';
import { isDirectMcpToolName } from '../tools/support/toolInput';
import { fallbackToolIntent, normalizeModelIntent } from './responseIntent';
import { unwrapToolCall } from '../tools/deferredTools';
import { revealBrowserApproval } from '../tools/external/browserHost';
import { approvalAllowed } from '../tools/support/approvalDecision';
import { directoryWriteGuard } from '../orchestration/context/promptContext';
import { ToolReviewDeniedError } from '../types';
import type { ToolContext, ToolCoordinator, ToolExecutor, ToolCall, ToolResult, ToolReviewStatus } from '../types';

/** 并发上限只来自插件设置；库内内容、项目配置和模型参数都影响不到它。 */
const DEFAULT_CONCURRENCY = 4;
const MAX_CONCURRENCY = 8;

type Yielded = { call: ToolCall; result: ToolResult; skipped?: boolean; group?: number };

export function createToolCoordinator(app: App, executor: ToolExecutor, concurrency?: () => number): ToolCoordinator {
	return {
		async *runCalls(state, ctx, approve, skip) {
			const { task, signal, permissions, readFiles, readDelivery, cwd, observer } = ctx;
			// 同一文件的多次读取仍串行逐项核权，只在本批内按实际内容指纹复用行位置。
			const readCursor = state.pendingCalls.length > 1 ? {} : undefined;
			const commitApprovalMode = ctx.commitApprovalMode;
			const noteSourceMessages = ctx.noteSourceMessages && function* () {
				yield* ctx.noteSourceMessages!();
				yield* state.messages;
			};
			const allowEvidenceConfirmation = !state.messages.some(message => message.steerAt !== undefined || message.id?.startsWith('steer:'));
			const toolContext = { sideChat: ctx.sideChat, allowEvidenceConfirmation, noteSourceMessages, app, task, diagnosticOwner: ctx.diagnosticOwner, signal, permissions, readFiles, readDelivery, cwd, vaultRoot: ctx.vaultRoot, checkWorkspace: ctx.checkWorkspace, projectRules: ctx.projectRules, conversationTools: ctx.conversationTools,
				memory: ctx.memory, historySearch: ctx.historySearch, skillRun: ctx.skillRun, mcpRun: ctx.mcpRun, subagents: ctx.subagents, subagentId: ctx.subagentId, chatTasks: ctx.chatTasks, dialogAttachments: ctx.dialogAttachments,
				automationDraft: ctx.automationDraft };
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
				const browserBatch: ToolContext['browserBatch'] = state.pendingCalls.length > 1 && !state.resumed && !ctx.resumeReview
					&& (toolName === 'BrowserExtract' || toolName === 'BrowserMerge')
					? { previous, steering: ctx.nextSteeringSignal?.() } : undefined;
				const start = { type: 'tool-start' as const, call };
				const blocked = browserBatch && !previous && (toolInput as { afterBatch?: unknown } | null)?.afterBatch === true;
				const reason = askedUser ? '本批次已等待用户作答。请根据提问结果决定是否重新调用此工具。'
					: await skip?.(call) ?? (blocked ? '缺少上批成功回执，未执行。' : undefined);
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
				const operation = subagentOperation(call);
				const createOnlyPath = ctx.resumeCreate?.call.id === call.id ? ctx.resumeCreate.path : undefined;
				const work = operation === 'wait_agent' || operation === 'ask_parent' ? undefined : observer.onWork;
				work?.(task.id, true);
				const result = await executor.execute(call, { sideChat: ctx.sideChat, allowEvidenceConfirmation, noteSourceMessages, app, task, signal, permissions, readFiles, readDelivery, cwd, vaultRoot: ctx.vaultRoot, checkWorkspace: ctx.checkWorkspace, projectRules: ctx.projectRules, conversationTools: ctx.conversationTools, recordFileChange: ctx.recordFileChange, recordRequest: ctx.recordRequest, recordAudit: ctx.recordAudit, recordApproval: ctx.recordApproval, recordRollback: ctx.recordRollback,
					browserBatch, readCursor, programmaticSearchPage: observePage(call),
					programmaticSteering,
					programmaticConcurrency: state.resumed || ctx.resumeReview || busy() ? 1
						: Math.max(1, Math.min(MAX_CONCURRENCY, Math.floor(concurrency?.() ?? DEFAULT_CONCURRENCY) || 1)),
					 createOnlyPath, readNoteAnnotations: ctx.readNoteAnnotations, prepareAnnotationEdit: ctx.prepareAnnotationEdit,
					checkUnboundAnnotationEdit: ctx.checkUnboundAnnotationEdit,
					beforeFileCommit: createOnlyPath ? async () => {
						if (ctx.writingRulesCurrent && await ctx.writingRulesCurrent() !== ctx.writingRules) {
							throw new Error('审批期间的项目规则已变化，请重新核对后再创建。');
						}
						const blocked = await directoryWriteGuard(ctx, call);
						if (blocked) throw new Error(blocked);
					} : undefined,
					memory: ctx.memory, historySearch: ctx.historySearch, skillRun: ctx.skillRun, mcpRun: ctx.mcpRun, subagents: ctx.subagents, subagentId: ctx.subagentId,
					diagnosticOwner: ctx.diagnosticOwner,
					automationDraft: ctx.automationDraft,
					chatTasks: ctx.chatTasks, plan: ctx.plan, goalReport: ctx.goalReport, attachmentReports: ctx.attachmentReports, dialogAttachments: ctx.dialogAttachments,
					saveApprovalMode: commitApprovalMode && (async (mode) => { applyMode = await commitApprovalMode(mode); }),
					askUser: input && (async (questions) => {
						signal.throwIfAborted();
						if (!input.available()) throw new Error('当前对话没有可接收提问的输入区。');
						askedUser = true;
						const requested = performance.now();
						work?.(task.id, false);
						try {
							const answer = await input.request(questions, signal);
							signal.throwIfAborted();
							return answer;
						} finally {
							waiting += performance.now() - requested;
							if (!signal.aborted) work?.(task.id, true);
						}
					}),
					onShellOutput: observer.onEvent && ((output) => {
						if (!signal.aborted) observer.onEvent?.({ type: 'tool-output', callId: call.id, output });
					}),
					approve: approve && (async (approval, identity, approvalId) => {
						const requested = performance.now();
						const trackReview = permissions.executionMode === 'auto-review' && !approval.humanRequired;
						const intent = !trackReview && !isDirectMcpToolName(call.name)
							? normalizeModelIntent((call.input as { intent?: unknown } | null)?.intent) ?? fallbackToolIntent(unwrapToolCall(call)) : undefined;
						try {
							if (!trackReview) await revealBrowserApproval(app, task);
							const result = await approve(intent ? { ...approval, intent } : approval, identity, approvalId);
							if (trackReview) approvalReview = approvalAllowed(result) ? 'approved' : 'incomplete';
							return result;
						} catch (error) {
							if (trackReview) approvalReview = error instanceof ToolReviewDeniedError ? 'denied' : 'incomplete';
							if (approval.kind === 'shell' && approvalReview === 'denied' && identity) denied = { approval, identity };
							throw error;
						} finally {
							waiting += performance.now() - requested;
						}
					}),
				}).finally(() => {
					// 这项工具继续执行已获批的预览，后续调用才读取新模式。
					applyMode?.();
					work?.(task.id, false);
				});
				if (askedUser) signal.throwIfAborted();
				if (denied && observer.onAutoReviewDenied && !ctx.subagentId && !signal.aborted) {
					const retryApproval = denied;
					const retryCall = structuredClone(call);
					let spent = false;
					observer.onAutoReviewDenied({
						id: `${task.id}/${call.id}`,
						approval: { ...retryApproval.approval },
						async retry(retrySignal) {
							if (spent) throw new Error('此操作已经尝试过。');
							retrySignal.throwIfAborted();
							spent = true;
							ctx.checkModel?.();
							return executor.execute(retryCall, { app, task, signal: retrySignal, cwd, vaultRoot: ctx.vaultRoot, checkWorkspace: ctx.checkWorkspace, projectRules: ctx.projectRules, permissions, retryApproval,
								readFiles: new Map(), readDelivery, approve: async () => true, recordAudit: ctx.recordAudit,
								recordApproval: ctx.recordApproval, recordFileChange: ctx.recordFileChange, recordRollback: ctx.recordRollback });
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
			let index = 0;
			let groupId = 0;
			while (index < state.pendingCalls.length) {
				const run: ToolCall[] = [];
				if (groupable && !askedUser && !busy()) {
					// 按原始顺序扫描，遇到第一个不合格调用即切组，不跨过屏障重排。
					while (index + run.length < state.pendingCalls.length
						&& executor.concurrentCall?.(state.pendingCalls[index + run.length]!, toolContext) === true) {
						run.push(state.pendingCalls[index + run.length]!);
					}
				}
				let reads: Array<() => Promise<ToolResult>> | undefined;
				if (run.length > 1) {
					observer.onWork?.(task.id, true);
					try {
						let allowed = true;
						for (const call of run) {
							if (await skip?.(call)) { allowed = false; break; }
						}
						if (allowed && !busy()) reads = await executor.prepareConcurrentGroup!(run, toolContext,
							run.map(call => ({ ...toolContext, programmaticSearchPage: observePage(call) })));
					}
					finally { observer.onWork?.(task.id, false); }
				}
				if (!reads) {
					// 整组退串行，不再对剩余项重新分组。
					const span = Math.max(1, run.length);
					for (let i = 0; i < span; i++) yield* barrier(state.pendingCalls[index + i]!);
					index += span;
					continue;
				}
				staged = undefined;
				const group = ++groupId;
				// 每批开始时读一次上限，改动对下一批生效，不影响已在飞的批次。
				const limit = Math.max(1, Math.min(MAX_CONCURRENCY, Math.floor(concurrency?.() ?? DEFAULT_CONCURRENCY) || 1));
				const done = new Map<number, Yielded>();
				const inflight = new Map<number, Promise<unknown>>();
				let next = 0;
				let deliver = 0;
				let launching = true;
				let active = 0;
				const startNext = async (): Promise<boolean> => {
					if (!launching || next >= run.length) return false;
					const call = run[next]!;
					signal.throwIfAborted();
					if (await skip?.(call) || busy()) { launching = false; return false; }
					signal.throwIfAborted();
					// 模型请求已入盘，并发组只写审计边界，不推进恢复步骤。
					ctx.recordParallelStart?.(call);
					observer.onEvent?.({ type: 'tool-start', call });
					if (++active === 1) observer.onWork?.(task.id, true);
					const at = next++;
					const start = performance.now();
					const task$ = reads[at]!().then((result) => {
						const entry: Yielded = { call, group, result: { ...result, durationMs: performance.now() - start } };
						done.set(at, entry);
						return entry;
					}).finally(() => {
						inflight.delete(at);
						if (--active === 0) observer.onWork?.(task.id, false);
					});
					inflight.set(at, task$.catch(() => undefined));
					return true;
				};
				try {
					for (;;) {
						// 任一完成即补位，不必整组等最慢的一项。
						while (inflight.size < limit && await startNext()) { /* 填满在飞名额 */ }
						if (deliver >= next) break;
						if (!done.has(deliver)) {
							await Promise.race(inflight.values());
							continue;
						}
						const entry = done.get(deliver)!;
						done.delete(deliver);
						deliver++;
						signal.throwIfAborted();
						// 乱序完成在交付前缓冲重排，交付顺序仍等于模型原始顺序。
						entry.result = withPage(entry.call, entry.result);
						yield entry;
					}
				} finally {
					await Promise.allSettled(inflight.values());
				}
				// 组内未启动的调用逐个按屏障配对，同样不重新分组。
				for (let i = next; i < run.length; i++) yield* barrier(run[i]!);
				index += run.length;
			}
		},
	};
}

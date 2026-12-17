import { Buffer } from 'node:buffer';
import { requestProvenance } from '../communication/requestProvenance';
import { diagnostics } from '../communication/diagnostics';
import type { RequestCapture } from '../communication/diagnostics';
import { reportGoalToolName } from '../interaction/chatGoal';
import { contextUsage } from '../orchestration/context/promptContext';
import { setTimeout as delay } from 'node:timers/promises';
import { ContextBudgetError, inputBytes } from '../orchestration/context/contextBuilder';
import { SkillAccessChangedError, SkillSteeringError } from '../skills/mentions';
import { ContextOverflowError, RetryableModelError } from '../types';
import type { ContextBuilder, ModelCoordinator, ModelRequest, ModelService, StreamBatch, StreamDelta } from '../types';
import { auditUsage, modelUsageAttempts } from './modelUsageAttempts';
import { splitResponseIntent, thinkingHeadingIntent } from './responseIntent';
import { assistantMessageId } from './runState';
import type { ContextComposition } from '../contextMetrics';

const reconnectDelays = [1_000, 3_000, 8_000];

export class InitialContextBudgetError extends ContextBudgetError {}

export function createModelCoordinator(service: Pick<ModelService, 'stream' | 'contextLimits' | 'tracksDispatch'>, context: ContextBuilder): ModelCoordinator {
	const verifiedBudgets = new WeakMap<Parameters<ModelCoordinator['nextTurn']>[1]['task'], { model: string; budget: number }>();
	return {
		nextTurn: async (state, ctx) => {
			ctx.signal.throwIfAborted();
			ctx.checkModel?.();
			const limits = service.contextLimits?.(ctx.model);
			const { contextWindow = 0, maxTokens = 0 } = limits ?? {};
			const window = Number.isFinite(contextWindow) && contextWindow > 0 ? contextWindow : 32_000;
			const output = Math.min(Number.isFinite(maxTokens) && maxTokens > 0 ? maxTokens : 8_000, window / 3);
			// shortcut: 按字节保守估算输入量，服务商有可用的计数接口时改用精确计数。
			const maxBytes = Math.floor((window * 0.85 - output) * 2);
			// Trigger against the actual input allowance so large output reservations cannot hide the soft watermark.
			ctx.softContextBytes = Math.floor(maxBytes * 0.60);
			const reserved = Math.ceil(window - (window * 0.85 - output));
			const model = JSON.stringify(ctx.model);
			const verified = verifiedBudgets.get(ctx.task);
			let budget = verified?.model === model ? Math.min(maxBytes, verified.budget) : maxBytes;
			let shortened = false;
			const build = async (first: boolean) => {
				try { return await context.build(ctx, state.messages, budget, shortened ? 'overflow' : 'budget'); } catch (error) {
					if (first && error instanceof ContextBudgetError) throw new InitialContextBudgetError(error.message);
					if (!first && error instanceof SkillSteeringError) throw new Error(error.message);
					throw error;
				}
			};
			let request: ModelRequest;
			try {
				request = await build(true);
			} catch (error) {
				if (budget === maxBytes || !(error instanceof InitialContextBudgetError)) throw error;
				// 后续步骤可能新增无法缩短的规则或工具定义，先重新核对本地最低预算。
				budget = maxBytes;
				request = await build(true);
			}
			let visibleText = false;
			let visibleThinking = false;
			let retries = 0;
			let reconnects = 0;
			let confirmedReconnect = false;
			let requested = 0;
			let transmitted = false;
			let sentNow = false;
			let accessRetries = 0;
			let retry: Pick<Extract<import('../types').ConversationAudit, { kind: 'retry' }>, 'previousRequestId' | 'policy' | 'waitMs'> | undefined;
			const work = (active: boolean) => ctx.observer.onWork?.(ctx.task.id, active);
			const query = async (input: ModelRequest, messageId: string, attempt: { capture?: RequestCapture }) => {
				const attemptIndex = requested - 1;
				ctx.signal.throwIfAborted();
				ctx.checkModel?.();
				await ctx.checkWorkspace?.();
				const review = ctx.resumeReview;
				review?.prepare(input);
				const started = performance.now();
				let firstDelta: number | undefined;
				let firstDeltaMs: number | undefined;
				let reviewMs = 0;
				let composition: ContextComposition | undefined;
				const recordUnfinished = ctx.recordUnfinishedRequest;
				// 用量与请求快照共用同一标识，才能把「这次请求花了多少」对上。
				let usageSend = 0;
				const usage = modelUsageAttempts(recordUnfinished && ((receipt) => recordUnfinished({
					...auditUsage(receipt), id: (receipt.send ?? usageSend) === 0 ? messageId : `${messageId}:${receipt.send ?? usageSend}`,
					requestId: messageId, messageId, attempt: attemptIndex, send: receipt.send ?? usageSend++,
				})));
				let actualFingerprint: string | undefined;
				// Carry local recording callbacks explicitly across the renderer's native Promise boundary.
				const recordRequest = ctx.recordRequest;
				const capture: RequestCapture | undefined = recordRequest ? { taskId: ctx.task.id, requestId: messageId, attempt: attemptIndex,
					audit: ctx.recordAudit, record: recordRequest, groups: ctx.modelLogGroups,
					sources: requestProvenance(input), contextCompactionId: input.contextCompactionId,
				} : undefined;
				attempt.capture = capture;
				const diagnosticOwner = ctx.diagnosticOwner ?? ctx.task.request.conversationId;
				const stream = service.stream({
					...input, diagnosticOwner, requestCapture: capture,
					onContextComposition: value => { composition = value; },
					onTransmission: async (address) => {
						await ctx.recordDestination?.(address, actualFingerprint);
						await input.onTransmission?.(address);
					},
					onDispatch: async (address, send) => {
						await usage.transmitted(address, ctx.signal, send);
						sentNow = transmitted = true;
						await input.onDispatch?.(address, send);
					},
					maxRetries: 0,
					beforeSend: async (address: string, destinationFingerprint?: string) => {
						actualFingerprint = destinationFingerprint;
						const waitingAt = performance.now();
						const mayWaitForUser = Boolean(review || ctx.destinationCheck);
						if (mayWaitForUser) work(false);
						try {
							ctx.checkModel?.();
							await review?.beforeSend(address);
							await ctx.destinationCheck?.(input, address, destinationFingerprint);
							await input.beforeSend?.(address, destinationFingerprint);
							ctx.checkModel?.();
							await ctx.checkWorkspace?.();
							ctx.signal.throwIfAborted();
							if (!service.tracksDispatch) {
								await usage.transmitted(address, ctx.signal);
								sentNow = transmitted = true;
							}
						} finally {
							reviewMs += performance.now() - waitingAt;
							if (mayWaitForUser && !ctx.signal.aborted) work(true);
						}
					},
				}, (receipt) => {
					usage.update(receipt);
					ctx.previewModelUsage?.({ ...receipt, id: messageId, requestId: messageId, messageId, attempt: attemptIndex });
				});
				let modelIntent: string | undefined;
				const publishIntent = (intent: string | undefined) => {
					if (!intent || intent === modelIntent) return;
					modelIntent = intent;
					ctx.observer.onEvent?.({ type: 'model-intent', intent });
				};
					const acceptProgress = !input.responseSchema && input.tools.length > 0
						&& Boolean(ctx.promptProgressUpdate || ctx.promptDeliveryCheck);
					let firstTextIndex: number | undefined;
					let textLead: string | undefined = '';
					let pendingSegmentSummary: string | undefined;
					const showText = (contentIndex: number, delta: string, complete = false) => {
						firstTextIndex ??= contentIndex;
						if (contentIndex === firstTextIndex && textLead !== undefined) {
							textLead += delta;
							const parsed = splitResponseIntent(textLead, complete, acceptProgress);
							if (!parsed) return;
							textLead = undefined;
							publishIntent(parsed.intent);
							if (parsed.segmentSummary) pendingSegmentSummary = parsed.segmentSummary;
							delta = parsed.content;
						}
						if (!delta) return;
						visibleText = true;
						const segmentSummary = pendingSegmentSummary;
						pendingSegmentSummary = undefined;
						ctx.observer.onEvent?.({ type: 'text-delta', messageId, contentIndex, text: delta, ...(segmentSummary && { segmentSummary }) });
					};
				const thinking = new Map<number, { start: number; shown?: boolean; durationMs?: number; hasIntent?: boolean; heading?: string }>();
				const blockAt = (index: number) => {
					let block = thinking.get(index);
					if (!block) thinking.set(index, block = { start: performance.now() });
					return block;
				};
				const showThinking = (contentIndex: number, text: string) => {
					if (!text) return;
					blockAt(contentIndex).shown = visibleThinking = true;
					ctx.observer.onEvent?.({ type: 'thinking-delta', messageId, contentIndex, text });
				};
				const finishThinking = (contentIndex: number) => {
					const block = thinking.get(contentIndex);
					if (!block?.shown || block.durationMs !== undefined) return;
					block.durationMs = Math.round(performance.now() - block.start);
					ctx.observer.onEvent?.({ type: 'thinking-end', messageId, contentIndex, durationMs: block.durationMs });
				};
				const deliverThinking = (contentIndex: number, value: string, complete: boolean) => {
					const progress = blockAt(contentIndex);
					if (!progress.hasIntent) {
						progress.heading = (complete ? value : (progress.heading ?? '') + value).slice(0, 160);
						const intent = thinkingHeadingIntent(progress.heading, complete);
						progress.hasIntent = Boolean(intent);
						publishIntent(intent);
					}
					if (!complete || !progress.shown) showThinking(contentIndex, value);
					if (complete) finishThinking(contentIndex);
				};
				// 每个增量在通知界面前落盘，保留块索引与相对时间戳。
				const seen = new Set<string>();
				let rawStopReason: string | undefined;
				let deltas: StreamDelta[] = [];
				let batchAt = Date.now();
				const modelProof = new Set<number>();
				const takeBatch = (end?: StreamBatch['end']) => {
					const send = capture?.lastDispatch?.send;
					const batch: StreamBatch = { requestId: messageId, attempt: attemptIndex, send, at: batchAt, deltas, ...(end && { end }) };
					deltas = [];
					batchAt = Date.now();
					return batch;
				};
				const flush = async (end?: StreamBatch['end']) => {
					if (!deltas.length && !end) return;
					const dispatch = capture?.lastDispatch;
					const batch = takeBatch(end);
					const { send } = batch;
					await ctx.recordStream?.(batch);
					if (send !== undefined && !modelProof.has(send) && (batch.deltas.length || end?.outcome === 'ok')) {
						modelProof.add(send);
						await dispatch?.observe({ phase: 'model-output' });
					}
				};
				const note = (kind: StreamDelta['kind'], contentIndex: number, text: string) => {
					if (!text) return;
					seen.add(`${kind}:${contentIndex}`);
					deltas.push({ kind, contentIndex, dt: Math.max(0, Date.now() - batchAt), text });
				};
				// 只合并上游已经结束、首段已确认的连续增量。不同发送、类型、内容块各自提交。
				const writeGroup = ctx.modelLogGroups?.fragments;
				let group: StreamBatch[] | undefined;
				let groupBytes = 0;
				const commitGroup = async (publish: boolean) => {
					const entries = group!;
					group = undefined;
					groupBytes = 0;
					await writeGroup!(entries);
					if (publish) for (const batch of entries) {
						ctx.signal.throwIfAborted();
						const delta = batch.deltas[0]!;
						if (delta.kind === 'text') showText(delta.contentIndex, delta.text);
						if (delta.kind === 'thinking') deliverThinking(delta.contentIndex, delta.text, false);
					}
				};
				try {
					for await (const event of stream) {
						ctx.signal.throwIfAborted();
						const send = capture?.lastDispatch?.send;
						const part = event.type === 'text_delta' || event.type === 'thinking_delta' || event.type === 'toolcall_delta' ? event : undefined;
						const kind = part?.type === 'text_delta' ? 'text' : part?.type === 'thinking_delta' ? 'thinking' : 'tool-input';
						const bytes = part && writeGroup && stream.inputComplete && send !== undefined && modelProof.has(send)
							&& (kind === 'text' ? visibleText : seen.has(`${kind}:${part.contentIndex}`)) ? Buffer.byteLength(part.delta) : 0;
						const previous = group?.[0];
						if (previous && (!bytes || groupBytes + bytes > 64 * 1024 || previous.send !== send
							|| previous.deltas[0]!.kind !== kind || previous.deltas[0]!.contentIndex !== part?.contentIndex)) {
							await commitGroup(true);
							ctx.signal.throwIfAborted();
						}
						if (event.type === 'done') rawStopReason = event.rawStopReason;
						if (part) note(kind, part.contentIndex, part.delta);
						if (event.type === 'toolcall_end' && !seen.has(`tool-input:${event.contentIndex}`)) {
							note('tool-input', event.contentIndex, JSON.stringify(event.call.input));
						}
						// 有的协议整段一次给出，没有增量；结束时补记，避免审计里缺内容。
						if (event.type === 'text_end' && !seen.has(`text:${event.contentIndex}`)) note('text', event.contentIndex, event.content);
						if (event.type === 'thinking_end' && !seen.has(`thinking:${event.contentIndex}`)) {
							note('thinking', event.contentIndex, event.content);
						}
						if (firstDelta === undefined && deltas.length) {
							firstDelta = performance.now();
							firstDeltaMs = Math.max(0, firstDelta - started - reviewMs);
						}
						if (bytes && bytes <= 64 * 1024) {
							(group ??= []).push(takeBatch());
							groupBytes += bytes;
							if (group.length === 32) await commitGroup(true);
							continue;
						}
						await flush();
						if (!input.responseSchema && event.type === 'text_delta' && event.delta) showText(event.contentIndex, event.delta);
						if (event.type === 'text_end' && event.contentIndex === firstTextIndex && textLead !== undefined) {
							showText(event.contentIndex, '', true);
						}
						if (event.type === 'thinking_start') blockAt(event.contentIndex);
						if (event.type === 'thinking_delta') deliverThinking(event.contentIndex, event.delta, false);
						if (event.type === 'thinking_end') deliverThinking(event.contentIndex, event.content, true);
					}
					if (group) await commitGroup(true);
					if (capture?.groups) capture.outputCommitted = true;
					const result = await stream.result();
					ctx.signal.throwIfAborted();
					await flush({ at: Date.now(), outcome: 'ok', stopReason: result.stopReason, rawStopReason: rawStopReason ?? result.raw.rawStopReason ?? result.raw.stopReason,
						...(firstDeltaMs !== undefined && { firstDeltaMs }) });
					ctx.signal.throwIfAborted();
					const parsed = splitResponseIntent(result.content, true, acceptProgress);
					publishIntent(parsed?.intent);
					if (!modelIntent) {
						for (const block of result.raw.content) {
							if (block.type === 'thinking' && !block.redacted) publishIntent(thinkingHeadingIntent(block.thinking, true));
							if (modelIntent) break;
						}
					}
					const ended = performance.now();
					if (usage.started) diagnostics.record({ requestId: messageId, at: Date.now(), phase: 'done',
						contextUsage: contextUsage(input, result.reportedUsage) }, diagnosticOwner);
						const response = { ...result, content: parsed?.content ?? result.content,
							...(parsed?.progressOnly && { progressOnly: true as const }),
							...(parsed?.segmentSummary && { segmentSummary: parsed.segmentSummary }), metrics: {
						endedAt: Date.now(),
						modelMs: ended - started - reviewMs,
						firstDeltaMs,
						decodeMs: firstDelta === undefined ? undefined : ended - firstDelta,
						contextWindow: Number.isSafeInteger(contextWindow) && contextWindow > 0 ? contextWindow : undefined,
						...(composition && { contextBreakdown: { ...composition, reserved } }),
					} };
					if (!thinking.size) return response;
					const content = response.raw.content.map((block, index) => {
						if (block.type !== 'thinking' || block.redacted) return block;
						finishThinking(index);
						const durationMs = thinking.get(index)?.durationMs;
						return durationMs === undefined ? block : { ...block, durationMs };
					});
					return { ...response, raw: { ...response.raw, content } };
				} catch (error) {
					stream.cancel(error);
					// 先取消网络，再等已接收的文字与用量。失败的提交不能整批重放。
					try {
						try {
							if (group) await commitGroup(false);
						} finally {
							if (capture?.pendingUsage) await capture.pendingUsage;
						}
					} finally {
						await flush({ at: Date.now(), outcome: ctx.signal.aborted ? 'aborted' : 'error', firstDeltaMs });
						if (usage.started || (!service.tracksDispatch
							&& (visibleText || visibleThinking || error instanceof RetryableModelError || error instanceof ContextOverflowError))) {
							await usage.save();
						}
					}
					throw error;
				}
			};
			while (true) {
				const messageId = assistantMessageId(state, requested++);
				if (retry) {
					await ctx.recordAudit?.({ kind: 'retry', ...retry, requestId: messageId, attempt: requested - 1, at: Date.now() });
					retry = undefined;
				}
				// 重新检查模型和工作区可能先于发送失败，不能把上一次的 HTTP 状态带入新尝试。
				const attempt: { capture?: RequestCapture } = {};
				visibleText = false;
				visibleThinking = false;
				sentNow = false;
				try {
					work(true);
					const response = await query(request, messageId, attempt).finally(() => work(false));
					const { capture } = attempt;
					ctx.signal.throwIfAborted();
					if (shortened) verifiedBudgets.set(ctx.task, { model, budget });
					ctx.readDelivery.accept(request.messages);
					ctx.resumeEvidence?.accept(request.messages);
					await ctx.promptContext?.acceptNotes(request.messages);
					await ctx.skillRun?.accept(request.messages);
					const deliveredResults = new Set((ctx.inbox?.() ?? []).flatMap((note) => {
						if (note.kind !== 'result' || note.review?.status !== 'passed') return [];
						const text = '协作资料\n' + JSON.stringify([note]);
						return request.messages.some(({ promptSections }) => promptSections?.some((section) =>
							section.tag === 'collaboration-update' && section.text === text)) ? [note.id] : [];
					}));
					return { ...response, id: messageId, attempt: requested - 1, send: capture?.lastDispatch?.send ?? Math.max(0, (capture?.sends ?? 1) - 1),
						deliveredResults, toolsAvailable: request.tools.length > 0,
						...(request.focusedTools && { offeredTools: new Set(request.tools.map(({ name }) => name)) }),
						goalReportRequired: request.tools.some(({ name }) => name === reportGoalToolName) ? true : undefined };
				} catch (error) {
					const { response: http } = attempt.capture ?? {};
					delete attempt.capture;
					const budgetLeft = !confirmedReconnect && retries < reconnectDelays.length;
					const access = error instanceof SkillAccessChangedError && !visibleText && !visibleThinking && accessRetries < 3
						&& (!sentNow || budgetLeft);
					const overflow = error instanceof ContextOverflowError && !visibleText && !shortened && budgetLeft;
					const network = error instanceof RetryableModelError && !confirmedReconnect;
					const waitMs = network && budgetLeft ? reconnectDelays[reconnects] : undefined;
					const confirm = network && !budgetLeft ? ctx.observer.retryConnection : undefined;
					const retryable = !ctx.signal.aborted && (access || overflow || waitMs !== undefined || Boolean(confirm));
					// 失败先结构化落盘，再决定重试；错误码、状态与等待时长都留证。
					const rawCode = error instanceof Error ? (error as Error & { code?: unknown }).code : undefined;
					await ctx.recordFailure?.({
						requestId: messageId, attempt: requested - 1, at: Date.now(), retryable,
						phase: error instanceof ContextOverflowError ? 'context' : error instanceof SkillAccessChangedError ? 'skill-access' : 'model',
						message: error instanceof Error ? error.message : String(error),
						...(error instanceof Error && { code: typeof rawCode === 'string' ? rawCode : error.constructor.name }),
						...(http?.status !== undefined && { httpStatus: http.status }),
						...(http?.providerRequestId && { providerRequestId: http.providerRequestId }),
						...(waitMs !== undefined && { retryDelayMs: waitMs }),
						retryLimit: reconnectDelays.length,
					});
					ctx.signal.throwIfAborted();
					if (access) {
						accessRetries++;
						if (sentNow) retries++;
						if (transmitted) ctx.skillRun?.rememberTransmission();
						request = await build(!transmitted);
						retry = { previousRequestId: messageId, policy: 'skill-access', waitMs: 0 };
						continue;
					}
					if (overflow) {
						ctx.checkModel?.();
						const size = inputBytes(request);
						const fixed = inputBytes({ ...request, messages: [] });
						ctx.skillRun?.rememberTransmission();
						budget = fixed + Math.floor((size - fixed) / 2);
						shortened = true;
						const smaller = await build(false);
						if (inputBytes(smaller) >= size) throw error;
						retries++;
						request = smaller;
						retry = { previousRequestId: messageId, policy: 'context', waitMs: 0 };
						if (visibleThinking) ctx.observer.onEvent?.({ type: 'model-retry', messageId, waiting: false, reason: 'context' });
						continue;
					}
					if (!(error instanceof RetryableModelError)) throw error;
					transmitted = true;
					// 同一轮只重新请求模型，前面已经保存的工具结果继续作为输入。
					if (waitMs !== undefined) {
						retries++;
						reconnects++;
						ctx.observer.onEvent?.({ type: 'model-retry', messageId, waiting: false });
						const waitingAt = performance.now();
						await delay(waitMs, undefined, { signal: ctx.signal });
						retry = { previousRequestId: messageId, policy: 'reconnect', waitMs: Math.round(performance.now() - waitingAt) };
					} else {
						if (!confirm) throw new Error('模型服务多次重连未成功。已保留本次任务的进度。');
						ctx.observer.onEvent?.({ type: 'model-retry', messageId, waiting: true });
						const waitingAt = performance.now();
						await confirm(ctx.signal);
						retry = { previousRequestId: messageId, policy: 'confirmed', waitMs: Math.round(performance.now() - waitingAt) };
						ctx.observer.onEvent?.({ type: 'model-retry', messageId, waiting: false });
						confirmedReconnect = true;
					}
					if (ctx.skillRun) { ctx.skillRun.rememberTransmission(); request = await build(false); }
				}
			}
		},
	};
}

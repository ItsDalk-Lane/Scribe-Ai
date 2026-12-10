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
			let capture: RequestCapture | undefined;
			let retry: Pick<Extract<import('../types').ConversationAudit, { kind: 'retry' }>, 'previousRequestId' | 'policy' | 'waitMs'> | undefined;
			const work = (active: boolean) => ctx.observer.onWork?.(ctx.task.id, active);
			const query = async (input: ModelRequest, messageId: string) => {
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
					requestId: messageId, messageId, attempt: requested - 1, send: receipt.send ?? usageSend++,
				})));
				let actualFingerprint: string | undefined;
				// Carry local recording callbacks explicitly across the renderer's native Promise boundary.
				const recordRequest = ctx.recordRequest;
				capture = recordRequest ? { taskId: ctx.task.id, requestId: messageId, attempt: requested - 1,
					audit: ctx.recordAudit, record: recordRequest, sources: requestProvenance(input), contextCompactionId: input.contextCompactionId,
				} : undefined;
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
					ctx.previewModelUsage?.({ ...receipt, id: messageId, requestId: messageId, messageId, attempt: requested - 1 });
				});
				let modelIntent: string | undefined;
				const publishIntent = (intent: string | undefined) => {
					if (!intent || intent === modelIntent) return;
					modelIntent = intent;
					ctx.observer.onEvent?.({ type: 'model-intent', intent });
				};
					let firstTextIndex: number | undefined;
					let textLead: string | undefined = '';
					let pendingSegmentSummary: string | undefined;
					const showText = (contentIndex: number, delta: string, complete = false) => {
						firstTextIndex ??= contentIndex;
						if (contentIndex === firstTextIndex && textLead !== undefined) {
							textLead += delta;
							const parsed = splitResponseIntent(textLead, complete);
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
				const thinking = new Map<number, { start: number; shown?: boolean; durationMs?: number; hasIntent?: boolean }>();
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
				// 每个增量在通知界面前落盘，保留块索引与相对时间戳。
				const seen = new Set<string>();
				let deltas: StreamDelta[] = [];
				let batchAt = Date.now();
				const modelProof = new Set<number>();
				const flush = async (end?: StreamBatch['end']) => {
					if (!deltas.length && !end) return;
					const send = capture?.lastDispatch?.send;
					const batch: StreamBatch = { requestId: messageId, attempt: requested - 1, send, at: batchAt, deltas, ...(end && { end }) };
					deltas = [];
					batchAt = Date.now();
					await ctx.recordStream?.(batch);
					if (send !== undefined && !modelProof.has(send) && (batch.deltas.length || end?.outcome === 'ok')) {
						modelProof.add(send);
						await capture?.lastDispatch?.observe({ phase: 'model-output' });
					}
				};
				const note = (kind: StreamDelta['kind'], contentIndex: number, text: string) => {
					if (!text) return;
					seen.add(`${kind}:${contentIndex}`);
					deltas.push({ kind, contentIndex, dt: Math.max(0, Date.now() - batchAt), text });
				};
				const redacted = (index: number, partial: { content: readonly unknown[] }) => {
					const block = partial.content[index] as { type?: string; redacted?: boolean } | undefined;
					return block?.type === 'thinking' && block.redacted === true;
				};
				try {
					for await (const event of stream) {
						ctx.signal.throwIfAborted();
						if (event.type === 'text_delta') note('text', event.contentIndex, event.delta);
						if (event.type === 'toolcall_delta') note('tool-input', event.contentIndex, event.delta);
						if (event.type === 'toolcall_end' && !seen.has(`tool-input:${event.contentIndex}`)) {
							note('tool-input', event.contentIndex, JSON.stringify(event.toolCall.arguments));
						}
						if (event.type === 'thinking_delta' && !redacted(event.contentIndex, event.partial)) note('thinking', event.contentIndex, event.delta);
						// 有的协议整段一次给出，没有增量；结束时补记，避免审计里缺内容。
						if (event.type === 'text_end' && !seen.has(`text:${event.contentIndex}`)) note('text', event.contentIndex, event.content);
						if (event.type === 'thinking_end' && !seen.has(`thinking:${event.contentIndex}`) && !redacted(event.contentIndex, event.partial)) {
							note('thinking', event.contentIndex, event.content);
						}
						if (firstDelta === undefined && deltas.length) {
							firstDelta = performance.now();
							firstDeltaMs = Math.max(0, firstDelta - started - reviewMs);
						}
						await flush();
						if (!input.responseSchema && event.type === 'text_delta' && event.delta) showText(event.contentIndex, event.delta);
						if (event.type === 'text_end' && event.contentIndex === firstTextIndex && textLead !== undefined) {
							showText(event.contentIndex, '', true);
						}
						if (event.type === 'thinking_start' || event.type === 'thinking_delta' || event.type === 'thinking_end') {
							const { contentIndex } = event;
							const block = event.partial.content[contentIndex];
							if (block?.type === 'thinking' && block.redacted) continue;
							const progress = blockAt(contentIndex);
							// Pi Messages 到思考结束才公开是否隐藏这个块。
							if (!progress.hasIntent && (event.type === 'thinking_end' || event.partial.api !== 'pi-messages')) {
								const heading = event.type === 'thinking_end' ? event.content : block?.type === 'thinking' ? block.thinking : '';
								const intent = thinkingHeadingIntent(heading, event.type === 'thinking_end');
								progress.hasIntent = Boolean(intent);
								publishIntent(intent);
							}
							if (event.type === 'thinking_delta' && event.partial.api !== 'pi-messages') showThinking(contentIndex, event.delta);
							if (event.type === 'thinking_end') {
								if (!progress.shown) showThinking(contentIndex, event.content);
								finishThinking(contentIndex);
							}
						}
					}
					const result = await stream.result();
					await flush({ at: Date.now(), outcome: 'ok', stopReason: result.stopReason, rawStopReason: String(result.raw.stopReason),
						...(firstDeltaMs !== undefined && { firstDeltaMs }) });
					ctx.signal.throwIfAborted();
					const parsed = splitResponseIntent(result.content, true);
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
					// 失败或中断前已产出的增量必须留下，重试不会覆盖它。
					await flush({ at: Date.now(), outcome: ctx.signal.aborted ? 'aborted' : 'error', firstDeltaMs });
					if (usage.started || (!service.tracksDispatch
						&& (visibleText || visibleThinking || error instanceof RetryableModelError || error instanceof ContextOverflowError))) {
						await usage.save();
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
				visibleText = false;
				visibleThinking = false;
				sentNow = false;
				try {
					work(true);
					const response = await query(request, messageId).finally(() => work(false));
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
						deliveredResults,
						...(request.focusedTools && { offeredTools: new Set(request.tools.map(({ name }) => name)) }),
						goalReportRequired: request.tools.some(({ name }) => name === reportGoalToolName) ? true : undefined };
				} catch (error) {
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
						...(capture?.response?.status !== undefined && { httpStatus: capture.response.status }),
						...(capture?.response?.providerRequestId && { providerRequestId: capture.response.providerRequestId }),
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

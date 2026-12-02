import { diagnostics, requestCapture } from '../communication/diagnostics';
import type { RequestCapture } from '../communication/diagnostics';
import { reportGoalToolName } from '../interaction/chatGoal';
import { contextUsage } from '../orchestration/context/promptContext';
import { setTimeout as delay } from 'node:timers/promises';
import { ContextBudgetError, inputBytes } from '../orchestration/context/contextBuilder';
import { SkillAccessChangedError, SkillSteeringError } from '../skills/mentions';
import { ContextOverflowError, RetryableModelError } from '../types';
import type { ContextBuilder, ModelCoordinator, ModelRequest, ModelService, StreamBatch, StreamDelta } from '../types';
import { modelUsageAttempts } from './modelUsageAttempts';
import { splitResponseIntent, thinkingHeadingIntent } from './responseIntent';
import { assistantMessageId } from './runState';
import type { ContextComposition } from '../contextMetrics';

const reconnectDelays = [1_000, 3_000, 8_000];

export class InitialContextBudgetError extends ContextBudgetError {}

export function createModelCoordinator(service: Pick<ModelService, 'stream' | 'contextLimits'>, context: ContextBuilder): ModelCoordinator {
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
			const reserved = Math.ceil(window - (window * 0.85 - output));
			let budget = maxBytes;
			let shortened = false;
			const build = async (first: boolean) => {
				try { return await context.build(ctx, state.messages, budget, shortened ? 'overflow' : 'budget'); } catch (error) {
					if (first && error instanceof ContextBudgetError) throw new InitialContextBudgetError(error.message);
					if (!first && error instanceof SkillSteeringError) throw new Error(error.message);
					throw error;
				}
			};
			let request = await build(true);
			let visibleText = false;
			let visibleThinking = false;
			let attempts = 0;
			let requested = 0;
			let transmitted = false;
			let accessRetries = 0;
			let capture: RequestCapture | undefined;
			const work = (active: boolean) => ctx.observer.onWork?.(ctx.task.id, active);
			const query = async (input: ModelRequest, messageId: string) => {
				ctx.signal.throwIfAborted();
				ctx.checkModel?.();
				const review = ctx.resumeReview;
				review?.prepare(input);
				const started = performance.now();
				let firstDelta: number | undefined;
				let firstDeltaMs: number | undefined;
				let reviewMs = 0;
				let composition: ContextComposition | undefined;
				const recordUnfinished = ctx.recordUnfinishedRequest;
				// 用量与请求快照共用同一标识，才能把「这次请求花了多少」对上。
				const usage = modelUsageAttempts(recordUnfinished && ((receipt) => recordUnfinished({ ...receipt, id: messageId })));
				let actualFingerprint: string | undefined;
				const openStream = () => service.stream({
					...input,
					onContextComposition: value => { composition = value; },
					onTransmission: async (address) => {
						await ctx.recordDestination?.(address, actualFingerprint);
						await input.onTransmission?.(address);
					},
					...(attempts === 0 ? {} : { maxRetries: 0 }),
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
							if (ctx.promptContext && !input.video && !input.images && !input.responseSchema) {
								ctx.promptContext.modelInput.last = { request: input, address, fingerprint: destinationFingerprint };
							} else if (ctx.promptContext) delete ctx.promptContext.modelInput.last;
							ctx.checkModel?.();
							ctx.signal.throwIfAborted();
							await usage.transmitted(address, ctx.signal);
							transmitted = true;
						} finally {
							reviewMs += performance.now() - waitingAt;
							if (mayWaitForUser && !ctx.signal.aborted) work(true);
						}
					},
				}, (receipt) => {
					usage.update(receipt);
					ctx.previewModelUsage?.({ ...receipt, id: messageId });
				});
				// 发送层在这次请求的归属上下文里取到落盘入口，把完整请求体交回会话记录。
				capture = ctx.recordRequest ? { taskId: ctx.task.id, requestId: messageId, attempt: attempts, record: ctx.recordRequest } : undefined;
				const stream = capture ? requestCapture.run(capture, openStream) : openStream();
				let modelIntent: string | undefined;
				const publishIntent = (intent: string | undefined) => {
					if (!intent || intent === modelIntent) return;
					modelIntent = intent;
					ctx.observer.onEvent?.({ type: 'model-intent', intent });
				};
				let firstTextIndex: number | undefined;
				let textLead: string | undefined = '';
				const showText = (contentIndex: number, delta: string, complete = false) => {
					firstTextIndex ??= contentIndex;
					if (contentIndex === firstTextIndex && textLead !== undefined) {
						textLead += delta;
						const parsed = splitResponseIntent(textLead, complete);
						if (!parsed) return;
						textLead = undefined;
						publishIntent(parsed.intent);
						delta = parsed.content;
					}
					if (!delta) return;
					visibleText = true;
					ctx.observer.onEvent?.({ type: 'text-delta', messageId, contentIndex, text: delta });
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
				// 增量按约 250ms 一批落盘，段内保留块索引与相对时间戳，可确定性回放。
				const seen = new Set<string>();
				let deltas: StreamDelta[] = [];
				let batchAt = Date.now();
				let lastFlush = batchAt;
				const flush = async (end?: StreamBatch['end']) => {
					if (!deltas.length && !end) return;
					const batch: StreamBatch = { requestId: messageId, attempt: attempts, at: batchAt, deltas, ...(end && { end }) };
					deltas = [];
					batchAt = Date.now();
					lastFlush = batchAt;
					await ctx.recordStream?.(batch);
				};
				const note = (kind: StreamDelta['kind'], contentIndex: number, text: string) => {
					if (!text) return;
					seen.add(`${kind}:${contentIndex}`);
					deltas.push({ kind, contentIndex, dt: Date.now() - batchAt, text });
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
						if (event.type === 'thinking_delta' && !redacted(event.contentIndex, event.partial)) note('thinking', event.contentIndex, event.delta);
						// 有的协议整段一次给出，没有增量；结束时补记，避免审计里缺内容。
						if (event.type === 'text_end' && !seen.has(`text:${event.contentIndex}`)) note('text', event.contentIndex, event.content);
						if (event.type === 'thinking_end' && !seen.has(`thinking:${event.contentIndex}`) && !redacted(event.contentIndex, event.partial)) {
							note('thinking', event.contentIndex, event.content);
						}
						if (Date.now() - lastFlush >= 250) await flush();
						if (firstDelta === undefined && (event.type === 'text_delta' || event.type === 'thinking_delta') && event.delta) {
							firstDelta = performance.now();
							firstDeltaMs = firstDelta - started - reviewMs;
						}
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
						contextUsage: contextUsage(input, result.reportedUsage) });
					const response = { ...result, content: parsed?.content ?? result.content, metrics: {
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
					await flush({ at: Date.now(), outcome: ctx.signal.aborted ? 'aborted' : 'error' }).catch(() => {});
					if (usage.started || visibleText || visibleThinking || error instanceof RetryableModelError || error instanceof ContextOverflowError) {
						await usage.save();
					}
					throw error;
				}
			};
			while (true) {
				const messageId = assistantMessageId(state, requested++);
				visibleText = false;
				visibleThinking = false;
				try {
					work(true);
					const response = await query(request, messageId).finally(() => work(false));
					ctx.signal.throwIfAborted();
					ctx.readDelivery.accept(request.messages);
					await ctx.skillRun?.accept(request.messages);
					const requiredToolIntents = new Set(request.tools.filter(({ inputSchema }) =>
						Array.isArray(inputSchema.required) && inputSchema.required.includes('intent')).map(({ name }) => name));
					return { ...response, id: messageId, requiredToolIntents,
						goalReportRequired: request.tools.some(({ name }) => name === reportGoalToolName) ? true : undefined };
				} catch (error) {
					ctx.signal.throwIfAborted();
					const retryable = error instanceof RetryableModelError;
					const waitMs = retryable ? reconnectDelays[attempts] : undefined;
					// 失败先结构化落盘，再决定重试；错误码、状态与等待时长都留证。
					await ctx.recordFailure?.({
						requestId: messageId, attempt: attempts, at: Date.now(), retryable,
						phase: error instanceof ContextOverflowError ? 'context' : error instanceof SkillAccessChangedError ? 'skill-access' : 'model',
						message: error instanceof Error ? error.message : String(error),
						...(error instanceof Error && { code: error.constructor.name }),
						...(capture?.response?.status !== undefined && { httpStatus: capture.response.status }),
						...(capture?.response?.providerRequestId && { providerRequestId: capture.response.providerRequestId }),
						...(waitMs !== undefined && { retryDelayMs: waitMs }),
						retryLimit: reconnectDelays.length,
					});
					if (error instanceof SkillAccessChangedError && !visibleText && !visibleThinking && accessRetries++ < 3) {
						if (transmitted) ctx.skillRun?.rememberTransmission();
						request = await build(!transmitted);
						continue;
					}
					if (error instanceof ContextOverflowError && !visibleText && !shortened) {
						ctx.checkModel?.();
						const size = inputBytes(request);
						const fixed = inputBytes({ ...request, messages: [] });
						ctx.skillRun?.rememberTransmission();
						budget = fixed + Math.floor((size - fixed) / 2);
						shortened = true;
						const smaller = await build(false);
						if (inputBytes(smaller) >= size) throw error;
						request = smaller;
						if (visibleThinking) ctx.observer.onEvent?.({ type: 'model-retry', messageId, waiting: false, reason: 'context' });
						continue;
					}
					if (!(error instanceof RetryableModelError)) throw error;
					transmitted = true;
					// 同一轮只重新请求模型，前面已经保存的工具结果继续作为输入。
					const pause = reconnectDelays[attempts++];
					if (pause !== undefined) {
						ctx.observer.onEvent?.({ type: 'model-retry', messageId, waiting: false });
						await delay(pause, undefined, { signal: ctx.signal });
					} else {
						if (!ctx.observer.retryConnection) throw new Error('模型服务多次重连未成功。已保留本次任务的进度。');
						ctx.observer.onEvent?.({ type: 'model-retry', messageId, waiting: true });
						await ctx.observer.retryConnection(ctx.signal);
						ctx.observer.onEvent?.({ type: 'model-retry', messageId, waiting: false });
						attempts = 0;
					}
					if (ctx.skillRun) { ctx.skillRun.rememberTransmission(); request = await build(false); }
				}
			}
		},
	};
}

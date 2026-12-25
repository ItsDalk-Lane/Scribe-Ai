import { Buffer } from 'node:buffer';
import { requestProvenance } from '../communication/requestProvenance';
import { redactModelError } from '../communication/requestSnapshot';
import { diagnostics } from '../communication/diagnostics';
import type { RequestCapture } from '../communication/diagnostics';
import { sanitizeMemoryToolInput } from '../orchestration/memoryV2/sanitize';
import { reportGoalToolName } from '../interaction/chatGoal';
import { contextUsage } from '../orchestration/context/promptContext';
import { setTimeout as delay } from 'node:timers/promises';
import { collaborationUpdatePrefix, ContextBudgetError, inputBytes } from '../orchestration/context/contextBuilder';
import { SkillAccessChangedError, SkillSteeringError } from '../skills/mentions';
import { ContextOverflowError, RetryableModelError } from '../types';
import type { ContextBuilder, ModelCoordinator, ModelRequest, ModelService, ReportedUsage, StreamBatch, StreamDelta } from '../types';
import { auditUsage, modelUsageAttempts } from './modelUsageAttempts';
import { splitResponseIntent, thinkingHeadingIntent } from './responseIntent';
import { assistantMessageId } from './runState';
import type { ContextComposition } from '../contextMetrics';

const reconnectDelays = [1_000, 3_000, 8_000];
const CALIBRATION_TTL_MS = 15 * 60 * 1_000;
const DEFAULT_UNKNOWN_WINDOW = 64_000;
const MAX_OVERFLOW_RETRIES = 3;

interface LearnedContextLimits {
	observedWindowTokens?: number;
	observedBodyBytes?: number;
	verifiedMaxBytes?: number;
	verifiedOverflowBudget?: number;
	rejectedMinBytes?: number;
	bytesPerTokenEma?: number;
	updatedAt: number;
}

function readCalibration(store: Map<string, LearnedContextLimits>, key: string, now: number): LearnedContextLimits | undefined {
	const entry = store.get(key);
	if (!entry) return undefined;
	if (now - entry.updatedAt > CALIBRATION_TTL_MS) {
		store.delete(key);
		return undefined;
	}
	return entry;
}

function upsertCalibration(store: Map<string, LearnedContextLimits>, key: string, patch: Omit<LearnedContextLimits, 'updatedAt'>, now: number): void {
	const prev = readCalibration(store, key, now);
	store.set(key, { ...prev, ...patch, updatedAt: now });
	if (store.size > 64) {
		const oldest = store.keys().next().value;
		if (oldest !== undefined) store.delete(oldest);
	}
}

function reportedInputTokens(usage?: ReportedUsage): number | undefined {
	if (!usage) return undefined;
	if (typeof usage.prompt === 'number' && Number.isFinite(usage.prompt) && usage.prompt > 0) return usage.prompt;
	const sum = (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
	return Number.isFinite(sum) && sum > 0 ? sum : undefined;
}

function formatOverflowFailure(error: ContextOverflowError, configuredWindow?: number, observedWindowTokens?: number): ContextOverflowError {
	if (observedWindowTokens !== undefined && configuredWindow !== undefined && observedWindowTokens < configuredWindow) {
		return new ContextOverflowError(
			`模型服务实际上下文上限（${observedWindowTokens.toLocaleString('en-US')} tokens）小于当前配置的模型窗口（${configuredWindow.toLocaleString('en-US')} tokens），压缩历史与工具结果后仍无法装入请求。请在推理服务调大上下文长度，或调低插件中的模型上下文窗口配置。`,
			error.limits,
		);
	}
	if (observedWindowTokens !== undefined) {
		return new ContextOverflowError(
			`模型服务实际上下文上限为 ${observedWindowTokens.toLocaleString('en-US')} tokens，压缩历史与工具结果后仍无法装入当前请求。请调大推理服务的上下文长度或缩小本次范围后重试。`,
			error.limits,
		);
	}
	if (configuredWindow !== undefined) {
		return new ContextOverflowError(
			`模型服务拒绝了当前请求（输入超出服务端实际上下文上限；当前插件配置窗口为 ${configuredWindow.toLocaleString('en-US')} tokens）。压缩历史与工具结果后仍无法装入，请检查模型服务实际加载的上下文长度或缩小本次范围后重试。`,
			error.limits,
		);
	}
	return new ContextOverflowError(
		'模型服务报告输入超出实际上下文上限，压缩历史与工具结果后仍无法装入。请检查模型服务的上下文长度配置或缩小本次范围后重试。',
		error.limits,
	);
}

export class InitialContextBudgetError extends ContextBudgetError {
	constructor(message: string, details?: { minimumBytes?: number; budgetBytes?: number }) {
		super(message, details);
	}
}

export function createModelCoordinator(service: Pick<ModelService, 'stream' | 'contextLimits' | 'tracksDispatch' | 'toolTransport'>, context: ContextBuilder): ModelCoordinator {
	const modelCalibrations = new Map<string, LearnedContextLimits>();
	const conversationCalibrations = new Map<string, LearnedContextLimits>();
	return {
		nextTurn: async (state, ctx) => {
			ctx.signal.throwIfAborted();
			ctx.checkModel?.();
			ctx.toolTransport = service.toolTransport?.(ctx.model) ?? ctx.toolTransport ?? 'flat';
			const limits = service.contextLimits?.(ctx.model);
			const { contextWindow = 0, maxTokens = 0 } = limits ?? {};
			const hasConfiguredWindow = Number.isFinite(contextWindow) && contextWindow > 0;
			const configuredWindow = hasConfiguredWindow ? contextWindow : DEFAULT_UNKNOWN_WINDOW;
			const configuredOutput = Number.isFinite(maxTokens) && maxTokens > 0 ? maxTokens : 8_000;
			const now = Date.now();
			const modelKey = JSON.stringify([ctx.model.providerId, ctx.model.model, contextWindow, maxTokens]);
			const conversationKey = JSON.stringify([ctx.task.request.conversationId, modelKey]);
			const modelCal = readCalibration(modelCalibrations, modelKey, now);
			const convCal = readCalibration(conversationCalibrations, conversationKey, now);

			const observedWindow = modelCal?.observedWindowTokens;
			const effectiveWindow = observedWindow && observedWindow < configuredWindow ? observedWindow : configuredWindow;
			const output = Math.min(configuredOutput, effectiveWindow / 3);
			// shortcut: 默认按 2 字节/token 保守估算；收到服务端真实 prompt 用量后在线温和校准。
			const density = modelCal?.bytesPerTokenEma
				? Math.min(3.2, Math.max(2, modelCal.bytesPerTokenEma * 0.9))
				: 2;
			const configuredMaxBytes = Math.floor((configuredWindow * 0.85 - Math.min(configuredOutput, configuredWindow / 3)) * density);
			let maxBytes = Math.floor((effectiveWindow * 0.85 - output) * density);
			if (modelCal?.observedBodyBytes) {
				maxBytes = Math.min(maxBytes, Math.floor(modelCal.observedBodyBytes * 0.85));
			}
			let budget = maxBytes;
			if (convCal?.verifiedOverflowBudget !== undefined) {
				budget = Math.min(budget, convCal.verifiedOverflowBudget);
			}
			if (convCal?.rejectedMinBytes !== undefined) {
				budget = Math.min(budget, Math.max(1_024, Math.floor(convCal.rejectedMinBytes * 0.85)));
			}
			budget = Math.max(1_024, budget);
			// Trigger against the actual effective input allowance so mismatched configured windows cannot hide the soft watermark.
			ctx.softContextBytes = Math.floor(budget * 0.60);
			let shortened = false;
			let overflowRetries = 0;
			const build = async (first: boolean) => {
				try { return await context.build(ctx, state.messages, budget, shortened ? 'overflow' : 'budget'); } catch (error) {
					if (first && error instanceof ContextBudgetError) {
						throw new InitialContextBudgetError(error.message, { minimumBytes: error.minimumBytes, budgetBytes: error.budgetBytes });
					}
					if (!first && error instanceof SkillSteeringError) throw new Error(error.message);
					throw error;
				}
			};
			let request: ModelRequest;
			try {
				request = await build(true);
			} catch (error) {
				if (budget >= configuredMaxBytes || !(error instanceof InitialContextBudgetError)) throw error;
				// 后续步骤可能新增无法缩短的规则或工具定义，优先抬升到不可压缩底线（不超过本地配置上限）。
				const lifted = error.minimumBytes !== undefined
					? Math.min(configuredMaxBytes, Math.max(budget, error.minimumBytes))
					: configuredMaxBytes;
				if (lifted <= budget) throw error;
				budget = lifted;
				ctx.softContextBytes = Math.floor(budget * 0.60);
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
					...(input.containsMemoryEvidence && { containsLocalEvidence: true as const }),
					sources: requestProvenance(input),
					retrievalTrace: input.retrievalTrace, memoryTrace: input.memoryTrace, memoryWrite: input.memoryWrite,
					contextCompactionId: input.contextCompactionId,
				} : undefined;
				attempt.capture = capture;
				const diagnosticOwner = ctx.diagnosticOwner ?? ctx.task.request.conversationId;
				const stream = service.stream({
					...input, diagnosticOwner, requestCapture: capture,
					...(ctx.prefixStability && {
						prefixDiagnostic: ctx.prefixStability,
						revalidateForWarming: async (address: string, search?: string) => {
							// 依赖一次性交互式恢复确认（resumeReview）或已中止的请求不可静默保温，避免触发 UI 或绕过一次性授权。
							if (ctx.signal.aborted || review) return false;
							try {
								if (ctx.prefixStability?.canWarm && !ctx.prefixStability.canWarm()) return false;
								if (!ctx.permissions.canSendOutbound()) return false;
								ctx.checkModel?.();
								await ctx.checkWorkspace?.();
								if (input.revalidateForWarming) {
									if (!await input.revalidateForWarming(address, search)) return false;
								}
								if (ctx.signal.aborted || !ctx.permissions.canSendOutbound()) return false;
								ctx.checkModel?.();
								await ctx.checkWorkspace?.();
								return true;
							} catch {
								return false;
							}
						},
					}),
					onContextComposition: value => { composition = value; },
					onTransmission: async (address) => {
						await ctx.recordDestination?.(address, actualFingerprint);
						await input.onTransmission?.(address);
					},
					onDispatch: async (address, send) => {
						await usage.transmitted(address, ctx.signal, send);
						sentNow = transmitted = true;
						await input.onDispatch?.(address, send, { requestId: messageId, attempt: attemptIndex });
						await input.commitTools?.();
					},
					maxRetries: 0,
					beforeSend: async (address: string, destinationFingerprint?: string, routeFingerprint?: string, search?: string) => {
						actualFingerprint = destinationFingerprint;
						const waitingAt = performance.now();
						const mayWaitForUser = Boolean(review || ctx.destinationCheck);
						if (mayWaitForUser) work(false);
						try {
							ctx.checkModel?.();
							await review?.beforeSend(address);
							await ctx.destinationCheck?.(input, address, destinationFingerprint);
							await input.beforeSend?.(address, destinationFingerprint, routeFingerprint, search);
							ctx.checkModel?.();
							await ctx.checkWorkspace?.();
							ctx.signal.throwIfAborted();
							if (!service.tracksDispatch) {
								await usage.transmitted(address, ctx.signal);
								sentNow = transmitted = true;
								await input.commitTools?.();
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
							const parsed = splitResponseIntent(textLead, complete, acceptProgress, ctx.uiLanguage);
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
						const intent = thinkingHeadingIntent(progress.heading, complete, ctx.uiLanguage);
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
							note('tool-input', event.contentIndex, JSON.stringify(sanitizeMemoryToolInput(event.call.name, event.call.input)));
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
					const parsed = splitResponseIntent(result.content, true, acceptProgress, ctx.uiLanguage);
					publishIntent(parsed?.intent);
					if (!modelIntent) {
						for (const block of result.raw.content) {
							if (block.type === 'thinking' && !block.redacted) publishIntent(thinkingHeadingIntent(block.thinking, true, ctx.uiLanguage));
							if (modelIntent) break;
						}
					}
					const ended = performance.now();
					if (usage.started) diagnostics.record({ requestId: messageId, at: Date.now(), phase: 'done',
						contextUsage: contextUsage(input, result.reportedUsage) }, diagnosticOwner);
						const activeObservedWindow = readCalibration(modelCalibrations, modelKey, Date.now())?.observedWindowTokens;
						const reportedContextWindow = activeObservedWindow && activeObservedWindow > 0
							? Math.min(hasConfiguredWindow ? contextWindow : activeObservedWindow, activeObservedWindow)
							: (Number.isSafeInteger(contextWindow) && contextWindow > 0 ? contextWindow : undefined);
						const activeWindow = reportedContextWindow ?? effectiveWindow;
						const activeOutput = Math.min(configuredOutput, activeWindow / 3);
						const activeReserved = Math.ceil(activeWindow - (activeWindow * 0.85 - activeOutput));
						const response = { ...result, content: parsed?.content ?? result.content,
							...(parsed?.progressOnly && { progressOnly: true as const }),
							...(parsed?.segmentSummary && { segmentSummary: parsed.segmentSummary }), metrics: {
						endedAt: Date.now(),
						modelMs: ended - started - reviewMs,
						firstDeltaMs,
						decodeMs: firstDelta === undefined ? undefined : ended - firstDelta,
						contextWindow: reportedContextWindow,
						...(composition && { contextBreakdown: { ...composition, reserved: activeReserved } }),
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
					const sentBytes = inputBytes(request);
					const okNow = Date.now();
					const existingConv = readCalibration(conversationCalibrations, conversationKey, okNow);
					upsertCalibration(conversationCalibrations, conversationKey, {
						verifiedMaxBytes: Math.max(existingConv?.verifiedMaxBytes ?? 0, sentBytes),
						...(shortened && { verifiedOverflowBudget: budget }),
						...(existingConv?.rejectedMinBytes !== undefined && sentBytes >= existingConv.rejectedMinBytes
							&& { rejectedMinBytes: undefined }),
					}, okNow);
					const actualPromptTokens = !request.images && !request.video && !request.pdf && !request.file
						? reportedInputTokens(response.reportedUsage) : undefined;
					if (actualPromptTokens !== undefined && actualPromptTokens >= 500) {
						const sampleDensity = sentBytes / actualPromptTokens;
						if (Number.isFinite(sampleDensity) && sampleDensity >= 1.2 && sampleDensity <= 5) {
							const prevDensity = readCalibration(modelCalibrations, modelKey, okNow)?.bytesPerTokenEma;
							const ema = prevDensity === undefined ? sampleDensity : prevDensity * 0.7 + sampleDensity * 0.3;
							upsertCalibration(modelCalibrations, modelKey, { bytesPerTokenEma: ema }, okNow);
						}
					}
					ctx.readDelivery.accept(request.messages);
					ctx.resumeEvidence?.accept(request.messages);
					await ctx.promptContext?.acceptNotes(request.messages);
					await ctx.skillRun?.accept(request.messages);
					const offeredNames = request.toolExecutionAllowList
						? new Set(request.toolExecutionAllowList)
						: new Set(request.tools.map(({ name }) => name));
					if (!request.toolExecutionAllowList) {
						for (const message of request.messages) {
							for (const name of message.toolsRemoved ?? []) offeredNames.delete(name);
							for (const tool of message.toolsAdded ?? []) offeredNames.add(tool.name);
						}
					}
					const deliveredResults = new Set((ctx.inbox?.() ?? []).flatMap((note) => {
						if (note.kind !== 'result' || note.review?.status !== 'passed') return [];
						const text = collaborationUpdatePrefix + JSON.stringify([note]);
						return request.messages.some(({ promptSections }) => promptSections?.some((section) =>
							section.tag === 'collaboration-update' && section.text === text)) ? [note.id] : [];
					}));
					return { ...response, id: messageId, attempt: requested - 1, send: capture?.lastDispatch?.send ?? Math.max(0, (capture?.sends ?? 1) - 1),
						deliveredResults, toolsAvailable: request.tools.length > 0,
						...(request.calculationDelivery && { calculationDelivery: true as const }),
						offeredTools: offeredNames,
						goalReportRequired: [...offeredNames].includes(reportGoalToolName) ? true : undefined };
				} catch (error) {
					const { response: http } = attempt.capture ?? {};
					delete attempt.capture;
					const safeError = request.containsMemoryEvidence === true || request.containsLocalEvidence === true
						? redactModelError(error, http?.status) : error;
					const budgetLeft = !confirmedReconnect && retries < reconnectDelays.length;
					const access = error instanceof SkillAccessChangedError && !visibleText && !visibleThinking && accessRetries < 3
						&& (!sentNow || budgetLeft);
					const overflow = error instanceof ContextOverflowError && !visibleText
						&& overflowRetries < MAX_OVERFLOW_RETRIES && budgetLeft;
					const network = error instanceof RetryableModelError && !confirmedReconnect;
					const waitMs = network && budgetLeft ? reconnectDelays[reconnects] : undefined;
					const confirm = network && !budgetLeft ? ctx.observer.retryConnection : undefined;
					const retryable = !ctx.signal.aborted && (access || overflow || waitMs !== undefined || Boolean(confirm));
					// 失败先结构化落盘，再决定重试；错误码、状态与等待时长都留证。
					const rawCode = safeError instanceof Error ? (safeError as Error & { code?: unknown }).code : undefined;
					await ctx.recordFailure?.({
						requestId: messageId, attempt: requested - 1, at: Date.now(), retryable,
						phase: error instanceof ContextOverflowError ? 'context' : error instanceof SkillAccessChangedError ? 'skill-access' : 'model',
						message: safeError instanceof Error ? safeError.message : String(safeError),
						...(safeError instanceof Error && { code: typeof rawCode === 'string' ? rawCode : safeError.constructor.name }),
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
					if (error instanceof ContextOverflowError) {
						const rejectedBytes = inputBytes(request);
						const parsed = error.limits;
						const failNow = Date.now();
						if (parsed?.maxContextTokens || parsed?.maxBodyBytes) {
							const prevModel = readCalibration(modelCalibrations, modelKey, failNow);
							const nextWindow = parsed.maxContextTokens !== undefined
								? Math.min(prevModel?.observedWindowTokens ?? Infinity, parsed.maxContextTokens)
								: prevModel?.observedWindowTokens;
							const nextBody = parsed.maxBodyBytes !== undefined
								? Math.min(prevModel?.observedBodyBytes ?? Infinity, parsed.maxBodyBytes)
								: prevModel?.observedBodyBytes;
							const sampleDensity = parsed.actualInputTokens && parsed.actualInputTokens >= 100
								? rejectedBytes / parsed.actualInputTokens : undefined;
							upsertCalibration(modelCalibrations, modelKey, {
								...(nextWindow !== undefined && Number.isFinite(nextWindow) && { observedWindowTokens: nextWindow }),
								...(nextBody !== undefined && Number.isFinite(nextBody) && { observedBodyBytes: nextBody }),
								...(sampleDensity && sampleDensity >= 1.2 && sampleDensity <= 5 && { bytesPerTokenEma: sampleDensity }),
							}, failNow);
						}
						const prevConv = readCalibration(conversationCalibrations, conversationKey, failNow);
						upsertCalibration(conversationCalibrations, conversationKey, {
							rejectedMinBytes: Math.min(prevConv?.rejectedMinBytes ?? Infinity, rejectedBytes),
						}, failNow);
					}
					if (overflow) {
						ctx.checkModel?.();
						const size = inputBytes(request);
						const fixed = inputBytes({ ...request, messages: [] });
						ctx.skillRun?.rememberTransmission();
						const latestModelCal = readCalibration(modelCalibrations, modelKey, Date.now());
						const latestConvCal = readCalibration(conversationCalibrations, conversationKey, Date.now());
						const parsed = error.limits;
						let targetBudget: number | undefined;
						if (parsed?.maxContextTokens) {
							const realOutput = Math.min(configuredOutput, parsed.maxContextTokens / 3);
							const exactDensity = parsed.actualInputTokens && parsed.actualInputTokens > 0
								? size / parsed.actualInputTokens
								: (latestModelCal?.bytesPerTokenEma
									? Math.min(3.2, Math.max(2, latestModelCal.bytesPerTokenEma * 0.9))
									: 2);
							const estimated = Math.floor((parsed.maxContextTokens * 0.85 - realOutput) * exactDensity);
							if (estimated > 0) targetBudget = Math.min(estimated, Math.floor(size * 0.9));
						}
						if (parsed?.maxBodyBytes) {
							const bodyTarget = Math.floor(parsed.maxBodyBytes * 0.85);
							targetBudget = targetBudget !== undefined ? Math.min(targetBudget, bodyTarget) : Math.min(bodyTarget, Math.floor(size * 0.9));
						}
						if (targetBudget === undefined) {
							const verifiedOk = latestConvCal?.verifiedMaxBytes;
							const midpoint = fixed + Math.floor((size - fixed) / 2);
							// 若本对话已有已验证通过的较小请求，优先收束到该上界附近，避免首次超限就过度削减。
							targetBudget = overflowRetries === 0 && verifiedOk !== undefined && verifiedOk < size && verifiedOk >= midpoint
								? Math.min(verifiedOk, Math.floor(size * 0.85))
								: midpoint;
						}
						budget = Math.max(fixed, Math.min(targetBudget, size - 1));
						shortened = true;
						ctx.softContextBytes = Math.floor(budget * 0.60);
						let smaller: ModelRequest;
						try {
							smaller = await build(false);
						} catch (buildError) {
							if (buildError instanceof ContextBudgetError && buildError.minimumBytes !== undefined && buildError.minimumBytes < size) {
								// 目标预算砍穿了不可压缩底线（prefix + first + minTail），但底线仍小于被拒请求，按底线压缩后再试。
								budget = buildError.minimumBytes;
								ctx.softContextBytes = Math.floor(budget * 0.60);
								try {
									smaller = await build(false);
								} catch {
									throw formatOverflowFailure(error, hasConfiguredWindow ? contextWindow : undefined, latestModelCal?.observedWindowTokens);
								}
							} else if (buildError instanceof ContextBudgetError) {
								throw formatOverflowFailure(error, hasConfiguredWindow ? contextWindow : undefined, latestModelCal?.observedWindowTokens);
							} else {
								throw buildError;
							}
						}
						if (inputBytes(smaller) >= size) {
							throw formatOverflowFailure(error, hasConfiguredWindow ? contextWindow : undefined, latestModelCal?.observedWindowTokens);
						}
						overflowRetries++;
						retries++;
						request = smaller;
						retry = { previousRequestId: messageId, policy: 'context', waitMs: 0 };
						if (visibleThinking) ctx.observer.onEvent?.({ type: 'model-retry', messageId, waiting: false, reason: 'context' });
						continue;
					}
					if (error instanceof ContextOverflowError) {
						const latestModelCal = readCalibration(modelCalibrations, modelKey, Date.now());
						throw formatOverflowFailure(error, hasConfiguredWindow ? contextWindow : undefined, latestModelCal?.observedWindowTokens);
					}
					if (!(error instanceof RetryableModelError)) throw safeError;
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

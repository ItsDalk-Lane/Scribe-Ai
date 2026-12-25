import { interruptedAudit } from './interruptedAudit';
import { randomUUID } from 'node:crypto';
import { taskMessage } from '../context/contextBuilder';
import { updateTaskState } from '../taskManager';
import { approvalAllowed } from '../../tools/support/approvalDecision';
import { latestIncompleteReply, newContinuationText } from '../../runtime/continuationText';
import type {
	AuxiliaryUsage, ConversationEntry, ConversationStore, Message, ModelUsageReceipt, RunBoundary, RunCheckpoint, RunObserver, RunState, RunStep, SavedRun, Task, TerminalRunStatus,
} from '../../types';

function finalStatus(state: RunState): TerminalRunStatus {
	const { status } = state;
	return status === 'idle' || status === 'running' || status === 'awaiting-approval' ? 'failed' : status;
}

type DraftThinking = NonNullable<Message['thinkingBlocks']>[number] & { started: number };
type DraftBlock = { type: 'text'; contentIndex: number; text: string } | DraftThinking;

function savedThinking({ started, durationMs, ...block }: DraftThinking) {
	return { ...block, durationMs: durationMs ?? Math.round(performance.now() - started) };
}

function visibleThinking(blocks: Iterable<DraftBlock>, completedOnly = false): NonNullable<Message['thinkingBlocks']> {
	return Array.from(blocks).flatMap((block) => block.type === 'thinking' && block.thinking.trim()
		&& (!completedOnly || block.durationMs !== undefined) ? [savedThinking(block)] : []);
}

export function trackRun(store: Pick<ConversationStore, 'append'> | undefined, task: Task, observer: RunObserver, restored?: SavedRun) {
	const taskId = task.id;
	const conversationId = task.request.conversationId;
	let step: RunStep = restored?.step ?? { phase: 'starting', turn: 0 };
	let savedMessages = restored?.state.messages.length ?? 0;
	let auxiliaryUsage = restored?.state.auxiliaryUsage ?? [];
	const mainUsage = Symbol();
	const activeUsage = new Map<symbol, AuxiliaryUsage>();
	let compaction = restored?.state.contextCompaction;
	let canCheckpointThinking = false;
	let draft: { id: string; blocks: Map<string, DraftBlock> } | undefined;
	let checkpoints = Promise.resolve();
	let failure: Error | undefined;
	// 轮次与步骤边界只作审计，不参与恢复点推进；工具按调用编号配对，并行读取不会错配。
	const runId = randomUUID();
	let stepNo = 0;
	let openTurn: number | undefined;
	let openModel: { no: number; turn: number } | undefined;
	const openTools = new Map<string, { no: number; turn: number; name: string }>();

	const pendingBoundaries: ConversationEntry[] = [];

	async function append(entries: ConversationEntry[]) {
		if (failure) throw failure;
		// 边界搭下一批写入的车，不额外拉长检查点链；放在末尾，保持批次首条仍是起始或正文。
		const boundaries = pendingBoundaries.splice(0);
		const all = entries[0]?.type === 'start' || entries[0]?.type === 'messages'
			? [...entries, ...boundaries] : [...boundaries, ...entries];
		if (!all.length) return;
		try {
			await store?.append(conversationId, all);
		} catch (error) {
			failure = Object.assign(new Error('无法保存对话或操作进度。'), { cause: error });
			throw failure;
		}
	}

	const writeBoundary = (boundary: RunBoundary) => {
		pendingBoundaries.push({ type: 'boundary', taskId, boundary: { ...boundary, runId } });
	};
	const closeModel = (outcome: RunBoundary['outcome'], at = Date.now()) => {
		if (!openModel) return;
		writeBoundary({ kind: 'step-end', turn: openModel.turn, at, step: openModel.no, phase: 'model', outcome });
		openModel = undefined;
	};

	function withDetails(state: RunState, usage = auxiliaryUsage): RunState {
		const usageChanged = usage.length > 0 && state.auxiliaryUsage !== usage;
		const compactionChanged = compaction !== undefined && state.contextCompaction !== compaction;
		return usageChanged || compactionChanged ? {
			...state, ...(usageChanged && { auxiliaryUsage: usage }), ...(compactionChanged && { contextCompaction: compaction }),
		} : state;
	}

	function currentUsage() {
		return activeUsage.size ? [...auxiliaryUsage, ...activeUsage.values()] : auxiliaryUsage;
	}

	function publishUsage() {
		observer.onEvent?.({ type: 'auxiliary-usage', auxiliaryUsage: currentUsage() });
	}

	function previewUsage(this: void, key: symbol, usage: AuxiliaryUsage) {
		activeUsage.set(key, usage);
		publishUsage();
	}

	function beginBoundary(event: RunCheckpoint) {
		if (event.type === 'turn-start') {
			const at = Date.now();
			closeModel('ok', at);
			if (openTurn !== undefined) writeBoundary({ kind: 'turn-end', turn: openTurn, at });
			openTurn = event.turn;
			writeBoundary({ kind: 'turn-start', turn: event.turn, at });
			openModel = { no: ++stepNo, turn: event.turn };
			writeBoundary({ kind: 'step-start', turn: event.turn, at, step: openModel.no, phase: 'model' });
		}
		if (event.type === 'tool-start') {
			// 模型已经产出调用，本步骤到此结束，工具步骤另起编号。
			closeModel('ok');
			const turn = openTurn ?? 0;
			const info = { no: ++stepNo, turn, name: event.call.name };
			openTools.set(event.call.id, info);
			writeBoundary({ kind: 'step-start', turn, at: Date.now(), step: info.no, phase: 'tool', call: { id: event.call.id, name: event.call.name } });
		}
	}

	async function record(event: RunCheckpoint) {
		await checkpoints;
		beginBoundary(event);
		const entries: ConversationEntry[] = [];
		const previous = step;
		switch (event.type) {
			case 'context-compaction':
				if (JSON.stringify(event.compaction) === JSON.stringify(compaction)) return;
				await append([{ type: 'context-compaction', taskId, compaction: event.compaction }]);
				compaction = event.compaction;
				observer.onEvent?.(event);
				return;
			case 'turn-start':
				step = { phase: 'model', turn: event.turn };
				draft = undefined;
				// 续做时，这个检查点在发送确认之后才会写入。
				canCheckpointThinking = true;
				break;
			case 'tool-start':
				step = { phase: 'tool', turn: step.turn, call: { id: event.call.id, name: event.call.name } };
				break;
			case 'state': {
				const { state } = event;
				const messages = state.messages.slice(savedMessages);
				if (messages.some(({ role, local, incomplete }) => role === 'assistant' && !local && !incomplete)) activeUsage.delete(mainUsage);
				if (messages.some((message) => message.role === 'assistant')) draft = undefined;
				if (state.waitingForMailbox && step.phase !== 'mailbox') step = { ...step, phase: 'mailbox', turn: state.turn };
				if (state.status === 'awaiting-approval' && step.phase !== 'approval') step = { ...step, phase: 'approval' };
				if (state.status === 'running' && messages.some((message) => message.role === 'tool')) {
					step = { ...step, phase: 'tool-result' };
				}
				if (messages.length) entries.push({ type: 'messages', taskId, messages, step: step === previous ? undefined : step });
				else if (step !== previous) entries.push({ type: 'step', taskId, step });
				await append(entries);
				savedMessages = Math.max(savedMessages, state.messages.length);
				return;
			}
		}
		if (step !== previous) entries.push({ type: 'step', taskId, step });
		await append(entries);
	}

	const observed: RunObserver = {
		askUser: observer.askUser,
		onWork: observer.onWork,
		onAutoReviewDenied: observer.onAutoReviewDenied,
		retryConnection: observer.retryConnection,
		onEvent(event) {
			if (event.type === 'tool-end') {
				const info = openTools.get(event.call.id);
				if (info) {
					openTools.delete(event.call.id);
					writeBoundary({ kind: 'step-end', turn: info.turn, at: Date.now(), step: info.no, phase: 'tool',
						call: { id: event.call.id, name: info.name },
						outcome: event.skipped ? 'skipped' : event.result.isError ? 'error' : 'ok' });
				}
			}
			if (event.type === 'model-retry') {
				if (canCheckpointThinking) {
					const blocks = draft?.id === event.messageId ? Array.from(draft.blocks.values(), (block) =>
						block.type === 'text' ? { ...block } : savedThinking(block)) : undefined;
					const retry = { beforeMessage: savedMessages, event, blocks };
					checkpoints = checkpoints.then(() => append([{ type: 'retry', taskId, retry }])).catch(() => {});
				}
				draft = undefined;
			}
			if (event.type === 'text-delta' || event.type === 'thinking-delta' || event.type === 'thinking-end') {
				const { messageId, contentIndex } = event;
				if (draft?.id !== messageId) draft = { id: messageId, blocks: new Map() };
				const key = `${event.type === 'text-delta' ? 'text' : 'thinking'}:${contentIndex}`;
				const block = draft.blocks.get(key);
				if (event.type === 'text-delta' && event.text) {
					if (block?.type === 'text') block.text += event.text;
					else draft.blocks.set(key, { type: 'text', text: event.text, contentIndex });
				} else if (event.type === 'thinking-delta' && event.text) {
					if (block?.type === 'thinking') block.thinking += event.text;
					else draft.blocks.set(key, { type: 'thinking', thinking: event.text, contentIndex, started: performance.now() });
				} else if (event.type === 'thinking-end' && block?.type === 'thinking') {
					block.durationMs = event.durationMs;
					const thinkingBlocks = visibleThinking(draft.blocks.values(), true);
					if (canCheckpointThinking && thinkingBlocks.length) {
						const message: Message = { role: 'assistant', id: messageId, content: '', incomplete: true, thinkingBlocks };
						// 按顺序保存，写入失败由下一次正式保存统一报告。
						checkpoints = checkpoints.then(() => append([{ type: 'messages', taskId, messages: [message] }])).catch(() => {});
					}
				}
			}
			if (event.type === 'state') {
				updateTaskState(task, event.state);
				observer.onEvent?.({ ...event, state: withDetails(event.state, currentUsage()) });
				return;
			}
			observer.onEvent?.(event);
		},
	};
	if (observer.approve) {
		const choose = observer.approve;
		observed.approve = async (preview, signal) => {
			const decision = await choose(preview, signal);
			if (signal.aborted) return false;
			if (!approvalAllowed(decision)) return decision;
			step = { ...step, phase: 'tool' };
			await append([{ type: 'step', taskId, step }]);
			return signal.aborted ? false : decision;
		};
	}

	return {
		runId, record, observed, withDetails, previewUsage,
		recordParallelStart(this: void, call: import('../../types').ToolCall) {
			beginBoundary({ type: 'tool-start', call });
			checkpoints = checkpoints.then(() => append([])).catch(() => {});
		},
		previewModelUsage(this: void, receipt: ModelUsageReceipt) {
			previewUsage(mainUsage, { kind: 'main-attempt', ...receipt });
		},
		async recordUsage(this: void, usage: AuxiliaryUsage, key = mainUsage) {
			const write = checkpoints.then(async () => {
				await append([{ type: 'auxiliary-usage', taskId, usage }]);
				auxiliaryUsage = [...auxiliaryUsage, usage];
				activeUsage.delete(key);
				publishUsage();
			});
			checkpoints = write.catch(() => {});
			await write;
		},
		async start(model: Extract<ConversationEntry, { type: 'start' }>['model']) {
			const lifecycle: ConversationEntry = { type: 'audit', taskId, audit: {
				kind: 'run', id: runId, phase: 'start', at: Date.now(),
				resumed: Boolean(restored), ...(restored && { resumeFrom: restored.state.messages.length }),
			} };
			if (restored) return append([...interruptedAudit(taskId, restored, Date.now()), lifecycle]);
			await append([
				{ type: 'start', task, model },
				lifecycle,
				{ type: 'messages', taskId, messages: [taskMessage(task.request)] },
			]);
			savedMessages = 1;
		},
		async end(status: TerminalRunStatus, reason?: string) {
			await append([{ type: 'audit', taskId, audit: { kind: 'run', id: runId, phase: 'end', at: Date.now(), status, reason } }]);
		},
		async finish(state: RunState): Promise<RunState> {
			const finishedAt = Date.now();
			await checkpoints;
			const previous = latestIncompleteReply(state.messages);
			const text = Array.from(draft?.blocks.values() ?? []).filter((block) => block.type === 'text');
			const partial = text.map((block) => block.text).join('');
			const remaining = previous ? newContinuationText(previous, partial) : partial;
			const thinkingBlocks = visibleThinking(draft?.blocks.values() ?? []);
			const entries: ConversationEntry[] = [];
			const status = finalStatus(state);
			// 中断时未闭合的步骤与轮次也要补记收尾，不能留成悬空边界。
			const outcome: RunBoundary['outcome'] = state.status === 'interrupted' ? 'interrupted'
				: state.status === 'failed' || state.status === 'cancelled' ? 'error' : 'ok';
			for (const [id, info] of openTools) {
				entries.push({ type: 'boundary', taskId, boundary: { kind: 'step-end', runId, turn: info.turn, at: finishedAt,
					step: info.no, phase: 'tool', call: { id, name: info.name }, outcome } });
			}
			openTools.clear();
			if (openModel) {
				entries.push({ type: 'boundary', taskId, boundary: { kind: 'step-end', runId, turn: openModel.turn, at: finishedAt,
					step: openModel.no, phase: 'model', outcome } });
				openModel = undefined;
			}
			if (openTurn !== undefined) {
				entries.push({ type: 'boundary', taskId, boundary: { kind: 'turn-end', runId, turn: openTurn, at: finishedAt } });
				openTurn = undefined;
			}
			// 模型已返回但任务在保存回复前停止时，仍保留这次请求的用量。
			const pendingUsage = activeUsage.get(mainUsage);
			if (pendingUsage) entries.push({ type: 'auxiliary-usage', taskId, usage: pendingUsage });
			const message: Message | undefined = draft && (remaining || thinkingBlocks.length) ? {
				role: 'assistant', id: draft.id, content: remaining, incomplete: true,
				...(text[0]?.contentIndex ? { textIndex: text[0].contentIndex } : {}),
				...(thinkingBlocks.length ? { thinkingBlocks } : {}),
			} : undefined;
			if (message) entries.push({ type: 'messages', taskId, messages: [message] });
			entries.push({ type: 'audit', taskId, audit: { kind: 'run', id: runId, phase: 'end', at: finishedAt, status, reason: state.error } });
			if (state.status !== 'interrupted') entries.push({
				type: 'finish', taskId, status, turn: state.turn, error: state.error, resumed: state.resumed, finishedAt,
				...(state.deliveryUnconfirmed ? { deliveryUnconfirmed: true as const } : {}),
			});
			await append(entries);
			if (pendingUsage) {
				auxiliaryUsage = [...auxiliaryUsage, pendingUsage];
				activeUsage.delete(mainUsage);
			}
			return { ...state, createdAt: state.createdAt ?? task.createdAt, finishedAt,
				messages: message ? [...state.messages, message] : state.messages };
		},
	};
}

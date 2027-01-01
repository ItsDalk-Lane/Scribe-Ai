import type { Message, ModelCoordinator, ModelResponse, RunContext, RunState, SubagentNote, ToolCall } from '../types';
import { calculationReply } from './calculationReply';
import { checkCitedAmounts } from './citedAmounts';
import { isSteeringMessage } from './continuationText';
import { deliveryGap } from './deliveryCheck';
import { tableOnlyReply, wantsOnlyTable } from './explicitReply';

type TurnModelResponse = Awaited<ReturnType<ModelCoordinator['nextTurn']>>;

/** 请求前决定是否暂缓表格流式正文；进度提醒与正常收尾交付检查均取其反值。 */
export function planTurnReply(
	ctx: RunContext,
	messages: readonly Message[],
	inbox?: readonly SubagentNote[],
	steering?: readonly Message[],
): { deferTextStream: boolean } {
	const { request } = ctx.task;
	const deferTextStream = !ctx.submission && !ctx.subagentId && !ctx.delegatedRun && !request.intent
		&& !request.goalRound && !request.approvedPlanTaskId && !request.target
		&& !ctx.goalCommand && !request.subagentNotice
		&& !inbox?.some(({ from, kind }) => from === 'user' || kind === 'question')
		&& !steering?.length && !messages.some(isSteeringMessage)
		&& wantsOnlyTable(request.instruction);
	return { deferTextStream };
}

/** 收齐模型答复后处理纯表格与精确金额引用行号，并保护工具调用与模型原始签名。 */
export function finalizeTurnReply(
	instruction: string,
	response: ModelResponse,
	messages: readonly Message[],
	options: {
		deferTextStream: boolean;
		segment?: string;
		held: boolean;
		continuing: boolean;
	},
): { content: string; keepRaw: boolean } {
	if (options.held) return { content: '', keepRaw: false };
	const truncated = response.stopReason === 'limit';
	const hasToolCalls = !truncated && response.toolCalls.length > 0;
	const finished = response.stopReason === 'end' && !hasToolCalls;
	const segment = options.segment ?? response.content;
	const canFormat = finished && !options.continuing;
	const formatted = options.deferTextStream && canFormat ? tableOnlyReply(segment, messages) : segment;
	const content = canFormat ? checkCitedAmounts(instruction, formatted, messages) : formatted;
	// 工具请求保留原始签名，修正后的纯文字用已拼接的正文回放。
	const keepRaw = !truncated && (content === response.content || hasToolCalls);
	return { content, keepRaw };
}

/** 首轮单次计算工具执行完后判定能否直接交付，必须经 deliveryGap 核对。 */
export function directToolReply(
	ctx: RunContext,
	state: RunState,
	response: TurnModelResponse,
	options: {
		calls: readonly ToolCall[];
		content: string;
		ordinaryTask: boolean;
		resuming: boolean;
		inbox?: readonly SubagentNote[];
		steering?: readonly Message[];
	},
): string | undefined {
	const { calls, content, ordinaryTask, resuming, inbox, steering } = options;
	if (!response.calculationDelivery || !ordinaryTask || resuming || state.turn !== 1 || content.trim()
		|| calls.length !== 1 || state.pendingCalls.length || inbox?.length || steering?.length
		|| ctx.collaboration?.pending().blocking || ctx.subagents?.hasChildren?.()) {
		return undefined;
	}
	const receipt = state.messages.at(-1);
	if (!receipt) return undefined;
	const { instruction } = ctx.task.request;
	const answer = calculationReply(instruction, calls[0]!, receipt);
	if (!answer || deliveryGap(instruction, answer, state.messages, ctx.cwd, undefined, false)) return undefined;
	return answer;
}

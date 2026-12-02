import type { ModelResponse, RunContext } from '../types';

type Progress = ReturnType<NonNullable<RunContext['collaboration']>['pending']>;

/** 有待处理的分工时扣住正文。能登记回传的主聊天只等后台分工，答复照常显示。 */
export function heldReply(progress: Progress | undefined, canHandoff: boolean) {
	return progress?.blocking === true && (progress.actionable || !canHandoff);
}

/** A model response ends one inference. The task can still have input or collaboration to handle. */
export function nextTurnAction(response: ModelResponse, content: string, boundary: {
	newInput: boolean;
	collaboration?: Progress;
	canHandoff: boolean;
	checkEmptyReply: boolean;
}) {
	if (response.stopReason === 'limit') {
		return !response.structuredOutput && content.trim() ? 'continue-text' : 'stop-at-limit';
	}
	if (response.toolCalls.length) return 'run-tools';
	if (response.stopReason === 'tool-calls') return 'incomplete-calls';
	if (boundary.newInput) return 'handle-input';
	if (boundary.collaboration?.blocking) {
		if (boundary.collaboration.actionable) return 'handle-collaboration';
		return boundary.canHandoff ? 'finish' : 'wait-for-collaboration';
	}
	return boundary.checkEmptyReply ? 'check-empty-reply' : 'finish';
}

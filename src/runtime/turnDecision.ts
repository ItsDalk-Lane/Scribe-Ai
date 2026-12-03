import type { ModelResponse, RunContext } from '../types';

type Progress = ReturnType<NonNullable<RunContext['collaboration']>['pending']>;

export function heldReply(progress: Progress | undefined) {
	return progress?.blocking === true;
}

/** A model response ends one inference. The task can still have input or collaboration to handle. */
export function nextTurnAction(response: ModelResponse, content: string, boundary: {
	newInput: boolean;
	collaboration?: Progress;
	checkEmptyReply: boolean;
}) {
	if (response.stopReason === 'limit') {
		return !response.structuredOutput && content.trim() ? 'continue-text' : 'stop-at-limit';
	}
	if (response.toolCalls.length) return 'run-tools';
	if (response.stopReason === 'tool-calls') return 'incomplete-calls';
	if (boundary.newInput) return 'handle-input';
	if (boundary.collaboration?.blocking) return 'handle-collaboration';
	return boundary.checkEmptyReply ? 'check-empty-reply' : 'finish';
}

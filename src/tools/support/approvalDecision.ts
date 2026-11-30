import { TOOL_NOT_APPROVED } from '../../types';
import type { ApprovalResult } from '../../types';

export function approvalAllowed(result: ApprovalResult): boolean {
	return typeof result === 'boolean' ? result : result.allow;
}

export function approvalInstruction(result: ApprovalResult): string | undefined {
	if (typeof result === 'boolean') return undefined;
	const instruction = result.instruction?.trim();
	return instruction || undefined;
}

/** 拒绝时保留标准前缀，并把用户写给模型的说明接在工具结果里。 */
export function deniedToolContent(result: ApprovalResult, stopped: boolean): string {
	if (stopped) return '任务已停止。';
	const instruction = approvalInstruction(result);
	return instruction ? `${TOOL_NOT_APPROVED}\n用户的下一步说明：${instruction}` : TOOL_NOT_APPROVED;
}

export function isToolNotApproved(content: string): boolean {
	return content === TOOL_NOT_APPROVED || content.startsWith(`${TOOL_NOT_APPROVED}\n`);
}

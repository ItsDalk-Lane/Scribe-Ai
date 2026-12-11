import { TOOL_NOT_APPROVED } from '../../types';
import type { ApprovalRecord, ApprovalResult, ToolApproval, ToolEffect } from '../../types';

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

/** 把一次审批结果翻成结构化决定：谁决定的、依据什么、拒绝了什么。 */
export function approvalOutcome(result: ApprovalResult, auto: boolean, aborted: boolean, approval: ToolApproval): Pick<ApprovalRecord, 'outcome' | 'decidedBy' | 'instruction' | 'switchMode' | 'rule'> {
	const decidedBy = auto ? 'auto-review' as const : 'user' as const;
	if (aborted) return { outcome: 'aborted', decidedBy };
	if (!approvalAllowed(result)) return { outcome: 'deny', decidedBy, ...(approvalInstruction(result) && { instruction: approvalInstruction(result) }) };
	if (auto) return { outcome: 'auto-approved', decidedBy };
	if (typeof result === 'boolean') return { outcome: 'allow-once', decidedBy };
	const rule = approval.kind === 'shell' || approval.kind === 'vault-shell'
		? { rule: { cwd: approval.target, command: approval.after ?? '' } } : {};
	if (result.remember) return { outcome: 'always-allow', decidedBy, ...rule };
	if (result.switchMode) return { outcome: 'allow-switch-mode', decidedBy, switchMode: result.switchMode };
	return { outcome: 'allow-once', decidedBy };
}

/** 审批类别对应的副作用范围。命令工具会按实际沙箱状态覆盖成更精确的值。 */
const kindEffects: Record<NonNullable<ToolApproval['kind']>, ToolEffect[]> = {
	shell: ['subprocess', 'outside-vault', 'network'],
	'vault-shell': ['subprocess'],
	access: ['outside-vault'],
	mcp: ['subprocess', 'network'],
	'web-search': ['network'],
	'web-fetch': ['network'],
	'web-image': ['network'],
	browser: ['network'],
	media: ['network'],
};

export function approvalEffects(approval: ToolApproval): ToolEffect[] | undefined {
	return approval.effects ?? (approval.kind ? kindEffects[approval.kind] : undefined);
}

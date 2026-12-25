import { TOOL_NOT_APPROVED } from '../../types';
import { commandRule } from './commandApproval';
import type { ApprovalRecord, ApprovalResult, RegisteredTool, ToolApproval, ToolEffect } from '../../types';
import { snapshotToolInput } from './toolSnapshot';

/** 仅命令模块可申请持久授权。保留批注回调，复制可变的命令范围和影响列表。 */
export function approvalPreview(target: RegisteredTool, source: ToolApproval): ToolApproval {
	const preview = { ...source };
	if (target.category !== 'shell' || preview.commandScope?.shell !== target.tool.name) delete preview.commandScope;
	if (preview.commandScope) preview.commandScope = snapshotToolInput(preview.commandScope);
	if (preview.effects) preview.effects = snapshotToolInput(preview.effects);
	return Object.freeze(preview);
}

export function approvalAllowed(result: ApprovalResult): boolean {
	return typeof result === 'boolean' ? result : result.allow;
}

export function approvalInstruction(result: ApprovalResult): string | undefined {
	if (typeof result === 'boolean') return undefined;
	const instruction = result.instruction?.trim();
	return instruction || undefined;
}

const LEGACY_TOOL_NOT_APPROVED = '用户未批准本次操作。';

/** 拒绝时保留标准前缀，并把用户写给模型的说明接在工具结果里。 */
export function deniedToolContent(result: ApprovalResult, stopped: boolean): string {
	if (stopped) return 'Task stopped.';
	const instruction = approvalInstruction(result);
	return instruction ? `${TOOL_NOT_APPROVED}\nUser's follow-up instruction: ${instruction}` : TOOL_NOT_APPROVED;
}

export function isToolNotApproved(content: string): boolean {
	return content === TOOL_NOT_APPROVED || content.startsWith(`${TOOL_NOT_APPROVED}\n`)
		|| content === LEGACY_TOOL_NOT_APPROVED || content.startsWith(`${LEGACY_TOOL_NOT_APPROVED}\n`);
}

/** 把一次审批结果翻成结构化决定：谁决定的、依据什么、拒绝了什么。 */
export function approvalOutcome(result: ApprovalResult, auto: boolean, aborted: boolean, approval: ToolApproval): Pick<ApprovalRecord, 'outcome' | 'decidedBy' | 'instruction' | 'switchMode' | 'rule'> {
	const decidedBy = auto ? 'auto-review' as const : 'user' as const;
	if (aborted) return { outcome: 'aborted', decidedBy };
	if (!approvalAllowed(result)) return { outcome: 'deny', decidedBy, ...(approvalInstruction(result) && { instruction: approvalInstruction(result) }) };
	if (auto) return { outcome: 'auto-approved', decidedBy };
	if (typeof result === 'boolean') return { outcome: 'allow-once', decidedBy };
	if (result.remember) {
		const rule = commandRule(approval);
		return { outcome: 'always-allow', decidedBy, ...(rule && { rule }) };
	}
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
	'memory-deep': ['network'],
};

export function approvalEffects(approval: ToolApproval): ToolEffect[] | undefined {
	return approval.effects ?? (approval.kind ? kindEffects[approval.kind] : undefined);
}

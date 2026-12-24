import { obsidianSearchToolName } from './workspaceTools';
import { workspaceToolDescription } from '../orchestration/context/workspacePrompt';
import { reportGoalToolName } from '../interaction/chatGoal';
import { chatTaskToolNames } from './chatTaskTools';
import { conversationToolNames } from './conversationTools';
import { planToolNames } from './planTools';
import { skillToolNames } from './skillTools';
import { subagentToolVisible } from './subagentTools';
import type { RunContext, ToolContext, ToolDefinition } from '../types';

/** 发送与执行共用的场景字段，避免两处各自判断出现分歧。 */
export type ToolScene = Pick<ToolContext, 'task' | 'permissions' | 'skillRun' | 'chatTasks' | 'plan'
	| 'goalReport' | 'recall' | 'knowledge' | 'memory' | 'memoryAuthorized' | 'historySearch' | 'conversationTools' | 'subagents' | 'subagentId' | 'sideChat' | 'automationDraft'>
	& { canDescribeTool?: RunContext['canDescribeTool'] };

/** 本场景可用的工具。执行按需调用时重新算一遍，权限中途变化立即生效。 */
export function sceneTools(all: readonly ToolDefinition[], ctx: ToolScene, purpose: 'describe' | 'execute' = 'describe'): ToolDefinition[] {
	return all.filter((tool) => {
		const { name } = tool;
		if (name === obsidianSearchToolName && ctx.task?.request.workspace?.mode === 'directory') return false;
		if (skillToolNames.has(name) && !ctx.skillRun?.canUse(name)) return false;
		if (name === 'OpenSkillApp' && !ctx.skillRun?.canUse(name)) return false;
		if (chatTaskToolNames.has(name) && !ctx.chatTasks) return false;
		if (planToolNames.has(name) && !ctx.plan) return false;
		if (name === reportGoalToolName && !ctx.goalReport) return false;
		if (name === 'SearchLocal' && !ctx.recall?.enabled()) return false;
		if (name === 'SearchMemory' && (!ctx.memory?.enabled() || ctx.memoryAuthorized === false || ctx.sideChat || ctx.subagentId || ctx.task.request.intent === 'review' || ctx.task.request.automation)) return false;
		if (name === 'WriteMemory' && (!ctx.memory?.enabled() || ctx.memoryAuthorized === false || ctx.sideChat || ctx.subagentId
			|| ctx.task.request.intent || ctx.task.request.goalRound || ctx.task.request.automation)) return false;
		if (conversationToolNames.has(name) && !ctx.conversationTools?.allows(name)) return false;
		// 进入计划后按当前许可判定，不再展示这一轮根本执行不了的操作。
		if (name === 'EnterPlanMode' && !ctx.plan?.canEnter()) return false;
		if (name === 'SubmitPlan' && ctx.task.request.intent !== 'plan') return false;
		if (ctx.canDescribeTool && !ctx.canDescribeTool(tool)) return false;
		if ((!ctx.canDescribeTool || purpose === 'execute') && !ctx.permissions.canCallTool(tool)) return false;
		if (!subagentToolVisible(name, ctx.subagents)) return false;
		return tool.isVisible?.(ctx) ?? true;
	}).map(tool => ctx.task?.request.workspace?.mode === 'directory' ? workspaceToolDescription(tool) : tool);
}

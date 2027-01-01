import type { Message, PermissionPolicy, RunContext, TaskRequest, ToolCall, ToolResult } from '../types';
import { knowledgeLookupToolName } from './knowledge/chatRun';

export type SessionEntryContext = Pick<
	RunContext,
	'task' | 'signal' | 'subagentId' | 'submission' | 'delegatedRun'
	| 'inbox' | 'collaboration' | 'goalCommand' | 'knowledgeCommand' | 'knowledge' | 'testCleanup'
>;

export type LocalPermissionOverride = (base: PermissionPolicy) => PermissionPolicy;

export interface SessionEntryHost {
	readonly resuming: boolean;
	readonly messages: readonly Message[];
	runLocalCall(call: ToolCall, permissions?: LocalPermissionOverride): Promise<ToolResult | undefined>;
	finishLocal(content: string): Promise<void>;
	advanceTurn(): Promise<void>;
	/** 判断是否存在待处理的插话或新输入；仅在简短确认分流前按需调用。 */
	hasNewMessage(): Promise<boolean> | boolean;
}

type SessionEntryOutcome = 'done' | 'continue' | 'reply-only';

/** 首行是留存并简短确认的指令，后续行是要留在聊天里的记录正文。 */
export function chatAcknowledgement(request: TaskRequest): string | undefined {
	if (request.refs.length || request.selection || request.target || request.intent || request.goalRound
		|| request.approvedPlanTaskId || request.conversationSource || request.subagentNotice
		|| request.skillMentions?.length || request.workspace?.mode === 'directory') return;
	const heading = request.instruction.trim().split(/\r?\n/u, 1)[0]!;
	const match = /[，,。；;]\s*(?:请)?(?:只|仅)(?:回复|回答)\s*[“「『"'](已记|已记录|已收到|已收|收到)[”」』"']\s*[。！!：:]?$/u.exec(heading);
	if (!match) return;
	const instruction = heading.slice(0, match.index).replace(/^(?:请\s*)?/u, '')
		.replace(/[，,、]\s*(?:后续|之后|以后|稍后)(?:再|一起)?(?:整理|核对|处理)$/u, '');
	const retain = /^(?:先)?(?:留存|保留|记下|记录|保存)(?:以下|下面|这段|这些|这份|本次|本轮)?(?:独立)?(?:工作|会议)?(?:记录|内容|信息|材料)$/u;
	const target = /^(?:(?:只|仅)?在)?(?:本次|当前|本)?(?:聊天|对话)(?:里|中|内)?\s*|(?:放在|在|到)(?:本次|当前|本)?(?:聊天|对话)(?:里|中|内)?$/gu;
	const action = instruction.replace(target, '').replace(/^把/u, '').trim();
	return retain.test(action) ? match[1] : undefined;
}

/** 仅用于显式 /knowledge 本地预检索的一次性权限特例，不修改基础策略，也不授予模型此权限。 */
export function localKnowledgePermissions(base: PermissionPolicy): PermissionPolicy {
	return {
		...base,
		get executionMode() { return base.executionMode; },
		canCallTool: (tool) => tool.name === knowledgeLookupToolName || base.canCallTool(tool),
	};
}

function deletedCount(result: ToolResult | undefined, total: number): number {
	if (result && !result.isError) return total;
	if (!result?.content.startsWith('{')) return 0;
	try {
		const parsed = JSON.parse(result.content) as { deletedIds?: unknown };
		return Array.isArray(parsed.deletedIds) ? parsed.deletedIds.length : 0;
	} catch {
		return 0;
	}
}

/** 显式知识库查询后继续由模型回答。符合条件的确认、原样命令和清理直接在本地收尾。 */
export async function runSessionEntry(ctx: SessionEntryContext, host: SessionEntryHost): Promise<SessionEntryOutcome> {
	const knowledgeCall = ctx.knowledgeCommand;
	const knowledgeDone = knowledgeCall !== undefined && host.messages.some((message) =>
		message.toolCallId === knowledgeCall.id || message.toolCalls?.some((item) => item.id === knowledgeCall.id));
	if (knowledgeCall && !knowledgeDone) {
		await host.runLocalCall(knowledgeCall, ctx.knowledge !== undefined ? localKnowledgePermissions : undefined);
		ctx.signal.throwIfAborted();
	}
	// 续做时不重放本地操作。原样命令有了回执后只允许生成答复。
	if (host.resuming) return ctx.goalCommand ? 'reply-only' : 'continue';
	const acknowledgement = !ctx.subagentId && !ctx.submission && !ctx.delegatedRun
		&& !ctx.goalCommand && !ctx.knowledgeCommand && !ctx.testCleanup && chatAcknowledgement(ctx.task.request);
	if (acknowledgement && !ctx.inbox?.().length && !ctx.collaboration?.pending().blocking && !await host.hasNewMessage()) {
		ctx.signal.throwIfAborted();
		await host.finishLocal(acknowledgement);
		return 'done';
	}
	if (ctx.goalCommand) {
		const result = await host.runLocalCall(ctx.goalCommand);
		ctx.signal.throwIfAborted();
		const exitCode = result?.execution?.exitCode;
		await host.finishLocal(typeof exitCode === 'number' && Number.isFinite(exitCode)
			? `前台命令已结束，退出码为 ${exitCode}。`
			: '没有取得前台命令的退出码。实际结果见工具回执。');
		return 'done';
	}
	if (ctx.testCleanup) {
		const { targets, unmarked } = await ctx.testCleanup();
		ctx.signal.throwIfAborted();
		let deleted = 0;
		if (targets.length) {
			await host.advanceTurn();
			const result = await host.runLocalCall({
				id: `test-cleanup:${ctx.task.id}`,
				name: 'DeleteConversation',
				input: { conversation_ids: targets.map(({ id }) => id) },
			});
			deleted = deletedCount(result, targets.length);
		}
		ctx.signal.throwIfAborted();
		await host.finishLocal(`找到 ${targets.length} 个明确标记的测试对话，已删除 ${deleted} 个。`
			+ (deleted < targets.length ? ' 遇到拒绝或执行失败，已停止，剩余候选未处理。具体结果见操作记录。' : '')
			+ (unmarked ? ` 另有 ${unmarked} 个未标记对话。若其中有测试对话，可以先在标题加「[测试]」再清理。` : ''));
		return 'done';
	}
	return 'continue';
}

import { directoryWriteGuard } from '../orchestration/context/promptContext';
import { realpath } from 'node:fs/promises';
import { canUseToolWhileAnswering, taskMessage } from '../orchestration/context/contextBuilder';
import { isCachedImagePath } from '../orchestration/storage/paths';
import { toolAbsolutePath } from '../tools/support/pathUtils';
import { webSearchToolName } from '../tools/external/webTools';
import { directToolDenial } from '../tools/toolScope';
import type { Message, NoteRef, RunContext, RunState, SubagentNote, ToolCall } from '../types';

async function canSteerWithRefs(ctx: RunContext, refs: NoteRef[]): Promise<boolean> {
	const { cwd, permissions } = ctx;
	const readable = await Promise.all(refs.map(async ({ path, lines, pastedImage }) => {
		try {
			if (pastedImage && !lines) return isCachedImagePath(path, ctx.task.request.conversationId);
			const absolute = toolAbsolutePath(cwd, path);
			if (!permissions.canRead(absolute)) return false;
			const canonical = await realpath(absolute);
			const allowed = permissions.readLines?.(canonical);
			return permissions.canRead(canonical) && (!allowed || Boolean(lines && lines[0] >= allowed[0] && lines[1] <= allowed[1]));
		} catch {
			return false;
		}
	}));
	return readable.every(Boolean);
}

export async function readSteering(ctx: RunContext) {
	const messages: (Message & { id: string })[] = [];
	for (const { id, request } of ctx.takeSteering?.() ?? []) {
		if (!request.refs.length || await canSteerWithRefs(ctx, request.refs)) messages.push({ ...taskMessage(request), ...(request.reading && { reading: request.reading }), id: `steer:${id}`, steerAt: Date.now() });
		else ctx.rejectSteering?.([id]);
	}
	ctx.signal.throwIfAborted();
	return messages;
}

export function hasNewInboxMessage(ctx: RunContext, previouslyRead: readonly SubagentNote[] | undefined, userOnly = false) {
	return ctx.inbox?.().some((note) => (note.from === 'user' || (!userOnly && ctx.collaboration))
		&& !previouslyRead?.some(({ id }) => id === note.id)) === true;
}

export async function waitForTurnInput<T>(ctx: RunContext, wait: (signal: AbortSignal) => Promise<T>): Promise<T | undefined> {
	const { signal } = ctx;
	for (;;) {
		const changed = ctx.nextSteeringSignal?.();
		if ((await readSteering(ctx)).length) return;
		try {
			return await wait(changed ? AbortSignal.any([signal, changed]) : signal);
		} catch (error) {
			signal.throwIfAborted();
			if (!changed?.aborted) throw error;
		}
	}
}

/** Check at admission time so that an instruction received during A can stop B from starting. */
export function batchAdmission(ctx: RunContext, state: RunState, {
	inbox, answering, resumeCheck,
}: {
	inbox?: readonly SubagentNote[];
	answering: boolean;
	resumeCheck?: (call: ToolCall) => Promise<string | undefined>;
}) {
	// 普通对话先看一次搜索的结果再决定是否补查。跳过的调用没有发出请求。
	const firstSearch = ctx.task.request.conversationKind === 'dialog' && state.pendingCalls.length > 1
		&& (!ctx.toolScope || ctx.toolScope.direct.has(webSearchToolName))
		&& !state.messages.some(message => message.role === 'tool' && message.toolName === webSearchToolName && !message.skipped)
		? state.pendingCalls.find(call => call.name === webSearchToolName) : undefined;
	let preempted = false;
	const userHasSteered = async () => {
		if (!preempted) preempted = hasNewInboxMessage(ctx, inbox, true) || (await readSteering(ctx)).length > 0;
		return preempted;
	};
	return {
		userHasSteered,
		skip: async (call: ToolCall) => {
			if (await userHasSteered()) return 'The user sent a new steering message; this tool call was not executed. Decide the next step based on the new instruction.';
			if ((answering || ctx.collaboration?.pending().questions) && (!answering || !canUseToolWhileAnswering(call))) {
				return 'Prioritizing the subagent’s pending question in this turn. Previously completed operations are preserved; continue in a subsequent turn.';
			}
			const denied = directToolDenial(call, ctx.toolScope, ctx.task.request.workspace?.mode);
			if (denied) return denied;
			if (firstSearch && call.id !== firstSearch.id) {
				return 'Dialog mode executes only one web_search in the first batch. Review its result first and answer directly if evidence is sufficient.';
			}
			return await resumeCheck?.(call) ?? await directoryWriteGuard(ctx, call);
		},
	};
}

import { planRevision, submittedPlan } from '../../interaction/chatPlan';
import { createRunContext } from '../runContext';
import { conversationPlanFilename, SCRIBE_DATA_DIRECTORY } from '../storage/paths';
import type { ConversationStore, PermissionPolicy, RunContext, SavedRun } from '../../types';

export function connectPlanRun(ctx: RunContext, store: Pick<ConversationStore, 'append' | 'readPlanDraft' | 'savePlanDraft'>, configDir: string,
	toolsEnabled: () => boolean, canSwitch: () => boolean, onSwitch: () => void, previous?: SavedRun, temporary = false): void {
	const { task, signal } = ctx;
	const { conversationId } = task.request;
	const path = `${SCRIBE_DATA_DIRECTORY}/conversations/${conversationPlanFilename(conversationId, task.id)}`;
	const baseline = ctx.permissions;
	let restricted: PermissionPolicy | undefined;
	const policy = () => restricted ?? baseline;
	ctx.permissions = {
		get executionMode() { return policy().executionMode; },
		canRead: (path) => policy().canRead(path),
		readLines: (path) => policy().readLines?.(path),
		canWrite: (path) => policy().canWrite(path),
		canRequestPath: (path, operation) => policy().canRequestPath?.(path, operation) === true,
		canCallTool: (tool) => policy().canCallTool(tool),
		canSendOutbound: () => policy().canSendOutbound(),
		isPreApproved: approval => policy().isPreApproved?.(approval) === true,
	};
	const canEnter = () => !task.request.intent && !task.request.approvedPlanTaskId && !task.request.goalRound && !task.request.target && canSwitch();
	const requirePlanning = () => {
		signal.throwIfAborted();
		if (task.request.intent !== 'plan') throw new Error('Current task is not in Plan mode.');
	};
	ctx.plan = {
		path: temporary ? '' : path,
		canEnter,
		async enter() {
			signal.throwIfAborted();
			if (!canEnter()) throw new Error('Current task cannot enter Plan mode.');
			const readonlyTask = { ...task, request: { ...task.request, intent: 'plan' as const } };
			const planning = await createRunContext(readonlyTask, ctx, configDir, toolsEnabled);
			signal.throwIfAborted();
			if (!canEnter()) throw new Error('Work is currently in progress; cannot switch to Plan mode.');
			await store.append(conversationId, [{ type: 'plan-enter', taskId: task.id }]);
			restricted = planning.permissions;
			task.request.intent = 'plan';
			onSwitch();
			return `Entered read-only Plan mode. Use SubmitPlan to save and submit the complete plan in one step for user confirmation.${temporary ? '' : ' Plan draft path: ' + path}`;
		},
		async read() {
			requirePlanning();
			const current = await store.readPlanDraft(conversationId, task.id);
			if (current) return current.markdown;
			if (previous && task.request.revisesPlanTaskId === previous.state.taskId) {
				const draft = previous.planDraft ?? await store.readPlanDraft(conversationId, previous.state.taskId);
				return draft?.markdown ?? submittedPlan(previous)?.markdown;
			}
			return undefined;
		},
		async submit(markdown) {
			requirePlanning();
			// 版本核对针对已存草案，避免覆盖用户或另一轮刚改过的内容。
			const prior = await store.readPlanDraft(conversationId, task.id);
			await store.savePlanDraft(conversationId, task.id, { markdown, submitted: true },
				prior ? planRevision(prior.markdown) : undefined);
			return 'Plan submitted; awaiting user confirmation.';
		},
	};
}

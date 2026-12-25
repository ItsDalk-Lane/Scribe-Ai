import type { QueuedModelDestination, ScribeSettings, TaskRequest, Workspace } from '../../types';
import { isRoundMemoryDisabled, normalizeRecipientBinding } from './grants';
import { resolveMemoryRuntime, type MemoryV2RuntimeMode } from './runtime';
import { targetVersionOf } from './scope';
import type { MemoryV2Service } from './service';
import type {
	MemoryV2Context, MemoryV2EntryKind, MemoryV2GrantEvaluation, MemoryV2Purpose, MemoryV2RecipientInput, MemoryV2TaskGrant,
} from './types';

export function memoryV2RuntimeMode(settings: Pick<ScribeSettings, 'memoryV2'>): MemoryV2RuntimeMode {
	return resolveMemoryRuntime(settings);
}

/** 按任务请求判断入口类型；混合入口取最严格限制，不能只看普通对话或计划标志。 */
export function entryForRequest(request: Partial<TaskRequest> & Record<string, unknown>): MemoryV2EntryKind {
	if (request.intent === 'review') return 'review';
	if (request.automation) return 'automation';
	if (request.goalRound) return 'goal';
	if (request.selection) return 'selection';
	if (request.subagentCallerTaskId) return 'subagent';
	const target = request.target as { kind?: string } | undefined;
	if (target?.kind === 'agent') return 'subagent';
	if (request.conversationSource) {
		return (request.conversationSource as { sideChat?: unknown }).sideChat === true ? 'side' : 'notice';
	}
	if (request.subagentNotice) return 'notice';
	if (request.intent === 'plan') return 'plan';
	if (request.conversationKind === 'dialog') return 'dialog';
	return 'agent';
}

function grantRequestFields(request: TaskRequest): MemoryV2CaptureGrantInputRequest {
	return {
		conversationId: request.conversationId,
		instruction: request.instruction,
		...(request.memoryV2Disabled === true ? { memoryV2Disabled: true as const } : {}),
		refs: request.refs,
		...(request.conversationKind ? { conversationKind: request.conversationKind } : {}),
		...(request.intent ? { intent: request.intent } : {}),
		...(request.approvedPlanTaskId ? { approvedPlanTaskId: request.approvedPlanTaskId } : {}),
		...(request.approvedPlanMode ? { approvedPlanMode: request.approvedPlanMode } : {}),
		...(request.approvedPlanRevision ? { approvedPlanRevision: request.approvedPlanRevision } : {}),
		...(request.revisesPlanTaskId ? { revisesPlanTaskId: request.revisesPlanTaskId } : {}),
		...(request.target ? { target: request.target } : {}),
		...(request.goalRound ? { goalRound: request.goalRound } : {}),
		...(request.automation ? { automation: request.automation } : {}),
		...(request.selection ? { selection: request.selection } : {}),
		...(request.reviewMaterial ? { reviewMaterial: request.reviewMaterial } : {}),
		...(request.subagentCallerTaskId ? { subagentCallerTaskId: request.subagentCallerTaskId } : {}),
		...(request.conversationSource ? { conversationSource: request.conversationSource } : {}),
		...(request.subagentNotice ? { subagentNotice: request.subagentNotice } : {}),
		...(request.knowledgeLookup ? { knowledgeLookup: request.knowledgeLookup } : {}),
		...(request.skillNotePaths ? { skillNotePaths: request.skillNotePaths } : {}),
		...(request.chatQuotes ? { chatQuotes: request.chatQuotes } : {}),
		...(request.imageSourcePath ? { imageSourcePath: request.imageSourcePath } : {}),
		...(request.imageLinkEnd !== undefined ? { imageLinkEnd: request.imageLinkEnd } : {}),
	};
}

type MemoryV2CaptureGrantInputRequest = import('./types').MemoryV2CaptureGrantInput['request'];

export function recipientFromDestination(
	settings: Pick<ScribeSettings, 'providerId' | 'model'>,
	destination?: Pick<QueuedModelDestination, 'providerId' | 'model' | 'baseUrl' | 'api' | 'fingerprint'>,
): MemoryV2RecipientInput | undefined {
	const providerId = destination?.providerId || settings.providerId;
	const model = destination?.model || settings.model;
	if (!providerId || !model) return undefined;
	return {
		providerId, model,
		...(destination?.api ? { api: destination.api, protocol: destination.api } : {}),
		...(destination?.baseUrl ? { baseUrl: destination.baseUrl } : {}),
		...(destination?.fingerprint ? { fingerprint: destination.fingerprint } : {}),
	};
}

export interface CaptureTaskGrantInput {
	ownerContext: string;
	request: TaskRequest;
	entry?: MemoryV2EntryKind;
	capturedBy: 'submit' | 'queue' | 'steer' | 'resume' | 'target-change';
	recipient?: MemoryV2RecipientInput;
	workspace?: Workspace;
	taskId?: string;
	parentGrant?: MemoryV2TaskGrant;
	parentGrantId?: string;
	narrowGrantIds?: string[];
	roundText?: string;
	extractAuthorized?: boolean;
	consolidateAuthorized?: boolean;
	deepAuthorized?: boolean;
	deepRecipient?: MemoryV2RecipientInput;
	extractRecipient?: MemoryV2RecipientInput;
	consolidateRecipient?: MemoryV2RecipientInput;
	originalTextAuthorized?: boolean;
	deepOriginalAuthorized?: boolean;
	queueGrantMissing?: boolean;
}

/** 在真实提交、排队或插话入口捕获并持久化授权；存储不可用时返回 undefined（按无授权保守处理）。 */
export async function captureTaskGrant(service: MemoryV2Service, input: CaptureTaskGrantInput): Promise<MemoryV2TaskGrant | undefined> {
	// 旧轮次已留有版本专属快照，不能用当前配置把它改写成 V2 的新授权。
	if (input.request.memoryGrant !== undefined && !input.request.memoryV2Grant && input.capturedBy !== 'steer') return undefined;
	const entry = input.entry ?? entryForRequest(input.request as Partial<TaskRequest> & Record<string, unknown>);
	const dialog = input.request.conversationKind === 'dialog' || entry === 'dialog';
	const context: MemoryV2Context = {
		actor: input.ownerContext,
		entry,
		conversationId: input.request.conversationId,
		targetVersion: targetVersionOf(input.request),
		...(dialog ? { conversationKind: 'dialog' as const } : {}),
		...(input.workspace && !dialog ? { workspace: input.workspace } : {}),
		...(input.taskId ? { taskId: input.taskId } : {}),
		...(input.recipient ? { recipient: input.recipient } : {}),
	};
	try {
		return await service.captureGrant(context, {
			request: grantRequestFields(input.request),
			entry,
			capturedBy: input.capturedBy,
			...(input.recipient ? { recipient: input.recipient } : {}),
			...(input.workspace && !dialog ? { workspace: input.workspace } : {}),
			...(input.taskId ? { taskId: input.taskId } : {}),
			...(input.parentGrant ? { parentGrant: input.parentGrant } : {}),
			...(input.parentGrantId ? { parentGrantId: input.parentGrantId } : {}),
			...(input.narrowGrantIds?.length ? { narrowGrantIds: input.narrowGrantIds } : {}),
			...(input.roundText !== undefined ? { roundText: input.roundText } : {}),
			...(input.extractAuthorized !== undefined ? { extractAuthorized: input.extractAuthorized } : {}),
			...(input.consolidateAuthorized !== undefined ? { consolidateAuthorized: input.consolidateAuthorized } : {}),
			...(input.deepAuthorized !== undefined ? { deepAuthorized: input.deepAuthorized } : {}),
			...(input.deepRecipient ? { deepRecipient: input.deepRecipient } : {}),
			...(input.extractRecipient ? { extractRecipient: input.extractRecipient } : {}),
			...(input.consolidateRecipient ? { consolidateRecipient: input.consolidateRecipient } : {}),
			...(input.originalTextAuthorized !== undefined ? { originalTextAuthorized: input.originalTextAuthorized } : {}),
			...(input.deepOriginalAuthorized !== undefined ? { deepOriginalAuthorized: input.deepOriginalAuthorized } : {}),
			...(input.queueGrantMissing ? { queueGrantMissing: true } : {}),
		});
	} catch {
		return undefined;
	}
}

export interface RevalidateRunGrantInput {
	ownerContext: string;
	request: TaskRequest;
	taskId?: string;
	workspace?: Workspace;
	recipient?: MemoryV2RecipientInput;
	deepRecipient?: MemoryV2RecipientInput;
	extractRecipient?: MemoryV2RecipientInput;
	consolidateRecipient?: MemoryV2RecipientInput;
	entry?: MemoryV2EntryKind;
}

/** 恢复、排队启动或目标切换时重新核验旧授权；失效即撤销，不补发新授权。 */
export async function revalidateRunGrant(service: MemoryV2Service, input: RevalidateRunGrantInput): Promise<MemoryV2GrantEvaluation | undefined> {
	const grant = input.request.memoryV2Grant;
	if (!grant) return undefined;
	const entry = input.entry ?? entryForRequest(input.request as Partial<TaskRequest> & Record<string, unknown>);
	const dialog = input.request.conversationKind === 'dialog' || entry === 'dialog';
	const context: MemoryV2Context = {
		actor: input.ownerContext,
		entry,
		conversationId: input.request.conversationId,
		targetVersion: targetVersionOf(input.request),
		...(dialog ? { conversationKind: 'dialog' as const } : {}),
		...(input.workspace && !dialog ? { workspace: input.workspace } : {}),
		...(input.taskId ? { taskId: input.taskId } : {}),
		...(input.recipient ? { recipient: input.recipient } : {}),
	};
	try {
		if (input.request.memoryV2Disabled || isRoundMemoryDisabled(input.request.instruction)) {
			await service.revokeGrant(context, { grantId: grant.id, reason: 'round-disabled' }).catch(() => undefined);
		}
		const evaluation = await service.evaluateTaskGrant(context, {
			grant,
			current: {
				recipient: input.recipient,
				...(input.deepRecipient ? { deepRecipient: input.deepRecipient } : {}),
				...(input.extractRecipient ? { extractRecipient: input.extractRecipient } : {}),
				...(input.consolidateRecipient ? { consolidateRecipient: input.consolidateRecipient } : {}),
				entry,
				taskId: input.taskId,
				targetVersion: targetVersionOf(input.request),
				conversationId: input.request.conversationId,
			},
		});
		if (input.request.memoryV2Disabled || isRoundMemoryDisabled(input.request.instruction)) {
			const latest = await service.getGrant(grant.id).catch(() => undefined);
			if (latest) {
				return await service.evaluateTaskGrant(context, {
					grant: latest,
					current: { recipient: input.recipient, entry, taskId: input.taskId, targetVersion: targetVersionOf(input.request), conversationId: input.request.conversationId },
				});
			}
		}
		// 实际执行重新判定的结果：失效整体撤权，其余不允许的用途也一并收窄，后续不能再用旧快照放宽。
		if (evaluation.state === 'stale') {
			await service.revokeGrant(context, { grantId: grant.id, reason: 'revalidation-stale' }).catch(() => undefined);
		} else {
			const stored = await service.getGrant(grant.id).catch(() => undefined);
			const purposesOrder: MemoryV2Purpose[] = ['read', 'tool-write', 'auto-extract', 'consolidate', 'deep'];
			const narrowed = purposesOrder.filter(purpose => stored?.purposes[purpose]?.decision === 'allowed'
				&& evaluation.purposes[purpose]?.allowed !== true && evaluation.purposes[purpose]?.reason !== 'revoked');
			if (narrowed.length) {
				await service.revokeGrant(context, { grantId: grant.id, purposes: narrowed, reason: 'revalidation-denied' }).catch(() => undefined);
			}
		}
		return evaluation;
	} catch {
		return undefined;
	}
}

export { normalizeRecipientBinding };
export type { MemoryV2TaskGrant };
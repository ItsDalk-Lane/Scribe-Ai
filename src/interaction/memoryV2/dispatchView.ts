import type { SavedRun } from '../../types';
import { targetVersionOf } from '../../orchestration/memoryV2/scope';
import { entryForRequest, recipientFromDestination } from '../../orchestration/memoryV2/capture';
import { receiptDigest } from '../../orchestration/memoryV2/dispatchAudit';
import { normalizeRecipientBinding, recipientMatches } from '../../orchestration/memoryV2/grants';
import { collectMemoryV2Selection, isMemoryV2Attempt, type SavedMemoryV2Attempt, type SavedMemoryV2Delivery } from '../../orchestration/memoryV2/quickDelivery';
import type { MemoryV2QuickSelection, MemoryV2QuickCard } from '../../orchestration/memoryV2/quickTypes';
import type { MemoryV2Service } from '../../orchestration/memoryV2/service';
import { memoryV2ReceiptHistory, type SavedMemoryV2Receipt } from '../../orchestration/memoryV2/toolReceipts';
import type { MemoryV2Context } from '../../orchestration/memoryV2/types';
import { queuedModelDestination } from '../../orchestration/settings/modelConnection';
import { isModelAvailable } from '../../orchestration/settings/modelAvailability';
import type { MemoryHost } from '../memory/memoryCommon';

export interface MemoryDispatch {
	key: string;
	taskId: string;
	attempt: SavedMemoryV2Attempt;
	selection?: MemoryV2QuickSelection;
	unconfirmed: boolean;
	outcome: 'failed'|'success'|'cancelled'|'unknown';
}

/** 以实际网络尝试为主表。一份自动选择可以被多次发送，不能把它们累加成一条。 */
export function dispatches(run: SavedRun, conversationId: string, actor: string): MemoryDispatch[] {
	if (!actor || !conversationId) return [];
	const attempts = new Map<string, SavedMemoryV2Attempt>();
	const groups = new Map<string, SavedMemoryV2Delivery[]>();
	for (const delivery of run.deliveries ?? []) {
		if (delivery.kind === 'memory-v2') {
			const parts = groups.get(delivery.group) ?? [];
			parts.push(delivery);
			groups.set(delivery.group,parts);
		} else if (isMemoryV2Attempt(delivery)) {
			const key = JSON.stringify([run.state.taskId,delivery.requestId,delivery.attempt,delivery.send,delivery.group]);
			attempts.set(key,delivery);
		}
	}
	const snapshots = new Map<string, MemoryV2QuickSelection | undefined>();
	const result: MemoryDispatch[] = [];
	for (const [key,attempt] of attempts) {
		if (!snapshots.has(attempt.group)) {
			const collected = collectMemoryV2Selection(groups.get(attempt.group) ?? []);
			snapshots.set(attempt.group,collected.complete ? collected.selection : undefined);
		}
		const selection = snapshots.get(attempt.group);
		const binding = selection?.binding;
		if (binding && (binding.taskId !== run.state.taskId || binding.ownerContext !== actor || binding.conversationId !== conversationId)) continue;
		result.push({ key, taskId:run.state.taskId, attempt, selection, unconfirmed:!!run.state.deliveryUnconfirmed || !selection,
			outcome:run.transmissionOutcomes?.[JSON.stringify([attempt.requestId,attempt.attempt,attempt.send])]??'unknown' });
	}
	return result;
}

export function sendsForRecord(run: SavedRun, sends: MemoryDispatch[], recordId: string): MemoryDispatch[] {
	const receipts = new Set(memoryV2ReceiptHistory(run.deliveries ?? []).filter(receipt =>
		receipt.binding?.taskId === run.state.taskId && (receipt.tool === 'SearchMemory'
			? receipt.items.some(item => item.recordId === recordId) : receipt.id === recordId)
	).map(receiptDigest));
	return sends.filter(send => !send.unconfirmed && (
		send.selection?.resident.items.some(item => item.recordId === recordId)
		|| send.selection?.recall.items.some(item => item.recordId === recordId)
		|| send.attempt.audit?.tools.some(item => receipts.has(item.digest))
	));
}

export interface DeliveryDetail {
	resident: MemoryV2QuickCard[];
	recall: MemoryV2QuickCard[];
	tools: { receipt?: SavedMemoryV2Receipt; tokens: number; wiki?:import('../../orchestration/memoryV2/dispatchAudit').DispatchAudit['tools'][number]['wiki'] }[];
}
export type DeliveryReason = 'invalid'|'revoked'|'scope'|'recipient'|'source'|'changed'|'unavailable';
export type DeliveryResult = { reason: DeliveryReason } | { detail: DeliveryDetail };

/** 仅校验快照，绝不以重新检索或历史原文代替当时的派发。 */
export async function resolveDispatch(service: MemoryV2Service, context: MemoryV2Context, host: MemoryHost, dispatch: MemoryDispatch): Promise<DeliveryResult> {
	const conversationId = context.conversationId;
	const actor = host.services.localState.memoryScope;
	if (!conversationId || !actor || host.services.memoryV2 !== service || host.services.settings.memoryV2?.runtime !== 'v2') return {reason:'scope'};
	const saved = await host.services.orchestration.conversations.load(conversationId);
	const run = saved.runs.find(item => item.state.taskId === dispatch.taskId);
	if (!run) return {reason:'invalid'};
	const current = dispatches(run,conversationId,actor).find(item => item.key === dispatch.key);
	const selection = current?.selection;
	if (!current || !selection || current.unconfirmed) return {reason:'invalid'};
	const binding = selection.binding;
	if (!binding.grantId || current.attempt.audit?.available === false) return {reason:'revoked'};
	const dialog = context.conversationKind === 'dialog';
	if (dialog !== (binding.entry === 'dialog') || (!dialog && binding.entry !== 'agent' && binding.entry !== 'plan')) return {reason:'scope'};
	if (context.managementViewWorkspaceKey !== undefined && context.managementViewWorkspaceKey !== binding.workspaceKey) return {reason:'scope'};
	const live = await service.management(context);
	if (live.readOnly || (!dialog && live.workspaceKey !== binding.workspaceKey)) return {reason:'scope'};
	const grant = await service.getGrant(binding.grantId);
	if (!grant) return {reason:'revoked'};
	const { models } = host.services.communication;
	const destination = queuedModelDestination(run.model,models.modelConnection);
	const recipient = destination && isModelAvailable(host.services.settings,run.model,models.modelType)
		? normalizeRecipientBinding(recipientFromDestination(run.model,destination)) : undefined;
	if (!recipient || !recipientMatches(binding.recipient,recipient)) return {reason:'recipient'};
	const ctx = {...context,actor,entry:binding.entry,taskId:dispatch.taskId,targetVersion:binding.targetVersion,recipient};
	const access = await service.evaluateTaskGrant(ctx,{grant});
	if (!access.purposes.read.allowed) return {reason:'revoked'};
	const audit = current.attempt.audit;
	const steeringTexts = run.state.messages.filter(m => m.role === 'user' && m.id?.startsWith('steer:')
		&& !m.subagentActivity && !m.conversationSource && !m.taskPrompt?.notice && !m.taskPrompt?.assignment && !m.promptSections?.length)
		.map(m => m.content.trim()).filter(Boolean).slice(0,audit?.steers);
	const history = new Map(memoryV2ReceiptHistory(run.deliveries ?? []).map(receipt => [receiptDigest(receipt),receipt] as const));
	const tools: DeliveryDetail['tools'] = [];
	for (const item of audit?.tools ?? []) {
		const receipt = history.get(item.digest);
		const valid = receipt?.binding?.taskId === dispatch.taskId && receipt.binding.conversationId === conversationId
			&& receipt.binding.workspaceKey === binding.workspaceKey && await service.validateToolReceipt(ctx,receipt,grant).catch(()=>false);
		tools.push({tokens:item.tokens,...(valid ? {receipt,wiki:item.wiki} : {})});
	}
	const checked = await service.quickValidate(ctx,{selection,instruction:run.request.instruction,steeringTexts,grant});
	if (!checked.valid) return {reason:checked.reason === 'selection-changed' ? 'changed' : 'source'};
	return {detail:{resident:checked.residentCards ?? [],recall:checked.recallCards ?? [],tools}};
}

/** 只在原会话重建待确认项的实际绑定。跳转参数没有授权效力。 */
export async function pendingContexts(service:MemoryV2Service, context:MemoryV2Context, host?:MemoryHost) {
	const id=context.conversationId;
	if (!id) return [];
	if (!host) return context.taskId && context.targetVersion ? [context] : [];
	const {services}=host;
	if (services.memoryV2!==service || services.settings.memoryV2?.runtime!=='v2' ||
		services.localState.memoryScope!==context.actor || (host.activeChatConversationId && host.activeChatConversationId!==id)) return [];
	const saved=await services.orchestration.conversations.load(id);
	const management=await service.management(context);
	if(saved.id!==id||management.readOnly) return [];
	const contexts:MemoryV2Context[]=[];
	for(const run of saved.runs.slice().reverse()){
		const request=run.request;
		const grant=request.memoryV2Grant;
		const taskId=run.state.taskId;
		if (!grant?.id || request.conversationId!==id || request.memoryV2Disabled || request.memoryGrant?.allowed===false ||
			(context.taskId && context.taskId!==taskId) || grant.taskId!==taskId || grant.conversationId!==id) continue;
		const entry=entryForRequest({...request});
		if(entry!=='agent' && entry!=='dialog') continue;
		if((entry==='dialog')!==(context.conversationKind==='dialog') ||
			(entry==='agent' && (!management.workspaceKey||management.workspaceKey!==grant.workspaceKey)))continue;
		const targetVersion=targetVersionOf(request);
		if(grant.targetVersion!==targetVersion || (context.targetVersion&&context.targetVersion!==targetVersion))continue;
		const {models}=services.communication;
		const dest=queuedModelDestination(run.model,models.modelConnection);
		const recipient=dest && isModelAvailable(services.settings,run.model,models.modelType)
			? normalizeRecipientBinding(recipientFromDestination(run.model,dest)):undefined;
		if(!recipient||!recipientMatches(grant.recipient,recipient))continue;
		const ctx={...context,taskId,targetVersion,recipient,entry};
		const actual=await service.getGrant(grant.id);
		if(!actual || actual.revokedAt!==undefined || actual.taskId!==taskId || actual.targetVersion!==targetVersion)continue;
		const access=await service.evaluateTaskGrant(ctx,{grant:actual,current:{recipient}});
		if(access.tools.write && access.purposes['tool-write'].allowed)contexts.push(ctx);
	}
	return contexts;
}

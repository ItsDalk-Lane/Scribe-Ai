import { sanitizeAssistantAudit } from './memoryV2/sanitize';
import { requestProvenance } from '../communication/requestProvenance';
import { reportedCost } from '../communication/reportedUsage';
import { auditUsage, modelUsageAttempts } from '../runtime/modelUsageAttempts';
import type { AuxiliaryUsage, ConversationAudit, ModelRequestSnapshot, ModelService } from '../types';

export type UsageRecord = (usage: AuxiliaryUsage, key: symbol) => Promise<void>;
export type UsagePreview = (key: symbol, usage: AuxiliaryUsage) => void;

/** 旁路请求的归属与落盘入口；不传则只计用量、不留请求快照。 */
export interface AuxiliaryCapture { taskId: string; conversationId?: string; record: (snapshot: ModelRequestSnapshot) => Promise<void>; audit?: (entry: ConversationAudit) => Promise<void>; runId?: string }

export function meteredService(service: Pick<ModelService, 'send' | 'contextLimits' | 'tracksDispatch'>, kind: AuxiliaryUsage['kind'],
	record: UsageRecord, preview?: UsagePreview, capture?: AuxiliaryCapture): Pick<ModelService, 'send' | 'contextLimits' | 'tracksDispatch'> {
	let sends = 0;
	return {
		contextLimits: (model) => service.contextLimits?.(model),
		tracksDispatch: service.tracksDispatch,
		async send(request) {
			request.signal?.throwIfAborted();
			const key = Symbol();
			const audit = capture?.audit;
			const scope = capture && { taskId: capture.taskId, requestId: `aux:${kind}:${capture.taskId}:${capture.runId ? capture.runId + ':' : ''}${++sends}`, attempt: 0,
				record: capture.record, audit, approvalId: request.auditApprovalId, sources: requestProvenance(request, kind),
				stream: audit && ((batch: import('../types').StreamBatch) => audit({ kind: 'auxiliary-stream', at: Date.now(), batch })) };
			let send = 0;
			const attempts = modelUsageAttempts(({ send: actualSend, ...receipt }) => record(scope ? {
				kind, ...auditUsage(receipt), id: (actualSend ?? send) === 0 ? scope.requestId : `${scope.requestId}:${actualSend ?? send}`,
				requestId: scope.requestId, attempt: scope.attempt, send: actualSend ?? send++,
			} : { kind, ...receipt }, key));
			// 停止任务时审核可能仍在返回，先记下已取得的用量或未知状态。
			const onAbort = () => { if (attempts.started) void attempts.save().catch(() => {}); };
			request.signal?.addEventListener('abort', onAbort, { once: true });
			let completed = false;
			try {
				const response = await service.send({ ...request, requestCapture: scope ?? request.requestCapture,
					// 目标验收并入审核类别；账本按实际发送逐次记录。
					usageKind: kind === 'goal-review' ? 'review' : kind === 'main-attempt' ? 'main' : kind,
					diagnosticOwner: request.diagnosticOwner ?? capture?.conversationId, onTransmission: async (address) => {
					await request.onTransmission?.(address);
					request.signal?.throwIfAborted();
					if (!service.tracksDispatch) await attempts.transmitted(address, request.signal);
				}, onDispatch: async (address, send) => {
					await attempts.transmitted(address, request.signal, send);
					await request.onDispatch?.(address, send);
				} }, (receipt) => {
					if (request.signal?.aborted) return;
					attempts.update(receipt);
					preview?.(key, { kind, ...receipt });
				});
				const receipt = attempts.receipt;
				const reportedUsage = response.reportedUsage ?? receipt.reportedUsage;
				const cost = reportedCost(response.usage) ?? reportedCost(response.raw.usage) ?? receipt.cost;
				const estimatedUsage = response.estimatedUsage;
				attempts.update({ ...(reportedUsage !== undefined && { reportedUsage }), ...(cost !== undefined && { cost }),
					...(estimatedUsage && { estimatedUsage }),
					...(scope ? { usageStatus: response.usageStatus ?? 'final' } : response.usageStatus === 'provisional' ? { usageStatus: 'provisional' } : {}) });
				completed = true;
				if (scope) await scope.audit?.({ kind: 'auxiliary-output', requestId: scope.requestId, raw: sanitizeAssistantAudit(response.raw), at: Date.now() });
				return scope ? { ...response, id: scope.requestId } : response;
			} catch (error) {
				if (scope) await scope.audit?.({ kind: 'error', phase: 'auxiliary', id: scope.requestId,
					code: error instanceof Error ? error.name : 'UnknownError', message: String(error), retryable: false, at: Date.now() });
				throw error;
			} finally {
				request.signal?.removeEventListener('abort', onAbort);
				if (attempts.started || (completed && !service.tracksDispatch)) await attempts.save();
			}
		},
	};
}

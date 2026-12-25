import { truncate } from './support/truncate';
import { projectToolResult } from './support/toolResult';
import { canSkipPreview, executionProtection, prepareInvocation, recheckAccess, resolveInvocation, verifyInvocation } from './toolInvocation';
import { ToolError, toolFailure } from './toolErrors';
import { completeToolResult, externalFailure, progressFailure } from './support/completion';
import { resultLimit } from './toolMetadata';
import { parallelAllowed } from './toolBehavior';
import { rejectedToolCall, snapshotToolCall } from './support/toolSnapshot';
import { commandRule } from './support/commandApproval';
import type { ReadyInvocation } from './toolInvocation';
import { approvalAllowed, approvalEffects, approvalOutcome, approvalPreview, deniedToolContent } from './support/approvalDecision';
import { randomUUID } from 'node:crypto';
import { ToolReviewDeniedError } from '../types';
import { sanitizeMemoryToolInput } from '../orchestration/memoryV2/sanitize';
import type { ApprovalResult, ToolCall, ToolContext, ToolExecutor, ToolRegistry, ToolResult } from '../types';

/** 执行前校验、取得授权，再返回可直接配对的工具结果。 */
export function createToolExecutor(registry: ToolRegistry, cacheDirectory?: string): ToolExecutor {
	async function execute(call: ToolCall, ctx: ToolContext, ready?: ReadyInvocation): Promise<ToolResult> {
		const { signal, approve, permissions, retryApproval } = ctx;
		let approvalId: string | undefined;
		let editedContent: string | undefined;
		let started: ReturnType<typeof executionProtection> | undefined;
		let completion: ToolContext['completion'];
		const finish = (result: ToolResult, code?: string, failureMessage?: string) =>
			completeToolResult(ctx, result, { started, completion, code, failureMessage });
		const failure = (content: string, code: string, message = content) =>
			finish({ callId: call.id, content, isError: true, ...(approvalId && { approvalId }) }, code, message);
		try {
			signal.throwIfAborted();
			call = snapshotToolCall(call);
			await ctx.checkWorkspace?.();
			signal.throwIfAborted();
			if (ready) verifyInvocation(registry, call, ctx, ready.invocation);
			const operation = ready ?? await prepareInvocation(registry, resolveInvocation(registry, call, ctx), call, ctx, false);
			if (!operation) return failure(`Tool unavailable: ${call.name}`, 'tool-unavailable');
			const { invocation, prepared } = operation;
			completion = operation.completion;
			const { entry, target, input } = invocation;
			const effective = target.tool;
			signal.throwIfAborted();
			const approvalInput = sanitizeMemoryToolInput(call.name, call.input);
			const recordedInput = sanitizeMemoryToolInput(effective.name, input);
			const preview = prepared.approval && approvalPreview(target, prepared.approval);
			// 人工重试还必须指向原来的入口、目标和版本，不能只比较展示文字。
			const identity = preview?.kind === 'shell' && prepared.approvalIdentity
				? JSON.stringify([entry.id, entry.version, target.id, target.version, prepared.approvalIdentity])
				: prepared.approvalIdentity;
			if (retryApproval && (preview?.kind !== 'shell' || !identity || identity !== retryApproval.identity
				|| JSON.stringify(preview) !== JSON.stringify(retryApproval.approval))) {
				return failure('Operation preview or working directory has changed; resubmit the task.', 'approval-target-changed');
			}
			const protection = executionProtection(operation, ctx);
			if (!preview && !canSkipPreview(operation, ctx)) {
				return failure('Tool did not provide an operation preview and cannot be approved.', 'approval-preview-missing');
			}
			if (preview) {
				// 请求与决定成对留证；预批准短路也要记，否则「谁放行的」无从查起。
				approvalId = randomUUID();
				const recordApproval: NonNullable<ToolContext['recordApproval']> = async row => {
					try { await ctx.recordApproval?.(row); }
					catch { throw new ToolError('approval-record-failed', 'Could not save approval record; operation was not executed.'); }
				};
				const approvedEffects = approvalEffects(preview);
				const base = {
					approvalId, callId: call.id, toolName: effective.name, at: Date.now(), target: preview.target,
					...(retryApproval && { retryOf: retryApproval.approvalId }),
					...(preview.kind && { kind: preview.kind }), ...(approvedEffects && { effects: approvedEffects }),
					...(preview.reason && { reason: preview.reason }),
					...(preview.intent && { intent: preview.intent }), ...(preview.background && { background: true }),
					...(preview.fileCreate && { fileCreate: true as const }),
					...(preview.humanRequired && { humanRequired: true }), input: approvalInput,
				};
				await recordApproval({ ...base, phase: 'request' });
				const requestedAt = Date.now();
				const rule = commandRule(preview);
				if (!retryApproval && rule && permissions.isPreApproved?.(preview)) {
					operation.bindRule(preview);
					await recordApproval({ ...base, phase: 'decision', at: Date.now(), durationMs: 0, outcome: 'pre-approved', decidedBy: 'rule',
						rule });
				} else {
					const auto = !retryApproval && permissions.executionMode === 'auto-review' && !preview.humanRequired;
					let result: ApprovalResult = false;
					let thrown: Error | undefined;
					try { result = approve ? await approve(preview, identity, approvalId) : false; }
					catch (error) { thrown = error instanceof Error ? error : new Error(toolFailure(error).message); }
					const decision = thrown
						? { outcome: auto ? (thrown instanceof ToolReviewDeniedError ? 'auto-denied' as const
							: thrown instanceof Error && thrown.name === 'TimeoutError' ? 'auto-timeout' as const : 'auto-incomplete' as const) : 'aborted' as const,
							decidedBy: auto ? 'auto-review' as const : 'user' as const,
							...(thrown instanceof Error && { instruction: thrown.message }) }
						: approvalOutcome(result, auto, signal.aborted, preview);
					await recordApproval({ ...base, phase: 'decision', at: Date.now(), durationMs: Date.now() - requestedAt, ...decision });
					if (thrown) throw thrown;
					if (!approvalAllowed(result)) return failure(deniedToolContent(result, signal.aborted), signal.aborted ? 'aborted' : 'approval-denied');
					if (typeof result !== 'boolean' && result.editedContent !== undefined) {
						if (auto || !preview.editableNote || typeof result.editedContent !== 'string') {
							return failure('This approval does not accept edited content.', 'invalid-edited-content');
						}
						editedContent = result.editedContent;
					}
					signal.throwIfAborted();
					if (decision.switchMode) await ctx.saveApprovalMode?.(decision.switchMode);
				}
			}
			signal.throwIfAborted();
			recheckAccess(invocation, ctx);
			try {
				await ctx.recordAudit?.({ kind: 'tool', phase: 'start', at: Date.now(), callId: call.id,
					input: recordedInput, approvalId, ...protection });
			} catch {
				return failure('Could not save tool start audit record; operation was not executed.', 'tool-audit-start-failed');
			}
			started = protection;
			signal.throwIfAborted();
			recheckAccess(invocation, ctx);
			await ctx.checkWorkspace?.();
			signal.throwIfAborted();
			operation.checkAccess();
			if (!preview && !canSkipPreview(operation, ctx)) {
				return failure('Tool permissions have changed; resubmit the task.', 'tool-not-authorized');
			}
			const output = await prepared.run(editedContent);
			completion.verifyDelivery?.();
			const projected = await projectToolResult(output, ctx, {
				callId: call.id, name: effective.name, limit: resultLimit(entry.tool, effective), cacheDirectory,
			});
			const { result, code } = projected;
			completion.verifyDelivery?.();
			const outcome = completion.externalRequest?.state === 'uncertain'
				? completion.externalRequest.kind + '-outcome-unknown' : code;
			const receipt = prepared.memoryV2Receipt;
			const withReceipt = receipt ? { ...result, memoryV2Receipt: receipt } : result;
			return finish(approvalId ? { ...withReceipt, approvalId } : withReceipt, outcome);
		} catch (error) {
			const external = completion?.externalRequest && externalFailure(completion.externalRequest);
			if (external) return failure(external.message, external.code);
			const partial = completion?.progress && progressFailure(completion.progress, error);
			if (partial) return failure(partial.message, partial.code);
			const { message, code } = toolFailure(error);
			call = rejectedToolCall(call);
			const stopped = signal.aborted && !completion?.progress && !completion?.fileCommitted && !code.endsWith('-result-processing-failed');
			return failure(stopped ? 'Task stopped.' : truncate(message, 2_000), code, message);
		}
	}

	return {
		execute: (call, ctx) => execute(call, ctx),
		concurrentCall(call, ctx) {
			try {
				// 扫描只看静态资格。动态判断放在整组准备时，避免切小批次后绕过整组串行回退。
				const tool = registry.find(call.name);
				return Boolean(tool && parallelAllowed(tool) && ctx.permissions.canCallTool(tool));
			} catch {
				// 探测失败只撤销并发资格。串行执行时按原路径报告错误。
				return false;
			}
		},
		async prepareConcurrentGroup(calls, shared, contexts) {
			if (calls.length < 2) return;
			try { calls = calls.map(snapshotToolCall); }
			catch { shared.signal.throwIfAborted(); return; }
			const seen = new Set<string>();
			const runs: Array<() => Promise<ToolResult>> = [];
			for (const [index, call] of calls.entries()) {
				const ctx = contexts?.[index] ?? shared;
				try {
					ctx.signal.throwIfAborted();
					const invocation = resolveInvocation(registry, call, ctx, true);
					if (!invocation) return;
					const ready = await prepareInvocation(registry, invocation, call, ctx, true);
					if (!ready || !canSkipPreview(ready, ctx)) return;
					for (const key of ready.behavior.resourceKeys) {
						if (seen.has(key)) return;
						seen.add(key);
					}
					runs.push(() => execute(call, ctx, ready));
				} catch {
					ctx.signal.throwIfAborted();
					return;
				}
			}
			return runs;
		},
	};
}

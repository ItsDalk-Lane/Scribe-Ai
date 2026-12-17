import { truncate } from './support/truncate';
import { Buffer } from 'node:buffer';
import { isGeneratedMediaCachePath, isGeneratedVideoJobId, scribeConversationPaths } from '../orchestration/storage/paths';
import { resolveGeneratedMediaPath } from '../orchestration/storage/generatedMedia';
import { MAX_IMAGES, MAX_REQUEST_IMAGE_BYTES, saveCachedImage } from './support/imageData';
import { boundToolResult } from './support/resultSpill';
import { isDirectMcpToolName, toolExecutionInput } from './support/toolInput';
import { conversationToolNames } from './conversationTools';
import { isChatTaskMutation } from './chatTaskTools';
import { isPlanMutation } from './planTools';
import { webFetchToolName, webSearchToolName } from './external/webTools';
import { approvalAllowed, approvalEffects, approvalOutcome, deniedToolContent } from './support/approvalDecision';
import { randomUUID } from 'node:crypto';
import { ToolReviewDeniedError } from '../types';
import type { ApprovalResult, ImageReference, PreparedTool, ToolCall, ToolContext, ToolExecutor, ToolRegistry, ToolResult } from '../types';
import { obsidianSearchToolName } from './workspaceTools';
import { readTool } from './readTools';

/** 执行前校验、取得授权，再返回可直接配对的工具结果。 */
export function createToolExecutor(registry: ToolRegistry, cacheDirectory?: string): ToolExecutor {
	const executor = {
		async execute(call: ToolCall, ctx: ToolContext, ready?: PreparedTool): Promise<ToolResult> {
			const { signal, approve, permissions, retryApproval } = ctx;
			let approvalId: string | undefined;
			let editedContent: string | undefined;
			let execution: { readOnly: boolean; destructive: boolean } | undefined;
			const finishExecution = async (ok: boolean, code?: string) => {
				const protection = execution;
				execution = undefined;
				if (protection) await ctx.recordAudit?.({ kind: 'tool', phase: 'end', at: Date.now(), callId: call.id,
					tool: call.name, approvalId, ok, code, ...protection });
			};
			const failure = async (content: string, code: string, message = content) => {
				await finishExecution(false, code);
				await ctx.recordAudit?.({ kind: 'error', at: Date.now(), phase: 'tool', id: call.id, code, message, retryable: false });
				return { callId: call.id, content, isError: true, ...(approvalId && { approvalId }) };
			};
			try {
				signal.throwIfAborted();
				await ctx.checkWorkspace?.();
				if (ctx.task?.request.workspace?.mode === 'directory' && call.name === obsidianSearchToolName) {
					return failure('该能力在通用工作区模式下不可用。', 'tool-unavailable');
				}
				const tool = registry.find(call.name);
				if (!tool || (ready && !tool.concurrentSafe)) return failure(`工具不可用：${call.name}`, 'tool-unavailable');
				if (!permissions.canCallTool(tool)) return failure(`未授权使用工具：${call.name}`, 'tool-not-authorized');
				if (tool.mcp && !ctx.mcpRun?.canInvoke(tool)) return failure('MCP 工具尚未加载或定义已变化。', 'mcp-definition-changed');
				const input = isDirectMcpToolName(call.name) ? call.input : toolExecutionInput(call.input);
				const prepared = ready ?? await tool.prepare(input, { ...ctx, toolCallId: call.id, toolName: tool.name });
			// 经通道调用时，风险标记、审批与审计都按被调用的真实工具计。
			const effective = prepared.resolvedTool ?? tool;
				signal.throwIfAborted();
				if (retryApproval && (!prepared.approval || prepared.approvalIdentity !== retryApproval.identity
					|| JSON.stringify(prepared.approval) !== JSON.stringify(retryApproval.approval))) {
					return failure('操作预览或工作目录已变化，请重新提交任务。', 'approval-target-changed');
				}
				const directQuery = (effective.name === webSearchToolName || effective.name === webFetchToolName)
					&& ctx.task.request.conversationKind === 'dialog';
				const readOnly = effective.isReadOnly || (effective.mcp?.dialogReadOnly === true && ctx.task.request.conversationKind === 'dialog');
				const needsPreview = !readOnly && !(prepared.independent && (directQuery || permissions.executionMode || isChatTaskMutation(effective) || isPlanMutation(effective) || conversationToolNames.has(effective.name)));
				if (needsPreview && !prepared.approval) {
					return failure('工具未提供操作预览，无法批准。', 'approval-preview-missing');
				}
				if (prepared.approval) {
					// 请求与决定成对留证；预批准短路也要记，否则「谁放行的」无从查起。
					const preview = prepared.approval;
					approvalId = randomUUID();
					const auto = permissions.executionMode === 'auto-review' && !preview.humanRequired;
					const base = {
						approvalId, callId: call.id, toolName: effective.name, at: Date.now(), target: preview.target,
						...(preview.kind && { kind: preview.kind }), ...(approvalEffects(preview) && { effects: approvalEffects(preview) }),
						...(preview.reason && { reason: preview.reason }),
						...(preview.intent && { intent: preview.intent }), ...(preview.background && { background: true }),
						...(preview.fileCreate && { fileCreate: true as const }),
						...(preview.humanRequired && { humanRequired: true }), input: call.input,
					};
					await ctx.recordApproval?.({ ...base, phase: 'request' });
					const requestedAt = Date.now();
					if (permissions.isPreApproved?.(preview)) {
						await ctx.recordApproval?.({ ...base, phase: 'decision', at: Date.now(), durationMs: 0, outcome: 'pre-approved', decidedBy: 'rule',
							...((preview.kind === 'shell' || preview.kind === 'vault-shell') && { rule: { cwd: preview.target, command: preview.after ?? '' } }) });
					} else {
						let result: ApprovalResult = false;
						let thrown: Error | undefined;
						try { result = approve ? await approve(preview, prepared.approvalIdentity, approvalId) : false; }
						catch (error) { thrown = error instanceof Error ? error : new Error(String(error)); }
						const decision = thrown
							? { outcome: auto ? (thrown instanceof ToolReviewDeniedError ? 'auto-denied' as const
								: thrown instanceof Error && thrown.name === 'TimeoutError' ? 'auto-timeout' as const : 'auto-incomplete' as const) : 'aborted' as const,
								decidedBy: auto ? 'auto-review' as const : 'user' as const,
								...(thrown instanceof Error && { instruction: thrown.message }) }
							: approvalOutcome(result, auto, signal.aborted, preview);
						await ctx.recordApproval?.({ ...base, phase: 'decision', at: Date.now(), durationMs: Date.now() - requestedAt, ...decision });
						if (thrown) throw thrown;
						if (!approvalAllowed(result)) return failure(deniedToolContent(result, signal.aborted), signal.aborted ? 'aborted' : 'approval-denied');
						if (typeof result !== 'boolean' && result.editedContent !== undefined) {
							if (auto || !preview.editableNote || typeof result.editedContent !== 'string') {
								return failure('此审批不接受修改后的正文。', 'invalid-edited-content');
							}
							editedContent = result.editedContent;
						}
						signal.throwIfAborted();
						if (decision.switchMode) await ctx.saveApprovalMode?.(decision.switchMode);
					}
				}
				signal.throwIfAborted();
				if (!permissions.canCallTool(tool)) return failure(`未授权使用工具：${call.name}`, 'tool-not-authorized');
				const protection = { readOnly, destructive: Boolean(effective.destructive) };
				await ctx.recordAudit?.({ kind: 'tool', phase: 'start', at: Date.now(), callId: call.id,
					tool: effective.name, input, approvalId, ...protection });
				execution = protection;
				signal.throwIfAborted();
				if (!permissions.canCallTool(tool)) return failure(`未授权使用工具：${call.name}`, 'tool-not-authorized');
				await ctx.checkWorkspace?.();
				const output = await prepared.run(editedContent);
				let text = typeof output === 'string' ? output : output.content;
				const imageRefs: ImageReference[] = [];
				if (typeof output !== 'string' && 'images' in output && output.images?.length && !output.isError) {
					signal.throwIfAborted();
					const location = { cacheDirectory: cacheDirectory ?? scribeConversationPaths(ctx.vaultRoot ?? ctx.cwd).conversations,
						conversationId: ctx.task.request.conversationId, subagentId: ctx.subagentId };
					let available = MAX_REQUEST_IMAGE_BYTES;
					for (const image of output.images.slice(0, MAX_IMAGES)) {
						const size = Buffer.byteLength(image.data, 'base64');
						if (size > available) break;
						try {
							const path = await saveCachedImage(ctx.vaultRoot ?? ctx.cwd, location, Buffer.from(image.data, 'base64'), 'image');
							imageRefs.push({ kind: 'tool', path });
							available -= size;
						} catch { /* Keep the text result even if an image cannot be cached. */ }
						signal.throwIfAborted();
					}
					if (imageRefs.length !== output.images.length) text += '\n部分图片过大、格式无效或无法保存，未能作为图片交付。';
				}
				const bounded = boundToolResult(text, effective.name, cacheDirectory ? {
					cacheDirectory, conversationId: ctx.task.request.conversationId, subagentId: ctx.subagentId,
				} : undefined, tool.maxResultSizeChars ?? 300_000);
				const content = bounded.content;
				// 截断与外置从散文改成结构化事实；模型看到的正文不变。
				const spill = {
					readOnly, ...(effective.destructive && { destructive: true }), ...(content !== text && { truncated: true }),
					...(bounded.spill && { spillPath: bounded.spill.path, spillBytes: bounded.spill.totalBytes }),
					...(bounded.spillFailed && { spillFailed: true }),
				};
				if (typeof output !== 'string' && 'shellStatus' in output) {
					await finishExecution(output.shellStatus === 'success', output.shellStatus);
					return { callId: call.id, content, isError: output.shellStatus !== 'success', shellStatus: output.shellStatus,
						execution: { ...spill, ...output.execution, truncated: output.execution?.truncated === true || spill.truncated === true },
						...(output.changedPaths?.length && { changedPaths: output.changedPaths }),
						...(approvalId && { approvalId }) };
				}
				const isError = typeof output !== 'string' && 'isError' in output && output.isError === true;
				const generatedMedia = !isError && typeof output !== 'string' && 'generatedMedia' in output ? output.generatedMedia : undefined;
				if (generatedMedia?.length) {
					for (const media of generatedMedia) {
						await resolveGeneratedMediaPath(ctx.vaultRoot ?? ctx.cwd, ctx.app.vault.configDir, media);
						if (isGeneratedMediaCachePath(media.path)
							&& !isGeneratedMediaCachePath(media.path, ctx.task.request.conversationId, ctx.subagentId)) {
								throw new Error('生成文件不属于当前任务。');
						}
					}
					signal.throwIfAborted();
				}
				const jobId = typeof output !== 'string' && 'generatedVideoJobId' in output ? output.generatedVideoJobId : undefined;
				await finishExecution(!isError, isError ? 'tool-result-error' : undefined);
				return {
					callId: call.id, content, isError,
					execution: { ...(typeof output !== 'string' && 'execution' in output && output.execution), ...spill },
					...(approvalId && { approvalId }),
					fileRead: typeof output !== 'string' && 'fileRead' in output && content === text ? output.fileRead : undefined,
					...(typeof output !== 'string' && 'noteChange' in output && { noteChange: output.noteChange }),
					...(imageRefs.length && { imageRefs }),
					...(generatedMedia?.length && { generatedMedia }),
					...(isGeneratedVideoJobId(jobId) && { generatedVideoJobId: jobId }),
				};
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				const code = error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code
					: error instanceof Error ? error.name : 'UnknownError';
				return failure(signal.aborted ? '任务已停止。' : truncate(message, 2_000), code, message);
			}
		},
		concurrentCall(call, ctx) {
			const tool = registry.find(call.name);
			// 失败封闭：只有内置、显式 opting-in 的只读工具才可能并发。
			return Boolean(tool && tool.concurrentSafe && tool.isReadOnly && !tool.destructive && !tool.mcp
				&& ctx.permissions.canCallTool(tool));
		},
		async prepareConcurrentGroup(calls, shared, contexts) {
			if (calls.length < 2) return;
			const seen = new Set<string>();
			const runs: Array<() => Promise<ToolResult>> = [];
			for (const [index, call] of calls.entries()) {
				const ctx = contexts?.[index] ?? shared;
				if (!executor.concurrentCall(call, ctx)) return;
				const tool = registry.find(call.name)!;
				const input = toolExecutionInput(call.input);
				// 读取沿用不请求审批、不走缓存的探测；其余工具按同一契约准备。
				const prepared = await Promise.resolve().then(() => tool === readTool ? readTool.prepare(input, ctx, true) : tool.prepare(input, ctx))
					.catch(() => undefined);
				ctx.signal.throwIfAborted();
				if (!prepared || prepared.approval) return;
				if (tool === readTool) {
					const key = prepared.parallelReadKey;
					if (!key || seen.has(key)) return;
					seen.add(key);
				}
				runs.push(() => executor.execute(call, ctx, prepared));
			}
			return runs;
		},
	} satisfies ToolExecutor;
	return executor;
}

import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { isGeneratedMediaCachePath, isGeneratedVideoJobId, scribeConversationPaths } from '../../orchestration/storage/paths';
import { resolveGeneratedMediaPath } from '../../orchestration/storage/generatedMedia';
import { MAX_IMAGES, MAX_REQUEST_IMAGE_BYTES, saveCachedImage } from './imageData';
import { boundToolResult } from './resultSpill';
import { isHostReceipt } from './hostReceipt';
import type { ImageReference, ImageToolOutput, ToolContext, ToolDelivery, ToolResult } from '../../types';

type DeliveryContext = Pick<ToolContext, 'app' | 'task' | 'subagentId' | 'cwd' | 'vaultRoot' | 'signal'>;

async function deliverImages(output: ImageToolOutput, ctx: DeliveryContext, cacheDirectory?: string) {
	const { signal } = ctx;
	let text = output.content;
	const imageRefs: ImageReference[] = [];
	if (output.images?.length && !output.isError) {
		signal.throwIfAborted();
		const location = { cacheDirectory: cacheDirectory ?? scribeConversationPaths(ctx.vaultRoot ?? ctx.cwd).conversations,
			conversationId: ctx.task.request.conversationId, subagentId: ctx.subagentId };
		let available = MAX_REQUEST_IMAGE_BYTES;
		for (const [index, image] of output.images.slice(0, MAX_IMAGES).entries()) {
			const size = Buffer.byteLength(image.data, 'base64');
			if (size > available) break;
			try {
				const bytes = Buffer.from(image.data, 'base64');
				const path = await saveCachedImage(ctx.vaultRoot ?? ctx.cwd, location, bytes, 'image');
				const source = output.imageSources?.[index] ?? { kind: 'cache' as const, path };
				imageRefs.push({ kind: 'tool', path, fingerprint: createHash('sha256').update(bytes).digest('hex'), source });
				available -= size;
			} catch { /* Keep the text result even if an image cannot be cached. */ }
			signal.throwIfAborted();
		}
		if (imageRefs.length !== output.images.length) text += '\nSome images were too large, invalid, or could not be saved and were not delivered as images.';
	}
	return { text, imageRefs };
}

async function checkedMedia(output: ImageToolOutput, ctx: DeliveryContext) {
	const { signal } = ctx;
	const generatedMedia = output.isError ? undefined : output.generatedMedia;
	if (generatedMedia?.length) {
		for (const media of generatedMedia) {
			if (isGeneratedMediaCachePath(media.path)
				&& !isGeneratedMediaCachePath(media.path, ctx.task.request.conversationId, ctx.subagentId)) {
				throw new Error('Generated file does not belong to the current task.');
			}
			await resolveGeneratedMediaPath(ctx.vaultRoot ?? ctx.cwd, ctx.app.vault.configDir, media);
		}
		signal.throwIfAborted();
	}
	const jobId = output.generatedVideoJobId;
	return {
		...(generatedMedia?.length && { generatedMedia }),
		...(isGeneratedVideoJobId(jobId) && { generatedVideoJobId: jobId }),
	};
}

/** 交付层处理正文预算、界面媒体和宿主凭据。审批与执行保护范围由调用方写入。 */
export async function projectToolResult(output: ToolDelivery, ctx: DeliveryContext, options: {
	callId: string; name: string; limit: number; cacheDirectory?: string;
}): Promise<{ result: ToolResult; code?: string }> {
	const { name, callId, limit, cacheDirectory } = options;
	const display = typeof output === 'string' ? { content: output } : output;
	const { text, imageRefs } = await deliverImages(display, ctx, cacheDirectory);
	const bounded = boundToolResult(text, name, cacheDirectory ? {
		cacheDirectory, conversationId: ctx.task.request.conversationId, subagentId: ctx.subagentId,
	} : undefined, limit);
	const content = bounded.content;
	// 截断与外置从散文改成结构化事实；模型看到的正文不变。
	const spill = {
		...(content !== text && { truncated: true }),
		...(bounded.spill && { spillPath: bounded.spill.path, spillBytes: bounded.spill.totalBytes }),
		...(bounded.spillFailed && { spillFailed: true }),
	};
	const host = isHostReceipt(output) ? output : undefined;
	if (host && 'shellStatus' in host) {
		return { code: host.shellStatus, result: {
			callId, content, isError: host.shellStatus !== 'success', shellStatus: host.shellStatus,
			execution: { ...host.execution, ...spill, truncated: host.execution?.truncated === true || spill.truncated === true },
			...(host.changedPaths?.length && { changedPaths: host.changedPaths }),
		} };
	}
	const isError = 'isError' in display && display.isError === true;
	// 兼容过去显式返回危险性字段的调用。值由公共执行器结算，普通业务数据不能提供执行事实。
	const explicitRisk = 'execution' in display && display.execution?.destructive !== undefined;
	return { code: isError ? 'tool-result-error' : undefined, result: {
		callId, content, isError,
		execution: { ...(explicitRisk && { destructive: false }), ...(host && 'execution' in host && host.execution), ...spill },
		...(host && 'fileReads' in host && content === text && { fileReads: host.fileReads }),
		fileRead: host && 'fileRead' in host && content === text ? host.fileRead : undefined,
		...(host && 'noteChange' in host && { noteChange: host.noteChange }),
		...(imageRefs.length && { imageRefs }),
		...await checkedMedia(display, ctx),
	} };
}

import { randomUUID } from 'node:crypto';
import type { ConversationAudit, ModelRequestSnapshot, ReportedUsage, RequestInputSource, ToolContext } from '../types';
import type { ArkFetch } from './arkVisual';
import type { RequestCapture } from './diagnostics';
import { captureRequest } from './requestSnapshot';

type MediaScope = Pick<RequestCapture, 'taskId' | 'record' | 'audit' | 'media' | 'inputs'>;

export function toolMediaScope(ctx: ToolContext, jobId?: string, inputs?: RequestInputSource[]): MediaScope | undefined {
	if (!ctx.recordRequest) return;
	return { taskId: ctx.task.id, record: ctx.recordRequest, audit: ctx.recordAudit,
		media: { toolCallId: ctx.toolCallId, jobId }, inputs };
}

function createMediaCapture(scope: MediaScope): RequestCapture {
	return { ...scope, requestId: `media:${scope.taskId}:${randomUUID()}`, attempt: 0 };
}

export function mediaCapture(scope: MediaScope | undefined): RequestCapture | undefined {
	return scope && createMediaCapture(scope);
}

export async function mediaUsage(capture: RequestCapture | undefined, send: number, data?: unknown): Promise<void> {
	if (!capture?.audit) return;
	const value = data && typeof data === 'object' ? data as Record<string, unknown> : undefined;
	const raw = value?.usage ?? value?.usageMetadata;
	const read = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
	const count = (...names: string[]) => {
		for (const name of names) {
			const field = read[name];
			if (typeof field === 'number' && Number.isSafeInteger(field) && field >= 0) return field;
		}
		return undefined;
	};
	const usage: ReportedUsage = {
		prompt: count('prompt_tokens', 'input_tokens', 'promptTokenCount'),
		output: count('completion_tokens', 'output_tokens', 'candidatesTokenCount'),
		total: count('total_tokens', 'totalTokenCount'),
	};
	const reported = Object.values(usage).some((tokens) => tokens !== undefined);
	await capture.audit({
		kind: 'media-usage', requestId: capture.requestId, send, at: Date.now(), rawUsage: raw,
		receipt: { requestId: capture.requestId, send, attempt: capture.attempt, usageStatus: 'final',
			reportStatus: reported ? 'reported' : 'not-reported', ...(reported && { reportedUsage: usage }) },
	});
}

export function auditedMediaFetch(fetcher: ArkFetch, route: Pick<ModelRequestSnapshot, 'providerId' | 'model' | 'api' | 'baseUrl'>,
	scope: MediaScope | undefined, onDispatch?: () => void, onResponse?: () => void): ArkFetch {
	if (!scope && !onDispatch && !onResponse) return fetcher;
	return async (input, init, confirm) => {
		const capture = scope && createMediaCapture(scope);
		let prepared = false;
		let confirmed = false;
		let sent: number | undefined;
		let response: Response;
		try {
			response = await fetcher(input, init, confirm && (async target => {
				await confirm(target);
				confirmed = true;
			}), async (wire) => {
				prepared = true;
				const send = capture?.sends ?? 0;
				const observe = capture && await captureRequest(capture, { ...route, ...wire, source: 'wire' });
				return async (event) => {
					if (event.phase === 'dispatched') { sent = send; onDispatch?.(); }
					if (event.phase === 'response') onResponse?.();
					await observe?.(event);
				};
			});
		} catch (error) {
			// 自定义传输可能只提供最后确认回调，未提供线路事件时保守按结果未知处理。
			if (confirmed && !prepared) onDispatch?.();
			if (sent !== undefined) await mediaUsage(capture, sent);
			throw error;
		}
		onResponse?.();
		if (sent === undefined || !capture) return response;
		const json = response.headers.get('content-type')?.includes('json');
		const data: unknown = json && response.body ? await response.clone().json().catch(() => undefined) : undefined;
		await mediaUsage(capture, sent, data);
		return response;
	};
}

export type MediaAuditWriter = (conversationId: string, taskId: string, record: ConversationAudit | ModelRequestSnapshot) => Promise<void>;

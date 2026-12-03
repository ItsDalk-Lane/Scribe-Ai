import { Buffer } from 'node:buffer';
import type { RequestCapture } from './diagnostics';
import type { ConversationAudit, ModelRequestSnapshot } from '../types';

/** 只记录诊断必需头。其余一律丢弃，避免把凭据写进会话记录。 */
const safeHeaders = new Set([
	'content-type', 'content-length', 'accept', 'accept-encoding', 'user-agent', 'host',
	'anthropic-version', 'anthropic-beta', 'openai-beta',
	'x-stainless-lang', 'x-stainless-package-version', 'x-stainless-os', 'x-stainless-arch',
	'x-stainless-runtime', 'x-stainless-runtime-version', 'x-api-resource-id', 'x-api-request-id', 'x-api-connect-id', 'x-api-sequence',
]);

export function diagnosticHeaders(headers: Record<string, string>): Record<string, string> {
	return Object.fromEntries(Object.entries(headers).filter(([name]) => safeHeaders.has(name.toLowerCase())));
}

function diagnosticAddress(value: string): string {
	const address = URL.parse(value);
	if (!address) return value;
	let redacted = Boolean(address.username || address.password);
	address.username = '';
	address.password = '';
	for (const key of Array.from(address.searchParams.keys())) {
		if (!/^(?:api[-_]?key|key|token|access[-_]?token|authorization|signature|x-amz-.*)$/iu.test(key)) continue;
		address.searchParams.delete(key);
		redacted = true;
	}
	return redacted ? address.href : value;
}

function readBody(body: unknown, contentType?: string): Pick<ModelRequestSnapshot, 'body' | 'bodyText' | 'bodyBase64' | 'bodyBytes'> {
	const bytes = typeof body === 'string' ? Buffer.from(body)
		: Buffer.isBuffer(body) ? body
		: body instanceof ArrayBuffer ? Buffer.from(body)
		: ArrayBuffer.isView(body) ? Buffer.from(body.buffer, body.byteOffset, body.byteLength)
		: undefined;
	if (!bytes) {
		if (body === undefined || body === null) return { bodyBytes: 0 };
		throw new Error('当前请求体无法无损记录。');
	}
	const bodyBytes = bytes.length;
	const text = bytes.toString('utf8');
	if (/^(?:multipart\/|application\/octet-stream|audio\/|video\/|image\/)/iu.test(contentType ?? '')
		|| !Buffer.from(text).equals(bytes)) return { bodyBase64: bytes.toString('base64'), bodyBytes };
	try {
		const parsed: unknown = JSON.parse(text);
		return { body: parsed, ...(JSON.stringify(parsed) !== text && { bodyText: text }), bodyBytes };
	} catch { return { bodyText: text, bodyBytes }; }
}

export type TransmissionEvent = Pick<Extract<ConversationAudit, { kind: 'transmission' }>, 'phase' | 'status' | 'providerRequestId' | 'message' | 'code'>;
export type TransmissionObserver = (event: TransmissionEvent) => Promise<void> | undefined;

export function providerRequestId(headers: Record<string, string>): string | undefined {
	const lower = Object.fromEntries(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]));
	return lower['x-request-id'] ?? lower['request-id'] ?? lower['x-amzn-requestid'] ?? lower['x-amzn-request-id'] ?? lower['x-tt-logid'];
}

export interface OutgoingRequest {
	providerId: string;
	model: string;
	api: string;
	baseUrl: string;
	address: string;
	method: string;
	headers: Record<string, string>;
	body?: unknown;
	policy?: 'bedrock-sdk';
	source: ModelRequestSnapshot['source'];
}

/** 把一次实际发送的完整内容交回会话记录；没有归属上下文时（媒体、MCP 等）不记录。 */
export async function captureRequest(capture: RequestCapture | undefined, info: OutgoingRequest) {
	if (!capture) return;
	const send = capture.sends ?? 0;
	capture.sends = send + 1;
	capture.response = undefined;
	const previous = capture.lastOutcome;
	const scheduled = capture.retryScheduled;
	const headers = diagnosticHeaders(info.headers);
	const contentType = Object.entries(headers).find(([name]) => name.toLowerCase() === 'content-type')?.[1];
	await capture.record({
		taskId: capture.taskId, requestId: capture.requestId, attempt: capture.attempt, send, at: Date.now(), delivery: 'prepared',
		providerId: info.providerId, model: info.model, api: info.api, baseUrl: diagnosticAddress(info.baseUrl),
		address: diagnosticAddress(info.address), method: info.method, source: info.source,
		headers, approvalId: capture.approvalId, contextCompactionId: capture.contextCompactionId, media: capture.media, inputs: capture.inputs?.map((source) => ({ ...source })), ...readBody(info.body, contentType),
	});
	if (capture.sources?.length) await capture.audit?.({
		kind: 'prompt-sources', requestId: capture.requestId, send, at: Date.now(), sections: capture.sources,
	});
	const observe: TransmissionObserver = async (event) => {
		const at = Date.now();
		if (event.phase === 'response') capture.response = { status: event.status, providerRequestId: event.providerRequestId };
		if (event.phase === 'response' || event.phase === 'error') {
			capture.lastOutcome = { send, at, status: event.status ?? capture.response?.status,
				providerRequestId: event.providerRequestId ?? capture.response?.providerRequestId,
				message: event.message, code: event.code, failed: event.phase === 'error' };
		}
		if (event.phase === 'dispatched') {
			capture.lastDispatch = { send, observe };
			await capture.onDispatch?.(info.address, send);
			if (capture.retryScheduled === scheduled) delete capture.retryScheduled;
			const predecessor = scheduled?.previousSend ?? previous?.send;
			if (predecessor !== undefined && predecessor < send && (scheduled || (previous && (previous.failed || (previous.status ?? 0) >= 400)))) {
				await capture.audit?.({ kind: 'sdk-retry', policy: info.policy ?? 'provider-sdk', requestId: capture.requestId,
					attempt: capture.attempt, at, previousSend: predecessor, send,
					elapsedMs: Math.max(0, at - (scheduled?.at ?? previous?.at ?? at)), plannedMs: scheduled?.plannedMs,
					limit: scheduled?.limit ?? (info.policy === 'bedrock-sdk' ? undefined : capture.maxRetries),
					reason: scheduled?.reason ?? (previous?.failed ? 'transport-error' : 'http-error'),
					status: scheduled?.status ?? previous?.status, providerRequestId: previous?.providerRequestId,
					code: scheduled?.code ?? previous?.code, message: scheduled?.message ?? previous?.message });
			}
		}
		await capture.audit?.({ kind: 'transmission', requestId: capture.requestId, attempt: capture.attempt, send, at, ...event });
	};
	return observe;
}

/** 从 fetch 入参取出真正要发出去的头与正文。 */
export async function outgoingOf(input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<{ method: string; headers: Record<string, string>; body: unknown }> {
	const request = input instanceof Request ? input : undefined;
	const headers: Record<string, string> = {};
	new Headers(init?.headers ?? request?.headers).forEach((value, key) => { headers[key] = value; });
	const body = init?.body ?? (request?.body ? await request.clone().arrayBuffer() : undefined);
	return { method: init?.method ?? request?.method ?? 'GET', headers, body };
}
/** 收到响应头时回填真实状态与服务商请求号，供失败记录引用。 */
export function noteResponse(capture: RequestCapture | undefined, status: number, headers: Record<string, string>): void {
	if (!capture) return;
	const id = providerRequestId(headers);
	capture.response = { status, ...(id && { providerRequestId: id }) };
}

import { Buffer, isUtf8 } from 'node:buffer';
import { toUSVString } from 'node:util';
import type { RequestCapture } from './diagnostics';
import type { ConversationAudit, ModelRequestSnapshot } from '../types';
import { ContextOverflowError, RetryableModelError } from '../types';

const ERROR_CATEGORIES: Record<number, string> = {
	400: 'invalid-request',
	401: 'authentication',
	403: 'permission',
	404: 'not-found',
	408: 'timeout',
	409: 'conflict',
	413: 'payload-too-large',
	429: 'rate-limit',
};

function statusFromError(error: unknown, fallback?: number): number | undefined {
	if (fallback !== undefined && Number.isInteger(fallback) && fallback >= 100 && fallback <= 599) return fallback;
	if (error && typeof error === 'object') {
		const value = error as { status?: unknown; statusCode?: unknown; $metadata?: { httpStatusCode?: unknown } };
		for (const candidate of [value.status, value.statusCode, value.$metadata?.httpStatusCode]) {
			if (typeof candidate === 'number' && Number.isInteger(candidate) && candidate >= 100 && candidate <= 599) return candidate;
		}
	}
	if (!(error instanceof Error)) return undefined;
	const match = /(?:^|\s|HTTP\s*)([45]\d{2})(?=\s|:|$)/iu.exec(error.message ?? '');
	return match ? Number(match[1]) : undefined;
}

function errorCategory(status: number | undefined, message: string): string {
	if (status !== undefined) {
		if (ERROR_CATEGORIES[status]) return ERROR_CATEGORIES[status];
		if (status >= 500) return 'server-error';
		if (status >= 400) return 'client-error';
	}
	if (/timeout|timed out/iu.test(message)) return 'timeout';
	if (/abort|cancel/iu.test(message)) return 'cancelled';
	if (/fetch failed|network|econn|enotfound|socket|connection/iu.test(message)) return 'network-error';
	return 'request-failed';
}

/** 含本地证据的请求遇到提供方错误时，只保留可用状态码与原因分类，不转发可能回显的正文。 */
export function redactModelErrorMessage(message: string, status?: number): string {
	const httpStatus = statusFromError(new Error(message), status);
	const category = errorCategory(httpStatus, message);
	return httpStatus === undefined
		? `模型服务请求失败（${category}）。`
		: `模型服务请求失败（HTTP ${httpStatus}，${category}）。`;
}

/** 脱敏错误并尽量保留原有错误类别，供重试/溢出处理继续按类型判断；无 HTTP 状态码的传输异常同样默认脱敏。 */
export function redactModelError(error: unknown, status?: number): Error {
	const original = error instanceof Error ? error : new Error(String(error));
	// 本地访问复核错误本身不含提供方正文，必须保持原类型供访问重试识别（类未自定义 name，同时核对构造名）。
	const originalClassName = original.constructor?.name ?? '';
	if (original.name === 'SkillAccessChangedError' || originalClassName === 'SkillAccessChangedError'
		|| original.name === 'SkillSteeringError' || originalClassName === 'SkillSteeringError') return original;
	const httpStatus = statusFromError(original, status);
	const message = redactModelErrorMessage(original.message, httpStatus);
	let next: Error;
	if (original instanceof ContextOverflowError || original.name === 'ContextOverflowError') {
		next = new ContextOverflowError(message, (original as ContextOverflowError).limits);
	} else if (original instanceof RetryableModelError || original.name === 'RetryableModelError') {
		next = new RetryableModelError(message);
	} else {
		next = new Error(message);
		next.name = original.name;
	}
	const rawCode = (original as Error & { code?: unknown }).code;
	if (typeof rawCode === 'string') (next as Error & { code?: string }).code = rawCode;
	return next;
}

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

type SnapshotBody = Pick<ModelRequestSnapshot, 'body' | 'bodyText' | 'bodyBase64' | 'bodyBytes'>;

function textBody(text: string, bodyBytes = Buffer.byteLength(text)): SnapshotBody {
	try {
		const parsed: unknown = JSON.parse(text);
		return { body: parsed, ...(JSON.stringify(parsed) !== text && { bodyText: text }), bodyBytes };
	} catch { return { bodyText: text, bodyBytes }; }
}

function readBody(body: unknown, contentType?: string): SnapshotBody {
	const binary = /^(?:multipart\/|application\/octet-stream|audio\/|video\/|image\/)/iu.test(contentType ?? '');
	// 与传输时的 UTF-8 编码一样替换孤立代理项，合法字符串无需编码、解码再解析。
	if (typeof body === 'string' && !binary) return textBody(toUSVString(body));
	const bytes = typeof body === 'string' ? Buffer.from(body)
		: Buffer.isBuffer(body) ? body
		: body instanceof ArrayBuffer ? Buffer.from(body)
		: ArrayBuffer.isView(body) ? Buffer.from(body.buffer, body.byteOffset, body.byteLength)
		: undefined;
	if (!bytes) {
		if (body === undefined || body === null) return { bodyBytes: 0 };
		throw new Error('当前请求体无法无损记录。');
	}
	if (binary || !isUtf8(bytes)) return { bodyBase64: bytes.toString('base64'), bodyBytes: bytes.length };
	return textBody(bytes.toString('utf8'), bytes.length);
}

export type TransmissionEvent = Pick<Extract<ConversationAudit, { kind: 'transmission' }>, 'phase' | 'status' | 'providerRequestId' | 'message' | 'code'>;
export type TransmissionObserver = (event: TransmissionEvent) => Promise<void> | undefined;

const requestIdHeaders = ['x-request-id', 'request-id', 'x-amzn-requestid', 'x-amzn-request-id', 'x-tt-logid'];

export function providerRequestId(headers: Record<string, string | string[] | undefined> | Headers): string | undefined {
	if (typeof headers.get === 'function') {
		for (const name of requestIdHeaders) {
			const value = headers.get(name);
			if (value !== null) return value;
		}
		return;
	}
	const fields = headers as Record<string, string | string[] | undefined>;
	let best = requestIdHeaders.length;
	let id: string | undefined;
	for (const name in fields) {
		if (!Object.prototype.hasOwnProperty.call(fields, name)) continue;
		const index = requestIdHeaders.indexOf(name.toLowerCase());
		if (index < 0 || index > best) continue;
		const value = fields[name];
		if (value === undefined) continue;
		best = index;
		id = Array.isArray(value) ? value.join(', ') : value;
	}
	return id;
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
	const snapshot: ModelRequestSnapshot = {
		taskId: capture.taskId, requestId: capture.requestId, attempt: capture.attempt, send, at: Date.now(), delivery: 'prepared',
		providerId: info.providerId, model: info.model, api: info.api, baseUrl: diagnosticAddress(info.baseUrl),
		address: diagnosticAddress(info.address), method: info.method, source: info.source,
		...(capture.retrievalTrace?.length && { retrievalTrace: capture.retrievalTrace }), ...(capture.memoryWrite && { memoryWrite: true }),
		...(capture.memoryTrace?.length && { memoryTrace: capture.memoryTrace }),
		headers, approvalId: capture.approvalId, contextCompactionId: capture.contextCompactionId, media: capture.media, inputs: capture.inputs?.map((source) => ({ ...source })), ...readBody(info.body, contentType),
	};
	// A request with live local evidence must not become a second permanent copy of that evidence.
	if (capture.containsLocalEvidence) {
		delete snapshot.body;
		delete snapshot.bodyBase64;
		snapshot.bodyText = '[Request body omitted because it includes local search excerpts.]';
	}
	const sources = capture.containsLocalEvidence ? undefined : capture.sources;
	const provenance = sources?.length && capture.audit ? {
		kind: 'prompt-sources' as const, requestId: capture.requestId, send, at: snapshot.at, sections: sources,
	} : undefined;
	// The payload and its provenance are both known before dispatch. Keep large snapshots separate.
	if (capture.groups && provenance && snapshot.bodyBytes <= 64 * 1024 && provenance.sections.length <= 32
		&& provenance.sections.reduce((n, section) => n + section.text.length, 0) <= 16_384) {
		await capture.groups.prepared(snapshot, provenance);
	} else {
		await capture.record(snapshot);
		if (provenance) await capture.audit?.({ ...provenance, at: Date.now() });
	}
	return transmissionObserver(capture, send, info.address, info.policy, previous, scheduled);
}

// 发送后的通知只带本次发送的归属信息。闭包不应再持有正文、请求头和已经交付的快照。
function transmissionObserver(capture: RequestCapture, send: number, address: string, policy: OutgoingRequest['policy'],
	previous: RequestCapture['lastOutcome'], scheduled: RequestCapture['retryScheduled']): TransmissionObserver {
	let response: RequestCapture['response'];
	const observe: TransmissionObserver = async (event) => {
		const at = Date.now();
		const current = send === (capture.sends ?? 0) - 1;
		if (event.phase === 'response') {
			response = { status: event.status, providerRequestId: event.providerRequestId };
			if (current) capture.response = response;
		}
		if (current && (event.phase === 'response' || event.phase === 'error')) {
			const message = event.message === undefined || !capture.containsLocalEvidence
				? event.message : redactModelErrorMessage(event.message, event.status ?? response?.status);
			capture.lastOutcome = { send, at, status: event.status ?? response?.status ?? capture.response?.status,
				providerRequestId: event.providerRequestId ?? response?.providerRequestId ?? capture.response?.providerRequestId,
				message, code: event.code, failed: event.phase === 'error' };
		}
		if (event.phase === 'dispatched') {
			if (!capture.lastDispatch || capture.lastDispatch.send < send) capture.lastDispatch = { send, observe };
			await capture.onDispatch?.(address, send);
			if (capture.retryScheduled === scheduled) delete capture.retryScheduled;
			const predecessor = scheduled?.previousSend ?? previous?.send;
			if (predecessor !== undefined && predecessor < send && (scheduled || (previous && (previous.failed || (previous.status ?? 0) >= 400)))) {
				const retryMessage = scheduled?.message ?? previous?.message;
				await capture.audit?.({ kind: 'sdk-retry', policy: policy ?? 'provider-sdk', requestId: capture.requestId,
					attempt: capture.attempt, at, previousSend: predecessor, send,
					elapsedMs: Math.max(0, at - (scheduled?.at ?? previous?.at ?? at)), plannedMs: scheduled?.plannedMs,
					limit: scheduled?.limit ?? (policy === 'bedrock-sdk' ? undefined : capture.maxRetries),
					reason: scheduled?.reason ?? (previous?.failed ? 'transport-error' : 'http-error'),
					status: scheduled?.status ?? previous?.status, providerRequestId: previous?.providerRequestId,
					code: scheduled?.code ?? previous?.code,
					message: retryMessage === undefined ? undefined
						: capture.containsLocalEvidence
							? redactModelErrorMessage(retryMessage, scheduled?.status ?? previous?.status)
							: retryMessage });
			}
		}
		const safeEvent = event.message !== undefined && capture.containsLocalEvidence
			? { ...event, message: redactModelErrorMessage(event.message, event.status) } : event;
		await capture.audit?.({ kind: 'transmission', requestId: capture.requestId, attempt: capture.attempt, send, at, ...safeEvent });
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

import { Buffer } from 'node:buffer';
import { requestCapture } from './diagnostics';
import type { ModelRequestSnapshot } from '../types';

/** 只记录诊断必需头。其余一律丢弃，避免把凭据写进会话记录。 */
const safeHeaders = new Set([
	'content-type', 'content-length', 'accept', 'accept-encoding', 'user-agent', 'host',
	'anthropic-version', 'anthropic-beta', 'openai-beta',
	'x-stainless-lang', 'x-stainless-package-version', 'x-stainless-os', 'x-stainless-arch',
	'x-stainless-runtime', 'x-stainless-runtime-version',
]);

export function diagnosticHeaders(headers: Record<string, string>): Record<string, string> {
	return Object.fromEntries(Object.entries(headers).filter(([name]) => safeHeaders.has(name.toLowerCase())));
}

function readBody(body: unknown): Pick<ModelRequestSnapshot, 'body' | 'bodyText' | 'bodyBytes'> {
	const text = typeof body === 'string' ? body
		: Buffer.isBuffer(body) ? body.toString('utf8')
		: body instanceof ArrayBuffer ? Buffer.from(body).toString('utf8')
		: ArrayBuffer.isView(body) ? Buffer.from(body.buffer, body.byteOffset, body.byteLength).toString('utf8')
		: undefined;
	// shortcut: 模型接口的正文都是字符串或字节；出现流式正文时改在读流处捕获。
	if (text === undefined) return { bodyBytes: 0 };
	const bodyBytes = Buffer.byteLength(text);
	try { return { body: JSON.parse(text) as unknown, bodyBytes }; } catch { return { bodyText: text, bodyBytes }; }
}

export interface OutgoingRequest {
	providerId: string;
	model: string;
	api: string;
	baseUrl: string;
	address: string;
	method: string;
	headers: Record<string, string>;
	body: unknown;
	source: ModelRequestSnapshot['source'];
}

/** 把一次实际发送的完整内容交回会话记录；没有归属上下文时（媒体、MCP 等）不记录。 */
export async function captureRequest(info: OutgoingRequest): Promise<void> {
	const capture = requestCapture.getStore();
	if (!capture) return;
	const send = capture.sends ?? 0;
	capture.sends = send + 1;
	capture.last = { providerId: info.providerId, model: info.model, api: info.api, baseUrl: info.baseUrl };
	await capture.record({
		taskId: capture.taskId, requestId: capture.requestId, attempt: capture.attempt, send, at: Date.now(),
		providerId: info.providerId, model: info.model, api: info.api, baseUrl: info.baseUrl,
		address: info.address, method: info.method, source: info.source,
		headers: diagnosticHeaders(info.headers), ...readBody(info.body),
	});
}

/** 从 fetch 入参取出真正要发出去的头与正文。 */
export async function outgoingOf(input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<{ method: string; headers: Record<string, string>; body: unknown }> {
	const request = input instanceof Request ? input : undefined;
	const headers: Record<string, string> = {};
	new Headers(init?.headers ?? request?.headers).forEach((value, key) => { headers[key] = value; });
	const body = init?.body ?? (request ? await request.clone().text() : undefined);
	return { method: init?.method ?? request?.method ?? 'GET', headers, body };
}
/** 收到响应头时回填真实状态与服务商请求号，供失败记录引用。 */
export function noteResponse(status: number, headers: Record<string, string>): void {
	const capture = requestCapture.getStore();
	if (!capture) return;
	const lower = Object.fromEntries(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]));
	const providerRequestId = lower['x-request-id'] ?? lower['request-id'] ?? lower['x-amzn-requestid'] ?? lower['x-amzn-request-id'];
	capture.response = { status, ...(providerRequestId && { providerRequestId }) };
}

/** 同域重定向会再发一次同样的正文；每一次实际发送都单独留证。 */
export async function captureRedirect(info: { address: string; method: string; headers: Record<string, string>; body: unknown }): Promise<void> {
	const capture = requestCapture.getStore();
	if (!capture?.last) return;
	const send = capture.sends ?? 0;
	capture.sends = send + 1;
	await capture.record({
		taskId: capture.taskId, requestId: capture.requestId, attempt: capture.attempt, send, at: Date.now(),
		...capture.last, address: info.address, method: info.method, source: 'wire',
		headers: diagnosticHeaders(info.headers), ...readBody(info.body),
	});
}

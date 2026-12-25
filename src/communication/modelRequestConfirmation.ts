import { createHash } from 'node:crypto';
import type { RequestCapture } from './diagnostics';
import type { TransmissionObserver } from './requestSnapshot';
import { isSecureServiceUrl } from './serviceAddress';
import { redactModelErrorMessage } from './requestSnapshot';

const localPreSendRejectedErrors = new WeakSet<Error>();

export function markLocalPreSendRejected(error: Error): Error {
	localPreSendRejectedErrors.add(error);
	return error;
}

export function isLocalPreSendRejected(error: unknown): boolean {
	return error instanceof Error && localPreSendRejectedErrors.has(error);
}

type BeforeSend = (address: string, destinationFingerprint?: string, routeFingerprint?: string, search?: string) => Promise<void>;

export interface ModelRequestConfirmation {
	beforeSend?: BeforeSend;
	onSend?: (address: string) => Promise<void>;
	expectedBase?: URL;
	controller: AbortController;
	failure?: Error;
	capture?: RequestCapture;
	observeBedrock?: (request: { address: string; method: string; headers: Record<string, string>; body: unknown }) => Promise<TransmissionObserver | undefined>;
}

const requestConfirmations = new WeakMap<AbortSignal, ModelRequestConfirmation>();
const approvedAddresses = new WeakMap<BeforeSend, Map<string, string>>();

export async function confirmModelRequest(url: URL, confirmation: ModelRequestConfirmation): Promise<void> {
	if (!isSecureServiceUrl(url)) throw markLocalPreSendRejected(new Error('远程模型请求必须使用 HTTPS。'));
	if (confirmation.failure) throw confirmation.failure;
	const { beforeSend, controller, expectedBase } = confirmation;
	const abortedBeforeCheck = controller.signal.aborted;
	controller.signal.throwIfAborted();
	const address = url.origin + url.pathname;
	try {
		if (expectedBase && (url.origin !== expectedBase.origin || (url.pathname !== expectedBase.pathname
			&& !url.pathname.startsWith(expectedBase.pathname.replace(/\/+$/u, '') + '/')))) {
			throw markLocalPreSendRejected(new Error('模型请求偏离了配置的接收地址，请核对连接。'));
		}
		if (!beforeSend) return await confirmation.onSend?.(address);
		let approved = approvedAddresses.get(beforeSend);
		if (!approved) {
			approved = new Map();
			approvedAddresses.set(beforeSend, approved);
		}
		const fingerprint = createHash('sha256').update(address + url.search).digest('hex');
		if (approved.has(address) && approved.get(address) !== fingerprint) {
			throw markLocalPreSendRejected(new Error('续做请求的地址参数已变更，请重新确认后再试。'));
		}
		approved.set(address, fingerprint);
		const routeFingerprint = createHash('sha256').update(address).digest('hex');
		await beforeSend(address, fingerprint, routeFingerprint, url.search);
		controller.signal.throwIfAborted();
		await confirmation.onSend?.(address);
	} catch (error) {
		const failure = error instanceof Error ? error : new Error(String(error));
		if (!abortedBeforeCheck && !controller.signal.aborted && failure.name !== 'AbortError' && failure.name !== 'DeepCancel' && failure.name !== 'DeepTimeout') {
			markLocalPreSendRejected(failure);
		}
		confirmation.failure = failure;
		controller.abort(confirmation.failure);
		throw confirmation.failure;
	}
}

interface BedrockRequest {
	protocol: string;
	hostname: string;
	port?: number;
	path: string;
	query?: Record<string, string | string[] | null>;
	method?: string;
	headers?: Record<string, string>;
	body?: unknown;
}

/** SDK 的序列化和重试阶段通过同一个 AbortSignal 继承请求归属。 */
export function bindRequestConfirmation(confirmation: ModelRequestConfirmation): void {
	requestConfirmations.set(confirmation.controller.signal, confirmation);
}

export function releaseRequestConfirmation(signal: AbortSignal) {
	requestConfirmations.delete(signal);
}

/** 留下 SDK 选择的延迟和重试依据，即使在等待中取消。 */
export async function recordSdkRetry(signal: AbortSignal | undefined, retryIndex: number, limit: number, plannedMs: number,
	error: unknown, httpStatus?: number) {
	const capture = signal && requestConfirmations.get(signal)?.capture;
	if (!capture?.audit) return;
	const details = error && typeof error === 'object' ? error as { status?: unknown; code?: unknown; name?: unknown; message?: unknown } : undefined;
	const status = httpStatus ?? (typeof details?.status === 'number' && Number.isSafeInteger(details.status) ? details.status : undefined);
	const last = capture.lastOutcome;
	const receipt: NonNullable<RequestCapture['retryScheduled']> = {
		kind: 'sdk-retry-scheduled', at: Date.now(), requestId: capture.requestId, attempt: capture.attempt,
		previousSend: last?.send ?? capture.lastDispatch?.send, retryIndex, limit, plannedMs,
		reason: status !== undefined ? 'http-error' : last?.failed ? 'transport-error' : 'provider-response',
		status, code: typeof details?.code === 'string' ? details.code : typeof details?.name === 'string' ? details.name : undefined,
		message: (() => {
			const raw = typeof error === 'string' ? error : typeof details?.message === 'string' ? details.message : undefined;
			return raw !== undefined && capture.containsLocalEvidence ? redactModelErrorMessage(raw, status) : raw;
		})(),
	};
	capture.retryScheduled = receipt;
	await capture.audit(receipt);
}

/** AWS 客户端已经完成地址解析，读取即将提交给它的请求。 */
export async function confirmBedrockRequest(request: BedrockRequest, signal: AbortSignal | undefined) {
	const confirmation = signal && requestConfirmations.get(signal);
	if (!confirmation) throw new Error('无法核对 Bedrock 请求的接收地址，请重试。');
	const { protocol, hostname, port, path, query } = request;
	const url = new URL(`${protocol}//${hostname}${port === undefined ? '' : `:${port}`}${path}`);
	for (const key of Object.keys(query ?? {}).sort()) {
		const values = query?.[key];
		for (const value of Array.isArray(values) ? values : [values ?? '']) url.searchParams.append(key, value);
	}
	await confirmModelRequest(url, confirmation);
	const observe = await confirmation.observeBedrock?.({ address: url.toString(), method: request.method ?? 'POST',
		headers: request.headers ?? {}, body: request.body });
	if (confirmation.controller.signal.aborted) await observe?.({ phase: 'cancelled' });
	confirmation.controller.signal.throwIfAborted();
	return observe;
}

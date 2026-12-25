import { providerRequestId } from './requestSnapshot';
import type { TransmissionEvent, TransmissionObserver } from './requestSnapshot';
import type { Agent, ClientRequest, IncomingMessage } from 'node:http';
import type { LookupFunction, Socket } from 'node:net';
import { clearTimeout, setTimeout } from 'node:timers';
import { diagnostics } from './diagnostics';
import { toLogEntry } from './events';
import type { NodeFetchObserver } from './events';
import { confirmModelRequest } from './modelRequestConfirmation';
import type { ModelRequestConfirmation } from './modelRequestConfirmation';
import { nodeRequire } from './nodeRequire';
import { bridgeResponse } from './nodeResponse';
import { getProxyAgentWithStatus } from './proxy';
import type { ProxyAgentResolver, ProxySource } from './proxy';
import { DEFAULT_TIMEOUTS, timeoutError } from './timeouts';
import type { NetworkTimeouts } from './timeouts';

export interface DiagnosticRequestInit extends RequestInit {
	diagnosticOwner?: string;
	beforeDispatch?: () => void;
	onDispatched?: () => void;
}
export interface WireRequest {
	address: string;
	method: string;
	headers: Record<string, string>;
	body?: Buffer;
}
interface NodeFetchOptions {
	timeouts?: Partial<NetworkTimeouts>;
	observer?: NodeFetchObserver;
	lookup?: LookupFunction;
}

function ignoreLateError() { /* 请求已经结束。 */ }

function abortReason(signal: AbortSignal): Error {
	return signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason ?? 'Aborted'));
}

export type ObserveWire = (request: WireRequest) => Promise<TransmissionObserver | void>;

export function createNodeFetch(
	getAgent: ProxyAgentResolver = getProxyAgentWithStatus,
	options: NodeFetchOptions = {},
) {
	const timeouts = { ...DEFAULT_TIMEOUTS, ...options.timeouts };
	let nextRequestId = 0;

	return async (input: Parameters<typeof fetch>[0], init?: DiagnosticRequestInit, confirm?: (url: URL) => Promise<void>, onWire?: ObserveWire) => {
		const request = new Request(input, init);
		const { signal, redirect: redirectMode } = request;
		const owner = init?.diagnosticOwner;
		signal.throwIfAborted();
		const initialUrl = new URL(request.url);
		if (!['http:', 'https:'].includes(initialUrl.protocol)) {
			throw new TypeError(`Unsupported URL protocol: ${initialUrl.protocol}`);
		}
		const body = request.body ? Buffer.from(await request.arrayBuffer()) : undefined;
		const initialHeaders: Record<string, string> = {};
		request.headers.forEach((value, key) => { initialHeaders[key] = value; });
		const requestId = `scribe-${Date.now()}-${++nextRequestId}`;
		const emit = (event: Parameters<NodeFetchObserver>[0]) => options.observer?.(event, owner);
		const origin = initialUrl.origin;
		const path = initialUrl.pathname;

		const send = async (
			url: URL,
			method: string,
			headers: Record<string, string>,
			requestBody: Buffer | undefined,
			redirects: number,
		): Promise<Response> => {
			signal.throwIfAborted();
			await confirm?.(url);
			signal.throwIfAborted();
			const resolution = await getAgent(url);
			let agent: Agent | undefined;
			let proxySource: ProxySource = 'direct';
			if (resolution && 'source' in resolution) {
				agent = resolution.agent;
				proxySource = resolution.source;
			} else {
				agent = resolution;
				if (agent) proxySource = 'configured';
			}
			signal.throwIfAborted();
			const http = nodeRequire('node:http') as typeof import('node:http');
			const https = nodeRequire('node:https') as typeof import('node:https');
			const requestHeaders: Record<string, string> = { ...headers, 'accept-encoding': 'gzip, deflate, br' };
			if (requestBody) requestHeaders['content-length'] = String(requestBody.byteLength);
			const observe = await onWire?.({ address: url.toString(), method, headers: requestHeaders, body: requestBody });
			try {
				signal.throwIfAborted();
				init?.beforeDispatch?.();
			} catch (error) {
				await observe?.({ phase: 'cancelled', message: signal.aborted ? abortReason(signal).message : '发送前授权已变化。' });
				throw error;
			}

			return new Promise<Response>((resolve, reject) => {
				emit({ requestId, method, origin, path, phase: 'connecting', proxy: proxySource, at: Date.now() });
				const req: ClientRequest = (url.protocol === 'https:' ? https : http).request(url, {
					method,
					headers: requestHeaders,
					agent,
					...(options.lookup && !agent && { lookup: options.lookup, agent: false }),
				});
				let timer: ReturnType<typeof setTimeout> | undefined;
				let interruptBody: ((error: Error) => void) | undefined;
				let responded = false;
				let closed = false;
				let connecting: Socket | undefined;
				const connected = url.protocol === 'https:' ? 'secureConnect' : 'connect';
				const firstByte = () => {
					connecting = undefined;
					if (!closed && !responded) arm('first-byte', timeouts.firstByteMs);
				};
				let audit = Promise.resolve();
				const note = (event: TransmissionEvent) => {
					audit = audit.then(() => observe?.(event));
					void audit.catch((error: unknown) => interrupt(error instanceof Error ? error : new Error(String(error))));
					return audit;
				};
				const clearTimer = () => {
					if (timer) clearTimeout(timer);
					timer = undefined;
				};
				const arm = (kind: 'connect' | 'first-byte' | 'stream-idle', ms: number) => {
					clearTimer();
					if (ms <= 0) return;
					timer = setTimeout(() => interrupt(timeoutError(kind, ms)), ms);
				};
				const interrupt = (error: Error) => {
					if (closed) return;
					if (interruptBody) interruptBody(error);
					else req.destroy(error);
				};
				const onAbort = () => interrupt(abortReason(signal));
				const cleanup = () => {
					if (closed) return;
					closed = true;
					clearTimer();
					connecting?.removeListener(connected, firstByte);
					connecting = undefined;
					interruptBody = undefined;
					requestBody = undefined;
					signal.removeEventListener('abort', onAbort);
					req.removeListener('finish', dispatched);
					req.removeListener('socket', onSocket);
					req.removeListener('response', respond);
					req.removeListener('error', requestFailed);
					// destroy(error) 可能已排队。迟到的错误不再引用本次请求，也不重复提交回执。
					req.on('error', ignoreLateError);
				};
				let failed = false;
				const fail = (error: unknown) => {
					if (failed) return;
					failed = true;
					cleanup();
					const message = error instanceof Error ? error.message : String(error);
					const code = error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : undefined;
					const written = note({ phase: signal.aborted ? 'cancelled' : 'error', message, code });
					emit({
						requestId, method, origin, path, phase: 'error', proxy: proxySource, at: Date.now(),
						error: error instanceof Error ? error.message : String(error),
					});
					if (!responded) {
						const reason = signal.aborted
							? abortReason(signal)
							: error instanceof Error ? error : new Error(String(error));
						void written.then(() => reject(reason), reject);
					}
				};

				const requestFailed = (error: Error) => {
					if (interruptBody) interruptBody(error);
					else fail(error);
				};
				const dispatched = () => {
					if (failed) return;
					init?.onDispatched?.();
					void note({ phase: 'dispatched' });
				};
				const onSocket = (socket: Socket) => {
					if (closed) return;
					if (!socket.connecting) { firstByte(); return; }
					connecting = socket;
					socket.once(connected, firstByte);
				};
				const respond = (response: IncomingMessage) => {
					if (closed) { response.destroy(); return; }
					const status = response.statusCode ?? 500;
					const received = note({ phase: 'response', status, providerRequestId: providerRequestId(response.headers) });
					const location = response.headers.location;
					const redirect = [301, 302, 303, 307, 308].includes(status) && location;
					if (redirect && redirectMode !== 'manual') {
						response.on('error', ignoreLateError);
						response.resume();
						if (redirectMode === 'error') {
							fail(new Error('Redirect rejected by request settings.'));
							return;
						}
						if (redirects >= 20) {
							fail(new Error('Too many redirects'));
							return;
						}
						let nextUrl: URL;
						try {
							nextUrl = new URL(location, url);
						} catch {
							fail(new TypeError('Invalid redirect URL.'));
							return;
						}
						// 认证信息可能在任意请求头里，保留方法的转址也会重发正文。
						if (nextUrl.protocol !== initialUrl.protocol || nextUrl.origin !== origin) {
							fail(new Error('Cross-origin redirect blocked. Configure the final service URL directly.'));
							return;
						}
						const nextMethod = status === 303 || ((status === 301 || status === 302) && method === 'POST')
							? 'GET'
							: method;
						const nextHeaders = { ...requestHeaders };
						if (nextMethod === 'GET') {
							delete nextHeaders['content-length'];
							delete nextHeaders['content-type'];
						}
						const nextBody = nextMethod === 'GET' ? undefined : requestBody;
						cleanup();
						void note({ phase: 'ended', status }).then(() => send(nextUrl, nextMethod, nextHeaders, nextBody, redirects + 1)).then(resolve, reject);
						return;
					}
					if (status < 200 || status > 599) {
						response.on('error', ignoreLateError);
						response.resume();
						fail(new Error('HTTP upgrade responses are not supported by fetch'));
						return;
					}

					requestBody = undefined;
					emit({ requestId, method, origin, path, phase: 'streaming', proxy: proxySource, at: Date.now(), status });
					arm('stream-idle', timeouts.streamIdleMs);
					let result: Response;
					try {
						result = bridgeResponse(response, {
							request: req,
							signal,
							cleanup,
							onData: () => arm('stream-idle', timeouts.streamIdleMs),
							onDone: () => {
								void note({ phase: 'ended', status });
								emit({ requestId, method, origin, path, phase: 'done', proxy: proxySource, at: Date.now(), status });
							},
							onError: fail,
							onInterrupt: stop => { interruptBody = stop; },
						});
						responded = true;
					} catch (error) {
						response.on('error', ignoreLateError);
						response.destroy();
						fail(error);
						return;
					}
					void received.then(() => resolve(result), (error: unknown) => {
						void result.body?.cancel().catch(() => {});
						reject(error instanceof Error ? error : new Error(String(error)));
					});
				};
				signal.addEventListener('abort', onAbort, { once: true });
				req.once('finish', dispatched);
				req.once('socket', onSocket);
				req.on('error', requestFailed);
				req.once('response', respond);
				arm('connect', timeouts.connectMs);
				try {
					if (signal.aborted) onAbort();
					else req.end(requestBody);
				} catch (error) {
					req.destroy();
					fail(error);
				}
			});
		};

		return send(initialUrl, request.method, initialHeaders, body, 0);
	};
}

const fetchWithOptionalConfirmation = createNodeFetch(getProxyAgentWithStatus, {
	observer: (event, owner) => diagnostics.record(toLogEntry(event), owner),
});

export const nodeFetch: typeof fetch = fetchWithOptionalConfirmation;
export const modelNodeFetch = (input: Parameters<typeof fetch>[0], init: DiagnosticRequestInit, confirmation: ModelRequestConfirmation,
	onWire?: ObserveWire) =>
	fetchWithOptionalConfirmation(input, init, (url) => confirmModelRequest(url, confirmation), onWire);

/** Carries the owner across native fetch, timers and SDK promise callbacks. */
export function diagnosticFetch<Extra extends unknown[]>(
	fetcher: (input: Parameters<typeof fetch>[0], init?: RequestInit, ...extra: Extra) => Promise<Response>,
	owner: string | undefined, beforeDispatch?: () => void,
): (input: Parameters<typeof fetch>[0], init?: RequestInit, ...extra: Extra) => Promise<Response> {
	if (!owner && !beforeDispatch) return fetcher;
	return (input, init, ...extra) => {
		const scoped: DiagnosticRequestInit = { ...init, diagnosticOwner: owner, ...(beforeDispatch && { beforeDispatch }) };
		return fetcher(input, scoped, ...extra);
	};
}

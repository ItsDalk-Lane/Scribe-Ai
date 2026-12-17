import type { ClientRequest, IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { nodeRequire } from './nodeRequire';

const NULL_BODY = new Set([204, 205, 304]);

interface ResponseBridgeOptions {
	request: ClientRequest;
	signal: AbortSignal;
	cleanup: () => void;
	onData: () => void;
	onDone: () => void;
	onError: (error: unknown) => void;
	onInterrupt?: (stop: (error: Error) => void) => void;
}

function ignoreLateError() { /* 提前取消后的底层错误不能再次结束响应。 */ }

function decodeResponse(response: IncomingMessage): IncomingMessage | Duplex {
	const encoding = String(response.headers['content-encoding'] ?? '').toLowerCase();
	if (!['gzip', 'br', 'deflate'].includes(encoding)) return response;
	const zlib = nodeRequire('node:zlib') as typeof import('node:zlib');
	const decoder = encoding === 'gzip'
		? zlib.createGunzip()
		: encoding === 'br'
			? zlib.createBrotliDecompress()
			: zlib.createInflate();
	return decoder;
}

export function bridgeResponse(
	response: IncomingMessage,
	options: ResponseBridgeOptions,
): Response {
	const { request, signal, cleanup, onData, onDone, onError } = options;
	const status = response.statusCode ?? 500;
	const headers = new Headers();
	for (const [key, value] of Object.entries(response.headers)) {
		if (key === 'content-encoding' || key === 'content-length') continue;
		for (const item of Array.isArray(value) ? value : [value ?? '']) headers.append(key, item);
	}

	if (NULL_BODY.has(status)) {
		const result = new Response(null, { status, statusText: response.statusMessage, headers });
		response.on('error', ignoreLateError);
		response.resume();
		cleanup();
		onDone();
		return result;
	}

	const source = decodeResponse(response);
	let done = false;
	let controller: ReadableStreamDefaultController<Uint8Array>;
	function finish() {
		if (done) return false;
		done = true;
		source.removeListener('data', data);
		source.removeListener('end', end);
		source.removeListener('error', fail);
		source.removeListener('close', close);
		if ('write' in source) {
			response.removeListener('error', fail);
			response.removeListener('aborted', close);
			response.removeListener('close', upstreamClosed);
			response.unpipe(source);
		}
		cleanup();
		return true;
	}
	function data(chunk: Buffer) {
		if (done) return;
		onData();
		// 池化缓冲必须复制，不能把同一底层缓冲里的其他请求交给消费者。
		controller.enqueue(chunk.byteOffset === 0 && chunk.byteLength === chunk.buffer.byteLength
			? new Uint8Array(chunk.buffer) : new Uint8Array(chunk));
		if ((controller.desiredSize ?? 1) <= 0) source.pause();
	}
	function end() {
		if (!finish()) return;
		onDone();
		controller.close();
	}
	function destroy() {
		response.on('error', ignoreLateError);
		if (source !== response) {
			source.on('error', ignoreLateError);
			source.destroy();
		}
		response.destroy();
		request.destroy();
	}
	function fail(error: Error) {
		if (!finish()) return;
		destroy();
		onError(error);
		controller.error(signal.aborted ? signal.reason : error);
	}
	function upstreamClosed() {
		if (!response.complete && !response.readableEnded) close();
	}
	function close() {
		if (!done) fail(new Error('模型响应在读取完成前关闭。'));
	}
	const body = new ReadableStream<Uint8Array>({
		start(stream) {
			controller = stream;
			source.once('error', fail);
			source.once('end', end);
			source.once('close', close);
			source.on('data', data);
			// HTTP 已读完时解压器仍可能因下游暂停而持有数据。中止必须能直接结束这条流。
			options.onInterrupt?.(fail);
			if ('write' in source) {
				response.once('error', fail);
				response.once('aborted', close);
				response.once('close', upstreamClosed);
				response.pipe(source);
			}
		},
		pull() {
			if (!done) source.resume();
		},
		cancel() {
			if (!finish()) return;
			destroy();
			onDone();
		},
	});
	try {
		return new Response(body, { status, statusText: response.statusMessage, headers });
	} catch (error) {
		if (finish()) destroy();
		throw error;
	}
}

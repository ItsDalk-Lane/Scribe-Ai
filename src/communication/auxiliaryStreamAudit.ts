import type { ModelStream, StreamBatch, StreamDelta } from '../types';
import type { RequestCapture } from './diagnostics';
import { sanitizeAssistantAudit, sanitizeMemoryToolInput } from '../orchestration/memoryV2/sanitize';

export async function recordAuxiliaryStream(source: ModelStream, capture: RequestCapture, startedAt: number, signal?: AbortSignal) {
	const started = new Set<string>();
	let firstDeltaMs: number | undefined;
	let stopReason: StreamBatch['end'];
	const write = capture.stream;
	if (!write) return;
	const proof = new Set<number>();
	const fragment = async (at: number, kind: StreamDelta['kind'], contentIndex: number, text: string, fallback = false) => {
		const dispatch = capture.lastDispatch;
		const send = dispatch?.send;
		const key = (send ?? '') + ':' + kind + ':' + contentIndex;
		if (!text || (fallback && started.has(key))) return;
		started.add(key);
		firstDeltaMs ??= Math.max(0, at - startedAt);
		if (dispatch && !proof.has(dispatch.send)) {
			proof.add(dispatch.send);
			await dispatch.observe({ phase: 'model-output' });
		}
		await write({ requestId: capture.requestId, attempt: capture.attempt, channel: 'auxiliary',
			at, ...(send !== undefined && { send }), deltas: [{ kind, contentIndex, text, dt: 0 }] });
	};
	try {
		for await (const event of source) {
			const at = Date.now();
			switch (event.type) {
				case 'text_delta': await fragment(at, 'text', event.contentIndex, event.delta); break;
				case 'text_end': await fragment(at, 'text', event.contentIndex, event.content, true); break;
				case 'thinking_delta':
				case 'thinking_end':
					await fragment(at, 'thinking', event.contentIndex, event.type === 'thinking_delta' ? event.delta : event.content, event.type === 'thinking_end');
					break;
				// 增量没有可靠的工具名，等结束事件核验参数后再记一次。断流时省略不完整参数。
				case 'toolcall_delta': break;
				case 'toolcall_end': await fragment(at, 'tool-input', event.contentIndex, JSON.stringify(sanitizeMemoryToolInput(event.call.name, event.call.input)), true); break;
				case 'done':
					stopReason = { at, outcome: 'ok', stopReason: event.reason, rawStopReason: event.rawStopReason, firstDeltaMs };
					break;
				case 'error':
					stopReason = { at, outcome: event.reason === 'aborted' ? 'aborted' : 'error', rawStopReason: event.reason, firstDeltaMs };
					await capture.audit?.({ kind: 'auxiliary-output', requestId: capture.requestId, at, raw: sanitizeAssistantAudit(event.reply) });
					break;
			}
		}
	} finally {
		const send = capture.lastDispatch?.send;
		await write({ requestId: capture.requestId, attempt: capture.attempt, channel: 'auxiliary', at: Date.now(),
			...(send !== undefined && { send }), deltas: [], end: stopReason ?? { at: Date.now(), outcome: signal?.aborted ? 'aborted' : 'error', firstDeltaMs } });
	}
}

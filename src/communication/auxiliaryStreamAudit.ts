import type { ModelStream, StopReason, StreamBatch, StreamDelta } from '../types';
import type { RequestCapture } from './diagnostics';

export async function recordAuxiliaryStream(source: ModelStream, capture: RequestCapture, startedAt: number, signal?: AbortSignal) {
	const started = new Set<string>();
	let firstDeltaMs: number | undefined;
	let stopReason: StreamBatch['end'];
	const write = capture.stream;
	if (!write) return;
	const proof = new Set<number>();
	try {
		for await (const event of source) {
			const at = Date.now();
			const send = capture.lastDispatch?.send;
			const fragment = async (kind: StreamDelta['kind'], contentIndex: number, text: string, fallback = false) => {
				const key = `${kind}:${contentIndex}`;
				if (!text || (fallback && started.has(key))) return;
				started.add(key);
				firstDeltaMs ??= Math.max(0, at - startedAt);
				if (send !== undefined && !proof.has(send)) {
					proof.add(send);
					await capture.lastDispatch?.observe({ phase: 'model-output' });
				}
				await write({ requestId: capture.requestId, attempt: capture.attempt, channel: 'auxiliary',
					at, ...(send !== undefined && { send }), deltas: [{ kind, contentIndex, text, dt: 0 }] });
			};
			switch (event.type) {
				case 'text_delta': await fragment('text', event.contentIndex, event.delta); break;
				case 'text_end': await fragment('text', event.contentIndex, event.content, true); break;
				case 'thinking_delta':
				case 'thinking_end': {
					const block = event.partial.content[event.contentIndex];
					if (block?.type === 'thinking' && !block.redacted) await fragment('thinking', event.contentIndex,
						event.type === 'thinking_delta' ? event.delta : event.content, event.type === 'thinking_end');
					break;
				}
				case 'toolcall_delta': await fragment('tool-input', event.contentIndex, event.delta); break;
				case 'toolcall_end': await fragment('tool-input', event.contentIndex, JSON.stringify(event.toolCall.arguments), true); break;
				case 'done': {
					const reason: StopReason = event.reason === 'toolUse' ? 'tool-calls' : event.reason === 'length' ? 'limit' : 'end';
					stopReason = { at, outcome: 'ok', stopReason: reason, rawStopReason: event.reason, firstDeltaMs };
					break;
				}
				case 'error':
					stopReason = { at, outcome: event.reason === 'aborted' ? 'aborted' : 'error', rawStopReason: event.reason, firstDeltaMs };
					await capture.audit?.({ kind: 'auxiliary-output', requestId: capture.requestId, at, raw: event.error });
					break;
			}
		}
	} finally {
		const send = capture.lastDispatch?.send;
		await write({ requestId: capture.requestId, attempt: capture.attempt, channel: 'auxiliary', at: Date.now(),
			...(send !== undefined && { send }), deltas: [], end: stopReason ?? { at: Date.now(), outcome: signal?.aborted ? 'aborted' : 'error', firstDeltaMs } });
	}
}

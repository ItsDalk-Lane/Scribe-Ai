import type { ConversationEntry, Message, ModelRequestSnapshot, ModelUsageReceipt, StreamBatch } from '../../types';
import { recordedMessageUsage } from '../../communication/reportedUsage';
import { usageRecord } from './usageLedger';

export type TraceSource = 'main' | 'subagent' | 'summary' | 'review' | 'goal-review' | 'pdf' | 'document' | 'video' | 'media' | 'quick-action' | 'completion' | 'other';
export type TraceStatus = 'running' | 'ended' | 'tools' | 'limit' | 'failed' | 'cancelled';

export interface TraceRequest {
	key: string;
	identity: string;
	thread?: string;
	providerId: string;
	model: string;
	source: TraceSource;
	at: number;
	endedAt?: number;
	attempt: number;
	send: number;
	status: TraceStatus;
	prompt?: number;
	output?: number;
	cacheRead?: number;
	total?: number;
}

export interface TraceDetail extends TraceRequest {
	snapshot: ModelRequestSnapshot;
	batches: StreamBatch[];
	message?: Message;
	rawOutput?: unknown;
	error?: string;
	httpStatus?: number;
}

export interface TraceConversation {
	id: string;
	title: string;
	createdAt?: number;
	requests: TraceRequest[];
}

export interface TraceList { sessions: TraceConversation[]; unreadable: number }
export interface ModelTraces {
	list(signal: AbortSignal, showCached?: (list: TraceList) => void): Promise<TraceList>;
	read(id: string, key: string | undefined, signal: AbortSignal): Promise<TraceDetail[]>;
}

// Byte ranges refer to the uncompressed segment, including its terminating newline.
export type TracePosition = [segment: number, offset: number, bytes: number];
export interface IndexedRequest extends TraceRequest {
	records: {
		snapshot: TracePosition;
		batches?: TracePosition[];
		message?: { position: TracePosition; index: number };
		rawOutput?: TracePosition;
		error?: TracePosition;
	};
	httpStatus?: number;
}
export interface IndexedConversation extends TraceConversation { requests: IndexedRequest[] }
type Log = { thread?: string; scan(visit: (entry: ConversationEntry) => void): Promise<void>; position(): TracePosition };
type Pending = {
	request: IndexedRequest;
	dispatched: boolean;
	httpStatus?: number;
	end?: StreamBatch['end'];
};
const redirect = new Set([301, 302, 303, 307, 308]);
const auxiliary = new Set<TraceSource>(['summary', 'review', 'goal-review', 'pdf', 'document', 'video']);

function sourceOf(id: string, thread?: string): TraceSource {
	const [prefix, kind] = id.split(':');
	if (prefix === 'aux') return auxiliary.has(kind as TraceSource) ? kind as TraceSource : 'other';
	if (prefix === 'media') return 'media';
	if (prefix === 'knowledge') return 'knowledge';
	return thread ? 'subagent' : 'main';
}

function setUsage(row: TraceRequest, receipt: ModelUsageReceipt) {
	const { prompt, output, cacheRead, total } = usageRecord({ ...row, kind: 'main', receipt });
	if (prompt !== undefined) row.reportedPrompt = prompt;
	row.prompt = prompt ?? receipt.estimatedUsage?.prompt ?? row.prompt;
	row.output = output ?? row.output;
	row.cacheRead = cacheRead ?? row.cacheRead;
	row.total = total ?? row.total;
}

/** Join facts by conversation thread, task, request, attempt and actual send. Keep bodies only for the open detail. */
export async function collectModelTrace(logs: Log[], signal: AbortSignal) {
	const pending = new Map<string, Pending>();
	const collected: Pending[] = [];
	const latestSent = new Map<string, Pending>();
	// 最近一次加入索引的请求已经核过完整身份。只有发送编号明确且五项全相同时才能直接接续。
	let recent: { taskId: string; requestId: string; value: Pending } | undefined;
	const separateThreads = new Set(logs.flatMap(log => log.thread ? [log.thread] : []));
	let title: string | undefined;
	let createdAt: number | undefined;
	for (const log of logs) {
		await log.scan(saved => {
			signal.throwIfAborted();
			const record = saved.type === 'subagent' ? saved.record : undefined;
			if (log.thread && (saved.type !== 'subagent' || saved.agentId !== log.thread)) return;
			if (!log.thread && saved.type === 'subagent' && separateThreads.has(saved.agentId)) return;
			if (saved.type === 'subagent' && record?.kind !== 'run') return;
			const entry = record?.kind === 'run' ? record.entry : saved;
			if (entry.type === 'session') createdAt ??= entry.createdAt;
			if (entry.type === 'start' && saved.type !== 'subagent') {
				title ??= entry.task.request.instruction.trim().replace(/\s+/gu, ' ').slice(0, 80);
				createdAt ??= entry.task.createdAt;
			}
			if (!('taskId' in entry)) return;
			const thread = saved.type === 'subagent' ? saved.agentId : undefined;
			const { taskId } = entry;
			const key = (id: string, attempt: number, send: number) => JSON.stringify([thread, taskId, id, attempt, send]);
			const base = (id: string) => JSON.stringify([thread, taskId, id]);
			const applyBatch = (batch: StreamBatch) => {
				let current: Pending | undefined;
				if (batch.send === undefined) {
					const last = latestSent.get(base(batch.requestId));
					current = last?.request.attempt === batch.attempt ? last : pending.get(key(batch.requestId, batch.attempt, 0));
				} else if (recent && recent.taskId === taskId && recent.requestId === batch.requestId
					&& recent.value.request.thread === thread && recent.value.request.attempt === batch.attempt
					&& recent.value.request.send === batch.send) current = recent.value;
				else current = pending.get(key(batch.requestId, batch.attempt, batch.send));
				if (!current) return;
				const spans = current.request.records.batches ??= [];
				const lastSpan = spans.at(-1);
				const [segment, offset, bytes] = log.position();
				if (lastSpan && lastSpan[0] === segment && lastSpan[1] + lastSpan[2] === offset) lastSpan[2] += bytes;
				else spans.push([segment, offset, bytes]);
				if (batch.end) current.end = batch.end;
			};
			if (entry.type === 'request') {
				const snapshot = entry.snapshot;
				const { requestId, attempt, send, providerId, model, at, endedAt, status, stopReason } = snapshot;
				const id = key(requestId, attempt, send);
				// A resumed run can use the same logical turn number. Preserve its preceding send.
				const row: IndexedRequest = { records: { snapshot: log.position() }, key: JSON.stringify([id, at, saved.seq]), identity: JSON.stringify([taskId, requestId, attempt, send, at]), thread, providerId, model,
					source: sourceOf(requestId, thread), at, endedAt, attempt, send, status: 'running' };
				const current: Pending = { request: row, dispatched: snapshot.delivery !== 'prepared', httpStatus: status };
				if (stopReason) current.end = { at: endedAt ?? at, outcome: 'ok', stopReason };
				pending.set(id, current);
				recent = { taskId, requestId, value: current };
				collected.push(current);
				if (current.dispatched) latestSent.set(base(requestId), current);
			} else if (entry.type === 'stream') {
				applyBatch(entry.batch);
			} else if (entry.type === 'audit') {
				const { audit } = entry;
				if (audit.kind === 'auxiliary-stream') {
					applyBatch(audit.batch);
				} else if (audit.kind === 'transmission') {
					const current = pending.get(key(audit.requestId, audit.attempt, audit.send));
					if (!current) return;
					if (audit.phase === 'dispatched' || audit.phase === 'response' || audit.phase === 'model-output') {
						current.dispatched = true;
						latestSent.set(base(audit.requestId), current);
					}
					current.httpStatus = audit.status ?? current.httpStatus;
					if (audit.message) current.request.records.error = log.position();
					if (audit.phase === 'ended' || audit.phase === 'error' || audit.phase === 'cancelled' || (audit.status ?? 0) >= 400) {
						current.request.endedAt = audit.at;
						current.request.status = audit.phase === 'cancelled' ? 'cancelled'
							: audit.phase === 'error' || (audit.status ?? 0) >= 400 ? 'failed' : 'ended';
					}
				} else if (audit.kind === 'model-usage-checkpoint' || audit.kind === 'media-usage') {
					const current = pending.get(key(audit.requestId, audit.kind === 'model-usage-checkpoint' ? audit.attempt : audit.receipt.attempt ?? 0, audit.send));
					if (current) {
						setUsage(current.request, audit.receipt);
						if (audit.kind === 'media-usage') {
							current.request.endedAt ??= audit.at;
							if (current.request.status === 'running' && (current.httpStatus ?? 0) >= 200) current.request.status = 'ended';
						}
					}
				} else if (audit.kind === 'auxiliary-output' || (audit.kind === 'error' && audit.phase === 'auxiliary')) {
					const current = latestSent.get(base(audit.kind === 'auxiliary-output' ? audit.requestId : audit.id));
					if (!current) return;
					current.request.endedAt = audit.at;
					if (audit.kind === 'auxiliary-output') {
						current.request.records.rawOutput = log.position();
					} else {
						if (current.request.status !== 'cancelled') current.request.status = 'failed';
						current.request.records.error = log.position();
					}
				}
			} else if (entry.type === 'auxiliary-usage' && entry.usage.requestId) {
				const { usage } = entry;
				const current = pending.get(key(entry.usage.requestId, usage.attempt ?? 0, usage.send ?? 0));
				if (current) setUsage(current.request, usage);
			} else if (entry.type === 'failure') {
				const { failure } = entry;
				const current = latestSent.get(base(failure.requestId));
				if (current && current.request.attempt === failure.attempt) {
					current.request.endedAt = failure.at;
					current.request.status = 'failed';
					current.request.records.error = log.position();
				}
			} else if (entry.type === 'messages') {
				for (const [index, message] of entry.messages.entries()) {
					if (message.role !== 'assistant' || message.local || !message.id || message.incomplete) continue;
					const current = message.requestSend === undefined ? latestSent.get(base(message.id))
						: pending.get(key(message.id, message.requestAttempt ?? 0, message.requestSend));
					if (!current) continue;
					setUsage(current.request, { estimatedUsage: message.estimatedUsage, reportedUsage: recordedMessageUsage(message) });
					current.request.endedAt ??= message.metrics?.endedAt;
					current.request.status = message.truncated ? 'limit' : message.toolCalls?.length ? 'tools' : 'ended';
					current.request.records.message = { position: log.position(), index };
				}
			}
		});
	}
	const rows = collected.filter(row => row.dispatched && !redirect.has(row.httpStatus ?? 0));
	rows.sort((a, b) => a.request.at - b.request.at || a.request.send - b.request.send);
	for (const { request, end, httpStatus } of rows) {
		request.httpStatus = httpStatus;
		if (!end) continue;
		request.endedAt = end.at;
		request.status = end.outcome === 'aborted' ? 'cancelled' : end.outcome === 'error' ? 'failed'
			: end.stopReason === 'tool-calls' ? 'tools' : end.stopReason === 'limit' ? 'limit' : 'ended';
	}
	return { title, createdAt, requests: rows.map(({ request }) => request) };
}

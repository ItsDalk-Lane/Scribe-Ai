import { Buffer } from 'node:buffer';
import type { FileHandle } from 'node:fs/promises';
import { decodeArchive, isArchive } from './conversationArchive';
import { projectAssetPaths } from './conversationAssets';
import { openStoredFile } from './jsonFile';
import type { IndexedConversation, IndexedRequest, TraceDetail, TracePosition } from './modelTrace';
import { parseConversationEntry } from './taskStore';
import { conversationIdPattern } from './paths';
import { isPrefixVerdict, isPrefixWarmingSummary } from '../../communication/prefixStability';
import { isSavedCacheWarmingEvent } from '../../communication/cacheWarmer';
import { contentReader, isDeltaLine, isSharedLine } from './sharedContent';

export const traceIndexVersion = 3;
export interface TraceIndexEntry { revision: string; session: IndexedConversation }
const integer = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object';
const position = (v: unknown): boolean => Array.isArray(v) && v.length === 3 && v.every(integer) && (v[2] ?? 0) > 0;
function validPrefix(value: unknown): boolean {
	if (value === undefined) return true;
	return object(value) && isPrefixVerdict(value.verdict)
		&& (value.warming === undefined || isPrefixWarmingSummary(value.warming));
}
function validRequest(r: unknown) {
	if (!object(r) || !object(r.records)) return false;
	const p = r.records;
	return typeof r.key === 'string' && typeof r.identity === 'string' && typeof r.providerId === 'string' && typeof r.model === 'string'
		&& typeof r.source === 'string' && typeof r.status === 'string' && integer(r.at) && r.at <= 8.64e15 && integer(r.attempt) && integer(r.send)
		&& [r.endedAt, r.prompt, r.output, r.cacheRead, r.total, r.httpStatus].every(v => v === undefined || integer(v))
		&& (r.thread === undefined || typeof r.thread === 'string') && validPrefix(r.prefix) && position(p.snapshot)
		&& (p.batches === undefined || Array.isArray(p.batches) && p.batches.every(position))
		&& (p.message === undefined || object(p.message) && integer(p.message.index) && position(p.message.position))
		&& [p.rawOutput, p.error].every(v => v === undefined || position(v));
}

export function decodeTraceIndex(value: unknown): Map<string, TraceIndexEntry> | undefined {
	if (!object(value) || value.version !== traceIndexVersion || !Array.isArray(value.sessions)) return;
	const result = new Map<string, TraceIndexEntry>();
	for (const row of value.sessions as unknown[]) {
		if (!object(row) || typeof row.revision !== 'string' || !object(row.session)) return;
		const s = row.session;
		if (typeof s.id !== 'string' || !conversationIdPattern.test(s.id) || typeof s.title !== 'string'
			|| (s.createdAt !== undefined && !integer(s.createdAt))
			|| (s.lastWarming !== undefined && !isSavedCacheWarmingEvent(s.lastWarming))
			|| !Array.isArray(s.requests) || !s.requests.every(validRequest)) return;
		result.set(s.id, { revision: row.revision, session: s as unknown as IndexedConversation });
	}
	return result;
}

/** Read only the original records selected by the index. Compressed segments are inflated once per open detail. */
export async function readTraceDetails(paths: string[], requests: IndexedRequest[], aliases: Map<string, string>, signal: AbortSignal) {
	const files = new Map<number, { file: FileHandle; bytes: number; archive?: Buffer }>();
	const readers = new Map<number, ReturnType<typeof contentReader>>();
	const readRange = async ([segment, offset, bytes]: TracePosition, wholeLine = true) => {
		signal.throwIfAborted();
		const path = paths[segment];
		if (!path) throw new Error('调用记录分段已变化。');
		let source = files.get(segment);
		if (!source) {
			const { file, stat } = await openStoredFile(path, true);
			source = { file, bytes: stat.size };
			files.set(segment, source);
			if (isArchive(path)) source.archive = decodeArchive(path, await file.readFile());
		}
		if (offset + bytes > (source.archive?.length ?? source.bytes)) throw new Error('调用记录位置已变化。');
		let data: Buffer;
		if (source.archive) data = source.archive.subarray(offset, offset + bytes);
		else {
			data = Buffer.allocUnsafe(bytes);
			for (let read = 0; read < bytes;) {
				const { bytesRead } = await source.file.read(data, read, bytes - read, offset + read);
				if (!bytesRead) throw new Error('调用记录读取不完整。');
				read += bytesRead;
			}
		}
		if (wholeLine && data[bytes - 1] !== 10) throw new Error('调用记录边界已变化。');
		return data;
	};
	const decode = (line: string, offset: number) => {
		const saved = projectAssetPaths(parseConversationEntry(line, offset), aliases);
		const entry = saved.type === 'subagent' && saved.record.kind === 'run' ? saved.record.entry : saved;
		return { saved, entry };
	};
	const restoreLine = (segment: number, offset: number, line: string) => {
		let restore = readers.get(segment);
		if (!restore) {
			restore = contentReader((start, length) => readRange([segment, start, length], false));
			readers.set(segment, restore);
		}
		return restore(line, offset);
	};
	const record = async (location: TracePosition) => {
		const data = await readRange(location);
		let line = data.toString('utf8', 0, data.length - 1);
		if (isSharedLine(line) || isDeltaLine(line)) line = await restoreLine(location[0], location[1], line);
		return decode(line, location[1]);
	};
	try {
		const details: TraceDetail[] = [];
		for (const { records, ...summary } of requests) {
			const { saved, entry } = await record(records.snapshot);
			if (entry.type !== 'request') throw new Error('缺少调用原始请求。');
			const { snapshot, taskId } = entry;
			const id = JSON.stringify([saved.type === 'subagent' ? saved.agentId : undefined, taskId, snapshot.requestId, snapshot.attempt, snapshot.send]);
			if (JSON.stringify([id, snapshot.at, saved.seq]) !== summary.key) throw new Error('调用原始请求已变化。');
			const detail: TraceDetail = { ...summary, snapshot, batches: [] };
			for (const location of records.batches ?? []) {
				const data = await readRange(location);
				let from = 0;
				for (let end = data.indexOf(10); end !== -1; end = data.indexOf(10, from)) {
					const offset = location[1] + from;
					let line = data.toString('utf8', from, end);
					if (isDeltaLine(line)) line = await restoreLine(location[0], offset, line);
					const { entry } = decode(line, offset);
					if (entry.type === 'stream') detail.batches.push(entry.batch);
					else if (entry.type === 'audit' && entry.audit.kind === 'auxiliary-stream') detail.batches.push(entry.audit.batch);
					else throw new Error('缺少调用流式输出。');
					from = end + 1;
				}
			}
			if (records.message) {
				const { entry } = await record(records.message.position);
				if (entry.type !== 'messages' || !entry.messages[records.message.index]) throw new Error('缺少调用消息。');
				detail.message = entry.messages[records.message.index];
			}
			if (records.rawOutput) {
				const { entry } = await record(records.rawOutput);
				if (entry.type !== 'audit' || entry.audit.kind !== 'auxiliary-output') throw new Error('缺少调用输出。');
				detail.rawOutput = entry.audit.raw;
			}
			if (records.error) {
				const { entry } = await record(records.error);
				if (entry.type === 'failure') detail.error = entry.failure.message;
				else if (entry.type === 'audit' && (entry.audit.kind === 'error' || entry.audit.kind === 'transmission')) detail.error = entry.audit.message;
				else throw new Error('缺少调用错误记录。');
			}
			details.push(detail);
		}
		return details;
	} finally { await Promise.all([...files.values()].map(({ file }) => file.close())); }
}

import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { Message, ModelRequestSnapshot, ModelUsageEvent, ModelUsageKind } from '../../types';
import { traceServiceAddress } from '../../communication/serviceAddress';
import { hasFileErrorCode } from '../../tools/support/pathUtils';
import { ensureStoredDirectory, openStoredFile } from './jsonFile';
import type { ModelTraces, TraceConversation, TraceDetail, TraceList, TraceRequest, TraceSource, TraceStatus } from './modelTrace';
import { usageMonthFile, usageRecord } from './usageLedger';

export const STANDALONE_TRACE_PREFIX = '__standalone__:';

const monthFile = /^(\d{4})-(0[1-9]|1[0-2])\.jsonl$/u;
const appendFlags = constants.O_RDWR | constants.O_CREAT | constants.O_APPEND | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const maxTextChars = 32_768;

export interface StandaloneTraceInput {
	at: number;
	endedAt: number;
	providerId: string;
	model: string;
	api: string;
	baseUrl: string;
	address: string;
	kind: ModelUsageKind;
	status: TraceStatus;
	httpStatus?: number;
	receipt: ModelUsageEvent['receipt'];
	system?: string;
	messages: ReadonlyArray<{ role: string; content: string }>;
	output?: string;
	error?: string;
	/** 含本地证据原文的请求只保留调用元数据，不写入正文与输出。 */
	redactContent?: boolean;
}

interface StoredStandaloneTrace {
	id: string;
	at: number;
	endedAt: number;
	providerId: string;
	model: string;
	api: string;
	baseUrl: string;
	address: string;
	source: TraceSource;
	status: TraceStatus;
	httpStatus?: number;
	prompt?: number;
	output?: number;
	cacheRead?: number;
	total?: number;
	system?: string;
	messages: Array<{ role: string; content: string }>;
	outputText?: string;
	error?: string;
}

function clipText(value: string | undefined): string | undefined {
	if (!value) return undefined;
	return value.length > maxTextChars ? value.slice(0, maxTextChars) + '…' : value;
}

function sourceForKind(kind: ModelUsageKind): TraceSource {
	if (kind === 'quick-action' || kind === 'completion' || kind === 'summary' || kind === 'review'
		|| kind === 'pdf' || kind === 'document' || kind === 'video' || kind === 'knowledge') return kind;
	return 'other';
}

export function standaloneSessionId(source: TraceSource): string {
	return STANDALONE_TRACE_PREFIX + source;
}

export function standaloneSessionSource(id: string): TraceSource | undefined {
	if (!id.startsWith(STANDALONE_TRACE_PREFIX)) return undefined;
	return id.slice(STANDALONE_TRACE_PREFIX.length) as TraceSource;
}

function isStoredRecord(value: unknown): value is StoredStandaloneTrace {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
	const item = value as Record<string, unknown>;
	return typeof item.id === 'string' && item.id.length > 0
		&& typeof item.at === 'number' && Number.isFinite(item.at)
		&& typeof item.endedAt === 'number' && Number.isFinite(item.endedAt)
		&& typeof item.providerId === 'string' && item.providerId.length > 0
		&& typeof item.model === 'string' && item.model.length > 0
		&& typeof item.source === 'string'
		&& typeof item.status === 'string'
		&& Array.isArray(item.messages);
}

function toTraceRequest(row: StoredStandaloneTrace): TraceRequest {
	return {
		key: row.id,
		identity: `standalone:${row.id}`,
		providerId: row.providerId,
		model: row.model,
		source: row.source,
		at: row.at,
		endedAt: row.endedAt,
		attempt: 0,
		send: 0,
		status: row.status,
		...(row.prompt !== undefined && { prompt: row.prompt }),
		...(row.output !== undefined && { output: row.output }),
		...(row.cacheRead !== undefined && { cacheRead: row.cacheRead }),
		...(row.total !== undefined && { total: row.total }),
	};
}

function toTraceDetail(row: StoredStandaloneTrace): TraceDetail {
	const messages = [
		...(row.system ? [{ role: 'system', content: row.system }] : []),
		...row.messages,
	];
	const body = { messages };
	const snapshot: ModelRequestSnapshot = {
		taskId: row.id,
		requestId: row.id,
		attempt: 0,
		send: 0,
		at: row.at,
		endedAt: row.endedAt,
		providerId: row.providerId,
		model: row.model,
		api: row.api,
		baseUrl: row.baseUrl,
		address: row.address,
		source: 'wire',
		method: 'POST',
		headers: {},
		bodyBytes: Buffer.byteLength(JSON.stringify(body), 'utf8'),
		body,
		...(row.httpStatus !== undefined && { status: row.httpStatus }),
	};
	const message: Message | undefined = row.outputText !== undefined
		? { role: 'assistant', content: row.outputText, id: row.id, metrics: { endedAt: row.endedAt, modelMs: Math.max(0, row.endedAt - row.at) } }
		: undefined;
	return {
		...toTraceRequest(row),
		snapshot,
		batches: [],
		...(message && { message }),
		...(row.error && { error: row.error }),
		...(row.httpStatus !== undefined && { httpStatus: row.httpStatus }),
	};
}

async function readMonthFile(filePath: string, signal: AbortSignal): Promise<{ records: StoredStandaloneTrace[]; unreadable: number }> {
	signal.throwIfAborted();
	let opened: Awaited<ReturnType<typeof openStoredFile>>;
	try {
		opened = await openStoredFile(filePath);
	} catch (error) {
		if (hasFileErrorCode(error, 'ENOENT')) return { records: [], unreadable: 0 };
		throw error;
	}
	try {
		const raw = await opened.file.readFile('utf8');
		const records: StoredStandaloneTrace[] = [];
		let unreadable = 0;
		for (const line of raw.split('\n')) {
			if (!line.trim()) continue;
			try {
				const parsed = JSON.parse(line) as unknown;
				if (isStoredRecord(parsed)) records.push(parsed);
				else unreadable++;
			} catch {
				unreadable++;
			}
		}
		return { records, unreadable };
	} finally {
		await opened.file.close();
	}
}

export interface StandaloneTraceStore {
	record(entry: StandaloneTraceInput): Promise<void>;
	traces: ModelTraces;
}

/** 独立保存非对话模型请求（快捷操作、批注生成、行内补全、独立摘要等）的轻量调用轨迹，按月分文件追加。 */
export function openStandaloneTraces(directory: string): StandaloneTraceStore {
	let queue: Promise<void> = Promise.resolve();
	const enqueue = (task: () => Promise<void>) => {
		const run = queue.then(task, task);
		queue = run.catch(() => {});
		return run;
	};

	const loadAll = async (signal: AbortSignal): Promise<{ records: StoredStandaloneTrace[]; unreadable: number }> => {
		signal.throwIfAborted();
		let names: string[];
		try {
			names = (await readdir(directory)).filter(name => monthFile.test(name)).sort();
		} catch (error) {
			if (hasFileErrorCode(error, 'ENOENT')) return { records: [], unreadable: 0 };
			throw error;
		}
		const records: StoredStandaloneTrace[] = [];
		let unreadable = 0;
		for (const name of names) {
			signal.throwIfAborted();
			try {
				const part = await readMonthFile(join(directory, name), signal);
				records.push(...part.records);
				unreadable += part.unreadable;
			} catch {
				signal.throwIfAborted();
				unreadable++;
			}
		}
		records.sort((a, b) => a.at - b.at);
		return { records, unreadable };
	};

	return {
		record(entry) {
			const usage = usageRecord({ at: entry.endedAt, providerId: entry.providerId, model: entry.model, kind: entry.kind, receipt: entry.receipt });
			// 知识库与带本地证据的请求可能含原文或提炼摘要，只留元数据，地址同时去掉凭证参数，不写正文与输出。
			const redact = entry.redactContent === true || entry.kind === 'knowledge';
			const stored: StoredStandaloneTrace = {
				id: randomUUID(),
				at: entry.at,
				endedAt: entry.endedAt,
				providerId: entry.providerId,
				model: entry.model,
				api: entry.api,
				baseUrl: redact ? traceServiceAddress(entry.baseUrl) : entry.baseUrl,
				address: redact ? traceServiceAddress(entry.address) : entry.address,
				source: sourceForKind(entry.kind),
				status: entry.status,
				...(entry.httpStatus !== undefined && { httpStatus: entry.httpStatus }),
				...(usage.prompt !== undefined && { prompt: usage.prompt }),
				...(usage.prompt === undefined && entry.receipt.estimatedUsage?.prompt !== undefined && { prompt: entry.receipt.estimatedUsage.prompt }),
				...(usage.output !== undefined && { output: usage.output }),
				...(usage.cacheRead !== undefined && { cacheRead: usage.cacheRead }),
				...(usage.total !== undefined && { total: usage.total }),
				messages: redact ? [] : entry.messages.map(message => ({ role: message.role, content: clipText(message.content) ?? '' })),
				...(redact ? {} : {
					...(entry.system && { system: clipText(entry.system) }),
					...(entry.output !== undefined && { outputText: clipText(entry.output) }),
					...(entry.error && { error: clipText(entry.error) }),
				}),
			};
			return enqueue(async () => {
				await ensureStoredDirectory(directory);
				const filePath = join(directory, usageMonthFile(stored.endedAt));
				const handle = await open(filePath, appendFlags, 0o600);
				try {
					const stat = await handle.stat();
					if (!stat.isFile() || stat.nlink !== 1) throw new Error('Scribe Ai 的数据文件无效。');
					await handle.writeFile(JSON.stringify(stored) + '\n', 'utf8');
				} finally {
					await handle.close();
				}
			});
		},
		traces: {
			async list(signal) {
				const { records, unreadable } = await loadAll(signal);
				const groups = new Map<TraceSource, StoredStandaloneTrace[]>();
				for (const item of records) {
					const list = groups.get(item.source) ?? [];
					list.push(item);
					groups.set(item.source, list);
				}
				const sessions: TraceConversation[] = [];
				for (const [source, items] of groups) {
					sessions.push({
						id: standaloneSessionId(source),
						title: '',
						createdAt: items[0]?.at,
						requests: items.map(toTraceRequest),
					});
				}
				return { sessions, unreadable };
			},
			async read(id, key, signal) {
				const source = standaloneSessionSource(id);
				if (!source) return [];
				const { records } = await loadAll(signal);
				return records
					.filter(item => item.source === source && (key === undefined || item.id === key))
					.map(toTraceDetail);
			},
		},
	};
}

/** 将对话调用轨迹与非对话（快捷操作、补全、独立摘要）轨迹合并为统一的 ModelTraces 视图。 */
export function mergeModelTraces(primary: ModelTraces | undefined, secondary: ModelTraces | undefined): ModelTraces | undefined {
	if (!primary) return secondary;
	if (!secondary) return primary;
	return {
		async list(signal, showCached) {
			let primaryList: TraceList = { sessions: [], unreadable: 0 };
			let secondaryList: TraceList = { sessions: [], unreadable: 0 };
			const emit = () => showCached?.({
				sessions: [...primaryList.sessions, ...secondaryList.sessions],
				unreadable: primaryList.unreadable + secondaryList.unreadable,
			});
			const [first, second] = await Promise.all([
				primary.list(signal, cached => { primaryList = cached; emit(); }),
				secondary.list(signal, cached => { secondaryList = cached; emit(); }),
			]);
			return {
				sessions: [...first.sessions, ...second.sessions],
				unreadable: first.unreadable + second.unreadable,
			};
		},
		read(id, key, signal) {
			return standaloneSessionSource(id) ? secondary.read(id, key, signal) : primary.read(id, key, signal);
		},
	};
}

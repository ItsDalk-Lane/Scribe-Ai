import { randomUUID } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { lstat, open, readdir, rename, unlink, type FileHandle } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { Message, ModelRequestSnapshot, ModelUsageEvent, ModelUsageKind } from '../../types';
import { traceServiceAddress } from '../../communication/serviceAddress';
import { hasFileErrorCode, sameVersion } from '../../tools/support/pathUtils';
import { ensureStoredDirectory, openStoredFile } from './jsonFile';
import { serializeStoredFile } from './serializedFile';
import type { ModelTraces, TraceConversation, TraceDetail, TraceList, TraceRequest, TraceSource, TraceStatus } from './modelTrace';
import { usageMonthFile, usageRecord } from './usageLedger';

export const STANDALONE_TRACE_PREFIX = '__standalone__:';

const monthFile = /^(\d{4})-(0[1-9]|1[0-2])\.jsonl$/u;
const appendFlags = constants.O_RDWR | constants.O_CREAT | constants.O_APPEND | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const maxTextChars = 32_768;
const day = 86_400_000;

function metadataOnly(row: StoredStandaloneTrace): StoredStandaloneTrace {
	const { system: _system, outputText: _outputText, error: _error, ...rest } = row;
	return { ...rest, baseUrl: traceServiceAddress(row.baseUrl), address: traceServiceAddress(row.address), messages: [] };
}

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
	/** 只在读取时附加。切换时区后，同一时间戳折算出的本地月份可能不同。 */
	fileMonth?: string;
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
		key: (row.fileMonth ?? usageMonthFile(row.endedAt).slice(0, 7)) + ':' + row.id,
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

async function readMonthFile(filePath: string, signal: AbortSignal, key?: string, source?: TraceSource): Promise<{ records: StoredStandaloneTrace[]; unreadable: number }> {
	signal.throwIfAborted();
	let opened: Awaited<ReturnType<typeof openStoredFile>>;
	try {
		opened = await openStoredFile(filePath);
	} catch (error) {
		if (hasFileErrorCode(error, 'ENOENT')) return { records: [], unreadable: 0 };
		throw error;
	}
	try {
		const records: StoredStandaloneTrace[] = [];
		const fileMonth = basename(filePath, '.jsonl');
		let unreadable = 0;
		for await (const line of opened.file.readLines({ autoClose: false })) {
			signal.throwIfAborted();
			if (!line.trim()) continue;
			try {
				const parsed = JSON.parse(line) as unknown;
				if (!isStoredRecord(parsed)) { unreadable++; continue; }
				if (source && parsed.source !== source || key && parsed.id !== key) continue;
				records.push({ ...(source ? parsed : metadataOnly(parsed)), fileMonth });
				if (key) break;
			} catch {
				unreadable++;
			}
		}
		return { records, unreadable };
	} finally {
		await opened.file.close();
	}
}

async function months(directory: string) {
	try {
		if (!(await lstat(directory)).isDirectory()) throw new Error('独立轨迹目录无效。');
		return (await readdir(directory)).filter(name => monthFile.test(name)).sort();
	} catch (error) {
		if (hasFileErrorCode(error, 'ENOENT')) return [];
		throw error;
	}
}

/** 仅替换独立轨迹的月文件。保留用量、调用状态和无法识别的行，后者单独提示。 */
async function scrubMonth(path: string, cutoff: number, current: () => boolean) {
	const { file, stat } = await openStoredFile(path);
	const temporary = join(dirname(path), '.scrub-' + randomUUID() + '.tmp');
	// 先查找第一条到期正文。只含元数据或全未到期的月文件无需复制到临时文件。
	async function scan(output?: FileHandle) {
		let changed = 0, unreadable = 0, next = Infinity, buffer = '';
		for await (const line of file.readLines({ start: 0, autoClose: false })) {
			if (!current()) throw new Error('保留设置已改变。');
			let text = line;
			if (line.trim()) {
				let parsed: unknown;
				try { parsed = JSON.parse(line) as unknown; } catch { /* 保留无法识别的行。 */ }
				if (!isStoredRecord(parsed)) unreadable++;
				else if (parsed.endedAt <= cutoff || parsed.source === 'knowledge') {
					const stripped = metadataOnly(parsed);
					if (parsed.system !== undefined || parsed.outputText !== undefined || parsed.error !== undefined
						|| parsed.messages.length || parsed.baseUrl !== stripped.baseUrl || parsed.address !== stripped.address) {
						changed++;
						if (!output) break;
						text = JSON.stringify(stripped);
					}
				} else next = Math.min(next, parsed.endedAt);
			}
			if (!output) continue;
			buffer += text + '\n';
			if (buffer.length >= 65_536) { await output.writeFile(buffer); buffer = ''; }
		}
		if (output && buffer) await output.writeFile(buffer);
		return { changed, unreadable, next };
	}
	let result: Awaited<ReturnType<typeof scan>>;
	let created = false;
	try {
		try {
			result = await scan();
			if (result.changed) {
				const output = await open(temporary, 'wx', 0o600);
				created = true;
				try {
					result = await scan(output);
					await output.sync();
				} finally { await output.close(); }
			}
		} finally { await file.close(); }
		if (!sameVersion(await lstat(path), stat) || !current()) throw new Error('独立轨迹在清理期间发生变化。');
		if (result.changed) await rename(temporary, path);
		return result;
	} finally { if (created) await unlink(temporary).catch(() => {}); }
}

export interface StandaloneTraceStore {
	record(entry: StandaloneTraceInput): Promise<void>;
	sweep(current?: () => boolean): Promise<number>;
	clearContent(): Promise<number>;
	traces: ModelTraces;
}

/** 独立保存非对话模型请求（快捷操作、批注生成、行内补全、独立摘要等）的轻量调用轨迹，按月分文件追加。 */
export function openStandaloneTraces(directory: string, retention = () => 0, now = Date.now): StandaloneTraceStore {
	const listeners = new Set<() => void>();
	const checked = new Map<string, { stat: Stats; next: number }>();
	const expired = (endedAt: number) => retention() > 0 && endedAt <= now() - retention() * day;
	const scrub = (manual: boolean, active = () => true) => serializeStoredFile(directory, async () => {
		const days = retention();
		if (!manual && days <= 0) return 0;
		const current = () => active() && (manual || days === retention());
		const cutoff = manual ? Infinity : now() - days * day;
		let changed = 0, unreadable = 0;
		try {
			for (const name of await months(directory)) {
				if (!current()) break;
				const path = join(directory, name);
				const previous = checked.get(name);
				if (!manual && previous && previous.next > cutoff && sameVersion(await lstat(path), previous.stat)) continue;
				const result = await scrubMonth(path, cutoff, current);
				changed += result.changed;
				unreadable += result.unreadable;
				if (!result.unreadable) checked.set(name, { stat: await lstat(path), next: result.next });
			}
			if (unreadable) throw new Error('部分独立轨迹无法识别，已保留原行。');
			return changed;
		} finally {
			if (changed || manual) for (const listener of listeners) listener();
		}
	});

	const loadAll = async (signal: AbortSignal, key?: string, source?: TraceSource): Promise<{ records: StoredStandaloneTrace[]; unreadable: number }> => {
		signal.throwIfAborted();
		const target = key && /^(\d{4}-(?:0[1-9]|1[0-2])):(.+)$/u.exec(key);
		const names = target ? [target[1] + '.jsonl'] : await months(directory);
		const records: StoredStandaloneTrace[] = [];
		let unreadable = 0;
		for (const name of names) {
			signal.throwIfAborted();
			try {
				const part = await readMonthFile(join(directory, name), signal, target ? target[2] : key, source);
				for (const row of part.records) records.push(row);
				unreadable += part.unreadable;
				if (key && records.length) break;
			} catch {
				signal.throwIfAborted();
				unreadable++;
			}
		}
		records.sort((a, b) => a.at - b.at);
		return { records, unreadable };
	};

	return {
		sweep: current => scrub(false, current),
		clearContent: () => scrub(true),
		record(entry) {
			const usage = usageRecord({ at: entry.endedAt, providerId: entry.providerId, model: entry.model, kind: entry.kind, receipt: entry.receipt });
			// 知识库与带本地证据的请求可能含原文或提炼摘要，只留元数据，地址同时去掉凭证参数，不写正文与输出。
			const redact = retention() === 0 || expired(entry.endedAt) || entry.redactContent === true || entry.kind === 'knowledge';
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
			return serializeStoredFile(directory, async () => {
				await ensureStoredDirectory(directory);
				const filePath = join(directory, usageMonthFile(stored.endedAt));
				const handle = await open(filePath, appendFlags, 0o600);
				try {
					const stat = await handle.stat();
					if (!stat.isFile() || stat.nlink !== 1) throw new Error('Scribe Ai 的数据文件无效。');
					await handle.writeFile(JSON.stringify(retention() === 0 || expired(stored.endedAt) ? metadataOnly(stored) : stored) + '\n', 'utf8');
				} finally {
					await handle.close();
				}
			});
		},
		traces: {
			onContentChange(listener) {
				listeners.add(listener);
				return () => { listeners.delete(listener); };
			},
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
				const { records } = await loadAll(signal, key, source);
				return records.map(row => toTraceDetail(expired(row.endedAt) || row.source === 'knowledge' ? metadataOnly(row) : row));
			},
		},
	};
}

/** 将对话调用轨迹与非对话（快捷操作、补全、独立摘要）轨迹合并为统一的 ModelTraces 视图。 */
export function mergeModelTraces(primary: ModelTraces | undefined, secondary: ModelTraces | undefined): ModelTraces | undefined {
	if (!primary) return secondary;
	if (!secondary) return primary;
	return {
		onContentChange: secondary.onContentChange?.bind(secondary),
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

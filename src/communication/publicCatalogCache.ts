import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { ModelCatalogNotice, Transport } from '../types';
import { createEffortDocumentCache } from './effortDocumentCache';

const MODELS_DEV_URL = new URL('https://models.dev/api.json');
const DEFAULT_TTL_MS = 6 * 60 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 15_000;

interface StoredModelsDevEntry {
	fetchedAt: number;
	etag?: string;
	lastModified?: string;
	data: Record<string, unknown>;
}

export interface ModelsDevFetchResult {
	data?: unknown;
	notice?: ModelCatalogNotice;
}

export interface PublicCatalogCacheOptions {
	/** 磁盘持久化缓存文件路径；未传时仅使用进程内内存缓存。 */
	cacheFilePath?: string;
	files?: {
		read(): Promise<unknown>;
		write(entry: StoredModelsDevEntry): Promise<void>;
		readEfforts?(): Promise<unknown>;
		writeEfforts?(pages: unknown): Promise<void>;
		maintain: (current: () => boolean) => Promise<void>;
	};
	ttlMs?: number;
	timeoutMs?: number;
	now?: () => number;
}

export interface PublicCatalogCache {
	efforts?: ReturnType<typeof createEffortDocumentCache>;
	readModelsDev(fetch: Transport['fetch'], signal?: AbortSignal): Promise<ModelsDevFetchResult>;
	maintain?(current: () => boolean): Promise<void>;
	clear(): void;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function parseStoredEntry(raw: unknown): StoredModelsDevEntry | undefined {
	if (!isPlainRecord(raw)) return undefined;
	if (typeof raw.fetchedAt !== 'number' || !Number.isFinite(raw.fetchedAt) || !isPlainRecord(raw.data)) return undefined;
	return {
		fetchedAt: raw.fetchedAt,
		...(typeof raw.etag === 'string' && raw.etag && { etag: raw.etag }),
		...(typeof raw.lastModified === 'string' && raw.lastModified && { lastModified: raw.lastModified }),
		data: raw.data,
	};
}

class ModelsDevFetchError extends Error {
	constructor(readonly reason: NonNullable<ModelCatalogNotice['reason']>, message: string) {
		super(message);
	}
}

function classifyFailure(error: unknown, timedOut: boolean): NonNullable<ModelCatalogNotice['reason']> {
	if (error instanceof ModelsDevFetchError) return error.reason;
	if (timedOut) return 'timeout';
	if (error instanceof DOMException && error.name === 'TimeoutError') return 'timeout';
	if (error instanceof Error && (error.name === 'TimeoutError' || /timeout/iu.test(error.message))) return 'timeout';
	return 'network';
}

function awaitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
	if (!signal) return promise;
	if (signal.aborted) return Promise.reject(signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError'));
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => reject(signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError'));
		signal.addEventListener('abort', onAbort, { once: true });
		promise.then(
			(value) => { signal.removeEventListener('abort', onAbort); resolve(value); },
			(error: unknown) => { signal.removeEventListener('abort', onAbort); reject(error instanceof Error ? error : new Error(String(error))); },
		);
	});
}

/** 管理第三方公共模型库（models.dev）的内存/磁盘缓存、ETag 条件请求、并发去重与失败降级。 */
export function createPublicCatalogCache(options: PublicCatalogCacheOptions = {}): PublicCatalogCache {
	const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const now = options.now ?? (() => Date.now());
	const filePath = options.cacheFilePath;
	const efforts = createEffortDocumentCache(options, awaitWithSignal);

	let memory: StoredModelsDevEntry | undefined;
	let loading: Promise<StoredModelsDevEntry | undefined> | undefined;
	let inflight: Promise<ModelsDevFetchResult> | undefined;

	async function loadDisk(): Promise<StoredModelsDevEntry | undefined> {
		try {
			const stored: unknown = options.files ? await options.files.read()
				: filePath ? JSON.parse(await readFile(filePath, 'utf8')) : undefined;
			return parseStoredEntry(stored);
		} catch {
			// 首次冷启动或缓存文件损坏时静默回退到联网下载。
		}
		return undefined;
	}

	async function persistDisk(entry: StoredModelsDevEntry): Promise<void> {
		try {
			if (options.files) return await options.files.write(entry);
			if (!filePath) return;
			await mkdir(dirname(filePath), { recursive: true });
			const temp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
			await writeFile(temp, JSON.stringify(entry), 'utf8');
			await rename(temp, filePath);
		} catch {
			// 磁盘缓存写入失败不影响本次内存结果。
		}
	}

	async function fetchFresh(fetch: Transport['fetch'], stale?: StoredModelsDevEntry): Promise<ModelsDevFetchResult> {
		const headers: Record<string, string> = { accept: 'application/json' };
		if (stale?.etag) headers['if-none-match'] = stale.etag;
		if (stale?.lastModified) headers['if-modified-since'] = stale.lastModified;
		const timeout = AbortSignal.timeout(timeoutMs);
		try {
			const response = await fetch(MODELS_DEV_URL, { headers, signal: timeout });
			if (response.status === 304 && stale) {
				await response.body?.cancel();
				const refreshed: StoredModelsDevEntry = {
					...stale,
					fetchedAt: now(),
					etag: response.headers.get('etag') || stale.etag,
					lastModified: response.headers.get('last-modified') || stale.lastModified,
				};
				memory = refreshed;
				loading = undefined;
				await persistDisk(refreshed);
				return { data: refreshed.data };
			}
			if (!response.ok) {
				await response.body?.cancel();
				throw new ModelsDevFetchError('http', `HTTP ${response.status}`);
			}
			const parsed: unknown = await response.json().catch(() => {
				throw new ModelsDevFetchError('invalid', 'Invalid Models.dev catalog JSON');
			});
			if (!isPlainRecord(parsed)) throw new ModelsDevFetchError('invalid', 'Invalid Models.dev catalog');
			const entry: StoredModelsDevEntry = {
				fetchedAt: now(),
				...(response.headers.get('etag') && { etag: response.headers.get('etag')! }),
				...(response.headers.get('last-modified') && { lastModified: response.headers.get('last-modified')! }),
				data: parsed,
			};
			memory = entry;
			loading = undefined;
			await persistDisk(entry);
			return { data: entry.data };
		} catch (error) {
			const reason = classifyFailure(error, timeout.aborted);
			if (stale) {
				return {
					data: stale.data,
					notice: { source: 'models.dev', status: 'stale-fallback', reason },
				};
			}
			return {
				data: undefined,
				notice: { source: 'models.dev', status: 'failed', reason },
			};
		}
	}

	return {
		maintain: options.files?.maintain,
		efforts,
		async readModelsDev(fetch, signal) {
			signal?.throwIfAborted();
			const existing = memory ?? await awaitWithSignal(loading ??= loadDisk(), signal);
			signal?.throwIfAborted();
			if (existing && now() - existing.fetchedAt < ttlMs) {
				return { data: existing.data };
			}
			if (!inflight) {
				const pending = fetchFresh(fetch, existing);
				inflight = pending;
				void pending.finally(() => {
					if (inflight === pending) inflight = undefined;
				});
			}
			return awaitWithSignal(inflight, signal);
		},
		clear() {
			efforts.clear();
			memory = undefined;
			loading = undefined;
			inflight = undefined;
		},
	};
}

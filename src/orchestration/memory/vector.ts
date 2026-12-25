import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { MemoryEmbedder } from '../semantic/localMemoryEmbedder';
export { createLocalMemoryEmbedder, type MemoryEmbedder } from '../semantic/localMemoryEmbedder';
import { ensureStoredDirectory, readStoredJson, writeStoredJson } from '../storage/jsonFile';
import { MEMORY_PRIVATE_DIRECTORY } from './paths';
import { cosineSimilarity, entrySearchText } from './search';
import type { MemoryEntry } from './types';

function sha256(value: string): string {
	return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function memoryEmbeddingText(entry: MemoryEntry): string {
	return entrySearchText(entry).slice(0, 4_000);
}

/** 按条目内容哈希计算内容指纹；不保存任何正文。 */
export function memoryContentHash(entry: MemoryEntry): string {
	return sha256(memoryEmbeddingText(entry));
}

/** 向量行按「条目编号 + 内容指纹」定位，删除单个条目不会误删其他工作区同文条目。 */
export function memoryVectorKey(entry: MemoryEntry): string {
	return sha256(JSON.stringify([entry.id, memoryContentHash(entry)]));
}

interface StoredVectorIndex {
	version: 1;
	space: string;
	rows: [string, string][];
}

function decodeVectors(raw: unknown, space: string): Map<string, Float32Array> {
	const vectors = new Map<string, Float32Array>();
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return vectors;
	const stored = raw as Partial<StoredVectorIndex>;
	if (stored.version !== 1 || stored.space !== space || !Array.isArray(stored.rows)) return vectors;
	for (const row of stored.rows) {
		if (!Array.isArray(row) || typeof row[0] !== 'string' || typeof row[1] !== 'string') continue;
		const bytes = Buffer.from(row[1], 'base64');
		if (!bytes.length || bytes.length % 4 !== 0 || bytes.length > 8192 * 4) continue;
		const copy = new Uint8Array(bytes);
		vectors.set(row[0], new Float32Array(copy.buffer, copy.byteOffset, copy.byteLength / 4));
	}
	return vectors;
}

/** 独立长期向量索引：放在记忆私有目录，不与旧笔记/聊天索引共用文件。 */
export class MemoryVectorIndex {
	private vectors = new Map<string, Float32Array>();
	private space = '';
	private loaded = false;
	private retryAt = 0;
	private generation = 0;
	private writes = Promise.resolve();
	private readonly lifetime = new AbortController();

	dispose(): Promise<void> {
		this.lifetime.abort();
		this.generation++;
		this.vectors.clear();
		return this.writes;
	}

	private async embed(texts: string[], query: boolean, signal: AbortSignal): Promise<Float32Array[]> {
		const stop = this.lifetime.signal;
		if (stop.aborted || signal.aborted || !this.embedder) return [];
		const controller = new AbortController();
		const abort = () => controller.abort();
		signal.addEventListener('abort', abort, { once: true });
		stop.addEventListener('abort', abort, { once: true });
		try {
			const values = await this.embedder.embed(texts, query, controller.signal);
			return controller.signal.aborted ? [] : values;
		} finally {
			signal.removeEventListener('abort', abort);
			stop.removeEventListener('abort', abort);
		}
	}

	constructor(private readonly root: string | undefined, private readonly embedder?: MemoryEmbedder) {}

	private get file(): string | undefined {
		return this.root ? join(this.root, ...MEMORY_PRIVATE_DIRECTORY.split('/'), 'vectors.json') : undefined;
	}

	private async load(space: string) {
		if (this.loaded && this.space === space) return;
		this.loaded = true;
		this.space = space;
		this.vectors = new Map();
		const file = this.file;
		if (!file) return;
		const stored = await readStoredJson(file).catch(() => undefined);
		if (!this.lifetime.signal.aborted && this.space === space) this.vectors = decodeVectors(stored, space);
	}

	private persist(): Promise<void> {
		const file = this.file;
		const space = this.space;
		if (!file || !space || this.lifetime.signal.aborted) return Promise.resolve();
		const row = (entry: [string, Float32Array]): [string, string] => {
			const view = new Uint8Array(entry[1].buffer, entry[1].byteOffset, entry[1].byteLength);
			return [entry[0], Buffer.from(view).toString('base64')];
		};
		const snapshot: StoredVectorIndex = { version: 1, space, rows: [...this.vectors].map(row) };
		const next = this.writes.then(async () => {
			if (this.lifetime.signal.aborted) return;
			try {
				await ensureStoredDirectory(join(this.root!, '.scribe-ai'));
				await ensureStoredDirectory(join(this.root!, ...MEMORY_PRIVATE_DIRECTORY.split('/')));
				if (!this.lifetime.signal.aborted) await writeStoredJson(file, snapshot);
			} catch { /* 独立向量索引只是加速缓存，落盘失败时保留关键词与内存向量。 */ }
		});
		this.writes = next.catch(() => {});
		return next;
	}

	/** 只给本批条目补齐缺失向量；模型不可用或失败时返回已存在的部分。 */
	async vectorsFor(entries: readonly MemoryEntry[], signal: AbortSignal): Promise<Map<string, Float32Array>> {
		const result = new Map<string, Float32Array>();
		const identity = this.embedder?.identity() ?? '';
		if (this.lifetime.signal.aborted || signal.aborted || !identity || Date.now() < this.retryAt) return result;
		try {
			await this.load(identity);
		} catch {
			return result;
		}
		const generation = this.generation;
		const missing = new Map<string, string>();
		for (const entry of entries) {
			const key = memoryVectorKey(entry);
			const cached = this.vectors.get(key);
			if (cached) result.set(entry.id, cached);
			else missing.set(key, memoryEmbeddingText(entry));
		}
		if (!missing.size) return result;
		try {
			const keys = [...missing.keys()];
			const texts = [...missing.values()];
			for (let i = 0; i < texts.length; i += 32) {
				const batch = texts.slice(i, i + 32);
				const vectors = await this.embed(batch, false, signal);
				if (vectors.length !== batch.length) return result;
				// 清理或删除已经发生：丢弃在途批量，绝不把已删除条目的向量写回。
				if (this.generation !== generation) return new Map();
				for (let j = 0; j < vectors.length; j++) {
					this.vectors.set(keys[i + j]!, vectors[j]!);
				}
			}
			if (this.generation !== generation) return new Map();
			await this.persist();
			for (const entry of entries) {
				const vector = this.vectors.get(memoryVectorKey(entry));
				if (vector) result.set(entry.id, vector);
			}
		} catch {
			// 本地模型暂不可用时短暂退避，避免每个新输入反复尝试加载。
			this.retryAt = Date.now() + 60_000;
		}
		return result;
	}

	/** 删除或清理后同步向量索引：只保留仍有效的条目键，并让在途嵌入结果失效。 */
	async prune(loadActiveKeys: () => Promise<ReadonlySet<string>>): Promise<void> {
		if (this.lifetime.signal.aborted) return;
		// 没有缓存行时也要作废在途嵌入，只有需要比对的行才触发跨目录扫描。
		this.generation++;
		const identity = this.embedder?.identity() ?? '';
		if (identity) {
			try {
				await this.load(identity);
			} catch {
				return;
			}
			if (!this.vectors.size) return;
			const activeKeys = await loadActiveKeys();
			if (this.lifetime.signal.aborted) return;
			let changed = false;
			for (const key of [...this.vectors.keys()]) {
				if (activeKeys.has(key)) continue;
				this.vectors.delete(key);
				changed = true;
			}
			if (changed) await this.persist();
			return;
		}
		const file = this.file;
		if (!file) return;
		const raw = await readStoredJson(file).catch(() => undefined) as Partial<StoredVectorIndex> | undefined;
		if (this.lifetime.signal.aborted || !raw || raw.version !== 1 || typeof raw.space !== 'string' || !Array.isArray(raw.rows)) return;
		if (!raw.rows.length) return;
		const activeKeys = await loadActiveKeys();
		if (this.lifetime.signal.aborted) return;
		const rows = raw.rows.filter((row): row is [string, string] => Array.isArray(row)
			&& typeof row[0] === 'string' && typeof row[1] === 'string' && activeKeys.has(row[0]));
		if (rows.length === raw.rows.length) return;
		try {
			await ensureStoredDirectory(join(this.root!, '.scribe-ai'));
			await ensureStoredDirectory(join(this.root!, ...MEMORY_PRIVATE_DIRECTORY.split('/')));
			if (!this.lifetime.signal.aborted) await writeStoredJson(file, { version: 1, space: raw.space, rows } satisfies StoredVectorIndex);
		} catch { /* 清理失败不阻断正常记忆检索。 */ }
	}

	/** 计算查询与条目的本地余弦相似度。 */
	async similarities(entries: readonly MemoryEntry[], query: string, signal: AbortSignal): Promise<Map<string, number>> {
		const result = new Map<string, number>();
		if (!this.embedder?.identity() || !query.trim() || Date.now() < this.retryAt) return result;
		const entryVectors = await this.vectorsFor(entries, signal);
		if (!entryVectors.size) return result;
		let queryVector: Float32Array | undefined;
		try {
			queryVector = (await this.embed([query.slice(0, 400)], true, signal))[0];
		} catch {
			this.retryAt = Date.now() + 60_000;
			return result;
		}
		if (!queryVector) return result;
		for (const [id, vector] of entryVectors) result.set(id, cosineSimilarity(queryVector, vector));
		return result;
	}
}
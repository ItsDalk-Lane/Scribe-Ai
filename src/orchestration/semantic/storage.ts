import { Buffer } from 'node:buffer';
import { lstat, readdir, rmdir, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { ensurePrivateStoredDirectory, readStoredJson, writeStoredText, writeStoredJson } from '../storage/jsonFile';
import { scribeDataPaths } from '../storage/paths';
import type { Corpus, VectorRow } from './engine';
import { digest } from './sources';

// Disposable per-source vector caches. Never persist terms, titles or source excerpts here.
export async function openCache(root: string, scope: string) {
	const { retrieval } = scribeDataPaths(root);
	await ensurePrivateStoredDirectory(retrieval);
	const directory = join(retrieval, digest(scope));
	await ensurePrivateStoredDirectory(directory);
	return directory;
}

// 只处理本设备已存在的历史向量缓存，不创建索引目录、不递归删除其他文件。
export async function retireChatCache(root: string, scope: string) {
	const path = join(scribeDataPaths(root).retrieval, digest(scope), 'chats');
	const exists = await lstat(path).catch((error: NodeJS.ErrnoException) => {
		if (error.code !== 'ENOENT') throw error;
	});
	if (!exists?.isDirectory()) return;
	const directory = await openCache(root, scope);
	for (const slot of await generations(directory, 'chats')) {
		await table(directory, 'chats', slot).prune(new Set());
		if (slot) await removeEmpty(join(path, slot));
	}
	await discard(join(path, 'generation.json'));
	await removeEmpty(path);
}

async function removeEmpty(path: string) {
	await rmdir(path).catch((error: NodeJS.ErrnoException) => {
		if (error.code !== 'ENOENT' && error.code !== 'ENOTEMPTY') throw error;
	});
}

async function discard(path: string) {
	await unlink(path).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; });
}

export function table(root: string, name: Corpus, slot?: string) {
	const dir = slot ? join(root, name, slot) : join(root, name);
	const filename = (key: string) => digest(key) + '.json';
	async function prune(keep: Set<string>) {
		await ensurePrivateStoredDirectory(dir);
		const retained = new Set([...keep].map(filename));
		for (const file of await readdir(dir)) {
			if (/^[a-f0-9]{64}\.json$/u.test(file) && !retained.has(file)) await discard(join(dir, file));
		}
	}
	return {
		prune,
		async retain(key: string, keep: Set<string>) {
			const path = join(dir, filename(key));
			if (!keep.size) return discard(path);
			const stored = await readStoredJson(path).catch((error: unknown) => {
				if (!(error instanceof SyntaxError)) throw error;
				return null;
			}) as { model: string; rows: [string, string][] } | undefined | null;
			if (stored === undefined) return;
			if (!stored || !Array.isArray(stored.rows)) return discard(path);
			const rows = stored.rows.filter(row => Array.isArray(row) && keep.has(row[0]));
			if (rows.length === stored.rows.length) return;
			if (!rows.length) return discard(path);
			await writeStoredText(path, JSON.stringify({ model: stored.model, rows }));
		},
		async read(key: string, model: string, dimension?: number, legacy?: string): Promise<VectorRow[]> {
			await ensurePrivateStoredDirectory(dir);
			const stored = await readStoredJson(join(dir, filename(key))).catch((error: unknown) => {
				if (!(error instanceof SyntaxError)) throw error;
			}) as { model: string; rows: [string, string][] } | undefined;
			if (!stored || (stored.model !== model && (!legacy || stored.model !== legacy)) || !Array.isArray(stored.rows)) return [];
			const rows: VectorRow[] = [];
			for (const pair of stored.rows) {
				if (!Array.isArray(pair) || typeof pair[0] !== 'string' || typeof pair[1] !== 'string') return [];
				const bytes = Buffer.from(pair[1], 'base64');
				dimension ??= bytes.length / 4;
				if (bytes.length % 4 || bytes.length !== dimension * 4 || dimension < 2 || dimension > 8192) return [];
				const vector = new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length));
				const norm = Math.hypot(...vector);
				if (!(Math.abs(norm - 1) < 0.001)) return [];
				rows.push({ hash: pair[0], vector });
			}
			return rows;
		},
		async write(key: string, model: string, rows: VectorRow[], valid: () => boolean) {
			await ensurePrivateStoredDirectory(dir);
			if (!valid()) return;
			const vectors = new Map<string, string>();
			for (const { hash, vector } of rows) if (vector) {
				vectors.set(hash, Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength).toString('base64'));
			}
			const path = join(dir, filename(key));
			if (!vectors.size) {
				await discard(path);
				return;
			}
			await writeStoredText(path, JSON.stringify({ model, rows: [...vectors] }), () => {
				if (!valid()) throw new Error('Obsolete vector cache.');
			});
		},
	};
}

type Generation = { space: string; slot?: string };
type Manifest = { active: Generation; pending?: Generation };
const validSlot = /^generation-[0-9a-f-]{36}$/u;

async function generations(root: string, name: Corpus) {
	const dir = join(root, name);
	await ensurePrivateStoredDirectory(dir);
	const slots = (await readdir(dir, { withFileTypes: true })).filter(e => e.isDirectory() && validSlot.test(e.name)).map(e => e.name);
	return [undefined, ...slots];
}

export async function removeCachedSource(root: string, name: Corpus, key: string, keep = new Set<string>()) {
	for (const slot of await generations(root, name)) await table(root, name, slot).retain(key, keep);
}

export async function clearCorpus(root: string, name: Corpus) {
	for (const slot of await generations(root, name)) {
		await table(root, name, slot).prune(new Set());
		if (slot) await rmdir(join(root, name, slot));
	}
	await unlink(join(root, name, 'generation.json')).catch((e: NodeJS.ErrnoException) => { if (e.code !== 'ENOENT') throw e; });
}

/** Resume a partial generation after interruption. Keep the old complete one until publication.
 * Source deletions and exclusions always cross generation boundaries. */
export async function prepareCache(root: string, name: Corpus, space: string, rebuild: boolean, keep: Set<string>, valid: () => boolean) {
	const dir = join(root, name);
	await ensurePrivateStoredDirectory(dir);
	const path = join(dir, 'generation.json');
	const manifest = await readStoredJson(path) as Manifest | undefined;
	const check = () => { if (!valid()) throw new Error('Obsolete index generation.'); };
	const active = manifest?.active ?? { space };
	for (const slot of [active.slot, manifest?.pending?.slot]) if (slot !== undefined && !validSlot.test(slot)) throw new Error('Invalid generation.');
	const pending: Generation | undefined = !rebuild && manifest?.pending?.space === space ? manifest.pending
		: !rebuild && active.space === space ? undefined : { space, slot: 'generation-' + randomUUID() };
	const selected = pending ?? active;
	if (selected.slot) await ensurePrivateStoredDirectory(join(dir, selected.slot));
	check();
	await writeStoredJson(path, { active, pending }, check);
	const cleanup = async (complete: boolean) => {
		for (const slot of await generations(root, name)) {
			check();
			const current = slot === selected.slot || (!complete && slot === active.slot);
			if (!current) {
				await table(root, name, slot).prune(new Set());
				if (slot) await rmdir(join(dir, slot));
			} else if (!complete) await table(root, name, slot).prune(keep);
		}
	};
	await cleanup(false);
	let published = !pending;
	return {
		table: table(root, name, selected.slot),
		legacy: !selected.slot,
		async publish() {
			if (published) return;
			check();
			await writeStoredJson(path, { active: selected }, check);
			published = true;
			await cleanup(true);
		},
	};
}

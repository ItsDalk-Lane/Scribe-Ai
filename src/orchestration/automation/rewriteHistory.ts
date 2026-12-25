import { randomUUID } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { parse } from 'yaml';
import { ensurePrivateStoredDirectory, ensureStoredDirectory, openStoredFile, writeStoredJson, writeStoredText } from '../storage/jsonFile';
import { SCRIBE_DATA_DIRECTORY } from '../storage/paths';

const properties = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)^---[ \t]*(?:\r?\n|$)/mu;
const history = 'rewrite-history';

export function propertyBlock(source: string): RegExpExecArray | undefined {
	const block = properties.exec(source);
	return block?.index === 0 ? block : undefined;
}

export function needsRewriteReview(before: string, after: string): boolean {
	const oldBlock = propertyBlock(before), newBlock = propertyBlock(after);
	if (oldBlock && !newBlock) return true;
	if (oldBlock && newBlock && oldBlock[1] !== newBlock[1]) {
		// 空块、仅含注释或格式损坏的属性也不能视作保留了原有属性。
		const keys = (text: string) => {
			const value: unknown = parse(text);
			return value && typeof value === 'object' && !Array.isArray(value) ? Object.keys(value) : [];
		};
		try {
			const prior = keys(oldBlock[1]!);
			const next = new Set(keys(newBlock[1]!));
			if (prior.length && !prior.some(key => next.has(key))) return true;
		} catch { return true; }
	}
	const length = (source: string, block?: RegExpExecArray) => source.slice(block?.[0].length ?? 0).replace(/\s/gu, '').length;
	return length(after, newBlock) < length(before, oldBlock) * 0.6;
}

async function verifiedCopy(directory: string, name: string, source: string, signal: AbortSignal) {
	const path = join(directory, name);
	await writeStoredText(path, source, () => signal.throwIfAborted());
	const { file } = await openStoredFile(path, true);
	try {
		if (await file.readFile('utf8') !== source) throw new Error('改写副本校验失败，未覆盖原稿。');
	} finally { await file.close(); }
}

export async function saveRewrite(root: string, path: string, original: string, draft: string | undefined, signal: AbortSignal) {
	const data = join(await realpath(root), SCRIBE_DATA_DIRECTORY);
	await ensureStoredDirectory(data);
	const id = randomUUID();
	const directory = join(data, history, id);
	await ensurePrivateStoredDirectory(dirname(directory));
	await ensurePrivateStoredDirectory(directory);
	await writeStoredJson(join(directory, 'source.json'), { path, createdAt: Date.now() });
	if (draft !== undefined) await verifiedCopy(directory, 'draft.md', draft, signal);
	await verifiedCopy(directory, 'original.md', original, signal);
	return id;
}

export async function rewriteDirectory(data: string, id: string): Promise<string> {
	if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(id)) throw new Error('无效的改写记录。');
	const directory = join(await realpath(dirname(data)), basename(data), history, id);
	if (await realpath(directory) !== directory || !(await lstat(directory)).isDirectory()) throw new Error('改写记录目录不可用。');
	return directory;
}

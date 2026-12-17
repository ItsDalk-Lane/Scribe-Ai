import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, open, realpath, rename, unlink } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import { ensurePrivateStoredDirectory, openStoredFile, readStoredJson, storageStat, writeStoredJson } from './jsonFile';
import { conversationIdPattern, scribeConversationPaths } from './paths';
import { hasFileErrorCode } from '../../tools/support/pathUtils';

export const aliasFile = 'asset-paths.json';
const assetPattern = /\.scribe-ai[\\/](?:(?:cache[\\/][\w-]+[\\/]|backups[\\/]|conversations[\\/][\w-]+[\\/](?:cache|backups)[\\/])[\w.-]+(?:[\\/][\w.-]+)*[\\/][\w.-]*[\w-]|conversations[\\/][\w-]+[\\/]views[\\/][a-z0-9]+(?:-[a-z0-9]+)*\.html)/gu;

export function assetPaths(value: string): string[] {
	return [...value.matchAll(assetPattern)].map(([path]) => path.replaceAll('\\', '/'))
		.filter((path) => path.split('/').every((part) => part !== '.' && part !== '..'));
}

export function structuredAssetPaths(value: unknown): string[] {
	const files = new Set<string>();
	const keys = new Set(['path', 'backup', 'undo', 'spillPath', 'stdout', 'stderr', 'target']);
	function visit(item: unknown) {
		if (!item || typeof item !== 'object') return;
		if (Array.isArray(item)) { for (const child of item) visit(child); return; }
		const object = item as Record<string, unknown>;
		for (const [key, child] of Object.entries(object)) {
			if (keys.has(key) && typeof child === 'string') for (const path of assetPaths(child)) files.add(path);
			else if (!['snapshot', 'body', 'raw', 'input', 'arguments', 'approval'].includes(key)) visit(child);
		}
		if (object.role === 'tool' && object.toolName === 'BackupFile' && typeof object.content === 'string') {
			try {
				const receipt = JSON.parse(object.content) as { backup?: unknown } | null;
				if (typeof receipt?.backup === 'string') for (const path of assetPaths(receipt.backup)) files.add(path);
			} catch { /* Skip non-receipt tool replies. */ }
		}
	}
	visit(value);
	return [...files];
}

export async function loadAssetPaths(directory: string): Promise<Map<string, string>> {
	const data = await readStoredJson(join(directory, aliasFile));
	const paths = new Map<string, string>();
	if (data === undefined) return paths;
	if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('对话附件映射无效。');
	const id = relative(dirname(directory), directory);
	for (const [from, to] of Object.entries(data)) {
		if (assetPaths(from)[0] !== from || typeof to !== 'string' || assetPaths(to)[0] !== to
			|| !to.startsWith(`.scribe-ai/conversations/${id}/`)) throw new Error('对话附件映射无效。');
		paths.set(from, to);
	}
	return paths;
}

export async function saveAssetPaths(directory: string, paths: ReadonlyMap<string, string>): Promise<void> {
	if (paths.size) await writeStoredJson(join(directory, aliasFile), Object.fromEntries(paths));
}

/** Project old local paths for recovery without changing historic request payloads on disk. */
export function projectAssetPaths<T>(value: T, paths: ReadonlyMap<string, string>): T {
	if (!paths.size) return value;
	function project(item: unknown): unknown {
		if (typeof item === 'string') return item.replace(assetPattern, (path) => {
			const target = paths.get(path.replaceAll('\\', '/'));
			return target && path.includes('\\') ? target.replaceAll('/', '\\') : target ?? path;
		});
		if (Array.isArray(item)) return item.map(project);
		if (item && typeof item === 'object') return Object.fromEntries(Object.entries(item)
			.map(([key, child]) => [key, key === 'snapshot' ? child : project(child)]));
		return item;
	}
	return project(value) as T;
}

async function digest(path: string) {
	const { file } = await openStoredFile(path, true);
	const hash = createHash('sha256');
	try {
		for await (const chunk of file.createReadStream({ autoClose: false })) hash.update(chunk as Buffer);
		return hash.digest('hex');
	} finally { await file.close(); }
}

export async function verifiedCopy(root: string, source: string, target: string): Promise<string> {
	if (await realpath(source) !== source) throw new Error('对话迁移源路径已变化。');
	let directory = root;
	for (const part of relative(root, dirname(target)).split(sep)) {
		if (part === '..') throw new Error('对话迁移目标必须位于私有目录。');
		directory = join(directory, part);
		await ensurePrivateStoredDirectory(directory);
	}
	const expected = await digest(source);
	if (!await storageStat(target)) {
		const temporary = join(dirname(target), `.migration-${randomUUID()}.tmp`);
		try {
			await copyFile(source, temporary, constants.COPYFILE_EXCL);
			const file = await open(temporary, 'r+');
			try { await file.chmod(0o600); await file.sync(); } finally { await file.close(); }
			if (await digest(temporary) !== expected) throw new Error('对话迁移期间文件发生变化。');
			if (!await storageStat(target)) await rename(temporary, target);
		} finally {
			await unlink(temporary).catch((error: unknown) => {
				if (!hasFileErrorCode(error, 'ENOENT')) throw error;
			});
		}
	}
	if (await digest(target) !== expected || await digest(source) !== expected) throw new Error('对话文件副本校验失败，保留原文件。');
	return expected;
}

export async function removeVerifiedSource(source: string, expected: string): Promise<void> {
	if (!await storageStat(source)) return;
	if (await realpath(source) !== source || await digest(source) !== expected) throw new Error('对话迁移源文件在核对后发生变化。');
	await unlink(source);
}

export async function copyConversationAssets(vault: string, id: string, paths: Iterable<string>, inherited = new Map<string, string>()) {
	const root = scribeConversationPaths(vault).conversations;
	if (!conversationIdPattern.test(id)) throw new Error('对话编号无效。');
	const aliases = new Map<string, string>();
	for (const source of new Set(paths)) {
		const original = inherited.get(source) ?? source;
		const [, group, owner, ...rest] = original.split('/');
		const suffix = group === 'conversations' ? rest.join('/') : group === 'cache' ? ['cache', ...rest].join('/') : [group, owner, ...rest].join('/');
		const target = `.scribe-ai/conversations/${id}/${suffix}`;
		const file = join(vault, original);
		// 技能授权范围记的是目录，正文里也会提到目录；只有普通文件才是可复制的附件。
		if (!(await storageStat(file))?.isFile()) continue;
		if (target !== original) await verifiedCopy(root, file, join(vault, target));
		else if (await realpath(file) !== file) throw new Error('对话附件的存储位置已变化。');
		if (source !== target) aliases.set(source, target);
		if (original !== target) aliases.set(original, target);
	}
	return aliases;
}

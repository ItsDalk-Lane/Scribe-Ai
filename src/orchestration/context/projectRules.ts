import { Buffer } from 'node:buffer';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import { withinWorkspace } from '../workspace';
import { hasFileErrorCode } from '../../tools/support/pathUtils';

const filename = 'AGENTS.md';
const fileLimit = 32_768;
const totalLimit = 65_536;
const excluded = new Set(['.git', '.hg', '.svn', '.scribe-ai', 'node_modules', 'vendor', '.venv', 'venv', 'bower_components', 'third_party', 'third-party']);

export function excludedProjectDirectory(name: string): boolean {
	return excluded.has(name.toLowerCase());
}

export interface ProjectRules {
	include(path: string, directory?: boolean): Promise<boolean>;
	context(): string;
	incomplete(): boolean;
	entries?(): { folder: string; path: string; text: string }[];
	inspectFolder?(folder: string): Promise<string | undefined>;
}

export function createProjectRules(root: string, signal: AbortSignal, canRead: (path: string) => boolean): ProjectRules {
	const delivered = new Map<string, string>();
	const acknowledged = new Set<string>();
	const pending = new Map<string, Promise<string | undefined>>();
	let size = 0;
	let incomplete = false;

	async function load(folder: string): Promise<string | undefined> {
		const path = join(folder, filename);
		if (!canRead(path)) return undefined;
		try {
			if (await realpath(folder) !== folder) { incomplete = true; return; }
			const info = await lstat(path);
			if (!info.isFile() || info.nlink !== 1 || info.size > fileLimit || size + info.size > totalLimit) {
				incomplete = true;
				return;
			}
			const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
			try {
				const actual = await handle.stat();
				if (!actual.isFile() || actual.dev !== info.dev || actual.ino !== info.ino || actual.nlink !== 1
					|| await realpath(path) !== path) { incomplete = true; return; }
				const bytes = Buffer.alloc(fileLimit + 1);
				const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
				const after = await handle.stat();
				if (bytesRead !== info.size || after.mtimeMs !== info.mtimeMs || after.ctimeMs !== info.ctimeMs
					|| size + bytesRead > totalLimit) { incomplete = true; return; }
				size += bytesRead;
				const content = bytes.subarray(0, bytesRead).toString('utf8').trim();
				return content ? `Applicable directory ${folder}\nRule file ${path}\n${content}` : undefined;
			} finally { await handle.close(); }
		} catch (error) {
			if (!hasFileErrorCode(error, 'ENOENT')) incomplete = true;
		}
		return undefined;
	}

	/** 只读核对某个目录当前的规则文件（不进入本次交付、不占用读取预算），用于回放历史检查点。 */
	async function inspectFolder(folder: string): Promise<string | undefined> {
		if (!withinWorkspace(root, folder)) return undefined;
		const path = join(folder, filename);
		if (!canRead(path)) return undefined;
		try {
			if (await realpath(folder) !== folder) return undefined;
			const info = await lstat(path);
			if (!info.isFile() || info.nlink !== 1 || info.size > fileLimit) return undefined;
			const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
			try {
				const actual = await handle.stat();
				if (!actual.isFile() || actual.dev !== info.dev || actual.ino !== info.ino || actual.nlink !== 1
					|| await realpath(path) !== path) return undefined;
				const bytes = Buffer.alloc(fileLimit + 1);
				const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
				const after = await handle.stat();
				if (bytesRead !== info.size || after.mtimeMs !== info.mtimeMs || after.ctimeMs !== info.ctimeMs) return undefined;
				const content = bytes.subarray(0, bytesRead).toString('utf8').trim();
				return content ? `Applicable directory ${folder}\nRule file ${path}\n${content}` : undefined;
			} finally { await handle.close(); }
		} catch { return undefined; }
	}

	async function include(path: string, directory = false): Promise<boolean> {
		if (!withinWorkspace(root, path)) return false;
		const folders: string[] = [];
		for (let current = directory || path === root ? path : dirname(path); withinWorkspace(root, current); current = dirname(current)) {
			folders.unshift(current);
			if (current === root) break;
			if (folders.length >= 48) { incomplete = true; folders.unshift(root); break; }
		}
		let added = false;
		for (const folder of folders) {
			signal.throwIfAborted();
			if (relative(root, folder).split(sep).some(excludedProjectDirectory)) break;
			let entry = pending.get(folder);
			if (!entry) {
				if (pending.size >= 100 || size >= totalLimit) { incomplete = true; break; }
				entry = load(folder);
				pending.set(folder, entry);
			}
			const text = await entry;
			if (text && !acknowledged.has(folder)) { delivered.set(folder, text); added = true; }
		}
		return added;
	}

	const entries = () => [...delivered].sort(([left], [right]) => left.split(sep).length - right.split(sep).length)
		.map(([folder, text]) => ({ folder, path: join(folder, filename), text }));
	return {
		include,
		entries,
		inspectFolder,
		context() {
			for (const folder of delivered.keys()) acknowledged.add(folder);
			return entries().map(({ text }) => text).join('\n\n');
		},
		incomplete: () => incomplete,
	};
}

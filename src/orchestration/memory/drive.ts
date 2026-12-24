import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, mkdir, open, readdir, realpath, rename, unlink } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { safeMemoryRelativePath } from './paths';
import { MemoryConflictError, MemoryError } from './types';

export type MemoryFileText = string | null;

/** 记忆文件操作抽象：读、列、条件写入、移动。所有实现都必须拒绝越界、链接和覆盖普通文件。 */
export interface MemoryDrive {
	listMarkdown(folder: string): Promise<string[]>;
	exists(path: string): Promise<boolean>;
	read(path: string): Promise<MemoryFileText>;
	mkdir(path: string): Promise<void>;
	/** 仅当目标当前内容严格等于 before 时改为 after；after 为 null 表示删除。 */
	change(path: string, before: MemoryFileText, after: MemoryFileText): Promise<void>;
	/** 仅当源文件当前内容严格等于 before 且目标不存在时移动。 */
	move(path: string, to: string, before: string): Promise<void>;
}

function hasCode(error: unknown, code: string): boolean {
	return error instanceof Error && 'code' in error && error.code === code;
}

function unsafe(message: string): MemoryError {
	return new MemoryError('unsafe-path', message);
}

function checkRelative(path: string, file = true): string {
	const safe = safeMemoryRelativePath(path);
	if (!safe || (file && !safe.endsWith('.md'))) throw unsafe('记忆路径不安全或不是 Markdown 文件。');
	return safe;
}

function within(root: string, target: string): boolean {
	const suffix = relative(root, target);
	return suffix !== '' && suffix !== '..' && !suffix.startsWith('..' + sep) && !suffix.startsWith(sep);
}

async function missing(path: string): Promise<boolean> {
	return lstat(path).then(() => false, (error: unknown) => {
		if (hasCode(error, 'ENOENT')) return true;
		throw error;
	});
}

/**
 * 临时目录实现：供测试和桌面端文件兜底使用。写入先落临时文件，再在不覆盖的前提下发布。
 */
export function createMemoryFileDrive(vaultRoot: string): MemoryDrive {
	let canonical: Promise<string> | undefined;
	const root = () => (canonical ??= realpath(vaultRoot));

	async function assertChain(path: string): Promise<string> {
		const vault = await root();
		const absolute = resolve(vault, path);
		if (!within(vault, absolute)) throw unsafe('记忆路径超出当前库。');
		let current = vault;
		for (const part of path.split('/')) {
			current = join(current, part);
			const stat = await lstat(current).catch((error: unknown) => {
				if (hasCode(error, 'ENOENT')) return undefined;
				throw error;
			});
			if (!stat) break;
			if (stat.isSymbolicLink() || !(stat.isDirectory() || stat.isFile())) throw unsafe('记忆路径包含链接或特殊文件。');
			if (stat.isFile() && (stat.nlink !== 1 || current !== absolute)) throw unsafe('记忆路径包含普通文件或硬链接。');
			if (await realpath(current) !== current) throw unsafe('记忆路径包含符号链接。');
		}
		return absolute;
	}

	async function regular(path: string): Promise<{ absolute: string; text: string } | undefined> {
		const safe = checkRelative(path);
		const absolute = await assertChain(safe);
		const stat = await lstat(absolute).catch((error: unknown) => {
			if (hasCode(error, 'ENOENT')) return undefined;
			throw error;
		});
		if (!stat) return undefined;
		if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1) throw unsafe('记忆文件必须是普通文件且不能是链接。');
		if (await realpath(absolute) !== absolute) throw unsafe('记忆文件路径包含符号链接。');
		const handle = await open(absolute, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
		try {
			const meta = await handle.stat();
			if (!meta.isFile() || meta.nlink !== 1 || meta.ino !== stat.ino || meta.dev !== stat.dev) throw unsafe('记忆文件在读取时发生变化。');
			return { absolute, text: await handle.readFile('utf8') };
		} finally {
			await handle.close();
		}
	}

	async function ensureDirectory(path: string): Promise<string> {
		const safe = safeMemoryRelativePath(path);
		if (!safe) throw unsafe('记忆目录不安全。');
		const vault = await root();
		const absolute = resolve(vault, safe);
		if (!within(vault, absolute)) throw unsafe('记忆目录超出当前库。');
		let current = vault;
		for (const part of safe.split('/')) {
			current = join(current, part);
			let stat = await lstat(current).catch((error: unknown) => {
				if (hasCode(error, 'ENOENT')) return undefined;
				throw error;
			});
			if (!stat) {
				await mkdir(current, { mode: 0o700 }).catch((error: unknown) => {
					if (!hasCode(error, 'EEXIST')) throw error;
				});
				stat = await lstat(current);
			}
			if (stat.isSymbolicLink() || !stat.isDirectory()) throw unsafe('记忆目录包含链接或普通文件。');
			if (await realpath(current) !== current) throw unsafe('记忆目录包含符号链接。');
		}
		return absolute;
	}

	async function publish(absolute: string, text: string, createOnly: boolean) {
		const temporary = join(dirname(absolute), `.scribe-memory-${randomUUID()}.tmp`);
		const handle = await open(temporary, 'wx', 0o600);
		try {
			try {
				await handle.writeFile(text, 'utf8');
				await handle.sync();
			} finally {
				await handle.close();
			}
			if (createOnly) {
				try {
					await link(temporary, absolute);
				} catch (error) {
					if (hasCode(error, 'EEXIST')) throw new MemoryConflictError('目标位置已被其他文件占用，未覆盖。', { path: absolute });
					throw error;
				}
			} else {
				await rename(temporary, absolute);
			}
		} finally {
			await unlink(temporary).catch(() => {});
		}
	}

	return {
		async listMarkdown(folder) {
			const safe = safeMemoryRelativePath(folder);
			if (!safe) throw unsafe('记忆目录不安全。');
			const vault = await root();
			const base = resolve(vault, safe);
			if (!within(vault, base)) throw unsafe('记忆目录超出当前库。');
			const result: string[] = [];
			async function walk(directory: string, prefix: string) {
				const entries = await readdir(directory, { withFileTypes: true }).catch((error: unknown) => {
					if (hasCode(error, 'ENOENT')) return [];
					throw error;
				});
				for (const entry of entries) {
					if (entry.name.startsWith('.')) continue;
					const absolute = join(directory, entry.name);
					const path = prefix + entry.name;
					const stat = await lstat(absolute).catch(() => undefined);
					if (!stat || stat.isSymbolicLink()) continue;
					if (stat.isDirectory()) {
						if (await realpath(absolute) !== absolute) continue;
						await walk(absolute, path + '/');
					} else if (stat.isFile() && stat.nlink === 1 && entry.name.endsWith('.md') && safeMemoryRelativePath(path)) {
						result.push(path);
					}
				}
			}
			await walk(base, safe + '/');
			return result.sort();
		},
		async exists(path) {
			const safe = checkRelative(path);
			try {
				await assertChain(safe);
			} catch (error) {
				if (error instanceof MemoryError) return false;
				throw error;
			}
			return !(await missing(resolve(await root(), safe)));
		},
		async read(path) {
			return (await regular(path))?.text ?? null;
		},
		async mkdir(path) {
			await ensureDirectory(path);
		},
		async change(path, before, after) {
			const safe = checkRelative(path);
			const existing = await regular(safe);
			const current = existing?.text ?? null;
			if (current !== before) throw new MemoryConflictError('记忆文件内容已变化，拒绝覆盖。', { path: safe });
			if (after === null) {
				if (before === null) throw new MemoryConflictError('目标文件不存在，无法删除。', { path: safe });
				await unlink(existing!.absolute).catch((error: unknown) => {
					if (hasCode(error, 'ENOENT')) throw new MemoryConflictError('记忆文件已被其他操作删除。', { path: safe });
					throw error;
				});
				return;
			}
			if (before === after) return;
			const absolute = await ensureDirectory(safe.slice(0, Math.max(0, safe.lastIndexOf('/'))));
			const target = join(absolute, safe.slice(safe.lastIndexOf('/') + 1));
			if (before === null) {
				if (!(await missing(target))) throw new MemoryConflictError('目标位置已有文件，拒绝覆盖普通文件。', { path: safe });
				await publish(target, after, true);
				return;
			}
			const recheck = await regular(safe).catch(() => undefined);
			if (!recheck || recheck.text !== before) throw new MemoryConflictError('记忆文件在写入前发生变化。', { path: safe });
			await publish(recheck.absolute, after, false);
		},
		async move(path, to, before) {
			const source = checkRelative(path);
			const target = checkRelative(to);
			if (source === target) throw new MemoryConflictError('移动目标与源路径相同。');
			const current = await regular(source);
			if (!current || current.text !== before) throw new MemoryConflictError('记忆文件内容已变化，拒绝移动。', { path: source });
			if (!(await missing(join(await root(), target)))) throw new MemoryConflictError('移动目标已存在，拒绝覆盖。', { path: target });
			const directory = await ensureDirectory(target.slice(0, Math.max(0, target.lastIndexOf('/'))));
			const destination = join(directory, target.slice(target.lastIndexOf('/') + 1));
			if (!(await missing(destination))) throw new MemoryConflictError('移动目标已存在，拒绝覆盖。', { path: target });
			await rename(current.absolute, destination);
		},
	};
}

export interface MemoryVaultFile {
	path: string;
	extension?: string;
}

/** 与现有 Obsidian Vault 接口结构兼容的最小子集。 */
export interface MemoryVaultLike {
	configDir?: string;
	adapter?: { getBasePath?: () => string; remove?: (path: string) => Promise<void> };
	getMarkdownFiles(): MemoryVaultFile[];
	getFileByPath(path: string): MemoryVaultFile | null;
	getAbstractFileByPath(path: string): unknown;
	read(file: MemoryVaultFile): Promise<string>;
	create(path: string, data: string): Promise<unknown>;
	createFolder(path: string): Promise<unknown>;
	process(file: MemoryVaultFile, apply: (current: string) => string): Promise<string>;
	rename(file: MemoryVaultFile, path: string): Promise<void>;
	trash(file: MemoryVaultFile, system?: boolean): Promise<void>;
}

/**
 * 接入现有 Obsidian Vault 的实现，沿用小说工作台的路径检查与宿主条件写入思路。
 * 外部已打开的编辑器缓冲区不在本层处理，由版本哈希在系统层阻断覆盖。
 */
export function createMemoryVaultDrive(vault: MemoryVaultLike): MemoryDrive {
	const configDir = (vault.configDir ?? '').replace(/\/+$/u, '');
	const base = typeof vault.adapter?.getBasePath === 'function' ? vault.adapter.getBasePath() : '';
	let boundary: Promise<string> | undefined;

	function check(path: string, file = true): string {
		const safe = checkRelative(path, file);
		const lower = safe.toLowerCase();
		if (configDir && (lower === configDir.toLowerCase() || lower.startsWith(configDir.toLowerCase() + '/'))) {
			throw unsafe('不能读写 Obsidian 配置目录。');
		}
		return safe;
	}

	async function assertChain(path: string): Promise<string | undefined> {
		if (!base) return undefined;
		const root = await (boundary ??= realpath(base));
		const absolute = resolve(root, path);
		if (!within(root, absolute)) throw unsafe('记忆路径超出当前库。');
		let current = root;
		for (const part of path.split('/')) {
			current = join(current, part);
			const stat = await lstat(current).catch((error: unknown) => {
				if (hasCode(error, 'ENOENT')) return undefined;
				throw error;
			});
			if (!stat) break;
			if (stat.isSymbolicLink() || !(stat.isDirectory() || stat.isFile())) throw unsafe('记忆路径包含链接或特殊文件。');
			if (stat.isFile() && (stat.nlink !== 1 || current !== absolute)) throw unsafe('记忆路径包含普通文件或硬链接。');
			if (await realpath(current) !== current) throw unsafe('记忆路径包含符号链接。');
		}
		return absolute;
	}

	function diskFile(path: string): MemoryVaultFile {
		const file = vault.getFileByPath(path);
		if (!file) throw new MemoryConflictError('记忆文件不存在。', { path });
		return file;
	}

	function parentOf(path: string): string {
		return path.slice(0, Math.max(0, path.lastIndexOf('/')));
	}

	async function mkdir(path: string): Promise<void> {
		const safe = check(path, false);
		if (base) {
			const absolute = await assertChain(safe);
			if (absolute && await lstat(absolute).then(stat => stat.isDirectory(), () => false)) return;
		}
		const parent = parentOf(safe);
		if (parent) await mkdir(parent);
		if (base) {
			const absolute = await assertChain(safe);
			if (absolute && await lstat(absolute).then(stat => stat.isDirectory(), () => false)) return;
		}
		if (vault.getAbstractFileByPath(safe)) {
			if (base && await lstat(resolve(await (boundary ??= realpath(base)), safe)).then(stat => stat.isDirectory(), () => false)) return;
			throw new MemoryConflictError('目标位置已有同名文件或目录。', { path: safe });
		}
		await vault.createFolder(safe);
		await assertChain(safe);
	}

	async function removeExisting(safe: string, file: MemoryVaultFile, before: string) {
		const disk = await vault.read(file);
		if (disk !== before) throw new MemoryConflictError('记忆文件内容已变化，拒绝删除。', { path: safe });
		if (vault.getFileByPath(safe) !== file) throw new MemoryConflictError('记忆文件已被其他操作替换。', { path: safe });
		await assertChain(safe);
		// 彻底清除不进系统回收站，避免旧正文被恢复。
		if (vault.adapter?.remove) await vault.adapter.remove(safe);
		else await vault.trash(file, true);
	}

	return {
		async listMarkdown(folder) {
			const safe = check(folder, false);
			return vault.getMarkdownFiles().map(file => file.path)
				.filter(path => {
					if (!path.startsWith(safe + '/')) return false;
					try { return check(path) === path; } catch { return false; }
				})
				.sort();
		},
		async exists(path) {
			const safe = check(path);
			await assertChain(safe);
			return vault.getAbstractFileByPath(safe) !== null;
		},
		async read(path) {
			const safe = check(path);
			const file = vault.getFileByPath(safe);
			if (!file) {
				const absolute = await assertChain(safe);
				if (vault.getAbstractFileByPath(safe) || (absolute && !(await missing(absolute)))) {
					throw new MemoryConflictError('目标不是普通记忆文件。', { path: safe });
				}
				return null;
			}
			await assertChain(safe);
			return vault.read(file);
		},
		mkdir: async (path) => { await mkdir(path); },
		async change(path, before, after) {
			const safe = check(path);
			const file = vault.getFileByPath(safe);
			if (file) {
				const disk = await vault.read(file);
				if (disk !== before) throw new MemoryConflictError('记忆文件内容已变化，拒绝覆盖。', { path: safe });
				if (after === null) {
					if (before === null) throw new MemoryConflictError('目标文件不存在，无法删除。', { path: safe });
					await removeExisting(safe, file, before);
					return;
				}
				if (before === after) return;
				await assertChain(safe);
				await vault.process(file, current => {
					if (vault.getFileByPath(safe) !== file) throw new MemoryConflictError('记忆文件已被其他操作替换。', { path: safe });
					if (current !== before) throw new MemoryConflictError('记忆文件内容已变化，拒绝覆盖。', { path: safe });
					return after;
				});
				return;
			}
			if (after === null) throw new MemoryConflictError('目标文件不存在，无法删除。', { path: safe });
			if (before !== null) throw new MemoryConflictError('记忆文件不存在或已被外部删除。', { path: safe });
			if (vault.getAbstractFileByPath(safe)) throw new MemoryConflictError('目标位置已有同名文件或目录，拒绝覆盖。', { path: safe });
			const parent = parentOf(safe);
			if (parent) await mkdir(parent);
			await assertChain(safe);
			if (vault.getAbstractFileByPath(safe)) throw new MemoryConflictError('目标位置已有同名文件或目录，拒绝覆盖。', { path: safe });
			await vault.create(safe, after);
		},
		async move(path, to, before) {
			const source = check(path);
			const target = check(to);
			if (source === target) throw new MemoryConflictError('移动目标与源路径相同。');
			const file = diskFile(source);
			const disk = await vault.read(file);
			if (disk !== before) throw new MemoryConflictError('记忆文件内容已变化，拒绝移动。', { path: source });
			if (vault.getFileByPath(target) || vault.getAbstractFileByPath(target)) throw new MemoryConflictError('移动目标已存在，拒绝覆盖。', { path: target });
			const parent = parentOf(target);
			if (parent) await mkdir(parent);
			await assertChain(source);
			await vault.rename(file, target);
		},
	};
}
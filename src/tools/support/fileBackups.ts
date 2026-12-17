import type { Buffer } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import { realpathSync, type Stats } from 'node:fs';
import { open, realpath, rename, unlink } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { join, posix, relative, resolve, sep } from 'node:path';
import { ensureStoredDirectory, storageStat } from '../../orchestration/storage/jsonFile';
import { conversationDirectory, SCRIBE_DATA_DIRECTORY, scribeConversationPaths } from '../../orchestration/storage/paths';
import type { ToolContext } from '../../types';
import { privateProjectPath, withinWorkspace } from '../../orchestration/workspace';
import { hasFileErrorCode, openToolFile, recheckToolPath } from './pathUtils';
import type { ResolvedToolPath } from './pathUtils';

const missingBackup = '备份目录在保存期间发生变化，请重试。';

function protectedNotePath(name: string | undefined, config: string) {
	if (name === undefined) return true;
	const path = name.toLowerCase();
	return path === SCRIBE_DATA_DIRECTORY || path.startsWith(SCRIBE_DATA_DIRECTORY + posix.sep)
		|| path === config || path.startsWith(config + posix.sep);
}

export function isSensitiveFile(ctx: ToolContext, path: ResolvedToolPath): boolean {
	if (ctx.task.request.workspace?.mode === 'directory') {
		const vault = ctx.vaultRoot ?? ctx.cwd;
		const protectedRoots = [resolve(vault, SCRIBE_DATA_DIRECTORY), resolve(vault, ctx.app.vault.configDir)]
			.flatMap(root => {
				try { return [root, realpathSync.native(root)]; }
				catch { return [root]; }
			});
		return [path.absolutePath, path.requestedPath].some((candidate) => !withinWorkspace(ctx.cwd, candidate)
			|| protectedRoots.some((root) => withinWorkspace(root, candidate)) || privateProjectPath(candidate));
	}
	const config = ctx.app.vault.configDir.toLowerCase();
	return protectedNotePath(path.requestedVaultPath, config)
		|| (path.requestedVaultPath !== path.vaultPath && protectedNotePath(path.vaultPath, config));
}

function sameVersion(now: Stats, before: Stats): boolean {
	return now.isFile() && now.nlink === 1 && now.dev === before.dev && now.ino === before.ino
		&& now.size === before.size && now.mtimeMs === before.mtimeMs && now.ctimeMs === before.ctimeMs;
}

async function hashFile(file: FileHandle, stat: Stats, signal: AbortSignal, copy?: FileHandle): Promise<string> {
	const hash = createHash('sha256');
	const stream = file.createReadStream({ autoClose: false, signal }) as AsyncIterable<Buffer>;
	for await (const chunk of stream) {
		hash.update(chunk);
		if (copy) await copy.writeFile(chunk, { signal });
	}
	if (!sameVersion(await file.stat(), stat)) throw new Error('文件在读取期间发生变化，请重试。');
	signal.throwIfAborted();
	return hash.digest('hex');
}

export async function sourceFingerprint(ctx: ToolContext, path: ResolvedToolPath, copy?: FileHandle): Promise<string> {
	if (!path.stat?.isFile()) throw new Error('请选择一个普通文件。');
	const { file } = await openToolFile(path);
	try {
		return await hashFile(file, path.stat, ctx.signal, copy);
	} finally {
		await file.close();
	}
}

async function backupDirectory(ctx: ToolContext, create = false) {
	if (!/^[a-z0-9][a-z0-9-]{0,95}$/iu.test(ctx.task.id)) throw new Error('备份任务编号无效。');
	const vault = await realpath(ctx.vaultRoot ?? ctx.cwd);
	const paths = scribeConversationPaths(vault);
	const conversation = conversationDirectory(paths.conversations, ctx.diagnosticOwner ?? ctx.task.request.conversationId);
	const backups = join(conversation, 'backups');
	const directory = join(backups, ctx.task.id);
	const uid = process.getuid?.();
	for (const path of [paths.root, paths.conversations, conversation, backups, directory]) {
		if (create) await ensureStoredDirectory(path);
		const stat = await storageStat(path);
		if (!stat?.isDirectory() || (uid !== undefined && (stat.uid !== uid || (stat.mode & 0o022) !== 0))
			|| relative(path, await realpath(path)) !== '') throw new Error('当前笔记库的备份目录不可用。');
	}
	ctx.signal.throwIfAborted();
	return { vault, directory };
}

function backupFilename(path: ResolvedToolPath, fingerprint: string): string {
	return createHash('sha256').update(JSON.stringify([path.absolutePath, fingerprint])).digest('hex') + '.bak';
}

export async function saveFileBackup(ctx: ToolContext, path: ResolvedToolPath) {
	const { vault, directory } = await backupDirectory(ctx, true);
	const temporary = join(directory, randomUUID() + '.tmp');
	const copy = await open(temporary, 'wx', 0o600);
	try {
		let fingerprint: string;
		try {
			const current = await recheckToolPath(ctx, path, 'write');
			fingerprint = await sourceFingerprint(ctx, current, copy);
			await copy.sync();
		} finally {
			await copy.close();
		}
		if ((await backupDirectory(ctx)).directory !== directory) throw new Error(missingBackup);
		const backup = join(directory, backupFilename(path, fingerprint));
		await rename(temporary, backup);
		return { source: path.displayPath, ...(ctx.task.request.workspace?.mode === 'directory' && { target: path.absolutePath }), backup: ctx.task.request.workspace?.mode === 'directory'
			? backup : relative(vault, backup).split(sep).join('/') };
	} finally {
		await unlink(temporary).catch((error: unknown) => {
			if (!hasFileErrorCode(error, 'ENOENT')) throw error;
		});
	}
}

import type { Buffer } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import { realpathSync, type Stats } from 'node:fs';
import { open, realpath, rename, unlink } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { join, posix, relative, resolve, sep } from 'node:path';
import { ensureStoredDirectory, openStoredFile, storageStat } from '../../orchestration/storage/jsonFile';
import { recordAfterCommit } from './completion';
import { conversationDirectory, SCRIBE_DATA_DIRECTORY, scribeConversationPaths } from '../../orchestration/storage/paths';
import type { ToolContext } from '../../types';
import { privateProjectPath, withinWorkspace } from '../../orchestration/workspace';
import { sameVersion, checkFileCommit, openToolFile, recheckToolPath } from './pathUtils';
import type { ResolvedToolPath } from './pathUtils';

const missingBackup = 'Backup directory changed while saving. Retry.';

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

async function hashFile(file: FileHandle, stat: Stats, signal: AbortSignal, copy?: FileHandle): Promise<string> {
	const hash = createHash('sha256');
	const stream = file.createReadStream({ autoClose: false, signal }) as AsyncIterable<Buffer>;
	for await (const chunk of stream) {
		hash.update(chunk);
		if (copy) await copy.writeFile(chunk, { signal });
	}
	if (!sameVersion(await file.stat(), stat)) throw new Error('File changed while reading. Retry.');
	signal.throwIfAborted();
	return hash.digest('hex');
}

export async function sourceFingerprint(ctx: ToolContext, path: ResolvedToolPath, copy?: FileHandle): Promise<string> {
	if (!path.stat?.isFile()) throw new Error('Select a regular file.');
	const { file } = await openToolFile(path);
	try {
		return await hashFile(file, path.stat, ctx.signal, copy);
	} finally {
		await file.close();
	}
}

async function backupDirectory(ctx: ToolContext, create = false) {
	if (!/^[a-z0-9][a-z0-9-]{0,95}$/iu.test(ctx.task.id)) throw new Error('Invalid backup task ID.');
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
			|| relative(path, await realpath(path)) !== '') throw new Error('Vault backup directory unavailable.');
	}
	ctx.signal.throwIfAborted();
	return { vault, directory };
}

export function backupFilename(absolutePath: string, fingerprint: string): string {
	return createHash('sha256').update(JSON.stringify([absolutePath, fingerprint])).digest('hex') + '.bak';
}

/** 删除前重新读取已发布的副本。大文件只做流式核验，小文件同时提供变更记录正文。 */
export async function verifyDeletionBackup(ctx: ToolContext, path: ResolvedToolPath, backup: string, textLimit: number) {
	const { vault, directory } = await backupDirectory(ctx);
	const actual = resolve(vault, backup);
	const invalid = 'Backup verification failed. File was not deleted.';
	if (await realpath(actual) !== actual) throw new Error(invalid);
	const { file, stat } = await openStoredFile(actual, true);
	try {
		if (stat.size !== path.stat?.size) throw new Error(invalid);
		const bytes = stat.size <= textLimit ? await file.readFile({ signal: ctx.signal }) : undefined;
		const fingerprint = bytes ? createHash('sha256').update(bytes).digest('hex') : await hashFile(file, stat, ctx.signal);
		if (join(directory, backupFilename(path.absolutePath, fingerprint)) !== actual || !sameVersion(await file.stat(), stat)) {
			throw new Error(invalid);
		}
		if (bytes && !bytes.includes(0)) {
			try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
			catch { /* 非 UTF-8 仅保存原始副本。 */ }
		}
		return undefined;
	} finally { await file.close(); }
}

export function recordBackup(ctx: ToolContext, path: string, backup: string) {
	return recordAfterCommit(ctx, 'checkpoint', () => ctx.recordAudit?.({
		kind: 'checkpoint', id: ctx.task.id, at: Date.now(), path, backup,
		...(ctx.toolCallId && { callId: ctx.toolCallId }),
	}));
}

// 自动备份已发布、目标操作未能确认时，只记录实际完成的备份。
export function recordBackupOnly(ctx: ToolContext, path: string, backup: string) {
	if (ctx.completion) ctx.completion.progress = { kind: 'backup', backup };
	return recordBackup(ctx, path, backup);
}

export async function saveFileBackup(ctx: ToolContext, path: ResolvedToolPath, expected?: string) {
	const { vault, directory } = await backupDirectory(ctx, true);
	const temporary = join(directory, randomUUID() + '.tmp');
	const copy = await open(temporary, 'wx', 0o600);
	try {
		let fingerprint: string;
		try {
			const current = await recheckToolPath(ctx, path, 'write');
			fingerprint = await sourceFingerprint(ctx, current, copy);
			if (expected && expected !== fingerprint) throw new Error('File changed. Read it again.');
			await copy.sync();
		} finally {
			await copy.close();
		}
		if ((await backupDirectory(ctx)).directory !== directory) throw new Error(missingBackup);
		const backup = join(directory, backupFilename(path.absolutePath, fingerprint));
		checkFileCommit(ctx, path);
		await rename(temporary, backup);
		return { source: path.displayPath, ...(ctx.task.request.workspace?.mode === 'directory' && { target: path.absolutePath }), backup: ctx.task.request.workspace?.mode === 'directory'
			? backup : relative(vault, backup).split(sep).join('/') };
	} catch (error) {
		// 改名成功时临时文件已不存在。只有失败时清理，保留原始错误。
		await unlink(temporary).catch(() => {});
		throw error;
	}
}

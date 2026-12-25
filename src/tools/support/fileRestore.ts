import { Buffer } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import { open, realpath, rename, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { openStoredFile } from '../../orchestration/storage/jsonFile';
import { fileBackupParts, localBackupPath, scribeConversationPaths } from '../../orchestration/storage/paths';
import type { ToolContext } from '../../types';
import { checkFileCommit, recheckToolPath, sameVersion } from './pathUtils';
import type { ResolvedToolPath } from './pathUtils';
import { backupFilename, recordBackupOnly, saveFileBackup } from './fileBackups';
import { allowFileDiff, fileVersionForChange, MAX_TEXT_BYTES } from './fileAccess';
import { captureFileDiff, type FileDiffHunk } from '../../fileDiff';

export interface BackupContent {
	checkpoint: string;
	bytes: Buffer;
	fingerprint: string;
}

/** 读取并校验一份备份：路径形状、归属文件、内容完整性都要对得上。 */
export async function readBackup(ctx: ToolContext, backupPath: string, target: ResolvedToolPath): Promise<BackupContent> {
	const root = await realpath(ctx.vaultRoot ?? ctx.cwd);
	const localPath = localBackupPath(root, backupPath);
	const parts = localPath && fileBackupParts(localPath);
	const owner = ctx.diagnosticOwner ?? ctx.task.request.conversationId;
	if (!localPath || !parts || (parts.conversation && parts.conversation !== owner)) throw new Error('Invalid backup path. Use a path returned by BackupFile.');
	const checkpoint = parts.task;
	const actual = parts.conversation ? join(root, localPath)
		: join(scribeConversationPaths(root).conversations, owner, 'backups', parts.task, parts.file);
	if (await realpath(actual) !== actual) throw new Error('Backup path changed.');
	const { file, stat } = await openStoredFile(actual, true);
	let bytes: Buffer;
	try {
		bytes = await file.readFile();
		if (bytes.length !== stat.size) throw new Error('Backup changed while reading. Retry.');
	} finally {
		await file.close();
	}
	ctx.signal.throwIfAborted();
	const fingerprint = createHash('sha256').update(bytes).digest('hex');
	if (backupFilename(target.absolutePath, fingerprint) !== basename(backupPath)) {
		throw new Error('Backup belongs to another file or its contents changed. Check the backup list.');
	}
	return { checkpoint, bytes, fingerprint };
}

export interface RestoreOutcome {
	diff?: FileDiffHunk[];
	result: 'restored' | 'unchanged';
	bytes: number;
	previousBytes?: number;
	previousHash?: string;
	/** 恢复前内容的备份，使这次回退本身也可以再撤销。 */
	undo?: string;
}

/**
 * 把一份备份写回原处。覆盖前先备份当前内容；内容相同则不动文件。
 * 写入走临时文件加改名，避免中途失败留下半个文件。
 */
export async function restoreBackup(ctx: ToolContext, target: ResolvedToolPath, backup: BackupContent): Promise<RestoreOutcome> {
	const current = await recheckToolPath(ctx, target, 'write', { allowMissing: true });
	const keepText = allowFileDiff(ctx, current) && backup.bytes.length <= MAX_TEXT_BYTES;
	const previous = current.stat?.isFile() ? await fileVersionForChange(ctx, current, keepText) : undefined;
	const existing = previous?.fingerprint;
	const verify = async () => {
		const final = await recheckToolPath(ctx, current, 'write', { allowMissing: true });
		if (target.stat && (!final.stat || !sameVersion(final.stat, target.stat))) {
			throw new Error('File changed before restoration. Recheck.');
		}
		return final;
	};
	if (existing === backup.fingerprint) {
		checkFileCommit(ctx, await verify());
		return { result: 'unchanged', bytes: backup.bytes.length };
	}
	const undo = existing === undefined ? undefined : (await saveFileBackup(ctx, current, existing)).backup;
	const temporary = join(dirname(current.absolutePath), `.${randomUUID()}.scribe-restore.tmp`);
	try {
		const handle = await open(temporary, 'wx', 0o600);
		try {
			try { await handle.writeFile(backup.bytes); await handle.sync(); } finally { await handle.close(); }
			checkFileCommit(ctx, await verify());
			await rename(temporary, current.absolutePath);
		} catch (error) {
			await unlink(temporary).catch(() => {});
			throw error;
		}
	} catch (error) {
		if (undo) await recordBackupOnly(ctx, current.displayPath, undo);
		throw error;
	}
	if (ctx.completion) ctx.completion.fileCommitted = true;
	ctx.readFiles.delete(current.absolutePath);
	let diff: FileDiffHunk[] | undefined;
	if (keepText && (!previous || previous.text !== undefined)) {
		try {
			const after = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(backup.bytes);
			diff = captureFileDiff(previous?.text, after);
		} catch { /* 非 UTF-8 备份仅记录操作。 */ }
	}
	return { result: 'restored', bytes: backup.bytes.length, previousBytes: current.stat?.size,
		previousHash: existing, ...(undo && { undo }), ...(diff && { diff }) };
}

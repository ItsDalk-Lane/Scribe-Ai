import { Buffer } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import { open, realpath, rename, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { openStoredFile } from '../../orchestration/storage/jsonFile';
import { fileBackupParts, localBackupPath, scribeConversationPaths } from '../../orchestration/storage/paths';
import type { ToolContext } from '../../types';
import { hasFileErrorCode, recheckToolPath } from './pathUtils';
import type { ResolvedToolPath } from './pathUtils';
import { saveFileBackup, sourceFingerprint } from './fileBackups';

/** 备份文件名是「绝对路径 + 内容指纹」的寻址哈希，可据此验证归属与完整性。 */
function expectedName(absolutePath: string, fingerprint: string): string {
	return createHash('sha256').update(JSON.stringify([absolutePath, fingerprint])).digest('hex') + '.bak';
}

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
	if (!localPath || !parts || (parts.conversation && parts.conversation !== owner)) throw new Error('备份路径无效，请使用 BackupFile 生成的路径。');
	const checkpoint = parts.task;
	const actual = parts.conversation ? join(root, localPath)
		: join(scribeConversationPaths(root).conversations, owner, 'backups', parts.task, parts.file);
	if (await realpath(actual) !== actual) throw new Error('备份路径已变化。');
	const { file, stat } = await openStoredFile(actual, true);
	let bytes: Buffer;
	try {
		bytes = await file.readFile();
		if (bytes.length !== stat.size) throw new Error('备份文件在读取期间发生变化，请重试。');
	} finally {
		await file.close();
	}
	ctx.signal.throwIfAborted();
	const fingerprint = createHash('sha256').update(bytes).digest('hex');
	if (expectedName(target.absolutePath, fingerprint) !== basename(backupPath)) {
		throw new Error('这份备份不属于该文件，或内容已变化。请重新核对备份列表。');
	}
	return { checkpoint, bytes, fingerprint };
}

export interface RestoreOutcome {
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
	const existing = current.stat?.isFile() ? await sourceFingerprint(ctx, current) : undefined;
	if (existing === backup.fingerprint) return { result: 'unchanged', bytes: backup.bytes.length };
	const undo = existing === undefined ? undefined : (await saveFileBackup(ctx, current)).backup;
	ctx.signal.throwIfAborted();
	const latest = await recheckToolPath(ctx, current, 'write', { allowMissing: true });
	if ((latest.stat?.mtimeMs ?? undefined) !== (current.stat?.mtimeMs ?? undefined)
		|| (latest.stat?.size ?? undefined) !== (current.stat?.size ?? undefined)) {
		throw new Error('文件在恢复前发生变化，请重新核对。');
	}
	const temporary = join(dirname(latest.absolutePath), `.${randomUUID()}.scribe-restore.tmp`);
	const handle = await open(temporary, 'wx', 0o600);
	try {
		try { await handle.writeFile(backup.bytes); await handle.sync(); } finally { await handle.close(); }
		await rename(temporary, latest.absolutePath);
	} catch (error) {
		await unlink(temporary).catch((failure: unknown) => {
			if (!hasFileErrorCode(failure, 'ENOENT')) throw failure;
		});
		throw error;
	}
	ctx.readFiles.delete(latest.absolutePath);
	return { result: 'restored', bytes: backup.bytes.length, previousBytes: current.stat?.size,
		previousHash: existing, ...(undo && { undo }) };
}